import { createContractRuntimeFields, resetContractRuntimeFields } from './contract-runtime.js'
import {
  HANDBACK_TOOL,
  MUTATING_TOOLS,
  REVIEW_BLOCKED_TOOLS,
  SHELL_TOOLS,
  isToolHiddenInReadOnlyPhase,
} from './protocol.js'
import { progressIdentity } from './task-progress.js'
import { commitPhaseTransition } from './session-transitions.js'

/** Create a fresh per-session runtime state object. */
export function createSessionRuntime() {
  return {
    pendingReview: null,
    activeReviewKind: null,
    scheduledReviewAfterStep: null,
    lastStepEnded: null,
    lastAssistantMessageStep: null,
    lastErroredCheckpoint: null,
    planningStepsInPhase: 0,
    planNudgesSentInPhase: 0,
    pendingPlanningNudge: null,
    askQuestionCallId: null,
    compressCallId: null,
    pendingPhaseAnchor: false,
    currentTurn: 0,
    turnGuardStop: null,
    turnDispatchAbort: new AbortController(),
    executorStepsInTurn: 0,
    executorWriteCallsInTurn: 0,
    executorToolCallsInTurn: 0,
    executorFileEditCounts: new Map(),
    inlineThrashNudgeSent: false,
    scheduledReviewKind: null,
    scheduledReviewEfficiency: null,
    plannerSelfExecuting: false,
    plannerSelfSteps: 0,
    plannerSelfModifiedFiles: new Set(),
    plannerSelfScopeWarned: false,
    handoffReviewHint: 'auto',
    hadHandbackInTurn: false,
    toolErrorsInTurn: 0,
    consecutiveToolErrors: 0,
    lastToolErrorSnippet: '',
    hadAutoFailoverInTurn: false,
    hadReviewReworkInTurn: false,
    hadExecutedInTurn: false,
    turnOutcomeRecorded: false,
    executedSelfInTurn: false,
    hadContractInTurn: false,
    hadContractLocalFixInTurn: false,
    contractOutcomeInTurn: null,
    lastBilledInput: 0,
    lastPlannerStepTs: 0,
    lastPlannerRouteKey: '',
    workspaceRoot: '',
    compactedBeforeReturn: false,
    compactedBeforeFinalReview: false,
    compactedForCliffInTurn: false,
    pendingIdleCompact: null,
    compactingNow: false,
    reviewRoundsInTurn: 0,
    directStepsInTurn: 0,
    directToolErrorsInTurn: 0,
    directCallSignatures: new Map(),
    directFailedSignatureCounts: new Map(),
    verifyPendingCalls: new Map(),
    verifyWorkRev: 0,
    lastExecutorError: null,
    usedFallbackInTurn: false,
    activeExecutorRoute: null,
    awaitingExecutorResume: false,
    targetFiles: [],
    modifiedFiles: new Set(),
    toolOutcomes: new Map(),
    isolatedWorkersDispatchedInTurn: 0,
    isolatedWorkerHadFailureInTurn: false,
    isolatedWorkerReviewRequired: false,
    isolatedWorkerModifiedFiles: new Set(),
    isolatedWorkerTargetFiles: [],
    isolatedWorkerVerifyFailed: false,
    isolatedWorkerVerifyMissed: false,
    isolatedWorkerCriteriaOnly: false,
    isolatedWorkerHadThrashing: false,
    isolatedWorkerHardCapped: false,
    isolatedWorkerShellWrites: 0,
    isolatedBatchReviewed: false,
    isolatedWorkerBatchIds: new Set(),
    lateSettledWorkers: [],
    lastUnverifiedWorkerDetails: [],
    verifyNotStartedInTurn: false,
    configGen: 0,
    // Conservative verification evidence: never inferred from model prose.
    verifyEvidence: { status: 'not-requested', command: null, callId: null, detail: null },
    readFilesInTurn: new Set(),
    partialReadFilesInTurn: new Set(),
    pendingReadsInTurn: new Map(),
    inspectedDirsInTurn: new Set(),
    lastOwnerDecision: null,
    lastUserText: '',
    // Session-local, survives phase resets. Only a new user task or a
    // durably confirmed replacement plan can end a planning refusal.
    checkPlanGate: null,
    ...createContractRuntimeFields(),
    // Monotonic per-session user-turn counter. An approval obtained before a
    // new user turn must not be applied afterwards.
    userTurnSeq: 0,
  }
}

/** Reset phase-scoped runtime counters while preserving session-level locks/gates. */
export function resetPhaseRuntimeFields(rt, plannerSelfEpochMap, deliveriesMap, resetDirectRuntime) {
  deliveriesMap.delete(rt)
  rt.pendingReview = null
  rt.activeReviewKind = null
  rt.scheduledReviewAfterStep = null
  rt.planningStepsInPhase = 0
  rt.planNudgesSentInPhase = 0
  rt.pendingPlanningNudge = null
  rt.askQuestionCallId = null
  rt.compressCallId = null
  rt.pendingPhaseAnchor = false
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
  plannerSelfEpochMap.set(rt, Symbol())
  rt.handoffReviewHint = 'auto'
  rt.hadHandbackInTurn = false
  rt.toolErrorsInTurn = 0
  rt.hadAutoFailoverInTurn = false
  rt.hadReviewReworkInTurn = false
  rt.hadExecutedInTurn = false
  rt.turnOutcomeRecorded = false
  rt.executedSelfInTurn = false
  rt.hadContractInTurn = false
  rt.hadContractLocalFixInTurn = false
  rt.contractOutcomeInTurn = null
  rt.compactedBeforeReturn = false
  rt.compactedBeforeFinalReview = false
  rt.pendingIdleCompact = null
  rt.reviewRoundsInTurn = 0
  rt.lastExecutorError = null
  rt.usedFallbackInTurn = false
  rt.activeExecutorRoute = null
  rt.awaitingExecutorResume = false
  rt.targetFiles = []
  rt.modifiedFiles.clear()
  rt.verifyPendingCalls.clear()
  rt.verifyWorkRev = 0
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
  rt.verifyNotStartedInTurn = false
  rt.verifyEvidence = { status: 'not-requested', command: null, callId: null, detail: null }
  rt.readFilesInTurn?.clear()
  rt.partialReadFilesInTurn?.clear()
  rt.pendingReadsInTurn?.clear()
  rt.inspectedDirsInTurn?.clear()
  rt.lastOwnerDecision = null
  resetContractRuntimeFields(rt)
  resetDirectRuntime(rt)
}

