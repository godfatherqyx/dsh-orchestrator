import { recordTurnOutcome } from './smart-review.js'

const VALID_PHASES = new Set(['planning', 'executing', 'reviewing', 'direct'])

/**
 * Single synchronous phase commit point for session records.
 * Validates the target phase, optionally resets executor step counters / timestamps,
 * and optionally re-projects tool visibility on the same stack.
 */
export function commitPhaseTransition(state, nextPhase, {
  resetExecutorSteps = false,
  touch = false,
  sessionId = null,
  agent = null,
  syncTools = null,
} = {}) {
  if (!state) return null
  if (!VALID_PHASES.has(nextPhase)) {
    throw new Error(`Invalid session phase transition: ${String(nextPhase)}`)
  }
  state.phase = nextPhase
  if (resetExecutorSteps) {
    state.executorStepsSinceReview = 0
  }
  if (touch) {
    state.updatedAt = Date.now()
  }
  const targetSessionId = sessionId || state?.sessionId || agent?.id || null
  if (targetSessionId && typeof syncTools === 'function') {
    syncTools(targetSessionId, agent)
  }
  return nextPhase
}

/**
 * Shared mode-change phase reset used by both slash commands and RPC handlers.
 */
export function applySessionModePhase(store, sessionId, { enabled, entered = false } = {}) {
  const state = enabled ? store.ensureSession(sessionId) : store.getSession(sessionId)
  if (!state) return null
  if (entered) state.entered = true
  if (enabled === false || enabled === true) {
    state.directOnce = false
  }
  commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
  return state
}

/**
 * Reset turn-scoped runtime fields after turn outcome has been recorded.
 * Preserves session ownership fields (`userTurnSeq`, `configGen`, `guardStop`,
 * `checkPlanGate`) and pending idle compaction (`pendingIdleCompact`).
 */
export function clearTurnRuntimeFields(rt, plannerSelfEpochMap, deliveriesMap, delivery = null) {
  if (!rt) return
  if (deliveriesMap) deliveriesMap.delete(rt)
  rt.activeReviewKind = null
  rt.reviewRoundsInTurn = 0
  rt.hadHandbackInTurn = false
  rt.toolErrorsInTurn = 0
  rt.consecutiveToolErrors = 0
  rt.hadAutoFailoverInTurn = false
  rt.hadReviewReworkInTurn = false
  rt.compactedBeforeReturn = false
  rt.compactedBeforeFinalReview = false
  rt.executorStepsInTurn = 0
  rt.executorWriteCallsInTurn = 0
  rt.executorToolCallsInTurn = 0
  rt.executorFileEditCounts.clear()
  rt.inlineThrashNudgeSent = false
  rt.scheduledReviewKind = null
  rt.scheduledReviewEfficiency = null
  rt.plannerSelfExecuting = false
  rt.plannerSelfSteps = 0
  rt.plannerSelfModifiedFiles.clear()
  rt.plannerSelfScopeWarned = false
  if (plannerSelfEpochMap) plannerSelfEpochMap.set(rt, Symbol())
  rt.executedSelfInTurn = false
  rt.hadContractInTurn = false
  rt.hadContractLocalFixInTurn = false
  rt.contractOutcomeInTurn = null
  rt.handoffReviewHint = 'auto'
  rt.usedFallbackInTurn = false
  rt.activeExecutorRoute = null
  rt.awaitingExecutorResume = false
  rt.targetFiles = []
  rt.modifiedFiles.clear()
  rt.verifyPendingCalls.clear()
  rt.toolOutcomes.clear()
  rt.isolatedWorkersDispatchedInTurn = 0
  rt.isolatedWorkerHadFailureInTurn = false
  rt.isolatedWorkerReviewRequired = false
  rt.isolatedWorkerModifiedFiles.clear()
  rt.isolatedWorkerTargetFiles = []
  rt.isolatedWorkerVerifyFailed = false
  rt.isolatedWorkerVerifyMissed = false
  rt.isolatedWorkerCriteriaOnly = false
  rt.isolatedWorkerHadThrashing = false
  rt.isolatedWorkerHardCapped = false
  rt.isolatedWorkerShellWrites = 0
  rt.isolatedBatchReviewed = false
  rt.isolatedWorkerBatchIds?.clear()
  rt.lastUnverifiedWorkerDetails = []
  rt.contract = null
  rt.checkDispatch = null
  rt.contractTracker = null
  rt.contractLastVerifiedDigests = null
  rt.contractPendingActionId = null
  rt.contractPendingAction = null
  rt.contractWriteLocked = false
  rt.contractEscalation = null
  rt.contractAwaitingReview = false
  rt.contractCheckCallMap?.clear()
  rt.contractCallOwners?.clear()
  if (delivery && deliveriesMap) deliveriesMap.set(rt, delivery)
}

/**
 * Commit the end of an ordinary turn in one synchronous sequence:
 * 1) Record outcome once while turn flags are still intact.
 * 2) Clear turn-scoped runtime state and self-execution epoch.
 * 3) Optionally commit `nextPhase` (e.g. 'planning') and reset executor step counter.
 * 4) Optionally switch the agent model (omitted when idle compaction defers the switch).
 * 5) Synchronously re-project tool visibility using the explicit `sessionId`
 *    (never relying on `state?.sessionId`, which only exists on snapshots).
 */
export function finishOrdinaryTurn({
  sessionId = null,
  agent = null,
  state,
  rt,
  store,
  plannerSelfEpochMap,
  deliveriesMap,
  delivery = null,
  nextPhase = null,
  resetExecutorSteps = false,
  selectPlanner = null,
  syncTools = null,
  scheduleSave = false,
} = {}) {
  const targetSessionId = sessionId || state?.sessionId || agent?.id || null
  if (deliveriesMap) deliveriesMap.delete(rt)
  recordTurnOutcome(state, rt, store)
  clearTurnRuntimeFields(rt, plannerSelfEpochMap, deliveriesMap, delivery)
  if (nextPhase !== null && state) {
    state.phase = nextPhase
  }
  if (resetExecutorSteps && state) {
    state.executorStepsSinceReview = 0
  }
  if (nextPhase !== null && state) {
    state.updatedAt = Date.now()
  }
  if (typeof selectPlanner === 'function') {
    selectPlanner()
  }
  if (targetSessionId && typeof syncTools === 'function') {
    syncTools(targetSessionId, agent)
  }
  if (scheduleSave && store && typeof store.scheduleSave === 'function') {
    store.scheduleSave()
  }
  return { kind: 'committed', sessionId: targetSessionId, phase: state?.phase || null }
}
