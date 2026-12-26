import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { ArtifactIsolationManager, detectRequestedArtifacts } from './artifact-isolation.js'
import { formatRoute, toModelSelection, validateRouteAvailable } from './catalog.js'
import { CONTRACT_TOOL } from './contract.js'
import { ContractRuntime, createContractRuntimeFields, resetContractRuntimeFields } from './contract-runtime.js'
import { analyzeTestRunnerOutput, buildEvidenceScopeNote, EVIDENCE_STATUS } from './evidence.js'
import { estimateSwitchColdCost, getLongContextTierThreshold } from './pricing.js'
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
  REVIEW_BLOCKED_TOOLS,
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
  isToolHiddenInReadOnlyPhase,
  matchVerifyCommand,
  SHELL_TOOLS,
  trimShellSpaces,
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
import { progressIdentity, readTaskProgress, rememberColdGuardStop, trackDelivery } from './task-progress.js'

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
    this._plannerSelfEpoch = new WeakMap()
    this._verifyHintCache = new Map()
    this.artifactIsolation = new ArtifactIsolationManager()
    this.contractRuntime = new ContractRuntime(this)
  }

  prepareBashExecutionIsolation(exec, ctx) {
    const agent = exec?.agent || null
    const agentId = agent?.id || ''
    const parentId = agent ? this.resolveParentSessionId(agent) : null
    const rootSessionId = parentId || agentId
    if (!rootSessionId) {
      return { isolated: false, reason: 'no_session', workspaceRoot: '', requested: { coverage: false, cache: false, any: false }, targetNormSet: new Set() }
    }
    const effective = this.store.getEffective(rootSessionId)
    if (!effective?.enabled) {
      return { isolated: false, reason: 'orchestrator_disabled', workspaceRoot: '', requested: { coverage: false, cache: false, any: false }, targetNormSet: new Set() }
    }
    if ((effective.contractMode || 'off') !== 'on') {
      return { isolated: false, reason: 'contract_mode_inactive', workspaceRoot: '', requested: { coverage: false, cache: false, any: false }, targetNormSet: new Set() }
    }
    const rt = this.runtime.get(rootSessionId) || null
    const rootAgent = this._agents.get(rootSessionId) || agent
    const workspaceRoot = rt?.workspaceRoot || rootAgent?.cwd || agent?.cwd || ''
    const rawWorkdir = exec?.arguments?.workdir || exec?.arguments?.cwd || exec?.arguments?.workingDirectory || ''
    const effectiveWorkdir = rawWorkdir
      ? resolve(workspaceRoot || '.', String(rawWorkdir).trim())
      : workspaceRoot
    const requested = detectRequestedArtifacts({
      userText: rt?.lastUserText || '',
      summary: rt?.contract?.summary || '',
      plan: rt?.contract?.plan || '',
      writeTargets: rt?.contract?.writeTargets || [],
      items: rt?.contract?.items || [],
    })
    const targetNormSet = new Set(
      (rt?.contract?.writeTargets || [])
        .map((t) => normalizeFilePath(t, workspaceRoot))
        .filter(Boolean),
    )
    let sandboxMode = null
    try {
      sandboxMode = ctx?.sandboxPolicy?.resolve?.(exec)?.mode || null
    } catch {
      sandboxMode = null
    }
    const isRemoteHost = exec?.host !== undefined && exec?.host !== null
    const plan = this.artifactIsolation.prepareBashIsolation({
      sessionId: rootSessionId,
      command: exec?.arguments?.command,
      workdir: effectiveWorkdir,
      workspaceRoot,
      requested,
      sandboxMode,
      isRemoteHost,
      shell: exec?.name || 'bash',
    })
    return {
      ...plan,
      workspaceRoot: effectiveWorkdir || workspaceRoot,
      requested,
      targetNormSet,
    }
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
        currentTurn: 0,
        turnGuardStop: null,
        turnDispatchAbort: new AbortController(),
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
    this._deliveries.delete(rt)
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
    this._plannerSelfEpoch.set(rt, Symbol())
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
    const agent = this._agents.get(sessionId)
    if (agent) this._disposeToolRestriction(agent)
    this.runtime.delete(sessionId)
    this.workers.clearParent(sessionId)
  }

  _deliveries = new WeakMap()
  #strictAgents = new WeakSet()
  #retiredSessions = new WeakSet()
  #toolRestrictions = new WeakMap()
  _getRootTools = null

  _disposeToolRestriction(agent) {
    const prev = this.#toolRestrictions.get(agent)
    if (!prev) return
    this.#toolRestrictions.delete(agent)
    try { prev.dispose?.() } catch { /* ignore */ }
  }

  clearTurnGuardStop(sessionId) {
    const rt = this.runtime.get(sessionId)
    if (!rt) return
    rt.turnGuardStop = null
    if (!rt.turnDispatchAbort || rt.turnDispatchAbort.signal?.aborted) {
      rt.turnDispatchAbort = new AbortController()
    }
  }

  isTurnGuardStopped(agent) {
    if (!agent?.id || this.#strictAgents.has(agent)) return false
    return Boolean(this.runtime.get(agent.id)?.turnGuardStop)
  }

  getTurnDispatchSignal(agent) {
    if (!agent?.id || this.#strictAgents.has(agent)) return null
    return this.runtime.get(agent.id)?.turnDispatchAbort?.signal || null
  }

  shouldStopTurnOnGuard(agent) {
    if (!agent?.id || this.#strictAgents.has(agent) || this.isSubagentSession(agent)) return false
    const effective = this.store.getEffective(agent.id)
    return Boolean(this.isReady(effective) && effective.stopTurnOnGuardViolation === true)
  }

  isStrictAgent(agent) {
    return Boolean(agent && this.#strictAgents.has(agent))
  }

  syncSessionPhaseTools(sessionId, agent = null) {
    const target = agent || this._agents.get(sessionId)
    if (target) this.syncPhaseToolVisibility(target)
  }

  /**
   * Probe an agent tool's real host availability without our own temporary
   * ordinary-mode read-only hide restriction masking Executor capabilities.
   * Host-level and strict-mode restrictions are always preserved.
   */
  probeAgentToolUnrestricted(agent, toolName) {
    if (!agent?.ctx?.tools || typeof agent.ctx.tools.get !== 'function') return undefined
    if (this.#strictAgents.has(agent) || !this.#toolRestrictions.has(agent)) {
      return agent.ctx.tools.get(toolName, agent)
    }
    this._disposeToolRestriction(agent)
    try {
      return agent.ctx.tools.get(toolName, agent)
    } finally {
      this.syncPhaseToolVisibility(agent)
    }
  }

  triggerOrdinaryTurnGuardStop(agent, { toolName = '', reason = '' } = {}) {
    if (!agent?.id || this.#strictAgents.has(agent) || this.isSubagentSession(agent)) return
    const sessionId = agent.id
    const rt = this._runtimeFor(sessionId)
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
        Promise.resolve(this.contractRuntime.stopForGuard?.(sessionId, rt, {
          turn: rt.turnGuardStop.turn,
          step: null,
          id: progressIdentity(sessionId, rt.contract),
          userTurnSeq: rt.userTurnSeq,
        })).catch(() => {})
      } catch { /* ignore */ }
    }
    const state = this.store.ensureSession(sessionId)
    if (state.phase === 'executing' || state.phase === 'reviewing') {
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
    }
    rt.plannerSelfExecuting = false
    state.updatedAt = Date.now()
    this.store.pushHistory(sessionId, {
      type: 'guard_violation',
      summary: `Turn stopped after blocked tool "${safeTool || 'unknown'}"`,
      reason: safeReason,
    })
    this.store.scheduleSave()
    this.syncPhaseToolVisibility(agent)
    this.syncAgentModelForPhase(agent)
    try {
      Promise.resolve(agent.cancel?.({ kind: 'hook', reason: 'ORCHESTRATOR_GUARD_VIOLATION' })).catch(() => {})
    } catch { /* keep turn locked */ }
  }

  syncPhaseToolVisibility(agent) {
    if (!agent?.id || this.#strictAgents.has(agent) || this.isSubagentSession(agent)) return
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    const state = this.store.getSession(sessionId)
    const rt = this.runtime.get(sessionId)
    const phase = state?.phase || 'planning'
    const shouldFilter = this.isReady(effective)
      && Boolean(effective.hideDisallowedToolsInPlan)
      && Boolean(effective.enforceReadOnlyInPlan)
      && ((phase === 'planning' && (!rt?.plannerSelfExecuting || Boolean(effective.blockShellInPlan))) || phase === 'reviewing')
    if (!shouldFilter) {
      this._disposeToolRestriction(agent)
      return
    }
    if (typeof agent?.ctx?.tools?.restrict !== 'function') {
      this._disposeToolRestriction(agent)
      return
    }
    const candidates = new Set([
      ...MUTATING_TOOLS,
      ...REVIEW_BLOCKED_TOOLS,
      ...SHELL_TOOLS,
      'cua_run_code',
      HANDBACK_TOOL,
    ])
    try {
      const rootTools = typeof this._getRootTools === 'function' ? this._getRootTools() : null
      const defs = typeof rootTools?.getAll === 'function' ? rootTools.getAll() : []
      if (Array.isArray(defs)) {
        for (const def of defs) {
          if (def?.name && typeof def.name === 'string') candidates.add(def.name)
        }
      }
    } catch { /* ignore */ }
    const deny = [...candidates]
      .filter((name) => name !== 'run_code' && isToolHiddenInReadOnlyPhase(name, phase, effective, { plannerSelfExecuting: Boolean(rt?.plannerSelfExecuting) }))
      .sort()
    const key = deny.join(',')
    const existing = this.#toolRestrictions.get(agent)
    if (existing?.key === key) return
    this._disposeToolRestriction(agent)
    if (deny.length === 0) return
    try {
      const dispose = agent.ctx.tools.restrict({ deny })
      if (typeof dispose === 'function') {
        this.#toolRestrictions.set(agent, { dispose, key })
      }
    } catch { /* host may reject unknown tool names in deny list */ }
  }

  bindStrictAgent(agent) {
    if (agent && this._agents.get(agent.id) === agent) this.#strictAgents.add(agent)
  }

  _inactiveAgent(agent) {
    const live = this._agents.get(agent?.id)
    // Keep retired strict instances marked, but allow the ordinary direct
    // contract API to supply a session handle instead of the host Agent.
    return live !== agent && (this.#strictAgents.has(live) || this.#strictAgents.has(agent))
  }

  _trackDelivery(sessionId, rt, signal) {
    return trackDelivery(this, sessionId, rt, signal)
  }

  getTaskProgress(sessionId, canAccessSession) {
    return readTaskProgress(this, sessionId, canAccessSession)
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
      if ((settled.parentTurnSeq || 0) === (rt.userTurnSeq || 0)) {
        rt.isolatedWorkerHadFailureInTurn = true
      }
    }
    const isLateTurnSettlement = Number.isSafeInteger(settled.parentTurnSeq)
      && settled.parentTurnSeq !== (rt.userTurnSeq || 0)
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
      if (settled.toolErrors > 0) {
        rt.toolErrorsInTurn = (rt.toolErrorsInTurn || 0) + settled.toolErrors
      }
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
    this._deliveries = new WeakMap()
    let reconciled = 0
    const subagents = typeof this.getSubagents === 'function' ? this.getSubagents() : null
    const unconfirmedWorkerSessions = new Set()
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
            this.workers.restorePersisted(sessionId, pw, 'running')
            remainingActive.push(pw)
            this.store.pushHistory(sessionId, {
              type: 'worker_reattached',
              fromModel: pw.executor || '(executor)',
              toModel: '(planner)',
              summary: `Reattached running Worker ${pw.workerId.slice(0, 12)}: ${pw.summary || 'isolated task'}`,
            })
          } else if (prevActive.some((a) => a?.workerId === pw.workerId)) {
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
        state.unconfirmedColdRestartWorkers = nextUnconfirmed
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
    for (const [sessionId] of Object.entries(this.store.data.sessions || {})) {
      const ledger = this.contracts?.loadSessionSync?.(sessionId)
      if (ledger && (ledger.pendingActionId || ledger.workStatus === 'paused' || ledger.workStatus === 'running' || ledger.workStatus === 'reviewing')) {
        const rt = this._runtimeFor(sessionId)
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
        rememberColdGuardStop(this.contracts, sessionId, rt, ledger)
      }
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
          ...(rt?.contract && rt?.contractTracker
            ? { scopeNote: buildEvidenceScopeNote(rt.contract, rt.contractTracker) }
            : (ledger.scopeNote ? { scopeNote: ledger.scopeNote } : {})),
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
            // Identity is the validated lookup key, not a persisted field.
            sessionId,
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
            lateSettledWorkers: Array.isArray(rt?.lateSettledWorkers) ? rt.lateSettledWorkers.slice() : [],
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
    const ok = this._trySelectModel(agent, target).ok
    this.syncPhaseToolVisibility(agent)
    return ok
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
      this.syncSessionPhaseTools(sessionId, liveAgent)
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
    this.syncSessionPhaseTools(sessionId, liveAgent)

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

  onAgentCreated(agent, options = {}) {
    if (!agent) return
    const sessionId = agent.id
    if (this.isSubagentSession(agent)) return
    const previous = this._agents.get(sessionId)
    if (this.#strictAgents.has(previous) && previous !== agent) {
      if (previous.session && typeof previous.session === 'object') this.#retiredSessions.add(previous.session)
      const rt = this.runtime.get(sessionId)
      if (rt) this._resetPhaseRuntime(rt)
      this.runtime.delete(sessionId)
      if (rt) {
        const replacement = this._runtimeFor(sessionId)
        replacement.coldRestartPendingInfo = rt.coldRestartPendingInfo
        replacement.checkPlanGate = rt.checkPlanGate
      }
    }
    this.#retiredSessions.delete(agent.session)
    this._agents.set(sessionId, agent)
    if (options?.strict) this.bindStrictAgent(agent)
    this._runtimeFor(sessionId)
    this._captureWorkspaceRoot(sessionId, agent)
    const effective = this.store.getEffective(sessionId)
    if (this.isReady(effective)) {
      const state = this.store.ensureSession(sessionId)
      state.entered = true
      this.syncAgentModelForPhase(agent)
      this.syncPhaseToolVisibility(agent)
      this.store.scheduleSave()
    }
  }

  onAgentDisposed(agent) {
    if (!agent || this._inactiveAgent(agent)) return
    if (this.#strictAgents.has(agent) && agent.session && typeof agent.session === 'object') this.#retiredSessions.add(agent.session)
    this._disposeToolRestriction(agent)
    this._agents.delete(agent.id)
    this.clearRuntime(agent.id)
    const s = this.store.getSession(agent.id)
    if (s && this.store.isEmptyUnusedSession(s)) {
      delete this.store.data.sessions[agent.id]
    }
  }

  onGuardViolation(agent, { turn, step } = {}) {
    if (!this.#strictAgents.has(agent) || this._agents.get(agent.id) !== agent || !Number.isSafeInteger(turn)) return
    const sessionId = agent.id
    const rt = this.runtime.get(sessionId)
    if (!rt || rt.guardStop || (rt.activeTurn !== undefined && rt.activeTurn !== turn)) return

    // Install the stop before cancel() can synchronously emit turn/end. Its
    // receipt is separate from delivery: it can never prove completion.
    const stop = rt.guardStop = { turn, step, id: progressIdentity(sessionId, rt.contract), userTurnSeq: rt.userTurnSeq }
    this._deliveries.delete(rt)
    this.#pendingHandoffs.delete(sessionId)
    let commit
    try {
      commit = this.contractRuntime.stopForGuard(sessionId, rt, stop)
    } catch { commit = false }
    this._resetPhaseRuntime(rt)
    rt.contractCancelled = true
    rt.contractApprovalInvalid = true
    rt.contractWriteLocked = true
    rt.contractOutcomeInTurn = 'guard_violation'
    const state = this.store.ensureSession(sessionId)
    state.phase = 'planning'
    state.activePlan = state.activePlanSummary = null
    state.executorStepsSinceReview = state.handoffsInTurn = 0
    state.updatedAt = Date.now()
    this.store.scheduleSave()

    return Promise.resolve(commit).catch(() => false).then(record => {
      if (record) stop.committed = new WeakSet([record])
      if (this.store.getSession(sessionId) !== state) return
      this.store.pushHistory(sessionId, {
        type: 'guard_violation', summary: 'Guard stopped the turn. Check side effects before taking further action.',
        ...(record === false ? { reason: 'persist_failed' } : {}),
      })
      this.store.scheduleSave()
    })
  }

  /**
   * Fires inside agent.preStep() when the driver actually claims an inbox item
   * (either `next-step` steer or `next-turn` queued input) before reading `model.current()`.
   * Queuing a `next-turn` prompt while Executor is running therefore does NOT interrupt
   * the active turn prematurely.
   */
  onInboxClaimed(agent, message, turn) {
    if (!agent || !message || this._inactiveAgent(agent)) return
    if (this.isSubagentSession(agent)) return
    if (message.source?.kind !== 'user') return
    let turnRt = this._runtimeFor(agent.id)
    if (turnRt.guardStop) {
      if (!Number.isSafeInteger(turn) || turn <= turnRt.guardStop.turn) return
      // Old async continuations retain the stopped object, not the next task.
      const old = turnRt
      this.runtime.delete(agent.id)
      turnRt = this._runtimeFor(agent.id)
      turnRt.userTurnSeq = old.userTurnSeq
      turnRt.configGen = old.configGen
      turnRt.coldRestartPendingInfo = old.coldRestartPendingInfo
      turnRt.guardThroughTurn = old.guardStop.turn
    }
    if (turn <= turnRt.guardThroughTurn) return
    if (this.#strictAgents.has(agent) && Number.isSafeInteger(turn)) turnRt.activeTurn = turn
    if (!this.#strictAgents.has(agent) && turnRt.turnGuardStop) {
      this.clearTurnGuardStop(agent.id)
    }
    this._deliveries.delete(turnRt)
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
    const isExplicitResume = !capturedUserText || /^(?:继续|接着做?|继续执行|重试|再试一次|恢复|continue|resume|retry|proceed|go on|keep going)[。.!！\s]*$/i.test(capturedUserText)
    const isExecutorResume = Boolean(existingState?.phase === 'executing' && turnRt.awaitingExecutorResume && isExplicitResume)
    if (!isExecutorResume && turnRt.checkPlanGate) {
      turnRt.checkPlanGate = null
      if (!capturedUserText) turnRt.lastUserText = ''
    }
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
      this.syncPhaseToolVisibility(agent)
      this.store.scheduleSave()
      return
    }

    if (prevPhase === 'executing' && rt.awaitingExecutorResume && isExecutorResume) {
      rt.awaitingExecutorResume = false
      rt.lastExecutorError = null
      rt.pendingIdleCompact = null
      if (capturedUserReview) {
        rt.contractUserRequestedReview = true
        if (rt.contract) rt.contract.userRequestedReview = true
      }
      const resumeRoute = rt.activeExecutorRoute || effective.executor
      this._trySelectModel(agent, resumeRoute)
      this.syncPhaseToolVisibility(agent)
      this.store.scheduleSave()
      return
    }

    const wasExecuting = prevPhase === 'executing'
    const wasReviewing = prevPhase === 'reviewing'
    const wasSelfExecuting = Boolean(prevPhase === 'planning' && rt.plannerSelfExecuting)
    const wasAwaitingExecutorResume = Boolean(rt.awaitingExecutorResume)
    const prevExecutorRoute = rt.activeExecutorRoute || effective.executor
    let interruptSnapshot = null
    if (wasExecuting || wasReviewing || wasSelfExecuting) {
      interruptSnapshot = this.contractRuntime.captureInterruptSnapshot(sessionId, state, rt, capturedUserText)
    }
    this._resetPhaseRuntime(rt)
    if (capturedUserText) {
      rt.lastUserText = capturedUserText
      rt.contractUserRequestedReview = capturedUserReview
    }

    if (wasExecuting || wasReviewing || wasSelfExecuting) {
      const reviewKind = wasAwaitingExecutorResume ? 'error_task_switch' : 'user_interrupt'
      rt.pendingReview = { kind: reviewKind, interruptSnapshot }
      this.store.pushHistory(sessionId, {
        type: reviewKind,
        fromModel: formatRoute(wasReviewing ? (effective.reviewer || effective.planner) : (wasSelfExecuting ? effective.planner : prevExecutorRoute)),
        toModel: formatRoute(effective.planner),
        summary: state.activePlanSummary || (wasReviewing ? 'User interrupted final review' : (wasAwaitingExecutorResume ? 'New task after upstream executor error' : 'User interrupted execution')),
      })
    }

    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    state.handoffsInTurn = 0
    state.entered = true
    state.updatedAt = Date.now()
    rt.scheduledReviewAfterStep = null

    this._trySelectModel(agent, effective.planner)
    this.syncPhaseToolVisibility(agent)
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
    if (this._inactiveAgent(agent) || this.runtime.get(agent.id)?.guardStop) return { kind: 'reject', reason: 'inactive_turn' }

    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return decision

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    const strict = this.#strictAgents.has(agent)
    if (!strict) this.syncPhaseToolVisibility(agent)
    if (!strict && rt.turnGuardStop) {
      return { kind: 'reject', reason: 'ORCHESTRATOR_GUARD_VIOLATION' }
    }
    // Discard legacy handoff and edit notices without skipping contract work.
    if (strict) {
      rt.pendingPlanningNudge = null
      rt.pendingPhaseAnchor = false
    }

    if (rt.contractSpinPauseRequired && rt.contract && rt.contractTracker) {
      return this.contractRuntime.handlePreStepPause(agent, sessionId, effective, state, rt, signal)
    }

    if (state.phase === 'planning') {
      if (rt.contractPendingSpinAdjudicate && rt.contract && rt.contractTracker) {
        return this.contractRuntime.handlePreStepAdjudicate(sessionId, state, rt, decision, signal)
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
        const selfNudge = this.contractRuntime.consumeSpinNudge(rt, signal)
        if (selfNudge) selfMessages.push(selfNudge)
        const overFiles = this.plannerSelfMaxFiles > 0 && rt.plannerSelfModifiedFiles.size > this.plannerSelfMaxFiles
        const overSteps = this.plannerSelfMaxSteps > 0 && rt.plannerSelfSteps > this.plannerSelfMaxSteps
        if (!strict && !rt.plannerSelfScopeWarned && (overFiles || overSteps)) {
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
        !strict && this.planNudgeAfterSteps > 0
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
      if ((effective.contractMode || 'off') === 'on' && rt.coldRestartPendingInfo?.noticePending && !signal?.aborted) {
        rt.coldRestartPendingInfo.noticePending = false
        const crMsg = this.contractRuntime.buildColdRestartNotice(rt.coldRestartPendingInfo)
        return { ...decision, messages: [...decision.messages, crMsg] }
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
      !strict && this.executorNudgeAfterSteps > 0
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
      !strict && !rt.inlineThrashNudgeSent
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
    if (this.isContractExecutionActive(sessionId)) {
      const execNudge = this.contractRuntime.consumeSpinNudge(rt, signal)
      if (execNudge) extraMessages.push(execNudge)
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
    if (this._inactiveAgent(agent) || this.runtime.get(agent.id)?.guardStop) return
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
    const runnerStats = analyzeTestRunnerOutput(fullText)
    const emptyTestSuite = runnerStats.emptyTestSuite
    const allTestsSkipped = runnerStats.allTestsSkipped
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
    if (!session || !event || this.#retiredSessions.has(session)) return
    const sessionId = session.id
    const live = this._agents.get(sessionId)
    const strict = this.#strictAgents.has(live)
    if (strict && live.session !== session) return
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return
    const rt = this._runtimeFor(sessionId)
    const turn = event.data?.turn
    if (rt.guardStop || turn <= rt.guardThroughTurn) return
    if (!strict && Number.isSafeInteger(turn)) {
      if (event.type === 'turn/start') {
        if (rt.turnGuardStop && turn > rt.turnGuardStop.turn) {
          this.clearTurnGuardStop(sessionId)
        }
        rt.currentTurn = turn
      }
    }
    if (strict) {
      if (Number.isSafeInteger(turn) && Number.isSafeInteger(rt.activeTurn)
        && event.type !== 'turn/start' && turn !== rt.activeTurn) return
      if (event.type === 'turn/start') rt.activeTurn = turn
      if (event.type === 'turn/end' && rt.activeTurn === turn) rt.activeTurn = null
    }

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
      if (name === CONTRACT_TOOL && callId) {
        this.contractRuntime.bindContractToolCall(sessionId, rt, callId)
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
          if (rt.verifyEvidence?.command && (rt.verifyEvidence.status === 'passed' || rt.verifyEvidence.status === 'observed-pending')) {
            rt.verifyEvidence.status = 'stale'
            rt.verifyEvidence.matchedSubcommands = []
            rt.verifyEvidence.callId = null
            rt.verifyPendingCalls.clear()
          }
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
      rt.lastAssistantMessageStep = event.data?.step ?? null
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
        this.contractRuntime.handleTurnCancelled(sessionId, effective, state, rt)
        return
      }
      if (event.data?.reason?.kind === 'error') {
        rt.pendingIdleCompact = null
        const rawMsg = event.data?.reason?.error?.message || event.data?.reason?.message || 'Upstream model error'
        const errMsg = String(rawMsg).trim().replace(/\s+/g, ' ').slice(0, 220)
        if (state?.phase === 'planning' && rt.lastErroredCheckpoint && rt.lastErroredCheckpoint.step === rt.lastStepEnded) {
          const cp = rt.lastErroredCheckpoint
          state.phase = 'executing'
          state.executorStepsSinceReview = Math.max(0, (cp.prevStepsSinceReview || 1) - 1)
          if (Array.isArray(state.history) && state.history.at(-1)?.type === cp.historyType) {
            state.history.pop()
          }
          rt.pendingReview = null
          rt.lastErroredCheckpoint = null
          this.syncSessionPhaseTools(sessionId, this._agents.get(sessionId))
        }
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
      if (contractTrack?.notExecuted) {
        rt.verifyPendingCalls.delete(callId)
        return
      }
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
          if (ev.requiredSubcommands?.length > 1 && Array.isArray(ev.matchedSubcommands)) {
            const revoked = new Set(subs)
            ev.matchedSubcommands = ev.matchedSubcommands.filter((s) => !revoked.has(s))
          }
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
          const cleanExitZero = !pipedDisplay && structured && typeof structured.exitCode === 'number' && structured.exitCode === 0 && !structured.timedOut && !structured.aborted && structured.signal == null && !structured.emptyTestSuite && !structured.allTestsSkipped && !structured.truncated
          if (!cleanExitZero) {
            const unconfirmedSet = new Set(subs)
            ev.matchedSubcommands = ev.matchedSubcommands.filter((s) => !unconfirmedSet.has(s))
            ev.status = 'unconfirmed'
            ev.callId = null
          } else {
            for (const s of subs) {
              if (!ev.matchedSubcommands.includes(s)) ev.matchedSubcommands.push(s)
            }
            const reqSubs = Array.isArray(ev.requiredSubcommands) ? ev.requiredSubcommands : []
            const allCovered = reqSubs.length === 0 || reqSubs.every((r) => ev.matchedSubcommands.includes(r))
            if (allCovered) {
              ev.status = 'passed'
              ev.callId = null
              this._recordObservation(sessionId, effective, {
                kind: 'phase_timing',
                milestone: 'valid_check_passed',
                billedInput: rt.lastBilledInput || 0,
              })
            } else if (rt.verifyPendingCalls.size === 0) {
              ev.status = 'not-observed'
              ev.callId = null
            }
          }
        }
      } else if (ev?.callId && callId === ev.callId && ev.status === 'observed-pending') {
        if (notStarted) {
          rt.verifyNotStartedInTurn = true
          ev.status = 'not-observed'
        } else if (outcomeUnknown) ev.status = 'unconfirmed'
        else if (isErr) ev.status = 'failed'
        else {
          const cleanExitZero = structured && typeof structured.exitCode === 'number' && structured.exitCode === 0 && !structured.timedOut && !structured.aborted && structured.signal == null && !structured.emptyTestSuite && !structured.allTestsSkipped && !structured.truncated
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
              this.syncSessionPhaseTools(sessionId, liveAgent)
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
            this.syncSessionPhaseTools(sessionId, liveAgent)
            return
          }
        } else {
          rt.consecutiveToolErrors = 0
        }
      }
      if (callId && rt.askQuestionCallId && callId === rt.askQuestionCallId) {
        rt.askQuestionCallId = null
        if (!strict && (!state || state.phase === 'planning')) {
          rt.pendingPlanningNudge = { kind: 'post_answer' }
        }
      } else if (callId && rt.compressCallId && callId === rt.compressCallId) {
        rt.compressCallId = null
        if (!strict && state?.phase === 'executing' && !rt.compactedBeforeReturn) {
          rt.pendingPhaseAnchor = true
        }
      }
      return
    }

    if (event.type !== 'step/end') return
    if (this.isContractExecutionActive(sessionId) && !rt.contractCancelled) {
      this.contractRuntime.onStepEnd(sessionId, effective, rt, event.data?.step ?? null)
    }
    if (rt.scheduledReviewAfterStep !== event.data?.step) return

    rt.lastStepEnded = event.data?.step ?? null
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
    const historyType = reviewKind === 'efficiency_checkpoint' ? 'efficiency_review' : 'scheduled_review'

    if (event.data?.step != null && rt.lastAssistantMessageStep !== event.data.step) {
      rt.lastErroredCheckpoint = { step: event.data.step, prevStepsSinceReview: stepsCompleted, historyType }
    } else {
      rt.lastErroredCheckpoint = null
    }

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
      type: historyType,
      fromModel: formatRoute(effective.executor),
      toModel: formatRoute(effective.planner),
      summary: `Checkpoint after ${stepsCompleted} step(s)`,
    })
    this.syncSessionPhaseTools(sessionId)
    this.store.scheduleSave()
  }

  _evaluateSmartFinalReview(effective, state, rt, sessionId = null) {
    const mode = effective?.finalReview
    if (mode === 'off' || mode === false) return { shouldReview: false, reasons: ['final_review_off'] }
    if (mode === 'always' || mode === true) return { shouldReview: true, reasons: ['final_review_always'] }
    if (mode === 'smart') {
      const reasons = []
      const verifyMissedOrFailed = Boolean(
        rt.verifyEvidence?.command
        && (rt.verifyEvidence.status === 'not-observed'
          || rt.verifyEvidence.status === 'failed'
          || rt.verifyEvidence.status === 'stale'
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
      const sid = sessionId || state?.sessionId || ''
      const allWorkers = ((rt.isolatedWorkersDispatchedInTurn || 0) > 0 && sid)
        ? this.workers.listForParent(sid)
        : []
      const batchIds = rt.isolatedWorkerBatchIds
      const sessionWorkers = (batchIds && batchIds.size > 0)
        ? allWorkers.filter((w) => batchIds.has(w.workerId))
        : allWorkers.filter((w) => (w.parentTurnSeq || 0) === (rt.userTurnSeq || 0))
      const unverifiedBatchWorkers = sessionWorkers.filter((w) => {
        const wModCount = (w.waveModifiedFiles?.length || 0) + (w.waveShellWriteCalls || 0)
        return wModCount > 0 && (w.waveVerifyStatus || w.verifyStatus) !== 'passed'
      })
      const isolatedUnverifiedEdits = Boolean(
        rt.isolatedWorkersDispatchedInTurn > 0
        && unverifiedBatchWorkers.length > 0,
      )
      rt.lastUnverifiedWorkerDetails = isolatedUnverifiedEdits
        ? unverifiedBatchWorkers.map((w) => ({
            workerId: w.workerId,
            summary: w.summary,
            verifyStatus: w.waveVerifyStatus || w.verifyStatus,
            targetFiles: w.targetFiles,
          }))
        : []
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

  _shouldRunFinalReview(effective, state, rt, sessionId = null) {
    return this._evaluateSmartFinalReview(effective, state, rt, sessionId).shouldReview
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
    const verifyClean = rt.verifyEvidence?.status !== 'failed' && rt.verifyEvidence?.status !== 'stale' && !rt.verifyNotStartedInTurn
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

  _finalizeTurn(state, rt, delivery = null) {
    this._deliveries.delete(rt)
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
    this._plannerSelfEpoch.set(rt, Symbol())
    if (state?.sessionId) this.syncSessionPhaseTools(state.sessionId)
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
    if (delivery) this._deliveries.set(rt, delivery)
  }

  /**
   * Fires when the turn is about to close (no live tool calls, no nextStep input).
   * If in Execution phase and finalReview policy triggers, steer the turn into a Planner or Reviewer step.
   * Turn outcomes (`completedTurns` / `firstPassTurns`) are settled once when the turn truly ends.
   */
  onTurnStopping({ agent, signal = null, turn }) {
    if (!agent || this.isSubagentSession(agent) || this._inactiveAgent(agent)) return
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    if (rt.guardStop || turn <= rt.guardThroughTurn) return false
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
    const reviewEval = this._evaluateSmartFinalReview(effective, state, rt, sessionId)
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
        this.syncSessionPhaseTools(sessionId, agent)
        this.store.scheduleSave()
        return false
      }
      state.phase = dedicated ? 'reviewing' : 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this.syncSessionPhaseTools(sessionId, agent)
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
        this.syncSessionPhaseTools(sessionId, agent)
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
      this.syncSessionPhaseTools(sessionId, agent)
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
    if (status !== 'idle' || !agent?.id || this._inactiveAgent(agent)) return
    if (this.isSubagentSession(agent)) return
    const sessionId = agent.id
    const rt = this.runtime.get(sessionId)
    if (!rt?.pendingIdleCompact || rt.compactingNow || rt.guardStop) return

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
      rt.guardStop || this.runtime.get(sessionId) !== rt || this._inactiveAgent(agent)
      || (rt.userTurnSeq || 0) !== job.turnSeq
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
        this.syncSessionPhaseTools(sessionId, agent)
        this.store.scheduleSave()
        return
      }
      state.phase = useDedicatedReviewer ? 'reviewing' : 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this.syncSessionPhaseTools(sessionId, agent)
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
    const state = this.store.getSession(agent.id)
    const rt = this.runtime.get(agent.id)
    const phase = state?.phase || 'planning'
    const shouldFilterTools = !this.#strictAgents.has(agent)
      && Array.isArray(assembly.tools)
      && Boolean(effective.hideDisallowedToolsInPlan)
      && Boolean(effective.enforceReadOnlyInPlan)
      && ((phase === 'planning' && (!rt?.plannerSelfExecuting || Boolean(effective.blockShellInPlan))) || phase === 'reviewing')
    return {
      ...assembly,
      ...(shouldFilterTools ? {
        tools: assembly.tools.filter((t) => !isToolHiddenInReadOnlyPhase(t?.name, phase, effective, { plannerSelfExecuting: Boolean(rt?.plannerSelfExecuting) })),
      } : {}),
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
    const rt = this.runtime.get(sessionId)
    if (rt?.guardStop || this._inactiveAgent(agent)) return { reason: 'Inactive turn; no further dispatch allowed.' }
    if (!this.#strictAgents.has(agent) && rt?.turnGuardStop) {
      return {
        reason: 'ORCHESTRATOR_GUARD_VIOLATION: turn stopped after guard violation. Send a new message to continue.',
        info: { name: 'OrchestratorGuard', code: 'ORCHESTRATOR_GUARD_VIOLATION' },
      }
    }
    const deny = (denial) => {
      if (denial && !this.#strictAgents.has(agent) && this.isReady(effective) && effective.stopTurnOnGuardViolation === true) {
        this.triggerOrdinaryTurnGuardStop(agent, { toolName: execution?.name, reason: denial.reason })
      }
      return denial
    }
    const contract = rt?.contract
    const gate = rt?.checkPlanGate
    if (gate && effective.enabled && effective.contractMode === 'on' &&
        SHELL_TOOLS.has(execution.name) && (!gate.plan || gate.plan !== contract?.executionPlan)) {
      return deny({ reason: 'No test command authorized. Stop and obtain a confirmed, bound test plan before using the shell.',
        info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' } })
    }
    if (contract?.awaitingCheckPlan && SHELL_TOOLS.has(execution.name)) {
      return deny({ reason: 'No test command authorized. Bind the final check plan before running the shell.',
        info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' } })
    }
    const planned = contract?.executionPlan && SHELL_TOOLS.has(execution.name)
    if (planned && !this.isReady(effective)) return { reason: 'Execution plan is no longer active; re-plan.' }
    if (!this.isReady(effective)) {
      return isContractTool
        ? { reason: `Tool "${CONTRACT_TOOL}" is only available when Orchestrator is enabled and configured.` }
        : undefined
    }
    if (isContractTool && !this.isContractPathActive(sessionId)) {
      return deny({ reason: `Tool "${CONTRACT_TOOL}" is only available when contractMode is "on" on an eligible active session.` })
    }
    const state = this.store.ensureSession(sessionId)
    if (isContractTool && execution?.callId && rt) {
      this.contractRuntime.bindContractToolCall(sessionId, rt, execution.callId)
    }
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
    const denial = checkToolGuard(execution.name, state, effective, activeReviewKind, toolArgs, toolMeta, {
      plannerSelfExecuting: Boolean(rt?.plannerSelfExecuting),
      verifyCommand: rt?.verifyEvidence?.command || '',
      contractActive: this.isContractPathActive(sessionId),
      contractExecutionActive: this.isContractExecutionActive(sessionId),
      contractWriteLocked: Boolean(rt?.contractWriteLocked),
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
    if (denial) return deny(denial)
    if (!planned) {
      const plannedChecks = Array.isArray(contract?.plannedChecks) ? contract.plannedChecks : []
      if (plannedChecks.length > 0 && SHELL_TOOLS.has(execution.name)) {
        const rawCmd = extractShellCommand(toolArgs)
        const trimmedRaw = typeof rawCmd === 'string' ? trimShellSpaces(rawCmd) : ''
        for (const p of plannedChecks) {
          if (p.originalCommand && p.originalCommand !== p.command && trimmedRaw === trimShellSpaces(p.originalCommand)) {
            return deny({
              reason: `CONTRACT_NOT_EXECUTED: Run the bound isolated command for check "${p.checkId}" instead of the un-isolated original command.`,
              info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' },
            })
          }
          if (p.shell && execution.name !== p.shell && trimmedRaw === trimShellSpaces(p.command)) {
            return deny({
              reason: `CONTRACT_NOT_EXECUTED: Check "${p.checkId}" must be executed via "${p.shell}", not "${execution.name}".`,
              info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' },
            })
          }
        }
      }
      return undefined
    }
    return deny(this.contractRuntime.guardPlannedCheck(execution, rt, effective))
  }

  isContractPathActive(sessionId) {
    return this.contractRuntime.isContractPathActive(sessionId)
  }

  isContractExecutionActive(sessionId) {
    return this.contractRuntime.isContractExecutionActive(sessionId)
  }

  getAdmittedOrchestratorTools(agent) {
    return [CONTRACT_TOOL, HANDOFF_TOOL, HANDBACK_TOOL].filter((name) => this.isToolAdmitted(name, agent))
  }

  getContractToolRole(agent) {
    return this.contractRuntime.getContractToolRole(agent)
  }

  isToolAdmitted(toolName, agent) {
    if (!agent || !agent.id || this.isSubagentSession(agent)) return false
    if (toolName !== HANDOFF_TOOL && toolName !== HANDBACK_TOOL && toolName !== CONTRACT_TOOL) return false
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    const state = this.store.getSession(sessionId)
    const readyOrEntered = this.isReady(effective) || Boolean(state?.entered)
    if (!readyOrEntered) return false
    if (toolName === HANDBACK_TOOL) {
      if (this.isContractExecutionActive(sessionId)) return false
      const phase = state?.phase || 'planning'
      const rt = this.runtime.get(sessionId)
      if (isToolHiddenInReadOnlyPhase(HANDBACK_TOOL, phase, effective, { plannerSelfExecuting: Boolean(rt?.plannerSelfExecuting) })) {
        return false
      }
      return true
    }
    const contractPath = this.isContractPathActive(sessionId)
    if (toolName === CONTRACT_TOOL) return contractPath
    return !contractPath
  }

  _freezeContractNotice(text, summary = '') {
    return this.contractRuntime.freezeContractNotice(text, summary)
  }

  _syncReadDigests(workspaceRoot, relPaths = []) {
    return this.contractRuntime.syncReadDigests(workspaceRoot, relPaths)
  }

  _trackContractToolCall(sessionId, rt, callId, name, rawArgs) {
    return this.contractRuntime.trackToolCall(sessionId, rt, callId, name, rawArgs)
  }

  _trackContractToolResult(rt, callId, event, structured, repairCode, isErr) {
    return this.contractRuntime.trackToolResult(rt, callId, event, structured, repairCode, isErr)
  }

  _persistContractState(sessionId, rt, extra = {}) {
    return this.contractRuntime.persistState(sessionId, rt, extra)
  }

  _runContractTurnStopping(agent, effective, state, rt, signal = null) {
    return this.contractRuntime.runTurnStopping(agent, effective, state, rt, signal)
  }

  _canDispatchContractExecutionAction(agent, effective, state, rt, contract) {
    return this.contractRuntime.canDispatchExecutionAction(agent, effective, state, rt, contract)
  }

  inspectContractReconcile(sessionId, opts = {}) {
    return this.contractRuntime.inspectReconcile(sessionId, opts)
  }

  reconcileContractPendingAction(sessionId, opts = {}) {
    return this.contractRuntime.reconcilePendingAction(sessionId, opts)
  }

  executeContract(args, exec) {
    if (this._inactiveAgent(exec?.agent) || this.runtime.get(exec?.agent?.id)?.guardStop) {
      return Promise.resolve({ ok: false, action: args?.action, error: 'Inactive turn; no contract action allowed.' })
    }
    if (args?.action === 'submit') this._deliveries.delete(this.runtime.get(exec?.agent?.id))
    return this.contractRuntime.executeContract(args, exec)
  }

  // A pending handoff belongs to this controller, not to a replaceable runtime.
  #pendingHandoffs = new Map()

  async executeHandoff(args, exec) {
    const agent = exec?.agent
    if (!agent) throw new Error(`${HANDOFF_TOOL} requires an active agent session`)
    const sessionId = agent.id
    if (this._inactiveAgent(agent) || this.runtime.get(sessionId)?.guardStop) throw new Error('Inactive turn; no handoff allowed.')
    if (this.#pendingHandoffs.has(sessionId)) {
      throw new Error('A handoff is already in progress for this session. Only this request was rejected; it was not queued.')
    }
    const token = Symbol()
    this.#pendingHandoffs.set(sessionId, token)
    try {
      return await this.#runHandoff(args, exec, agent, sessionId)
    } finally {
      if (this.#pendingHandoffs.get(sessionId) === token) this.#pendingHandoffs.delete(sessionId)
    }
  }

  async #runHandoff(args, exec, agent, sessionId) {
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
      configGen: rt.configGen || 0,
      executionMode: effective.executionMode || 'auto',
      contractMode: effective.contractMode || 'off',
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
      if (exec.signal?.aborted || rt.guardStop || this._inactiveAgent(agent) || this.runtime.get(sessionId) !== rt) {
        throw new Error('Handoff was aborted while waiting for plan approval. No handoff occurred.')
      }
      if (!this.isReady(currentEffective) || !currentState || currentState !== approvalToken.state || currentState.phase !== approvalToken.phase) {
        throw new Error('State changed while waiting for plan approval. No handoff occurred; review current session state and call handoff again.')
      }
      if ((this._runtimeFor(sessionId).userTurnSeq || 0) !== approvalToken.turnSeq) {
        throw new Error('A new user turn arrived while waiting for plan approval. The approval no longer applies; re-evaluate the request and call handoff again.')
      }
      if ((rt.configGen || 0) !== approvalToken.configGen
          || (currentEffective.executionMode || 'auto') !== approvalToken.executionMode
          || (currentEffective.contractMode || 'off') !== approvalToken.contractMode) {
        throw new Error('Configuration or execution mode changed while waiting for plan approval. No handoff occurred; review current session settings and call handoff again.')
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

    const rawVerify = typeof args?.verifyCommand === 'string' ? trimShellSpaces(args.verifyCommand) : ''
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
      this._plannerSelfEpoch.set(rt, Symbol())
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
      this.syncSessionPhaseTools(sessionId, agent)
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
          const turn = rt.userTurnSeq
          const handoffs = state.handoffsInTurn
          const total = state.totalHandoffs
          const dispatched = rt.isolatedWorkersDispatchedInTurn
          // A newer self can reuse the same turn, plan, counters and runtime.
          const selfActive = rt.plannerSelfExecuting
          const selfEpoch = this._plannerSelfEpoch.get(rt)
          const wave = existing.reworkCount
          const status = existing.status
          const settled = existing.settled
          const stillOwned = () =>
            this.store.getSession(sessionId) === state
            && this.runtime.get(sessionId) === rt
            && rt.userTurnSeq === turn
            && state.phase === sourcePhase
            && state.handoffsInTurn === handoffs
            && state.totalHandoffs === total
            && rt.isolatedWorkersDispatchedInTurn === dispatched
            && rt.plannerSelfExecuting === selfActive
            && this._plannerSelfEpoch.get(rt) === selfEpoch
            && this.workers.getParentSessionId(resumeWorkerId) === sessionId
            && this.workers.getWorker(resumeWorkerId) === existing
            && existing.workerId === resumeWorkerId
          const resumeExecutor = formatRoute(effective.executor)
          const failure = error => ({ handedOff: false, executor: resumeExecutor, summary, error })
          const stale = 'The resume request was sent. Its outcome needs reconciliation. Do not resend automatically.'
          const partial = 'The resume request was sent. Local changes may be incomplete. Reconcile before proceeding. Do not resend automatically.'
          try {
            await subagents.sendMessage(
              agent,
              resumeWorkerId,
              [{ type: 'text', text: buildIsolatedReworkPrompt({ summary, plan: planText, verifyCommand: normVerify }) }],
              { signal: exec?.signal },
            )
          } catch {
            return failure('The resume request outcome is unknown. Reconcile before proceeding. Do not resend automatically.')
          }
          let registrationAttempted = false
          try {
            const targets = effectiveTargets.length > 0
              ? [...new Set([...(rt.isolatedWorkerTargetFiles || []), ...effectiveTargets])]
              : null
            if (!stillOwned() || existing.status !== status || existing.settled !== settled
              || existing.reworkCount !== wave) return failure(stale)
            registrationAttempted = true
            const resumed = this.workers.markResumed(resumeWorkerId, {
              summary,
              parentTurnSeq: rt.userTurnSeq || 0,
              taskId: rt.contract?.taskId || null,
              ...(rt.workspaceRoot ? { workspaceRoot: rt.workspaceRoot } : {}),
              ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
              ...(normVerify ? { verifyCommand: normVerify } : {}),
              ...(verifyCriteria ? { verifyCriteria } : {}),
            })
            if (resumed !== existing) return failure(partial)
            const activeWorkers = this.workers.exportRunningForParent(sessionId)
            if (!stillOwned() || existing.reworkCount !== wave + 1
              || existing.status !== 'running' || existing.settled) return failure(partial)
            state.activeWorkers = activeWorkers
            if (selfActive) {
              this._plannerSelfEpoch.set(rt, Symbol())
              rt.plannerSelfExecuting = false
              rt.plannerSelfSteps = 0
              rt.plannerSelfModifiedFiles.clear()
              rt.plannerSelfScopeWarned = false
            }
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
            rt.isolatedWorkerBatchIds?.add(resumeWorkerId)
            if (normReview === 'required') rt.isolatedWorkerReviewRequired = true
            if (targets) rt.isolatedWorkerTargetFiles = targets
          } catch {
            return failure(registrationAttempted ? partial : stale)
          }
          const issues = []
          try {
            this.store.pushHistory(sessionId, {
              type: 'isolated_resume',
              fromModel: formatRoute(effective.planner),
              toModel: resumeExecutor,
              summary: `Resumed Worker ${resumeWorkerId.slice(0, 12)}: ${summary}`,
            })
          } catch {
            issues.push('History append needs reconciliation.')
          }
          try {
            this.store.scheduleSave()
          } catch {
            issues.push('Save scheduling needs reconciliation.')
          }
          return {
            handedOff: true,
            mode: 'isolated',
            resumed: true,
            workerId: resumeWorkerId,
            workerName: existing.name,
            executor: resumeExecutor,
            summary,
            ...(issues.length ? { advisory: `Resume committed in memory. ${issues.join(' ')} Do not resend automatically.` } : {}),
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

        if (rt.guardStop || this._inactiveAgent(agent)) {
          Promise.resolve(receipt?.result).catch(() => {})
          return { handedOff: false, error: 'Worker activation preempted. Reconcile before proceeding.' }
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
          parentTurnSeq: rt.userTurnSeq || 0,
          taskId: rt.contract?.taskId || null,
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
        this._plannerSelfEpoch.set(rt, Symbol())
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
        rt.isolatedWorkerBatchIds?.add(workerId)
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
        this.syncSessionPhaseTools(sessionId, agent)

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
      if (resumeWorkerId) {
        return {
          handedOff: false,
          executor: formatRoute(effective.executor),
          summary,
          error: 'Cannot resume the isolated Worker because the required host capabilities are unavailable.',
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
    this._plannerSelfEpoch.set(rt, Symbol())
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
    this.syncSessionPhaseTools(sessionId, agent)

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
    if (this._inactiveAgent(agent) || this.runtime.get(sessionId)?.guardStop) throw new Error('Inactive turn; no handback allowed.')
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
    this.syncSessionPhaseTools(sessionId, agent)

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
    this.clearTurnGuardStop(sessionId)
    rt.configGen = (rt.configGen || 0) + 1
    if (agent) this.syncPhaseToolVisibility(agent)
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
