import { evaluateExecutionEfficiency } from './policy.js'
import { formatRoute } from './catalog.js'
import { commitPhaseTransition } from './session-transitions.js'
import { rememberColdGuardStop } from './task-progress.js'
import { isWorkerActiveStatus, mapStopReasonToWorkerStatus } from './workers.js'

/**
 * Settle a specific worker wave idempotently.
 * Enforces `expectedInstanceGen`, `expectedWave`, and `expectedRunId` when provided
 * so a late callback from an earlier wave or superseded worker instance can never
 * overwrite a resumed or newer worker.
 */
export function settleWorkerWave({
  sessionId,
  workerId,
  stopReason = null,
  error = null,
  expectedInstanceGen = null,
  expectedWave = null,
  expectedRunId = null,
  requireRunId = false,
  workers,
  store,
  runtimeFor,
  syncPersistedWorkers,
} = {}) {
  const mapped = mapStopReasonToWorkerStatus(stopReason, error)
  const settled = workers.markSettled(workerId, {
    status: mapped.status,
    error,
    stopReason,
    expectedInstanceGen,
    expectedWave,
    expectedRunId,
    requireRunId,
  })
  if (!settled) return null
  const effective = store.getEffective(sessionId)
  const rt = runtimeFor(sessionId)
  const isCurrentBatch = Number.isSafeInteger(settled.parentTurnSeq)
    && settled.parentTurnSeq === (rt.userTurnSeq || 0)
    && !(rt.isolatedWorkerBatchIds && rt.isolatedWorkerBatchIds.size > 0 && !rt.isolatedWorkerBatchIds.has(workerId))
  const isLateTurnSettlement = !isCurrentBatch
  if (isCurrentBatch) {
    rt.planningStepsInPhase = 0
    rt.planNudgesSentInPhase = 0
    rt.pendingPlanningNudge = null
    if (mapped.status === 'failed' || mapped.status === 'stopped') {
      rt.isolatedWorkerHadFailureInTurn = true
    }
  }
  if (isLateTurnSettlement) {
    if (!Array.isArray(rt.lateSettledWorkers)) rt.lateSettledWorkers = []
    const key = `${workerId}:${settled.wave || 1}`
    if (!rt.lateSettledWorkers.some((e) => `${e.workerId}:${e.wave || 1}` === key)) {
      rt.lateSettledWorkers.push({
        workerId,
        wave: settled.wave || 1,
        summary: settled.summary,
        status: mapped.status,
        verifyStatus: settled.waveVerifyStatus || settled.verifyStatus,
        error: settled.lastError || null,
        parentTurnSeq: settled.parentTurnSeq,
        taskId: settled.taskId || null,
        modifiedFiles: [...(settled.waveModifiedFiles || settled.turnModifiedFiles || settled.modifiedFiles)],
        endedAt: settled.endedAt,
      })
    }
  } else {
    const settledTurnFiles = settled.waveModifiedFiles || settled.turnModifiedFiles || settled.modifiedFiles
    for (const fp of settledTurnFiles) {
      rt.isolatedWorkerModifiedFiles.add(fp)
    }
    rt.isolatedWorkerShellWrites = (rt.isolatedWorkerShellWrites || 0) + (settled.waveShellWriteCalls || 0)
    const wStatus = settled.waveVerifyStatus || settled.verifyStatus
    if (wStatus === 'failed') {
      rt.isolatedWorkerVerifyFailed = true
    } else if (wStatus === 'criteria-only') {
      rt.isolatedWorkerCriteriaOnly = true
    } else if (settled.verifyNotStarted || (settled.verifyCommand && (wStatus === 'not-observed' || wStatus === 'unknown' || wStatus === 'observed-pending' || wStatus === 'stale'))) {
      rt.isolatedWorkerVerifyMissed = true
    }
    const wEff = evaluateExecutionEfficiency({
      steps: settled.steps,
      toolCalls: settled.toolCalls,
      fileEditCounts: settled.fileEditCounts,
      toolErrors: settled.toolErrors,
      hardCapped: settled.hardCapped,
    })
    if (wEff.thrashing) rt.isolatedWorkerHadThrashing = true
    if (settled.hardCapped) rt.isolatedWorkerHardCapped = true
    const waveErrors = settled.waveToolErrors ?? settled.toolErrors ?? 0
    if (waveErrors > 0) {
      rt.toolErrorsInTurn = (rt.toolErrorsInTurn || 0) + waveErrors
    }
  }
  const sessionState = store.getSession(sessionId)
  if (sessionState && Array.isArray(sessionState.unconfirmedColdRestartWorkers) && sessionState.unconfirmedColdRestartWorkers.length > 0) {
    sessionState.unconfirmedColdRestartWorkers = sessionState.unconfirmedColdRestartWorkers.filter((pw) => pw?.workerId !== workerId)
  }
  syncPersistedWorkers(sessionId)
  const execLabel = settled.executor || formatRoute(effective.executor)
  const planLabel = formatRoute(effective.planner)
  if (mapped.historyType === 'isolated_complete') {
    const fileLabel = settled.modifiedFiles.size === 0 && (settled.shellWriteCalls || 0) > 0
      ? 'shell-scripted edits'
      : `${settled.modifiedFiles.size} files`
    store.pushHistory(sessionId, {
      type: 'isolated_complete',
      fromModel: execLabel,
      toModel: planLabel,
      summary: `Worker finished (${settled.steps} steps, ${fileLabel}): ${settled.summary}`,
    })
  } else if (mapped.historyType === 'isolated_stopped') {
    store.pushHistory(sessionId, {
      type: 'isolated_stopped',
      fromModel: execLabel,
      toModel: planLabel,
      summary: `Stopped Worker ${workerId.slice(0, 12)}: ${settled.summary}`,
    })
  } else {
    const reasonStr = error
      ? String(error).slice(0, 180)
      : (stopReason ? `stopReason: ${stopReason}` : 'Worker failed')
    store.pushHistory(sessionId, {
      type: 'isolated_failed',
      fromModel: execLabel,
      toModel: planLabel,
      summary: `Worker failed: ${settled.summary}`,
      reason: reasonStr,
    })
  }
  store.scheduleSave()
  return settled
}

