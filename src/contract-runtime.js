import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join, relative, resolve } from 'node:path'

import { formatRoute, validateRouteAvailable } from './catalog.js'
import {
  applyContractBind,
  applyContractReview,
  CONTRACT_TOOL,
  evaluateContractEligibility,
  formatContractEscalationPacket,
  formatContractSubmitGuidance,
  resolveContractOwner,
  validateContractEscalate,
  validateContractSubmit,
} from './contract.js'
import { decide, DEFAULT_CONTRACT_QUOTAS, evaluateContractRisks, evaluateContractSpin } from './decision.js'
import { computeSafeInputDigests, digestsEqual, EVIDENCE_STATUS, EvidenceTracker, isSensitivePath } from './evidence.js'
import { analyzePlanCoverage, detectTouchedTestFiles } from './policy.js'
import { parseUsdToPico } from './pricing.js'
import {
  detectMutatingShellCommand,
  extractShellCommand,
  extractVerifySubcommands,
  matchVerifyCommand,
  MUTATING_TOOLS,
  SHELL_TOOLS,
} from './protocol.js'
import { extractModifiedFilePaths, normalizeFilePath } from './workers.js'
import { checkDispatch, checkPlanDrift, CommandChangeDenied, needsCheckBinding, prepareCheckPlan } from './check-plan.js'

const REVIEW_QUESTION_ID = 'orchestrator-plan-review'
const APPROVE_LABEL = 'Approve'
const KEEP_PLANNING_LABEL = 'Keep planning'
import {
  adviseContractArtifactIsolation,
  detectRequestedArtifacts,
  evaluateRequestedDeliverables,
  scanFilesystemArtifactDigests,
} from './artifact-isolation.js'
const COVERAGE_FLAG_RE = /(?:^|\s)(?:--coverage\b|--cov\b|nyc\b)/i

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
    contractToolCallBindings: new Map(),
    contractCheckCallMap: new Map(),
    contractCallOwners: new Map(),
  }
}

/** Reset contract-mode runtime fields on turn/phase reset. */
export function resetContractRuntimeFields(rt) {
  if (!rt) return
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
  rt.contractCheckCallMap?.clear()
  rt.contractCallOwners?.clear()
}

/**
 * Contract-mode runtime extracted from OrchestratorController (`v0.9.1 M1`).
 * Delegates host/session helpers via `this.controller` while keeping dynamic test stubs live.
 */
