import { existsSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { formatRoute, toModelSelection, validateRouteAvailable } from './catalog.js'
import { applyContractBind, applyContractReview, CONTRACT_TOOL, evaluateContractEligibility, formatContractSubmitGuidance, resolveContractOwner, validateContractSubmit } from './contract.js'
import { decide, DEFAULT_CONTRACT_QUOTAS, evaluateContractRisks, evaluateContractSpin } from './decision.js'
import { computeSafeInputDigests, digestsEqual, EVIDENCE_STATUS, EvidenceTracker, isSensitivePath } from './evidence.js'
import { estimateSwitchColdCost, getLongContextTierThreshold, parseUsdToPico } from './pricing.js'
import {
  analyzePlanCoverage,
  buildCleanSlateBrief,
  classifyVerifyCommand,
  detectSuggestedVerifyCommand,
  detectTouchedTestFiles,
  evaluateContextCooling,
  evaluateExecutionEfficiency,
  evaluateStallRisk,
  evaluateWorkerSplitAdvice,
  GOVERNANCE_DEFAULTS,
  resolveExecutionMode,
} from './policy.js'
import {
  HANDBACK_TOOL,
  HANDOFF_TOOL,
  MUTATING_TOOLS,
  buildContractProtocolSection,
  buildExecutionAnchor,
  buildExecutionNudge,
  buildExecutorFallbackNotice,
  buildPlannerSelfScopeNotice,
  buildPlanningNudge,
  buildProtocolSection,
  buildReviewNotice,
  checkToolGuard,
  detectMutatingShellCommand,
  extractShellCommand,
  extractVerifySubcommands,
  firstHeading,
  matchVerifyCommand,
  SHELL_TOOLS,
} from './protocol.js'
import {
  buildIsolatedReworkPrompt,
  buildIsolatedWorkerPrompt,
  computeOutOfBoundsFiles,
  extractModifiedFilePaths,
  IsolatedWorkerRegistry,
  mapStopReasonToWorkerStatus,
  normalizeFilePath,
  parseShellFailureFromToolResult,
} from './workers.js'
import { isValidSessionId } from './storage.js'

const REVIEW_QUESTION_ID = 'orchestrator-plan-review'
const APPROVE_LABEL = 'Approve'
const KEEP_PLANNING_LABEL = 'Keep planning'

/**
 * Stateful Orchestrator controller bridging DSH agent lifecycle hooks,
 * tool admission/guards, model switching, Isolated Worker dispatch, and durable session state.
 */
export class OrchestratorController {
  constructor({ store, llm, observations = null, contracts = null, getUserQuestions, getCompaction, getSubagents, getSessionUsd = null, logger, planNudgeAfterSteps = 5, maxPlanNudgesPerPhase = GOVERNANCE_DEFAULTS.maxPlanNudgesPerPhase, executorNudgeAfterSteps = 30, maxFinalReviewRounds = 2, smartUnverifiedWriteThreshold = 3, directRepeatFailThreshold = 3, compactTimeoutMs = 60000, autoIsolatedContextTokens = GOVERNANCE_DEFAULTS.autoIsolatedContextTokens, inlineMaxStepsBeforeReview = GOVERNANCE_DEFAULTS.inlineMaxStepsBeforeReview, workerMaxSteps = GOVERNANCE_DEFAULTS.workerMaxSteps, workerNudgeSteps = GOVERNANCE_DEFAULTS.workerNudgeSteps, workerWrapSteps = GOVERNANCE_DEFAULTS.workerWrapSteps, maxWorkerResumes = GOVERNANCE_DEFAULTS.maxWorkerResumes, plannerSelfMaxFiles = GOVERNANCE_DEFAULTS.plannerSelfMaxFiles, plannerSelfMaxSteps = GOVERNANCE_DEFAULTS.plannerSelfMaxSteps, contractLongCheckPauseMaxMs = 600000 }) {
    this.store = store
    this.llm = llm
    this.observations = observations || null
    this.contracts = contracts || null
    this.getUserQuestions = getUserQuestions || (() => undefined)
    this.getCompaction = getCompaction || (() => undefined)
    this.getSubagents = getSubagents || (() => undefined)
    this.getSessionUsd = typeof getSessionUsd === 'function' ? getSessionUsd : null
    this.logger = logger || console
    this.planNudgeAfterSteps = planNudgeAfterSteps
    this.maxPlanNudgesPerPhase = maxPlanNudgesPerPhase
    this.executorNudgeAfterSteps = executorNudgeAfterSteps
    this.maxFinalReviewRounds = maxFinalReviewRounds
    this.smartUnverifiedWriteThreshold = smartUnverifiedWriteThreshold
    this.directRepeatFailThreshold = directRepeatFailThreshold
    this.compactTimeoutMs = compactTimeoutMs
    this.autoIsolatedContextTokens = autoIsolatedContextTokens
    this.inlineMaxStepsBeforeReview = inlineMaxStepsBeforeReview
    this.workerMaxSteps = workerMaxSteps
    this.workerNudgeSteps = workerNudgeSteps
    this.workerWrapSteps = workerWrapSteps
    this.maxWorkerResumes = maxWorkerResumes
    this.plannerSelfMaxFiles = plannerSelfMaxFiles
    this.plannerSelfMaxSteps = plannerSelfMaxSteps
    this.contractLongCheckPauseMaxMs = Number(contractLongCheckPauseMaxMs) > 0 ? Number(contractLongCheckPauseMaxMs) : 600000
    this.runtime = new Map()
    this._agents = new Map()
    this.workers = new IsolatedWorkerRegistry()
    this._verifyHintCache = new Map()
  }

  _recordObservation(sessionId, effective, event) {
    const mode = effective?.contractMode || 'off'
    if (mode !== 'record' && mode !== 'on') return
    if (!this.observations || typeof this.observations.record !== 'function') return
    try {
      this.observations.record(sessionId, { contractMode: mode, ...event })
    } catch { /* fail-safe: never alter execution */ }
  }

  _filterExistingOutOfBounds(oobFiles, workspaceRoot) {
    if (!Array.isArray(oobFiles) || oobFiles.length === 0) return []
    if (!workspaceRoot || !existsSync(workspaceRoot)) return oobFiles
    return oobFiles.filter((fp) => {
      try {
        return existsSync(join(workspaceRoot, fp))
      } catch {
        return true
      }
    })
  }

  _syncPersistedWorkers(sessionId) {
    const state = this.store.getSession(sessionId)
    if (!state) return
    state.activeWorkers = this.workers.exportRunningForParent(sessionId)
    this.store.scheduleSave()
  }

  _getSuggestedVerifyForRoot(workspaceRoot) {
    if (!workspaceRoot) return null
    if (this._verifyHintCache.has(workspaceRoot)) return this._verifyHintCache.get(workspaceRoot)
    const detected = detectSuggestedVerifyCommand(workspaceRoot)
    this._verifyHintCache.set(workspaceRoot, detected)
    if (this._verifyHintCache.size > 40) {
      const firstKey = this._verifyHintCache.keys().next().value
      if (firstKey) this._verifyHintCache.delete(firstKey)
    }
    return detected
  }

  generateCleanSlateBrief(sessionId, telemetrySummary = null) {
    if (!sessionId) return { ok: false, error: 'sessionId is required.' }
    const session = this.store.getSession(sessionId)
    const effective = this.store.getEffective(sessionId)
    const rt = this.runtime.get(sessionId) || null
    const brief = buildCleanSlateBrief({ sessionId, session, runtime: rt, effective, telemetrySummary })
    const stallRisk = evaluateStallRisk(rt, session)
    return { ok: true, brief, stallRisk }
  }

  _runtimeFor(sessionId) {
    let rt = this.runtime.get(sessionId)
    if (!rt) {
      rt = {
        pendingReview: null,
        activeReviewKind: null,
        scheduledReviewAfterStep: null,
        planningStepsInPhase: 0,
        planNudgesSentInPhase: 0,
        pendingPlanningNudge: null,
        askQuestionCallId: null,
        compressCallId: null,
        pendingPhaseAnchor: false,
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
        contract: null,
        contractTracker: null,
        contractBaselineDigests: {},
        contractLastVerifiedDigests: null,
        contractSubmitRetries: 0,
        contractWave: 0,
        contractStepsWithoutProgress: 0,
        contractSpinNudgedAt: 0,
        contractSpinEscalated: false,
        contractSpinStepSettled: null,
        contractStepHadProgress: false,
        contractPendingSpinAction: null,
        contractPendingSpinAdjudicate: null,
        contractSpinPauseRequired: false,
        contractLongCheckStartedAt: null,
        contractSeenReadDigests: new Map(),
        contractSeenFailedChecks: new Map(),
        contractPendingWriteCalls: new Map(),
        contractPendingExecReadCalls: new Map(),
        contractAdjudicationDone: false,
        contractLatestReview: null,
        contractMissingCreds: false,
        contractPermissionDenied: false,
        contractTransientInfraError: false,
        contractCancelled: false,
        contractApprovalInvalid: false,
        contractUserRequestedReview: false,
        contractQuotas: { ...DEFAULT_CONTRACT_QUOTAS },
        contractDedupedFailures: [],
        contractPendingActionId: null,
        contractPendingAction: null,
        contractCheckCallMap: new Map(),
        contractCallOwners: new Map(),
        // Monotonic per-session user-turn counter. An approval obtained before a
        // new user turn must not be applied afterwards.
        userTurnSeq: 0,
      }
      this.runtime.set(sessionId, rt)
    }
    return rt
  }

  _captureWorkspaceRoot(sessionId, sessionOrAgent) {
    if (!sessionId || !sessionOrAgent) return ''
    const cwd = sessionOrAgent?.session?.header?.cwd || sessionOrAgent?.header?.cwd || sessionOrAgent?.cwd
    if (typeof cwd === 'string' && cwd.trim()) {
      const rt = this._runtimeFor(sessionId)
      rt.workspaceRoot = cwd.trim()
      return rt.workspaceRoot
    }
    return this.runtime.get(sessionId)?.workspaceRoot || ''
  }

  _effectiveCompactThreshold(effective, targetRoute = null) {
    const base = effective?.compactBeforePlannerTokens || 0
    if (base <= 0) return 0
    const route = targetRoute || effective?.planner
    const cliff = route?.model
      ? getLongContextTierThreshold(route.provider, route.model, this.store.getPricingOverrides())
      : null
    if (cliff && cliff > 0) {
      return Math.min(base, Math.max(20000, Math.floor(cliff * 0.80)))
    }
    return base
  }

  bumpConfigGen(sessionId) {
    if (!sessionId) return
    const rt = this.runtime.get(sessionId)
    if (rt) rt.configGen = (rt.configGen || 0) + 1
  }

  _resetPhaseRuntime(rt) {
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
    rt.verifyNotStartedInTurn = false
    rt.verifyEvidence = { status: 'not-requested', command: null, callId: null, detail: null }
    rt.readFilesInTurn?.clear()
    rt.partialReadFilesInTurn?.clear()
    rt.pendingReadsInTurn?.clear()
    rt.inspectedDirsInTurn?.clear()
    rt.lastOwnerDecision = null
    rt.contract = null
    rt.contractTracker = null
    rt.contractBaselineDigests = {}
    rt.contractLastVerifiedDigests = null
    rt.contractSubmitRetries = 0
    rt.contractWave = 0
    rt.contractStepsWithoutProgress = 0
    rt.contractSpinNudgedAt = 0
    rt.contractSpinEscalated = false
    rt.contractSpinStepSettled = null
    rt.contractStepHadProgress = false
    rt.contractPendingSpinAction = null
    rt.contractPendingSpinAdjudicate = null
    rt.contractSpinPauseRequired = false
    rt.contractLongCheckStartedAt = null
    rt.contractSeenReadDigests?.clear()
    rt.contractSeenFailedChecks?.clear()
    rt.contractPendingWriteCalls?.clear()
    rt.contractPendingExecReadCalls?.clear()
    rt.contractAdjudicationDone = false
    rt.contractLatestReview = null
    rt.contractMissingCreds = false
    rt.contractPermissionDenied = false
    rt.contractTransientInfraError = false
    rt.contractCancelled = false
    rt.contractApprovalInvalid = false
    rt.contractUserRequestedReview = false
    rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS }
    rt.contractDedupedFailures = []
    rt.contractPendingActionId = null
    rt.contractPendingAction = null
    rt.contractCheckCallMap?.clear()
    rt.contractCallOwners?.clear()
    this._resetDirectRuntime(rt)
  }

  async stopAllWorkers(sessionId) {
    if (!sessionId) return
    const list = this.workers.listForParent(sessionId).filter((w) => w.status === 'running')
    if (list.length === 0) return
    const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    for (const w of list) {
      if (subagents) {
        try {
          if (typeof subagents.interruptByUser === 'function') {
            await subagents.interruptByUser(w.workerId)
          } else if (typeof subagents.interrupt === 'function') {
            await subagents.interrupt(w.workerId, { kind: 'user' })
          }
        } catch (err) {
          this.logger?.warn?.('[dsh-orchestrator] Failed to interrupt worker %s: %s', w.workerId, err instanceof Error ? err.message : String(err))
        }
      }
      this.workers.markSettled(w.workerId, { status: 'stopped', stopReason: 'aborted' })
    }
  }

  clearRuntime(sessionId) {
    void this.stopAllWorkers(sessionId)
    this.runtime.delete(sessionId)
    this.workers.clearParent(sessionId)
  }

  /** Report live DSH host service availability for UI health indicators and smoke checks. */
  getHostCapabilities() {
    const comp = typeof this.getCompaction === 'function' ? this.getCompaction() : null
    const sub = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    let spawnProvider = false
    if (sub && typeof sub.getProvider === 'function') {
      try { spawnProvider = Boolean(sub.getProvider('spawn')) } catch { spawnProvider = false }
    }
    return {
      compaction: Boolean(comp && typeof comp.compactNow === 'function'),
      subagents: Boolean(sub && typeof sub.startActivation === 'function'),
      spawnProvider,
      contractReady: true,
    }
  }

  isSubagentSession(sessionOrAgent) {
    if (!sessionOrAgent) return false
    const sid = sessionOrAgent.id || sessionOrAgent.sessionId
    if (sid && this.workers.isManagedWorker(sid)) return true
    const hdr = sessionOrAgent.session?.header || sessionOrAgent.header
    if (hdr?.origin === 'subagent' || sessionOrAgent.origin === 'subagent') return true
    return false
  }

  resolveParentSessionId(session) {
    if (!session?.id) return null
    const managedParent = this.workers.getParentSessionId(session.id)
    if (managedParent) return managedParent
    const hdr = session.header || session.session?.header
    const isSubagent = hdr?.origin === 'subagent' || session.origin === 'subagent'
    if (!isSubagent) return null
    const hdrParent = hdr?.parentSession || session.parentSession
    return typeof hdrParent === 'string' && hdrParent.trim() ? hdrParent.trim() : null
  }

  isManagedWorker(sessionId) {
    return this.workers.isManagedWorker(sessionId)
  }

  _hasUnmanagedRunningSubagent(sessionId, rt) {
    if (rt?.spawnedSubagentInExec === true) return true
    const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    if (subagents && typeof subagents.list === 'function') {
      try {
        for (const s of subagents.list()) {
          if (!s) continue
          const parentId = s.parentId || s.parentSessionId
          if (parentId !== sessionId) continue
          const sid = s.id || s.childId
          if (sid && this.workers.isManagedWorker(sid)) continue
          if (['running', 'active', 'busy'].includes(String(s.status || '').toLowerCase())) {
            return true
          }
        }
      } catch { /* ignore */ }
    }
    return false
  }

  onChildSessionEvent(session, event, parentSessionId) {
    if (!session?.id || !event) return
    const w = this.workers.recordChildEvent(session.id, event)
    if (!w || w.status !== 'running' || event.type !== 'assistant/message') return
    const pid = parentSessionId || this.workers.getParentSessionId(session.id)
    if (!pid) return
    const rt = this._runtimeFor(pid)
    const effective = this.store.getEffective(pid)
    const waveSteps = w.waveSteps ?? w.steps
    const waveCalls = w.waveToolCalls ?? w.toolCalls
    const waveErrors = w.waveToolErrors ?? w.toolErrors
    const eff = evaluateExecutionEfficiency({
      steps: waveSteps,
      toolCalls: waveCalls,
      fileEditCounts: w.fileEditCounts,
      toolErrors: waveErrors,
      hardCapped: w.hardCapped,
    })
    const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    const parentAgent = this._agents.get(pid)

    if (this.workerMaxSteps > 0 && waveSteps >= this.workerMaxSteps && !w.hardCapped) {
      w.hardCapped = true
      w.hardCapReason = `Exceeded hard step ceiling (${waveSteps}/${this.workerMaxSteps} steps${w.reworkCount > 0 ? `, total ${w.steps}` : ''})`
      rt.isolatedWorkerHardCapped = true
      rt.isolatedWorkerHadThrashing = true
      this.store.pushHistory(pid, {
        type: 'worker_hard_cap',
        fromModel: w.executor || formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: `Worker ${w.workerId.slice(0, 12)} hit ${waveSteps}-step wave ceiling${w.reworkCount > 0 ? ` (${w.steps} total)` : ''}`,
        reason: eff.signals.join('; ') || w.hardCapReason,
      })
      this.store.scheduleSave()
      if (subagents) {
        if (typeof subagents.interruptByUser === 'function') {
          void Promise.resolve(subagents.interruptByUser(w.workerId)).catch(() => {})
        } else if (typeof subagents.interrupt === 'function') {
          void Promise.resolve(subagents.interrupt(w.workerId, { kind: 'user' })).catch(() => {})
        } else if (parentAgent && typeof subagents.sendMessage === 'function') {
          void Promise.resolve(subagents.sendMessage(parentAgent, w.workerId, [{
            type: 'text',
            text: `[orchestrator: hard stop] ${waveSteps} steps reached. Stop immediately and return your factual status report now.`,
          }])).catch(() => {})
        }
      }
      return
    }

    if (parentAgent && subagents && typeof subagents.sendMessage === 'function') {
      const hottest = eff.hottestFile
      if (w.pacingNudgesSent === 0 && (waveSteps >= this.workerNudgeSteps || (waveSteps >= 15 && hottest && hottest.edits >= 8))) {
        w.pacingNudgesSent = 1
        const hotMsg = hottest && hottest.edits >= 8
          ? ` File "${hottest.path}" has been edited ${hottest.edits}× already — use a whole-block edit or script.`
          : ''
        void Promise.resolve(subagents.sendMessage(parentAgent, w.workerId, [{
          type: 'text',
          text: `[orchestrator: worker pacing] ${waveSteps} steps reached.${hotMsg} Batch remaining reads/edits in parallel, run verification verbatim in ONE \`&&\` command, and conclude cleanly.`,
        }])).catch(() => {})
      } else if (w.pacingNudgesSent === 1 && waveSteps >= this.workerWrapSteps) {
        w.pacingNudgesSent = 2
        void Promise.resolve(subagents.sendMessage(parentAgent, w.workerId, [{
          type: 'text',
          text: `[orchestrator: worker wrap-up] ${waveSteps} steps reached (hard stop at ${this.workerMaxSteps}). Finish verification and send your final report within 2–3 steps.`,
        }])).catch(() => {})
      }
    }
  }

  _settleWorker(sessionId, workerId, { stopReason = null, error = null } = {}) {
    const mapped = mapStopReasonToWorkerStatus(stopReason, error)
    const settled = this.workers.markSettled(workerId, {
      status: mapped.status,
      error,
      stopReason,
    })
    if (!settled) return null
    const effective = this.store.getEffective(sessionId)
    const rt = this._runtimeFor(sessionId)
    rt.planningStepsInPhase = 0
    rt.planNudgesSentInPhase = 0
    rt.pendingPlanningNudge = null
    if (mapped.status === 'failed' || mapped.status === 'stopped') {
      rt.isolatedWorkerHadFailureInTurn = true
    }
    const settledTurnFiles = settled.turnModifiedFiles || settled.modifiedFiles
    for (const fp of settledTurnFiles) {
      rt.isolatedWorkerModifiedFiles.add(fp)
    }
    rt.isolatedWorkerShellWrites = (rt.isolatedWorkerShellWrites || 0) + (settled.waveShellWriteCalls || 0)
    if (settled.verifyStatus === 'failed') {
      rt.isolatedWorkerVerifyFailed = true
    } else if (settled.verifyStatus === 'criteria-only') {
      rt.isolatedWorkerCriteriaOnly = true
    } else if (settled.verifyNotStarted || (settled.verifyCommand && (settled.verifyStatus === 'not-observed' || settled.verifyStatus === 'unknown' || settled.verifyStatus === 'observed-pending'))) {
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
    if (settled.toolErrors > 0) {
      rt.toolErrorsInTurn = (rt.toolErrorsInTurn || 0) + settled.toolErrors
    }
    this._syncPersistedWorkers(sessionId)
    const execLabel = settled.executor || formatRoute(effective.executor)
    const planLabel = formatRoute(effective.planner)
    if (mapped.historyType === 'isolated_complete') {
      const fileLabel = settled.modifiedFiles.size === 0 && (settled.shellWriteCalls || 0) > 0
        ? 'shell-scripted edits'
        : `${settled.modifiedFiles.size} files`
      this.store.pushHistory(sessionId, {
        type: 'isolated_complete',
        fromModel: execLabel,
        toModel: planLabel,
        summary: `Worker finished (${settled.steps} steps, ${fileLabel}): ${settled.summary}`,
      })
    } else if (mapped.historyType === 'isolated_stopped') {
      this.store.pushHistory(sessionId, {
        type: 'isolated_stopped',
        fromModel: execLabel,
        toModel: planLabel,
        summary: `Stopped Worker ${workerId.slice(0, 12)}: ${settled.summary}`,
      })
    } else {
      const reasonStr = error
        ? String(error).slice(0, 180)
        : (stopReason ? `stopReason: ${stopReason}` : 'Worker failed')
      this.store.pushHistory(sessionId, {
        type: 'isolated_failed',
        fromModel: execLabel,
        toModel: planLabel,
        summary: `Worker failed: ${settled.summary}`,
        reason: reasonStr,
      })
    }
    this.store.scheduleSave()
    return settled
  }

  onSubagentEnd(info) {
    const childId = info?.childId || info?.sessionId || info?.id
    if (!childId) return
    const parentId = this.workers.getParentSessionId(childId)
    if (!parentId) return
    const stopReason = info?.stopReason ?? info?.reason ?? info?.outcome ?? null
    const error = info?.error ? String(info.error) : null
    this._settleWorker(parentId, childId, { stopReason, error })
  }

  /**
   * Called once after the store is loaded at plugin init. Runtime-only counters
   * (checkpoint schedule, consecutive tool errors, pending review) do not survive
   * a process restart. Keeping a persisted `executing` phase would produce an
   * Executor turn with no failover/checkpoint guards, so fall back to Planning
   * and record why. Idempotent: only touches sessions still marked executing.
   */
  reconcileColdRestart() {
    let reconciled = 0
    const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    for (const [sessionId, state] of Object.entries(this.store.data.sessions || {})) {
      if (!state) continue
      const ledger = this.contracts?.loadSessionSync?.(sessionId)
      if (ledger?.pendingActionId) {
        this.store.pushHistory(sessionId, {
          type: 'cold_restart',
          fromModel: '(contract)',
          toModel: '(planner)',
          summary: `Cold restart: unresolved pending contract action ${ledger.pendingActionId} preserved`,
        })
        reconciled += 1
      } else if (ledger && !ledger.pendingActionId && (ledger.workStatus === 'running' || ledger.workStatus === 'reviewing')) {
        const pausedLedger = this.contracts?.pauseActiveOnColdRestartSync?.(sessionId)
        if (pausedLedger) {
          this.store.pushHistory(sessionId, {
            type: 'cold_restart',
            fromModel: '(contract)',
            toModel: '(planner)',
            summary: `Cold restart: interrupted contract ${pausedLedger.taskId} paused (${pausedLedger.verificationStatus}); review or re-submit from Planning`,
          })
          reconciled += 1
        }
      }

      if (Array.isArray(state.activeWorkers) && state.activeWorkers.length > 0) {
        const remainingActive = []
        for (const pw of state.activeWorkers) {
          let hostStatus = null
          try {
            if (subagents && typeof subagents.getStatus === 'function') {
              hostStatus = subagents.getStatus(pw.workerId)
            } else if (subagents && typeof subagents.list === 'function') {
              const list = subagents.list()
              if (Array.isArray(list)) hostStatus = list.find((item) => (item?.childId || item?.id || item?.sessionId) === pw.workerId) || null
            }
          } catch {
            hostStatus = null
          }
          const isAlive = Boolean(hostStatus && (hostStatus.status === 'running' || hostStatus.running === true || hostStatus.active === true))
          if (isAlive) {
            this.workers.restorePersisted(sessionId, pw, 'running')
            remainingActive.push(pw)
            this.store.pushHistory(sessionId, {
              type: 'worker_reattached',
              fromModel: pw.executor || '(executor)',
              toModel: '(planner)',
              summary: `Reattached running Worker ${pw.workerId.slice(0, 12)}: ${pw.summary || 'isolated task'}`,
            })
          } else {
            this.workers.restorePersisted(sessionId, pw, 'interrupted_restart')
            this.store.pushHistory(sessionId, {
              type: 'cold_restart',
              fromModel: pw.executor || '(executor)',
              toModel: '(planner)',
              summary: `Worker ${pw.workerId.slice(0, 12)} interrupted by host restart: ${pw.summary || 'isolated task'}`,
            })
          }
          reconciled += 1
        }
        state.activeWorkers = remainingActive
        state.updatedAt = Date.now()
      }

      if (state.phase === 'direct') {
        if (state.directOnce) {
          state.phase = 'planning'
          state.directOnce = false
          state.updatedAt = Date.now()
          reconciled += 1
        }
        continue
      }
      if (state.phase !== 'executing' && state.phase !== 'reviewing') continue
      const prevPhase = state.phase
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.handoffsInTurn = 0
      state.updatedAt = Date.now()
      this.store.pushHistory(sessionId, {
        type: 'cold_restart',
        fromModel: prevPhase === 'reviewing' ? '(reviewer)' : '(executor)',
        toModel: '(planner)',
        summary: 'Cold restart: resumed in Planning phase (runtime counters were not persisted)',
      })
      this.clearRuntime(sessionId)
      reconciled += 1
    }
    if (reconciled > 0) this.store.scheduleSave()
    return reconciled
  }

  getSnapshot(sessionId) {
    const effective = this.store.getEffective(sessionId)
    const session = sessionId ? this.store.getSession(sessionId) : undefined
    const rt = sessionId ? this.runtime.get(sessionId) : undefined
    const caps = this.getHostCapabilities()
    const modifiedFiles = rt?.modifiedFiles ? [...rt.modifiedFiles] : []
    const tgtFiles = rt?.targetFiles?.length ? rt.targetFiles : (rt?.isolatedWorkerTargetFiles || [])
    const combinedModFiles = [...new Set([...modifiedFiles, ...(rt?.isolatedWorkerModifiedFiles || [])])]
    const coverage = analyzePlanCoverage(tgtFiles, combinedModFiles, rt?.workspaceRoot || '')
    const testAudit = detectTouchedTestFiles(combinedModFiles, tgtFiles, rt?.workspaceRoot || '')
    const outOfBoundsFiles = this._filterExistingOutOfBounds(
      computeOutOfBoundsFiles(modifiedFiles, rt?.targetFiles || [], rt?.workspaceRoot || ''),
      rt?.workspaceRoot || '',
    )
    const billedInput = rt?.lastBilledInput || 0
    const tierCliff = effective?.planner?.model
      ? getLongContextTierThreshold(effective.planner.provider, effective.planner.model, this.store.getPricingOverrides())
      : null
    const cooling = evaluateContextCooling({
      billedInput,
      lastPlannerStepTs: rt?.lastPlannerStepTs || 0,
    })
    const stallRisk = evaluateStallRisk(rt, session)
    const suggestedVerify = this._getSuggestedVerifyForRoot(rt?.workspaceRoot || '')
    const contextHealth = session
      ? {
          billedInput,
          plannerWarm: Boolean(rt?.lastPlannerStepTs && !cooling.cooled),
          plannerAgeSec: cooling.idleSec,
          cooled: cooling.cooled,
          coolingIdleSec: cooling.idleSec,
          suggestSlimOnCooling: cooling.suggestSlim,
          tierCliffTokens: tierCliff || null,
          approachingCliff: Boolean(tierCliff && billedInput >= tierCliff * 0.75),
          recommendSlim: Boolean(billedInput >= 120000),
          canCompact: Boolean(caps.compaction),
          autoIsolatedActive: Boolean(caps.subagents && caps.spawnProvider && (effective.executionMode || 'auto') === 'auto' && this.autoIsolatedContextTokens > 0 && billedInput >= this.autoIsolatedContextTokens),
        }
      : null
    const ledger = sessionId && this.contracts ? this.contracts.getCached(sessionId) : null
    const contractSummary = ledger
      ? {
          taskId: ledger.taskId,
          contractRev: ledger.contractRev,
          workRev: ledger.workRev,
          owner: ledger.owner,
          workStatus: ledger.workStatus,
          verificationStatus: ledger.verificationStatus,
          verifiedItems: (ledger.items || []).filter((i) => i.status === 'passed').length,
          totalItems: (ledger.items || []).length,
          pendingActionId: ledger.pendingActionId || null,
          pendingUnblockReasons: (ledger.riskIds || []),
        }
      : null
    return {
      global: this.store.getGlobal(),
      effective,
      pricingOverrides: this.store.getPricingOverrides(),
      hostCapabilities: caps,
      session: session
        ? {
            ...session,
            hasPendingReview: Boolean(rt?.pendingReview),
            pendingReviewKind: rt?.pendingReview?.kind || null,
            // Exposed for the UI: verification is only ever observed, never assumed.
            verification: rt?.verifyEvidence || null,
            contract: contractSummary,
            lastExecutorError: rt?.lastExecutorError || null,
            modifiedFiles,
            outOfBoundsFiles,
            missedTargetFiles: coverage.missedTargetFiles,
            touchedTestFiles: testAudit.touchedTestFiles,
            undeclaredTestFiles: testAudit.undeclaredTestFiles,
            stallRisk,
            suggestedVerifyCommand: suggestedVerify,
            lastBilledInput: billedInput,
            contextHealth,
            workers: this.workers.listForParent(sessionId),
          }
        : null,
    }
  }

  listSessionsSummary() {
    const out = []
    for (const [id, s] of Object.entries(this.store.data.sessions)) {
      const effective = this.store.getEffective(id)
      const rt = this.runtime.get(id)
      out.push({
        sessionId: id,
        enabled: effective.enabled,
        phase: s.phase,
        directOnce: Boolean(s.directOnce),
        planner: effective.planner,
        executor: effective.executor,
        fallbackExecutor: effective.fallbackExecutor || null,
        reviewer: effective.reviewer || null,
        activePlanSummary: s.activePlanSummary,
        finalReview: effective.finalReview,
        reviewEverySteps: effective.reviewEverySteps,
        enforceReadOnlyInPlan: effective.enforceReadOnlyInPlan,
        compactBeforePlannerTokens: effective.compactBeforePlannerTokens,
        failoverConsecutiveErrors: effective.failoverConsecutiveErrors,
        executorStepsSinceReview: s.executorStepsSinceReview,
        totalHandoffs: s.totalHandoffs,
        completedTurns: s.completedTurns || 0,
        firstPassTurns: s.firstPassTurns || 0,
        autoFailoverCount: s.autoFailoverCount || 0,
        updatedAt: s.updatedAt,
        historyCount: s.history.length,
        // Same source as the detail snapshot; only observed states, never inferred.
        verification: rt?.verifyEvidence || null,
        lastExecutorError: rt?.lastExecutorError || null,
        activeWorkerCount: this.workers.countRunning(id),
        workerCount: this.workers.listForParent(id).length,
      })
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return out
  }

  isReady(effective) {
    return Boolean(effective && effective.enabled && effective.planner && effective.executor)
  }

  /**
   * Atomically validate and switch `agent.model` to `route` without throwing.
   * All state-transition callers invoke this BEFORE mutating phase/counters/history.
   */
  _trySelectModel(agent, route) {
    if (!agent?.model || typeof agent.model.select !== 'function') {
      return { ok: false, error: 'Agent model controller unavailable.' }
    }
    const sel = toModelSelection(route)
    if (!sel) {
      return { ok: false, error: 'Invalid model route.' }
    }
    const avail = validateRouteAvailable(this.llm, route)
    if (!avail.ok) {
      this.logger?.warn?.('[dsh-orchestrator] %s', avail.error)
      return { ok: false, error: avail.error }
    }
    try {
      agent.model.select(sel)
      return { ok: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.logger?.warn?.('[dsh-orchestrator] model.select failed: %s', msg)
      return { ok: false, error: msg }
    }
  }

  /** Sync an idle/live agent's model selection to match its current phase when enabled. */
  syncAgentModelForPhase(agent) {
    if (!agent || !agent.model) return false
    if (this.isSubagentSession(agent)) return false
    const effective = this.store.getEffective(agent.id)
    if (!this.isReady(effective)) return false
    const state = this.store.ensureSession(agent.id)
    const rt = this.runtime.get(agent.id)
    const target = state.phase === 'executing'
      ? (rt?.activeExecutorRoute || effective.executor)
      : (state.phase === 'direct'
        ? effective.executor
        : (state.phase === 'reviewing' ? (effective.reviewer || effective.planner) : effective.planner))
    return this._trySelectModel(agent, target).ok
  }

  _toolSignature(toolName, rawArgs) {
    const name = String(toolName || 'tool').trim() || 'tool'
    if (SHELL_TOOLS.has(name)) {
      const cmd = extractShellCommand(rawArgs)
      if (typeof cmd === 'string' && cmd.trim()) {
        return `${name}:${cmd.trim().replace(/\s+/g, ' ').slice(0, 120)}`
      }
      return name
    }
    let parsed = rawArgs
    if (typeof rawArgs === 'string') {
      try { parsed = JSON.parse(rawArgs) } catch { parsed = null }
    }
    if (parsed && typeof parsed === 'object') {
      const p = parsed.file_path ?? parsed.path ?? parsed.filePath ?? parsed.target_file ?? parsed.targetFile
      if (typeof p === 'string' && p.trim()) {
        return `${name}:${p.trim().slice(0, 120)}`
      }
    }
    return name
  }

  _resetDirectRuntime(rt) {
    rt.directStepsInTurn = 0
    rt.directToolErrorsInTurn = 0
    rt.consecutiveToolErrors = 0
    rt.lastToolErrorSnippet = ''
    rt.directCallSignatures.clear()
    rt.directFailedSignatureCounts.clear()
  }

  /**
   * Toggle Direct Executor mode (`mode`: `true` sticky, `'once'` next turn only, `false` back to Orchestrated).
   * Keeps systemPrompt and tool admission untouched so KV cache is preserved across mode switches.
   * Idempotent: repeated identical calls do not append duplicate timeline entries.
   */
  setDirectMode(sessionId, mode, agent) {
    if (!sessionId) return { ok: false, error: 'sessionId is required.' }
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) {
      return { ok: false, error: 'Orchestrator must be enabled with both Planner and Executor routes configured.' }
    }
    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    const liveAgent = agent || this._agents.get(sessionId)

    if (mode === true || mode === 'once') {
      const avail = validateRouteAvailable(this.llm, effective.executor)
      if (!avail.ok) return { ok: false, error: `Executor route unavailable: ${avail.error}` }
      const nextOnce = mode === 'once'
      if (state.phase === 'direct' && Boolean(state.directOnce) === nextOnce) {
        if (liveAgent?.model) {
          const selRes = this._trySelectModel(liveAgent, effective.executor)
          if (!selRes.ok) return { ok: false, error: selRes.error }
        }
        return { ok: true, mode, phase: state.phase, directOnce: state.directOnce, unchanged: true }
      }
      if (liveAgent?.model) {
        const selRes = this._trySelectModel(liveAgent, effective.executor)
        if (!selRes.ok) return { ok: false, error: selRes.error }
      }
      const prevPhase = state.phase
      const prevRoute = prevPhase === 'executing' || prevPhase === 'direct'
        ? (rt.activeExecutorRoute || effective.executor)
        : (prevPhase === 'reviewing' ? (effective.reviewer || effective.planner) : effective.planner)
      rt.pendingReview = null
      rt.activeReviewKind = null
      rt.scheduledReviewAfterStep = null
      rt.planningStepsInPhase = 0
      rt.planNudgesSentInPhase = 0
      rt.pendingPlanningNudge = null
      rt.pendingPhaseAnchor = false
      rt.pendingIdleCompact = null
      rt.lastExecutorError = null
      rt.awaitingExecutorResume = false
      rt.activeExecutorRoute = null
      rt.executorStepsInTurn = 0
      rt.executorWriteCallsInTurn = 0
      rt.handoffReviewHint = 'auto'
      rt.toolErrorsInTurn = 0
      this._resetDirectRuntime(rt)

      state.phase = 'direct'
      state.directOnce = nextOnce
      state.executorStepsSinceReview = 0
      state.entered = true
      state.updatedAt = Date.now()
      const summary = nextOnce ? 'Direct Executor (next turn only)' : 'Direct Executor mode'
      const lastHist = Array.isArray(state.history) && state.history.length > 0 ? state.history[state.history.length - 1] : null
      if (prevPhase === 'direct' && lastHist && lastHist.type === 'direct_enter' && (Date.now() - (lastHist.ts || 0)) < 30_000) {
        lastHist.summary = summary
        lastHist.ts = Date.now()
      } else {
        this.store.pushHistory(sessionId, {
          type: 'direct_enter',
          fromModel: formatRoute(prevRoute),
          toModel: formatRoute(effective.executor),
          summary,
        })
      }
      this.store.scheduleSave()
      return { ok: true, mode, phase: state.phase, directOnce: state.directOnce }
    }

    // Exit Direct mode cleanly back to Orchestrated Planning (no [plan review] injection).
    // If the session is already in Orchestrated mode (including active executing/reviewing),
    // do NOT interrupt it — preserve phase, model, checkpoint count, and review state.
    if (state.phase !== 'direct' && !state.directOnce) {
      return { ok: true, mode: false, phase: state.phase, directOnce: false, unchanged: true }
    }
    if (liveAgent?.model) {
      const selRes = this._trySelectModel(liveAgent, effective.planner)
      if (!selRes.ok) return { ok: false, error: selRes.error }
    }
    const wasDirect = state.phase === 'direct'
    state.phase = 'planning'
    state.directOnce = false
    state.executorStepsSinceReview = 0
    state.updatedAt = Date.now()
    this._resetPhaseRuntime(rt)
    rt.configGen = (rt.configGen || 0) + 1

    if (wasDirect) {
      this.store.pushHistory(sessionId, {
        type: 'direct_exit',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: 'Returned to Orchestrated mode (Planning)',
      })
    }
    this.store.scheduleSave()
    return { ok: true, mode: false, phase: state.phase, directOnce: false }
  }

  /** Called when the user manually changes Executor route mid-execution so the next user message resumes cleanly. */
  onExecutorRouteUpdated(sessionId) {
    if (!sessionId) return
    const state = this.store.getSession(sessionId)
    const rt = this.runtime.get(sessionId)
    if (!rt) return
    rt.lastExecutorError = null
    rt.activeExecutorRoute = null
    if (state?.phase === 'executing') {
      rt.awaitingExecutorResume = true
    }
  }

  onAgentCreated(agent) {
    if (!agent) return
    const sessionId = agent.id
    if (this.isSubagentSession(agent)) return
    this._agents.set(sessionId, agent)
    this._runtimeFor(sessionId)
    this._captureWorkspaceRoot(sessionId, agent)
    const effective = this.store.getEffective(sessionId)
    if (this.isReady(effective)) {
      const state = this.store.ensureSession(sessionId)
      state.entered = true
      this.syncAgentModelForPhase(agent)
      this.store.scheduleSave()
    }
  }

  onAgentDisposed(agent) {
    if (!agent) return
    this._agents.delete(agent.id)
    this.clearRuntime(agent.id)
    const s = this.store.getSession(agent.id)
    if (s && this.store.isEmptyUnusedSession(s)) {
      delete this.store.data.sessions[agent.id]
    }
  }

  /**
   * Fires inside agent.preStep() when the driver actually claims an inbox item
   * (either `next-step` steer or `next-turn` queued input) before reading `model.current()`.
   * Queuing a `next-turn` prompt while Executor is running therefore does NOT interrupt
   * the active turn prematurely.
   */
  onInboxClaimed(agent, message, _turn) {
    if (!agent || !message) return
    if (this.isSubagentSession(agent)) return
    if (message.source?.kind !== 'user') return
    const turnRt = this._runtimeFor(agent.id)
    turnRt.userTurnSeq = (turnRt.userTurnSeq || 0) + 1
    turnRt.compactedForCliffInTurn = false
    let capturedUserText = ''
    let capturedUserReview = false
    if (Array.isArray(message.content)) {
      capturedUserText = message.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim()
      if (capturedUserText) {
        capturedUserReview = /\b(?:review|audit)\b|(?:审查|复核|核查|复审|终审)/i.test(capturedUserText)
      }
    }
    const existingState = this.store.getSession(agent.id)
    const isExecutorResume = Boolean(existingState?.phase === 'executing' && turnRt.awaitingExecutorResume)
    if (capturedUserText) {
      if (isExecutorResume) {
        if (capturedUserReview) {
          turnRt.contractUserRequestedReview = true
          if (turnRt.contract) turnRt.contract.userRequestedReview = true
        }
      } else {
        turnRt.lastUserText = capturedUserText
        turnRt.contractUserRequestedReview = capturedUserReview
      }
    }
    this._captureWorkspaceRoot(agent.id, agent)
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    const prevPhase = state.phase

    if (prevPhase === 'direct') {
      this._resetPhaseRuntime(rt)
      if (capturedUserText) {
        rt.lastUserText = capturedUserText
        rt.contractUserRequestedReview = capturedUserReview
      }
      state.executorStepsSinceReview = 0
      state.handoffsInTurn = 0
      state.entered = true
      state.updatedAt = Date.now()
      this._trySelectModel(agent, effective.executor)
      this.store.scheduleSave()
      return
    }

    if (prevPhase === 'executing' && rt.awaitingExecutorResume) {
      rt.awaitingExecutorResume = false
      rt.lastExecutorError = null
      rt.pendingIdleCompact = null
      if (capturedUserReview) {
        rt.contractUserRequestedReview = true
        if (rt.contract) rt.contract.userRequestedReview = true
      }
      const resumeRoute = rt.activeExecutorRoute || effective.executor
      this._trySelectModel(agent, resumeRoute)
      this.store.scheduleSave()
      return
    }

    const wasExecuting = prevPhase === 'executing'
    const wasReviewing = prevPhase === 'reviewing'
    const wasSelfExecuting = Boolean(prevPhase === 'planning' && rt.plannerSelfExecuting)
    const prevExecutorRoute = rt.activeExecutorRoute || effective.executor
    let interruptSnapshot = null
    if (wasExecuting || wasReviewing || wasSelfExecuting) {
      const prevSummary = rt.contractTracker ? rt.contractTracker.summarize() : null
      const prevChecks = rt.contractTracker
        ? [...rt.contractTracker.checks.values()].map((c) => ({
            id: c.id,
            status: c.status,
            reason: c.reason || null,
            execCategory: c.execCategory || null,
          }))
        : []
      const modFiles = [...new Set([...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || []), ...(rt.isolatedWorkerModifiedFiles || [])])]
      interruptSnapshot = Object.freeze({
        contract: rt.contract ? {
          taskId: rt.contract.taskId,
          generation: rt.contract.generation || 1,
          contractRev: rt.contract.contractRev,
          workRev: rt.contract.workRev,
          owner: rt.contract.owner,
          summary: rt.contract.summary || state.activePlanSummary || '',
        } : null,
        modifiedFiles: modFiles,
        verification: rt.verifyEvidence ? { ...rt.verifyEvidence } : null,
        checks: prevChecks,
        regressionStatus: prevSummary?.regressionStatus || null,
        pendingActionId: rt.contractPendingActionId || null,
        inFlightCalls: (prevSummary?.inFlightCount || 0) + (rt.verifyPendingCalls?.size || 0),
        newUserInput: capturedUserText ? capturedUserText.slice(0, 240) : '',
      })
      if (rt.contract && rt.contractTracker && this.contracts) {
        void this._persistContractState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: prevSummary?.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['user_interrupt'],
          ...(rt.contractPendingActionId ? { pendingActionId: rt.contractPendingActionId } : {}),
          outcome: 'user_interrupt',
        }).catch(() => {})
      }
    }
    this._resetPhaseRuntime(rt)
    if (capturedUserText) {
      rt.lastUserText = capturedUserText
      rt.contractUserRequestedReview = capturedUserReview
    }

    if (wasExecuting || wasReviewing || wasSelfExecuting) {
      rt.pendingReview = { kind: 'user_interrupt', interruptSnapshot }
      this.store.pushHistory(sessionId, {
        type: 'user_interrupt',
        fromModel: formatRoute(wasReviewing ? (effective.reviewer || effective.planner) : (wasSelfExecuting ? effective.planner : prevExecutorRoute)),
        toModel: formatRoute(effective.planner),
        summary: state.activePlanSummary || (wasReviewing ? 'User interrupted final review' : 'User interrupted execution'),
      })
    }

    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    state.handoffsInTurn = 0
    state.entered = true
    state.updatedAt = Date.now()
    rt.scheduledReviewAfterStep = null

    this._trySelectModel(agent, effective.planner)
    this.store.scheduleSave()
  }

  /**
   * Fires at each proposed step before the LLM call.
   * Note: `preStep()` has already captured `modelSelection` for THIS step.
   * So any scheduled checkpoint pre-selects Planner here for the NEXT step,
   * and `onSessionEvent('step/end')` flips `phase` to `'planning'` cleanly.
   */
  async onPreStep({ agent, messages, step, signal }, next) {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted) return decision
    if (!agent || this.isSubagentSession(agent)) return decision

    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return decision

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)

    if (rt.contractSpinPauseRequired && rt.contract && rt.contractTracker) {
      rt.contractSpinPauseRequired = false
      if (!signal?.aborted && !rt.contractCancelled) {
        const sum = rt.contractTracker.summarize()
        await this._persistContractState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['spin_escalated'],
          outcome: 'pause',
        })
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
      }
      return { kind: 'reject', reason: 'contract_spin_paused' }
    }

    if (state.phase === 'planning') {
      if (rt.contractPendingSpinAdjudicate && rt.contract && rt.contractTracker) {
        const adjInfo = rt.contractPendingSpinAdjudicate
        rt.contractPendingSpinAdjudicate = null
        if (signal?.aborted || rt.contractCancelled || adjInfo.taskId !== rt.contract.taskId || adjInfo.generation !== (rt.contract.generation || 1)) {
          return { kind: 'reject', reason: 'cancelled' }
        }
        const sum = rt.contractTracker.summarize()
        let pendingActionId = null
        if (this.contracts) {
          const actionId = `${rt.contract.taskId}:g${rt.contract.generation}:w${rt.contractWave}:planner_adjudicate:spin${adjInfo.steps}`
          const beg = await this.contracts.beginAction(sessionId, actionId, 'adjudicate')
          if (!beg?.ok) {
            await this._persistContractState(sessionId, rt, {
              workStatus: 'paused',
              verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
              riskIds: ['spin_escalated', beg?.error || 'ledger_begin_failed'],
              outcome: 'pause',
            }).catch(() => false)
            this._finalizeTurn(state, rt)
            state.phase = 'planning'
            state.executorStepsSinceReview = 0
            rt.plannerSelfExecuting = false
            state.updatedAt = Date.now()
            this.store.scheduleSave()
            return { kind: 'reject', reason: 'contract_spin_paused' }
          }
          pendingActionId = actionId
          rt.contractPendingActionId = actionId
          rt.contractPendingAction = {
            actionId,
            action: 'planner_adjudicate',
            evidenceIds: [],
            wave: rt.contractWave,
            observedCheckIds: new Set(),
            observedMatchingResult: false,
          }
          if (beg.record?.remainingActions) {
            rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...beg.record.remainingActions }
          }
        } else {
          rt.contractQuotas.adjudicate = Math.max(0, (rt.contractQuotas.adjudicate ?? 1) - 1)
        }
        await this._persistContractState(sessionId, rt, {
          workStatus: 'waiting',
          verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['spin_escalated'],
          ...(pendingActionId ? { pendingActionId } : {}),
        })
        rt.contractAdjudicationDone = true
        rt.hadContractLocalFixInTurn = true
        rt.contractStepsWithoutProgress = 0
        rt.contractSpinNudgedAt = 0
        rt.contractSpinEscalated = false
        const spinNotice = this._freezeContractNotice(
          `[orchestrator: contract adjudicate] Escalated after ${adjInfo.steps} consecutive steps without verified progress (spin_escalated). Review workspace state and re-submit a revised plan or conclude.`,
        )
        return { ...decision, messages: [...decision.messages, spinNotice] }
      }
      if (rt.pendingReview !== null) {
        const review = rt.pendingReview
        rt.pendingReview = null
        rt.pendingPlanningNudge = null
        rt.activeReviewKind = review.kind || null
        const modFiles = [...new Set([...(rt.modifiedFiles || []), ...(rt.isolatedWorkerModifiedFiles || [])])]
        const tgtFiles = rt.targetFiles?.length ? rt.targetFiles : (rt.isolatedWorkerTargetFiles || [])
        const cov = analyzePlanCoverage(tgtFiles, modFiles, rt.workspaceRoot)
        const oobFiles = this._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
        const suppressMissed = modFiles.length === 0 && ((rt.isolatedWorkerShellWrites || 0) > 0 || (rt.executorWriteCallsInTurn || 0) > 0)
        const missedFiles = suppressMissed ? [] : cov.missedTargetFiles
        const testAudit = detectTouchedTestFiles(modFiles, tgtFiles, rt.workspaceRoot)
        const notice = buildReviewNotice(review.kind, {
          steps: review.steps,
          errors: review.errors,
          trigger: review.trigger,
          signature: review.signature,
          executor: formatRoute(effective.executor),
          planSummary: state.activePlanSummary,
          detail: review.detail,
          verification: rt.verifyEvidence,
          efficiency: review.efficiency || null,
          modifiedFiles: modFiles,
          outOfBoundsFiles: oobFiles,
          missedTargetFiles: missedFiles,
          touchedTestFiles: testAudit.touchedTestFiles,
          admittedTools: this.getAdmittedOrchestratorTools(agent),
          interruptSnapshot: review.interruptSnapshot || null,
        })
        return { ...decision, messages: [...decision.messages, notice] }
      }

      if (rt.plannerSelfExecuting) {
        rt.plannerSelfSteps += 1
        const selfMessages = []
        if (rt.contractPendingSpinAction === 'nudge' && !signal?.aborted && !rt.contractCancelled) {
          rt.contractPendingSpinAction = null
          selfMessages.push(this._freezeContractNotice(
            `[orchestrator: contract anti-spin] ${rt.contractStepsWithoutProgress} consecutive steps without verified progress. Avoid repeating unchanged reads or failed calls; make a concrete edit, run bound check(s), or conclude.`,
          ))
        }
        const overFiles = this.plannerSelfMaxFiles > 0 && rt.plannerSelfModifiedFiles.size > this.plannerSelfMaxFiles
        const overSteps = this.plannerSelfMaxSteps > 0 && rt.plannerSelfSteps > this.plannerSelfMaxSteps
        if (!rt.plannerSelfScopeWarned && (overFiles || overSteps)) {
          rt.plannerSelfScopeWarned = true
          this.store.pushHistory(sessionId, {
            type: 'planner_self_scope_warn',
            fromModel: formatRoute(effective.planner),
            toModel: formatRoute(effective.planner),
            summary: `Self-execute exceeded compact scope (${rt.plannerSelfModifiedFiles.size} file(s), ${rt.plannerSelfSteps} step(s))`,
          })
          this.store.scheduleSave()
          selfMessages.push(buildPlannerSelfScopeNotice({
            steps: rt.plannerSelfSteps,
            maxSteps: this.plannerSelfMaxSteps,
            modifiedFilesCount: rt.plannerSelfModifiedFiles.size,
            maxFiles: this.plannerSelfMaxFiles,
            modifiedFiles: [...rt.plannerSelfModifiedFiles],
          }))
        }
        if (selfMessages.length > 0) {
          return { ...decision, messages: [...decision.messages, ...selfMessages] }
        }
        return decision
      }
      if (rt.activeReviewKind !== null) {
        return decision
      }

      rt.planningStepsInPhase += 1
      if (rt.pendingPlanningNudge !== null) {
        const nudge = rt.pendingPlanningNudge
        rt.pendingPlanningNudge = null
        const msg = buildPlanningNudge(nudge.kind, {
          steps: rt.planningStepsInPhase,
          planner: formatRoute(effective.planner),
          executor: formatRoute(effective.executor),
        })
        return { ...decision, messages: [...decision.messages, msg] }
      }
      if (
        this.planNudgeAfterSteps > 0
        && rt.planningStepsInPhase > 0
        && rt.planningStepsInPhase % this.planNudgeAfterSteps === 0
        && (this.maxPlanNudgesPerPhase <= 0 || rt.planNudgesSentInPhase < this.maxPlanNudgesPerPhase)
      ) {
        rt.planNudgesSentInPhase += 1
        const msg = buildPlanningNudge('step_limit', {
          steps: rt.planningStepsInPhase,
          planner: formatRoute(effective.planner),
          executor: formatRoute(effective.executor),
        })
        return { ...decision, messages: [...decision.messages, msg] }
      }
      return decision
    }

    if (state.phase === 'reviewing') {
      return decision
    }

    if (state.phase === 'direct') {
      rt.directStepsInTurn = (rt.directStepsInTurn || 0) + 1
      return decision
    }

    // Execution phase: count steps and arm scheduled checkpoint if threshold reached.
    state.executorStepsSinceReview += 1
    rt.executorStepsInTurn += 1
    state.updatedAt = Date.now()

    const inlineEff = evaluateExecutionEfficiency({
      steps: rt.executorStepsInTurn,
      toolCalls: rt.executorToolCallsInTurn,
      fileEditCounts: rt.executorFileEditCounts,
      toolErrors: rt.toolErrorsInTurn,
    })

    if (
      effective.reviewEverySteps > 0
      && state.executorStepsSinceReview >= effective.reviewEverySteps
      && state.handoffsInTurn < effective.maxHandoffsPerTurn
    ) {
      // Safe to call _trySelectModel() here because this step's `selection`
      // was already captured at the top of preStep(), so the current step still
      // runs on Executor while the next step will see Planner.
      if (this._trySelectModel(agent, effective.planner).ok) {
        rt.scheduledReviewAfterStep = step
        rt.scheduledReviewKind = 'scheduled_checkpoint'
        rt.scheduledReviewEfficiency = inlineEff
      }
    } else if (
      effective.reviewEverySteps === 0
      && this.inlineMaxStepsBeforeReview > 0
      && state.executorStepsSinceReview >= this.inlineMaxStepsBeforeReview
      && state.handoffsInTurn < effective.maxHandoffsPerTurn
    ) {
      if (this._trySelectModel(agent, effective.planner).ok) {
        rt.scheduledReviewAfterStep = step
        rt.scheduledReviewKind = 'efficiency_checkpoint'
        rt.scheduledReviewEfficiency = inlineEff
      }
    }

    this.store.scheduleSave()
    const extraMessages = []
    if (rt.pendingPhaseAnchor) {
      rt.pendingPhaseAnchor = false
      extraMessages.push(buildExecutionAnchor({
        executor: formatRoute(effective.executor),
        planSummary: state.activePlanSummary,
      }))
    }
    if (
      this.executorNudgeAfterSteps > 0
      && rt.executorStepsInTurn > 0
      && rt.executorStepsInTurn % this.executorNudgeAfterSteps === 0
    ) {
      extraMessages.push(buildExecutionNudge({
        steps: rt.executorStepsInTurn,
        executor: formatRoute(effective.executor),
        planSummary: state.activePlanSummary,
        thrashFile: inlineEff.hottestFile?.path || '',
        thrashEdits: inlineEff.hottestFile?.edits || 0,
      }))
    } else if (
      !rt.inlineThrashNudgeSent
      && rt.executorStepsInTurn >= 15
      && inlineEff.hottestFile
      && inlineEff.hottestFile.edits >= 8
    ) {
      rt.inlineThrashNudgeSent = true
      extraMessages.push(buildExecutionNudge({
        steps: rt.executorStepsInTurn,
        executor: formatRoute(effective.executor),
        planSummary: state.activePlanSummary,
        thrashFile: inlineEff.hottestFile.path,
        thrashEdits: inlineEff.hottestFile.edits,
      }))
    }
    if (rt.contractPendingSpinAction === 'nudge' && !signal?.aborted && !rt.contractCancelled && this.isContractExecutionActive(sessionId)) {
      rt.contractPendingSpinAction = null
      extraMessages.push(this._freezeContractNotice(
        `[orchestrator: contract anti-spin] ${rt.contractStepsWithoutProgress} consecutive steps without verified progress. Avoid repeating unchanged reads or failed calls; make a concrete edit, run bound check(s), or conclude.`,
      ))
    }
    if (extraMessages.length > 0) {
      return { ...decision, messages: [...decision.messages, ...extraMessages] }
    }
    return decision
  }

  /**
   * Observe step completion, planning Q&A results, and executor compress calls cleanly without mutating session.append().
   */
  /** Capture structured foreground shell exit codes from `tools/post-execute`. */
  onToolPostExecute(exec, result) {
    this._recordToolExecutionOutcome(exec, result, false)
  }

  onToolResult(exec, result) {
    this._recordToolExecutionOutcome(exec, result, true)
  }

  _recordToolExecutionOutcome(exec, result, frozen) {
    const agent = exec?.agent
    const callId = exec?.callId
    if (!agent?.id || !callId || !result) return
    const out = result.value !== undefined ? result.value : result.output
    const errorCode = result?.error?.code || (out && typeof out === 'object' ? (out.errorCode || out.code || null) : null)
    const policyBlocked = Boolean(result?.policyBlocked || (out && typeof out === 'object' && (out.policyBlocked || out.guardBlocked)) || errorCode === 'TOOL_GUARD_DENIED')
    const contentText = Array.isArray(result.content)
      ? result.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n')
      : ''
    const envelopeErrText = [
      typeof result?.error === 'string' ? result.error : (result?.error?.message || ''),
      out && typeof out === 'object' && typeof out.error === 'string' ? out.error : '',
      contentText,
    ].filter(Boolean).join('\n')
    const hasEnvSandboxSig = Boolean(result?.isError || result?.error)
      && (errorCode === 'SANDBOX_UNAVAILABLE'
        || errorCode === 'SANDBOX_DENIED'
        || errorCode === 'SPAWN_FAILED'
        || /\b(?:no sandbox backend is usable|sandbox-exec:\s*sandbox_apply|sandbox-local:)\b/i.test(envelopeErrText))
    if (!out || typeof out !== 'object') {
      if (!frozen && !hasEnvSandboxSig && !policyBlocked) return
      const errOutcome = {
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        background: false,
        truncated: false,
        cwd: null,
        sandboxDenied: hasEnvSandboxSig,
        envBlocked: hasEnvSandboxSig,
        policyBlocked,
        errorCode,
        execCategory: hasEnvSandboxSig ? 'env_sandbox_unavailable' : (policyBlocked ? 'policy_blocked' : 'missing_output'),
        emptyTestSuite: false,
        allTestsSkipped: false,
        outputDigest: null,
        stdout: '',
        stderr: '',
        contentText: contentText.slice(0, 1024),
        isError: Boolean(result.isError),
        frozen: Boolean(frozen),
        missingOutput: !hasEnvSandboxSig && !policyBlocked,
      }
      if (this.workers.isManagedWorker(agent.id)) {
        this.workers.recordToolOutcome(agent.id, callId, errOutcome)
        return
      }
      const rt = this._runtimeFor(agent.id)
      const prev = rt.toolOutcomes.get(callId)
      if (prev?.frozen && !frozen) return
      rt.toolOutcomes.set(callId, errOutcome)
      return
    }
    const isBgOrPromoted = Boolean(out.background || out.async || out.kind === 'background' || out.kind === 'promoted' || (out.jobId && typeof out.exitCode !== 'number'))
    const sandboxDenied = Boolean(out.sandbox?.denied || out.sandboxDenied)
    const hasNumericExit = typeof out.exitCode === 'number'
    const envBlocked = Boolean(sandboxDenied || out.envBlocked || (!hasNumericExit && hasEnvSandboxSig))
    if (!hasNumericExit && !out.timedOut && !out.aborted && out.signal == null && !isBgOrPromoted && !envBlocked && !policyBlocked && !result.isError) return
    const stdoutText = typeof out.stdout === 'string'
      ? out.stdout
      : (typeof out.stdout?.text === 'string' ? out.stdout.text : '')
    const stderrText = typeof out.stderr === 'string'
      ? out.stderr
      : (typeof out.stderr?.text === 'string' ? out.stderr.text : '')
    const fullText = `${stdoutText}\n${stderrText}`
    const emptyTestSuite = /\b(?:0\s+tests?\s+run|no\s+tests?\s+ran|collected\s+0\s+items|0\s+passed\b.*\b0\s+failed\b)/i.test(fullText)
    const allTestsSkipped = /^\s*0\s+passed\s*,\s*\d+\s+skipped/im.test(fullText)
    const outputDigest = stdoutText ? createHash('sha256').update(stdoutText).digest('hex') : null
    const execCategory = sandboxDenied
      ? 'sandbox_denied'
      : (envBlocked
        ? (out.execCategory || 'env_sandbox_unavailable')
        : (policyBlocked
          ? 'policy_blocked'
          : (isBgOrPromoted
            ? 'background_running'
            : (out.timedOut
              ? 'timed_out'
              : ((out.aborted || out.signal != null)
                ? 'aborted_or_signaled'
                : (hasNumericExit ? (out.exitCode === 0 ? 'exit_zero' : 'exit_nonzero') : 'outcome_unknown'))))))
    const outcome = {
      exitCode: hasNumericExit ? out.exitCode : null,
      signal: out.signal ?? null,
      timedOut: Boolean(out.timedOut),
      aborted: Boolean(out.aborted),
      background: isBgOrPromoted,
      truncated: Boolean(out.truncated || out.stdout?.truncated || out.stderr?.truncated),
      cwd: typeof out.cwd === 'string' ? out.cwd : null,
      sandboxDenied,
      envBlocked,
      policyBlocked,
      errorCode,
      execCategory,
      emptyTestSuite,
      allTestsSkipped,
      outputDigest,
      stdout: stdoutText.slice(0, 2048),
      stderr: stderrText.slice(0, 1024),
      contentText: contentText.slice(0, 1024),
      isError: Boolean(result.isError),
      frozen: Boolean(frozen),
      missingOutput: false,
    }
    if (this.workers.isManagedWorker(agent.id)) {
      this.workers.recordToolOutcome(agent.id, callId, outcome)
      return
    }
    const rt = this._runtimeFor(agent.id)
    const prev = rt.toolOutcomes.get(callId)
    if (prev?.frozen && !frozen) return
    rt.toolOutcomes.set(callId, outcome)
    if (rt.toolOutcomes.size > 100) {
      const first = rt.toolOutcomes.keys().next().value
      if (first) rt.toolOutcomes.delete(first)
    }
  }

  onSessionEvent(session, event) {
    if (!session || !event) return
    const sessionId = session.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return
    const rt = this._runtimeFor(sessionId)

    this._captureWorkspaceRoot(sessionId, session)

    if (event.type === 'tool/call') {
      const state = this.store.getSession(sessionId)
      const callId = event.data?.callId ?? event.data?.toolCallId
      const name = String(event.data?.name || '')
      const rawArgs = event.data?.arguments ?? event.data?.args
      if ((!state || state.phase === 'planning') && !rt.plannerSelfExecuting) {
        const parsedArgs = typeof rawArgs === 'string'
          ? (() => { try { return JSON.parse(rawArgs) } catch { return null } })()
          : (rawArgs && typeof rawArgs === 'object' ? rawArgs : null)
        const fp = parsedArgs?.file_path || parsedArgs?.filePath || parsedArgs?.path || parsedArgs?.TargetFile || parsedArgs?.AbsolutePath || ''
        if (typeof fp === 'string' && fp.trim()) {
          const norm = normalizeFilePath(fp.trim(), rt.workspaceRoot)
          if (norm) {
            const isPartial = Boolean(
              parsedArgs
              && (parsedArgs.offset != null
                || parsedArgs.limit != null
                || parsedArgs.startLine != null
                || parsedArgs.StartLine != null
                || parsedArgs.endLine != null
                || parsedArgs.EndLine != null
                || parsedArgs.line_start != null
                || parsedArgs.line_end != null),
            )
            const kind = /^(?:read|view|get)/i.test(name)
              ? 'file'
              : (/^(?:ls|list|glob|find|grep|batch_search)/i.test(name) ? 'dir' : null)
            if (kind && callId) {
              if (rt.pendingReadsInTurn.size >= 200) {
                const oldest = rt.pendingReadsInTurn.keys().next().value
                if (oldest) rt.pendingReadsInTurn.delete(oldest)
              }
              rt.pendingReadsInTurn.set(callId, {
                kind,
                path: norm,
                dir: dirname(norm).replace(/\\/g, '/'),
                partial: isPartial,
                turnSeq: rt.userTurnSeq || 0,
              })
            }
          }
        }
      }
      if (name === 'ask_user_question' && (!state || state.phase === 'planning')) {
        rt.askQuestionCallId = callId || null
      } else if ((!state || state.phase === 'planning') && rt.plannerSelfExecuting) {
        for (const fp of extractModifiedFilePaths(name, rawArgs)) {
          const norm = normalizeFilePath(fp, rt.workspaceRoot)
          if (norm) {
            rt.plannerSelfModifiedFiles.add(norm)
            rt.readFilesInTurn.delete(norm)
          }
        }
        this._trackContractToolCall(sessionId, rt, callId, name, rawArgs)
      } else if (name === 'compress' && state?.phase === 'executing') {
        rt.compressCallId = callId || null
      } else if (state?.phase === 'executing') {
        rt.executorToolCallsInTurn = (rt.executorToolCallsInTurn || 0) + 1
        const cmd = SHELL_TOOLS.has(name) ? extractShellCommand(rawArgs) : null
        for (const fp of extractModifiedFilePaths(name, rawArgs)) {
          const norm = normalizeFilePath(fp, rt.workspaceRoot)
          if (norm) {
            rt.modifiedFiles.add(norm)
            rt.readFilesInTurn.delete(norm)
            rt.executorFileEditCounts.set(norm, (rt.executorFileEditCounts.get(norm) || 0) + 1)
          }
        }
        if (MUTATING_TOOLS.has(name) || (SHELL_TOOLS.has(name) && typeof cmd === 'string' && detectMutatingShellCommand(cmd, { shell: name }).mutating)) {
          rt.executorWriteCallsInTurn = (rt.executorWriteCallsInTurn || 0) + 1
        }
        this._trackContractToolCall(sessionId, rt, callId, name, rawArgs)
        if (callId && SHELL_TOOLS.has(name) && typeof cmd === 'string' && rt.verifyEvidence?.command) {
          const reqSubs = Array.isArray(rt.verifyEvidence.requiredSubcommands) ? rt.verifyEvidence.requiredSubcommands : []
          const vm = matchVerifyCommand(cmd, rt.verifyEvidence.command, reqSubs)
          if (vm.matched) {
            rt.verifyPendingCalls.set(callId, { subs: vm.matchedSubs, pipedDisplay: vm.pipedDisplay })
            rt.verifyEvidence.callId = callId
            if (rt.verifyEvidence.status !== 'unconfirmed' && rt.verifyEvidence.status !== 'passed') {
              rt.verifyEvidence.status = 'observed-pending'
            }
          }
        }
      } else if (state?.phase === 'direct' && callId) {
        if (rt.directCallSignatures.size >= 200) {
          const firstKey = rt.directCallSignatures.keys().next().value
          if (firstKey) rt.directCallSignatures.delete(firstKey)
        }
        rt.directCallSignatures.set(callId, this._toolSignature(name, rawArgs))
      }
      return
    }
    if (event.type === 'assistant/message') {
      const state = this.store.getSession(sessionId)
      if (!state || state.phase === 'planning') {
        rt.lastPlannerStepTs = Date.now()
        const src = event.data?.message?.source
        if (src?.provider && src?.model) {
          rt.lastPlannerRouteKey = `${src.provider}/${src.model}@${src.reasoningEffort || ''}`
        }
      }
      const usage = event.data?.usage || event.data?.message?.usage
      if (usage && typeof usage === 'object') {
        const bi = (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
        const fallback = (usage.totalTokens || 0) - (usage.outputTokens || 0)
        const billed = bi > 0 ? bi : (fallback > 0 ? fallback : 0)
        if (billed > 0) rt.lastBilledInput = billed
      }
      return
    }
    if (event.type === 'turn/end') {
      const state = this.store.getSession(sessionId)
      const reasonKind = event.data?.reason?.kind
      if (reasonKind === 'aborted' || reasonKind === 'cancelled' || reasonKind === 'interrupted') {
        rt.contractCancelled = true
        rt.pendingIdleCompact = null
        rt.scheduledReviewAfterStep = null
        rt.contractPendingSpinAction = null
        rt.contractPendingSpinAdjudicate = null
        rt.contractSpinPauseRequired = false
        if (rt.contract && rt.contractTracker) {
          const sum = rt.contractTracker.summarize()
          void this._persistContractState(sessionId, rt, {
            workStatus: 'paused',
            verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
            riskIds: ['cancelled'],
            ...(rt.contractPendingActionId ? { pendingActionId: rt.contractPendingActionId } : {}),
            outcome: 'pause',
          }).catch(() => {})
          if (state) {
            this._finalizeTurn(state, rt)
            state.phase = 'planning'
            state.executorStepsSinceReview = 0
            rt.plannerSelfExecuting = false
            state.updatedAt = Date.now()
            const liveAgent = this._agents.get(sessionId)
            if (liveAgent) this._trySelectModel(liveAgent, effective.planner)
            this.store.scheduleSave()
          }
        }
        return
      }
      if (event.data?.reason?.kind === 'error') {
        rt.pendingIdleCompact = null
        const rawMsg = event.data?.reason?.error?.message || event.data?.reason?.message || 'Upstream model error'
        const errMsg = String(rawMsg).trim().replace(/\s+/g, ' ').slice(0, 220)
        if (state?.phase === 'executing') {
          const failingRoute = rt.activeExecutorRoute || effective.executor
          rt.lastExecutorError = { ts: Date.now(), model: formatRoute(failingRoute), message: errMsg }
          const fb = effective.fallbackExecutor || null
          const liveAgent = this._agents.get(sessionId)
          const sameRoute = fb && failingRoute && fb.provider === failingRoute.provider && fb.model === failingRoute.model && (fb.reasoningEffort || '') === (failingRoute.reasoningEffort || '')
          const fbCanSwitch = Boolean(
            fb && !sameRoute && !rt.usedFallbackInTurn
            && liveAgent?.model && typeof liveAgent.followup === 'function',
          )
          const fbSelRes = fbCanSwitch ? this._trySelectModel(liveAgent, fb) : { ok: false }
          if (fbSelRes.ok) {
            rt.usedFallbackInTurn = true
            rt.activeExecutorRoute = fb
            rt.awaitingExecutorResume = false
            rt.consecutiveToolErrors = 0
            state.autoFailoverCount = (state.autoFailoverCount || 0) + 1
            state.updatedAt = Date.now()
            this.store.pushHistory(sessionId, {
              type: 'executor_fallback',
              fromModel: formatRoute(failingRoute),
              toModel: formatRoute(fb),
              summary: 'Auto-switched to Fallback Executor after upstream error',
              reason: errMsg,
            })
            liveAgent.followup(buildExecutorFallbackNotice({
              from: formatRoute(failingRoute),
              to: formatRoute(fb),
              error: errMsg,
              planSummary: state.activePlanSummary,
            }))
            this.store.scheduleSave()
          } else {
            rt.awaitingExecutorResume = true
            this.store.pushHistory(sessionId, {
              type: 'executor_error',
              fromModel: formatRoute(failingRoute),
              toModel: formatRoute(failingRoute),
              summary: 'Executor upstream error (awaiting switch or retry)',
              reason: errMsg,
            })
            this.store.scheduleSave()
          }
        }
      }
      return
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.callId ?? event.data?.toolCallId ?? event.data?.message?.toolCallId
      const state = this.store.getSession(sessionId)
      const repairCode = event.data?.error?.code
      const notStarted = repairCode === 'TOOL_NOT_STARTED'
      const outcomeUnknown = repairCode === 'TOOL_OUTCOME_UNKNOWN'
      const unknown = notStarted || outcomeUnknown
      const structured = callId ? rt.toolOutcomes.get(callId) : null
      if (callId) rt.toolOutcomes.delete(callId)
      const isErr = !unknown && parseShellFailureFromToolResult(event, structured)
      if (callId && rt.pendingReadsInTurn.has(callId)) {
        const pendingRead = rt.pendingReadsInTurn.get(callId)
        rt.pendingReadsInTurn.delete(callId)
        const readOk = Boolean(
          pendingRead.turnSeq === (rt.userTurnSeq || 0)
          && !unknown
          && !isErr
          && !event.data?.isError
          && !event.data?.error
          && !structured?.isError
          && !structured?.aborted
          && !structured?.timedOut
          && !structured?.sandboxDenied
          && !structured?.envBlocked,
        )
        if (readOk) {
          if (pendingRead.kind === 'dir') {
            rt.inspectedDirsInTurn.add(pendingRead.path)
          } else if (pendingRead.kind === 'file') {
            rt.inspectedDirsInTurn.add(pendingRead.dir)
            if (!pendingRead.partial) rt.readFilesInTurn.add(pendingRead.path)
            else rt.partialReadFilesInTurn.add(pendingRead.path)
          }
        }
      }
      const contractTrack = this._trackContractToolResult(rt, callId, event, structured, repairCode, isErr)
      const ev = rt.verifyEvidence
      if (callId && rt.verifyPendingCalls.has(callId)) {
        const pending = rt.verifyPendingCalls.get(callId)
        const subs = Array.isArray(pending) ? pending : (pending?.subs || [])
        const pipedDisplay = Boolean(!Array.isArray(pending) && pending?.pipedDisplay)
        rt.verifyPendingCalls.delete(callId)
        if (notStarted) {
          rt.verifyNotStartedInTurn = true
          if (rt.verifyPendingCalls.size === 0 && (!Array.isArray(ev.matchedSubcommands) || ev.matchedSubcommands.length === 0)) {
            ev.status = 'not-observed'
          }
          ev.callId = null
        } else if (outcomeUnknown) {
          ev.status = 'unconfirmed'
          ev.callId = null
        } else if (isErr) {
          ev.status = 'failed'
          ev.callId = null
          if (Array.isArray(ev.matchedSubcommands)) {
            const failedSet = new Set(subs)
            ev.matchedSubcommands = ev.matchedSubcommands.filter((s) => !failedSet.has(s))
          }
        } else {
          if (!Array.isArray(ev.matchedSubcommands)) ev.matchedSubcommands = []
          for (const s of subs) {
            if (!ev.matchedSubcommands.includes(s)) ev.matchedSubcommands.push(s)
          }
          const reqSubs = Array.isArray(ev.requiredSubcommands) ? ev.requiredSubcommands : []
          const allCovered = reqSubs.length === 0 || reqSubs.every((r) => ev.matchedSubcommands.includes(r))
          if (allCovered) {
            const cleanExitZero = !pipedDisplay && structured && typeof structured.exitCode === 'number' && structured.exitCode === 0 && !structured.timedOut && !structured.aborted && structured.signal == null
            ev.status = cleanExitZero ? 'passed' : 'unconfirmed'
            ev.callId = null
            if (ev.status === 'passed') {
              this._recordObservation(sessionId, effective, {
                kind: 'phase_timing',
                milestone: 'valid_check_passed',
                billedInput: rt.lastBilledInput || 0,
              })
            }
          } else if (rt.verifyPendingCalls.size === 0) {
            ev.status = 'not-observed'
            ev.callId = null
          }
        }
      } else if (ev?.callId && callId === ev.callId && ev.status === 'observed-pending') {
        if (notStarted) {
          rt.verifyNotStartedInTurn = true
          ev.status = 'not-observed'
        } else if (outcomeUnknown) ev.status = 'unconfirmed'
        else if (isErr) ev.status = 'failed'
        else {
          const cleanExitZero = structured && typeof structured.exitCode === 'number' && structured.exitCode === 0 && !structured.timedOut && !structured.aborted && structured.signal == null
          ev.status = cleanExitZero ? 'passed' : 'unconfirmed'
          if (ev.status === 'passed') {
            this._recordObservation(sessionId, effective, {
              kind: 'phase_timing',
              milestone: 'valid_check_passed',
              billedInput: rt.lastBilledInput || 0,
            })
          }
        }
        ev.callId = null
      }
      if (state?.phase === 'direct' && !unknown) {
        const sig = (callId && rt.directCallSignatures.get(callId)) || 'tool'
        if (callId) rt.directCallSignatures.delete(callId)
        if (isErr) {
          rt.consecutiveToolErrors += 1
          rt.directToolErrorsInTurn = (rt.directToolErrorsInTurn || 0) + 1
          const rawErr = event.data?.error
            || event.data?.message?.content?.[0]?.text
            || event.data?.result?.error
            || ''
          rt.lastToolErrorSnippet = String(rawErr).trim().replace(/\s+/g, ' ').slice(0, 180)
          const sigCount = (rt.directFailedSignatureCounts.get(sig) || 0) + 1
          rt.directFailedSignatureCounts.set(sig, sigCount)
          const maxErr = effective.failoverConsecutiveErrors || 0
          if (maxErr > 0) {
            const hitConsecutive = rt.consecutiveToolErrors >= maxErr
            const hitRepeatLoop = sigCount >= this.directRepeatFailThreshold
            const hitTotalErrors = rt.directToolErrorsInTurn >= Math.max(5, maxErr * 2)
            if (hitConsecutive || hitRepeatLoop || hitTotalErrors) {
              const trigger = hitConsecutive ? 'consecutive_errors' : 'repeated_failure_loop'
              const errCount = hitConsecutive ? maxErr : (hitRepeatLoop ? sigCount : rt.directToolErrorsInTurn)
              const detailSnippet = rt.lastToolErrorSnippet
              const liveAgent = this._agents.get(sessionId)
              if (liveAgent?.model && !this._trySelectModel(liveAgent, effective.planner).ok) {
                return
              }
              state.phase = 'planning'
              state.directOnce = false
              state.executorStepsSinceReview = 0
              state.autoFailoverCount = (state.autoFailoverCount || 0) + 1
              state.updatedAt = Date.now()
              this._resetDirectRuntime(rt)
              rt.scheduledReviewAfterStep = null
              rt.planningStepsInPhase = 0
              rt.pendingPhaseAnchor = false
              rt.pendingReview = {
                kind: 'direct_failover',
                trigger,
                errors: errCount,
                signature: sig,
                detail: detailSnippet,
              }
              this.store.pushHistory(sessionId, {
                type: 'direct_escalate',
                fromModel: formatRoute(effective.executor),
                toModel: formatRoute(effective.planner),
                summary: hitConsecutive
                  ? `Auto-escalated from Direct after ${maxErr} consecutive errors`
                  : `Auto-escalated from Direct after repeated failures (${sig})`,
                ...(detailSnippet ? { reason: detailSnippet } : {}),
              })
              this.store.scheduleSave()
              return
            }
          }
        } else {
          rt.consecutiveToolErrors = 0
        }
        return
      }
      const isForeignContractCall = Boolean(contractTrack?.activeContract && !contractTrack.belongsToActiveTask)
      if (state?.phase === 'executing' && !unknown && !isForeignContractCall) {
        if (isErr) {
          rt.toolErrorsInTurn += 1
          rt.consecutiveToolErrors += 1
          const rawErr = event.data?.error
            || event.data?.message?.content?.[0]?.text
            || event.data?.result?.error
            || ''
          rt.lastToolErrorSnippet = String(rawErr).trim().replace(/\s+/g, ' ').slice(0, 180)
          if (rt.contractTracker && (rt.contractMissingCreds || rt.contractPermissionDenied || (rt.contractTracker.summarize().envBlockedCheckIds?.length || 0) > 0 || Boolean(rt.contractTracker.regression?.envBlocked))) {
            return
          }
          const effective = this.store.getEffective(sessionId)
          const maxErr = effective.failoverConsecutiveErrors || 0
          if (maxErr > 0 && rt.consecutiveToolErrors >= maxErr) {
            const liveAgent = this._agents.get(sessionId)
            if (liveAgent?.model && !this._trySelectModel(liveAgent, effective.planner).ok) {
              return
            }
            state.phase = 'planning'
            state.executorStepsSinceReview = 0
            state.autoFailoverCount = (state.autoFailoverCount || 0) + 1
            state.updatedAt = Date.now()
            rt.hadAutoFailoverInTurn = true
            rt.consecutiveToolErrors = 0
            rt.scheduledReviewAfterStep = null
            rt.planningStepsInPhase = 0
            rt.pendingPhaseAnchor = false
            rt.pendingReview = {
              kind: 'error_failover',
              errors: maxErr,
              detail: rt.lastToolErrorSnippet,
            }
            this.store.pushHistory(sessionId, {
              type: 'error_failover',
              fromModel: formatRoute(rt.activeExecutorRoute || effective.executor),
              toModel: formatRoute(effective.planner),
              summary: `Auto-failover after ${maxErr} consecutive tool errors`,
              ...(rt.lastToolErrorSnippet ? { reason: rt.lastToolErrorSnippet } : {}),
            })
            this.store.scheduleSave()
            return
          }
        } else {
          rt.consecutiveToolErrors = 0
        }
      }
      if (callId && rt.askQuestionCallId && callId === rt.askQuestionCallId) {
        rt.askQuestionCallId = null
        if (!state || state.phase === 'planning') {
          rt.pendingPlanningNudge = { kind: 'post_answer' }
        }
      } else if (callId && rt.compressCallId && callId === rt.compressCallId) {
        rt.compressCallId = null
        if (state?.phase === 'executing' && !rt.compactedBeforeReturn) {
          rt.pendingPhaseAnchor = true
        }
      }
      return
    }

    if (event.type !== 'step/end') return
    if (this.isContractExecutionActive(sessionId) && !rt.contractCancelled) {
      const stepNum = event.data?.step ?? null
      if (stepNum === null || rt.contractSpinStepSettled !== stepNum) {
        rt.contractSpinStepSettled = stepNum
        const hasPendingChecks = (rt.contractTracker?.pendingCalls?.size || 0) > 0
        const longCheckElapsed = rt.contractLongCheckStartedAt ? (Date.now() - rt.contractLongCheckStartedAt) : 0
        const waitingOnLongCheck = hasPendingChecks && longCheckElapsed < this.contractLongCheckPauseMaxMs
        const prevCount = rt.contractStepsWithoutProgress || 0
        if (waitingOnLongCheck) {
          this._recordObservation(sessionId, effective, {
            kind: 'contract_spin_step',
            step: stepNum,
            before: prevCount,
            after: prevCount,
            paused: true,
            pauseReason: 'waiting_on_long_check',
            taskId: rt.contract?.taskId || null,
            contractRev: rt.contract?.contractRev || null,
            workRev: rt.contract?.workRev ?? null,
          })
        } else {
          if (rt.contractStepHadProgress) {
            rt.contractStepsWithoutProgress = 0
            rt.contractSpinNudgedAt = 0
            rt.contractSpinEscalated = false
            rt.contractPendingSpinAction = null
            rt.contractSpinPauseRequired = false
          } else {
            rt.contractStepsWithoutProgress = prevCount + 1
            const spin = evaluateContractSpin({ stepsWithoutProgress: rt.contractStepsWithoutProgress, waitingOnLongCheck: false })
            if (spin.state === 'nudge' && rt.contractSpinNudgedAt === 0) {
              rt.contractSpinNudgedAt = rt.contractStepsWithoutProgress
              rt.contractPendingSpinAction = 'nudge'
            } else if (spin.state === 'escalate') {
              rt.contractSpinEscalated = true
              const canAdj = !hasPendingChecks
                && !rt.contractPendingActionId
                && (rt.contractQuotas?.adjudicate ?? 0) > 0
                && validateRouteAvailable(this.llm, effective.planner).ok
              const liveAgent = this._agents.get(sessionId)
              if (canAdj && (!liveAgent || this._trySelectModel(liveAgent, effective.planner).ok)) {
                const st = this.store.ensureSession(sessionId)
                st.phase = 'planning'
                st.executorStepsSinceReview = 0
                st.updatedAt = Date.now()
                rt.plannerSelfExecuting = false
                rt.contractPendingSpinAdjudicate = {
                  steps: rt.contractStepsWithoutProgress,
                  taskId: rt.contract?.taskId || null,
                  generation: rt.contract?.generation || 1,
                }
                this.store.scheduleSave()
              } else {
                rt.contractSpinPauseRequired = true
              }
            }
          }
          rt.contractStepHadProgress = false
          this._recordObservation(sessionId, effective, {
            kind: 'contract_spin_step',
            step: stepNum,
            before: prevCount,
            after: rt.contractStepsWithoutProgress,
            paused: false,
            spinState: evaluateContractSpin({ stepsWithoutProgress: rt.contractStepsWithoutProgress }).state,
            taskId: rt.contract?.taskId || null,
            contractRev: rt.contract?.contractRev || null,
            workRev: rt.contract?.workRev ?? null,
          })
        }
      }
    }
    if (rt.scheduledReviewAfterStep !== event.data?.step) return

    const reviewKind = rt.scheduledReviewKind || 'scheduled_checkpoint'
    const reviewEff = rt.scheduledReviewEfficiency || null
    rt.scheduledReviewAfterStep = null
    rt.scheduledReviewKind = null
    rt.scheduledReviewEfficiency = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    const state = this.store.ensureSession(sessionId)
    const stepsCompleted = state.executorStepsSinceReview

    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    // Scheduled checkpoints must NOT consume handoffsInTurn budget (only explicit handoffs count).
    state.updatedAt = Date.now()

    rt.pendingReview = {
      kind: reviewKind,
      steps: stepsCompleted,
      efficiency: reviewEff,
      detail: reviewKind === 'efficiency_checkpoint'
        ? `Efficiency checkpoint after ${stepsCompleted} executor step(s).`
        : `Scheduled review after ${stepsCompleted} executor step(s).`,
    }

    this.store.pushHistory(sessionId, {
      type: reviewKind === 'efficiency_checkpoint' ? 'efficiency_review' : 'scheduled_review',
      fromModel: formatRoute(effective.executor),
      toModel: formatRoute(effective.planner),
      summary: `Checkpoint after ${stepsCompleted} step(s)`,
    })
    this.store.scheduleSave()
  }

  _evaluateSmartFinalReview(effective, state, rt) {
    const mode = effective?.finalReview
    if (mode === 'off' || mode === false) return { shouldReview: false, reasons: ['final_review_off'] }
    if (mode === 'always' || mode === true) return { shouldReview: true, reasons: ['final_review_always'] }
    if (mode === 'smart') {
      const reasons = []
      const verifyMissedOrFailed = Boolean(
        rt.verifyEvidence?.command
        && (rt.verifyEvidence.status === 'not-observed'
          || rt.verifyEvidence.status === 'failed'
          || rt.verifyEvidence.status === 'unknown'
          || rt.verifyEvidence.status === 'observed-pending'),
      )
      if (verifyMissedOrFailed) reasons.push(`verify_${rt.verifyEvidence.status || 'missed'}`)
      const modFiles = [...(rt.modifiedFiles || []), ...(rt.isolatedWorkerModifiedFiles || [])]
      const targetFiles = rt.targetFiles?.length ? rt.targetFiles : (rt.isolatedWorkerTargetFiles || [])
      const cov = analyzePlanCoverage(targetFiles, modFiles, rt.workspaceRoot)
      const oobFiles = this._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
      const testAudit = detectTouchedTestFiles(modFiles, targetFiles, rt.workspaceRoot)
      const inlineEff = evaluateExecutionEfficiency({
        steps: rt.executorStepsInTurn,
        toolCalls: rt.executorToolCallsInTurn,
        fileEditCounts: rt.executorFileEditCounts,
        toolErrors: rt.toolErrorsInTurn,
      })
      const sessionWorkers = (rt.isolatedWorkersDispatchedInTurn || 0) > 0
        ? this.workers.listForParent(state.sessionId)
        : []
      const isolatedUnverifiedEdits = Boolean(
        rt.isolatedWorkersDispatchedInTurn > 0
        && rt.isolatedWorkerModifiedFiles.size > 0
        && !sessionWorkers.some((w) => w.verifyStatus === 'passed'),
      )
      if (rt.hadHandbackInTurn) reasons.push('had_handback')
      if (rt.toolErrorsInTurn > 0) reasons.push('tool_errors')
      if (rt.isolatedWorkerHadFailureInTurn) reasons.push('isolated_worker_failure')
      if (rt.isolatedWorkerVerifyFailed) reasons.push('isolated_verify_failed')
      if (rt.isolatedWorkerVerifyMissed) reasons.push('isolated_verify_missed')
      if (rt.isolatedWorkerHadThrashing) reasons.push('isolated_thrashing')
      if (rt.isolatedWorkerHardCapped) reasons.push('isolated_hard_capped')
      if (inlineEff.thrashing) reasons.push('inline_thrashing')
      if (rt.verifyEvidence?.status === 'criteria-only' && modFiles.length > 0) reasons.push('criteria_only_edits')
      if (rt.isolatedWorkerCriteriaOnly && modFiles.length > 0) reasons.push('isolated_criteria_only_edits')
      if (isolatedUnverifiedEdits) reasons.push('isolated_unverified_edits')
      if (cov.missedTargetFiles.length > 0 && modFiles.length > 0) reasons.push('missed_target_files')
      if (testAudit.undeclaredTestFiles.length > 0) reasons.push('undeclared_test_files')
      if (state.handoffsInTurn > 1 && (rt.reviewRoundsInTurn || 0) === 0) reasons.push('multi_handoff_no_review')
      if (oobFiles.length > 0) reasons.push('out_of_bounds_files')
      if (reasons.length > 0) {
        if (rt.handoffReviewHint === 'required' || rt.isolatedWorkerReviewRequired) reasons.push('review_hint_required')
        return { shouldReview: true, reasons }
      }
      if (rt.handoffReviewHint === 'required' || rt.isolatedWorkerReviewRequired) {
        return { shouldReview: true, reasons: ['review_hint_required'] }
      }
      if (rt.handoffReviewHint === 'skip') {
        return { shouldReview: false, reasons: ['review_hint_skip'] }
      }
      if (!rt.verifyEvidence?.command && (rt.executorWriteCallsInTurn || 0) >= this.smartUnverifiedWriteThreshold) {
        return { shouldReview: true, reasons: ['unverified_writes_threshold'] }
      }
      return { shouldReview: false, reasons: [] }
    }
    return { shouldReview: false, reasons: ['final_review_unknown'] }
  }

  _shouldRunFinalReview(effective, state, rt) {
    return this._evaluateSmartFinalReview(effective, state, rt).shouldReview
  }

  _recordTurnOutcome(state, rt) {
    if (!rt.hadExecutedInTurn || rt.turnOutcomeRecorded) return
    // Pure zero-handoff self-execution (both legacy and contract) stays out of Executor turn denominators (0, 0, 0).
    if (rt.executedSelfInTurn && state.handoffsInTurn === 0) {
      rt.turnOutcomeRecorded = true
      rt.hadExecutedInTurn = false
      return
    }
    const isContractTurn = Boolean(rt.hadContractInTurn || rt.contract || rt.contractOutcomeInTurn !== null)
    // Interrupted/paused/partial contracts are NOT completed deliverables and must stay out of completedTurns.
    if (isContractTurn && rt.contractOutcomeInTurn !== 'verified') {
      rt.turnOutcomeRecorded = true
      rt.hadExecutedInTurn = false
      return
    }
    state.completedTurns = (state.completedTurns || 0) + 1
    const verifyClean = rt.verifyEvidence?.status !== 'failed' && !rt.verifyNotStartedInTurn
    const contractCleanFirstPass = !isContractTurn || !rt.hadContractLocalFixInTurn
    const cleanFirstPass = !rt.hadHandbackInTurn
      && !rt.hadAutoFailoverInTurn
      && !rt.hadReviewReworkInTurn
      && !rt.isolatedWorkerHadFailureInTurn
      && !rt.isolatedWorkerVerifyFailed
      && !rt.isolatedWorkerVerifyMissed
      && state.handoffsInTurn === 1
      && verifyClean
      && contractCleanFirstPass
    if (cleanFirstPass) {
      state.firstPassTurns = (state.firstPassTurns || 0) + 1
    } else {
      state.reworkTurns = (state.reworkTurns || 0) + 1
    }
    rt.turnOutcomeRecorded = true
    rt.hadExecutedInTurn = false
    this.store.scheduleSave()
  }

  _finalizeTurn(state, rt) {
    this._recordTurnOutcome(state, rt)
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
    rt.contract = null
    rt.contractTracker = null
    rt.contractLastVerifiedDigests = null
    rt.contractPendingActionId = null
    rt.contractPendingAction = null
    rt.contractCheckCallMap?.clear()
    rt.contractCallOwners?.clear()
  }

  /**
   * Fires when the turn is about to close (no live tool calls, no nextStep input).
   * If in Execution phase and finalReview policy triggers, steer the turn into a Planner or Reviewer step.
   * Turn outcomes (`completedTurns` / `firstPassTurns`) are settled once when the turn truly ends.
   */
  onTurnStopping({ agent, signal = null }) {
    if (!agent || this.isSubagentSession(agent)) return
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    rt.scheduledReviewAfterStep = null

    if (rt.contractTracker && rt.contract) {
      return this._runContractTurnStopping(agent, effective, state, rt, signal)
    }

    const plannerSel = toModelSelection(effective.planner)
    const plannerAvailable = Boolean(plannerSel && validateRouteAvailable(this.llm, effective.planner).ok)
    const reviewerRoute = effective.reviewer || null
    const reviewerSel = reviewerRoute ? toModelSelection(reviewerRoute) : null
    const reviewerAvail = reviewerRoute ? validateRouteAvailable(this.llm, reviewerRoute) : { ok: false }
    const useDedicatedReviewer = Boolean(reviewerRoute && reviewerSel && reviewerAvail.ok)
    if (reviewerRoute && !useDedicatedReviewer) {
      this.logger?.warn?.('[dsh-orchestrator] Dedicated reviewer unavailable (%s), falling back to Planner', reviewerAvail.error || 'unknown')
    }
    const reviewEval = this._evaluateSmartFinalReview(effective, state, rt)
    const shouldReview = reviewEval.shouldReview

    const enterFinalReview = (wasCompacted) => {
      let dedicated = useDedicatedReviewer
      let targetRoute = dedicated ? reviewerRoute : effective.planner
      let selRes = this._trySelectModel(agent, targetRoute)
      if (!selRes.ok && dedicated) {
        this.logger?.warn?.('[dsh-orchestrator] Dedicated reviewer switch failed (%s), falling back to Planner', selRes.error || 'unknown')
        dedicated = false
        targetRoute = effective.planner
        selRes = this._trySelectModel(agent, targetRoute)
      }
      if (!selRes.ok) {
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.store.scheduleSave()
        return false
      }
      state.phase = dedicated ? 'reviewing' : 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      rt.reviewRoundsInTurn = (rt.reviewRoundsInTurn || 0) + 1
      rt.activeReviewKind = 'final_review'
      rt.compactedBeforeFinalReview = false
      const fromExecRoute = rt.activeExecutorRoute || effective.executor
      const fromIsolated = Boolean(rt.isolatedWorkersDispatchedInTurn > 0 && state.phase !== 'executing')
      rt.planningStepsInPhase = 0
      rt.planNudgesSentInPhase = 0
      rt.pendingPlanningNudge = null
      let reviewEfficiency = null
      if (fromIsolated) {
        const wList = this.workers.listForParent(sessionId)
        const worst = wList[0]
        if (worst) {
          reviewEfficiency = evaluateExecutionEfficiency({
            steps: worst.steps,
            toolCalls: worst.toolCalls,
            fileEditCounts: worst.fileEditCounts,
            toolErrors: worst.toolErrors,
            hardCapped: worst.hardCapped,
          })
        }
      } else if (rt.executorStepsInTurn > 0) {
        reviewEfficiency = evaluateExecutionEfficiency({
          steps: rt.executorStepsInTurn,
          toolCalls: rt.executorToolCallsInTurn,
          fileEditCounts: rt.executorFileEditCounts,
          toolErrors: rt.toolErrorsInTurn,
        })
      }
      this.store.pushHistory(sessionId, {
        type: 'final_review',
        fromModel: formatRoute(fromExecRoute),
        toModel: formatRoute(targetRoute),
        summary: state.activePlanSummary || 'Final review',
      })
      this.store.scheduleSave()
      const modFiles = [...new Set([...(rt.modifiedFiles || []), ...(rt.isolatedWorkerModifiedFiles || [])])]
      const tgtFiles = rt.targetFiles?.length ? rt.targetFiles : (rt.isolatedWorkerTargetFiles || [])
      const coverage = analyzePlanCoverage(tgtFiles, modFiles, rt.workspaceRoot)
      const testAudit = detectTouchedTestFiles(modFiles, tgtFiles, rt.workspaceRoot)
      const oobFiles = this._filterExistingOutOfBounds(coverage.outOfBoundsFiles, rt.workspaceRoot)
      const suppressMissed = modFiles.length === 0 && ((rt.isolatedWorkerShellWrites || 0) > 0 || (rt.executorWriteCallsInTurn || 0) > 0)
      const missedFiles = suppressMissed ? [] : coverage.missedTargetFiles
      agent.steer(buildReviewNotice('final_review', {
        executor: formatRoute(fromExecRoute),
        reviewer: dedicated ? formatRoute(reviewerRoute) : undefined,
        dedicatedReviewer: dedicated,
        fromIsolated,
        efficiency: reviewEfficiency,
        compacted: Boolean(wasCompacted),
        planSummary: state.activePlanSummary,
        verification: rt.verifyEvidence,
        modifiedFiles: modFiles,
        outOfBoundsFiles: oobFiles,
        missedTargetFiles: missedFiles,
        touchedTestFiles: testAudit.touchedTestFiles,
      }))
      return true
    }

    // Direct Executor mode: zero finalReview, zero pre-return compact, zero orchestrated outcome recording.
    if (state.phase === 'direct') {
      this._resetDirectRuntime(rt)
      if (state.directOnce) {
        state.directOnce = false
        state.phase = 'planning'
        state.updatedAt = Date.now()
        this.store.pushHistory(sessionId, {
          type: 'direct_exit',
          fromModel: formatRoute(effective.executor),
          toModel: formatRoute(effective.planner),
          summary: 'Direct Executor (once) finished; restored Orchestrated mode',
        })
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
      }
      return
    }

    // Dedicated Reviewer finished reviewing without calling handoff -> settle turn once & return cleanly to Planning.
    if (state.phase === 'reviewing') {
      this._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.updatedAt = Date.now()
      this._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return
    }

    // Edge case: if scheduled checkpoint flipped phase to 'planning' at the very end of the turn
    // (Executor's final text step hit reviewEverySteps), consume the stale scheduled pendingReview.
    // Also handle Isolated Workers that ran & settled while parent stayed in 'planning'.
    if (state.phase !== 'executing') {
      const withinReviewCap = (rt.reviewRoundsInTurn || 0) < this.maxFinalReviewRounds
      const targetOk = useDedicatedReviewer || plannerAvailable
      if (rt.pendingReview?.kind === 'scheduled_checkpoint' || rt.pendingReview?.kind === 'efficiency_checkpoint') {
        rt.pendingReview = null
        if (shouldReview && withinReviewCap && state.handoffsInTurn <= effective.maxHandoffsPerTurn && targetOk) {
          enterFinalReview(false)
        } else {
          this._finalizeTurn(state, rt)
          this.store.scheduleSave()
        }
      } else if (rt.isolatedWorkersDispatchedInTurn > 0) {
        if (this.workers.countRunning(sessionId) > 0) {
          return
        }
        if (!rt.isolatedBatchReviewed && shouldReview && withinReviewCap && state.handoffsInTurn <= effective.maxHandoffsPerTurn && targetOk) {
          rt.isolatedBatchReviewed = true
          enterFinalReview(false)
        } else {
          this._finalizeTurn(state, rt)
          this.store.scheduleSave()
        }
      } else {
        this._finalizeTurn(state, rt)
        const compaction = typeof this.getCompaction === 'function' ? this.getCompaction() : null
        const canHostCompact = Boolean(compaction && typeof compaction.compactNow === 'function')
        if (canHostCompact && (effective.compactBeforePlannerTokens || 0) > 0 && !rt.compactedForCliffInTurn) {
          const tierCliff = effective?.planner?.model
            ? getLongContextTierThreshold(effective.planner.provider, effective.planner.model, this.store.getPricingOverrides())
            : null
          const cliffGuard = tierCliff && tierCliff > 0 ? Math.max(20000, Math.floor(tierCliff * 0.80)) : 0
          if (cliffGuard > 0 && rt.lastBilledInput >= cliffGuard) {
            rt.compactedForCliffInTurn = true
            rt.pendingIdleCompact = {
              tokens: rt.lastBilledInput,
              enterFinalReview: false,
              useDedicatedReviewer: false,
              executorRoute: effective.executor,
              targetRoute: effective.planner,
              selectExecutorFirst: true,
              reason: 'cliff_compact',
              cliffTokens: tierCliff,
              turnSeq: rt.userTurnSeq || 0,
              configGen: rt.configGen || 0,
              expectedPhase: state.phase,
            }
          }
        }
        this.store.scheduleSave()
      }
      return
    }

    const compaction = typeof this.getCompaction === 'function' ? this.getCompaction() : null
    const canHostCompact = Boolean(compaction && typeof compaction.compactNow === 'function')
    const withinReviewCap = (rt.reviewRoundsInTurn || 0) < this.maxFinalReviewRounds
    const targetOk = useDedicatedReviewer || plannerAvailable
    const willReview = Boolean(shouldReview && withinReviewCap && state.handoffsInTurn <= effective.maxHandoffsPerTurn && targetOk)
    this._recordObservation(sessionId, effective, {
      kind: 'review_attribution',
      finalReviewPolicy: effective.finalReview,
      triggerReasons: reviewEval.reasons,
      willReview,
      finalAction: willReview ? (useDedicatedReviewer ? 'dedicated_review' : 'planner_review') : 'finish',
      reviewRoundsInTurn: rt.reviewRoundsInTurn || 0,
    })
    const compactTarget = willReview ? (useDedicatedReviewer ? reviewerRoute : effective.planner) : effective.planner
    const compactThreshold = this._effectiveCompactThreshold(effective, compactTarget)
    const shouldCompact = Boolean(canHostCompact && compactThreshold > 0 && !rt.compactedBeforeReturn && rt.lastBilledInput >= compactThreshold)

    if (shouldCompact) {
      rt.compactedBeforeReturn = true
      const currentExec = rt.activeExecutorRoute || effective.executor
      rt.pendingIdleCompact = {
        tokens: rt.lastBilledInput,
        enterFinalReview: willReview,
        useDedicatedReviewer,
        executorRoute: currentExec,
        targetRoute: compactTarget,
        turnSeq: rt.userTurnSeq || 0,
        configGen: rt.configGen || 0,
        expectedPhase: willReview ? state.phase : 'planning',
      }
      if (!willReview) {
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.store.scheduleSave()
      }
      // Keep agent.model on cheap Executor until idle compaction finishes in onAgentStatus('idle').
      return
    }

    const wasCompacted = Boolean(rt.compactedBeforeFinalReview)
    rt.pendingReview = null
    rt.planningStepsInPhase = 0
    rt.planNudgesSentInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    rt.executorStepsInTurn = 0
    rt.compactedBeforeReturn = false
    rt.compactedBeforeFinalReview = false

    if (willReview) {
      enterFinalReview(wasCompacted)
      return
    }

    this._finalizeTurn(state, rt)
    state.executorStepsSinceReview = 0
    state.phase = 'planning'
    state.updatedAt = Date.now()
    this._trySelectModel(agent, effective.planner)
    this.store.scheduleSave()
  }

  /**
   * Fires when an agent transitions status (`idle` / `running` / etc.).
   * Executes queued host compaction (`ctx.compaction.compactNow`) while the agent
   * is idle and still on the cheap Executor model, then switches to Planner or triggers Final Review.
   */
  async onAgentStatus(agent, status) {
    if (status !== 'idle' || !agent?.id) return
    if (this.isSubagentSession(agent)) return
    const sessionId = agent.id
    const rt = this.runtime.get(sessionId)
    if (!rt?.pendingIdleCompact || rt.compactingNow) return

    const job = rt.pendingIdleCompact
    rt.pendingIdleCompact = null
    rt.compactingNow = true

    const compaction = typeof this.getCompaction === 'function' ? this.getCompaction() : null
    let compactResult = null
    if (compaction && typeof compaction.compactNow === 'function') {
      if (job.selectExecutorFirst && job.executorRoute && validateRouteAvailable(this.llm, job.executorRoute).ok) {
        this._trySelectModel(agent, job.executorRoute)
      }
      const ac = new AbortController()
      let timer
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          ac.abort()
          reject(new Error(`Idle compaction timed out after ${this.compactTimeoutMs}ms`))
        }, this.compactTimeoutMs)
      })
      try {
        compactResult = await Promise.race([
          Promise.resolve(compaction.compactNow(agent, ac.signal)),
          timeoutPromise,
        ])
      } catch (err) {
        this.logger?.warn?.('[dsh-orchestrator] Idle pre-return compaction failed: %s', err instanceof Error ? err.message : String(err))
      } finally {
        clearTimeout(timer)
        rt.compactingNow = false
      }
    } else {
      rt.compactingNow = false
    }

    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return
    const state = this.store.getSession(sessionId)
    if (!state) return

    // Guard against stale compaction finishing after a new user turn or mode/phase change.
    if (
      (rt.userTurnSeq || 0) !== job.turnSeq
      || (rt.configGen || 0) !== job.configGen
      || state.phase !== job.expectedPhase
    ) {
      return
    }

    if (compactResult) {
      const savedK = compactResult.shadowedTokenCount
        ? Math.round(compactResult.shadowedTokenCount / 1000)
        : Math.round((job.tokens || 0) / 1000)
      const histType = job.reason === 'cliff_compact'
        ? 'cliff_compact'
        : (job.reason === 'pre_switch' ? 'pre_switch_compact' : (job.reason === 'manual' ? 'manual_compact' : 'pre_return_compact'))
      const summary = job.reason === 'cliff_compact'
        ? `Auto-slimmed ~${savedK}K before ${Math.round((job.cliffTokens || 0) / 1000)}K price cliff`
        : `Compacted ~${savedK}K via host compaction before ${formatRoute(job.targetRoute || effective.planner)}`
      this.store.pushHistory(sessionId, {
        type: histType,
        fromModel: formatRoute(job.executorRoute),
        toModel: formatRoute(job.executorRoute),
        summary,
      })
      rt.lastBilledInput = 0
    }

    if (job.enterFinalReview) {
      const reviewerRoute = effective.reviewer || null
      const reviewerSel = reviewerRoute ? toModelSelection(reviewerRoute) : null
      let useDedicatedReviewer = Boolean(job.useDedicatedReviewer && reviewerRoute && reviewerSel && validateRouteAvailable(this.llm, reviewerRoute).ok)
      let targetRoute = useDedicatedReviewer ? reviewerRoute : effective.planner
      let selRes = this._trySelectModel(agent, targetRoute)
      if (!selRes.ok && useDedicatedReviewer) {
        this.logger?.warn?.('[dsh-orchestrator] Dedicated reviewer switch failed (%s), falling back to Planner', selRes.error || 'unknown')
        useDedicatedReviewer = false
        targetRoute = effective.planner
        selRes = this._trySelectModel(agent, targetRoute)
      }
      if (!selRes.ok) {
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.store.scheduleSave()
        return
      }
      state.phase = useDedicatedReviewer ? 'reviewing' : 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      rt.reviewRoundsInTurn = (rt.reviewRoundsInTurn || 0) + 1
      rt.activeReviewKind = 'final_review'
      rt.compactedBeforeReturn = false
      rt.compactedBeforeFinalReview = false
      this.store.pushHistory(sessionId, {
        type: 'final_review',
        fromModel: formatRoute(job.executorRoute),
        toModel: formatRoute(targetRoute),
        summary: job.planSummary || state.activePlanSummary || 'Final review',
      })
      this.store.scheduleSave()
      const notice = buildReviewNotice('final_review', {
        executor: formatRoute(job.executorRoute),
        reviewer: useDedicatedReviewer ? formatRoute(reviewerRoute) : undefined,
        dedicatedReviewer: useDedicatedReviewer,
        compacted: Boolean(compactResult),
        planSummary: job.planSummary || state.activePlanSummary,
        verification: job.verification || rt.verifyEvidence,
      })
      if (typeof agent.followup === 'function') {
        agent.followup(notice)
      } else {
        agent.steer(notice)
      }
      return
    }

    if (job.targetRoute) {
      this._trySelectModel(agent, job.targetRoute)
    } else if (state.phase === 'planning') {
      this._trySelectModel(agent, effective.planner)
    }
    this.store.scheduleSave()
  }

  /**
   * Immediately slim/compact conversation history on the cheap Executor model
   * (or queue on idle if the agent is currently running), then restore `targetRoute`.
   */
  async compactSessionNow(sessionId, agent, { reason = 'manual', targetRoute = null } = {}) {
    if (!sessionId || !isValidSessionId(sessionId)) return { ok: false, error: 'Invalid sessionId.' }
    const compaction = typeof this.getCompaction === 'function' ? this.getCompaction() : null
    if (!compaction || typeof compaction.compactNow !== 'function') {
      return { ok: false, error: 'Host compaction is unavailable.' }
    }
    if (!agent) return { ok: false, error: 'No active session agent.' }
    this._captureWorkspaceRoot(sessionId, agent)
    const rt = this._runtimeFor(sessionId)
    if (rt.compactingNow) return { ok: true, alreadyCompacting: true }

    const effective = this.store.getEffective(sessionId)
    const state = this.store.getSession(sessionId)
    const restoreRoute = targetRoute || (state?.phase === 'direct'
      ? effective.executor
      : (state?.phase === 'executing'
        ? (rt.activeExecutorRoute || effective.executor)
        : (state?.phase === 'reviewing' ? (effective.reviewer || effective.planner) : effective.planner)))

    if (agent.status && agent.status !== 'idle') {
      rt.pendingIdleCompact = {
        tokens: rt.lastBilledInput || 0,
        enterFinalReview: false,
        useDedicatedReviewer: false,
        executorRoute: effective.executor,
        targetRoute: restoreRoute,
        selectExecutorFirst: true,
        reason,
        turnSeq: rt.userTurnSeq || 0,
        configGen: rt.configGen || 0,
        expectedPhase: state?.phase || 'planning',
      }
      return { ok: true, queued: true }
    }

    rt.compactingNow = true
    const switchedToExec = Boolean(effective.executor && validateRouteAvailable(this.llm, effective.executor).ok && this._trySelectModel(agent, effective.executor).ok)
    const ac = new AbortController()
    let timer
    let compactResult = null
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          ac.abort()
          reject(new Error(`Compaction timed out after ${this.compactTimeoutMs}ms`))
        }, this.compactTimeoutMs)
      })
      compactResult = await Promise.race([
        Promise.resolve(compaction.compactNow(agent, ac.signal)),
        timeoutPromise,
      ])
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      clearTimeout(timer)
      rt.compactingNow = false
      if (restoreRoute && (switchedToExec || targetRoute)) {
        this._trySelectModel(agent, restoreRoute)
      }
    }

    const savedTokens = compactResult?.shadowedTokenCount || rt.lastBilledInput || 0
    const savedK = Math.round(savedTokens / 1000)
    const histType = reason === 'pre_switch' ? 'pre_switch_compact' : 'manual_compact'
    const summary = reason === 'pre_switch'
      ? `Slimmed ~${savedK}K before switching Planner to ${formatRoute(restoreRoute)}`
      : `Slimmed ~${savedK}K via cheap Executor`
    this.store.pushHistory(sessionId, {
      type: histType,
      fromModel: formatRoute(effective.executor || restoreRoute),
      toModel: formatRoute(restoreRoute),
      summary,
    })
    rt.lastBilledInput = 0
    this.store.scheduleSave()
    return { ok: true, compacted: true, savedTokens }
  }

  /**
   * Freeze DSH's core {{provider}} / {{model}} prompt variables to a single pair string
   * while Orchestrator is enabled so switching Planner <-> Executor never alters Line 3
   * of the system prompt (which otherwise triggers Node 0 replacement or repeated in-history copies).
   */
  stabilizePromptAssembly(assembly, agent) {
    if (!assembly || !agent || this.isSubagentSession(agent)) return assembly
    const effective = this.store.getEffective(agent.id)
    if (!this.isReady(effective)) return assembly
    return {
      ...assembly,
      variables: {
        ...(assembly.variables || {}),
        provider: effective.planner.provider,
        model: `${effective.planner.model} (Planner) / ${effective.executor.model} (Executor)`,
      },
    }
  }

  getPromptSection(context) {
    const agent = context?.agent
    if (!agent || this.isSubagentSession(agent)) return ''
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return ''
    if (this.isContractPathActive(sessionId)) {
      return buildContractProtocolSection({ effective })
    }
    return buildProtocolSection({ effective })
  }

  checkGuard(execution) {
    const agent = execution?.agent
    const isContractTool = execution?.name === CONTRACT_TOOL
    if (!agent || !agent.id || this.isSubagentSession(agent)) {
      return isContractTool
        ? { reason: `Tool "${CONTRACT_TOOL}" is not permitted for subagents or missing agent sessions.` }
        : undefined
    }
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) {
      return isContractTool
        ? { reason: `Tool "${CONTRACT_TOOL}" is only available when Orchestrator is enabled and configured.` }
        : undefined
    }
    if (isContractTool && !this.isContractPathActive(sessionId)) {
      return { reason: `Tool "${CONTRACT_TOOL}" is only available when contractMode is "on" on an eligible active session.` }
    }
    const state = this.store.ensureSession(sessionId)
    const rt = this.runtime.get(sessionId)
    if (state.phase === 'executing' && ['spawn_agent', 'agent', 'invoke_subagent'].includes(execution.name) && rt) {
      rt.spawnedSubagentInExec = true
    }
    const activeWorkerCount = this.workers.countRunning(sessionId)
    const hasUnmanagedSubagent = this._hasUnmanagedRunningSubagent(sessionId, rt)
    const activeReviewKind = rt?.activeReviewKind || null
    const toolArgs = execution?.arguments ?? execution?.args ?? null
    const toolMeta = execution?.tool?.metadata ?? execution?.metadata ?? null
    const contractBeforeChecksPending = Boolean(rt?.contractTracker?.hasPendingBeforeChecks?.())
    let contractBeforeCheckAllowed = false
    if (contractBeforeChecksPending && SHELL_TOOLS.has(execution.name)) {
      const cmd = extractShellCommand(toolArgs)
      if (typeof cmd === 'string') {
        for (const chk of rt.contractTracker.checks.values()) {
          if (chk.when === 'before' && chk.command && matchVerifyCommand(cmd, chk.command, extractVerifySubcommands(chk.command)).matched) {
            contractBeforeCheckAllowed = true
            break
          }
        }
      }
    }
    return checkToolGuard(execution.name, state, effective, activeReviewKind, toolArgs, toolMeta, {
      plannerSelfExecuting: Boolean(rt?.plannerSelfExecuting),
      verifyCommand: rt?.verifyEvidence?.command || '',
      contractActive: this.isContractPathActive(sessionId),
      contractExecutionActive: this.isContractExecutionActive(sessionId),
      contractBeforeChecksPending,
      contractBeforeCheckAllowed,
      activeWorkerCount,
      hasUnmanagedSubagent,
      hasActiveSubagent: activeWorkerCount > 0 || hasUnmanagedSubagent,
      onVerifyPassThrough: (cmd, pattern) => {
        this.store.pushHistory(sessionId, {
          type: 'final_verify_passthrough',
          summary: `${cmd.slice(0, 160)}${pattern ? ` (${pattern})` : ''}`,
        })
      },
    })
  }

  isContractPathActive(sessionId) {
    const effective = this.store.getEffective(sessionId)
    if ((effective?.contractMode || 'off') !== 'on') return false
    if (!this.isReady(effective)) return false
    if ((effective?.executionMode || 'auto') !== 'auto') return false
    const state = this.store.getSession(sessionId)
    if (state?.phase === 'direct') return false
    const rt = this.runtime.get(sessionId)
    if (rt?.contractTracker) return true
    const elig = evaluateContractEligibility({
      effective,
      state,
      rt,
      hostCapabilities: this.getHostCapabilities(),
      activeWorkerCount: this.workers.countRunning(sessionId),
      autoIsolatedContextTokens: this.autoIsolatedContextTokens,
    })
    return elig.eligible
  }

  isContractExecutionActive(sessionId) {
    const rt = this.runtime.get(sessionId)
    if (!rt?.contract || !rt?.contractTracker) return false
    const state = this.store.getSession(sessionId)
    if (!state) return false
    if (rt.contract.owner === 'self') return Boolean(rt.plannerSelfExecuting && state.phase === 'planning')
    return state.phase === 'executing'
  }

  getAdmittedOrchestratorTools(agent) {
    return [CONTRACT_TOOL, HANDOFF_TOOL, HANDBACK_TOOL].filter((name) => this.isToolAdmitted(name, agent))
  }

  isToolAdmitted(toolName, agent) {
    if (!agent || !agent.id || this.isSubagentSession(agent)) return false
    if (toolName !== HANDOFF_TOOL && toolName !== HANDBACK_TOOL && toolName !== CONTRACT_TOOL) return false
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    const state = this.store.getSession(sessionId)
    const readyOrEntered = this.isReady(effective) || Boolean(state?.entered)
    if (!readyOrEntered) return false
    if (toolName === HANDBACK_TOOL) return !this.isContractExecutionActive(sessionId)
    const contractPath = this.isContractPathActive(sessionId)
    if (toolName === CONTRACT_TOOL) return contractPath
    return !contractPath
  }

  _freezeContractNotice(text, summary = '') {
    const cleanSummary = String(summary || text || 'Orchestrator contract notice').trim().slice(0, 140)
    return Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text })]),
      source: Object.freeze({ kind: 'dsh-orchestrator', form: 'notice', summary: cleanSummary }),
    })
  }

  _syncReadDigests(workspaceRoot, relPaths = []) {
    if (!workspaceRoot || !existsSync(workspaceRoot)) return {}
    const out = {}
    for (const fp of relPaths) {
      const s = String(fp || '').trim().replace(/\\/g, '/')
      if (!s || isSensitivePath(s) || s.includes('..')) continue
      try {
        const abs = join(workspaceRoot, s)
        out[s] = existsSync(abs) ? createHash('sha256').update(readFileSync(abs)).digest('hex') : 'ENOENT'
      } catch {
        // leave uncaptured; async computeSafeInputDigests handles unconfirmed
      }
    }
    return out
  }

  _trackContractToolCall(sessionId, rt, callId, name, rawArgs) {
    if (!rt?.contractTracker || !rt?.contract) return
    if (callId) {
      if (!rt.contractCallOwners) rt.contractCallOwners = new Map()
      rt.contractCallOwners.set(callId, {
        taskId: rt.contract.taskId,
        generation: rt.contract.generation || 1,
      })
    }
    const tracker = rt.contractTracker
    const cmd = SHELL_TOOLS.has(name) ? extractShellCommand(rawArgs) : null
    if (callId && SHELL_TOOLS.has(name) && typeof cmd === 'string') {
      const parsedArgs = typeof rawArgs === 'string'
        ? (() => { try { return JSON.parse(rawArgs) } catch { return null } })()
        : (rawArgs && typeof rawArgs === 'object' ? rawArgs : null)
      const callWorkdir = typeof (parsedArgs?.workdir || parsedArgs?.cwd || parsedArgs?.workingDirectory) === 'string'
        ? String(parsedArgs.workdir || parsedArgs.cwd || parsedArgs.workingDirectory).trim()
        : ''
      const matched = []
      let pipedDisplay = false
      const beforePending = tracker.hasPendingBeforeChecks()
      for (const chk of tracker.checks.values()) {
        if (!chk.command) continue
        if (chk.when === 'before' && chk.status === EVIDENCE_STATUS.PASSED) continue
        if (chk.when === 'after' && beforePending) continue
        if (chk.cwd && callWorkdir) {
          const expectedDir = resolve(rt.workspaceRoot || '.', chk.cwd)
          const actualDir = resolve(rt.workspaceRoot || '.', callWorkdir)
          if (actualDir !== expectedDir) continue
        }
        const vm = matchVerifyCommand(cmd, chk.command, extractVerifySubcommands(chk.command))
        if (vm.matched) {
          matched.push({ checkId: chk.id, matchedSubs: vm.matchedSubs || [] })
          if (vm.pipedDisplay) pipedDisplay = true
          tracker.recordCallStart({
            sessionId,
            generation: rt.contract.generation,
            wave: rt.contractWave || 0,
            callId,
            checkId: chk.id,
            workRev: rt.contract.workRev,
          })
        }
      }
      if (tracker.regression?.command && !beforePending) {
        const vm = matchVerifyCommand(cmd, tracker.regression.command, extractVerifySubcommands(tracker.regression.command))
        if (vm.matched) {
          matched.push({ checkId: '__repo_regression__', matchedSubs: vm.matchedSubs || [] })
          if (vm.pipedDisplay) pipedDisplay = true
          tracker.recordCallStart({
            sessionId,
            generation: rt.contract.generation,
            wave: rt.contractWave || 0,
            callId,
            checkId: '__repo_regression__',
            workRev: rt.contract.workRev,
          })
        }
      }
      if (matched.length > 0) {
        if (!rt.contractLongCheckStartedAt) rt.contractLongCheckStartedAt = Date.now()
        rt.contractCheckCallMap.set(callId, {
          matched,
          pipedDisplay,
          workRev: rt.contract.workRev,
          wave: rt.contractWave || 0,
          taskId: rt.contract.taskId,
          generation: rt.contract.generation || 1,
        })
        return
      }
    }
    const isMut = MUTATING_TOOLS.has(name) || (SHELL_TOOLS.has(name) && typeof cmd === 'string' && detectMutatingShellCommand(cmd, { shell: name }).mutating)
    if (isMut) {
      rt.contract.workRev += 1
      tracker.invalidateAfterChecks('owner_write')
      rt.contractLastVerifiedDigests = null
      const modPaths = extractModifiedFilePaths(name, rawArgs).map((fp) => normalizeFilePath(fp, rt.workspaceRoot)).filter(Boolean)
      for (const np of modPaths) rt.readFilesInTurn.delete(np)
      if (callId) {
        if (rt.contractPendingWriteCalls.size >= 200) {
          const oldest = rt.contractPendingWriteCalls.keys().next().value
          if (oldest) rt.contractPendingWriteCalls.delete(oldest)
        }
        rt.contractPendingWriteCalls.set(callId, {
          paths: modPaths,
          preDigests: rt.workspaceRoot && modPaths.length > 0 ? this._syncReadDigests(rt.workspaceRoot, modPaths) : null,
          taskId: rt.contract.taskId,
          generation: rt.contract.generation || 1,
        })
      }
      for (const it of tracker.items.values()) {
        if (it.deliverAt && modPaths.includes(it.deliverAt)) {
          it.deliverAtSatisfied = true
        }
      }
    } else if (callId && /^(?:read|view|get)/i.test(name)) {
      const parsedRead = typeof rawArgs === 'string'
        ? (() => { try { return JSON.parse(rawArgs) } catch { return null } })()
        : (rawArgs && typeof rawArgs === 'object' ? rawArgs : null)
      const fp = parsedRead?.file_path || parsedRead?.filePath || parsedRead?.path || parsedRead?.TargetFile || parsedRead?.AbsolutePath || ''
      const norm = typeof fp === 'string' && fp.trim() ? normalizeFilePath(fp.trim(), rt.workspaceRoot) : ''
      if (norm) {
        if (rt.contractPendingExecReadCalls.size >= 200) {
          const oldest = rt.contractPendingExecReadCalls.keys().next().value
          if (oldest) rt.contractPendingExecReadCalls.delete(oldest)
        }
        rt.contractPendingExecReadCalls.set(callId, {
          path: norm,
          taskId: rt.contract.taskId,
          generation: rt.contract.generation || 1,
        })
      }
    }
  }

  _trackContractToolResult(rt, callId, event, structured, repairCode, isErr) {
    if (!rt?.contractTracker || !rt?.contract) return { activeContract: false, belongsToActiveTask: true }
    const ownerEntry = callId ? rt.contractCallOwners?.get(callId) : null
    const mapped = callId ? rt.contractCheckCallMap.get(callId) : null
    const pendingWrite = callId ? rt.contractPendingWriteCalls.get(callId) : null
    const pendingExecRead = callId ? rt.contractPendingExecReadCalls.get(callId) : null
    if (callId) {
      rt.contractCallOwners?.delete(callId)
      rt.contractCheckCallMap.delete(callId)
      rt.contractPendingWriteCalls.delete(callId)
      rt.contractPendingExecReadCalls.delete(callId)
    }
    const activeTaskId = rt.contract.taskId
    const activeGen = Number(rt.contract.generation || 1)
    const belongsToActiveTask = Boolean(
      (ownerEntry && ownerEntry.taskId === activeTaskId && Number(ownerEntry.generation || 1) === activeGen)
      || (mapped && (!mapped.taskId || (mapped.taskId === activeTaskId && Number(mapped.generation || 1) === activeGen))),
    )
    if (!belongsToActiveTask) return { activeContract: true, belongsToActiveTask: false }

    const tracker = rt.contractTracker
    const eventErrMsg = String(
      event?.data?.error?.message
      || (typeof event?.data?.error === 'string' ? event.data.error : '')
      || '',
    )
    const eventText = String(event?.data?.message?.content?.[0]?.text || '')
    const hasExplicitCheckEnvBlock = Boolean(
      mapped
      && (structured?.envBlocked
        || structured?.sandboxDenied
        || ((!structured || typeof structured.exitCode !== 'number')
          && (isErr || event?.data?.isError || Boolean(event?.data?.error))
          && (event?.data?.error?.code === 'SANDBOX_UNAVAILABLE'
            || event?.data?.error?.code === 'SANDBOX_DENIED'
            || event?.data?.error?.code === 'SPAWN_FAILED'
            || /\b(?:no sandbox backend is usable|sandbox-exec:\s*sandbox_apply|sandbox-local:)\b/i.test(`${eventErrMsg}\n${eventText}`)))),
    )

    if (!mapped && structured?.sandboxDenied) {
      rt.contractPermissionDenied = true
    }
    const rawMsg = String(
      event?.data?.error?.message
      || event?.data?.error
      || event?.data?.message?.content?.[0]?.text
      || event?.data?.result?.error
      || `${structured?.stdout || ''}\n${structured?.stderr || ''}\n${structured?.contentText || ''}`,
    )
    if (isErr || repairCode) {
      if (/\b(?:401|403|unauthorized|missing credentials|api[_ ]?key)\b/i.test(rawMsg)) {
        rt.contractMissingCreds = true
      } else if (!hasExplicitCheckEnvBlock && /\b(?:permission denied|eperm|eacces|approval denied|sandbox denied)\b/i.test(rawMsg)) {
        rt.contractPermissionDenied = true
      } else if (/\b(?:429|rate limit|etimedout|econnreset|503)\b/i.test(rawMsg)) {
        rt.contractTransientInfraError = true
      }
    }

    if (pendingWrite && !isErr && !repairCode && !structured?.isError && !structured?.sandboxDenied && !structured?.envBlocked) {
      if (rt.workspaceRoot && pendingWrite.paths.length > 0 && pendingWrite.preDigests) {
        const postDigests = this._syncReadDigests(rt.workspaceRoot, pendingWrite.paths)
        if (!digestsEqual(pendingWrite.preDigests, postDigests)) {
          rt.contractStepHadProgress = true
        }
      } else {
        rt.contractStepHadProgress = true
      }
    }
    if (pendingExecRead && !isErr && !repairCode && !structured?.isError && !structured?.sandboxDenied && !structured?.envBlocked) {
      const diskDigest = rt.workspaceRoot ? this._syncReadDigests(rt.workspaceRoot, [pendingExecRead.path])[pendingExecRead.path] : null
      const contentBasis = diskDigest || eventText || structured?.contentText || structured?.stdout || ''
      const readDigest = createHash('sha256').update(String(contentBasis)).digest('hex')
      if (rt.contractSeenReadDigests.get(pendingExecRead.path) !== readDigest) {
        rt.contractSeenReadDigests.set(pendingExecRead.path, readDigest)
        rt.contractStepHadProgress = true
      }
    }

    if (!mapped) return { activeContract: true, belongsToActiveTask: true }
    const evOut = event?.data?.output?.stdout
    const stdoutText = structured
      ? (structured.missingOutput ? '' : (structured.stdout || ''))
      : (typeof evOut === 'string' ? evOut : (typeof evOut?.text === 'string' ? evOut.text : ''))
    const combinedIsError = Boolean(isErr || structured?.isError || event?.data?.isError)
    const resultPayload = {
      isError: combinedIsError,
      error: event?.data?.error || null,
      output: structured
        ? {
            ...structured,
            stdout: stdoutText,
            isError: combinedIsError,
            ...(hasExplicitCheckEnvBlock ? { envBlocked: true } : {}),
          }
        : {
            exitCode: isErr ? 1 : null,
            stdout: stdoutText,
            isError: combinedIsError,
            ...(hasExplicitCheckEnvBlock ? { envBlocked: true, execCategory: 'env_sandbox_unavailable' } : {}),
          },
    }
    const artifactDigest = event?.data?.artifactDigest || structured?.artifactDigest || null
    const outputDigest = structured
      ? (structured.missingOutput ? null : (structured.outputDigest || null))
      : (stdoutText ? createHash('sha256').update(stdoutText).digest('hex') : null)
    let anyPassed = false
    for (const entry of (mapped.matched || [])) {
      const res = tracker.recordCallResult({
        sessionId: rt.contract.sessionId || event?.sessionId || '',
        generation: rt.contract.generation,
        wave: rt.contractWave || 0,
        callId,
        checkId: entry.checkId,
        matchedSubs: entry.matchedSubs,
        result: resultPayload,
        pipedDisplay: mapped.pipedDisplay,
        currentWorkRev: rt.contract.workRev,
        repairCode,
        artifactDigest,
        outputDigest,
        cwd: structured?.cwd || null,
        workspaceRoot: rt.workspaceRoot || '',
      })
      if (res && !res.ignored) {
        const eff = this.store.getEffective(rt.contract.sessionId || event?.sessionId || '')
        this._recordObservation(rt.contract.sessionId || event?.sessionId || '', eff, {
          kind: 'contract_check_result',
          checkId: entry.checkId,
          status: res.status || null,
          reason: res.reason || null,
          execCategory: res.execCategory || null,
          envBlocked: Boolean(res.envBlocked),
          exitCode: structured?.exitCode ?? null,
          taskId: rt.contract.taskId,
          contractRev: rt.contract.contractRev,
          workRev: rt.contract.workRev,
        })
      }
      if (
        res && !res.ignored && !res.stale && !repairCode
        && (res.status === EVIDENCE_STATUS.PASSED || res.status === EVIDENCE_STATUS.FAILED)
        && rt.contractPendingAction
        && mapped.wave === rt.contractPendingAction.wave
      ) {
        const targetIds = rt.contractPendingAction.evidenceIds || []
        if (targetIds.length === 0 || targetIds.includes(entry.checkId)) {
          if (!rt.contractPendingAction.observedCheckIds) {
            rt.contractPendingAction.observedCheckIds = new Set()
          }
          rt.contractPendingAction.observedCheckIds.add(entry.checkId)
          if (
            targetIds.length === 0
            || res.status === EVIDENCE_STATUS.FAILED
            || targetIds.every((cid) => rt.contractPendingAction.observedCheckIds.has(cid))
          ) {
            rt.contractPendingAction.observedMatchingResult = true
          }
        }
      }
      if (res?.status === EVIDENCE_STATUS.PASSED) {
        anyPassed = true
        rt.contractStepHadProgress = true
      } else if (res?.status === EVIDENCE_STATUS.FAILED && !res.envBlocked) {
        const failSig = `${rt.contract.workRev}:${res.reason || ''}:${outputDigest || ''}`
        if (rt.contractSeenFailedChecks.get(entry.checkId) !== failSig) {
          rt.contractSeenFailedChecks.set(entry.checkId, failSig)
          rt.contractStepHadProgress = true
        }
      }
    }
    if ((tracker.pendingCalls?.size || 0) === 0) {
      rt.contractLongCheckStartedAt = null
    }
    if (anyPassed && rt.workspaceRoot) {
      rt.contractLastVerifiedDigests = this._syncReadDigests(rt.workspaceRoot, rt.contract.writeTargets || [])
    }
    return { activeContract: true, belongsToActiveTask: true }
  }

  async _persistContractState(sessionId, rt, extra = {}) {
    if (!this.contracts || !rt?.contract || !rt?.contractTracker) return true
    const summary = rt.contractTracker.summarize()
    return this.contracts.saveSession(sessionId, {
      taskId: rt.contract.taskId,
      generation: rt.contract.generation,
      contractRev: rt.contract.contractRev,
      workRev: rt.contract.workRev,
      owner: rt.contract.owner,
      workStatus: extra.workStatus || 'running',
      verificationStatus: extra.verificationStatus || (summary.verifiedCount === summary.totalItems ? 'verified' : 'partial'),
      items: summary.itemStates,
      checks: [...rt.contractTracker.checks.values()].map((c) => ({ id: c.id, status: c.status, when: c.when, command: c.command })),
      riskIds: extra.riskIds || [],
      remainingActions: rt.contractQuotas,
      dedupedFailures: rt.contractDedupedFailures,
      ...(extra.pendingActionId !== undefined ? { pendingActionId: extra.pendingActionId } : {}),
      outcome: extra.outcome || null,
    })
  }

  async _runContractTurnStopping(agent, effective, state, rt, signal = null) {
    const sessionId = agent.id
    const tracker = rt.contractTracker
    const contract = rt.contract
    if (!tracker || !contract) return false
    if (signal?.aborted) rt.contractCancelled = true

    // Check external/equal-length tampering if checks passed cleanly and owner did not write since
    if (!rt.contractCancelled && rt.workspaceRoot && rt.contractLastVerifiedDigests && (contract.writeTargets || []).length > 0) {
      const current = await computeSafeInputDigests(rt.workspaceRoot, contract.writeTargets)
      if (signal?.aborted) {
        rt.contractCancelled = true
      } else if (!current.ok) {
        tracker.invalidateAfterChecks('input_unconfirmed')
      } else if (!digestsEqual(rt.contractLastVerifiedDigests, current.digests)) {
        tracker.invalidateAfterChecks('external_file_modified')
        tracker.userEditConflict = true
      }
    }

    const summary = tracker.summarize()
    const ledger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
    const pendingMeta = rt.contractPendingAction
    const activePendingId = rt.contractPendingActionId
      || (ledger && ledger.taskId === contract.taskId && ledger.generation === contract.generation ? ledger.pendingActionId : null)
    if (activePendingId) {
      if (summary.inFlightCount > 0) {
        await this._persistContractState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['pending_action_in_flight'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
      const hasMatchingResult = Boolean(
        pendingMeta
        && pendingMeta.actionId === activePendingId
        && pendingMeta.observedMatchingResult === true,
      )
      if (!hasMatchingResult) {
        await this._persistContractState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['pending_action_unconfirmed'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
      if (this.contracts) {
        const settled = await this.contracts.settleAction(sessionId, activePendingId)
        if (!settled?.ok) {
          await this._persistContractState(sessionId, rt, {
            workStatus: 'paused',
            verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
            riskIds: ['pending_action_settle_failed', settled?.error || 'settle_failed'],
            pendingActionId: activePendingId,
            outcome: 'pause',
          })
          this._finalizeTurn(state, rt)
          state.phase = 'planning'
          state.executorStepsSinceReview = 0
          state.updatedAt = Date.now()
          this._trySelectModel(agent, effective.planner)
          this.store.scheduleSave()
          return false
        }
        rt.contractPendingActionId = null
        rt.contractPendingAction = null
        if (settled.record?.remainingActions) {
          rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...settled.record.remainingActions }
        }
        if (Array.isArray(settled.record?.dedupedFailures)) {
          rt.contractDedupedFailures = [...settled.record.dedupedFailures]
        }
      } else {
        rt.contractPendingActionId = null
        rt.contractPendingAction = null
      }
    }

    if ((effective.contractMode || 'off') !== 'on') {
      await this._persistContractState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['contract_mode_disabled'],
        outcome: 'pause',
      })
      this._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }

    const modFiles = [...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || [])]
    const cov = analyzePlanCoverage(contract.writeTargets, modFiles, rt.workspaceRoot)
    const oobFiles = this._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
    const testAudit = detectTouchedTestFiles(modFiles, contract.writeTargets, rt.workspaceRoot)
    const risksEval = evaluateContractRisks({
      outOfBounds: oobFiles.length > 0,
      suspiciousTestWeakening: testAudit.undeclaredTestFiles.length > 0,
      userEditConflict: tracker.userEditConflict,
    })
    const spin = evaluateContractSpin({ stepsWithoutProgress: rt.contractStepsWithoutProgress || 0 })

    const reviewerRoute = effective.reviewer || null
    const reviewerAvail = reviewerRoute ? validateRouteAvailable(this.llm, reviewerRoute) : { ok: false }
    const snapshot = {
      owner: contract.owner,
      checks: [...tracker.checks.values()],
      itemStates: summary.itemStates,
      regressionStatus: summary.regressionStatus,
      hasRegressionCommand: Boolean(tracker.regression?.command),
      inFlightCalls: summary.inFlightCount,
      userEditConflict: tracker.userEditConflict,
      cancelled: rt.contractCancelled,
      approvalInvalid: rt.contractApprovalInvalid,
      permissionDenied: rt.contractPermissionDenied,
      missingCredentials: rt.contractMissingCreds,
      envBlocked: (summary.envBlockedCheckIds?.length || 0) > 0 || Boolean(summary.regressionEnvBlocked),
      regressionEnvBlocked: Boolean(summary.regressionEnvBlocked),
      transientInfraError: rt.contractTransientInfraError,
      outOfBounds: oobFiles.length > 0,
      suspiciousTestWeakening: testAudit.undeclaredTestFiles.length > 0,
      unresolvedRisks: risksEval.unresolved,
      remainingActions: rt.contractQuotas,
      dedupedFailures: rt.contractDedupedFailures,
      adjudicationDone: rt.contractAdjudicationDone,
      spinEscalated: spin.state === 'escalate',
      latestReview: rt.contractLatestReview,
      workRev: contract.workRev,
      contractRev: contract.contractRev,
      finalReviewPolicy: effective.finalReview,
      contractReviewHint: contract.reviewHint,
      userRequestedReview: Boolean(rt.contractUserRequestedReview || contract.userRequestedReview),
      dedicatedReviewerConfigured: Boolean(reviewerRoute),
      dedicatedReviewerAvailable: Boolean(reviewerRoute && reviewerAvail.ok),
      reviewRoundsUsed: rt.reviewRoundsInTurn || 0,
      existingReviewCap: this.maxFinalReviewRounds,
    }

    const decision = decide(snapshot)
    this._recordObservation(sessionId, effective, {
      kind: 'contract_decision',
      action: decision.action,
      actor: decision.actor,
      reasonCodes: decision.reasonCodes,
      evidenceIds: decision.evidenceIds,
    })

    const infraTargetIds = decision.action === 'infra_recover'
      ? [
          ...[...tracker.checks.values()]
            .filter((c) => c.command && c.status !== EVIDENCE_STATUS.PASSED)
            .map((c) => c.id),
          ...(tracker.regression?.command && summary.regressionStatus !== EVIDENCE_STATUS.PASSED ? ['__repo_regression__'] : []),
        ]
      : []
    const isExecutionAction = (
      decision.action === 'executor_supplement_checks'
      || decision.action === 'executor_local_fix'
      || decision.action === 'infra_recover'
    )
    const isSteerableAction = (
      decision.action === 'executor_supplement_checks'
      || decision.action === 'executor_local_fix'
      || decision.action === 'planner_adjudicate'
      || (decision.action === 'infra_recover' && infraTargetIds.length > 0)
    )
    if (decision.deductKey && (!isSteerableAction || typeof agent.steer !== 'function')) {
      await this._persistContractState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: [...decision.reasonCodes, 'action_not_dispatchable'],
        outcome: 'pause',
      })
      this._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }
    if (decision.deductKey && isExecutionAction) {
      const execAuth = this._canDispatchContractExecutionAction(agent, effective, state, rt, contract)
      if (!execAuth.ok) {
        await this._persistContractState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: [...decision.reasonCodes, execAuth.reason],
          outcome: 'pause',
        })
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
    }

    const targetEvidenceIds = decision.action === 'infra_recover' ? infraTargetIds : [...(decision.evidenceIds || [])]
    const preDispatch = {
      contractRef: rt.contract,
      taskId: contract.taskId,
      generation: contract.generation || 1,
      configGen: rt.configGen || 0,
      turnSeq: rt.userTurnSeq || 0,
      remainingActions: { ...DEFAULT_CONTRACT_QUOTAS, ...rt.contractQuotas },
      dedupedFailures: [...rt.contractDedupedFailures],
    }
    const isDispatchStillValid = () => {
      if (signal?.aborted) return false
      if (rt.contract !== preDispatch.contractRef) return false
      if ((rt.configGen || 0) !== preDispatch.configGen) return false
      if ((rt.userTurnSeq || 0) !== preDispatch.turnSeq) return false
      const curEff = this.store.getEffective(sessionId)
      const curSt = this.store.getSession(sessionId)
      if (!curSt || !this.isReady(curEff) || (curEff.contractMode || 'off') !== 'on') return false
      if (isExecutionAction) {
        return this._canDispatchContractExecutionAction(agent, curEff, curSt, rt, contract).ok
      }
      if (decision.action === 'planner_adjudicate') {
        return curSt.phase === 'executing' || Boolean(rt.plannerSelfExecuting)
      }
      return true
    }
    const rollbackPreemptedDispatch = async (actionIdToAbort, { reason = 'handback_preempted', preempted = true } = {}) => {
      if (this.contracts && actionIdToAbort) {
        const aborted = await this.contracts.abortUnstartedAction(sessionId, {
          taskId: preDispatch.taskId,
          generation: preDispatch.generation,
          actionId: actionIdToAbort,
          remainingActions: preDispatch.remainingActions,
          dedupedFailures: preDispatch.dedupedFailures,
          reason,
        })
        if (!aborted?.ok) {
          const committed = await this.contracts.readCommitted(sessionId).catch(() => this.contracts.getCached(sessionId))
          if (committed) {
            rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(committed.remainingActions || {}) }
            rt.contractDedupedFailures = Array.isArray(committed.dedupedFailures) ? [...committed.dedupedFailures] : []
            rt.contractPendingActionId = committed.pendingActionId || null
            if (!committed.pendingActionId || rt.contractPendingAction?.actionId !== committed.pendingActionId) {
              rt.contractPendingAction = null
            }
          }
          this.store.pushHistory(sessionId, {
            type: 'contract_abort_failed',
            summary: `Failed to roll back unstarted contract action ${actionIdToAbort}; run /orchestrator contract reconcile`,
            reason: aborted?.error || 'abort_failed',
          })
          if (!preempted) {
            this._finalizeTurn(state, rt)
            state.phase = 'planning'
            state.executorStepsSinceReview = 0
            rt.plannerSelfExecuting = false
            state.updatedAt = Date.now()
            this._trySelectModel(agent, effective.planner)
          }
          this.store.scheduleSave()
          return false
        }
      }
      if (actionIdToAbort && rt.contractPendingActionId === actionIdToAbort) {
        rt.contractPendingActionId = null
        rt.contractPendingAction = null
      }
      rt.contractQuotas = { ...preDispatch.remainingActions }
      rt.contractDedupedFailures = [...preDispatch.dedupedFailures]
      if (!preempted) {
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
      }
      return false
    }

    const commitAndCheckDispatch = async (patch, prevWave = null) => {
      let persisted = false
      let persistErr = null
      try {
        const saved = await this._persistContractState(sessionId, rt, patch)
        persisted = saved !== false
      } catch (err) {
        persistErr = err
        persisted = false
      }
      const stillValid = isDispatchStillValid()
      if (!stillValid || !persisted) {
        if (prevWave !== null) rt.contractWave = prevWave
        const preempted = !stillValid
        const reason = preempted
          ? (persistErr ? 'handback_preempted_after_persist_failed' : 'handback_preempted')
          : 'dispatch_persist_failed'
        return {
          ok: false,
          result: await rollbackPreemptedDispatch(pendingActionId, { reason, preempted }),
        }
      }
      return { ok: true }
    }

    let pendingActionId = null
    if (this.contracts && decision.deductKey) {
      const actionId = `${contract.taskId}:g${contract.generation}:w${rt.contractWave}:${decision.action}`
      const beg = await this.contracts.beginAction(sessionId, actionId, decision.deductKey, decision.retryGroupKey)
      if (!beg.ok) {
        const cached = this.contracts.getCached(sessionId)
        if (cached?.remainingActions) {
          rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...cached.remainingActions }
        }
        if (Array.isArray(cached?.dedupedFailures)) {
          rt.contractDedupedFailures = [...cached.dedupedFailures]
        }
        await this._persistContractState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: [...decision.reasonCodes, beg.error || 'ledger_begin_failed'],
          outcome: 'pause',
        }).catch(() => false)
        this._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
      if (!isDispatchStillValid()) {
        return rollbackPreemptedDispatch(actionId, { reason: 'handback_preempted', preempted: true })
      }
      if (beg.record?.remainingActions) {
        rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...beg.record.remainingActions }
      }
      if (Array.isArray(beg.record?.dedupedFailures)) {
        rt.contractDedupedFailures = [...beg.record.dedupedFailures]
      }
      rt.contractPendingActionId = actionId
      rt.contractPendingAction = {
        actionId,
        action: decision.action,
        evidenceIds: targetEvidenceIds,
        wave: rt.contractWave + 1,
        observedCheckIds: new Set(),
        observedMatchingResult: false,
      }
      pendingActionId = actionId
    } else if (decision.deductKey) {
      if (Object.hasOwn(rt.contractQuotas, decision.deductKey)) {
        rt.contractQuotas[decision.deductKey] = Math.max(0, rt.contractQuotas[decision.deductKey] - 1)
      }
      if (decision.retryGroupKey && !rt.contractDedupedFailures.includes(decision.retryGroupKey)) {
        rt.contractDedupedFailures.push(decision.retryGroupKey)
      }
    }

    if (decision.action === 'infra_recover') {
      const prevWave = rt.contractWave
      rt.contractWave += 1
      const targetChecks = [...tracker.checks.values()].filter((c) => targetEvidenceIds.includes(c.id))
      if (targetEvidenceIds.includes('__repo_regression__') && tracker.regression) {
        targetChecks.push(tracker.regression)
      }
      const cmdLines = targetChecks.map((c) => `- ${c.id}: \`${c.command || '(bind first)'}\``).join('\n')
      const committed = await commitAndCheckDispatch(
        { workStatus: 'running', verificationStatus: 'pending', ...(pendingActionId ? { pendingActionId } : {}) },
        prevWave,
      )
      if (!committed.ok) return committed.result
      rt.contractTransientInfraError = false
      agent.steer(this._freezeContractNotice(`[orchestrator: contract infra_recover] Retry check(s) after transient infrastructure error (keep same owner=${contract.owner}):\n${cmdLines}`))
      return true
    }

    if (decision.action === 'executor_supplement_checks' || decision.action === 'executor_local_fix') {
      const prevWave = rt.contractWave
      rt.contractWave += 1
      const targetChecks = [...tracker.checks.values()].filter((c) => decision.evidenceIds.includes(c.id))
      if (decision.evidenceIds.includes('__repo_regression__') && tracker.regression) {
        targetChecks.push(tracker.regression)
      }
      const cmdLines = targetChecks.map((c) => `- ${c.id}: \`${c.command || '(bind first)'}\``).join('\n')
      const verb = decision.action === 'executor_supplement_checks' ? 'Supplement missing/stale verification check(s)' : 'Fix failing check(s) and re-run'
      const committed = await commitAndCheckDispatch(
        { workStatus: 'running', verificationStatus: 'pending', ...(pendingActionId ? { pendingActionId } : {}) },
        prevWave,
      )
      if (!committed.ok) return committed.result
      if (decision.action === 'executor_local_fix') {
        rt.hadContractLocalFixInTurn = true
      }
      agent.steer?.(this._freezeContractNotice(`[orchestrator: contract ${decision.action}] ${verb} (keep same owner=${contract.owner}, do NOT handback unless blocked):\n${cmdLines}`))
      return true
    }

    if (decision.action === 'planner_adjudicate') {
      const committed = await commitAndCheckDispatch(
        { workStatus: 'waiting', verificationStatus: 'failed', ...(pendingActionId ? { pendingActionId } : {}) },
        null,
      )
      if (!committed.ok) return committed.result
      rt.hadContractLocalFixInTurn = true
      this._trySelectModel(agent, effective.planner)
      state.phase = 'planning'
      rt.plannerSelfExecuting = false
      rt.contractAdjudicationDone = true
      agent.steer?.(this._freezeContractNotice(`[orchestrator: contract adjudicate] Persistent failure on (${decision.evidenceIds.join(', ')}). Provide a targeted technical ruling and re-submit or instruct the Executor.`))
      return true
    }

    if (decision.action === 'final_review') {
      const useDedicated = Boolean(reviewerRoute && reviewerAvail.ok)
      const targetRoute = useDedicated ? reviewerRoute : effective.planner
      this._trySelectModel(agent, targetRoute)
      state.phase = useDedicated ? 'reviewing' : 'planning'
      rt.plannerSelfExecuting = false
      rt.reviewRoundsInTurn = (rt.reviewRoundsInTurn || 0) + 1
      await this._persistContractState(sessionId, rt, { workStatus: 'reviewing', verificationStatus: 'pending_review' })
      agent.steer?.(this._freezeContractNotice(`[orchestrator: contract final_review] Verified ${summary.verifiedCount}/${summary.totalItems}. Read-only review required for taskId=${contract.taskId}, contractRev=${contract.contractRev}, workRev=${contract.workRev}. Call ${CONTRACT_TOOL}({ action: "review", ... }).`))
      return true
    }

    if (decision.action === 'deliver_done') {
      await this._persistContractState(sessionId, rt, {
        workStatus: 'done',
        verificationStatus: 'verified',
        outcome: 'verified',
      })
      rt.contractOutcomeInTurn = 'verified'
      this._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }

    // pause / pause_env / pause_awaiting_reviewer / settle_partial / freeze_and_escalate / wait_or_block
    await this._persistContractState(sessionId, rt, {
      workStatus: 'paused',
      verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
      riskIds: decision.reasonCodes,
      outcome: decision.action,
    })
    this._finalizeTurn(state, rt)
    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    state.updatedAt = Date.now()
    this._trySelectModel(agent, effective.planner)
    this.store.scheduleSave()
    return false
  }

  _canDispatchContractExecutionAction(agent, effective, state, rt, contract) {
    const curModel = typeof agent?.model?.current === 'function'
      ? agent.model.current()
      : (agent?.model?.provider && agent?.model?.model ? agent.model : null)
    if (contract.owner === 'inline') {
      if (state.phase !== 'executing' || rt.plannerSelfExecuting) {
        return { ok: false, reason: 'owner_role_mismatch' }
      }
      const expected = rt.activeExecutorRoute || effective.executor
      if (!expected || !validateRouteAvailable(this.llm, expected).ok) {
        return { ok: false, reason: 'owner_route_unavailable' }
      }
      if (curModel?.provider && curModel?.model && (curModel.provider !== expected.provider || curModel.model !== expected.model)) {
        return { ok: false, reason: 'owner_model_mismatch' }
      }
      return { ok: true }
    }
    if (contract.owner === 'self') {
      if (state.phase !== 'planning' || !rt.plannerSelfExecuting) {
        return { ok: false, reason: 'owner_write_authority_mismatch' }
      }
      const expected = effective.planner
      if (!expected || !validateRouteAvailable(this.llm, expected).ok) {
        return { ok: false, reason: 'owner_route_unavailable' }
      }
      if (curModel?.provider && curModel?.model && (curModel.provider !== expected.provider || curModel.model !== expected.model)) {
        return { ok: false, reason: 'owner_model_mismatch' }
      }
      return { ok: true }
    }
    return { ok: false, reason: 'owner_role_mismatch' }
  }

  async inspectContractReconcile(sessionId, { agent = null } = {}) {
    const ledger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
    const readOnlyProtected = Boolean(this.contracts?.isReadOnlyProtected(sessionId) || ledger?._newerVersion)
    const rt = this.runtime.get(sessionId)
    const state = this.store.getSession(sessionId)
    const liveAgent = agent || this._agents.get(sessionId)
    const inFlightCalls = (rt?.contractTracker?.summarize?.().inFlightCount || 0) + (rt?.verifyPendingCalls?.size || 0)
    const runningWorkers = this.workers.countRunning(sessionId)
    const agentStatus = liveAgent?.status || null
    const agentBusy = Boolean(agentStatus && agentStatus !== 'idle')
    const sameTaskExecuting = Boolean(
      rt?.contract
      && ledger
      && rt.contract.taskId === ledger.taskId
      && Number(rt.contract.generation || 1) === Number(ledger.generation || 1)
      && (state?.phase === 'executing' || rt.plannerSelfExecuting),
    )
    const writerStopped = !agentBusy && runningWorkers === 0 && !sameTaskExecuting
    const hasMatchingTerminalEvidence = Boolean(
      ledger?.pendingActionId
      && inFlightCalls === 0
      && rt?.contractPendingAction
      && rt.contractPendingAction.actionId === ledger.pendingActionId
      && rt.contractPendingAction.observedMatchingResult === true,
    )
    const sideEffects = {
      workRev: ledger?.workRev || 0,
      modifiedFiles: [...new Set([...(rt?.modifiedFiles || []), ...(rt?.plannerSelfModifiedFiles || [])])],
      checks: (ledger?.checks || []).map((c) => ({ id: c.id, status: c.status, when: c.when })),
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

  async reconcileContractPendingAction(sessionId, { mode, taskId, generation, actionId, agent = null, reason = 'user_abandoned' } = {}) {
    if (mode !== 'settle' && mode !== 'abandon') {
      return { ok: false, error: `Unsupported reconcile mode "${String(mode)}".` }
    }
    const info = await this.inspectContractReconcile(sessionId, { agent })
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

    const rt = this._runtimeFor(sessionId)
    if (mode === 'settle') {
      if (!info.hasMatchingTerminalEvidence) {
        return { ok: false, error: 'No matching terminal evidence for pending action; cannot settle (use --abandon after verifying side effects).' }
      }
      const res = await this.contracts.settleAction(sessionId, actionId, {}, { taskId, generation })
      if (!res?.ok) return { ok: false, error: res?.error || 'settle_failed' }
      if (rt.contractPendingActionId === actionId) {
        rt.contractPendingActionId = null
        rt.contractPendingAction = null
      }
      if (res.record?.remainingActions) {
        rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...res.record.remainingActions }
      }
      if (Array.isArray(res.record?.dedupedFailures)) {
        rt.contractDedupedFailures = [...res.record.dedupedFailures]
      }
      this.store.pushHistory(sessionId, {
        type: 'contract_reconcile_settle',
        summary: `Reconciled & settled ${actionId}`,
      })
      this.store.scheduleSave()
      return { ok: true, idempotent: Boolean(res.idempotent), mode: 'settle', record: res.record }
    }

    const res = await this.contracts.reconcileAbandonPendingAction(sessionId, { taskId, generation, actionId, reason })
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
    this.store.pushHistory(sessionId, {
      type: 'contract_reconcile_abandon',
      summary: `Abandoned pending action ${actionId} (unverified)`,
    })
    this.store.scheduleSave()
    return { ok: true, idempotent: Boolean(res.idempotent), mode: 'abandon', record: res.record }
  }

  async executeContract(args, exec) {
    const agent = exec?.agent
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
    if (!agent?.id || this.isSubagentSession(agent)) {
      return { ok: false, action: action || 'unknown', error: `${CONTRACT_TOOL} requires an active non-subagent session.` }
    }
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) {
      return { ok: false, action: action || 'unknown', error: 'DSH Orchestrator is not enabled or Planner/Executor models are not configured.' }
    }
    if ((effective.contractMode || 'off') !== 'on') {
      return { ok: false, action: action || 'unknown', error: `${CONTRACT_TOOL} is disabled while contractMode is "${effective.contractMode || 'off'}".` }
    }
    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)

    if (action === 'bind') {
      const callerRole = state.phase === 'executing' ? 'executor' : (rt.plannerSelfExecuting ? 'planner_self' : state.phase)
      const res = applyContractBind(rt.contract, args, {
        callerRole,
        taskId: args?.taskId,
        contractRev: args?.contractRev,
      })
      if (!res.ok) return { ok: false, action: 'bind', error: res.error }
      if (res.boundIds.length > 0) {
        rt.contract = { ...rt.contract, checks: res.contract.checks }
        for (const cid of res.boundIds) {
          const updated = res.contract.checks.find((c) => c.id === cid)
          const existing = rt.contractTracker?.checks.get(cid)
          if (existing && updated) {
            existing.command = updated.command
            existing.requiredSubcommands = updated.command ? extractVerifySubcommands(updated.command) : []
            existing.matchedSubcommands = []
            existing.cwd = updated.cwd
            existing.artifact = updated.artifact
            existing.assertions = updated.assertions
          }
        }
        await this._persistContractState(sessionId, rt)
        rt.contractStepHadProgress = true
      }
      const alreadyList = res.alreadyBoundIds || []
      const bindSummary = res.boundIds.length > 0 && alreadyList.length > 0
        ? `Bound check(s): ${res.boundIds.join(', ')} (already bound: ${alreadyList.join(', ')})`
        : res.boundIds.length > 0
          ? `Bound check(s): ${res.boundIds.join(', ')}`
          : `Check(s) already bound: ${alreadyList.join(', ')} (no bind needed — run the bound check command(s) and conclude directly)`
      return {
        ok: true,
        action: 'bind',
        taskId: rt.contract.taskId,
        contractRev: rt.contract.contractRev,
        workRev: rt.contract.workRev,
        owner: rt.contract.owner,
        summary: bindSummary,
      }
    }

    if (action === 'review') {
      const callerRole = state.phase === 'reviewing' ? 'reviewer' : ((state.phase === 'planning' && !rt.plannerSelfExecuting) ? 'planner' : state.phase)
      const res = applyContractReview(rt.contract, args, {
        callerRole,
        taskId: args?.taskId,
        contractRev: args?.contractRev,
        workRev: args?.workRev,
      })
      if (!res.ok) return { ok: false, action: 'review', error: res.error }
      rt.contractLatestReview = res.reviewRecord
      rt.contractStepHadProgress = true
      if (res.reviewRecord.verdict === 'changes_requested') {
        rt.hadReviewReworkInTurn = true
      }
      await this._persistContractState(sessionId, rt)
      return {
        ok: true,
        action: 'review',
        taskId: rt.contract.taskId,
        contractRev: rt.contract.contractRev,
        workRev: rt.contract.workRev,
        summary: `Review ${res.reviewRecord.verdict}`,
      }
    }

    if (action !== 'submit') {
      return { ok: false, action: action || 'unknown', error: `Unsupported contract action "${action}".` }
    }

    if (state.phase !== 'planning' && state.phase !== 'reviewing') {
      return { ok: false, action: 'submit', error: `submit is only allowed in Planning or Reviewing phase (current: ${state.phase}).` }
    }

    const elig = evaluateContractEligibility({
      effective,
      state,
      rt,
      hostCapabilities: this.getHostCapabilities(),
      activeWorkerCount: this.workers.countRunning(sessionId),
      autoIsolatedContextTokens: this.autoIsolatedContextTokens,
    })
    if (!elig.eligible) {
      return { ok: false, action: 'submit', error: `Contract submit rejected (ineligible: ${elig.reasons.join(', ')}).` }
    }

    const routeKey = (r) => `${r?.provider || ''}/${r?.model || ''}@${r?.reasoningEffort || ''}`
    const submitToken = {
      state,
      phase: state.phase,
      turnSeq: rt.userTurnSeq || 0,
      configGen: rt.configGen || 0,
      requireUserApproval: Boolean(effective.requireUserApproval),
      plannerKey: routeKey(effective.planner),
      executorKey: routeKey(effective.executor),
    }
    const validateSubmitContext = (targetOwner = null) => {
      const curEffective = this.store.getEffective(sessionId)
      const curState = this.store.getSession(sessionId)
      if (
        exec?.signal?.aborted
        || !this.isReady(curEffective)
        || (curEffective.contractMode || 'off') !== 'on'
        || (curEffective.executionMode || 'auto') !== 'auto'
        || Boolean(curEffective.requireUserApproval) !== submitToken.requireUserApproval
        || !curState
        || curState !== submitToken.state
        || curState.phase !== submitToken.phase
        || (rt.userTurnSeq || 0) !== submitToken.turnSeq
        || (rt.configGen || 0) !== submitToken.configGen
        || routeKey(curEffective.planner) !== submitToken.plannerKey
        || routeKey(curEffective.executor) !== submitToken.executorKey
      ) {
        return { ok: false }
      }
      if (targetOwner !== null) {
        const routeToCheck = targetOwner === 'self' ? curEffective.planner : curEffective.executor
        if (!validateRouteAvailable(this.llm, routeToCheck).ok) {
          return { ok: false }
        }
      }
      return { ok: true, effective: curEffective, state: curState }
    }

    const persistedLedger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
    if (!validateSubmitContext().ok) {
      if (effective.requireUserApproval) rt.contractApprovalInvalid = true
      return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
    }
    if (persistedLedger?._newerVersion || this.contracts?.isReadOnlyProtected(sessionId)) {
      return { ok: false, action: 'submit', error: 'Contract ledger is read-only protected; refusing new dispatch.' }
    }
    let pendingAdjudicateId = null
    if (persistedLedger?.pendingActionId) {
      if (
        rt.contractPendingAction
        && rt.contractPendingAction.action === 'planner_adjudicate'
        && rt.contractPendingAction.actionId === persistedLedger.pendingActionId
        && this.contracts
      ) {
        pendingAdjudicateId = persistedLedger.pendingActionId
      } else {
        return { ok: false, action: 'submit', error: `Unresolved pending contract action (${persistedLedger.pendingActionId}); settle or reconcile before new dispatch.` }
      }
    }

    const val = validateContractSubmit(args, { userText: rt.lastUserText, existingContract: rt.contract })
    if (!val.ok) {
      rt.contractSubmitRetries = (rt.contractSubmitRetries || 0) + 1
      const hasOverLimit = val.errors.some((e) => e.code === 'OVER_LIMIT')
      return {
        ok: false,
        action: 'submit',
        error: hasOverLimit || rt.contractSubmitRetries > 1
          ? `Contract submit rejected: ${val.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`
          : `Contract missing/invalid fields (1 correction allowed): ${val.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`,
      }
    }

    const rawBudget = effective.sessionBudgetUsd
    if (rawBudget !== undefined && rawBudget !== null && rawBudget !== 0) {
      const capPico = parseUsdToPico(rawBudget)
      if (capPico === null) {
        return { ok: false, action: 'submit', error: 'USD budget cap reached or model pricing unknown; paid dispatch paused.' }
      }
      if (capPico > 0n) {
        let spendPico = null
        if (typeof this.getSessionUsd?.readExact === 'function') {
          const exact = this.getSessionUsd.readExact(sessionId)
          if (exact?.ok && typeof exact.usdPico === 'bigint') spendPico = exact.usdPico
        } else if (typeof this.getSessionUsd === 'function') {
          const spend = this.getSessionUsd(sessionId)
          spendPico = parseUsdToPico(spend)
        }
        if (spendPico === null || spendPico >= capPico) {
          return { ok: false, action: 'submit', error: 'USD budget cap reached or model pricing unknown; paid dispatch paused.' }
        }
      }
    }

    const ownerDecision = resolveContractOwner({
      writeTargets: val.contract.writeTargets,
      readFiles: rt.readFilesInTurn,
      inspectedDirs: rt.inspectedDirsInTurn,
      items: val.contract.items,
      checks: val.contract.checks,
      replanIf: val.contract.replanIf,
    })
    const owner = ownerDecision.owner
    rt.lastOwnerDecision = {
      owner,
      reasonCodes: [...ownerDecision.reasonCodes],
      turnSeq: rt.userTurnSeq || 0,
      taskId: val.contract.taskId,
      contractRev: val.contract.contractRev,
      ts: Date.now(),
    }
    this._recordObservation(sessionId, effective, {
      kind: 'contract_owner_decision',
      owner,
      reasonCodes: ownerDecision.reasonCodes,
      writeTargetsCount: val.contract.writeTargets.length,
      readFilesCount: rt.readFilesInTurn.size,
      inspectedDirsCount: rt.inspectedDirsInTurn.size,
      turnSeq: rt.userTurnSeq || 0,
      taskId: val.contract.taskId,
      contractRev: val.contract.contractRev,
    })
    const targetRoute = owner === 'self' ? effective.planner : effective.executor
    const avail = validateRouteAvailable(this.llm, targetRoute)
    if (!avail.ok) {
      return { ok: false, action: 'submit', error: `Cannot assign ${owner} (${avail.error}).` }
    }

    this._captureWorkspaceRoot(sessionId, agent)

    if (effective.requireUserApproval) {
      const userQuestions = this.getUserQuestions()
      if (!userQuestions || typeof userQuestions.ask !== 'function') {
        return { ok: false, action: 'submit', error: 'Plan approval is enabled but no user-question provider is available.' }
      }
      let answer
      try {
        answer = await userQuestions.ask({
          questions: [{
            id: REVIEW_QUESTION_ID,
            header: 'Orchestrator Contract Approval',
            question: `Approve ${owner} (${formatRoute(targetRoute)}) for ${val.contract.summary}?`,
            detail: `Targets: ${val.contract.writeTargets.join(', ') || '(none)'}\nChecks: ${val.contract.checks.map((c) => `${c.id}(${c.when})`).join(', ')}`,
            options: [
              { label: APPROVE_LABEL, description: `Approve ${owner} execution.` },
              { label: KEEP_PLANNING_LABEL, description: 'Stay in Planning and revise.' },
            ],
          }],
          agent,
          signal: exec?.signal,
        })
      } catch (err) {
        if (err && err.code === 'ASK_CANCELLED') {
          rt.contractCancelled = true
          exec?.concludeTurn?.()
          return { ok: false, action: 'submit', error: 'Cancelled by user' }
        }
        return { ok: false, action: 'submit', error: err instanceof Error ? err.message : String(err) }
      }
      const items = (answer?.answers || []).filter((a) => a.id === REVIEW_QUESTION_ID)
      const item = items.length === 1 ? items[0] : undefined
      if (item?.selected?.length !== 1 || item.selected[0] !== APPROVE_LABEL || item.custom !== undefined) {
        return { ok: false, action: 'submit', error: 'User chose to keep planning.' }
      }
      if (!validateSubmitContext(owner).ok) {
        rt.contractApprovalInvalid = true
        return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
      }
    }

    if (!pendingAdjudicateId && this.contracts) {
      const freshLedger = await this.contracts.readCommitted(sessionId)
      if (freshLedger?._newerVersion || this.contracts.isReadOnlyProtected(sessionId)) {
        return { ok: false, action: 'submit', error: 'Contract ledger is read-only protected; refusing new dispatch.' }
      }
      if (freshLedger?.pendingActionId) {
        return { ok: false, action: 'submit', error: `Unresolved pending contract action (${freshLedger.pendingActionId}); settle or reconcile before new dispatch.` }
      }
    }

    const baselineDigests = rt.workspaceRoot
      ? (await computeSafeInputDigests(rt.workspaceRoot, val.contract.writeTargets)).digests
      : {}

    let latestCtx = validateSubmitContext(owner)
    if (!latestCtx.ok) {
      if (effective.requireUserApproval) rt.contractApprovalInvalid = true
      return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
    }

    let settledAdjRecord = null
    if (pendingAdjudicateId && this.contracts) {
      const settledAdj = await this.contracts.settleAction(sessionId, pendingAdjudicateId)
      if (!settledAdj?.ok) {
        return { ok: false, action: 'submit', error: `Failed to settle adjudication action (${settledAdj?.error || 'settle_failed'}).` }
      }
      settledAdjRecord = settledAdj.record || null
      rt.contractPendingActionId = null
      rt.contractPendingAction = null
      latestCtx = validateSubmitContext(owner)
      if (!latestCtx.ok) {
        if (effective.requireUserApproval) rt.contractApprovalInvalid = true
        return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
      }
    }

    const activeEffective = latestCtx.effective
    if (owner !== 'self') {
      const selRes = this._trySelectModel(agent, activeEffective.executor)
      if (!selRes.ok) {
        return { ok: false, action: 'submit', error: `Failed to switch model to Executor: ${selRes.error}` }
      }
    }

    const prevContract = rt.contract
    const isSameTask = Boolean(prevContract && prevContract.taskId === val.contract.taskId)
    const contract = { ...val.contract, owner, sessionId, userRequestedReview: Boolean(rt.contractUserRequestedReview) }
    const tracker = new EvidenceTracker(contract)
    rt.contract = contract
    rt.contractTracker = tracker
    rt.contractWave = 0
    rt.contractSubmitRetries = 0
    rt.contractStepsWithoutProgress = 0
    rt.contractSpinNudgedAt = 0
    rt.contractSpinEscalated = false
    rt.contractSpinStepSettled = null
    rt.contractStepHadProgress = false
    rt.contractPendingSpinAction = null
    rt.contractPendingSpinAdjudicate = null
    rt.contractSpinPauseRequired = false
    rt.contractLongCheckStartedAt = null
    rt.contractSeenFailedChecks?.clear()
    rt.contractPendingWriteCalls?.clear()
    rt.contractPendingExecReadCalls?.clear()
    if (isSameTask) {
      rt.contractAdjudicationDone = Boolean(rt.contractAdjudicationDone || pendingAdjudicateId)
      const baseQuotas = settledAdjRecord?.remainingActions || persistedLedger?.remainingActions || rt.contractQuotas
      rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(baseQuotas || {}) }
      const baseDedup = settledAdjRecord?.dedupedFailures || persistedLedger?.dedupedFailures || rt.contractDedupedFailures
      rt.contractDedupedFailures = Array.isArray(baseDedup) ? [...baseDedup] : []
    } else {
      rt.contractAdjudicationDone = false
      rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS }
      rt.contractDedupedFailures = []
      rt.contractPermissionDenied = false
      rt.contractMissingCreds = false
      rt.contractTransientInfraError = false
      rt.contractCheckCallMap?.clear()
      rt.contractCallOwners?.clear()
    }
    rt.contractLatestReview = null
    rt.contractBaselineDigests = baselineDigests
    rt.contractLastVerifiedDigests = null
    rt.targetFiles = contract.writeTargets.slice()
    rt.modifiedFiles.clear()
    rt.hadExecutedInTurn = true
    rt.turnOutcomeRecorded = false
    rt.hadContractInTurn = true
    if (!isSameTask) {
      rt.hadContractLocalFixInTurn = false
    }
    rt.contractOutcomeInTurn = null
    rt.handoffReviewHint = contract.reviewHint
    const submitGuidance = formatContractSubmitGuidance(contract)

    if (owner === 'self') {
      rt.plannerSelfExecuting = true
      rt.executedSelfInTurn = true
      rt.plannerSelfSteps = 0
      rt.plannerSelfModifiedFiles.clear()
      state.activePlan = contract.plan
      state.activePlanSummary = contract.summary
      state.entered = true
      state.updatedAt = Date.now()
      await this._persistContractState(sessionId, rt, { workStatus: 'running', verificationStatus: 'pending' })
      this.store.pushHistory(sessionId, {
        type: 'planner_self_execute',
        fromModel: formatRoute(effective.planner),
        toModel: formatRoute(effective.planner),
        summary: contract.summary,
      })
      this.store.scheduleSave()
      return {
        ok: true,
        action: 'submit',
        taskId: contract.taskId,
        contractRev: contract.contractRev,
        workRev: contract.workRev,
        owner: 'self',
        executor: formatRoute(effective.planner),
        summary: `${contract.summary} | ${submitGuidance}`,
      }
    }

    state.phase = 'executing'
    state.activePlan = contract.plan
    state.activePlanSummary = contract.summary
    state.executorStepsSinceReview = 0
    state.handoffsInTurn += 1
    state.totalHandoffs += 1
    state.entered = true
    state.updatedAt = Date.now()
    await this._persistContractState(sessionId, rt, { workStatus: 'running', verificationStatus: 'pending' })
    this.store.pushHistory(sessionId, {
      type: 'handoff',
      fromModel: formatRoute(effective.planner),
      toModel: formatRoute(effective.executor),
      summary: contract.summary,
    })
    this.store.scheduleSave()
    return {
      ok: true,
      action: 'submit',
      taskId: contract.taskId,
      contractRev: contract.contractRev,
      workRev: contract.workRev,
      owner: 'inline',
      executor: formatRoute(effective.executor),
      summary: `${contract.summary} | ${submitGuidance}`,
    }
  }

  async executeHandoff(args, exec) {
    const agent = exec?.agent
    if (!agent) throw new Error(`${HANDOFF_TOOL} requires an active agent session`)
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) {
      throw new Error('DSH Orchestrator is not enabled or Planner/Executor models are not configured.')
    }
    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    if (state.phase !== 'planning' && state.phase !== 'reviewing') {
      throw new Error(`${HANDOFF_TOOL} is only available during Planning or Final Review phase (current phase: ${state.phase}).`)
    }
    const sourcePhase = state.phase
    const planText = typeof args?.plan === 'string' ? args.plan.trim() : ''
    if (!planText) {
      throw new Error(`${HANDOFF_TOOL} requires a non-empty plan string.`)
    }
    if (state.handoffsInTurn >= effective.maxHandoffsPerTurn) {
      throw new Error(
        `Maximum handoffs per turn (${effective.maxHandoffsPerTurn}) reached. Conclude and report the current status directly to the user.`,
      )
    }
    const normFiles = Array.isArray(args?.targetFiles)
      ? args.targetFiles.map((f) => String(f || '').trim()).filter(Boolean)
      : []
    const policyMode = effective.executionMode || 'auto'
    const reqMode = typeof args?.mode === 'string' ? args.mode.trim().toLowerCase() : ''
    const resumeWorkerId = typeof args?.resumeWorkerId === 'string' ? args.resumeWorkerId.trim() : ''
    const modeDecision = resolveExecutionMode({
      policyMode,
      requestedMode: reqMode,
      resumeWorkerId,
      lastBilledInput: rt.lastBilledInput || 0,
      autoIsolatedContextTokens: this.autoIsolatedContextTokens,
      targetFilesCount: normFiles.length,
      planLength: planText.length,
    })
    const isSelfMode = modeDecision.mode === 'self'
    const targetRoute = isSelfMode ? effective.planner : effective.executor
    const avail = validateRouteAvailable(this.llm, targetRoute)
    if (!avail.ok) {
      throw new Error(
        isSelfMode
          ? `Cannot execute on Planner (mode: "self"): ${avail.error}`
          : `Cannot hand off to Executor: ${avail.error} (switch Executor via /orchestrator executor <provider/model>, or use mode: "self" for <=${this.plannerSelfMaxFiles}-file tasks on Planner).`,
      )
    }

    // Captured before awaiting host UI: a new user turn, a re-entry, or a
    // replaced session record must invalidate any approval we receive later.
    const approvalToken = {
      state,
      phase: sourcePhase,
      handoffsInTurn: state.handoffsInTurn,
      turnSeq: this._runtimeFor(sessionId).userTurnSeq || 0,
    }

    if (effective.requireUserApproval) {
      const userQuestions = this.getUserQuestions()
      // A configured approval gate must never silently disappear because the
      // answering surface is missing in this profile. Leave the session in
      // Planning and report how to proceed.
      if (!userQuestions || typeof userQuestions.ask !== 'function') {
        throw new Error('Plan approval is enabled but no user-question provider is available. Disable requireUserApproval or enable the host answerer before handing off.')
      }
      let answer
      try {
        answer = await userQuestions.ask({
          questions: [{
            id: REVIEW_QUESTION_ID,
            header: 'Orchestrator Plan Review',
            question: isSelfMode
              ? `Approve Planner self-execution on ${formatRoute(targetRoute)}?`
              : `Approve this plan and hand off to ${formatRoute(targetRoute)}?`,
            detail: planText,
            options: [
              {
                label: APPROVE_LABEL,
                description: isSelfMode
                  ? `Keep on Planner (${formatRoute(targetRoute)}) and execute.`
                  : `Switch to ${formatRoute(targetRoute)} and execute.`,
              },
              { label: KEEP_PLANNING_LABEL, description: 'Stay on Planner and revise the plan.' },
            ],
            intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: exec.callId },
          }],
          agent,
          signal: exec.signal,
        })
      } catch (err) {
        if (err && err.code === 'ASK_CANCELLED') {
          exec.concludeTurn?.()
          return { handedOff: false, executor: formatRoute(targetRoute), summary: 'Cancelled by user' }
        }
        if (err && err.code === 'NO_PROVIDER') {
          throw new Error('Plan approval is enabled but no answerer is attached to this session. No handoff occurred.')
        }
        throw err
      }
      const items = (answer?.answers || []).filter((a) => a.id === REVIEW_QUESTION_ID)
      const item = items.length === 1 ? items[0] : undefined
      if (item?.selected?.length !== 1 || item.selected[0] !== APPROVE_LABEL || item.custom !== undefined) {
        const feedback = item?.custom || ''
        throw new Error(
          feedback
            ? `User requested plan revision before handoff: ${feedback}`
            : 'User chose to keep planning; revise the plan and call handoff again.',
        )
      }
      // The question awaited host UI; re-read mutable state before committing.
      const currentEffective = this.store.getEffective(sessionId)
      const currentState = this.store.getSession(sessionId)
      if (exec.signal?.aborted) {
        throw new Error('Handoff was aborted while waiting for plan approval. No handoff occurred.')
      }
      if (!this.isReady(currentEffective) || !currentState || currentState !== approvalToken.state || currentState.phase !== approvalToken.phase) {
        throw new Error('State changed while waiting for plan approval. No handoff occurred; review current session state and call handoff again.')
      }
      if ((this._runtimeFor(sessionId).userTurnSeq || 0) !== approvalToken.turnSeq) {
        throw new Error('A new user turn arrived while waiting for plan approval. The approval no longer applies; re-evaluate the request and call handoff again.')
      }
      const routeKey = (r) => `${r?.provider || ''}/${r?.model || ''}@${r?.reasoningEffort || ''}`
      if (routeKey(currentEffective.executor) !== routeKey(effective.executor)
          || routeKey(currentEffective.planner) !== routeKey(effective.planner)
          || currentState.handoffsInTurn !== approvalToken.handoffsInTurn
          || currentState.handoffsInTurn >= currentEffective.maxHandoffsPerTurn) {
        throw new Error('Routes or handoff budget changed while waiting for plan approval. No handoff occurred; call handoff again with the current plan.')
      }
      const recheckRoute = isSelfMode ? currentEffective.planner : currentEffective.executor
      const recheck = validateRouteAvailable(this.llm, recheckRoute)
      if (!recheck.ok) {
        throw new Error(
          isSelfMode
            ? `Cannot execute on Planner (mode: "self"): ${recheck.error}`
            : `Cannot hand off to Executor: ${recheck.error}`,
        )
      }
    }

    const summary = (typeof args?.summary === 'string' && args.summary.trim())
      || firstHeading(planText)
      || 'Execution plan'

    const rawVerify = typeof args?.verifyCommand === 'string' ? args.verifyCommand.trim() : ''
    const verifyClass = classifyVerifyCommand(rawVerify)
    const normVerify = verifyClass.kind === 'executable' ? verifyClass.command : ''
    const verifyCriteria = verifyClass.kind === 'criteria' ? verifyClass.command : ''
    const normReplan = Array.isArray(args?.replanIf)
      ? args.replanIf.map((r) => String(r || '').trim()).filter(Boolean)
      : []
    const sections = [planText]
    if (normFiles.length > 0) sections.push(`Target files:\n${normFiles.map((f) => `- ${f}`).join('\n')}`)
    if (normVerify) sections.push(`Verify:\n\`${normVerify}\``)
    if (verifyCriteria) sections.push(`Acceptance criteria:\n${verifyCriteria}`)
    if (normReplan.length > 0) sections.push(`Re-plan if:\n${normReplan.map((r) => `- ${r}`).join('\n')}`)
    const enrichedPlan = sections.join('\n\n')

    const rawReview = typeof args?.review === 'string' ? args.review.trim().toLowerCase() : 'auto'
    const normReview = rawReview === 'required' || rawReview === 'skip' ? rawReview : 'auto'

    this._captureWorkspaceRoot(sessionId, agent)
    const modeSource = resumeWorkerId
      ? 'resume_worker'
      : ((policyMode === 'isolated' || policyMode === 'inline') && reqMode !== 'self'
        ? 'user_policy'
        : ((reqMode === 'self' || modeDecision.reason === 'planner_inline' || modeDecision.reason === 'planner_isolated')
          ? 'planner_explicit'
          : 'auto_rule'))
    const switchEst = estimateSwitchColdCost(effective.planner, effective.executor, rt.lastBilledInput || 0, this.store.getPricingOverrides())
    this._recordObservation(sessionId, effective, {
      kind: 'dispatch_attribution',
      modeSource,
      resolvedMode: modeDecision.mode,
      requestedMode: reqMode || null,
      policyMode,
      reasonCodes: [modeDecision.reason],
      targetFilesCount: normFiles.length,
      planLength: planText.length,
      lastBilledInput: rt.lastBilledInput || 0,
      sidePrediction: {
        coldSwitchEstimatedUsd: switchEst && typeof switchEst.coldPrefillUsd === 'number' ? switchEst.coldPrefillUsd : null,
      },
    })

    if (modeDecision.mode === 'self') {
      if (sourcePhase === 'reviewing') {
        return {
          handedOff: false,
          executor: formatRoute(effective.planner),
          summary,
          error: 'Dedicated Reviewer cannot use mode: "self"; approve concisely or hand off concrete fixes to Executor.',
        }
      }
      if (this.workers.countRunning(sessionId) > 0) {
        return {
          handedOff: false,
          executor: formatRoute(effective.planner),
          summary,
          error: 'Cannot start mode: "self" while an isolated Worker is still running in this workspace. End your turn now and wait for the automatic Worker completion notice before reviewing or editing.',
        }
      }
      if (normFiles.length > this.plannerSelfMaxFiles) {
        return {
          handedOff: false,
          executor: formatRoute(effective.planner),
          summary,
          error: `mode: "self" is reserved for subjective aesthetic/UI taste, exploratory design, or tiny <=${this.plannerSelfMaxFiles}-file changes; split larger work and delegate to Executor via inline/isolated.`,
        }
      }
      rt.plannerSelfExecuting = true
      rt.executedSelfInTurn = true
      rt.hadExecutedInTurn = true
      rt.turnOutcomeRecorded = false
      rt.plannerSelfSteps = 0
      rt.plannerSelfModifiedFiles.clear()
      rt.plannerSelfScopeWarned = false
      rt.planningStepsInPhase = 0
      rt.planNudgesSentInPhase = 0
      rt.pendingPlanningNudge = null
      rt.activeReviewKind = null
      rt.pendingReview = null
      state.activePlan = enrichedPlan
      state.activePlanSummary = summary
      state.entered = true
      state.updatedAt = Date.now()
      this.store.pushHistory(sessionId, {
        type: 'planner_self_execute',
        fromModel: formatRoute(effective.planner),
        toModel: formatRoute(effective.planner),
        summary,
      })
      this.store.scheduleSave()
      const advisory = verifyCriteria
        ? 'verifyCommand looked like prose acceptance criteria rather than an executable shell command; folded into plan criteria.'
        : ''
      return {
        handedOff: true,
        mode: 'self',
        executor: formatRoute(effective.planner),
        summary,
        ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
        ...(advisory ? { advisory } : {}),
      }
    }

    const wantIsolated = modeDecision.mode === 'isolated'
    let fallbackReason = ''

    if (wantIsolated) {
      const caps = this.getHostCapabilities()
      const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
      if (caps.subagents && caps.spawnProvider && subagents) {
        if (resumeWorkerId) {
          const existing = this.workers.getWorker(resumeWorkerId)
          if (!existing || this.workers.getParentSessionId(resumeWorkerId) !== sessionId) {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: `Unknown Isolated Worker ID "${resumeWorkerId}" for this session.`,
            }
          }
          if (typeof subagents.sendMessage !== 'function') {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: 'Host subagents.sendMessage is unavailable to resume Worker.',
            }
          }
          const maxWorkers = effective.maxParallelWorkers || 3
          if (existing.status === 'running') {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: `Isolated Worker "${resumeWorkerId}" is already running.`,
            }
          }
          if (this.maxWorkerResumes > 0 && (existing.reworkCount || 0) >= this.maxWorkerResumes) {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: `Isolated Worker "${resumeWorkerId}" reached max resume waves (${this.maxWorkerResumes}). Spawn a fresh Worker or finish with a scoped inline/self handoff.`,
            }
          }
          if (this.workers.countRunning(sessionId) >= maxWorkers) {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: `Max parallel Isolated Workers (${maxWorkers}) already running. Wait for completion or use mode: "inline".`,
            }
          }
          const effectiveTargets = normFiles.length > 0 ? normFiles : (existing.targetFiles || [])
          const resumeOverlaps = this.workers.findOverlaps(sessionId, effectiveTargets, rt.workspaceRoot)
          if (resumeOverlaps.length > 0) {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: `Target file overlap with running Worker ${resumeOverlaps[0].workerId}: ${resumeOverlaps.map((o) => o.file).join(', ')}. Split targetFiles or wait for completion.`,
            }
          }
          try {
            await subagents.sendMessage(
              agent,
              resumeWorkerId,
              [{ type: 'text', text: buildIsolatedReworkPrompt({ summary, plan: planText, verifyCommand: normVerify }) }],
              { signal: exec?.signal },
            )
          } catch (err) {
            return {
              handedOff: false,
              executor: formatRoute(effective.executor),
              summary,
              error: `Failed to resume Worker ${resumeWorkerId}: ${err instanceof Error ? err.message : String(err)}`,
            }
          }
          this.workers.markResumed(resumeWorkerId, {
            summary,
            ...(rt.workspaceRoot ? { workspaceRoot: rt.workspaceRoot } : {}),
            ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
            ...(normVerify ? { verifyCommand: normVerify } : {}),
            ...(verifyCriteria ? { verifyCriteria } : {}),
          })
          this._syncPersistedWorkers(sessionId)
          rt.planningStepsInPhase = 0
          rt.planNudgesSentInPhase = 0
          rt.pendingPlanningNudge = null
          state.activePlan = enrichedPlan
          state.activePlanSummary = summary
          state.handoffsInTurn += 1
          state.totalHandoffs += 1
          state.entered = true
          state.updatedAt = Date.now()
          rt.hadExecutedInTurn = true
          rt.turnOutcomeRecorded = false
          rt.isolatedWorkersDispatchedInTurn += 1
          rt.isolatedBatchReviewed = false
          if (normReview === 'required') rt.isolatedWorkerReviewRequired = true
          if (effectiveTargets.length > 0) {
            rt.isolatedWorkerTargetFiles = [...new Set([...(rt.isolatedWorkerTargetFiles || []), ...effectiveTargets])]
          }
          this.store.pushHistory(sessionId, {
            type: 'isolated_resume',
            fromModel: formatRoute(effective.planner),
            toModel: formatRoute(effective.executor),
            summary: `Resumed Worker ${resumeWorkerId.slice(0, 12)}: ${summary}`,
          })
          this.store.scheduleSave()
          return {
            handedOff: true,
            mode: 'isolated',
            resumed: true,
            workerId: resumeWorkerId,
            workerName: existing.name,
            executor: formatRoute(effective.executor),
            summary,
            ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
            ...(normVerify ? { verifyCommand: normVerify } : {}),
            ...(normReplan.length > 0 ? { replanIf: normReplan } : {}),
          }
        }

        const maxWorkers = effective.maxParallelWorkers || 3
        if (this.workers.countRunning(sessionId) >= maxWorkers) {
          return {
            handedOff: false,
            executor: formatRoute(effective.executor),
            summary,
            error: `Max parallel Isolated Workers (${maxWorkers}) already running. Wait for completion or use mode: "inline".`,
          }
        }
        const overlaps = this.workers.findOverlaps(sessionId, normFiles, rt.workspaceRoot)
        if (overlaps.length > 0) {
          return {
            handedOff: false,
            executor: formatRoute(effective.executor),
            summary,
            error: `Target file overlap with running Worker ${overlaps[0].workerId}: ${overlaps.map((o) => o.file).join(', ')}. Split targetFiles or wait for completion.`,
          }
        }

        let receipt
        try {
          receipt = await subagents.startActivation({
            provider: 'spawn',
            label: summary,
            prompt: [{
              type: 'text',
              text: buildIsolatedWorkerPrompt({
                summary,
                plan: planText,
                targetFiles: normFiles,
                verifyCommand: normVerify,
                criteriaText: verifyCriteria,
                replanIf: normReplan,
              }),
            }],
            parent: agent,
            agentOptions: toModelSelection(effective.executor),
            maxDepth: 1,
            signal: exec?.signal,
            delivery: 'parent',
          })
        } catch (err) {
          return {
            handedOff: false,
            executor: formatRoute(effective.executor),
            summary,
            error: `Failed to start Isolated Worker: ${err instanceof Error ? err.message : String(err)}`,
          }
        }

        const workerId = receipt?.childId || receipt?.name || `worker-${Date.now()}`
        const workerName = receipt?.name || workerId
        this.workers.register(sessionId, {
          workerId,
          name: workerName,
          summary,
          executor: formatRoute(effective.executor),
          workspaceRoot: rt.workspaceRoot,
          targetFiles: normFiles,
          verifyCommand: normVerify,
          verifyCriteria,
        })
        this._syncPersistedWorkers(sessionId)
        if (receipt?.result && typeof receipt.result.then === 'function') {
          Promise.resolve(receipt.result).then((res) => {
            const stopReason = res?.stopReason ?? 'completed'
            this._settleWorker(sessionId, workerId, { stopReason })
          }).catch((err) => {
            const errMsg = err instanceof Error ? err.message : String(err)
            this._settleWorker(sessionId, workerId, { stopReason: 'error', error: errMsg })
          })
        }

        // Parent stays in `planning` with zero model switches and zero switch tax!
        state.phase = 'planning'
        rt.plannerSelfExecuting = false
        rt.plannerSelfSteps = 0
        rt.plannerSelfModifiedFiles.clear()
        rt.plannerSelfScopeWarned = false
        rt.planningStepsInPhase = 0
        rt.planNudgesSentInPhase = 0
        rt.pendingPlanningNudge = null
        state.activePlan = enrichedPlan
        state.activePlanSummary = summary
        state.handoffsInTurn += 1
        state.totalHandoffs += 1
        state.entered = true
        state.updatedAt = Date.now()
        rt.hadExecutedInTurn = true
        rt.turnOutcomeRecorded = false
        rt.isolatedWorkersDispatchedInTurn += 1
        rt.isolatedBatchReviewed = false
        if (normReview === 'required') rt.isolatedWorkerReviewRequired = true
        if (normFiles.length > 0) {
          rt.isolatedWorkerTargetFiles = [...new Set([...(rt.isolatedWorkerTargetFiles || []), ...normFiles])]
        }
        this.store.pushHistory(sessionId, {
          type: 'isolated_handoff',
          fromModel: formatRoute(effective.planner),
          toModel: formatRoute(effective.executor),
          summary: `Spawned Worker ${workerId.slice(0, 12)}: ${summary}`,
        })
        this.store.scheduleSave()

        const splitAdvice = evaluateWorkerSplitAdvice({
          targetFiles: normFiles,
          planLength: planText.length,
          mode: 'isolated',
          maxParallelWorkers: effective.maxParallelWorkers || 3,
        })
        const suggestedVerify = !normVerify && !verifyCriteria ? this._getSuggestedVerifyForRoot(rt.workspaceRoot) : null
        const advisoryParts = []
        if (verifyCriteria) advisoryParts.push('verifyCommand looked like prose acceptance criteria rather than an executable shell command; folded into plan criteria. Pass an actual shell command in verifyCommand when possible.')
        if (splitAdvice) advisoryParts.push(splitAdvice)
        if (suggestedVerify?.command) advisoryParts.push(`No verifyCommand provided; suggested for this repo: \`${suggestedVerify.command}\`.`)
        const advisory = advisoryParts.join(' ')

        return {
          handedOff: true,
          mode: 'isolated',
          workerId,
          workerName,
          executor: formatRoute(effective.executor),
          summary,
          ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
          ...(normVerify ? { verifyCommand: normVerify } : {}),
          ...(normReplan.length > 0 ? { replanIf: normReplan } : {}),
          ...(advisory ? { advisory } : {}),
        }
      }
      fallbackReason = 'Isolated Worker unavailable (host subagents/spawn not ready); executed inline.'
    }

    if (this.workers.countRunning(sessionId) > 0) {
      return {
        handedOff: false,
        executor: formatRoute(effective.executor),
        summary,
        error: 'Cannot switch to inline Execution while an isolated Worker is still running in this workspace. End your turn now and wait for the automatic Worker completion notice (or spawn a non-overlapping isolated Worker).',
      }
    }

    // Atomic model switch: select Executor BEFORE mutating phase/handoffs/history.
    const selRes = this._trySelectModel(agent, effective.executor)
    if (!selRes.ok) {
      return {
        handedOff: false,
        executor: formatRoute(effective.executor),
        summary,
        error: `Failed to switch model to Executor: ${selRes.error}`,
      }
    }

    const isReviewRework = sourcePhase === 'reviewing' || rt.activeReviewKind === 'final_review'
    if (isReviewRework) {
      rt.hadReviewReworkInTurn = true
    }
    rt.pendingReview = null
    rt.spawnedSubagentInExec = false
    rt.activeReviewKind = null
    rt.scheduledReviewAfterStep = null
    rt.planningStepsInPhase = 0
    rt.planNudgesSentInPhase = 0
    rt.pendingPlanningNudge = null
    rt.askQuestionCallId = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    rt.compactedBeforeReturn = false
    rt.pendingIdleCompact = null
    rt.consecutiveToolErrors = 0
    rt.lastToolErrorSnippet = ''
    rt.lastExecutorError = null
    rt.usedFallbackInTurn = false
    rt.activeExecutorRoute = null
    rt.awaitingExecutorResume = false
    rt.targetFiles = normFiles.slice()
    rt.modifiedFiles.clear()
    rt.verifyPendingCalls.clear()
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
    rt.handoffReviewHint = normReview
    const reqSubs = normVerify ? extractVerifySubcommands(normVerify) : []
    rt.verifyEvidence = normVerify
      ? { status: 'not-observed', command: normVerify, requiredSubcommands: reqSubs, matchedSubcommands: [], callId: null, detail: null }
      : (verifyCriteria
        ? { status: 'criteria-only', command: null, criteria: verifyCriteria, callId: null, detail: null }
        : { status: 'not-requested', command: null, callId: null, detail: null })
    rt.hadExecutedInTurn = true

    state.phase = 'executing'
    state.activePlan = enrichedPlan
    state.activePlanSummary = summary
    state.executorStepsSinceReview = 0
    state.handoffsInTurn += 1
    state.totalHandoffs += 1
    state.entered = true
    state.updatedAt = Date.now()

    const handoffFrom = sourcePhase === 'reviewing'
      ? formatRoute(effective.reviewer || effective.planner)
      : formatRoute(effective.planner)
    this.store.pushHistory(sessionId, {
      type: 'handoff',
      fromModel: handoffFrom,
      toModel: formatRoute(effective.executor),
      summary,
      ...(sourcePhase === 'reviewing' ? { reason: 'From final review' } : {}),
    })

    this.store.scheduleSave()

    const suggestedVerify = !normVerify && !verifyCriteria ? this._getSuggestedVerifyForRoot(rt.workspaceRoot) : null
    const inlineAdvisories = []
    if (verifyCriteria) inlineAdvisories.push('verifyCommand looked like prose acceptance criteria rather than an executable shell command; folded into plan criteria. Pass an actual shell command in verifyCommand when possible.')
    if (suggestedVerify?.command) inlineAdvisories.push(`No verifyCommand provided; suggested for this repo: \`${suggestedVerify.command}\`.`)
    const advisory = inlineAdvisories.join(' ')

    return {
      handedOff: true,
      mode: 'inline',
      executor: formatRoute(effective.executor),
      summary,
      ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
      ...(normVerify ? { verifyCommand: normVerify } : {}),
      ...(normReplan.length > 0 ? { replanIf: normReplan } : {}),
      ...(normReview !== 'auto' ? { review: normReview } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(advisory ? { advisory } : {}),
    }
  }

  async executeHandback(args, exec) {
    const agent = exec?.agent
    if (!agent) throw new Error(`${HANDBACK_TOOL} requires an active agent session`)
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) {
      throw new Error('DSH Orchestrator is not enabled or Planner/Executor models are not configured.')
    }
    if (this.isContractExecutionActive(sessionId)) {
      throw new Error(`Legacy "${HANDBACK_TOOL}" is disabled while an active contract governs execution. Stop and report status/blockers honestly so the contract decision engine handles local fix, adjudication, or pause.`)
    }
    const state = this.store.ensureSession(sessionId)
    if (state.phase !== 'executing' && state.phase !== 'direct') {
      throw new Error(`${HANDBACK_TOOL} is only available during Execution or Direct Executor phase (current phase: ${state.phase}).`)
    }
    const fromDirect = state.phase === 'direct'
    const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
    const report = typeof args?.report === 'string' ? args.report.trim() : ''
    if (!reason || !report) {
      throw new Error(`${HANDBACK_TOOL} requires both \`reason\` and \`report\`.`)
    }
    // Atomic model switch: select Planner BEFORE mutating phase/history.
    const selRes = this._trySelectModel(agent, effective.planner)
    if (!selRes.ok) {
      return {
        handedBack: false,
        planner: formatRoute(effective.planner),
        reason,
        report,
        error: `Failed to switch model to Planner: ${selRes.error}`,
      }
    }

    const rt = this._runtimeFor(sessionId)
    rt.pendingReview = null
    rt.scheduledReviewAfterStep = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false

    state.phase = 'planning'
    state.directOnce = false
    state.executorStepsSinceReview = 0
    state.updatedAt = Date.now()

    if (fromDirect) {
      this._resetDirectRuntime(rt)
      this.store.pushHistory(sessionId, {
        type: 'direct_escalate',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: 'Escalated from Direct Executor to Planner',
        reason,
      })
    } else {
      rt.hadHandbackInTurn = true
      // Do NOT increment handoffsInTurn on handback; only Planner -> Executor handoffs count toward the limit.
      this.store.pushHistory(sessionId, {
        type: 'handback',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: state.activePlanSummary || 'Handback to Planner',
        reason,
      })
    }

    this.store.scheduleSave()

    return {
      handedBack: true,
      planner: formatRoute(effective.planner),
      reason,
      report,
      ...(fromDirect ? { fromDirect: true } : {}),
    }
  }

  /** Force a session back into Planning phase manually (from UI or /orchestrator handback). */
  forceHandback(sessionId, agent) {
    if (!isValidSessionId(sessionId)) {
      return { ok: false, error: 'Invalid sessionId.' }
    }
    const effective = this.store.getEffective(sessionId)
    if (agent?.model && effective.planner) {
      const selRes = this._trySelectModel(agent, effective.planner)
      if (!selRes.ok) {
        return { ok: false, error: selRes.error || 'Failed to switch model back to Planner.' }
      }
    }
    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    const prevPhase = state.phase
    const wasDirect = prevPhase === 'direct'
    const wasActive = prevPhase === 'executing' || prevPhase === 'reviewing'
    const activeExec = rt.activeExecutorRoute || effective.executor
    state.phase = 'planning'
    state.directOnce = false
    state.executorStepsSinceReview = 0
    state.updatedAt = Date.now()
    this._resetPhaseRuntime(rt)
    rt.configGen = (rt.configGen || 0) + 1
    if (wasDirect) {
      rt.pendingReview = null
      this.store.pushHistory(sessionId, {
        type: 'direct_exit',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: 'Returned to Orchestrated mode (Planning)',
      })
    } else if (wasActive) {
      rt.pendingReview = { kind: 'manual_handback', detail: 'Manually switched back to Planner.' }
      this.store.pushHistory(sessionId, {
        type: 'handback',
        fromModel: formatRoute(prevPhase === 'reviewing' ? (effective.reviewer || effective.planner) : activeExec),
        toModel: formatRoute(effective.planner),
        summary: 'Manual handback',
        reason: 'Requested by user',
      })
    }
    this.store.scheduleSave(0)
    return { ok: true, ...this.getSnapshot(sessionId) }
  }

  /** Interrupt a running Isolated Worker in this session. */
  async stopWorker(sessionId, workerId) {
    if (!sessionId || !workerId) return { ok: false, error: 'sessionId and workerId are required.' }
    const w = this.workers.getWorker(workerId)
    if (!w || this.workers.getParentSessionId(workerId) !== sessionId) {
      return { ok: false, error: `Worker "${workerId}" not found for this session.` }
    }
    const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    if (w.status === 'running') {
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
    }
    this._settleWorker(sessionId, workerId, { stopReason: 'aborted' })
    return { ok: true, ...this.getSnapshot(sessionId) }
  }
}