/**
 * Compute the sorted list of tool names to hide in read-only Planning/Review phases.
 */
export function computePhaseRestrictedTools(phase, effective, { plannerSelfExecuting = false, rootTools = null } = {}) {
  const candidates = new Set([
    ...MUTATING_TOOLS,
    ...REVIEW_BLOCKED_TOOLS,
    ...SHELL_TOOLS,
    'cua_run_code',
    HANDBACK_TOOL,
  ])
  try {
    const defs = typeof rootTools?.getAll === 'function' ? rootTools.getAll() : []
    if (Array.isArray(defs)) {
      for (const def of defs) {
        if (def?.name && typeof def.name === 'string') candidates.add(def.name)
      }
    }
  } catch { /* ignore */ }
  return [...candidates]
    .filter((name) => name !== 'run_code' && isToolHiddenInReadOnlyPhase(name, phase, effective, { plannerSelfExecuting }))
    .sort()
}

/**
 * Synchronize `tools.restrict({ deny })` for ordinary-mode read-only phases.
 */
export function syncOrdinaryPhaseTools(controller, agent, toolRestrictions, strictAgents) {
  if (!agent?.id || strictAgents.has(agent) || controller.isSubagentSession(agent)) return
  const sessionId = agent.id
  const effective = controller.store.getEffective(sessionId)
  const state = controller.store.getSession(sessionId)
  const rt = controller.runtime.get(sessionId)
  const phase = state?.phase || 'planning'
  const shouldFilter = controller.isReady(effective)
    && Boolean(effective.hideDisallowedToolsInPlan)
    && Boolean(effective.enforceReadOnlyInPlan)
    && ((phase === 'planning' && (!rt?.plannerSelfExecuting || Boolean(effective.blockShellInPlan))) || phase === 'reviewing')
  if (!shouldFilter || typeof agent?.ctx?.tools?.restrict !== 'function') {
    controller._disposeToolRestriction(agent)
    return
  }
  const rootTools = typeof controller._getRootTools === 'function' ? controller._getRootTools() : null
  const deny = computePhaseRestrictedTools(phase, effective, {
    plannerSelfExecuting: Boolean(rt?.plannerSelfExecuting),
    rootTools,
  })
  const key = deny.join(',')
  const existing = toolRestrictions.get(agent)
  if (existing?.key === key) return
  controller._disposeToolRestriction(agent)
  if (deny.length === 0) return
  try {
    const dispose = agent.ctx.tools.restrict({ deny })
    if (typeof dispose === 'function') {
      toolRestrictions.set(agent, { dispose, key })
    }
  } catch { /* host may reject unknown tool names in deny list */ }
}

/**
 * Stop an ordinary-mode turn after a guard denial (aborting dispatch, locking contract,
 * returning phase to planning, syncing tool visibility & model, and cancelling agent).
 */
export function stopOrdinaryTurnOnGuardViolation(controller, agent, { toolName = '', reason = '' } = {}, strictAgents) {
  if (!agent?.id || strictAgents.has(agent) || controller.isSubagentSession(agent)) return
  const sessionId = agent.id
  const rt = controller._runtimeFor(sessionId)
  if (rt.turnGuardStop) return
  const safeTool = String(toolName || '').trim()
  const safeReason = String(reason || 'ORCHESTRATOR_GUARD_VIOLATION').slice(0, 200)
  rt.turnGuardStop = {
    turn: rt.currentTurn || 0,
    userTurnSeq: rt.userTurnSeq || 0,
    toolName: safeTool,
    reason: safeReason,
    ts: Date.now(),
  }
  try { rt.turnDispatchAbort?.abort('ORCHESTRATOR_GUARD_VIOLATION') } catch { /* ignore */ }
  if (rt.contract) {
    rt.contractWriteLocked = true
    rt.contractCancelled = true
    try {
      Promise.resolve(controller.contractRuntime.stopForGuard?.(sessionId, rt, {
        turn: rt.turnGuardStop.turn,
        step: null,
        id: progressIdentity(sessionId, rt.contract),
        userTurnSeq: rt.userTurnSeq,
      })).catch(() => {})
    } catch { /* ignore */ }
  }
  const state = controller.store.ensureSession(sessionId)
  if (state.phase === 'executing' || state.phase === 'reviewing') {
    commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
  }
  rt.plannerSelfExecuting = false
  state.updatedAt = Date.now()
  controller.store.pushHistory(sessionId, {
    type: 'guard_violation',
    summary: `Turn stopped after blocked tool "${safeTool || 'unknown'}"`,
    reason: safeReason,
  })
  controller.store.scheduleSave()
  controller.syncPhaseToolVisibility(agent)
  controller.syncAgentModelForPhase(agent)
  try {
    Promise.resolve(agent.cancel?.({ kind: 'hook', reason: 'ORCHESTRATOR_GUARD_VIOLATION' })).catch(() => {})
  } catch { /* keep turn locked */ }
}
