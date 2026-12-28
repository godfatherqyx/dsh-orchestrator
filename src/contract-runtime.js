import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join, relative, resolve } from 'node:path'

import { formatRoute, validateRouteAvailable } from './catalog.js'
import { commitPhaseTransition } from './session-transitions.js'
import {
  applyContractBind,
  applyContractReview,
  CONTRACT_TOOL,
  evaluateContractEligibility,
  formatContractEscalationPacket,
  formatContractSubmitGuidance,
  isContractExecutionModeSupported,
  resolveContractOwner,
  validateContractEscalate,
  validateContractSubmit,
} from './contract.js'
import { decide, DEFAULT_CONTRACT_QUOTAS, evaluateContractRisks, evaluateContractSpin } from './decision.js'
import { buildEvidenceScopeNote, computeSafeInputDigests, digestsEqual, EVIDENCE_STATUS, EvidenceTracker, isSensitivePath } from './evidence.js'
import { captureReviewFiles, readReviewDigests, reviewFilesReworked, sameReviewFiles } from './review-files.js'
import { analyzePlanCoverage, detectTouchedTestFiles } from './policy.js'
import { parseUsdToPico } from './pricing.js'
import {
  detectMutatingShellCommand,
  extractShellCommand,
  extractVerifySubcommands,
  matchVerifyCommand,
  MUTATING_TOOLS,
  SHELL_TOOLS,
  trimShellSpaces,
} from './protocol.js'
import { extractModifiedFilePaths, normalizeFilePath } from './workers.js'
import { checkDispatch, checkPlanDrift, CommandChangeDenied, needsCheckBinding, prepareCheckPlan, requiresLiteralCommand } from './check-plan.js'

import {
  executeReconcilePendingAction,
  inspectContractReconcileState,
} from './contract-reconcile.js'
import {
  CONTRACT_APPROVAL_QUESTION_ID,
  CONTRACT_APPROVE_LABEL,
  CONTRACT_KEEP_PLANNING_LABEL,
  buildContractApprovalQuestion,
  clearApprovalInvalidForNewAttempt,
  resolveActiveContractRoute,
  shouldAllowRevisedPlanSubmission,
} from './contract-approval.js'
import {
  adviseContractArtifactIsolation,
  detectRequestedArtifacts,
  evaluateRequestedDeliverables,
  IsolationRootError,
  planIsolatedCheckCommand,
  scanFilesystemArtifactDigests,
} from './artifact-isolation.js'
import { validateContractVerifyCommand } from './protocol.js'
const COVERAGE_FLAG_RE = /(?:^|\s)(?:--coverage\b|--cov\b|nyc\b)/i

// A dispatch belongs to one live contract object. Neither its capability nor
// its file witnesses can be restored from a ledger or a model-supplied ID.
const reviewWindows = new WeakMap()
const returnedFiles = new WeakMap()
const approvalAttempts = new WeakMap()
const executorSelections = new WeakMap()
const firstTrackedWorkRev = new WeakMap()

const SHELL_UNAVAILABLE = 'No supported shell is available for these checks under the current owner and policy. Stop and report the blocked checks; do not remove or downgrade them.'

function reviewPaths(contract, paths) {
  if (!contract?.items?.length) return []
  const targets = new Set(contract?.items?.filter(it => it.verifyBy === 'reviewer' && it.deliverAt).map(it => it.deliverAt))
  return [...new Set(paths.filter(path => targets.has(path)))]
}

// Do not run the legacy, unbounded file reader on review targets. Mixed
// contracts still need these inputs in the machine-check digest comparison.
async function checkInputDigests(root, contract) {
  const paths = reviewPaths(contract, contract.writeTargets)
  if (!paths.length) return computeSafeInputDigests(root, contract.writeTargets)
  if (!contract.checks.length && !contract.verifyCommand) return { ok: true, digests: {} }
  const result = await computeSafeInputDigests(root, contract.writeTargets.filter(path => !paths.includes(path)))
  const reviews = readReviewDigests(root, contract, paths)
  if (!reviews) return { ...result, ok: false }
  return { ...result, digests: { ...result.digests, ...Object.fromEntries(reviews) } }
}

/** Initial contract-mode runtime fields attached to a session runtime object. */
export function createContractRuntimeFields() {
  return {
    contract: null,
    checkDispatch: null,
    contractTracker: null,
    contractBaselineDigests: {},
    contractLastVerifiedDigests: null,
    contractCheckVerifiedDigests: new Map(),
    contractUnknownSideEffects: false,
    contractBackgroundChecks: new Set(),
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
    coldRestartPendingInfo: null,
    contractWriteLocked: false,
    contractEscalation: null,
    contractAwaitingReview: false,
    observedAssistantMessagesInTurn: 0,
    visibleDeliveryWorkRev: null,
    lastReviewConclusion: null,
    currentStepToolCalls: new Map(),
    contractToolCallBindings: new Map(),
    contractCheckCallMap: new Map(),
    contractCallOwners: new Map(),
  }
}

/** Reset contract-mode runtime fields on turn/phase reset. */
export function resetContractRuntimeFields(rt) {
  if (!rt) return
  returnedFiles.delete(rt)
  approvalAttempts.delete(rt)
  executorSelections.delete(rt)
  rt.contract = null
  rt.checkDispatch = null
  rt.contractTracker = null
  rt.contractBaselineDigests = {}
  rt.contractLastVerifiedDigests = null
  rt.contractCheckVerifiedDigests?.clear()
  rt.contractUnknownSideEffects = false
  rt.contractBackgroundChecks?.clear()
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
  rt.contractWriteLocked = false
  rt.contractEscalation = null
  rt.contractAwaitingReview = false
  rt.observedAssistantMessagesInTurn = 0
  rt.visibleDeliveryWorkRev = null
  rt.lastReviewConclusion = null
  rt.currentStepToolCalls?.clear()
  rt.contractCheckCallMap?.clear()
  rt.contractCallOwners?.clear()
}

/**
 * Contract-mode runtime extracted from OrchestratorController (`v0.9.1 M1`).
 * Delegates host/session helpers via `this.controller` while keeping dynamic test stubs live.
 */
export class ContractRuntime {
  #shellDisabled = false

  constructor(controller) {
    this.controller = controller
  }

  // A dedicated host can remove this capability for its entire lifetime.
  // A session override or a later registration must not restore it.
  disableCheckShell() { this.#shellDisabled = true }

  #allowedCheckShells(controlledOnly = false) {
    if (!controlledOnly) return SHELL_TOOLS
    return (this.controller.platform || process.platform) === 'win32'
      ? ['bash', 'pwsh']
      : ['bash']
  }