export class ContractRuntime {
  constructor(controller) {
    this.controller = controller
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
    if ((effective?.executionMode || 'auto') !== 'auto') return false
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
      turnSeq: rt.userTurnSeq || 0,
      configGen: rt.configGen || 0,
      ts: Date.now(),
    })
    rt.contractToolCallBindings.set(callId, binding)
    return binding
  }

  getContractToolRole(agent) {
    if (!agent?.id || this.controller.isSubagentSession(agent)) return null
    if (!this.isContractPathActive(agent.id)) return null
    const state = this.store.getSession(agent.id)
    const rt = this.runtime.get(agent.id)
    if (state?.phase === 'reviewing') return 'reviewer'
    if (this.isContractExecutionActive(agent.id)) {
      const hasUnbound = Array.isArray(rt?.contract?.checks) && rt.contract.checks.some((c) => !(c?.bound && c?.command))
      return hasUnbound ? 'executor_unbound' : 'executor_bound'
    }
    if (rt?.contractAwaitingReview && rt?.contract) return 'planner_review'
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

  syncReadDigests(workspaceRoot, relPaths = []) {
    if (!workspaceRoot || !existsSync(workspaceRoot)) return {}
    let realRoot
    try {
      realRoot = realpathSync(workspaceRoot)
    } catch {
      return {}
    }
    const out = {}
    for (const rawPath of relPaths) {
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
    const res = await this.contracts.reconcileAbandonPendingAction(sessionId, {
      taskId: persistedLedger.taskId,
      generation: Number(persistedLedger.generation || 1),
      actionId: persistedLedger.pendingActionId,
      reason: 'cold_restart_superseded_by_new_turn',
    })
    if (!res?.ok) return { archived: false }
    rt.coldRestartPendingInfo = null
    this.store.pushHistory(sessionId, {
      type: 'cold_restart_archived',
      fromModel: '(contract)',
      toModel: '(planner)',
      summary: `Archived stale cold-restart pending action ${persistedLedger.pendingActionId} as abandoned_unverified before new turn`,
    })
    this.store.scheduleSave()
    return { archived: true }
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
      this.controller._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      rt.plannerSelfExecuting = false
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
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
      if (!beg?.ok) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: sum.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['spin_escalated', beg?.error || 'ledger_begin_failed'],
          outcome: 'pause',
        }).catch(() => false)
        this.controller._finalizeTurn(state, rt)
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
    await this.persistState(sessionId, rt, {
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

  handleTurnCancelled(sessionId, effective, state, rt) {
    rt.contractCancelled = true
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
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        const liveAgent = this._agents.get(sessionId)
        if (liveAgent) this.controller._trySelectModel(liveAgent, effective.planner)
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
    if (!rt?.contract?.executionPlan || rt.checkDispatch?.state !== 'admitted' || rt.checkDispatch.callId !== exec.callId) return
    rt.checkDispatch.state = 'started'
    this.trackToolCall(exec.agent.id, rt, exec.callId, exec.name, exec.arguments, true)
    return true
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
      const effectiveCallWorkdir = callWorkdir
        ? resolve(rt.workspaceRoot || '.', callWorkdir)
        : (rt.workspaceRoot ? resolve(rt.workspaceRoot) : null)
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
          effectiveCallWorkdir,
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
          preDigests: rt.workspaceRoot && modPaths.length > 0 ? this.syncReadDigests(rt.workspaceRoot, modPaths) : null,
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
    if (isErr || repairCode) {
      if (/\b(?:401|403|unauthorized|missing credentials|api[_ ]?key)\b/i.test(rawMsg)) {
        rt.contractMissingCreds = true
      } else if (!hasExplicitCheckEnvBlock && /\b(?:permission denied|eperm|eacces|approval denied|sandbox denied)\b/i.test(rawMsg)) {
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
        const postDigests = this.syncReadDigests(rt.workspaceRoot, pendingWrite.paths)
        if (!digestsEqual(pendingWrite.preDigests, postDigests)) {
          rt.contractStepHadProgress = true
        }
      } else {
        rt.contractStepHadProgress = true
      }
    }
    if (pendingExecRead && !isErr && !repairCode && !structured?.isError && !structured?.sandboxDenied && !structured?.envBlocked) {
      const diskDigest = rt.workspaceRoot ? this.syncReadDigests(rt.workspaceRoot, [pendingExecRead.path])[pendingExecRead.path] : null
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
      ? this.syncReadDigests(rt.workspaceRoot, rt.contract.writeTargets)
      : null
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
        inputDigests: currentTargetDigests,
        cwd: structured?.cwd || mapped.effectiveCallWorkdir || null,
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
      const snapDigests = currentTargetDigests || this.syncReadDigests(rt.workspaceRoot, rt.contract.writeTargets || [])
      rt.contractLastVerifiedDigests = snapDigests
      for (const cid of passedCheckIds) {
        rt.contractCheckVerifiedDigests?.set(cid, snapDigests)
      }
    }
    return { activeContract: true, belongsToActiveTask: true }
  }

  async persistState(sessionId, rt, extra = {}) {
    if (!this.contracts || !rt?.contract || !rt?.contractTracker) return true
    const summary = rt.contractTracker.summarize({
      latestReview: rt.contractLatestReview,
      contractRev: rt.contract.contractRev,
      workRev: rt.contract.workRev,
    })
    return this.contracts.saveSession(sessionId, {
      taskId: rt.contract.taskId,
      generation: rt.contract.generation,
      contractRev: rt.contract.contractRev,
      workRev: rt.contract.workRev,
      owner: rt.contract.owner,
      workStatus: extra.workStatus || 'running',
      verificationStatus: extra.verificationStatus || 'partial',
      artifactVerdict: extra.artifactVerdict,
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
    })
  }

  async runTurnStopping(agent, effective, state, rt, signal = null) {
    const sessionId = agent.id
    const tracker = rt.contractTracker
    const contract = rt.contract
    if (!tracker || !contract) return false
    if (signal?.aborted) rt.contractCancelled = true

    // Check external/equal-length tampering against EVERY passed after check's own verified digests (including __repo_regression__)
    const passedChecksForDigest = [
      ...[...tracker.checks.values()].filter((c) => c.when !== 'before' && c.status === EVIDENCE_STATUS.PASSED),
      ...(tracker.regression?.status === EVIDENCE_STATUS.PASSED ? [tracker.regression] : []),
    ]
    const hasPerCheckDigests = passedChecksForDigest.some((c) => rt.contractCheckVerifiedDigests?.has(c.id))
    if (!rt.contractCancelled && rt.workspaceRoot && (hasPerCheckDigests || rt.contractLastVerifiedDigests) && (contract.writeTargets || []).length > 0) {
      const current = await computeSafeInputDigests(rt.workspaceRoot, contract.writeTargets)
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

    const summary = tracker.summarize()
    const ledger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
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
        this.controller._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
      if (this.contracts) {
        const settled = await this.contracts.settleAction(sessionId, activePendingId)
        if (!settled?.ok) {
          await this.persistState(sessionId, rt, {
            workStatus: 'paused',
            verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
            riskIds: ['pending_action_settle_failed', settled?.error || 'settle_failed'],
            pendingActionId: activePendingId,
            outcome: 'pause',
          })
          this.controller._finalizeTurn(state, rt)
          state.phase = 'planning'
          state.executorStepsSinceReview = 0
          state.updatedAt = Date.now()
          this.controller._trySelectModel(agent, effective.planner)
          this.store.scheduleSave()
          return false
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
      this.controller._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }
    if (activePendingId) {
      if (summary.inFlightCount > 0) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['pending_action_in_flight'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        this.controller._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
      const hasMatchingResult = Boolean(
        pendingMeta
        && pendingMeta.actionId === activePendingId
        && pendingMeta.observedMatchingResult === true,
      )
      if (!hasMatchingResult) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: ['pending_action_unconfirmed'],
          pendingActionId: activePendingId,
          outcome: 'pause',
        })
        this.controller._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
        this.store.scheduleSave()
        return false
      }
      if (this.contracts) {
        const settled = await this.contracts.settleAction(sessionId, activePendingId)
        if (!settled?.ok) {
          await this.persistState(sessionId, rt, {
            workStatus: 'paused',
            verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
            riskIds: ['pending_action_settle_failed', settled?.error || 'settle_failed'],
            pendingActionId: activePendingId,
            outcome: 'pause',
          })
          this.controller._finalizeTurn(state, rt)
          state.phase = 'planning'
          state.executorStepsSinceReview = 0
          state.updatedAt = Date.now()
          this.controller._trySelectModel(agent, effective.planner)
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
      await this.persistState(sessionId, rt, {
        workStatus: 'paused',
        verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
        riskIds: ['contract_mode_disabled'],
        outcome: 'pause',
      })
      this.controller._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }

    const modFiles = [...(rt.modifiedFiles || []), ...(rt.plannerSelfModifiedFiles || [])]
    const cov = analyzePlanCoverage(contract.writeTargets, modFiles, rt.workspaceRoot)
    const oobFiles = this.controller._filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
    const current = await scanFilesystemArtifactDigests(rt.workspaceRoot)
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
    const snapshot = {
      owner: contract.owner,
      checks: [...tracker.checks.values()],
      itemStates: summary.itemStates,
      regressionStatus: summary.regressionStatus,
      hasRegressionCommand: Boolean(tracker.regression?.command),
      inFlightCalls: summary.inFlightCount,
      unknownSideEffects: Boolean(rt.contractUnknownSideEffects || (rt.contractBackgroundChecks?.size || 0) > 0),
      userEditConflict: tracker.userEditConflict,
      cancelled: rt.contractCancelled,
      approvalInvalid: rt.contractApprovalInvalid,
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

    const decision = decide(snapshot)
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
      this.controller._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }
    if (decision.deductKey && isExecutionAction) {
      const execAuth = this.canDispatchExecutionAction(agent, effective, state, rt, contract)
      if (!execAuth.ok) {
        await this.persistState(sessionId, rt, {
          workStatus: 'paused',
          verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
          riskIds: [...decision.reasonCodes, execAuth.reason],
          outcome: 'pause',
        })
        this.controller._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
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
            this.controller._finalizeTurn(state, rt)
            state.phase = 'planning'
            state.executorStepsSinceReview = 0
            rt.plannerSelfExecuting = false
            state.updatedAt = Date.now()
            this.controller._trySelectModel(agent, effective.planner)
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
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        rt.plannerSelfExecuting = false
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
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
        this.controller._finalizeTurn(state, rt)
        state.phase = 'planning'
        state.executorStepsSinceReview = 0
        state.updatedAt = Date.now()
        this.controller._trySelectModel(agent, effective.planner)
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
      agent.steer(this.freezeContractNotice(`[orchestrator: contract infra_recover] Retry check(s) after transient infrastructure error (keep same owner=${contract.owner}):\n${cmdLines}`))
      return true
    }

    if (decision.action === 'executor_supplement_checks' || decision.action === 'executor_local_fix') {
      const prevWave = rt.contractWave
      rt.contractWave += 1
      const targetChecks = [...tracker.checks.values()].filter((c) => decision.evidenceIds.includes(c.id))
      if (decision.evidenceIds.includes('__repo_regression__') && tracker.regression) {
        targetChecks.push(tracker.regression)
      }
      const cmdLines = targetChecks.map((c) => {
        const rawCmd = c.command || '(bind first)'
        const shortCmd = rawCmd.length > 160 ? `${rawCmd.slice(0, 157)}...` : rawCmd
        return `- ${c.id} (${c.status}${c.reason ? `: ${c.reason}` : ''}): \`${shortCmd}\``
      }).join('\n')
      const verb = decision.action === 'executor_supplement_checks'
        ? 'Run each missing/stale check separately (do NOT combine checks)'
        : 'Fix failing check(s) and re-run each check separately'
      const committed = await commitAndCheckDispatch(
        { workStatus: 'running', verificationStatus: 'pending', ...(pendingActionId ? { pendingActionId } : {}) },
        prevWave,
      )
      if (!committed.ok) return committed.result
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
      rt.hadContractLocalFixInTurn = true
      this.controller._trySelectModel(agent, effective.planner)
      state.phase = 'planning'
      rt.plannerSelfExecuting = false
      rt.contractAdjudicationDone = true
      agent.steer?.(this.freezeContractNotice(`[orchestrator: contract adjudicate] Persistent failure on (${decision.evidenceIds.join(', ')}). Provide a targeted technical ruling and re-submit or instruct the Executor.`))
      return true
    }

    if (decision.action === 'final_review') {
      const useDedicated = Boolean(reviewerRoute && reviewerAvail.ok)
      const targetRoute = useDedicated ? reviewerRoute : effective.planner
      this.controller._trySelectModel(agent, targetRoute)
      state.phase = useDedicated ? 'reviewing' : 'planning'
      rt.plannerSelfExecuting = false
      rt.contractAwaitingReview = true
      rt.reviewRoundsInTurn = (rt.reviewRoundsInTurn || 0) + 1
      await this.persistState(sessionId, rt, { workStatus: 'reviewing', verificationStatus: 'pending_review' })
      const reviewItemIds = summary.itemStates.filter((i) => i.status === 'review_pending').map((i) => i.id)
      const reviewItemsNote = reviewItemIds.length > 0 ? ` Reviewer-verified item(s): ${reviewItemIds.join(', ')}.` : ''
      agent.steer?.(this.freezeContractNotice(`[orchestrator: contract final_review] Verified ${summary.verifiedCount}/${summary.totalItems}.${reviewItemsNote} Read-only review required for taskId=${contract.taskId}, contractRev=${contract.contractRev}, workRev=${contract.workRev}. Call ${CONTRACT_TOOL}({ action: "review", ... }).`))
      return true
    }

    if (decision.action === 'deliver_done') {
      const saved = await this.persistState(sessionId, rt, {
        artifactVerdict,
        workStatus: 'done',
        verificationStatus: 'verified',
        outcome: 'verified',
      })
      rt.contractOutcomeInTurn = saved ? 'verified' : 'unverified'
      this.controller._finalizeTurn(state, rt)
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.updatedAt = Date.now()
      this.controller._trySelectModel(agent, effective.planner)
      this.store.scheduleSave()
      return false
    }

    // pause / pause_env / pause_awaiting_reviewer / settle_partial / freeze_and_escalate / wait_or_block
    await this.persistState(sessionId, rt, {
      artifactVerdict,
      workStatus: 'paused',
      verificationStatus: summary.verifiedCount > 0 ? 'partial' : 'unverified',
      riskIds: decision.reasonCodes,
      outcome: decision.action,
    })
    this.controller._finalizeTurn(state, rt)
    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    state.updatedAt = Date.now()
    this.controller._trySelectModel(agent, effective.planner)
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

  async reconcilePendingAction(sessionId, { mode, taskId, generation, actionId, agent = null, reason = 'user_abandoned' } = {}) {
    if (mode !== 'settle' && mode !== 'abandon') {
      return { ok: false, error: `Unsupported reconcile mode "${String(mode)}".` }
    }
    const info = await this.inspectReconcile(sessionId, { agent })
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

    const rt = this.controller._runtimeFor(sessionId)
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
      const state = this.store.getSession(sessionId)
      if (state && Array.isArray(state.unconfirmedColdRestartWorkers) && state.unconfirmedColdRestartWorkers.length > 0) {
        state.unconfirmedColdRestartWorkers = []
      }
      rt.coldRestartPendingInfo = null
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
    const state = this.store.getSession(sessionId)
    if (state && Array.isArray(state.unconfirmedColdRestartWorkers) && state.unconfirmedColdRestartWorkers.length > 0) {
      state.unconfirmedColdRestartWorkers = []
    }
    rt.coldRestartPendingInfo = null
    this.store.pushHistory(sessionId, {
      type: 'contract_reconcile_abandon',
      summary: `Abandoned pending action ${actionId} (unverified)`,
    })
    this.store.scheduleSave()
    return { ok: true, idempotent: Boolean(res.idempotent), mode: 'abandon', record: res.record }
  }

  async askCheckApproval(contract, owner, route, planText, exec, rt, scopeOnly = false) {
    const gate = rt.checkPlanGate
    const userQuestions = this.controller.getUserQuestions()
    if (typeof userQuestions?.ask !== 'function') return 'Plan approval is enabled but no user-question provider is available.'
    try {
      const answer = await userQuestions.ask({
        questions: [{
          id: REVIEW_QUESTION_ID,
          header: 'Orchestrator Contract Approval',
          question: `Approve ${scopeOnly ? 'scope only for ' : ''}${owner} (${formatRoute(route)}) for ${contract.summary}?`,
          detail: `Targets: ${contract.writeTargets.join(', ') || '(none)'}\nChecks: ${contract.checks.map(c => `${c.id}(${c.when})`).join(', ')}${planText}`,
          options: [
            { label: APPROVE_LABEL, description: scopeOnly ? 'Approve scope only; no shell permission.' : `Approve ${owner} execution.` },
            { label: KEEP_PLANNING_LABEL, description: 'Stay in Planning and revise.' },
          ],
        }],
        agent: exec.agent, signal: exec.signal,
      })
      const items = (answer?.answers || []).filter(a => a.id === REVIEW_QUESTION_ID)
      const item = items.length === 1 ? items[0] : undefined
      if (item?.selected?.length !== 1 || item.selected[0] !== APPROVE_LABEL || item.custom !== undefined) {
        return 'User chose to keep planning.'
      }
      return null
    } catch (err) {
      if (err?.code === 'ASK_CANCELLED' && rt.checkPlanGate === gate && (!gate || this.runtime.get(exec.agent.id) === rt)) {
        rt.contractCancelled = true
        exec.concludeTurn?.()
        return 'Cancelled by user'
      }
      return 'Plan approval unavailable.'
    }
  }

  async bindCheckPlan(candidate, exec, rt, effective) {
    const previous = rt.contract
    const gate = rt.checkPlanGate
    const { sessionId, owner, workRev, artifactBaseline } = previous
    const fail = error => ({ ok: false, action: 'bind', error })
    const expired = 'Final plan invalidated; no execution authorized. Re-plan.'
    const turn = rt.userTurnSeq, configGen = rt.configGen || 0
    const route = owner === 'self' ? effective.planner : effective.executor
    const active = () => {
      const current = this.store.getEffective(sessionId)
      return !exec.signal?.aborted && this.runtime.get(sessionId) === rt && rt.checkPlanGate === gate &&
        rt.contract === previous && previous.workRev === workRev &&
        !rt.contractWriteLocked && !rt.contractApprovalInvalid && !rt.contractCancelled && !rt.checkDispatch &&
        !rt.contractTracker.pendingCalls.size && !rt.contractPendingActionId && rt.userTurnSeq === turn &&
        (rt.configGen || 0) === configGen && this.isContractExecutionActive(sessionId) && this.controller.isReady(current) &&
        current.contractMode === 'on' && current.executionMode === 'auto' &&
        Boolean(current.requireUserApproval) === Boolean(effective.requireUserApproval) &&
        formatRoute(owner === 'self' ? current.planner : current.executor) === formatRoute(route) &&
        validateRouteAvailable(this.llm, route).ok
    }
    if (!active() || !gate?.scopeOnly || !this.contracts || !artifactBaseline?.ok || this.contracts.isReadOnlyProtected(sessionId)) return fail(expired)
    let plan
    try {
      plan = prepareCheckPlan(candidate, { userText: previous.artifactIntent, workspaceRoot: rt.workspaceRoot,
        owner, sessionId, configGen, requireUserApproval: effective.requireUserApproval })
    } catch (err) { return fail(err instanceof CommandChangeDenied ? err.message : expired) }
    if (!plan) return fail('No safe final test plan. Submit a new contract instead.')
    const sameOutputs = async () => {
      const now = await scanFilesystemArtifactDigests(rt.workspaceRoot)
      return now.ok && ['kinds', 'digests', 'links'].every(key => now[key].size === artifactBaseline[key].size &&
        [...now[key]].every(([path, value]) => artifactBaseline[key].get(path) === value)) &&
        active() && !checkPlanDrift(plan, exec.agent, rt.workspaceRoot)
    }
    if (!await sameOutputs() || !active()) return fail(expired)
    const source = { action: 'bind', callId: exec.callId }
    this.observePlan(plan, effective, 'planned', source)
    const planText = `\nExecutionPlan: ${JSON.stringify(plan)}`
    if (effective.requireUserApproval) {
      const error = await this.askCheckApproval(candidate, owner, route, planText, exec, rt)
      if (error) return fail(error)
    }
    if (!await sameOutputs() || !active()) return fail(expired)
    this.observePlan(plan, effective, 'confirmed', { ...source, via: plan.approval })
    const contract = { ...candidate, awaitingCheckPlan: false, executionPlan: plan,
      checks: [{ ...candidate.checks[0], command: plan.command, cwd: plan.cwd }] }
    const contractTracker = new EvidenceTracker(contract)
    const staged = { ...rt, contract, contractTracker }
    const saved = await this.persistState(sessionId, staged, { verificationStatus: 'pending' }).catch(() => false)
    if (!saved || !await sameOutputs() || !active()) {
      if (saved && rt.contract === previous && rt.checkPlanGate === gate) await this.persistState(sessionId, rt, { verificationStatus: 'pending' })
      return fail(expired)
    }
    rt.contract = contract
    rt.checkPlanGate = { plan }
    rt.contractTracker = contractTracker
    rt.contractStepHadProgress = true
    this.observePlan(plan, effective, 'bound', source)
    return { ok: true, action: 'bind', taskId: plan.taskId, contractRev: plan.contractRev, workRev, owner,
      summary: `Bound ${plan.checkId}. Use only ExecutionPlan.command verbatim in foreground Bash at ExecutionPlan.cwd after edits. Stop on denial.${planText}` }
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
    const bound = exec?.callId ? (rt.contractToolCallBindings?.get(exec.callId) || null) : null
    if (exec?.callId) rt.contractToolCallBindings?.delete(exec.callId)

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
      const callerRole = state.phase === 'executing' ? 'executor' : (rt.plannerSelfExecuting ? 'planner_self' : state.phase)
      const res = applyContractBind(rt.contract, args, {
        callerRole,
        taskId: args?.taskId ?? bound?.taskId,
        contractRev: args?.contractRev ?? bound?.contractRev,
      })
      if (!res.ok) return { ok: false, action: 'bind', error: res.error }
      if (rt.contract.awaitingCheckPlan) {
        const scope = rt.contract
        if (rt.bindingCheckPlan === scope) return { ok: false, action, error: 'A binding is already in progress.' }
        rt.bindingCheckPlan = scope
        try { return await this.bindCheckPlan(res.contract, exec, rt, effective) } finally {
          if (rt.bindingCheckPlan === scope) rt.bindingCheckPlan = null
        }
      }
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
        await this.persistState(sessionId, rt)
        rt.contractStepHadProgress = true
      }
      const alreadyList = res.alreadyBoundIds || []
      const boundChecksForAdvice = res.boundIds
        .map((cid) => rt.contract.checks.find((c) => c.id === cid))
        .filter(Boolean)
      const requestedForBind = detectRequestedArtifacts({
        userText: rt?.lastUserText || '',
        summary: rt.contract.summary || '',
        plan: rt.contract.plan || '',
        writeTargets: rt.contract.writeTargets || [],
        items: rt.contract.items || [],
      })
      const bindIsolationAdvice = adviseContractArtifactIsolation({
        checks: boundChecksForAdvice,
        workdir: rt.workspaceRoot || '',
        getIsoRoot: () => this.controller.artifactIsolation?.getSessionRoot(sessionId) || '',
        requested: requestedForBind,
        baselineDigests: rt.contract.artifactBaseline?.digests || new Map(),
      })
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
      rt.contractLatestReview = res.reviewRecord
      rt.contractAwaitingReview = false
      rt.contractStepHadProgress = true
      if (res.reviewRecord.verdict === 'changes_requested') {
        rt.hadReviewReworkInTurn = true
      }
      await this.persistState(sessionId, rt)
      return {
        ok: true,
        action: 'review',
        taskId: rt.contract.taskId,
        contractRev: rt.contract.contractRev,
        workRev: rt.contract.workRev,
        summary: `Review ${res.reviewRecord.verdict}`,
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
        if (this.contracts && pendingActionId) {
          const aborted = await this.contracts.abortUnstartedAction(sessionId, {
            taskId: token.taskId,
            generation: token.generation,
            actionId: pendingActionId,
            remainingActions: token.remainingActions,
            dedupedFailures: token.dedupedFailures,
            reason: rollbackReason,
          }).catch(() => ({ ok: false }))
          if (aborted?.ok) {
            if (rt.contractPendingActionId === pendingActionId) {
              rt.contractPendingActionId = null
              rt.contractPendingAction = null
            }
            rt.contractQuotas = { ...token.remainingActions }
            rt.contractDedupedFailures = [...token.dedupedFailures]
          } else {
            const committed = await this.contracts.readCommitted(sessionId).catch(() => this.contracts.getCached(sessionId))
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

      state.phase = 'planning'
      rt.plannerSelfExecuting = false
      state.executorStepsSinceReview = 0
      rt.contractWriteLocked = false
      state.updatedAt = Date.now()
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

    if (state.phase !== 'planning' && state.phase !== 'reviewing') {
      return { ok: false, action: 'submit', error: `submit is only allowed in Planning or Reviewing phase (current: ${state.phase}).` }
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

    const routeKey = (r) => `${r?.provider || ''}/${r?.model || ''}@${r?.reasoningEffort || ''}`
    const submitToken = {
      state,
      gate: rt.checkPlanGate,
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
        || this.runtime.get(sessionId) !== rt || rt.checkPlanGate !== submitToken.gate
        || (submitToken.gate && rt.contractCancelled)
        || !this.controller.isReady(curEffective)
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

    // A superseded approval must not poison a newer task. Controlled attempts
    // already deny dispatch until the current attempt publishes its own plan.
    const invalidateApproval = () => {
      if (effective.requireUserApproval && !submitToken.gate && !rt.checkPlanGate &&
          (rt.userTurnSeq || 0) === submitToken.turnSeq) rt.contractApprovalInvalid = true
    }
    const persistedLedger = this.contracts ? await this.contracts.readCommitted(sessionId) : null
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
    const targetRoute = owner === 'self' ? effective.planner : effective.executor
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
    }
    let executionPlan, awaitingCheckPlan
    try {
      awaitingCheckPlan = needsCheckBinding(val.contract, rt.workspaceRoot)
      if (awaitingCheckPlan) onControlled()
      executionPlan = prepareCheckPlan(val.contract, {
        userText: artifactIntent, workspaceRoot: rt.workspaceRoot, owner, sessionId, onControlled,
        configGen: submitToken.configGen, requireUserApproval: submitToken.requireUserApproval,
      })
    } catch (err) {
      return { ok: false, action: 'submit', error: err instanceof CommandChangeDenied ? err.message
        : 'Cannot confirm a safe test plan. Keep planning; do not run the original command.' }
    }
    if (rt.checkPlanGate && !executionPlan && !awaitingCheckPlan) {
      return { ok: false, action: 'submit', error: 'A confirmed test plan is required. Do not substitute an unplanned command.' }
    }
    if (executionPlan) this.observePlan(executionPlan, effective, 'planned', { callId: exec.callId })
    const scopeOnly = '\nScope only. No shell permission until the final test plan is bound and confirmed.'
    const planText = executionPlan ? `\nExecutionPlan: ${JSON.stringify(executionPlan)}` : awaitingCheckPlan ? scopeOnly : ''
    if (effective.requireUserApproval) {
      const error = await this.askCheckApproval(val.contract, owner, targetRoute, planText, exec, rt, awaitingCheckPlan)
      if (error) return { ok: false, action: 'submit', error }
      if (!validateSubmitContext(owner).ok) {
        invalidateApproval()
        return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
      }
      if (executionPlan && checkPlanDrift(executionPlan, agent, rt.workspaceRoot)) {
        return { ok: false, action: 'submit', error: 'Execution plan invalidated during approval. Re-plan.' }
      }
    }

    if (executionPlan) this.observePlan(executionPlan, effective, 'confirmed', { via: executionPlan.approval, callId: exec.callId })
    let coldArchiveLedger = null
    if (!pendingSettleId && this.contracts) {
      const freshLedger = await this.contracts.readCommitted(sessionId)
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

    const baselineDigests = rt.workspaceRoot
      ? (await computeSafeInputDigests(rt.workspaceRoot, val.contract.writeTargets)).digests
      : {}

    let latestCtx = validateSubmitContext(owner)
    if (!latestCtx.ok) {
      invalidateApproval()
      return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
    }

    let settledPendingRecord = null
    if (pendingSettleId && this.contracts) {
      const settledPending = await this.contracts.settleAction(sessionId, pendingSettleId)
      if (!settledPending?.ok) {
        return { ok: false, action: 'submit', error: `Failed to settle pending contract action (${settledPending?.error || 'settle_failed'}).` }
      }
      settledPendingRecord = settledPending.record || null
      rt.contractPendingActionId = null
      rt.contractPendingAction = null
      latestCtx = validateSubmitContext(owner)
      if (!latestCtx.ok) {
        invalidateApproval()
        return { ok: false, action: 'submit', error: 'Approval invalidated by config/mode/state change; no dispatch occurred.' }
      }
    }

    const baselineFs = await scanFilesystemArtifactDigests(rt.workspaceRoot)
    if (!validateSubmitContext(owner).ok) return { ok: false, action: 'submit', error: 'Context changed during baseline scan.' }
    if (executionPlan) {
      if (!baselineFs.ok || !this.contracts || exec.signal?.aborted ||
          checkPlanDrift(executionPlan, agent, rt.workspaceRoot)) {
        return { ok: false, action: 'submit', error: 'Execution plan invalidated before binding. Re-plan.' }
      }
    }
    const activeEffective = latestCtx.effective
    if (owner !== 'self') {
      const selRes = this.controller._trySelectModel(agent, activeEffective.executor)
      if (!selRes.ok) {
        return { ok: false, action: 'submit', error: `Failed to switch model to Executor: ${selRes.error}` }
      }
    }

    if (coldArchiveLedger) {
      const archived = await this.tryArchiveColdRestartPendingAction(sessionId, coldArchiveLedger, rt, state)
      if (!archived.archived || (submitToken.gate && !validateSubmitContext(owner).ok)) {
        if (owner !== 'self' && rt.checkPlanGate === submitToken.gate) this.controller._trySelectModel(agent, activeEffective.planner)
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
      if (!targetsChanged && rt.workspaceRoot && contract.writeTargets.length > 0) {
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
    if (executionPlan) {
      // Publish only after the exact approved binding is durable. No shell permission
      // is reconstructed from this ledger on restart.
      const staged = { contract, contractTracker: tracker, contractQuotas: isSameTask ? rt.contractQuotas : DEFAULT_CONTRACT_QUOTAS }
      const saved = await this.persistState(sessionId, staged, { workStatus: 'running', verificationStatus: 'pending' }).catch(() => false)
      if (!saved || !validateSubmitContext(owner).ok || rt.contract !== prevContract || exec.signal?.aborted ||
          checkPlanDrift(executionPlan, agent, rt.workspaceRoot)) {
        if (owner !== 'self' && rt.checkPlanGate === submitToken.gate) this.controller._trySelectModel(agent, activeEffective.planner)
        return { ok: false, action: 'submit', error: 'Plan binding failed or expired; no execution authorized.' }
      }
      this.observePlan(executionPlan, effective, 'bound', { callId: exec.callId })
    }
    rt.contract = contract
    if (executionPlan) rt.checkPlanGate = { plan: executionPlan }
    if (awaitingCheckPlan) rt.checkPlanGate = { scopeOnly: true }
    if (executionPlan || awaitingCheckPlan) rt.contractApprovalInvalid = false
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
    if (isSameTask) {
      rt.contractAdjudicationDone = Boolean(rt.contractAdjudicationDone || pendingSettleKind === 'planner_adjudicate')
      const baseQuotas = settledPendingRecord?.remainingActions || persistedLedger?.remainingActions || rt.contractQuotas
      rt.contractQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(baseQuotas || {}) }
      const baseDedup = settledPendingRecord?.dedupedFailures || persistedLedger?.dedupedFailures || rt.contractDedupedFailures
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
    const isolationAdvice = executionPlan ? null : adviseContractArtifactIsolation({
      checks: contract.checks || [],
      verifyCommand: contract.verifyCommand || null,
      workdir: rt.workspaceRoot || '',
      getIsoRoot: () => this.controller.artifactIsolation?.getSessionRoot(sessionId) || '',
      requested: requestedArtifactsSubmit,
      baselineDigests: baselineFs.digests,
    })
    const submitGuidance = executionPlan
      ? `Use only ExecutionPlan.command verbatim in foreground Bash at ExecutionPlan.cwd after edits. Do not run originalCommand. Stop on denial.${planText}`
      : `${formatContractSubmitGuidance(contract)}${coverageAdvisory}${isolationAdvice.advisoryText || ''}${planText}`

    if (owner === 'self') {
      rt.plannerSelfExecuting = true
      rt.executedSelfInTurn = true
      rt.plannerSelfSteps = 0
      rt.plannerSelfModifiedFiles.clear()
      state.activePlan = contract.plan
      state.activePlanSummary = contract.summary
      state.entered = true
      state.updatedAt = Date.now()
      if (!executionPlan) await this.persistState(sessionId, rt, { workStatus: 'running', verificationStatus: 'pending' })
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
    if (!executionPlan) await this.persistState(sessionId, rt, { workStatus: 'running', verificationStatus: 'pending' })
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
}
