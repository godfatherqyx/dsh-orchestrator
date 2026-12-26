/**
 * Contract reconcile helpers extracted from src/contract-runtime.js.
 * Keeps read-only inspection, idempotent settle/abandon verification, and
 * cold-restart archive checks cohesive and independently readable.
 */

export function collectWorkerFileList(v) {
  return v instanceof Set ? [...v] : (Array.isArray(v) ? [...v] : [])
}

/**
 * Build a read-only inspection snapshot of a contract ledger, live in-flight
 * calls, worker status, and modified/out-of-bounds files.
 */
export async function inspectContractReconcileState({
  sessionId,
  agent = null,
  contracts,
  runtime,
  store,
  agents,
  workers,
}) {
  const ledger = contracts ? await contracts.readCommitted(sessionId) : null
  const readOnlyProtected = Boolean(contracts?.isReadOnlyProtected(sessionId) || ledger?._newerVersion)
  const rt = runtime.get(sessionId)
  const state = store.getSession(sessionId)
  const liveAgent = agent || agents.get(sessionId)
  const inFlightCalls = (rt?.contractTracker?.summarize?.().inFlightCount || 0) + (rt?.verifyPendingCalls?.size || 0)
  const runningWorkers = workers.countRunning(sessionId)
  const unconfirmedColdWorkers = Array.isArray(state?.unconfirmedColdRestartWorkers) ? state.unconfirmedColdRestartWorkers.length : 0
  const agentStatus = liveAgent?.status || null
  const agentBusy = Boolean(agentStatus && agentStatus !== 'idle')
  const sameTaskExecuting = Boolean(
    rt?.contract
    && ledger
    && rt.contract.taskId === ledger.taskId
    && Number(rt.contract.generation || 1) === Number(ledger.generation || 1)
    && (state?.phase === 'executing' || rt.plannerSelfExecuting),
  )
  const writerStopped = !agentBusy && runningWorkers === 0 && unconfirmedColdWorkers === 0 && !sameTaskExecuting
  const hasMatchingTerminalEvidence = Boolean(
    ledger?.pendingActionId
    && inFlightCalls === 0
    && rt?.contractPendingAction
    && rt.contractPendingAction.actionId === ledger.pendingActionId
    && rt.contractPendingAction.observedMatchingResult === true,
  )
  const rawWorkers = typeof workers.listForParent === 'function' ? workers.listForParent(sessionId) : []
  const isolatedWorkers = rawWorkers.map((w) => {
    const modList = collectWorkerFileList(w.modifiedFiles)
    const oobList = collectWorkerFileList(w.outOfBoundsFiles)
    return {
      workerId: w.workerId,
      status: w.status,
      verifyStatus: w.verifyStatus || null,
      modifiedFiles: modList,
      outOfBoundsFiles: oobList,
      modifiedFilesCount: modList.length,
      outOfBoundsCount: oobList.length,
    }
  })
  const sideEffects = {
    workRev: ledger?.workRev || 0,
    modifiedFiles: [...new Set([
      ...(rt?.modifiedFiles || []),
      ...(rt?.plannerSelfModifiedFiles || []),
      ...(rt?.isolatedWorkerModifiedFiles || []),
      ...rawWorkers.flatMap((w) => collectWorkerFileList(w.modifiedFiles)),
    ])],
    checks: (ledger?.checks || []).map((c) => ({ id: c.id, status: c.status, when: c.when })),
    isolatedWorkers,
  }
  return {
    ok: true,
    readOnlyProtected,
    ledger,
    hasPending: Boolean(ledger?.pendingActionId),
    inFlightCalls,
    runningWorkers,
    agentStatus,
    writerStopped,
    hasMatchingTerminalEvidence,
    sideEffects,
  }
}

/**
 * Validate and perform an idempotent `settle` or `abandon` reconcile operation
 * on a stalled pending contract action.
 */