/**
 * Request interruption for an active worker without declaring terminal quiescence.
 * Only a real terminal event (`subagent/end` or `receipt.result`) may settle the
 * worker and release its target file ownership.
 */
export async function requestStopWorker({
  sessionId,
  workerId,
  workers,
  getSubagents,
  syncPersistedWorkers,
} = {}) {
  if (!sessionId || !workerId) return { ok: false, error: 'sessionId and workerId are required.' }
  const w = workers.getWorker(workerId)
  if (!w || workers.getParentSessionId(workerId) !== sessionId) {
    return { ok: false, error: `Worker "${workerId}" not found for this session.` }
  }
  if (w.status === 'stopRequested' || (w.status === 'unconfirmed' && w.stopRequestedAt)) {
    return { ok: true, status: w.status, stopRequested: true }
  }
  if (isWorkerActiveStatus(w.status)) {
    const subagents = typeof getSubagents === 'function' ? getSubagents() : null
    const canInterrupt = Boolean(
      subagents && (typeof subagents.interruptByUser === 'function' || typeof subagents.interrupt === 'function'),
    )
    if (!canInterrupt) {
      return { ok: false, error: 'Host does not expose a worker interrupt method.' }
    }
    try {
      let intRes
      if (typeof subagents.interruptByUser === 'function') {
        intRes = await subagents.interruptByUser(workerId)
      } else {
        intRes = await subagents.interrupt(workerId, { kind: 'user' })
      }
      if (intRes && typeof intRes === 'object' && intRes.accepted === false) {
        return { ok: false, error: intRes.reason || 'Host rejected worker interrupt.' }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    workers.markStopRequested(workerId)
    if (typeof syncPersistedWorkers === 'function') syncPersistedWorkers(sessionId)
    return { ok: true, status: w.status, stopRequested: true }
  }
  return { ok: true, status: w.status, stopRequested: w.status === 'stopRequested' }
}

/**
 * Send interrupt requests to all active workers in a session without falsely
 * marking them stopped before terminal confirmation arrives.
 */
export async function requestStopAllWorkers({
  sessionId,
  workers,
  getSubagents,
  logger = null,
  syncPersistedWorkers = null,
} = {}) {
  if (!sessionId) return
  const list = workers.listForParent(sessionId).filter((w) => isWorkerActiveStatus(w.status))
  if (list.length === 0) return
  const subagents = typeof getSubagents === 'function' ? getSubagents() : null
  let changed = false
  for (const w of list) {
    if (w.status === 'stopRequested') continue
    if (!subagents) continue
    const canInterrupt = typeof subagents.interruptByUser === 'function' || typeof subagents.interrupt === 'function'
    if (!canInterrupt) continue
    let accepted = false
    try {
      let intRes
      if (typeof subagents.interruptByUser === 'function') {
        intRes = await subagents.interruptByUser(w.workerId)
      } else {
        intRes = await subagents.interrupt(w.workerId, { kind: 'user' })
      }
      accepted = !(intRes && typeof intRes === 'object' && intRes.accepted === false)
    } catch (err) {
      logger?.warn?.('[dsh-orchestrator] Failed to interrupt worker %s: %s', w.workerId, err instanceof Error ? err.message : String(err))
    }
    if (accepted && workers.markStopRequested(w.workerId)) changed = true
  }
  if (changed && typeof syncPersistedWorkers === 'function') {
    syncPersistedWorkers(sessionId)
  }
}

/**
 * Inspect host subagent descendants asynchronously using DSH 0.4 `listDescendants(rootSessionId, signal)`.
 * Distinguishes `child` entries from `diagnostic` entries and treats `activity` as residency only:
 * `inactive`, missing rows, or diagnostics never imply settled/succeeded.
 */
export async function inspectDescendantsAsync(subagents, rootSessionId, { signal } = {}) {
  if (!subagents || typeof subagents.listDescendants !== 'function' || !rootSessionId) {
    return { available: false, children: [], diagnostics: [], hasActive: false, hasUnconfirmed: false }
  }
  let rows
  try {
    rows = await subagents.listDescendants(rootSessionId, signal)
  } catch (err) {
    return {
      available: true,
      children: [],
      diagnostics: [{ kind: 'diagnostic', message: err instanceof Error ? err.message : String(err) }],
      hasActive: false,
      hasUnconfirmed: true,
    }
  }
  if (!Array.isArray(rows)) {
    return {
      available: true,
      children: [],
      diagnostics: [{ kind: 'diagnostic', message: 'listDescendants returned non-array result' }],
      hasActive: false,
      hasUnconfirmed: true,
    }
  }
  const children = []
  const diagnostics = []
  let hasActive = false
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'diagnostic' || row.diagnostic === true || (typeof row.error === 'string' && !row.id)) {
      diagnostics.push(row)
      continue
    }
    if (row.kind === 'child' || typeof row.id === 'string' || typeof row.childId === 'string') {
      const activity = String(row.activity || row.status || '').toLowerCase()
      if (['active', 'running', 'busy'].includes(activity)) hasActive = true
      children.push(row)
      continue
    }
    diagnostics.push(row)
  }
  return {
    available: true,
    children,
    diagnostics,
    hasActive,
    hasUnconfirmed: diagnostics.length > 0,
  }
}

