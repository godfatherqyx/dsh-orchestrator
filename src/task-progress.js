// Read-only projection and same-turn witnesses. No persistent session state lives here.
import { isValidSessionId } from './storage.js'
import { projectContractStatusSummary } from './status-summary.js'

const progressKeys = ['taskId', 'generation', 'contractRev', 'workRev']
export function progressIdentity(sessionId, task) {
  if (!task || !progressKeys.every(key => Object.hasOwn(task, key))) return null
  if (Object.hasOwn(task, 'sessionId') && task.sessionId !== sessionId) return null
  const { taskId, generation, contractRev, workRev } = task
  if (typeof taskId !== 'string' || !taskId.trim() || taskId !== taskId.trim()
    || !Number.isSafeInteger(generation) || generation < 1
    || !Number.isSafeInteger(contractRev) || contractRev < 1
    || !Number.isSafeInteger(workRev) || workRev < 0) return null
  return { sessionId, taskId, generation, contractRev, workRev }
}

function matchesProgress(id, task) {
  return !!id && !!progressIdentity(id.sessionId, task) && progressKeys.every(key => id[key] === task[key])
}

// A cold ledger can witness a stop, never delivery or dispatch authority.
const coldGuardStops = new WeakMap()
function guardPause(record) {
  return record?.workStatus === 'paused' && record.outcome === 'guard_violation'
    && record.verificationStatus !== 'verified' && !record._newerVersion
    && Array.isArray(record.riskIds) && record.riskIds.includes('guard_violation')
}

export function rememberColdGuardStop(store, sessionId, rt, record) {
  coldGuardStops.delete(rt)
  if (rt.userTurnSeq !== 0 || rt.contract || rt.contractTracker || !guardPause(record)
    || store.isReadOnlyProtected?.(sessionId) !== false || store.getCached?.(sessionId) !== record) return
  const id = progressIdentity(sessionId, record)
  if (id) coldGuardStops.set(rt, { id, info: rt.coldRestartPendingInfo, committed: new WeakSet([record]) })
}

function matchesPending(record, actionId) {
  if (!Object.hasOwn(record, 'pendingActionId') || record.pendingActionId !== actionId
    || !Object.hasOwn(record, 'checks') || !Array.isArray(record.checks)) return false
  if (record.settledActionIds?.includes(actionId)) return false
  for (const entries of [record.settledActions, record.reconciledActions]) {
    if (entries != null && (!Array.isArray(entries) || entries.some(row => row?.actionId === actionId))) return false
  }
  return true
}

function matchesPartial(rt, record) {
  return !rt.contractApprovalInvalid && rt.contractPendingActionId === null && rt.contractPendingAction === null
    && Object.hasOwn(record, 'pendingActionId') && record.pendingActionId === null
    && record.workStatus === 'paused' && record.outcome === 'settle_partial'
    && (record.verificationStatus === 'partial' || record.verificationStatus === 'unverified')
}

// The callback lives only in runTurnStopping. Never retain the task, tracker or ledger.
export function trackDelivery(controller, sessionId, rt, signal) {
  controller._deliveries.delete(rt)
  const { contract, contractTracker, userTurnSeq } = rt
  const id = progressIdentity(sessionId, contract)
  const store = controller.contracts
  if (!id || !store || !contractTracker || !Number.isSafeInteger(userTurnSeq)) return null
  const pending = Symbol()
  controller._deliveries.set(rt, pending)
  const action = rt.contractPendingAction
  const actionId = rt.contractPendingActionId
  const sameAction = () => typeof actionId === 'string' && actionId.length > 0 && actionId.trim() === actionId
    && Object.hasOwn(rt, 'contractPendingActionId') && rt.contractPendingActionId === actionId
    && action && rt.contractPendingAction === action && Object.hasOwn(action, 'actionId') && action.actionId === actionId
  const current = () => !signal?.aborted && !rt.contractCancelled && !rt.coldRestartPendingInfo
    && controller._deliveries.get(rt) === pending && controller.runtime.get(sessionId) === rt && rt.userTurnSeq === userTurnSeq
    && controller.contracts === store && rt.contract === contract && rt.contractTracker === contractTracker
    && matchesProgress(id, contract)
  const witnessed = Object.hasOwn(rt, 'contractPendingAction') && action !== contract && sameAction() && current()
  const confirm = (saved, kind, { before, artifactVerdict } = {}) => {
    try {
      if (saved !== true || !current()) return null
      const record = store.getCached(sessionId)
      if (record === contract || !matchesProgress(id, record) || store.isReadOnlyProtected(sessionId) !== false
        || !Object.hasOwn(record, 'checks') || !Array.isArray(record.checks)) return null
      if (kind === 'interrupted') {
        if (!sameAction() || record === before || record === action || record.workStatus !== 'paused'
          || !matchesPending(record, actionId)) return null
      } else if (kind === 'partial') {
        // Each stop creates a fresh receipt. ContractStore commits that exact
        // object, so an earlier pause with identical revisions cannot qualify.
        if (record === before || !artifactVerdict || record.artifactVerdict !== artifactVerdict || !matchesPartial(rt, record)) return null
      } else if (record.workStatus !== 'done' || record.verificationStatus !== 'verified') return null
      return { id, userTurnSeq, kind, actionId: kind === 'interrupted' ? actionId : null, committed: new WeakSet([record]) }
    } catch {
      return null
    }
  }
  return {
    done: saved => confirm(saved, 'done'),
    partial: artifactVerdict => {
      try {
        if (!current() || rt.contractPendingActionId !== null || rt.contractPendingAction !== null) return null
        const before = store.getCached(sessionId)
        if (before && before.pendingActionId !== null) return null
        return saved => confirm(saved, 'partial', { before, artifactVerdict })
      } catch {
        return null
      }
    },
    pause: (activeId, ledger) => {
      try {
        if (!witnessed || activeId !== actionId || !sameAction() || !current()) return null
        const before = store.getCached(sessionId)
        for (const source of [ledger, before]) {
          if (source === contract || source === action || !matchesProgress(id, source)
            || !matchesPending(source, actionId)) return null
        }
        return saved => confirm(saved, 'interrupted', { before })
      } catch {
        return null
      }
    },
  }
}