export async function executeReconcilePendingAction({
  sessionId,
  mode,
  taskId,
  generation,
  actionId,
  agent = null,
  reason = 'user_abandoned',
  contracts,
  controller,
  store,
  inspectReconcile,
  defaultQuotas,
}) {
  if (mode !== 'settle' && mode !== 'abandon') {
    return { ok: false, error: `Unsupported reconcile mode "${String(mode)}".` }
  }
  const info = await inspectReconcile(sessionId, { agent })
  if (info.readOnlyProtected) {
    return { ok: false, error: 'Contract ledger is read-only protected; refusing reconcile.' }
  }
  const ledger = info.ledger
  if (!ledger) {
    return { ok: false, error: 'No contract ledger exists for this session.' }
  }
  const settledList = Array.isArray(ledger.settledActions) ? ledger.settledActions : []
  const hasExactSettled = settledList.some(
    (r) => r && r.actionId === actionId && r.taskId === taskId && Number(r.generation || 1) === Number(generation),
  )
  const hasAnySettledForAction = settledList.some((r) => r && r.actionId === actionId)
  const legacySettledMatch = !hasAnySettledForAction
    && Array.isArray(ledger.settledActionIds)
    && ledger.settledActionIds.includes(actionId)
    && ledger.taskId === taskId
    && Number(ledger.generation || 1) === Number(generation)
  const alreadySettled = hasExactSettled || legacySettledMatch
  const settledIdentityMismatch = !alreadySettled && (
    hasAnySettledForAction
    || (Array.isArray(ledger.settledActionIds) && ledger.settledActionIds.includes(actionId))
  )
  const alreadyAbandoned = Array.isArray(ledger.reconciledActions)
    && ledger.reconciledActions.some((r) => r && r.actionId === actionId && r.taskId === taskId && Number(r.generation || 1) === Number(generation) && r.resolution === 'abandoned_unverified')
  if (ledger.pendingActionId !== actionId) {
    if (mode === 'settle' && alreadySettled) {
      return { ok: true, idempotent: true, mode, record: ledger }
    }
    if (mode === 'settle' && settledIdentityMismatch) {
      return { ok: false, error: 'Reconcile target mismatch (taskId/generation does not match settled action identity).' }
    }
    if (mode === 'abandon' && alreadyAbandoned) {
      return { ok: true, idempotent: true, mode, record: ledger }
    }
    if (mode === 'settle' && alreadyAbandoned) {
      return {
        ok: false,
        error: `Conflict: action ${actionId} was already abandoned as unverified (workStatus=${ledger.workStatus}, outcome=${ledger.outcome || 'abandoned'}); cannot settle.`,
      }
    }
    if (mode === 'abandon' && alreadySettled) {
      return {
        ok: false,
        error: `Conflict: action ${actionId} was already settled; cannot abandon.`,
      }
    }
  }
  if (!ledger.pendingActionId) {
    return { ok: false, error: 'No unresolved pending contract action to reconcile.' }
  }
  if (
    ledger.taskId !== taskId
    || Number(ledger.generation || 1) !== Number(generation)
    || ledger.pendingActionId !== actionId
  ) {
    return { ok: false, error: 'Reconcile target mismatch (session/taskId/generation/pendingActionId does not match current ledger).' }
  }
  if (info.inFlightCalls > 0) {
    return { ok: false, error: 'Cannot reconcile while tool calls are still in flight.' }
  }
  if (!info.writerStopped) {
    return { ok: false, error: 'Cannot reconcile until active execution/writer is confirmed stopped.' }
  }

  const rt = controller._runtimeFor(sessionId)
  if (mode === 'settle') {
    if (!info.hasMatchingTerminalEvidence) {
      return { ok: false, error: 'No matching terminal evidence for pending action; cannot settle (use --abandon after verifying side effects).' }
    }
    const res = await contracts.settleAction(sessionId, actionId, {}, { taskId, generation })
    if (!res?.ok) return { ok: false, error: res?.error || 'settle_failed' }
    if (rt.contractPendingActionId === actionId) {
      rt.contractPendingActionId = null
      rt.contractPendingAction = null
    }
    if (res.record?.remainingActions) {
      rt.contractQuotas = { ...defaultQuotas, ...res.record.remainingActions }
    }
    if (Array.isArray(res.record?.dedupedFailures)) {
      rt.contractDedupedFailures = [...res.record.dedupedFailures]
    }
    const state = store.getSession(sessionId)
    if (state && Array.isArray(state.unconfirmedColdRestartWorkers) && state.unconfirmedColdRestartWorkers.length > 0) {
      state.unconfirmedColdRestartWorkers = []
    }
    rt.coldRestartPendingInfo = null
    store.pushHistory(sessionId, {
      type: 'contract_reconcile_settle',
      summary: `Reconciled & settled ${actionId}`,
    })
    store.scheduleSave()
    return { ok: true, idempotent: Boolean(res.idempotent), mode: 'settle', record: res.record }
  }

  const res = await contracts.reconcileAbandonPendingAction(sessionId, { taskId, generation, actionId, reason })
  if (!res?.ok) return { ok: false, error: res?.error || 'reconcile_persist_failed' }
  if (!res.idempotent && rt.contract?.taskId === taskId && Number(rt.contract?.generation || 1) === Number(generation)) {
    rt.contract = null
    rt.contractTracker = null
    rt.contractPendingActionId = null
    rt.contractPendingAction = null
    rt.contractLastVerifiedDigests = null
    rt.contractCheckCallMap?.clear()
    rt.contractCallOwners?.clear()
    rt.plannerSelfExecuting = false
  } else if (!res.idempotent && rt.contractPendingActionId === actionId) {
    rt.contractPendingActionId = null
    rt.contractPendingAction = null
  }
  const state = store.getSession(sessionId)
  if (state && Array.isArray(state.unconfirmedColdRestartWorkers) && state.unconfirmedColdRestartWorkers.length > 0) {
    state.unconfirmedColdRestartWorkers = []
  }
  rt.coldRestartPendingInfo = null
  store.pushHistory(sessionId, {
    type: 'contract_reconcile_abandon',
    summary: `Abandoned pending action ${actionId} (unverified)`,
  })
  store.scheduleSave()
  return { ok: true, idempotent: Boolean(res.idempotent), mode: 'abandon', record: res.record }
}