/**
 * Reconcile durable session/contract/worker state once at plugin init.
 * Safe to call repeatedly: only touches sessions still marked executing/reviewing
 * or direct-once, and tracks unconfirmed worker stops conservatively.
 */
export function runColdRestartReconcile({
  store,
  contracts,
  workers,
  getSubagents,
  runtimeFor,
  clearRuntime,
} = {}) {
  let reconciled = 0
  const subagents = typeof getSubagents === 'function' ? getSubagents() : null
  const unconfirmedWorkerSessions = new Set()
  for (const [sessionId, state] of Object.entries(store.data.sessions || {})) {
    if (!state) continue
    const ledger = contracts?.loadSessionSync?.(sessionId)
    if (ledger?.pendingActionId) {
      const pendingSummary = `Cold restart: unresolved pending contract action ${ledger.pendingActionId} preserved`
      const alreadyRecorded = Array.isArray(state.history)
        && state.history.some((h) => h?.type === 'cold_restart' && h.summary === pendingSummary)
      if (!alreadyRecorded) {
        store.pushHistory(sessionId, {
          type: 'cold_restart',
          fromModel: '(contract)',
          toModel: '(planner)',
          summary: pendingSummary,
        })
        reconciled += 1
      }
    } else if (ledger && !ledger.pendingActionId && (ledger.workStatus === 'running' || ledger.workStatus === 'reviewing')) {
      const pausedLedger = contracts?.pauseActiveOnColdRestartSync?.(sessionId)
      if (pausedLedger) {
        store.pushHistory(sessionId, {
          type: 'cold_restart',
          fromModel: '(contract)',
          toModel: '(planner)',
          summary: `Cold restart: interrupted contract ${pausedLedger.taskId} paused (${pausedLedger.verificationStatus}); review or re-submit from Planning`,
        })
        reconciled += 1
      }
    }

    const prevActive = Array.isArray(state.activeWorkers) ? state.activeWorkers : []
    const prevUnconfirmed = Array.isArray(state.unconfirmedColdRestartWorkers) ? state.unconfirmedColdRestartWorkers : []
    const workersToCheck = []
    const seenWorkerIds = new Set()
    for (const pw of [...prevActive, ...prevUnconfirmed]) {
      if (!pw?.workerId || seenWorkerIds.has(pw.workerId)) continue
      seenWorkerIds.add(pw.workerId)
      workersToCheck.push(pw)
    }
    if (workersToCheck.length > 0) {
      const remainingActive = []
      const nextUnconfirmed = []
      for (const pw of workersToCheck) {
        let hostStatus = null
        let queryThrew = false
        try {
          if (subagents && typeof subagents.getStatus === 'function') {
            hostStatus = subagents.getStatus(pw.workerId)
          } else if (subagents && typeof subagents.list === 'function') {
            const list = subagents.list()
            if (Array.isArray(list)) hostStatus = list.find((item) => (item?.childId || item?.id || item?.sessionId) === pw.workerId) || null
          }
        } catch {
          hostStatus = null
          queryThrew = true
        }
        const isAlive = Boolean(hostStatus && (hostStatus.status === 'running' || hostStatus.running === true || hostStatus.active === true))
        const isConfirmedStopped = Boolean(
          !queryThrew
          && hostStatus
          && !isAlive
          && hostStatus.status !== 'unknown'
          && (hostStatus.status === 'stopped'
            || hostStatus.status === 'completed'
            || hostStatus.status === 'failed'
            || hostStatus.status === 'cancelled'
            || hostStatus.status === 'exited'
            || hostStatus.status === 'interrupted'
            || hostStatus.running === false
            || hostStatus.active === false),
        )
        if (!isAlive && !isConfirmedStopped) {
          unconfirmedWorkerSessions.add(sessionId)
          nextUnconfirmed.push(pw)
        }
        if (isAlive) {
          workers.restorePersisted(sessionId, pw, 'running')
          remainingActive.push(pw)
          store.pushHistory(sessionId, {
            type: 'worker_reattached',
            fromModel: pw.executor || '(executor)',
            toModel: '(planner)',
            summary: `Reattached running Worker ${pw.workerId.slice(0, 12)}: ${pw.summary || 'isolated task'}`,
          })
        } else if (!isConfirmedStopped) {
          workers.restorePersisted(sessionId, pw, 'unconfirmed')
          remainingActive.push({ ...pw, status: 'unconfirmed' })
          if (prevActive.some((a) => a?.workerId === pw.workerId)) {
            store.pushHistory(sessionId, {
              type: 'cold_restart',
              fromModel: pw.executor || '(executor)',
              toModel: '(planner)',
              summary: `Worker ${pw.workerId.slice(0, 12)} status unconfirmed after host restart: ${pw.summary || 'isolated task'}`,
            })
          }
        } else if (prevActive.some((a) => a?.workerId === pw.workerId)) {
          workers.restorePersisted(sessionId, pw, 'interrupted_restart')
          store.pushHistory(sessionId, {
            type: 'cold_restart',
            fromModel: pw.executor || '(executor)',
            toModel: '(planner)',
            summary: `Worker ${pw.workerId.slice(0, 12)} interrupted by host restart: ${pw.summary || 'isolated task'}`,
          })
        }
        reconciled += 1
      }
      state.activeWorkers = remainingActive
      state.unconfirmedColdRestartWorkers = nextUnconfirmed
      state.updatedAt = Date.now()
    }

    if (state.phase === 'direct') {
      if (state.directOnce) {
        commitPhaseTransition(state, 'planning', { touch: true })
        state.directOnce = false
        reconciled += 1
      }
      continue
    }
    if (state.phase !== 'executing' && state.phase !== 'reviewing') continue
    const prevPhase = state.phase
    commitPhaseTransition(state, 'planning', { resetExecutorSteps: true, touch: true })
    state.handoffsInTurn = 0
    store.pushHistory(sessionId, {
      type: 'cold_restart',
      fromModel: prevPhase === 'reviewing' ? '(reviewer)' : '(executor)',
      toModel: '(planner)',
      summary: 'Cold restart: resumed in Planning phase (runtime counters were not persisted)',
    })
    clearRuntime(sessionId)
    reconciled += 1
  }
  for (const [sessionId] of Object.entries(store.data.sessions || {})) {
    const ledger = contracts?.loadSessionSync?.(sessionId)
    if (ledger && (ledger.pendingActionId || ledger.workStatus === 'paused' || ledger.workStatus === 'running' || ledger.workStatus === 'reviewing')) {
      const rt = runtimeFor(sessionId)
      rt.coldRestartPendingInfo = {
        taskId: ledger.taskId || null,
        generation: Number(ledger.generation || 1),
        actionId: ledger.pendingActionId || null,
        verificationStatus: ledger.verificationStatus || 'unverified',
        pendingCheckIds: (Array.isArray(ledger.checks) ? ledger.checks : [])
          .filter((c) => c && c.when !== 'before' && c.status !== 'passed')
          .map((c) => c.id),
        unconfirmedWorkerStop: unconfirmedWorkerSessions.has(sessionId),
        noticePending: true,
      }
      rememberColdGuardStop(contracts, sessionId, rt, ledger)
    }
  }
  if (reconciled > 0) store.scheduleSave()
  return reconciled
}