export function readTaskProgress(controller, sessionId, canAccessSession) {
  const forbidden = () => { throw new Error('Forbidden: caller does not have access to this session.') }
  if (!isValidSessionId(sessionId) || canAccessSession(sessionId) !== true) return forbidden()
  const unknown = (stage = 'progress_unknown') => ({ v: 1, stage, verified: null, total: null, complete: null })
  const rt = controller.runtime.get(sessionId)
  const guard = rt?.guardStop
  const unconfirmedStop = () => ({ v: 1, stage: 'guard_stopped', verified: null, total: null, complete: false })
  const prior = controller._deliveries.get(rt)
  const closed = !rt?.contract && !rt?.contractTracker && !!prior?.id
  const interrupted = closed && prior.kind === 'interrupted'
  const partial = closed && prior.kind === 'partial'
  let projection
  try {
    const readOnlyProtected = controller.contracts?.isReadOnlyProtected(sessionId)
    if (guard) {
      if (guard.userTurnSeq !== rt.userTurnSeq || rt.contract || rt.contractTracker) return unknown()
      if (readOnlyProtected !== false) return unconfirmedStop()
    } else if (readOnlyProtected !== false || rt?.contractCancelled) return unknown()
    const record = controller.contracts.getCached(sessionId)
    if (!guard && rt?.coldRestartPendingInfo) {
      const cold = coldGuardStops.get(rt)
      if (!cold || cold.info !== rt.coldRestartPendingInfo || rt.userTurnSeq !== 0 || rt.contract || rt.contractTracker
        || prior || cold.id.sessionId !== sessionId || !cold.committed.has(record) || !matchesProgress(cold.id, record)
        || cold.info.taskId !== record.taskId || cold.info.generation !== record.generation
        || cold.info.actionId !== (record.pendingActionId || null) || !guardPause(record)) return unknown()
      return unconfirmedStop() // No live tracker after restart: do not infer counts.
    }
    if (guard) {
      // An uncommitted stop is real, but carries no item counts. Never
      // attribute it to another task/revision or a later reconciliation.
      if (!record) return unconfirmedStop()
      const id = guard.id
      if (!id || id.sessionId !== sessionId || !progressIdentity(sessionId, record)
        || id.taskId !== record.taskId || id.generation !== record.generation || id.contractRev !== record.contractRev
        || record.workRev < guard.firstWorkRev || record.workRev > id.workRev || record.workStatus === 'abandoned') return unknown()
      if (!guard.committed) return unconfirmedStop()
      if (!guard.committed.has(record) || !Array.isArray(record.checks)) return unknown()
    } else if (!prior && rt?.contract == null && record === null && !rt?.contractTracker) return null
    const id = guard ? guard.id : closed ? prior.id : progressIdentity(sessionId, rt?.contract)
    if (!id || id.sessionId !== sessionId || record === rt?.contract || !matchesProgress(id, record)) return unknown()
    if (closed && (prior.userTurnSeq !== rt.userTurnSeq || !prior.committed.has(record)
      || !Object.hasOwn(record, 'checks') || !Array.isArray(record.checks))) return unknown()
    if (interrupted) {
      if (rt.contractPendingActionId || rt.contractPendingAction || record.workStatus !== 'paused'
        || !matchesPending(record, prior.actionId)) return unknown()
    } else if (partial) {
      if (!matchesPartial(rt, record)) return unknown()
    } else if (closed && (record.workStatus !== 'done' || record.verificationStatus !== 'verified')) return unknown()
    const { taskId, generation } = id
    projection = projectContractStatusSummary({
      sessionId, canAccessSession, expectedIdentity: { sessionId, taskId, generation },
      snapshot: structuredClone(record), readOnlyProtected,
    })
  } catch {
    return guard ? unconfirmedStop() : unknown()
  }
  if (projection?.denied !== false) return forbidden()
  if (!projection.payload) return unknown()
  const { stage, verified, total, complete } = projection.payload
  if (guard) {
    if (stage !== 'guard_stopped' || complete !== false || !Number.isSafeInteger(verified)
      || !Number.isSafeInteger(total) || total < 1 || verified < 0 || verified > total) return unconfirmedStop()
    return { v: 1, stage, verified, total, complete }
  }
  if (interrupted && (stage !== 'interrupted_reconcile' || complete !== false)) return unknown()
  if (partial && (stage === 'interrupted_reconcile' || complete !== false)) return unknown()
  if (stage === 'progress_unknown' || stage === 'evidence_inconsistent') return unknown(stage)
  if ((closed && prior.kind === 'done') !== (stage === 'completed')) return unknown()
  if (![
    'interrupted_reconcile', 'environment_blocked', 'check_failed', 'checking',
    'awaiting_review_and_human', 'awaiting_review', 'awaiting_human', 'awaiting_final_review',
    'paused', 'abandoned', 'completed', 'in_progress',
  ].includes(stage)) return unknown()
  if (!Number.isSafeInteger(verified) || !Number.isSafeInteger(total)
    || verified < 0 || verified > total) return unknown('evidence_inconsistent')
  if (stage === 'completed' ? complete !== true || total === 0 || verified !== total : complete !== false) {
    return unknown('evidence_inconsistent')
  }
  return { v: 1, stage, verified, total, complete }
}