  #probeTool(agent, name) {
    const probe = typeof this.controller.probeAgentToolUnrestricted === 'function'
      ? (n) => this.controller.probeAgentToolUnrestricted(agent, n)
      : (n) => agent?.ctx?.tools?.get?.(n, agent)
    return probe(name)
  }

  #preferredCheckShell(agent, controlledOnly = false) {
    const platform = this.controller.platform || process.platform
    try {
      const hasBash = this.#probeTool(agent, 'bash')?.name === 'bash'
      const hasPwsh = this.#probeTool(agent, 'pwsh')?.name === 'pwsh'
      if (platform === 'win32' && hasPwsh && !hasBash) return 'pwsh'
      if (!hasBash && hasPwsh && !controlledOnly) return 'pwsh'
    } catch { /* fallback to bash */ }
    return 'bash'
  }

  #hasCheckShell(agent, owner, controlledOnly = false) {
    if (this.#shellDisabled) return false
    try {
      // Self execution stays in Planning; inline runs in Execution. Re-read
      // policy after async boundaries rather than trusting the original plan.
      if (owner === 'self' && this.store.getEffective(agent.id).blockShellInPlan) return false
      for (const name of this.#allowedCheckShells(controlledOnly)) {
        const tool = this.#probeTool(agent, name)
        if (tool?.name === name && tool.enabled !== false && tool.disabled !== true) return true
      }
    } catch { /* Missing or failed scoped lookup is not evidence of capability. */ }
    return false
  }

  #planRunnerChecksBeforeBind({ checks = [], verifyCommand = null, userText = '', requested, workspaceRoot = '', sessionId, agent, onControlled = null }) {
    if (requested?.coverage && requested?.cache && requested?.coverageScope !== 'exact') {
      return { checks, verifyCommand, plannedChecks: [], advisoryText: '' }
    }
    const platform = this.controller.platform || process.platform
    const shell = this.#preferredCheckShell(agent, false)
    let cachedIsoRoot = null
    const resolveIsoRoot = () => {
      if (!cachedIsoRoot) cachedIsoRoot = this.controller.artifactIsolation.getSessionRoot(sessionId, workspaceRoot)
      return cachedIsoRoot
    }
    const plannedChecks = []
    const nextChecks = checks.map((c) => {
      if (!c?.command) return c
      const plan = planIsolatedCheckCommand(c.command, {
        workdir: c.cwd ? resolve(workspaceRoot || '.', c.cwd) : (workspaceRoot || ''),
        getIsoRoot: resolveIsoRoot,
        requested,
        platform,
        shell,
      })
      if (!plan.planned) return c
      if (requiresLiteralCommand(userText, c.command)) {
        onControlled?.()
        throw new CommandChangeDenied()
      }
      if (!validateContractVerifyCommand(plan.command).ok) return c
      plannedChecks.push({
        checkId: c.id,
        shell,
        cwd: c.cwd || null,
        originalCommand: c.command,
        command: plan.command,
        runner: plan.runner,
        kind: plan.kind,
      })
      return { ...c, command: plan.command }
    })
    let nextVerifyCommand = verifyCommand
    if (verifyCommand) {
      const plan = planIsolatedCheckCommand(verifyCommand, {
        workdir: workspaceRoot || '',
        getIsoRoot: resolveIsoRoot,
        requested,
        platform,
        shell,
      })
      if (plan.planned) {
        if (requiresLiteralCommand(userText, verifyCommand)) {
          onControlled?.()
          throw new CommandChangeDenied()
        }
        if (validateContractVerifyCommand(plan.command).ok) {
          plannedChecks.push({
            checkId: '__repo_regression__',
            shell,
            cwd: null,
            originalCommand: verifyCommand,
            command: plan.command,
            runner: plan.runner,
            kind: plan.kind,
          })
          nextVerifyCommand = plan.command
        }
      }
    }
    const advisoryText = plannedChecks.length === 1
      ? ` | Isolation plan (${plannedChecks[0].checkId}): use \`${plannedChecks[0].command}\` to isolate unrequested/extra artifacts while preserving thresholds.`
      : (plannedChecks.length > 1
        ? ` | Isolation plan: ${plannedChecks.map((p) => `${p.checkId} (cwd: ${p.cwd || '.'}): \`${p.command}\``).join('; ')}`
        : '')
    return { checks: nextChecks, verifyCommand: nextVerifyCommand, plannedChecks, advisoryText }
  }

  get store() { return this.controller.store }
  get llm() { return this.controller.llm }
  get contracts() { return this.controller.contracts }
  get observations() { return this.controller.observations }
  get workers() { return this.controller.workers }
  get runtime() { return this.controller.runtime }
  get _agents() { return this.controller._agents }

  isContractPathActive(sessionId) {
    const effective = this.store.getEffective(sessionId)
    if ((effective?.contractMode || 'off') !== 'on') return false
    if (!this.controller.isReady(effective)) return false
    if (!isContractExecutionModeSupported(effective?.executionMode)) return false
    const state = this.store.getSession(sessionId)
    if (state?.phase === 'direct') return false
    const rt = this.runtime.get(sessionId)
    if (rt?.contractTracker) return true
    const elig = evaluateContractEligibility({
      effective,
      state,
      rt,
      hostCapabilities: this.controller.getHostCapabilities(),
      activeWorkerCount: this.workers.countRunning(sessionId),
      autoIsolatedContextTokens: this.controller.autoIsolatedContextTokens,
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

  bindContractToolCall(sessionId, rt, callId) {
    if (!callId || !rt) return null
    if (!rt.contractToolCallBindings) rt.contractToolCallBindings = new Map()
    if (rt.contractToolCallBindings.has(callId)) return rt.contractToolCallBindings.get(callId)
    if (rt.contractToolCallBindings.size >= 200) {
      const oldest = rt.contractToolCallBindings.keys().next().value
      if (oldest) rt.contractToolCallBindings.delete(oldest)
    }
    const binding = Object.freeze({
      hasContract: Boolean(rt.contract),
      taskId: rt.contract?.taskId || null,
      generation: rt.contract ? (rt.contract.generation || 1) : 0,
      contractRev: rt.contract?.contractRev ?? 0,
      workRev: rt.contract?.workRev ?? 0,
      reviewToken: rt.contractAwaitingReview ? reviewWindows.get(rt.contract)?.token : null,
      turnSeq: rt.userTurnSeq || 0,
      configGen: rt.configGen || 0,
      ts: Date.now(),
    })
    rt.contractToolCallBindings.set(callId, binding)
    return binding
  }

  reviewCurrent(agent, rt, window) {
    const contract = rt?.contract
    if (!window || !contract || reviewWindows.get(contract) !== window || window.failure
        || this.runtime.get(agent.id) !== rt || this.store.getSession(agent.id)?.phase !== window.phase
        || rt.plannerSelfExecuting || rt.contractCancelled || rt.contractApprovalInvalid || window.signal?.aborted
        || rt.userTurnSeq !== window.turn || rt.configGen !== window.config
        || contract.taskId !== window.taskId || contract.generation !== window.generation
        || contract.contractRev !== window.contractRev || contract.workRev !== window.workRev) return false
    const effective = this.store.getEffective(agent.id)
    const route = window.phase === 'reviewing' ? effective.reviewer : effective.planner
    if (!this.controller.isReady(effective) || effective.contractMode !== 'on' || !isContractExecutionModeSupported(effective.executionMode)
        || route?.provider !== window.provider || route?.model !== window.model) return false
    try {
      const current = typeof agent.model?.current === 'function' ? agent.model.current() : agent.model
      return !current?.provider || !current?.model || (current.provider === window.provider && current.model === window.model)
    } catch { return false }
  }

  getContractToolRole(agent) {
    if (!agent?.id || this.controller.isSubagentSession(agent)) return null
    if (!this.isContractPathActive(agent.id)) return null
    const state = this.store.getSession(agent.id)
    const rt = this.runtime.get(agent.id)
    if (rt?.guardStop || this.controller._inactiveAgent(agent)) return null
    const authorized = rt?.contractAwaitingReview && this.reviewCurrent(agent, rt, reviewWindows.get(rt.contract))
    if (state?.phase === 'reviewing') return authorized ? 'reviewer' : null
    if (this.isContractExecutionActive(agent.id)) {
      const hasUnbound = Array.isArray(rt?.contract?.checks) && rt.contract.checks.some((c) => !(c?.bound && c?.command))
      return hasUnbound ? 'executor_unbound' : 'executor_bound'
    }
    if (authorized) return 'planner_review'
    return 'planner_plan'
  }

  freezeContractNotice(text, summary = '') {
    const cleanSummary = String(summary || text || 'Orchestrator contract notice').trim().slice(0, 140)
    return Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text })]),
      source: Object.freeze({ kind: 'dsh-orchestrator', form: 'notice', summary: cleanSummary }),
    })
  }

  syncReadDigests(workspaceRoot, relPaths = [], contract = null) {
    if (!workspaceRoot || !existsSync(workspaceRoot)) return {}
    let realRoot
    try {
      realRoot = realpathSync(workspaceRoot)
    } catch {
      return {}
    }
    const paths = reviewPaths(contract, relPaths)
    const out = paths.length ? Object.fromEntries(readReviewDigests(workspaceRoot, contract, paths) || []) : {}
    for (const rawPath of relPaths) {
      if (paths.includes(rawPath)) continue
      const fp = String(rawPath || '').trim()
      if (!fp || isSensitivePath(fp)) continue
      const abs = resolve(realRoot, fp)
      const rel = relative(realRoot, abs)
      if (!rel || rel.startsWith('..') || rel.includes('/../')) continue
      const key = rel.replace(/\\/g, '/')
      try {
        const st = lstatSync(abs)
        if (st.isSymbolicLink()) {
          const targetRel = relative(realRoot, realpathSync(abs))
          if (targetRel.startsWith('..')) continue
        }
        if (st.isDirectory()) continue
        out[key] = createHash('sha256').update(readFileSync(abs)).digest('hex')
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          out[key] = 'ENOENT'
        }
        // leave unreadable uncaptured; async computeSafeInputDigests handles unconfirmed
      }
    }
    return out
  }

  captureInterruptSnapshot(sessionId, state, rt, capturedUserText = '') {
    rt.contractAwaitingReview = false
    if (rt.contractLatestReview?.verdict === 'approved') rt.contractLatestReview = null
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
    const interruptSnapshot = Object.freeze({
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
      void this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: prevSummary?.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['user_interrupt'],
        ...(rt.contractPendingActionId ? { pendingActionId: rt.contractPendingActionId } : {}),
        outcome: 'user_interrupt',
      }).catch(() => {})
    }
    return interruptSnapshot
  }

  buildColdRestartNotice(info) {
    const pendingList = Array.isArray(info?.pendingCheckIds) && info.pendingCheckIds.length > 0
      ? `; pending checks: ${info.pendingCheckIds.join(', ')}`
      : ''
    const text = `[orchestrator: cold_restart] Previous task (${info?.taskId || 'unknown'}) paused on host restart (${info?.verificationStatus || 'unverified'}${pendingList}). Re-inspect workspace state and call ${CONTRACT_TOOL}({ action: "submit", ... }) to continue.`
    return Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'dsh-orchestrator', form: 'notice', summary: 'Cold restart contract recovery notice' },
    })
  }

  canArchiveColdRestartPendingAction(sessionId, persistedLedger, rt, state) {
    const info = rt?.coldRestartPendingInfo
    if (!persistedLedger?.pendingActionId || persistedLedger.workStatus !== 'paused' || !info || info.actionId !== persistedLedger.pendingActionId) {
      return false
    }
    if (info.unconfirmedWorkerStop || (Array.isArray(state?.unconfirmedColdRestartWorkers) && state.unconfirmedColdRestartWorkers.length > 0)) {
      return false
    }
    if (persistedLedger._newerVersion || this.contracts?.isReadOnlyProtected(sessionId)) {
      return false
    }
    if (this.workers.countRunning(sessionId) > 0) {
      return false
    }
    const inFlightCalls = (rt?.contractTracker?.summarize?.().inFlightCount || 0) + (rt?.verifyPendingCalls?.size || 0)
    if (inFlightCalls > 0) {
      return false
    }
    const riskSet = new Set(Array.isArray(persistedLedger.riskIds) ? persistedLedger.riskIds : [])
    const hasUnsafeState = Boolean(
      rt?.contractUnknownSideEffects
      || (rt?.contractBackgroundChecks?.size || 0) > 0
      || persistedLedger.unknownSideEffects
      || riskSet.has('unknown_side_effects')
      || riskSet.has('pending_action_in_flight')
      || riskSet.has('guard_violation') || persistedLedger.outcome === 'guard_violation'
      || riskSet.has('cancelled'),
    )
    if (hasUnsafeState) {
      return false
    }
    if (state?.phase !== 'planning' || rt?.plannerSelfExecuting) {
      return false
    }
    return true
  }

  async tryArchiveColdRestartPendingAction(sessionId, persistedLedger, rt, state) {
    if (!this.canArchiveColdRestartPendingAction(sessionId, persistedLedger, rt, state)) {
      return { archived: false }
    }
    const pending = rt.coldRestartPendingInfo
    const res = await this.contracts.reconcileAbandonPendingAction(sessionId, {
      taskId: persistedLedger.taskId,
      generation: Number(persistedLedger.generation || 1),
      actionId: persistedLedger.pendingActionId,
      reason: 'cold_restart_superseded_by_new_turn',
    })
    if (!res?.ok || this.runtime.get(sessionId) !== rt || this.store.getSession(sessionId) !== state
        || rt.coldRestartPendingInfo !== pending || pending.actionId !== persistedLedger.pendingActionId) return { archived: false }
    rt.coldRestartPendingInfo = null
    this.store.pushHistory(sessionId, {
      type: 'cold_restart_archived',
      fromModel: '(contract)',
      toModel: '(planner)',
      summary: `Archived stale cold-restart pending action ${persistedLedger.pendingActionId} as abandoned_unverified before new turn`,
    })
    this.store.scheduleSave()
    return { archived: true, record: res.record }
  }

  async handlePreStepPause(agent, sessionId, effective, state, rt, signal) {
    rt.contractSpinPauseRequired = false
    if (!signal?.aborted && !rt.contractCancelled) {
      const sum = rt.contractTracker.summarize()
      await this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['spin_escalated'],
        outcome: 'pause',
      })
      if (rt.guardStop || this.controller._inactiveAgent(agent)) return { kind: 'reject', reason: 'inactive_turn' }
      this.controller._finalizeTurn(state, rt)
      commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
      rt.plannerSelfExecuting = false
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
      this.controller.syncSessionPhaseTools?.(sessionId, agent)
      this.store.scheduleSave()
    }
    return { kind: 'reject', reason: 'contract_spin_paused' }
  }

  async handlePreStepAdjudicate(sessionId, state, rt, decision, signal) {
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
      if (rt.guardStop || this.runtime.get(sessionId) !== rt) return { kind: 'reject', reason: 'inactive_turn' }
      if (!beg?.ok) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['spin_escalated', beg?.error || 'ledger_begin_failed'],
          outcome: 'pause',
        }).catch(() => false)
        if (rt.guardStop || this.runtime.get(sessionId) !== rt) return { kind: 'reject', reason: 'inactive_turn' }
        this.controller._finalizeTurn(state, rt)
        commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        this.controller.syncSessionPhaseTools?.(sessionId)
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
    await this.persistState(sessionId, rt, {
      workStatus: 'waiting',
      verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
      riskIds: ['spin_escalated'],
      ...(pendingActionId ? { pendingActionId } : {}),
    })
    if (rt.guardStop || this.runtime.get(sessionId) !== rt) return { kind: 'reject', reason: 'inactive_turn' }
    rt.contractAdjudicationDone = true
    rt.hadContractLocalFixInTurn = true
    rt.contractStepsWithoutProgress = 0
    rt.contractSpinNudgedAt = 0
    rt.contractSpinEscalated = false
    const spinNotice = this.freezeContractNotice(
      `[orchestrator: contract adjudicate] Escalated after ${adjInfo.steps} consecutive steps without verified progress (spin_escalated). Review workspace state and re-submit a revised plan or conclude.`,
    )
    return { ...decision, messages: [...decision.messages, spinNotice] }
  }

  consumeSpinNudge(rt, signal) {
    if (rt.contractPendingSpinAction !== 'nudge' || signal?.aborted || rt.contractCancelled) return null
    rt.contractPendingSpinAction = null
    return this.freezeContractNotice(
      `[orchestrator: contract anti-spin] ${rt.contractStepsWithoutProgress} consecutive steps without verified progress. Avoid repeating unchanged reads or failed calls; make a concrete edit, run bound check(s), or conclude.`,
    )
  }

  stopForGuard(sessionId, rt, stop) {
    const contract = rt.contract
    rt.contractCancelled = true
    rt.contractAwaitingReview = false
    rt.contractLatestReview = null
    reviewWindows.delete(contract)
    if (!contract || !rt.contractTracker) return null
    if (!stop.id || !this.contracts || (rt.coldRestartPendingInfo?.taskId === contract.taskId
      && rt.coldRestartPendingInfo.generation === contract.generation)) return false
    // The write call precedes guard dispatch and may already have invalidated
    // after-checks. Use exactly this tracker's unapproved evidence, not a
    // pending done save, and allow only observed advances of this workRev.
    stop.firstWorkRev = firstTrackedWorkRev.get(contract) ?? contract.workRev
    return this.contracts.pauseForGuardViolation(sessionId, this.stateRecord(rt, {}), stop.firstWorkRev)
  }

  handleTurnCancelled(sessionId, effective, state, rt) {
    if (rt.guardStop) return
    rt.contractCancelled = true
    rt.contractAwaitingReview = false
    if (rt.contractLatestReview?.verdict === 'approved') rt.contractLatestReview = null
    rt.pendingIdleCompact = null
    rt.scheduledReviewAfterStep = null
    rt.contractPendingSpinAction = null
    rt.contractPendingSpinAdjudicate = null
    rt.contractSpinPauseRequired = false
    if (rt.contract && rt.contractTracker) {
      const sum = rt.contractTracker.summarize()
      void this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['cancelled'],
        ...(rt.contractPendingActionId ? { pendingActionId: rt.contractPendingActionId } : {}),
        outcome: 'pause',
      }).catch(() => {})
      if (state) {
        this.controller._finalizeTurn(state, rt)
        commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        const liveAgent = this._agents.get(sessionId)
        if (liveAgent) this.controller._trySelectModel(liveAgent, effective.planner)
        this.controller.syncSessionPhaseTools?.(sessionId, liveAgent)
        this.store.scheduleSave()
      }
    }
  }

  onStepEnd(sessionId, effective, rt, stepNum) {
    if (stepNum !== null && rt.contractSpinStepSettled === stepNum) return
    rt.contractSpinStepSettled = stepNum
    const hasPendingChecks = (rt.contractTracker?.pendingCalls?.size || 0) > 0
    const longCheckElapsed = rt.contractLongCheckStartedAt ? (Date.now() - rt.contractLongCheckStartedAt) : 0
    const waitingOnLongCheck = hasPendingChecks && longCheckElapsed < this.controller.contractLongCheckPauseMaxMs
    const prevCount = rt.contractStepsWithoutProgress || 0
    if (waitingOnLongCheck) {
      this.controller._recordObservation(sessionId, effective, {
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
      return
    }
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
        if (canAdj && (!liveAgent || this.controller._trySelectModel(liveAgent, effective.planner).ok)) {
          const st = this.store.ensureSession(sessionId)
          commitPhaseTransition(st, 'planning', { resetExecutorSteps: true })
          st.updatedAt = Date.now()
          rt.plannerSelfExecuting = false
          rt.contractPendingSpinAdjudicate = {
            steps: rt.contractStepsWithoutProgress,
            taskId: rt.contract?.taskId || null,
            generation: rt.contract?.generation || 1,
          }
          this.controller.syncSessionPhaseTools?.(sessionId, liveAgent)
          this.store.scheduleSave()
        } else {
          rt.contractSpinPauseRequired = true
        }
      }
    }
    rt.contractStepHadProgress = false
    this.controller._recordObservation(sessionId, effective, {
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

  observePlan(plan, effective, stage, detail = {}) {
    this.controller._recordObservation(plan.sessionId, effective, {
      kind: 'contract_execution_plan', stage, planId: plan.planId, checkId: plan.checkId,
      taskId: plan.taskId, generation: plan.generation, contractRev: plan.contractRev, owner: plan.owner,
      planSHA256: createHash('sha256').update(JSON.stringify(plan)).digest('hex'), ...detail,
    })
  }

  guardPlannedCheck(exec, rt, effective) {
    const plan = rt.contract.executionPlan
    if (rt.checkDispatch?.state === 'result') {
      return { reason: 'The single-use plan already ran. Request a new plan.',
        info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' } }
    }
    const reason = this.isContractExecutionActive(plan.sessionId) ? checkDispatch(plan, exec, rt, effective) : 'inactive_owner'
    const call = { callId: exec.callId, workRev: rt.contract.workRev, planId: plan.planId }
    if (reason) {
      rt.contractApprovalInvalid = true
      rt.contractWriteLocked = true
      rt.checkDispatch = { ...call, state: 'denied', reason }
      this.observePlan(plan, effective, 'denied', rt.checkDispatch)
      return {
        reason: `CONTRACT_NOT_EXECUTED: ${reason}. Existing coverage protected. Stop; request a new plan.`,
        info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' },
      }
    }
    rt.checkDispatch = { ...call, state: 'admitted' }
    this.observePlan(plan, effective, 'admitted', rt.checkDispatch)
    return undefined
  }

  // The host logs tool/call before running guards. Only register a planned check
  // as in-flight when this exact request actually reaches tools/execute.
  startPlannedCheck(exec) {
    const rt = this.runtime.get(exec.agent?.id)
    if (!rt?.contract?.executionPlan) return
    if (rt.checkDispatch?.state !== 'admitted' || rt.checkDispatch.callId !== exec.callId) return { denied: 'plan_not_admitted' }
    const plan = rt.contract.executionPlan
    const drift = checkPlanDrift(plan, exec.agent, rt.workspaceRoot, exec.arguments.workdir, this.controller.getWorkingDirectory?.())
    if (drift) {
      rt.contractApprovalInvalid = rt.contractWriteLocked = true
      rt.checkDispatch = { ...rt.checkDispatch, state: 'denied', reason: drift }
      this.observePlan(plan, this.store.getEffective(plan.sessionId), 'denied', rt.checkDispatch)
      return { denied: drift }
    }
    rt.checkDispatch.state = 'started'
    this.trackToolCall(exec.agent.id, rt, exec.callId, exec.name, exec.arguments, true)
    return true
  }

  pauseIsolation(rt, err, action, callId) {
    if (!(err instanceof IsolationRootError)) throw err
    rt.checkPlanGate = { isolationUnavailable: true }
    // Ordinary checks can already be pending at tool/call. Only the locally
    // blocked call is known not to have started, not other concurrent calls.
    const mapped = callId && rt.contractCheckCallMap.get(callId)
    if (mapped) mapped.isolationBlocked = true
    return { ok: false, action, error: err.message }
  }

  trackToolCall(sessionId, rt, callId, name, rawArgs, dispatched = false) {
    if (name === CONTRACT_TOOL) {
      if (callId) this.bindContractToolCall(sessionId, rt, callId)
      return
    }
    if (!rt?.contractTracker || !rt?.contract) return
    if (callId) {
      if (!rt.contractCallOwners) rt.contractCallOwners = new Map()
      rt.contractCallOwners.set(callId, {
        taskId: rt.contract.taskId,
        generation: rt.contract.generation || 1,
      })
    }
    const tracker = rt.contractTracker
    if ((rt.checkPlanGate || rt.contract.executionPlan || rt.contract.awaitingCheckPlan) && SHELL_TOOLS.has(name) && !dispatched) return
    const cmd = SHELL_TOOLS.has(name) ? extractShellCommand(rawArgs) : null
    if (callId && SHELL_TOOLS.has(name) && typeof cmd === 'string') {
      const parsedArgs = typeof rawArgs === 'string'
        ? (() => { try { return JSON.parse(rawArgs) } catch { return null } })()
        : (rawArgs && typeof rawArgs === 'object' ? rawArgs : null)
      const callWorkdir = typeof (parsedArgs?.workdir || parsedArgs?.cwd || parsedArgs?.workingDirectory) === 'string'
        ? String(parsedArgs.workdir || parsedArgs.cwd || parsedArgs.workingDirectory).trim()
        : ''
      const canonicalDir = (p, base = '') => {
        const abs = base ? resolve(base, p) : resolve(p)
        try { return realpathSync(abs) } catch { return abs }
      }
      const effectiveCallWorkdir = callWorkdir
        ? canonicalDir(callWorkdir, rt.workspaceRoot || '.')
        : (rt.workspaceRoot ? canonicalDir(rt.workspaceRoot) : null)
      const matched = []
      let pipedDisplay = false
      const beforePending = tracker.hasPendingBeforeChecks()
      for (const chk of tracker.checks.values()) {
        if (!chk.command) continue
        if (chk.when === 'before' && chk.status === EVIDENCE_STATUS.PASSED) continue
        if (chk.when === 'after' && beforePending) continue
        if (callWorkdir) {
          const expectedDir = canonicalDir(chk.cwd || '.', rt.workspaceRoot || '.')
          if (!effectiveCallWorkdir || effectiveCallWorkdir !== expectedDir) continue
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
        const expectedRoot = rt.workspaceRoot ? canonicalDir(rt.workspaceRoot) : null
        const regDirOk = !expectedRoot || (Boolean(effectiveCallWorkdir) && effectiveCallWorkdir === expectedRoot)
        if (regDirOk) {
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
      }
      if (matched.length > 0) {
        if (!rt.contractLongCheckStartedAt) rt.contractLongCheckStartedAt = Date.now()
        const startInputDigests = rt.workspaceRoot && (rt.contract.writeTargets || []).length > 0
          ? this.syncReadDigests(rt.workspaceRoot, rt.contract.writeTargets, rt.contract)
          : null
        rt.contractCheckCallMap.set(callId, {
          matched,
          pipedDisplay,
          effectiveCallWorkdir,
          explicitCallWorkdir: Boolean(callWorkdir),
          startInputDigests,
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
      if (!firstTrackedWorkRev.has(rt.contract)) firstTrackedWorkRev.set(rt.contract, rt.contract.workRev)
      rt.contract.workRev += 1
      tracker.invalidateAfterChecks('owner_write')
      rt.contractLastVerifiedDigests = null
      if (rt.contractCheckVerifiedDigests) {
        for (const [cid, chk] of tracker.checks.entries()) {
          if (chk.when !== 'before') rt.contractCheckVerifiedDigests.delete(cid)
        }
        rt.contractCheckVerifiedDigests.delete('__repo_regression__')
      }
      const modPaths = extractModifiedFilePaths(name, rawArgs).map((fp) => normalizeFilePath(fp, rt.workspaceRoot)).filter(Boolean)
      for (const np of modPaths) rt.readFilesInTurn.delete(np)
      if (callId) {
        if (rt.contractPendingWriteCalls.size >= 200) {
          const oldest = rt.contractPendingWriteCalls.keys().next().value
          if (oldest) rt.contractPendingWriteCalls.delete(oldest)
        }
        rt.contractPendingWriteCalls.set(callId, {
          paths: modPaths,
          preDigests: rt.workspaceRoot && modPaths.length > 0 ? this.syncReadDigests(rt.workspaceRoot, modPaths, rt.contract) : null,
          taskId: rt.contract.taskId,
          generation: rt.contract.generation || 1,
        })
      }
      for (const it of tracker.items.values()) {
        if (it.verifyBy !== 'reviewer' && it.deliverAt && modPaths.includes(it.deliverAt)) {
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

  trackToolResult(rt, callId, event, structured, repairCode, isErr) {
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

    if (mapped?.isolationBlocked) repairCode = 'TOOL_NOT_STARTED'
    const tracker = rt.contractTracker
    const plan = rt.contract.executionPlan
    if (plan && callId && rt.checkDispatch?.callId === callId) {
      const dispatch = rt.checkDispatch
      if (dispatch.state === 'denied') {
        dispatch.state = 'not_executed'
        const check = tracker.checks.get(plan.checkId)
        if (check && !tracker.pendingCalls.size && check.status !== EVIDENCE_STATUS.PASSED && check.status !== EVIDENCE_STATUS.FAILED) {
          check.status = EVIDENCE_STATUS.MISSING
          check.reason = dispatch.reason
          check.execCategory = 'tool_not_started'
        }
        this.observePlan(plan, this.store.getEffective(plan.sessionId), 'settled', { ...dispatch, inFlight: tracker.pendingCalls.size })
        return { activeContract: true, belongsToActiveTask: true, notExecuted: true }
      }
      if (dispatch.state === 'started' && mapped) {
        dispatch.state = 'result'
        dispatch.exitCode = structured?.exitCode ?? null
      } else {
        rt.contractApprovalInvalid = true
      }
    }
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
    const isAssertionStatusText = Boolean(
      mapped
      && typeof structured?.exitCode === 'number'
      && !event?.data?.error
      && !hasExplicitCheckEnvBlock
      && /\b(?:assertionerror|assert(?:\.\w+)?|expected\b[^\n]{0,80}\b(?:got|received|actual))\b/i.test(rawMsg)
      && !/\b(?:missing credentials|unauthorized|api[_ ]?key)\b/i.test(rawMsg),
    )
    if (isErr || repairCode) {
      if (!isAssertionStatusText && /\b(?:401|403|unauthorized|missing credentials|api[_ ]?key)\b/i.test(rawMsg)) {
        rt.contractMissingCreds = true
      } else if (!hasExplicitCheckEnvBlock && !isAssertionStatusText && /\b(?:permission denied|eperm|eacces|approval denied|sandbox denied)\b/i.test(rawMsg)) {
        rt.contractPermissionDenied = true
      } else if (/\b(?:429|rate limit|etimedout|econnreset|503)\b/i.test(rawMsg)) {
        rt.contractTransientInfraError = true
      }
    }

    const isBgResult = Boolean(structured && (structured.background || structured.async || structured.kind === 'background' || structured.kind === 'promoted' || (structured.jobId && typeof structured.exitCode !== 'number')))
    if (pendingWrite && (repairCode === 'TOOL_OUTCOME_UNKNOWN' || structured?.outcomeUnknown || isBgResult)) {
      rt.contractUnknownSideEffects = true
    } else if (pendingWrite && !isErr && !repairCode && !structured?.isError && !structured?.sandboxDenied && !structured?.envBlocked) {
      if (rt.workspaceRoot && pendingWrite.paths.length > 0 && pendingWrite.preDigests) {
        const postDigests = this.syncReadDigests(rt.workspaceRoot, pendingWrite.paths, rt.contract)
        for (const it of tracker.items.values()) {
          if (it.verifyBy !== 'reviewer' || !it.deliverAt || !pendingWrite.paths.includes(it.deliverAt)) continue
          if (event?.data?.isError || event?.data?.error || structured?.aborted || structured?.timedOut) continue
          const digest = postDigests[it.deliverAt]
          if (!Object.hasOwn(postDigests, it.deliverAt) || typeof digest !== 'string' || digest === 'ENOENT') continue
          it.deliverAtSatisfied = true
          if (Object.hasOwn(pendingWrite.preDigests, it.deliverAt) && pendingWrite.preDigests[it.deliverAt] !== digest) {
            returnedFiles.get(rt)?.writes.add(it.deliverAt)
          }
        }
        if (!digestsEqual(pendingWrite.preDigests, postDigests)) {
          rt.contractStepHadProgress = true
        }
      } else {
        rt.contractStepHadProgress = true
      }
    }
    if (pendingExecRead && !isErr && !repairCode && !structured?.isError && !structured?.sandboxDenied && !structured?.envBlocked) {
      const diskDigest = rt.workspaceRoot ? this.syncReadDigests(rt.workspaceRoot, [pendingExecRead.path], rt.contract)[pendingExecRead.path] : null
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
    const currentTargetDigests = rt.workspaceRoot && (rt.contract.writeTargets || []).length > 0
      ? this.syncReadDigests(rt.workspaceRoot, rt.contract.writeTargets, rt.contract)
      : null
    const canonResultCwd = (p) => {
      if (!p) return null
      const abs = resolve(rt.workspaceRoot || '.', p)
      try { return realpathSync(abs) } catch { return abs }
    }
    const callCwd = canonResultCwd(mapped.effectiveCallWorkdir)
    const structCwd = canonResultCwd(structured?.cwd)
    const resolvedResultCwd = (mapped.explicitCallWorkdir && callCwd && structCwd && callCwd !== structCwd)
      ? null
      : (structCwd || callCwd || null)
    const passedCheckIds = []
    for (const entry of (mapped.matched || [])) {
      const targetBefore = entry.checkId === '__repo_regression__' ? tracker.regression : tracker.checks.get(entry.checkId)
      const prevStatus = targetBefore?.status || null
      const prevWorkRev = targetBefore?.workRev ?? null
      const prevOutputDigest = targetBefore?.outputDigest || null
      const prevArtifactDigest = targetBefore?.artifactDigest || null
      const prevMatchedCount = Array.isArray(targetBefore?.matchedSubcommands) ? targetBefore.matchedSubcommands.length : 0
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
        startInputDigests: mapped.startInputDigests || null,
        inputDigests: currentTargetDigests,
        cwd: resolvedResultCwd,
        callCwd,
        reportedCwd: structCwd,
        explicitCallWorkdir: Boolean(mapped.explicitCallWorkdir),
        requireTrustedCwd: true,
        strictMode: Boolean(this.controller?.isStrictAgent?.(this.controller?._agents?.get?.(rt.contract.sessionId || event?.sessionId || ''))),
        workspaceRoot: rt.workspaceRoot || '',
      })
      if (res?.inputDrift) {
        tracker.invalidateAfterChecks('external_file_modified')
        tracker.userEditConflict = true
      }
      if (res && !res.ignored) {
        const eff = this.store.getEffective(rt.contract.sessionId || event?.sessionId || '')
        this.controller._recordObservation(rt.contract.sessionId || event?.sessionId || '', eff, {
          kind: 'contract_check_result',
          callId, generation: rt.contract.generation,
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
        passedCheckIds.push(entry.checkId)
        const targetAfter = entry.checkId === '__repo_regression__' ? tracker.regression : tracker.checks.get(entry.checkId)
        const isIdenticalRepeatPass = (
          prevStatus === EVIDENCE_STATUS.PASSED
          && prevWorkRev === (targetAfter?.workRev ?? rt.contract.workRev)
          && prevOutputDigest === (targetAfter?.outputDigest || null)
          && prevArtifactDigest === (targetAfter?.artifactDigest || null)
        )
        if (!isIdenticalRepeatPass) {
          rt.contractStepHadProgress = true
        }
      } else if (res?.execCategory === 'background_running') {
        const bgKey = structured?.jobId ? `${entry.checkId}:${structured.jobId}` : `${entry.checkId}:${callId || 'bg'}`
        rt.contractBackgroundChecks?.add(bgKey)
      }
      if (res?.status === EVIDENCE_STATUS.MISSING && res?.reason === 'partial_subcommands_only') {
        const targetAfter = entry.checkId === '__repo_regression__' ? tracker.regression : tracker.checks.get(entry.checkId)
        if ((targetAfter?.matchedSubcommands?.length || 0) > prevMatchedCount) {
          rt.contractStepHadProgress = true
        }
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
    if (passedCheckIds.length > 0 && rt.workspaceRoot) {
      const snapDigests = mapped.startInputDigests || currentTargetDigests || this.syncReadDigests(rt.workspaceRoot, rt.contract.writeTargets || [], rt.contract)
      rt.contractLastVerifiedDigests = snapDigests
      for (const cid of passedCheckIds) {
        rt.contractCheckVerifiedDigests?.set(cid, snapDigests)
      }
    }
    return { activeContract: true, belongsToActiveTask: true }
  }

  async persistState(sessionId, rt, extra = {}) {
    if (rt?.guardStop) return false
    if (!this.contracts || !rt?.contract || !rt?.contractTracker) return true
    return this.contracts.saveSession(sessionId, this.stateRecord(rt, extra))
  }

  /**
   * Pure read-only pre-check deciding whether an approved review may hand the
   * turn back to the host via `exec.concludeTurn()`. Never writes `done/verified`
   * and never calls `runTurnStopping`; the host's natural `agent/turn-stopping`
   * re-validates and commits. Any uncertainty returns a reason (no conclusion).
   */
  async evaluateReviewTurnConclusion({ agent, exec, rt, sessionId, contract, window }) {
    if (typeof exec?.concludeTurn !== 'function') return { ok: false, reason: 'host_conclude_unsupported' }
    const effective = this.store.getEffective(sessionId)
    if ((effective?.contractMode || 'off') !== 'on') return { ok: false, reason: 'contract_mode_not_on' }
    const live = () => !exec?.signal?.aborted && !rt.contractCancelled && this.reviewCurrent(agent, rt, window)
      && rt.contract === contract && window.approval === rt.contractLatestReview
      && rt.contractLatestReview?.verdict === 'approved'
      && rt.contractLatestReview.contractRev === contract.contractRev && rt.contractLatestReview.workRev === contract.workRev
    if (!live()) return { ok: false, reason: 'review_not_current' }
    if (Array.isArray(agent?.inbox?.nextStep) && agent.inbox.nextStep.length > 0) return { ok: false, reason: 'pending_input' }
    if (rt.contractPendingActionId) return { ok: false, reason: 'pending_action' }
    const tracker = rt.contractTracker
    if (!tracker) return { ok: false, reason: 'no_tracker' }
    const activeWriters = this.workers.countRunning(sessionId)
      + (this.controller._hasUnmanagedRunningSubagent?.(sessionId, rt) ? 1 : 0)
    if (activeWriters > 0) return { ok: false, reason: 'active_workers' }
    if (rt.contractUnknownSideEffects || (rt.contractBackgroundChecks?.size || 0) > 0) return { ok: false, reason: 'unknown_side_effects' }
    if ((rt.verifyPendingCalls?.size || 0) > 0 || (rt.contractPendingWriteCalls?.size || 0) > 0) return { ok: false, reason: 'in_flight' }
    // The review call must be the ONLY tool call in its batch.
    const calls = rt.currentStepToolCalls instanceof Map ? [...rt.currentStepToolCalls.values()] : []
    if (calls.length !== 1 || calls[0] !== CONTRACT_TOOL) return { ok: false, reason: 'sibling_tool_calls' }
    if (rt.visibleDeliveryWorkRev !== contract.workRev) return { ok: false, reason: 'no_visible_delivery' }
    let summary = tracker.summarize({ latestReview: rt.contractLatestReview, contractRev: contract.contractRev, workRev: contract.workRev })
    if (summary.inFlightCount > 0) return { ok: false, reason: 'in_flight' }
    if (!sameReviewFiles(window.files, captureReviewFiles(rt.workspaceRoot, contract))) return { ok: false, reason: 'review_evidence_changed' }
    if ((contract.writeTargets || []).length > 0 && rt.workspaceRoot) {
      const digests = await checkInputDigests(rt.workspaceRoot, contract)
      if (!live()) return { ok: false, reason: 'review_not_current' }
      if (!digests.ok) return { ok: false, reason: 'input_unconfirmed' }
      const passed = [
        ...[...tracker.checks.values()].filter((c) => c.when !== 'before' && c.status === EVIDENCE_STATUS.PASSED),
        ...(tracker.regression?.status === EVIDENCE_STATUS.PASSED ? [tracker.regression] : []),
      ]
      for (const c of passed) {
        const expected = rt.contractCheckVerifiedDigests?.get(c.id) || rt.contractLastVerifiedDigests
        if (expected && !digestsEqual(expected, digests.digests)) return { ok: false, reason: 'external_file_modified' }
      }
    }
    const modFiles = [...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || [])]
    const cov = analyzePlanCoverage(contract.writeTargets, modFiles, rt.workspaceRoot)
    const oobFiles = this.controller._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
    const current = await scanFilesystemArtifactDigests(rt.workspaceRoot)
    if (!live()) return { ok: false, reason: 'review_not_current' }
    const artifactVerdict = evaluateRequestedDeliverables({
      requested: contract.requestedArtifacts, baseline: contract.artifactBaseline, current, plan: contract.executionPlan,
    })
    if (artifactVerdict.state !== 'satisfied') return { ok: false, reason: 'artifact_unsatisfied' }
    const boundsViolation = oobFiles.length > 0 || artifactVerdict.reasons.includes('untracked_test_artifacts')
    const testAudit = detectTouchedTestFiles(modFiles, contract.writeTargets, rt.workspaceRoot)
    const risksEval = evaluateContractRisks({
      outOfBounds: boundsViolation,
      suspiciousTestWeakening: testAudit.undeclaredTestFiles.length > 0,
      userEditConflict: tracker.userEditConflict,
    })
    const spin = evaluateContractSpin({ stepsWithoutProgress: rt.contractStepsWithoutProgress || 0 })
    const reviewerRoute = effective.reviewer || null
    const reviewerAvail = reviewerRoute ? validateRouteAvailable(this.llm, reviewerRoute) : { ok: false }
    summary = tracker.summarize({ latestReview: rt.contractLatestReview, contractRev: contract.contractRev, workRev: contract.workRev })
    const decision = decide({
      owner: contract.owner,
      checks: [...tracker.checks.values()],
      itemStates: summary.itemStates,
      regressionStatus: summary.regressionStatus,
      hasRegressionCommand: Boolean(tracker.regression?.command),
      inFlightCalls: summary.inFlightCount,
      unknownSideEffects: false,
      userEditConflict: tracker.userEditConflict,
      cancelled: false,
      reviewFailure: window?.failure,
      approvalInvalid: rt.contractApprovalInvalid || rt.checkPlanGate?.isolationUnavailable,
      singleUsePlanConsumed: !!contract.executionPlan && rt.checkDispatch?.state === 'result',
      permissionDenied: rt.contractPermissionDenied,
      missingCredentials: rt.contractMissingCreds,
      envBlocked: (summary.envBlockedCheckIds?.length || 0) > 0 || Boolean(summary.regressionEnvBlocked),
      regressionEnvBlocked: Boolean(summary.regressionEnvBlocked),
      transientInfraError: rt.contractTransientInfraError,
      outOfBounds: boundsViolation,
      artifactVerdict,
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
      existingReviewCap: this.controller.maxFinalReviewRounds,
    })
    if (decision?.action !== 'deliver_done') return { ok: false, reason: `decision_${decision?.action || 'unknown'}` }
    if (!live()) return { ok: false, reason: 'review_not_current' }
    return { ok: true }
  }

  stateRecord(rt, extra) {
    const summary = rt.contractTracker.summarize({
      latestReview: rt.contractLatestReview,
      contractRev: rt.contract.contractRev,
      workRev: rt.contract.workRev,
    })
    const scopeNote = buildEvidenceScopeNote(rt.contract, rt.contractTracker)
    return {
      taskId: rt.contract.taskId,
      generation: rt.contract.generation,
      contractRev: rt.contract.contractRev,
      workRev: rt.contract.workRev,
      owner: rt.contract.owner,
      workStatus: extra.workStatus || 'running',
      verificationStatus: extra.verificationStatus || 'partial',
      artifactVerdict: extra.artifactVerdict,
      ...(scopeNote ? { scopeNote } : {}),
      items: summary.itemStates,
      checks: [...rt.contractTracker.checks.values()].map((c) => ({
        id: c.id, status: c.status, when: c.when, command: c.command, inFlight: summary.inFlightCount,
        ...(rt.contract.awaitingCheckPlan ? { awaitingCheckPlan: true } : {}),
        ...(rt.contract.executionPlan?.checkId === c.id ? {
          executionPlan: rt.contract.executionPlan, dispatch: rt.checkDispatch ? { ...rt.checkDispatch } : null,
        } : {}),
      })),
      latestReview: rt.contractLatestReview || null,
      riskIds: extra.riskIds || [],
      remainingActions: rt.contractQuotas,
      dedupedFailures: rt.contractDedupedFailures,
      ...(extra.pendingActionId !== undefined ? { pendingActionId: extra.pendingActionId } : {}),
      outcome: extra.outcome || null,
    }
  }

  async runTurnStopping(agent, effective, state, rt, signal = null) {
    const sessionId = agent.id
    const tracker = rt.contractTracker
    const contract = rt.contract
    const stopped = () => rt.guardStop || this.controller._inactiveAgent(agent)
    if (!tracker || !contract || stopped()) return false
    // Close any unanswered window before the first await. A later dispatch
    // gets its own token even if no revision counters have changed.
    rt.contractAwaitingReview = false
    const window = reviewWindows.get(contract)
    const { userTurnSeq, configGen } = rt
    if (window?.saving) await window.saving
    if (rt.contract !== contract || rt.contractTracker !== tracker) return false
    const confirmDelivery = this.controller._trackDelivery?.(sessionId, rt, signal)
    if (signal?.aborted) rt.contractCancelled = true

    // Check external/equal-length tampering against EVERY passed after check's own verified digests (including __repo_regression__)
    const passedChecksForDigest = [
      ...[...tracker.checks.values()].filter((c) => c.when !== 'before' && c.status === EVIDENCE_STATUS.PASSED),
      ...(tracker.regression?.status === EVIDENCE_STATUS.PASSED ? [tracker.regression] : []),
    ]
    const hasPerCheckDigests = passedChecksForDigest.some((c) => rt.contractCheckVerifiedDigests?.has(c.id))
    if (!rt.contractCancelled && rt.workspaceRoot && (passedChecksForDigest.length > 0 || hasPerCheckDigests || rt.contractLastVerifiedDigests) && (contract.writeTargets || []).length > 0) {
      const current = await checkInputDigests(rt.workspaceRoot, contract)
      if (stopped()) return false
      if (signal?.aborted) {
        rt.contractCancelled = true
      } else if (!current.ok) {
        tracker.invalidateAfterChecks('input_unconfirmed')
      } else {
        let mismatch = false
        for (const c of passedChecksForDigest) {
          const expected = rt.contractCheckVerifiedDigests?.get(c.id) || rt.contractLastVerifiedDigests
          if (expected && !digestsEqual(expected, current.digests)) {
            mismatch = true
            break
          }
        }
        if (!mismatch && passedChecksForDigest.length === 0 && rt.contractLastVerifiedDigests && !digestsEqual(rt.contractLastVerifiedDigests, current.digests)) {
          mismatch = true
        }
        if (mismatch) {
          tracker.invalidateAfterChecks('external_file_modified')
          tracker.userEditConflict = true
        }
      }
    }

    let summary = tracker.summarize({
      latestReview: rt.contractLatestReview,
      contractRev: contract.contractRev,
      workRev: contract.workRev,
    })
    const ledger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
    if (stopped()) return false
    const finishPause = (delivery = null) => {
      // A guard may have fired inside _atomicWrite, or this Agent may
      // already have been replaced. Do not reset the next owner's phase.
      if (stopped()) return false
      this.controller._finalizeTurn(state, rt, delivery)
      commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }
    const pendingMeta = rt.contractPendingAction
    const activePendingId = rt.contractPendingActionId
      || (ledger && ledger.taskId === contract.taskId && ledger.generation === contract.generation ? ledger.pendingActionId : null)
    if (activePendingId && state.phase === 'planning' && !rt.plannerSelfExecuting && pendingMeta?.action === 'executor_escalate' && pendingMeta.actionId === activePendingId) {
      if (signal?.aborted || rt.contractCancelled || summary.inFlightCount > 0) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['executor_escalated', summary.inFlightCount > 0 ? 'pending_action_in_flight' : 'cancelled'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        return finishPause()
      }
      if (this.contracts) {
        const settled = await this.contracts.settleAction(sessionId, activePendingId)
        if (stopped()) return false
        if (!settled?.ok) {
          await this.persistState(sessionId, rt, {
            workStatus: 'paused',
            verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
            riskIds: ['pending_action_settle_failed', settled?.error || 'settle_failed'],
            pendingActionId: activePendingId,
            outcome: 'pause',
          })
          return finishPause()
        }
        if (settled.record?.remainingActions) {
          rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...settled.record.remainingActions }
        }
        if (Array.isArray(settled.record?.dedupedFailures)) {
          rt.contractDedupedFailures = [...settled.record.dedupedFailures]
        }
      }
      rt.contractPendingActionId = null
      rt.contractPendingAction = null
      rt.contractEscalation = null
      rt.contractWriteLocked = false
      await this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['executor_escalated', pendingMeta.reasonCode || 'escalated_pause'].filter(Boolean),
        outcome: 'escalated_pause',
      })
      return finishPause()
    }
    if (activePendingId) {
      if (summary.inFlightCount > 0) {
        const notify = confirmDelivery?.pause(activePendingId, ledger)
        const saved = await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['pending_action_in_flight'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        return finishPause(notify?.(saved))
      }
      const hasMatchingResult = Boolean(
        pendingMeta
        && pendingMeta.actionId === activePendingId
        && pendingMeta.observedMatchingResult === true,
      )
      if (!hasMatchingResult) {
        const notify = confirmDelivery?.pause(activePendingId, ledger)
        const saved = await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['pending_action_unconfirmed'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        return finishPause(notify?.(saved))
      }
      if (this.contracts) {
        const settled = await this.contracts.settleAction(sessionId, activePendingId)
        if (stopped()) return false
        if (!settled?.ok) {
          const notify = settled?.ok === false && settled.error === 'persist_failed' && !settled.conflict
            ? confirmDelivery?.pause(activePendingId, ledger) : null
          const saved = await this.persistState(sessionId, rt, {
            workStatus: 'paused',
            verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
            riskIds: ['pending_action_settle_failed', settled?.error || 'settle_failed'],
            pendingActionId: activePendingId,
            outcome: 'pause',
          })
          return finishPause(notify?.(saved))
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
      await this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['contract_mode_disabled'],
        outcome: 'pause',
      })
      return finishPause()
    }

    const modFiles = [...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || [])]
    const cov = analyzePlanCoverage(contract.writeTargets, modFiles, rt.workspaceRoot)
    const oobFiles = this.controller._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
    const current = await scanFilesystemArtifactDigests(rt.workspaceRoot)
    if (rt.contract !== contract || rt.contractTracker !== tracker || reviewWindows.get(contract) !== window) return false
    const artifactVerdict = evaluateRequestedDeliverables({
      requested: contract.requestedArtifacts, baseline: contract.artifactBaseline, current, plan: contract.executionPlan,
    })
    const boundsViolation = oobFiles.length > 0 || artifactVerdict.reasons.includes('untracked_test_artifacts')
    this.controller._recordObservation(sessionId, effective, {
      kind: 'contract_artifact_verdict', taskId: contract.taskId, generation: contract.generation,
      contractRev: contract.contractRev, workRev: contract.workRev, ...artifactVerdict,
    })
    const testAudit = detectTouchedTestFiles(modFiles, contract.writeTargets, rt.workspaceRoot)
    const risksEval = evaluateContractRisks({
      outOfBounds: boundsViolation,
      suspiciousTestWeakening: testAudit.undeclaredTestFiles.length > 0,
      userEditConflict: tracker.userEditConflict,
    })
    const spin = evaluateContractSpin({ stepsWithoutProgress: rt.contractStepsWithoutProgress || 0 })

    const reviewerRoute = effective.reviewer || null
    const reviewerAvail = reviewerRoute ? validateRouteAvailable(this.llm, reviewerRoute) : { ok: false }
    const approvalCurrent = () => !signal?.aborted && this.reviewCurrent(agent, rt, window)
      && window.approval === rt.contractLatestReview && rt.contractLatestReview?.verdict === 'approved'
      && rt.contractLatestReview.contractRev === contract.contractRev && rt.contractLatestReview.workRev === contract.workRev
      && sameReviewFiles(window.files, captureReviewFiles(rt.workspaceRoot, contract))
    let reviewFailure = window?.failure
    if ((window?.approval || rt.contractLatestReview?.verdict === 'approved') && !approvalCurrent()) {
      rt.contractLatestReview = null
      reviewFailure = 'review_evidence_changed'
    }
    const approved = rt.contractLatestReview?.verdict === 'approved'
    if (approved) {
      summary = tracker.summarize({ latestReview: rt.contractLatestReview, contractRev: contract.contractRev, workRev: contract.workRev })
    }
    const snapshot = {
      owner: contract.owner,
      checks: [...tracker.checks.values()],
      itemStates: summary.itemStates,
      regressionStatus: summary.regressionStatus,
      hasRegressionCommand: Boolean(tracker.regression?.command),
      inFlightCalls: summary.inFlightCount,
      unknownSideEffects: Boolean(rt.contractUnknownSideEffects || (rt.contractBackgroundChecks?.size || 0) > 0),
      userEditConflict: tracker.userEditConflict,
      cancelled: rt.contractCancelled || signal?.aborted,
      reviewFailure,
      approvalInvalid: rt.contractApprovalInvalid || rt.checkPlanGate?.isolationUnavailable,
      singleUsePlanConsumed: !!contract.executionPlan && rt.checkDispatch?.state === 'result',
      permissionDenied: rt.contractPermissionDenied,
      missingCredentials: rt.contractMissingCreds,
      envBlocked: (summary.envBlockedCheckIds?.length || 0) > 0 || Boolean(summary.regressionEnvBlocked),
      regressionEnvBlocked: Boolean(summary.regressionEnvBlocked),
      transientInfraError: rt.contractTransientInfraError,
      outOfBounds: boundsViolation,
      artifactVerdict,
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
      existingReviewCap: this.controller.maxFinalReviewRounds,
    }

    let decision = decide(snapshot)
    let files
    const returned = returnedFiles.get(rt)
    if (decision.action === 'final_review' || (returned && decision.action === 'deliver_done' && !approved)) {
      files = captureReviewFiles(rt.workspaceRoot, contract)
      if (files !== null && files?.ok !== true) {
        decision = decide({ ...snapshot, reviewFailure: 'review_evidence_unconfirmed' })
      } else if (returned && (!reviewFilesReworked(returned.files, files, returned.writes) || decision.action !== 'final_review')) {
        // Carrying an old deliverAt flag, changing the scope, or rewriting
        // identical bytes does not resolve a returned file review.
        decision = decide({ ...snapshot, reviewFailure: 'review_rework_unconfirmed' })
      }
    }
    if (rt.checkPlanGate?.isolationUnavailable) decision.reasonCodes.push('isolation_root_unavailable', 'contract_not_executed')
    if (artifactVerdict.state !== 'satisfied') decision.reasonCodes.push(...artifactVerdict.reasons)
    if (contract.executionPlan && rt.checkDispatch?.state === 'not_executed') {
      decision.reasonCodes.push('contract_not_executed', rt.checkDispatch.reason)
    }
    this.controller._recordObservation(sessionId, effective, {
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
      await this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: [...decision.reasonCodes, 'action_not_dispatchable'],
        outcome: 'pause',
      })
      return finishPause()
    }
    const checkShellReady = () => this.#hasCheckShell(agent, contract.owner, Boolean(contract.executionPlan || contract.awaitingCheckPlan))
    if (decision.deductKey && isExecutionAction) {
      const execAuth = this.canDispatchExecutionAction(agent, effective, state, rt, contract)
      if (!execAuth.ok || !checkShellReady()) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: [...decision.reasonCodes, execAuth.ok ? 'shell_unavailable' : execAuth.reason],
          outcome: 'pause',
        })
        return finishPause()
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
      if (signal?.aborted || stopped()) return false
      if (rt.contract !== preDispatch.contractRef) return false
      if ((rt.configGen || 0) !== preDispatch.configGen) return false
      if ((rt.userTurnSeq || 0) !== preDispatch.turnSeq) return false
      const curEff = this.store.getEffective(sessionId)
      const curSt = this.store.getSession(sessionId)
      if (!curSt || !this.controller.isReady(curEff) || (curEff.contractMode || 'off') !== 'on') return false
      if (isExecutionAction) {
        return this.canDispatchExecutionAction(agent, curEff, curSt, rt, contract).ok
      }
      if (decision.action === 'planner_adjudicate') {
        return curSt.phase === 'executing' || Boolean(rt.plannerSelfExecuting)
      }
      return true
    }
    const rollbackPreemptedDispatch = async (actionIdToAbort, { reason = 'handback_preempted', preempted = true } = {}) => {
      if (stopped()) return false
      if (this.contracts && actionIdToAbort) {
        const aborted = await this.contracts.abortUnstartedAction(sessionId, {
          taskId: preDispatch.taskId,
          generation: preDispatch.generation,
          actionId: actionIdToAbort,
          remainingActions: preDispatch.remainingActions,
          dedupedFailures: preDispatch.dedupedFailures,
          reason,
        })
        if (stopped()) return false
        if (!aborted?.ok) {
          const committed = await this.contracts.readCommitted(sessionId).catch(() => this.contracts.getCached(sessionId))
          if (stopped()) return false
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
            this.controller._finalizeTurn(state, rt)
            commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
            rt.plannerSelfExecuting = false
            state.updatedAt = Date.now()
            this.controller._trySelectModel(agent, effective.planner)
            this.controller.syncSessionPhaseTools?.(sessionId, agent)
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
        this.controller._finalizeTurn(state, rt)
        commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
        this.controller.syncSessionPhaseTools?.(sessionId, agent)
        this.store.scheduleSave()
      }
      return false
    }

    const commitAndCheckDispatch = async (patch, prevWave = null) => {
      let persisted = false
      let persistErr = null
      try {
        const saved = await this.persistState(sessionId, rt, patch)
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
      if (stopped()) return false
      if (!beg.ok) {
        const cached = this.contracts.getCached(sessionId)
        if (cached?.remainingActions) {
          rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...cached.remainingActions }
        }
        if (Array.isArray(cached?.dedupedFailures)) {
          rt.contractDedupedFailures = [...cached.dedupedFailures]
        }
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: [...decision.reasonCodes, beg.error || 'ledger_begin_failed'],
          outcome: 'pause',
        }).catch(() => false)
        return finishPause()
      }
      if (!isDispatchStillValid()) {
        return rollbackPreemptedDispatch(actionId, { reason: 'handback_preempted', preempted: true })
      }
      if (isExecutionAction && !checkShellReady()) {
        return rollbackPreemptedDispatch(actionId, { reason: 'shell_unavailable', preempted: false })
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

    if (isExecutionAction) {
      const prevWave = rt.contractWave
      rt.contractWave += 1
      const targetChecks = [...tracker.checks.values()].filter((c) => targetEvidenceIds.includes(c.id))
      if (targetEvidenceIds.includes('__repo_regression__') && tracker.regression) {
        targetChecks.push(tracker.regression)
      }
      const committed = await commitAndCheckDispatch(
        { workStatus: 'running', verificationStatus: 'pending', ...(pendingActionId ? { pendingActionId } : {}) },
        prevWave,
      )
      if (!committed.ok) return committed.result
      const preempted = !isDispatchStillValid()
      if (preempted || !checkShellReady()) {
        rt.contractWave = prevWave
        return rollbackPreemptedDispatch(pendingActionId, { reason: preempted ? 'handback_preempted' : 'shell_unavailable', preempted })
      }
      if (decision.action === 'infra_recover') {
        const cmdLines = targetChecks.map((c) => `- ${c.id}: \`${c.command || '(bind first)'}\``).join('\n')
        rt.contractTransientInfraError = false
        agent.steer(this.freezeContractNotice(`[orchestrator: contract infra_recover] Retry check(s) after transient infrastructure error (keep same owner=${contract.owner}):\n${cmdLines}`))
        return true
      }
      const cmdLines = targetChecks.map((c) => {
        const rawCmd = c.command || '(bind first)'
        const shortCmd = rawCmd.length > 160 ? `${rawCmd.slice(0, 157)}...` : rawCmd
        return `- ${c.id} (${c.status}${c.reason ? `: ${c.reason}` : ''}): \`${shortCmd}\``
      }).join('\n')
      const verb = decision.action === 'executor_supplement_checks'
        ? 'Run each missing/stale check separately (do NOT combine checks)'
        : 'Fix failing check(s) and re-run each check separately'
      this.controller._recordObservation(sessionId, effective, {
        kind: 'contract_supplement_steer',
        action: decision.action,
        workRev: contract.workRev,
        checkCount: targetChecks.length,
        checkCategories: targetChecks.map((c) => (c.id === '__repo_regression__' ? 'regression' : (c.when || 'after'))),
        billedInput: rt.lastBilledInput || 0,
      })
      if (decision.action === 'executor_local_fix') {
        rt.hadContractLocalFixInTurn = true
      }
      agent.steer?.(this.freezeContractNotice(`[orchestrator: contract ${decision.action}] ${verb} (keep same owner=${contract.owner}, do NOT handback unless blocked):\n${cmdLines}`))
      return true
    }

    if (decision.action === 'planner_adjudicate') {
      const committed = await commitAndCheckDispatch(
        { workStatus: 'waiting', verificationStatus: 'failed', ...(pendingActionId ? { pendingActionId } : {}) },
        null,
      )
      if (!committed.ok) return committed.result
      if (stopped()) return false
      rt.hadContractLocalFixInTurn = true
      this.controller._trySelectModel(agent, effective.planner)
      commitPhaseTransition(state, 'planning')
      rt.plannerSelfExecuting = false
      rt.contractAdjudicationDone = true
      agent.steer?.(this.freezeContractNotice(`[orchestrator: contract adjudicate] Persistent failure on (${decision.evidenceIds.join(', ')}). Provide a targeted technical ruling and re-submit or instruct the Executor.`))
      return true
    }

    if (decision.action === 'final_review') {
      const useDedicated = Boolean(reviewerRoute && reviewerAvail.ok)
      const targetRoute = useDedicated ? reviewerRoute : effective.planner
      const phase = state.phase
      const reviewCurrent = () => isDispatchStillValid() && !rt.contractCancelled
        && rt.userTurnSeq === userTurnSeq && rt.configGen === configGen && reviewWindows.get(contract) === window
        && this.runtime.get(sessionId) === rt && this.store.getSession(sessionId) === state && state.phase === phase
        && rt.contract === contract && rt.contractTracker === tracker
        && contract.taskId === preDispatch.taskId && (contract.generation || 1) === preDispatch.generation
        && contract.contractRev === snapshot.contractRev && contract.workRev === snapshot.workRev
      const pauseReview = async (reason) => {
        if (!reviewCurrent()) return false
        await this.persistState(sessionId, rt, {
          artifactVerdict,
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: [...decision.reasonCodes, reason],
          outcome: 'pause_awaiting_reviewer',
        }).catch(() => false)
        if (!reviewCurrent()) return false
        this.controller._finalizeTurn(state, rt)
        commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
        this.controller.syncSessionPhaseTools?.(sessionId, agent)
        this.store.scheduleSave()
        return false
      }

      // A failed switch leaves the previous model in place. Never give it review authority.
      if (!reviewCurrent()) return false
      if (!this.contracts) return pauseReview('final_review_persist_failed')
      if (typeof agent.steer !== 'function') return pauseReview('final_review_steer_unavailable')
      if (this.controller._trySelectModel(agent, targetRoute)?.ok !== true) return pauseReview('final_review_route_failed')
      if (!reviewCurrent()) return false
      const saved = await this.persistState(sessionId, rt, { workStatus: 'reviewing', verificationStatus: 'pending_review' }).catch(() => false)
      if (!reviewCurrent()) return false
      if (saved !== true) return pauseReview('final_review_persist_failed')
      if (typeof agent.steer !== 'function') return pauseReview('final_review_steer_unavailable')
      if (!sameReviewFiles(files, captureReviewFiles(rt.workspaceRoot, contract))) return pauseReview('review_evidence_changed')
      const reviewItemIds = summary.itemStates.filter((i) => i.status === 'review_pending').map((i) => i.id)
      const reviewItemsNote = reviewItemIds.length > 0 ? ` Reviewer-verified item(s): ${reviewItemIds.join(', ')}.` : ''
      try {
        const sent = await agent.steer(this.freezeContractNotice(`[orchestrator: contract final_review] Verified ${summary.verifiedCount}/${summary.totalItems}.${reviewItemsNote} Read-only review required for taskId=${contract.taskId}, contractRev=${contract.contractRev}, workRev=${contract.workRev}. Call ${CONTRACT_TOOL}({ action: "review", ... }).`))
        if (sent === false) return pauseReview('final_review_steer_failed')
      } catch {
        return pauseReview('final_review_steer_failed')
      }
      if (!reviewCurrent()) return false
      commitPhaseTransition(state, useDedicated ? 'reviewing' : 'planning')
      rt.plannerSelfExecuting = false
      this.controller.syncSessionPhaseTools?.(sessionId, agent)
      reviewWindows.set(contract, {
        token: Symbol(), files, signal, phase: state.phase, turn: userTurnSeq, config: configGen,
        taskId: contract.taskId, generation: contract.generation, contractRev: contract.contractRev, workRev: contract.workRev,
        provider: targetRoute.provider, model: targetRoute.model,
      })
      rt.contractAwaitingReview = true
      rt.reviewRoundsInTurn = (rt.reviewRoundsInTurn || 0) + 1
      return true
    }

    // Cleanup belongs to the tracker, not the delivery witness. A non-review
    // contract may be copied during save. Clean up that same revision, but
    // leave trackDelivery's stricter object-identity check intact.
    const ownsSettlement = () => {
      const live = rt.contract
      if (stopped() || !live || this.runtime.get(sessionId) !== rt || rt.contractTracker !== tracker
          || rt.contractAwaitingReview || reviewWindows.get(live) !== window) return false
      return live === contract || (!window && live.taskId === contract.taskId && live.generation === contract.generation
        && live.contractRev === contract.contractRev && live.workRev === contract.workRev)
    }
    const done = decision.action === 'deliver_done'
    const partial = decision.action === 'settle_partial'
    let notify = null
    if (this.contracts && rt.contract === contract && rt.contractTracker === tracker) {
      if (done) notify = confirmDelivery?.done
      else if (partial) notify = confirmDelivery?.partial(artifactVerdict)
    }
    let saved = await this.persistState(sessionId, rt, done ? {
      artifactVerdict,
      workStatus: 'done',
      verificationStatus: 'verified',
      outcome: 'verified',
    } : {
      artifactVerdict,
      workStatus: 'paused',
      verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
      riskIds: decision.reasonCodes,
      outcome: decision.action,
    }).catch(err => {
      if (!done && !partial && !window) throw err
      return false
    })
    if (!ownsSettlement()) return false
    // Both complete and partial settlements may credit a review. Revalidate
    // after the write and recompute without that credit if it expired.
    if ((done || partial) && approved && (saved !== true || !approvalCurrent())) {
      rt.contractLatestReview = null
      await this.persistState(sessionId, rt, { artifactVerdict, workStatus: 'paused',
        verificationStatus: tracker.summarize({ contractRev: contract.contractRev, workRev: contract.workRev }).verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: [saved === true ? 'review_evidence_changed' : 'review_persist_failed'], outcome: 'pause' }).catch(() => false)
      if (!ownsSettlement()) return false
      saved = false
    }
    if (done || partial) rt.contractOutcomeInTurn = done && saved === true ? 'verified' : 'unverified'
    this.controller._finalizeTurn(state, rt, notify?.(saved))
    commitPhaseTransition(state, 'planning', { resetExecutorSteps: true })
    state.updatedAt = Date.now()
    this.controller._trySelectModel(agent, effective.planner)
    this.controller.syncSessionPhaseTools?.(sessionId, agent)
    this.store.scheduleSave()
    return false
  }

  canDispatchExecutionAction(agent, effective, state, rt, contract) {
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

  async inspectReconcile(sessionId, { agent = null } = {}) {
    return inspectContractReconcileState({
      sessionId,
      agent,
      contracts: this.contracts,
      runtime: this.runtime,
      store: this.store,
      agents: this._agents,
      workers: this.workers,
    })
  }

  async reconcilePendingAction(sessionId, { mode, taskId, generation, actionId, agent = null, reason = 'user_abandoned' } = {}) {
    return executeReconcilePendingAction({
      sessionId,
      mode,
      taskId,
      generation,
      actionId,
      agent,
      reason,
      contracts: this.contracts,
      controller: this.controller,
      store: this.store,
      inspectReconcile: (sid, opts) => this.inspectReconcile(sid, opts),
      defaultQuotas: DEFAULT_CONTRACT_QUOTAS,
    })
  }

  async askCheckApproval(contract, owner, route, planText, exec, rt, scopeOnly = false, ownsAttempt = () => true) {
    const gate = rt.checkPlanGate
    const userQuestions = this.controller.getUserQuestions()
    if (typeof userQuestions?.ask !== 'function') return 'Plan approval is enabled but no user-question provider is available.'
    try {
      const answer = await userQuestions.ask({
        questions: [buildContractApprovalQuestion(contract, owner, route, planText, scopeOnly)],
        agent: exec.agent, signal: exec.signal,
      })
      const items = (answer?.answers || []).filter(a => a.id === CONTRACT_APPROVAL_QUESTION_ID)
      const item = items.length === 1 ? items[0] : undefined
      if (item?.selected?.length !== 1 || item.selected[0] !== CONTRACT_APPROVE_LABEL || item.custom !== undefined) {
        return 'User chose to keep planning.'
      }
      return null
    } catch (err) {
      if (err?.code === 'ASK_CANCELLED' && ownsAttempt() && rt.checkPlanGate === gate && (!gate || this.runtime.get(exec.agent.id) === rt)) {
        rt.contractCancelled = true
        exec.concludeTurn?.()
        return 'Cancelled by user'
      }
      return 'Plan approval unavailable.'
    }
  }

  // Both writes are conditional: never adopt a replacement ledger as our
  // starting point, or undo an intervening commit (even on the same revision).
  async stageCheckState(sessionId, before, staged, extra = {}) {
    const store = this.contracts
    if (!store) return async () => {}
    if (typeof store.saveSessionIfCurrent !== 'function') return null
    const candidate = this.stateRecord(staged, extra)
    const committed = await store.saveSessionIfCurrent(sessionId, before, candidate).catch(() => false)
    if (!committed || this.contracts !== store) return null
    return async () => {
      if (this.contracts !== store) return
      const restore = before ?? { ...candidate, workStatus: 'paused', verificationStatus: 'unverified',
        riskIds: ['check_binding_expired'], outcome: 'pause' }
      await store.saveSessionIfCurrent(sessionId, committed, restore).catch(() => false)
    }
  }

  async bindCheckPlan(candidate, exec, rt, effective) {
    const previous = rt.contract
    const gate = rt.checkPlanGate
    const { sessionId, owner, workRev, artifactBaseline } = previous
    const before = this.contracts?.getCached?.(sessionId)
    const fail = error => ({ ok: false, action: 'bind', error })
    const expired = 'Final plan invalidated; no execution authorized. Stop and report the blocked check.'
    const turn = rt.userTurnSeq, configGen = rt.configGen || 0
    const route = resolveActiveContractRoute(owner, effective, rt)
    const active = () => {
      const current = this.store.getEffective(sessionId)
      return !exec.signal?.aborted && this.runtime.get(sessionId) === rt && rt.checkPlanGate === gate &&
        rt.contract === previous && previous.workRev === workRev &&
        !rt.contractWriteLocked && !rt.contractCancelled && !rt.checkDispatch &&
        !rt.contractTracker.pendingCalls.size && !rt.contractPendingActionId && rt.userTurnSeq === turn &&
        (rt.configGen || 0) === configGen && this.isContractExecutionActive(sessionId) && this.controller.isReady(current) &&
        current.contractMode === 'on' && isContractExecutionModeSupported(current.executionMode) &&
        Boolean(current.requireUserApproval) === Boolean(effective.requireUserApproval) &&
        formatRoute(resolveActiveContractRoute(owner, current, rt)) === formatRoute(route) &&
        validateRouteAvailable(this.llm, route).ok && this.#hasCheckShell(exec.agent, owner, true)
    }
    if (!active() || !gate?.scopeOnly || !this.contracts || !artifactBaseline?.ok || this.contracts.isReadOnlyProtected(sessionId)) return fail(expired)
    let plan
    try {
      plan = prepareCheckPlan(candidate, { userText: previous.artifactIntent, workspaceRoot: rt.workspaceRoot,
        owner, sessionId, configGen, requireUserApproval: effective.requireUserApproval,
        platform: this.controller.platform || process.platform, shell: this.#preferredCheckShell(exec.agent, true) })
    } catch (err) {
      if (err instanceof IsolationRootError) return this.pauseIsolation(rt, err, 'bind')
      return fail(err instanceof CommandChangeDenied ? err.message : expired)
    }
    if (!plan) return fail('No safe final test plan. Submit a new contract instead.')
    const sameOutputs = async () => {
      const now = await scanFilesystemArtifactDigests(rt.workspaceRoot)
      return now.ok && ['kinds', 'digests', 'links'].every(key => now[key].size === artifactBaseline[key].size &&
        [...now[key]].every(([path, value]) => artifactBaseline[key].get(path) === value)) &&
        active() && !checkPlanDrift(plan, exec.agent, rt.workspaceRoot, undefined, this.controller.getWorkingDirectory?.())
    }
    if (!await sameOutputs() || !active()) return fail(expired)
    const source = { action: 'bind', callId: exec.callId }
    this.observePlan(plan, effective, 'planned', source)
    const planText = `\nExecutionPlan: ${JSON.stringify(plan)}`
    if (effective.requireUserApproval) {
      const error = await this.askCheckApproval(candidate, owner, route, planText, exec, rt)
      if (error) return fail(error)
      if (!active()) return fail(expired)
    }
    if (!await sameOutputs() || !active()) return fail(expired)
    this.observePlan(plan, effective, 'confirmed', { ...source, via: plan.approval })
    const contract = { ...candidate, awaitingCheckPlan: false, executionPlan: plan,
      checks: [{ ...candidate.checks[0], command: plan.command, cwd: plan.cwd }] }
    const contractTracker = new EvidenceTracker(contract)
    const staged = { ...rt, contract, contractTracker }
    const undo = await this.stageCheckState(sessionId, before, staged, { verificationStatus: 'pending' })
    if (!undo || !active() || !await sameOutputs() || !active()) {
      if (undo && rt.contract === previous && rt.checkPlanGate === gate) await undo()
      return fail(expired)
    }
    rt.contract = contract
    rt.checkPlanGate = { plan }
    rt.contractTracker = contractTracker
    rt.contractStepHadProgress = true
    this.observePlan(plan, effective, 'bound', source)
    const shellLabel = plan.shell === 'pwsh' ? 'foreground PowerShell (pwsh)' : 'foreground Bash'
    return { ok: true, action: 'bind', taskId: plan.taskId, contractRev: plan.contractRev, workRev, owner,
      summary: `Bound ${plan.checkId}. Use only ExecutionPlan.command verbatim in ${shellLabel} at ExecutionPlan.cwd after edits. Stop on denial.${planText}` }
  }

  async executeContract(args, exec) {
    const agent = exec?.agent
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
    if (!agent?.id || this.controller.isSubagentSession(agent)) {
      return { ok: false, action: action || 'unknown', error: `${CONTRACT_TOOL} requires an active non-subagent session.` }
    }
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.controller.isReady(effective)) {
      return { ok: false, action: action || 'unknown', error: 'DSH Orchestrator is not enabled or Planner/Executor models are not configured.' }
    }
    if ((effective.contractMode || 'off') !== 'on') {
      return { ok: false, action: action || 'unknown', error: `${CONTRACT_TOOL} is disabled while contractMode is "${effective.contractMode || 'off'}".` }
    }
    const state = this.store.ensureSession(sessionId)
    const rt = this.controller._runtimeFor(sessionId)
    const stopped = () => rt.guardStop || this.controller._inactiveAgent(agent)
    const inactive = { ok: false, action, error: 'Inactive turn; no contract action allowed.' }
    if (stopped()) return inactive
    const bound = exec?.callId ? (rt.contractToolCallBindings?.get(exec.callId) || null) : null
    // Keep the original review binding in the bounded map. A repeated guard
    // for a late call must not rebind it to a different review window.
    if (exec?.callId && action !== 'review') rt.contractToolCallBindings?.delete(exec.callId)

    if (bound) {
      if (bound.turnSeq !== (rt.userTurnSeq || 0) || bound.configGen !== (rt.configGen || 0)) {
        return {
          ok: false,
          action: action || 'unknown',
          error: 'Stale contract tool call (turn/config changed since call creation); late call cannot mutate newer task.',
        }
      }
      if (action === 'bind' || action === 'review' || action === 'escalate') {
        if (
          !bound.hasContract
          || !rt.contract
          || bound.taskId !== rt.contract.taskId
          || bound.generation !== (rt.contract.generation || 1)
          || bound.contractRev !== rt.contract.contractRev
        ) {
          return {
            ok: false,
            action,
            error: 'Stale contract tool call (taskId/contractRev changed since call creation).',
          }
        }
        if ((action === 'review' || action === 'escalate') && bound.workRev !== rt.contract.workRev) {
          return {
            ok: false,
            action,
            error: 'Stale contract tool call (workRev changed since call creation).',
          }
        }
      } else if (action === 'submit') {
        if (!bound.hasContract && rt.contract) {
          return {
            ok: false,
            action: 'submit',
            error: 'Stale contract submit call (an active contract was already created since call creation).',
          }
        }
        if (
          bound.hasContract
          && (!rt.contract
            || bound.taskId !== rt.contract.taskId
            || bound.generation !== (rt.contract.generation || 1)
            || bound.contractRev !== rt.contract.contractRev)
        ) {
          return {
            ok: false,
            action: 'submit',
            error: 'Stale contract submit call (contract changed since call creation).',
          }
        }
      }
    }

    if (action === 'bind') {
      if (rt.checkPlanGate?.isolationUnavailable) return { ok: false, action, error: 'Isolation unavailable. Stop and re-plan.' }
      const callerRole = state.phase === 'executing' ? 'executor' : (rt.plannerSelfExecuting ? 'planner_self' : state.phase)
      const res = applyContractBind(rt.contract, args, {
        callerRole,
        taskId: args?.taskId ?? bound?.taskId,
        contractRev: args?.contractRev ?? bound?.contractRev,
      })
      if (!res.ok) return { ok: false, action: 'bind', error: res.error }
      const scope = rt.contract
      if (rt.bindingCheckPlan === scope) return { ok: false, action, error: 'A binding is already in progress.' }
      if (!this.#hasCheckShell(agent, scope.owner, Boolean(scope.awaitingCheckPlan || scope.executionPlan))) return { ok: false, action, error: SHELL_UNAVAILABLE }
      if (scope.awaitingCheckPlan) {
        rt.bindingCheckPlan = scope
        try { return await this.bindCheckPlan(res.contract, exec, rt, effective) } finally {
          if (rt.bindingCheckPlan === scope) rt.bindingCheckPlan = null
        }
      }
      // Capture approval pinning context BEFORE any await/question prompt.
      const bindTurnSeq = rt.userTurnSeq || 0
      const bindConfigGen = rt.configGen || 0
      const bindExecMode = effective.executionMode || 'auto'
      const bindReqApproval = Boolean(effective.requireUserApproval)
      const bindRoute = resolveActiveContractRoute(scope.owner, effective, rt)
      const bindRouteKey = formatRoute(bindRoute)
      const bindWorkRev = scope.workRev
      const bindAttempt = Symbol()
      if (bindReqApproval) approvalAttempts.set(rt, bindAttempt)
      const ownsBindAttempt = () => !bindReqApproval || approvalAttempts.get(rt) === bindAttempt
      // Resolve any required root and plan final isolated commands BEFORE persisting or asking approval.
      let bindIsolationAdvice
      let bindGate = null
      let plannedBind = { checks: res.contract.checks, plannedChecks: [], advisoryText: '' }
      const bindContextValid = () => {
        const curEff = this.store.getEffective(sessionId)
        const curRoute = resolveActiveContractRoute(scope.owner, curEff, rt)
        return !exec.signal?.aborted && !rt.contractCancelled && this.runtime.get(sessionId) === rt
          && rt.contract === scope && scope.workRev === bindWorkRev
          && (rt.userTurnSeq || 0) === bindTurnSeq && (rt.configGen || 0) === bindConfigGen
          && (curEff.executionMode || 'auto') === bindExecMode
          && Boolean(curEff.requireUserApproval) === bindReqApproval
          && formatRoute(curRoute) === bindRouteKey
          && ownsBindAttempt()
          && this.isContractExecutionActive(sessionId)
          && this.#hasCheckShell(agent, scope.owner, Boolean(scope.executionPlan))
      }
      try {
        const bindReq = detectRequestedArtifacts({ userText: rt.lastUserText || '', summary: rt.contract.summary,
          plan: rt.contract.plan, writeTargets: rt.contract.writeTargets, items: rt.contract.items })
        const newlyBoundIds = new Set(res.boundIds)
        const targetChecks = res.contract.checks.filter((c) => newlyBoundIds.has(c.id))
        plannedBind = this.#planRunnerChecksBeforeBind({
          checks: targetChecks,
          userText: rt.lastUserText || '',
          requested: bindReq,
          workspaceRoot: rt.workspaceRoot || '',
          sessionId,
          agent,
          onControlled: () => { rt.checkPlanGate = { plan: null } },
        })
        if (plannedBind.plannedChecks.length > 0) {
          const rewrittenById = new Map(plannedBind.checks.map((c) => [c.id, c]))
          res.contract = {
            ...res.contract,
            checks: res.contract.checks.map((c) => rewrittenById.get(c.id) || c),
            plannedChecks: [
              ...(Array.isArray(rt.contract.plannedChecks) ? rt.contract.plannedChecks.filter((p) => !newlyBoundIds.has(p.checkId)) : []),
              ...plannedBind.plannedChecks,
            ],
          }
          if (bindReqApproval) {
            bindGate = { plan: null }
            rt.checkPlanGate = bindGate
            const err = await this.askCheckApproval(res.contract, scope.owner, bindRoute, plannedBind.advisoryText, exec, rt, false, ownsBindAttempt)
            if (err) return { ok: false, action: 'bind', error: err }
            if (!bindContextValid() || rt.checkPlanGate !== bindGate) {
              return { ok: false, action: 'bind', error: 'Approval invalidated by config/mode/state change; no binding occurred.' }
            }
          }
        }
        bindIsolationAdvice = { advisoryText: plannedBind.advisoryText }
      } catch (err) {
        if (err instanceof IsolationRootError) return this.pauseIsolation(rt, err, 'bind')
        return { ok: false, action: 'bind', error: err instanceof CommandChangeDenied ? err.message : 'Cannot confirm a safe isolated check command.' }
      }
      if (res.boundIds.length > 0) {
        const { contractTracker: tracker } = rt
        const before = this.contracts?.getCached?.(sessionId)
        const active = () => rt.contractTracker === tracker && bindContextValid() && (!bindGate || rt.checkPlanGate === bindGate)
        const expired = { ok: false, action, error: 'Binding expired or could not be saved. Stop and report the blocked checks.' }
        if (!tracker || !active()) return expired
        const checks = new Map(tracker.checks)
        for (const cid of res.boundIds) {
          const updated = res.contract.checks.find((c) => c.id === cid)
          const existing = checks.get(cid)
          if (!existing || !updated) return expired
          checks.set(cid, { ...existing, command: updated.command, cwd: updated.cwd, artifact: updated.artifact,
            assertions: updated.assertions, requiredSubcommands: extractVerifySubcommands(updated.command), matchedSubcommands: [] })
        }
        const contractTracker = Object.assign(new EvidenceTracker(), tracker, { checks })
        rt.bindingCheckPlan = scope
        try {
          const undo = await this.stageCheckState(sessionId, before, { ...rt, contract: res.contract, contractTracker })
          if (!undo || !active()) {
            if (undo && rt.contract === scope && rt.contractTracker === tracker) await undo()
            return expired
          }
          rt.contract = res.contract
          tracker.checks = checks
          if (bindGate && rt.checkPlanGate === bindGate) rt.checkPlanGate = null
          rt.contractStepHadProgress = true
        } finally {
          if (rt.bindingCheckPlan === scope) rt.bindingCheckPlan = null
        }
      }
      const alreadyList = res.alreadyBoundIds || []
      const bindSummaryBase = res.boundIds.length > 0 && alreadyList.length > 0
        ? `Bound check(s): ${res.boundIds.join(', ')} (already bound: ${alreadyList.join(', ')})`
        : res.boundIds.length > 0
          ? `Bound check(s): ${res.boundIds.join(', ')}`
          : `Check(s) already bound: ${alreadyList.join(', ')} (no bind needed — run the bound check command(s) and conclude directly)`
      const bindSummary = `${bindSummaryBase}${bindIsolationAdvice.advisoryText || ''}`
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
        taskId: args?.taskId ?? bound?.taskId,
        contractRev: args?.contractRev ?? bound?.contractRev,
        workRev: args?.workRev ?? bound?.workRev,
      })
      if (!res.ok) return { ok: false, action: 'review', error: res.error }
      const contract = rt.contract
      const window = reviewWindows.get(contract)
      // applyContractReview above preserves the explicit-version direct API.
      // Host calls, unlike that API, must also have originated in this window.
      if (!rt.contractAwaitingReview || !window || (exec.callId && bound?.reviewToken !== window.token)) {
        return { ok: false, action, error: 'No matching active final review dispatch.' }
      }
      rt.contractAwaitingReview = false // reserve synchronously, before committing any verdict
      const current = () => !exec.signal?.aborted && this.reviewCurrent(agent, rt, window)
      const unchanged = () => sameReviewFiles(window.files, captureReviewFiles(rt.workspaceRoot, contract))
      const fail = async reason => {
        window.failure = reason
        if (rt.contract === contract && this.runtime.get(sessionId) === rt && reviewWindows.get(contract) === window) {
          rt.contractLatestReview = null
          await this.persistState(sessionId, rt, { workStatus: 'paused', verificationStatus: 'unverified',
            riskIds: [reason], outcome: 'pause' }).catch(() => false)
        }
        return { ok: false, action, error: 'Review expired, could not be saved, or its evidence changed. Stop and re-plan.' }
      }
      if (!current()) return fail('review_expired')
      if (!unchanged()) return fail('review_evidence_changed')
      window.saving = this.persistState(sessionId, { ...rt, contractLatestReview: res.reviewRecord }, {
        workStatus: 'reviewing',
        verificationStatus: 'pending_review',
      }).catch(() => false)
      const saved = await window.saving
      window.saving = null
      if (saved !== true) return fail('review_persist_failed')
      if (!current()) return fail('review_expired')
      if (!unchanged()) return fail('review_evidence_changed')
      rt.contractLatestReview = res.reviewRecord
      if (res.reviewRecord.verdict === 'approved') window.approval = res.reviewRecord
      rt.contractStepHadProgress = true
      if (res.reviewRecord.verdict === 'changes_requested') {
        rt.hadReviewReworkInTurn = true
        rt.visibleDeliveryWorkRev = null
        if (window.files) returnedFiles.set(rt, { files: window.files, writes: new Set() })
      }
      let turnConcluded = false
      if (res.reviewRecord.verdict === 'approved') {
        let verdict
        try {
          verdict = await this.evaluateReviewTurnConclusion({ agent, exec, rt, sessionId, contract, window })
        } catch {
          verdict = { ok: false, reason: 'conclusion_check_failed' }
        }
        if (verdict.ok) {
          try {
            exec.concludeTurn()
            turnConcluded = true
          } catch {
            turnConcluded = false
          }
        }
        rt.lastReviewConclusion = { concluded: turnConcluded, reason: verdict.ok ? null : verdict.reason }
      }
      return {
        ok: true,
        action: 'review',
        taskId: rt.contract.taskId,
        contractRev: rt.contract.contractRev,
        workRev: rt.contract.workRev,
        summary: `Review ${res.reviewRecord.verdict}${turnConcluded ? ' (turn concluded)' : ''}`,
      }
    }

    if (action === 'escalate') {
      const callerRole = (state.phase === 'executing' && !rt.plannerSelfExecuting && rt.contract?.owner === 'inline')
        ? 'executor'
        : ((state.phase === 'planning' && rt.plannerSelfExecuting && rt.contract?.owner === 'self') ? 'planner_self' : state.phase)
      const val = validateContractEscalate(rt.contract, args, {
        callerRole,
        taskId: args?.taskId ?? bound?.taskId,
        contractRev: args?.contractRev ?? bound?.contractRev,
        workRev: args?.workRev ?? bound?.workRev,
      })
      if (!val.ok) return { ok: false, action: 'escalate', error: val.error }

      const modFiles = [...new Set([...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || [])])]
      const cov = analyzePlanCoverage(rt.contract.writeTargets, modFiles, rt.workspaceRoot)
      const oobFiles = this.controller._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
      const testAudit = detectTouchedTestFiles(modFiles, rt.contract.writeTargets, rt.workspaceRoot)
      if (oobFiles.length > 0 || testAudit.undeclaredTestFiles.length > 0) {
        rt.contractWriteLocked = true
        const badList = [...new Set([...oobFiles, ...testAudit.undeclaredTestFiles])]
        return {
          ok: false,
          action: 'escalate',
          error: `Cannot escalate after out_of_bounds / undeclared_test_edit already occurred (${badList.join(', ')}); writes are locked and escalate must be called BEFORE editing outside declared writeTargets.`,
        }
      }

      const inFlightCount = (rt.contractTracker?.pendingCalls?.size || 0)
        + (rt.verifyPendingCalls?.size || 0)
        + (rt.contractPendingWriteCalls?.size || 0)
      const activeWriters = this.workers.countRunning(sessionId)
        + (this.controller._hasUnmanagedRunningSubagent(sessionId, rt) ? 1 : 0)
      const pendingBgChecks = rt.contractBackgroundChecks?.size || 0
      if (inFlightCount > 0 || activeWriters > 0 || rt.contractUnknownSideEffects || pendingBgChecks > 0) {
        return {
          ok: false,
          action: 'escalate',
          error: `Cannot escalate while in-flight calls (${inFlightCount}), active writers (${activeWriters}), or unresolved side effects (unknownSideEffects=${Boolean(rt.contractUnknownSideEffects)}, backgroundChecks=${pendingBgChecks}) remain; wait or reconcile before escalating.`,
        }
      }

      const token = {
        state,
        phase: state.phase,
        plannerSelfExecuting: Boolean(rt.plannerSelfExecuting),
        contractRef: rt.contract,
        taskId: rt.contract.taskId,
        generation: rt.contract.generation || 1,
        contractRev: rt.contract.contractRev,
        workRev: rt.contract.workRev,
        turnSeq: rt.userTurnSeq || 0,
        configGen: rt.configGen || 0,
        remainingActions: { ...DEFAULT_CONTRACT_QUOTAS, ...rt.contractQuotas },
        dedupedFailures: [...rt.contractDedupedFailures],
      }
      const isEscalateStillValid = () => {
        if (exec?.signal?.aborted || rt.contractCancelled) return false
        if (rt.contract !== token.contractRef) return false
        if (rt.contract.workRev !== token.workRev) return false
        if ((rt.userTurnSeq || 0) !== token.turnSeq) return false
        if ((rt.configGen || 0) !== token.configGen) return false
        const curEff = this.store.getEffective(sessionId)
        const curState = this.store.getSession(sessionId)
        if (!curState || curState !== token.state || curState.phase !== token.phase) return false
        if (Boolean(rt.plannerSelfExecuting) !== token.plannerSelfExecuting) return false
        if (!this.controller.isReady(curEff) || (curEff.contractMode || 'off') !== 'on') return false
        return validateRouteAvailable(this.llm, curEff.planner).ok
      }
      const unlockWritesIfSame = () => {
        if (rt.contract === token.contractRef) rt.contractWriteLocked = false
      }

      rt.contractWriteLocked = true

      const ledger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
      if (!isEscalateStillValid()) {
        unlockWritesIfSame()
        return { ok: false, action: 'escalate', error: 'Escalation preempted or aborted; no state transition occurred.' }
      }
      if (ledger?._newerVersion || this.contracts?.isReadOnlyProtected(sessionId)) {
        unlockWritesIfSame()
        return { ok: false, action: 'escalate', error: 'Contract ledger is read-only protected; refusing escalation.' }
      }
      if (ledger?.pendingActionId || rt.contractPendingActionId) {
        unlockWritesIfSame()
        return {
          ok: false,
          action: 'escalate',
          error: `Unresolved pending contract action (${ledger?.pendingActionId || rt.contractPendingActionId}); settle or reconcile before escalating.`,
        }
      }

      let pendingActionId = null
      const rollbackEscalate = async (rollbackReason = 'escalate_preempted') => {
        if (stopped()) return
        if (this.contracts && pendingActionId) {
          const aborted = await this.contracts.abortUnstartedAction(sessionId, {
            taskId: token.taskId,
            generation: token.generation,
            actionId: pendingActionId,
            remainingActions: token.remainingActions,
            dedupedFailures: token.dedupedFailures,
            reason: rollbackReason,
          }).catch(() => ({ ok: false }))
          if (stopped()) return
          if (aborted?.ok) {
            if (rt.contractPendingActionId === pendingActionId) {
              rt.contractPendingActionId = null
              rt.contractPendingAction = null
            }
            rt.contractQuotas = { ...token.remainingActions }
            rt.contractDedupedFailures = [...token.dedupedFailures]
          } else {
            const committed = await this.contracts.readCommitted(sessionId).catch(() => this.contracts.getCached(sessionId))
            if (stopped()) return
            if (committed) {
              rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(committed.remainingActions || {}) }
              rt.contractDedupedFailures = Array.isArray(committed.dedupedFailures) ? [...committed.dedupedFailures] : []
              rt.contractPendingActionId = committed.pendingActionId || null
              if (!committed.pendingActionId || rt.contractPendingAction?.actionId !== committed.pendingActionId) {
                rt.contractPendingAction = null
              }
            }
          }
        } else {
          rt.contractQuotas = { ...token.remainingActions }
        }
        unlockWritesIfSame()
      }

      if (this.contracts) {
        const actionId = `${token.taskId}:g${token.generation}:r${token.contractRev}:w${token.workRev}:escalate:${Date.now()}:${randomUUID().slice(0, 6)}`
        const beg = await this.contracts.beginAction(sessionId, actionId, 'escalate')
        if (stopped()) return inactive
        if (!beg?.ok) {
          unlockWritesIfSame()
          return { ok: false, action: 'escalate', error: beg?.error || 'escalate_begin_failed' }
        }
        pendingActionId = actionId
        if (beg.record?.remainingActions) {
          rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...beg.record.remainingActions }
        }
        rt.contractPendingActionId = actionId
        rt.contractPendingAction = {
          actionId,
          action: 'executor_escalate',
          reasonCode: val.escalation.reasonCode,
          wave: rt.contractWave,
          observedCheckIds: new Set(),
          observedMatchingResult: false,
        }
        if (!isEscalateStillValid()) {
          await rollbackEscalate('escalate_preempted')
          return { ok: false, action: 'escalate', error: 'Escalation preempted or aborted; no state transition occurred.' }
        }
      } else {
        if ((rt.contractQuotas.escalate ?? 0) <= 0) {
          unlockWritesIfSame()
          return { ok: false, action: 'escalate', error: 'quota_exhausted:escalate' }
        }
        rt.contractQuotas.escalate = Math.max(0, (rt.contractQuotas.escalate ?? 0) - 1)
      }

      const sum = rt.contractTracker.summarize()
      const saved = await this.persistState(sessionId, rt, {
        workStatus: 'waiting',
        verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['executor_escalated', val.escalation.reasonCode],
        ...(pendingActionId ? { pendingActionId } : {}),
      }).catch(() => false)
      if (!saved || !isEscalateStillValid()) {
        await rollbackEscalate(!saved ? 'escalate_persist_failed' : 'escalate_preempted')
        return {
          ok: false,
          action: 'escalate',
          error: !saved ? 'Failed to persist escalation waiting state.' : 'Escalation preempted or aborted; no state transition occurred.',
        }
      }

      const curEff = this.store.getEffective(sessionId)
      const selRes = this.controller._trySelectModel(agent, curEff.planner)
      if (!selRes.ok) {
        await rollbackEscalate('planner_route_unavailable')
        return { ok: false, action: 'escalate', error: `Failed to switch model to Planner: ${selRes.error}` }
      }

      commitPhaseTransition(state, 'planning')
      rt.plannerSelfExecuting = false
      state.executorStepsSinceReview = 0
      rt.contractWriteLocked = false
      state.updatedAt = Date.now()
      this.controller.syncSessionPhaseTools?.(sessionId, agent)
      rt.contractEscalation = {
        ...val.escalation,
        taskId: token.taskId,
        contractRev: token.contractRev,
        workRev: token.workRev,
        modifiedFiles: modFiles,
        pendingActionId,
        ts: Date.now(),
      }
      this.controller._recordObservation(sessionId, curEff, {
        kind: 'contract_escalate',
        taskId: token.taskId,
        contractRev: token.contractRev,
        workRev: token.workRev,
        owner: token.contractRef.owner,
        reasonCode: val.escalation.reasonCode,
        proposedTargetsCount: val.escalation.proposedTargets.length,
        remainingEscalate: rt.contractQuotas.escalate ?? 0,
      })
      this.store.pushHistory(sessionId, {
        type: 'contract_escalate',
        fromModel: formatRoute(token.contractRef.owner === 'self' ? curEff.planner : curEff.executor),
        toModel: formatRoute(curEff.planner),
        summary: val.escalation.summary.slice(0, 120),
      })
      this.store.scheduleSave()

      const packet = formatContractEscalationPacket({
        contract: token.contractRef,
        escalation: val.escalation,
        modifiedFiles: modFiles,
        checks: [...rt.contractTracker.checks.values()],
        regressionStatus: sum.regressionStatus,
        remainingEscalate: rt.contractQuotas.escalate ?? 0,
        pendingActionId,
      })
      return {
        ok: true,
        action: 'escalate',
        taskId: token.taskId,
        contractRev: token.contractRev,
        workRev: token.workRev,
        owner: token.contractRef.owner,
        planner: formatRoute(curEff.planner),
        ...(pendingActionId ? { pendingActionId } : {}),
        summary: packet,
      }
    }

    if (action !== 'submit') {
      return { ok: false, action: action || 'unknown', error: `Unsupported contract action "${action}".` }
    }

    if (state.phase !== 'planning' || reviewWindows.get(rt.contract)?.saving) {
      return { ok: false, action: 'submit', error: `Only the Planner can submit outside a pending verdict (current: ${state.phase}).` }
    }

    const elig = evaluateContractEligibility({
      effective,
      state,
      rt,
      hostCapabilities: this.controller.getHostCapabilities(),
      activeWorkerCount: this.workers.countRunning(sessionId),
      autoIsolatedContextTokens: this.controller.autoIsolatedContextTokens,
    })
    if (!elig.eligible) {
      return { ok: false, action: 'submit', error: `Contract submit rejected (ineligible: ${elig.reasons.join(', ')}).` }
    }

    const hasPriorWrites = Boolean(
      (rt.modifiedFiles?.size || 0) > 0
      || (rt.plannerSelfModifiedFiles?.size || 0) > 0
      || (rt.contract?.workRev || 0) > 0,
    )
    const val = validateContractSubmit(args, { userText: rt.lastUserText, existingContract: rt.contract, hasPriorWrites })
    const needsShell = val.ok ? Boolean(val.contract.checks.length || val.contract.verifyCommand)
      : Boolean(args.checks?.length || args.verify?.length || args.verifyCommand)
    let owner = null, bashOnly = false
    const shellReady = () => !needsShell || this.#hasCheckShell(agent, owner, bashOnly)
    if (!shellReady()) return { ok: false, action, error: SHELL_UNAVAILABLE }

    const routeKey = (r) => `${r?.provider || ''}/${r?.model || ''}@${r?.reasoningEffort || ''}`
    const submitToken = {
      state,
      gate: rt.checkPlanGate,
      contract: rt.contract,
      verdict: rt.contractLatestReview,
      review: reviewWindows.get(rt.contract),
      attempt: Symbol(),
      phase: state.phase,
      turnSeq: rt.userTurnSeq || 0,
      configGen: rt.configGen || 0,
      executionMode: effective.executionMode || 'auto',
      requireUserApproval: Boolean(effective.requireUserApproval),
      plannerKey: routeKey(effective.planner),
      executorKey: routeKey(resolveActiveContractRoute('inline', effective, rt)),
    }
    // Ungated file revisions can have two outstanding questions even within
    // one turn. Only the current attempt may use the answer or set a veto.
    if (submitToken.requireUserApproval) approvalAttempts.set(rt, submitToken.attempt)
    const sameScope = () => !stopped() && this.runtime.get(sessionId) === rt && rt.checkPlanGate === submitToken.gate
      && rt.contract === submitToken.contract && rt.contractLatestReview === submitToken.verdict
      && reviewWindows.get(rt.contract) === submitToken.review && !submitToken.review?.saving
      && (rt.userTurnSeq || 0) === submitToken.turnSeq
    const ownsAttempt = () => sameScope() && (!submitToken.requireUserApproval || approvalAttempts.get(rt) === submitToken.attempt)
    const validateSubmitContext = (targetOwner = null) => {
      const curEffective = this.store.getEffective(sessionId)
      const curState = this.store.getSession(sessionId)
      if (
        exec?.signal?.aborted
        || !ownsAttempt()
        || (submitToken.gate && rt.contractCancelled)
        || !this.controller.isReady(curEffective)
        || (curEffective.contractMode || 'off') !== 'on'
        || !isContractExecutionModeSupported(curEffective.executionMode)
        || (curEffective.executionMode || 'auto') !== submitToken.executionMode
        || Boolean(curEffective.requireUserApproval) !== submitToken.requireUserApproval
        || !curState
        || curState !== submitToken.state
        || curState.phase !== submitToken.phase
        || (rt.configGen || 0) !== submitToken.configGen
        || routeKey(curEffective.planner) !== submitToken.plannerKey
        || routeKey(resolveActiveContractRoute('inline', curEffective, rt)) !== submitToken.executorKey
        || (this.controller.workers?.countRunning?.(sessionId) || 0) > 0
        || (Array.isArray(curState.unconfirmedColdRestartWorkers) && curState.unconfirmedColdRestartWorkers.length > 0)
        || !shellReady()
      ) {
        return { ok: false }
      }
      if (targetOwner !== null) {
        const routeToCheck = resolveActiveContractRoute(targetOwner, curEffective, rt)
        if (!validateRouteAvailable(this.llm, routeToCheck).ok) {
          return { ok: false }
        }
      }
      return { ok: true, effective: curEffective, state: curState }
    }

    // A superseded approval must not poison a newer task. Controlled attempts
    // already deny dispatch until the current attempt publishes its own plan.
    const invalidateApproval = () => {
      if (submitToken.requireUserApproval && !submitToken.gate && ownsAttempt()) rt.contractApprovalInvalid = true
    }
    const cached = needsShell ? this.contracts?.getCached?.(sessionId) : null
    const persistedLedger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
    let checkBase = cached ?? persistedLedger
    if (!validateSubmitContext().ok) {
      invalidateApproval()
      return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
    }
    if (persistedLedger?._newerVersion || this.contracts?.isReadOnlyProtected(sessionId)) {
      return { ok: false, action: 'submit', error: 'Contract ledger is read-only protected; refusing new dispatch.' }
    }
    let pendingSettleId = null
    let pendingSettleKind = null
    if (persistedLedger?.pendingActionId) {
      if (
        rt.contractPendingAction
        && (rt.contractPendingAction.action === 'planner_adjudicate' || rt.contractPendingAction.action === 'executor_escalate')
        && rt.contractPendingAction.actionId === persistedLedger.pendingActionId
        && this.contracts
      ) {
        pendingSettleId = persistedLedger.pendingActionId
        pendingSettleKind = rt.contractPendingAction.action
      } else if (!this.canArchiveColdRestartPendingAction(sessionId, persistedLedger, rt, state)) {
        return { ok: false, action: 'submit', error: `Unresolved pending contract action (${persistedLedger.pendingActionId}); settle or reconcile before new dispatch.` }
      }
    }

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
        if (typeof this.controller.getSessionUsd?.readExact === 'function') {
          const exact = this.controller.getSessionUsd.readExact(sessionId)
          if (exact?.ok && typeof exact.usdPico === 'bigint') spendPico = exact.usdPico
        } else if (typeof this.controller.getSessionUsd === 'function') {
          const spend = this.controller.getSessionUsd(sessionId)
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
      executionMode: effective.executionMode || 'auto',
    })
    owner = ownerDecision.owner
    rt.lastOwnerDecision = {
      owner,
      reasonCodes: [...ownerDecision.reasonCodes],
      turnSeq: rt.userTurnSeq || 0,
      taskId: val.contract.taskId,
      contractRev: val.contract.contractRev,
      ts: Date.now(),
    }
    this.controller._recordObservation(sessionId, effective, {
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
    if (!shellReady()) return { ok: false, action, error: SHELL_UNAVAILABLE }
    const targetRoute = resolveActiveContractRoute(owner, effective, rt)
    const avail = validateRouteAvailable(this.llm, targetRoute)
    if (!avail.ok) {
      return { ok: false, action: 'submit', error: `Cannot assign ${owner} (${avail.error}).` }
    }

    this.controller._captureWorkspaceRoot(sessionId, agent)

    // Pin intent before approval; generated plan prose must not widen an
    // explicit single-file request or change the scope between submit and bind.
    const artifactIntent = rt.lastUserText || ''
    const userRequest = detectRequestedArtifacts({ userText: artifactIntent })
    const requestedArtifactsSubmit = detectRequestedArtifacts({
      userText: artifactIntent, summary: val.contract.summary, plan: val.contract.plan,
      writeTargets: val.contract.writeTargets, items: val.contract.items,
    })
    if (userRequest.coverageScope === 'exact') {
      requestedArtifactsSubmit.coverage = requestedArtifactsSubmit.any = true
      requestedArtifactsSubmit.coverageScope = 'exact'
      requestedArtifactsSubmit.exactCoveragePaths = userRequest.exactCoveragePaths
      requestedArtifactsSubmit.exactCoverageDirs = userRequest.exactCoverageDirs
    }
    // Start closed, before any conflicting scope, question, or async work.
    // A new attempt supersedes old answers, even in the same user turn.
    const onControlled = () => {
      submitToken.gate = { plan: null }
      rt.checkPlanGate = submitToken.gate
      bashOnly = true
      if (!shellReady()) throw new Error(SHELL_UNAVAILABLE)
    }
    let executionPlan, awaitingCheckPlan
    try {
      awaitingCheckPlan = needsCheckBinding(val.contract, rt.workspaceRoot)
      if (awaitingCheckPlan) onControlled()
      executionPlan = prepareCheckPlan(val.contract, {
        userText: artifactIntent, workspaceRoot: rt.workspaceRoot, owner, sessionId, onControlled,
        configGen: submitToken.configGen, requireUserApproval: submitToken.requireUserApproval,
        platform: this.controller.platform || process.platform, shell: this.#preferredCheckShell(agent, true),
      })
    } catch (err) {
      if (err instanceof IsolationRootError) return this.pauseIsolation(rt, err, 'submit')
      if (err?.message === SHELL_UNAVAILABLE) return { ok: false, action, error: SHELL_UNAVAILABLE }
      return { ok: false, action: 'submit', error: err instanceof CommandChangeDenied ? err.message
        : 'Cannot confirm a safe test plan. Keep planning; do not run the original command.' }
    }
    if (executionPlan) this.observePlan(executionPlan, effective, 'planned', { callId: exec.callId })
    let plannedRunnerChecks = null
    if (!executionPlan && !awaitingCheckPlan) {
      try {
        plannedRunnerChecks = this.#planRunnerChecksBeforeBind({
          checks: val.contract.checks,
          verifyCommand: val.contract.verifyCommand,
          userText: artifactIntent,
          requested: requestedArtifactsSubmit,
          workspaceRoot: rt.workspaceRoot || '',
          sessionId,
          agent,
          onControlled,
        })
        if (plannedRunnerChecks.plannedChecks.length > 0) {
          submitToken.gate = { plan: null }
          rt.checkPlanGate = submitToken.gate
          val.contract = {
            ...val.contract,
            checks: plannedRunnerChecks.checks,
            verifyCommand: plannedRunnerChecks.verifyCommand,
            plannedChecks: plannedRunnerChecks.plannedChecks,
          }
        }
      } catch (err) {
        if (err instanceof IsolationRootError) return this.pauseIsolation(rt, err, 'submit')
        if (err?.message === SHELL_UNAVAILABLE) return { ok: false, action, error: SHELL_UNAVAILABLE }
        return { ok: false, action: 'submit', error: err instanceof CommandChangeDenied ? err.message
          : 'Cannot confirm a safe test plan. Keep planning; do not run the original command.' }
      }
    }
    if (rt.checkPlanGate && !executionPlan && !awaitingCheckPlan && !(plannedRunnerChecks?.plannedChecks?.length > 0)) {
      const canResubmitForApproval = effective.requireUserApproval && shouldAllowRevisedPlanSubmission(rt, {
        hasCandidateChecks: Array.isArray(val.contract.checks) && val.contract.checks.length > 0,
      })
      if (!canResubmitForApproval) {
        return { ok: false, action: 'submit', error: 'A confirmed test plan is required. Do not substitute an unplanned command.' }
      }
    }
    const scopeOnly = '\nScope only. No shell permission until the final test plan is bound and confirmed.'
    const preIsolationText = plannedRunnerChecks?.advisoryText || ''
    const planText = executionPlan ? `\nExecutionPlan: ${JSON.stringify(executionPlan)}` : awaitingCheckPlan ? scopeOnly : preIsolationText
    if (effective.requireUserApproval) {
      if (!shellReady()) return { ok: false, action, error: SHELL_UNAVAILABLE }
      const error = await this.askCheckApproval(val.contract, owner, targetRoute, planText, exec, rt, awaitingCheckPlan, ownsAttempt)
      if (error) return { ok: false, action: 'submit', error }
      if (!validateSubmitContext(owner).ok) {
        invalidateApproval()
        return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
      }
      if (executionPlan && checkPlanDrift(executionPlan, agent, rt.workspaceRoot, undefined, this.controller.getWorkingDirectory?.())) {
        return { ok: false, action: 'submit', error: 'Execution plan invalidated during approval. Re-plan.' }
      }
    }

    if (executionPlan) this.observePlan(executionPlan, effective, 'confirmed', { via: executionPlan.approval, callId: exec.callId })
    let coldArchiveLedger = null
    if (!pendingSettleId && this.contracts) {
      const freshLedger = await this.contracts.readCommitted(sessionId)
      if (needsShell && freshLedger !== checkBase) {
        return { ok: false, action, error: 'Contract ledger changed during submission; no execution authorized.' }
      }
      if (freshLedger?._newerVersion || this.contracts.isReadOnlyProtected(sessionId)) {
        return { ok: false, action: 'submit', error: 'Contract ledger is read-only protected; refusing new dispatch.' }
      }
      if (freshLedger?.pendingActionId) {
        if (!this.canArchiveColdRestartPendingAction(sessionId, freshLedger, rt, state)) {
          return { ok: false, action: 'submit', error: `Unresolved pending contract action (${freshLedger.pendingActionId}); settle or reconcile before new dispatch.` }
        }
        coldArchiveLedger = freshLedger
      }
    }

    const baseline = rt.workspaceRoot ? await checkInputDigests(rt.workspaceRoot, val.contract) : null
    const baselineDigests = baseline?.digests || {}

    let latestCtx = validateSubmitContext(owner)
    if (!latestCtx.ok) {
      invalidateApproval()
      return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
    }

    const baselineFs = await scanFilesystemArtifactDigests(rt.workspaceRoot)
    if (!validateSubmitContext(owner).ok) return { ok: false, action: 'submit', error: 'Context changed during baseline scan.' }
    let isolationAdvice
    if (!executionPlan) {
      if (plannedRunnerChecks) {
        isolationAdvice = { advisoryText: plannedRunnerChecks.advisoryText || '' }
      } else {
        try {
          isolationAdvice = adviseContractArtifactIsolation({
            checks: val.contract.checks, verifyCommand: val.contract.verifyCommand, workdir: rt.workspaceRoot || '',
            getIsoRoot: () => this.controller.artifactIsolation.getSessionRoot(sessionId, rt.workspaceRoot),
            requested: requestedArtifactsSubmit, baselineDigests: baselineFs.digests,
            platform: this.controller.platform || process.platform, shell: this.#preferredCheckShell(agent, false),
          })
        } catch (err) { return this.pauseIsolation(rt, err, 'submit') }
      }
    }

    let settledPendingRecord = null
    if (pendingSettleId && this.contracts) {
      const settledPending = await this.contracts.settleAction(sessionId, pendingSettleId)
      if (stopped()) return inactive
      if (!settledPending?.ok) {
        return { ok: false, action: 'submit', error: `Failed to settle pending contract action (${settledPending?.error || 'settle_failed'}).` }
      }
      settledPendingRecord = settledPending.record || null
      checkBase = settledPending.record
      rt.contractPendingActionId = null
      rt.contractPendingAction = null
      latestCtx = validateSubmitContext(owner)
      if (!latestCtx.ok) {
        invalidateApproval()
        return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
      }
    }

    if (executionPlan) {
      if (!baselineFs.ok || !this.contracts || exec.signal?.aborted ||
          checkPlanDrift(executionPlan, agent, rt.workspaceRoot, undefined, this.controller.getWorkingDirectory?.())) {
        return { ok: false, action: 'submit', error: 'Execution plan invalidated before binding. Re-plan.' }
      }
    }
    const activeEffective = latestCtx.effective
    if (coldArchiveLedger && rt.contractCancelled) return { ok: false, action, error: 'Cancelled before cold restart recovery.' }
    // Select before irreversibly archiving the pending action: a failed
    // selection must leave it available for manual reconciliation.
    const modelControl = coldArchiveLedger && owner !== 'self' ? agent.model : null
    if (owner !== 'self') {
      const selectedRoute = resolveActiveContractRoute(owner, activeEffective, rt)
      const selRes = this.controller._trySelectModel(agent, selectedRoute)
      if (!selRes.ok) {
        return { ok: false, action: 'submit', error: `Failed to switch model to Executor: ${selRes.error}` }
      }
      executorSelections.set(rt, submitToken.attempt)
    }

    // Some hosts omit the configured effort or report a host default. Check
    // explicit values before archiving, then pin the actual echo by value.
    const coldRouteEcho = () => {
      try {
        if (typeof modelControl.current !== 'function') return undefined
        const { provider, model, reasoningEffort } = modelControl.current() || {}
        const expected = activeEffective.executor
        if (provider !== expected.provider || model !== expected.model
            || (reasoningEffort != null && typeof reasoningEffort !== 'string')
            || (reasoningEffort && expected.reasoningEffort && reasoningEffort !== expected.reasoningEffort)) return null
        return routeKey({ provider, model, reasoningEffort })
      } catch { return null }
    }
    const selectedEcho = modelControl ? coldRouteEcho() : undefined
    if (selectedEcho === null) {
      return { ok: false, action, error: 'Cannot confirm Executor selection; pending action not archived.' }
    }

    // A queued proposal supersedes approval, not the preceding selection.
    // Only undo our own temporary switch, never a later route or task.
    const ownsColdSelection = () => {
      try {
        if (!modelControl || executorSelections.get(rt) !== submitToken.attempt || !sameScope()
            || (rt.configGen || 0) !== submitToken.configGen || rt.plannerSelfExecuting || rt.contractAwaitingReview
            || state.phase !== 'planning' || agent.model !== modelControl) return false
        const live = this.store.getEffective(sessionId)
        return this.store.getSession(sessionId) === state && routeKey(live.planner) === submitToken.plannerKey
          && routeKey(live.executor) === submitToken.executorKey
          && coldRouteEcho() === selectedEcho
      } catch { return false }
    }
    const restoreColdSelection = () => {
      if (!ownsColdSelection()) return true // nothing we may roll back
      try { return this.controller._trySelectModel(agent, activeEffective.planner)?.ok === true } catch { return false }
    }
    const restoreSelection = () => {
      if (coldArchiveLedger) return restoreColdSelection()
      if (owner !== 'self' && executorSelections.get(rt) === submitToken.attempt && sameScope()
          && (rt.configGen || 0) === submitToken.configGen && state.phase === 'planning') {
        this.controller._trySelectModel(agent, activeEffective.planner)
      }
    }
    if (!shellReady()) {
      restoreSelection()
      return { ok: false, action, error: SHELL_UNAVAILABLE }
    }
    if (coldArchiveLedger) {
      let archived, ready = false
      try {
        archived = await this.tryArchiveColdRestartPendingAction(sessionId, coldArchiveLedger, rt, state)
        checkBase = archived?.record
        ready = archived?.archived === true && !rt.contractCancelled && validateSubmitContext(owner).ok
          && (owner === 'self' || ownsColdSelection())
      } catch { /* An uncertain archive is not permission to execute. */ }
      if (!ready) {
        if (!restoreColdSelection()) {
          return { ok: false, action, error: 'Failed to restore Planner after cold restart; no execution authorized.' }
        }
        if (archived?.archived) return { ok: false, action, error: 'Submission expired during cold restart recovery; no execution authorized.' }
        return { ok: false, action: 'submit', error: `Unresolved pending contract action (${coldArchiveLedger.pendingActionId}); settle or reconcile before new dispatch.` }
      }
    }

    const prevContract = rt.contract
    const prevTracker = rt.contractTracker
    const prevModified = new Set([...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || [])])
    const prevVerifiedDigests = rt.contractLastVerifiedDigests
    const prevCheckDigests = new Map(rt.contractCheckVerifiedDigests || [])
    const isSameTask = Boolean(prevContract && prevContract.taskId === val.contract.taskId)
    const contract = { ...val.contract, owner, sessionId, userRequestedReview: Boolean(rt.contractUserRequestedReview),
      requestedArtifacts: requestedArtifactsSubmit, artifactBaseline: baselineFs }
    // Initial IDs use a millisecond timestamp. A genuinely new task must
    // not accidentally reuse the previous generation's stop fence.
    if (!prevContract && persistedLedger?.taskId === contract.taskId) contract.taskId = `task-${randomUUID()}`
    if (awaitingCheckPlan) {
      contract.awaitingCheckPlan = true
      contract.artifactIntent = artifactIntent
    }
    if (executionPlan) {
      contract.executionPlan = executionPlan
      contract.checks = [{ ...contract.checks[0], command: executionPlan.command, cwd: executionPlan.cwd }]
    }
    const tracker = new EvidenceTracker(contract)
    let carriedOverVerifiedDigests = null
    const nextCheckVerifiedDigests = new Map()
    if (isSameTask && prevTracker) {
      const prevTargets = [...(prevContract.writeTargets || [])].sort()
      const nextTargets = [...(contract.writeTargets || [])].sort()
      const targetsChanged = JSON.stringify(prevTargets) !== JSON.stringify(nextTargets)
      const prevItemMap = new Map((prevContract.items || []).map((it) => [it.id, it]))
      const changedItemCheckIds = new Set()
      for (const it of contract.items || []) {
        const oldIt = prevItemMap.get(it.id)
        const changed = !oldIt
          || oldIt.quote !== it.quote
          || oldIt.expect !== it.expect
          || (oldIt.verifyBy || (oldIt.judgment ? 'human' : 'machine')) !== (it.verifyBy || (it.judgment ? 'human' : 'machine'))
          || Boolean(oldIt.judgment) !== Boolean(it.judgment)
          || (oldIt.deliverAt || null) !== (it.deliverAt || null)
          || JSON.stringify(oldIt.checks || []) !== JSON.stringify(it.checks || [])
        if (changed) {
          for (const cid of it.checks || []) changedItemCheckIds.add(cid)
        }
      }
      const verifiedCheckIds = new Set()
      const useLegacyFallback = prevCheckDigests.size === 0
      if (!targetsChanged && baseline?.ok && rt.workspaceRoot && contract.writeTargets.length > 0) {
        for (const c of contract.checks || []) {
          const chkDigests = prevCheckDigests.get(c.id) || (useLegacyFallback ? prevVerifiedDigests : null)
          if (chkDigests && digestsEqual(baselineDigests, chkDigests)) {
            verifiedCheckIds.add(c.id)
            nextCheckVerifiedDigests.set(c.id, chkDigests)
          }
        }
        if (contract.verifyCommand) {
          const regDigests = prevCheckDigests.get('__repo_regression__') || (useLegacyFallback ? prevVerifiedDigests : null)
          if (regDigests && digestsEqual(baselineDigests, regDigests)) {
            verifiedCheckIds.add('__repo_regression__')
            nextCheckVerifiedDigests.set('__repo_regression__', regDigests)
          }
        }
      }
      const verifiedDigestsMatch = verifiedCheckIds.size > 0
      const carryRes = tracker.carryOverOnRevision(prevTracker, {
        nextContract: contract,
        targetsChanged,
        verifiedDigestsMatch,
        verifiedCheckIds,
        changedItemCheckIds,
      })
      for (const cid of carryRes.invalidatedChecks || []) {
        nextCheckVerifiedDigests.delete(cid)
      }
      if (carryRes.invalidatedRegression) {
        nextCheckVerifiedDigests.delete('__repo_regression__')
      }
      if (nextCheckVerifiedDigests.size > 0 && prevVerifiedDigests && digestsEqual(baselineDigests, prevVerifiedDigests)) {
        carriedOverVerifiedDigests = prevVerifiedDigests
      }
    }
    const baseQuotas = settledPendingRecord?.remainingActions || persistedLedger?.remainingActions || rt.contractQuotas
    const baseDedup = settledPendingRecord?.dedupedFailures || persistedLedger?.dedupedFailures || rt.contractDedupedFailures
    const contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(isSameTask ? baseQuotas : {}) }
    const contractDedupedFailures = isSameTask && Array.isArray(baseDedup) ? [...baseDedup] : []
    if (needsShell) {
      // A staged check is not execution authority. Re-check the agent after
      // persistence, before publishing either a contract or a handoff.
      const staged = { contract, contractTracker: tracker, contractQuotas, contractDedupedFailures }
      const undo = shellReady() && await this.stageCheckState(sessionId, checkBase, staged, { verificationStatus: 'pending' })
      if (!undo || !validateSubmitContext(owner).ok || rt.contract !== prevContract || exec.signal?.aborted ||
          (modelControl && !ownsColdSelection()) ||
          (executionPlan && checkPlanDrift(executionPlan, agent, rt.workspaceRoot, undefined, this.controller.getWorkingDirectory?.()))) {
        restoreSelection()
        if (undo && sameScope()) await undo()
        return { ok: false, action: 'submit', error: 'Plan binding failed or expired; no execution authorized.' }
      }
      if (executionPlan) this.observePlan(executionPlan, effective, 'bound', { callId: exec.callId })
    }
    rt.contract = contract
    if (executionPlan) rt.checkPlanGate = { plan: executionPlan }
    else if (awaitingCheckPlan) rt.checkPlanGate = { scopeOnly: true }
    else if (submitToken.gate && rt.checkPlanGate === submitToken.gate) rt.checkPlanGate = null
    clearApprovalInvalidForNewAttempt(rt)
    rt.checkDispatch = null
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
    rt.contractWriteLocked = false
    rt.contractEscalation = null
    rt.contractAwaitingReview = false
    rt.contractSeenFailedChecks?.clear()
    rt.contractPendingWriteCalls?.clear()
    rt.contractPendingExecReadCalls?.clear()
    rt.contractQuotas = contractQuotas
    rt.contractDedupedFailures = contractDedupedFailures
    if (isSameTask) {
      rt.contractAdjudicationDone = Boolean(rt.contractAdjudicationDone || pendingSettleKind === 'planner_adjudicate')
    } else {
      returnedFiles.delete(rt)
      rt.contractAdjudicationDone = false
      rt.contractPermissionDenied = false
      rt.contractMissingCreds = false
      rt.contractTransientInfraError = false
      rt.contractCheckCallMap?.clear()
      rt.contractCallOwners?.clear()
    }
    rt.contractLatestReview = null
    rt.contractBaselineDigests = baselineDigests
    rt.contractLastVerifiedDigests = carriedOverVerifiedDigests
    rt.contractCheckVerifiedDigests = nextCheckVerifiedDigests
    rt.contractUnknownSideEffects = false
    rt.contractBackgroundChecks?.clear()
    rt.targetFiles = contract.writeTargets.slice()
    rt.modifiedFiles.clear()
    if (isSameTask) {
      for (const mp of prevModified) rt.modifiedFiles.add(mp)
    }
    rt.hadExecutedInTurn = true
    rt.turnOutcomeRecorded = false
    rt.hadContractInTurn = true
    if (!isSameTask) {
      rt.hadContractLocalFixInTurn = false
    }
    rt.contractOutcomeInTurn = null
    rt.handoffReviewHint = contract.reviewHint
    const hasCoverageFlag = (contract.checks || []).some((c) => COVERAGE_FLAG_RE.test(c.command || ''))
    const coverageRequested = requestedArtifactsSubmit.coverage
    const coverageAdvisory = hasCoverageFlag && !coverageRequested
      ? ' | Advisory: avoid --coverage/--cov unless requested, or remove untracked coverage artifacts before concluding.'
      : ''
    const submitShellLabel = executionPlan?.shell === 'pwsh' ? 'foreground PowerShell (pwsh)' : 'foreground Bash'
    const submitGuidance = executionPlan
      ? `Use only ExecutionPlan.command verbatim in ${submitShellLabel} at ExecutionPlan.cwd after edits. Do not run originalCommand. Stop on denial.${planText}`
      : `${formatContractSubmitGuidance(contract)}${coverageAdvisory}${isolationAdvice.advisoryText || ''}`

    if (owner === 'self') {
      rt.plannerSelfExecuting = true
      rt.executedSelfInTurn = true
      rt.plannerSelfSteps = 0
      rt.plannerSelfModifiedFiles.clear()
      state.activePlan = contract.plan
      state.activePlanSummary = contract.summary
      state.entered = true
      state.updatedAt = Date.now()
      if (!needsShell) await this.persistState(sessionId, rt, { workStatus: 'running', verificationStatus: 'pending' })
      if (stopped()) return inactive
      this.store.pushHistory(sessionId, {
        type: 'planner_self_execute',
        fromModel: formatRoute(effective.planner),
        toModel: formatRoute(effective.planner),
        summary: contract.summary,
      })
      this.store.scheduleSave()
      this.controller.syncSessionPhaseTools?.(sessionId, agent)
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

    commitPhaseTransition(state, 'executing')
    state.activePlan = contract.plan
    state.activePlanSummary = contract.summary
    state.executorStepsSinceReview = 0
    state.handoffsInTurn += 1
    state.totalHandoffs += 1
    state.entered = true
    state.updatedAt = Date.now()
    if (!needsShell) await this.persistState(sessionId, rt, { workStatus: 'running', verificationStatus: 'pending' })
    if (stopped()) return inactive
    this.store.pushHistory(sessionId, {
      type: 'handoff',
      fromModel: formatRoute(effective.planner),
      toModel: formatRoute(effective.executor),
      summary: contract.summary,
    })
    this.store.scheduleSave()
    this.controller.syncSessionPhaseTools?.(sessionId, agent)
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
}
