import { formatRoute, toModelSelection, validateRouteAvailable } from './catalog.js'
import {
  HANDBACK_TOOL,
  HANDOFF_TOOL,
  buildExecutionAnchor,
  buildExecutionNudge,
  buildPlanningNudge,
  buildPreReturnCompactNotice,
  buildProtocolSection,
  buildReviewNotice,
  checkToolGuard,
  firstHeading,
} from './protocol.js'

const REVIEW_QUESTION_ID = 'orchestrator-plan-review'
const APPROVE_LABEL = 'Approve'
const KEEP_PLANNING_LABEL = 'Keep planning'

/**
 * Stateful Orchestrator controller bridging DSH agent lifecycle hooks,
 * tool admission/guards, model switching, and durable session state.
 */
export class OrchestratorController {
  constructor({ store, llm, getUserQuestions, logger, planNudgeAfterSteps = 5, executorNudgeAfterSteps = 30 }) {
    this.store = store
    this.llm = llm
    this.getUserQuestions = getUserQuestions || (() => undefined)
    this.logger = logger || console
    this.planNudgeAfterSteps = planNudgeAfterSteps
    this.executorNudgeAfterSteps = executorNudgeAfterSteps
    this.runtime = new Map()
    this._agents = new Map()
  }

  _runtimeFor(sessionId) {
    let rt = this.runtime.get(sessionId)
    if (!rt) {
      rt = {
        pendingReview: null,
        activeReviewKind: null,
        scheduledReviewAfterStep: null,
        planningStepsInPhase: 0,
        pendingPlanningNudge: null,
        askQuestionCallId: null,
        compressCallId: null,
        pendingPhaseAnchor: false,
        executorStepsInTurn: 0,
        hadHandbackInTurn: false,
        toolErrorsInTurn: 0,
        consecutiveToolErrors: 0,
        lastToolErrorSnippet: '',
        hadAutoFailoverInTurn: false,
        hadExecutedInTurn: false,
        turnOutcomeRecorded: false,
        lastBilledInput: 0,
        compactedBeforeReturn: false,
      }
      this.runtime.set(sessionId, rt)
    }
    return rt
  }

  clearRuntime(sessionId) {
    this.runtime.delete(sessionId)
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
    for (const [sessionId, state] of Object.entries(this.store.data.sessions || {})) {
      if (!state || state.phase !== 'executing') continue
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
      state.handoffsInTurn = 0
      state.updatedAt = Date.now()
      this.store.pushHistory(sessionId, {
        type: 'cold_restart',
        fromModel: '(executor)',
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
    return {
      global: this.store.getGlobal(),
      effective,
      pricingOverrides: this.store.getPricingOverrides(),
      session: session
        ? {
            ...session,
            hasPendingReview: Boolean(rt?.pendingReview),
            pendingReviewKind: rt?.pendingReview?.kind || null,
          }
        : null,
    }
  }

  listSessionsSummary() {
    const out = []
    for (const [id, s] of Object.entries(this.store.data.sessions)) {
      const effective = this.store.getEffective(id)
      out.push({
        sessionId: id,
        enabled: effective.enabled,
        phase: s.phase,
        planner: effective.planner,
        executor: effective.executor,
        activePlanSummary: s.activePlanSummary,
        activePlan: s.activePlan,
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
        history: s.history.slice(),
      })
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return out
  }

  isReady(effective) {
    return Boolean(effective && effective.enabled && effective.planner && effective.executor)
  }

  /** Sync an idle/live agent's model selection to match its current phase when enabled. */
  syncAgentModelForPhase(agent) {
    if (!agent || !agent.model) return false
    const effective = this.store.getEffective(agent.id)
    if (!this.isReady(effective)) return false
    const state = this.store.ensureSession(agent.id)
    const target = state.phase === 'executing' ? effective.executor : effective.planner
    const sel = toModelSelection(target)
    if (!sel) return false
    const avail = validateRouteAvailable(this.llm, target)
    if (!avail.ok) {
      this.logger?.warn?.('[dsh-orchestrator] %s', avail.error)
      return false
    }
    agent.model.select(sel)
    return true
  }

  onAgentCreated(agent) {
    if (!agent) return
    const sessionId = agent.id
    this._agents.set(sessionId, agent)
    const state = this.store.ensureSession(sessionId)
    this._runtimeFor(sessionId)
    const effective = this.store.getEffective(sessionId)
    if (this.isReady(effective)) {
      state.entered = true
      this.syncAgentModelForPhase(agent)
      this.store.scheduleSave()
    }
  }

  onAgentDisposed(agent) {
    if (!agent) return
    this._agents.delete(agent.id)
    this.clearRuntime(agent.id)
  }

  /**
   * Fires inside agent.send() before wakeDriver() invokes preStep().
   * Ensures every new user prompt or mid-execution user steering starts on Planner.
   */
  onInboxInserted(agent, message) {
    if (!agent || !message) return
    if (message.source?.kind !== 'user') return
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    const wasExecuting = state.phase === 'executing'
    rt.pendingReview = null
    rt.activeReviewKind = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.askQuestionCallId = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    rt.executorStepsInTurn = 0
    rt.hadHandbackInTurn = false
    rt.toolErrorsInTurn = 0
    rt.consecutiveToolErrors = 0
    rt.lastToolErrorSnippet = ''
    rt.hadAutoFailoverInTurn = false
    rt.hadExecutedInTurn = false
    rt.turnOutcomeRecorded = false
    rt.compactedBeforeReturn = false

    if (wasExecuting) {
      rt.pendingReview = { kind: 'user_interrupt' }
      this.store.pushHistory(sessionId, {
        type: 'user_interrupt',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: state.activePlanSummary || 'User interrupted execution',
      })
    }

    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    state.handoffsInTurn = 0
    state.entered = true
    state.updatedAt = Date.now()
    rt.scheduledReviewAfterStep = null

    const sel = toModelSelection(effective.planner)
    if (sel && validateRouteAvailable(this.llm, effective.planner).ok) {
      agent.model.select(sel)
    }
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

    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return decision

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)

    if (state.phase === 'planning') {
      if (rt.pendingReview !== null) {
        const review = rt.pendingReview
        rt.pendingReview = null
        rt.pendingPlanningNudge = null
        rt.activeReviewKind = review.kind || null
        const notice = buildReviewNotice(review.kind, {
          steps: review.steps,
          executor: formatRoute(effective.executor),
          planSummary: state.activePlanSummary,
          detail: review.detail,
        })
        return { ...decision, messages: [...decision.messages, notice] }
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
      if (this.planNudgeAfterSteps > 0 && rt.planningStepsInPhase > 0 && rt.planningStepsInPhase % this.planNudgeAfterSteps === 0) {
        const msg = buildPlanningNudge('step_limit', {
          steps: rt.planningStepsInPhase,
          planner: formatRoute(effective.planner),
          executor: formatRoute(effective.executor),
        })
        return { ...decision, messages: [...decision.messages, msg] }
      }
      return decision
    }

    // Execution phase: count steps and arm scheduled checkpoint if threshold reached.
    state.executorStepsSinceReview += 1
    rt.executorStepsInTurn += 1
    state.updatedAt = Date.now()

    if (
      effective.reviewEverySteps > 0
      && state.executorStepsSinceReview >= effective.reviewEverySteps
      && state.handoffsInTurn < effective.maxHandoffsPerTurn
    ) {
      const sel = toModelSelection(effective.planner)
      if (sel && validateRouteAvailable(this.llm, effective.planner).ok) {
        // Safe to call agent.model.select() here because this step's `selection`
        // was already captured at the top of preStep(), so the current step still
        // runs on Executor while the next step will see Planner.
        agent.model.select(sel)
        rt.scheduledReviewAfterStep = step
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
      }))
    }
    if (extraMessages.length > 0) {
      return { ...decision, messages: [...decision.messages, ...extraMessages] }
    }
    return decision
  }

  /**
   * Observe step completion, planning Q&A results, and executor compress calls cleanly without mutating session.append().
   */
  onSessionEvent(session, event) {
    if (!session || !event) return
    const sessionId = session.id
    const rt = this._runtimeFor(sessionId)

    if (event.type === 'tool/call') {
      const state = this.store.getSession(sessionId)
      if (event.data?.name === 'ask_user_question' && (!state || state.phase === 'planning')) {
        rt.askQuestionCallId = event.data.callId || null
      } else if (event.data?.name === 'compress' && state?.phase === 'executing') {
        rt.compressCallId = event.data.callId || null
      }
      return
    }
    if (event.type === 'assistant/message') {
      const usage = event.data?.usage || event.data?.message?.usage
      if (usage && typeof usage === 'object') {
        const bi = (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
        const fallback = (usage.totalTokens || 0) - (usage.outputTokens || 0)
        const billed = bi > 0 ? bi : (fallback > 0 ? fallback : 0)
        if (billed > 0) rt.lastBilledInput = billed
      }
      return
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId
      const state = this.store.getSession(sessionId)
      if (state?.phase === 'executing') {
        const isErr = Boolean(event.data?.isError || event.data?.error || event.data?.message?.isError || event.data?.result?.isError)
        if (isErr) {
          rt.toolErrorsInTurn += 1
          rt.consecutiveToolErrors += 1
          const rawErr = event.data?.error
            || event.data?.message?.content?.[0]?.text
            || event.data?.result?.error
            || ''
          rt.lastToolErrorSnippet = String(rawErr).trim().replace(/\s+/g, ' ').slice(0, 180)
          const effective = this.store.getEffective(sessionId)
          const maxErr = effective.failoverConsecutiveErrors || 0
          if (maxErr > 0 && rt.consecutiveToolErrors >= maxErr) {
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
              fromModel: formatRoute(effective.executor),
              toModel: formatRoute(effective.planner),
              summary: `Auto-failover after ${maxErr} consecutive tool errors`,
              ...(rt.lastToolErrorSnippet ? { reason: rt.lastToolErrorSnippet } : {}),
            })
            const liveAgent = this._agents.get(sessionId)
            const plannerSel = toModelSelection(effective.planner)
            if (liveAgent?.model && plannerSel && validateRouteAvailable(this.llm, effective.planner).ok) {
              liveAgent.model.select(plannerSel)
            }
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
    if (rt.scheduledReviewAfterStep !== event.data?.step) return

    rt.scheduledReviewAfterStep = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    const effective = this.store.getEffective(sessionId)
    const state = this.store.ensureSession(sessionId)
    const stepsCompleted = state.executorStepsSinceReview

    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    // Scheduled checkpoints must NOT consume handoffsInTurn budget (only explicit handoffs count).
    state.updatedAt = Date.now()

    rt.pendingReview = {
      kind: 'scheduled_checkpoint',
      steps: stepsCompleted,
      detail: `Scheduled review after ${stepsCompleted} executor step(s).`,
    }

    this.store.pushHistory(sessionId, {
      type: 'scheduled_review',
      fromModel: formatRoute(effective.executor),
      toModel: formatRoute(effective.planner),
      summary: `Checkpoint after ${stepsCompleted} step(s)`,
    })
    this.store.scheduleSave()
  }

  _shouldRunFinalReview(effective, state, rt) {
    const mode = effective?.finalReview
    if (mode === 'off' || mode === false) return false
    if (mode === 'always' || mode === true) return true
    if (mode === 'smart') {
      return Boolean(rt.hadHandbackInTurn || rt.toolErrorsInTurn > 0 || state.handoffsInTurn > 1)
    }
    return false
  }

  _recordTurnOutcome(state, rt) {
    if (!rt.hadExecutedInTurn || rt.turnOutcomeRecorded) return
    state.completedTurns = (state.completedTurns || 0) + 1
    const cleanFirstPass = !rt.hadHandbackInTurn
      && !rt.hadAutoFailoverInTurn
      && state.handoffsInTurn === 1
      && rt.toolErrorsInTurn === 0
    if (cleanFirstPass) {
      state.firstPassTurns = (state.firstPassTurns || 0) + 1
    }
    rt.turnOutcomeRecorded = true
    rt.hadExecutedInTurn = false
  }

  /**
   * Fires when the turn is about to close (no live tool calls, no nextStep input).
   * If in Execution phase and finalReview policy triggers, steer the turn into a Planner review step.
   */
  onTurnStopping({ agent }) {
    if (!agent) return
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return

    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    rt.scheduledReviewAfterStep = null

    const plannerSel = toModelSelection(effective.planner)
    const plannerAvailable = plannerSel && validateRouteAvailable(this.llm, effective.planner).ok
    const shouldReview = this._shouldRunFinalReview(effective, state, rt)

    // Edge case: if scheduled checkpoint flipped phase to 'planning' at the very end of the turn
    // (Executor's final text step hit reviewEverySteps), consume the stale scheduled pendingReview.
    if (state.phase !== 'executing') {
      if (rt.pendingReview?.kind === 'scheduled_checkpoint') {
        rt.pendingReview = null
        this._recordTurnOutcome(state, rt)
        rt.hadHandbackInTurn = false
        rt.toolErrorsInTurn = 0
        rt.consecutiveToolErrors = 0
        rt.hadAutoFailoverInTurn = false
        if (shouldReview && state.handoffsInTurn <= effective.maxHandoffsPerTurn && plannerAvailable) {
          rt.activeReviewKind = 'final_review'
          this.store.pushHistory(sessionId, {
            type: 'final_review',
            fromModel: formatRoute(effective.executor),
            toModel: formatRoute(effective.planner),
            summary: state.activePlanSummary || 'Final review',
          })
          this.store.scheduleSave()
          agent.model.select(plannerSel)
          agent.steer(buildReviewNotice('final_review', {
            executor: formatRoute(effective.executor),
            planSummary: state.activePlanSummary,
          }))
        } else {
          rt.activeReviewKind = null
          this.store.scheduleSave()
        }
      } else {
        this._recordTurnOutcome(state, rt)
        this.store.scheduleSave()
      }
      return
    }

    const compactThreshold = effective.compactBeforePlannerTokens || 0
    if (compactThreshold > 0 && !rt.compactedBeforeReturn && rt.lastBilledInput >= compactThreshold) {
      rt.compactedBeforeReturn = true
      this.store.pushHistory(sessionId, {
        type: 'pre_return_compact',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.executor),
        summary: `Compact ~${Math.round(rt.lastBilledInput / 1000)}K before Planner`,
      })
      this.store.scheduleSave()
      agent.steer(buildPreReturnCompactNotice({
        tokens: rt.lastBilledInput,
        executor: formatRoute(effective.executor),
        planner: formatRoute(effective.planner),
      }))
      return
    }

    this._recordTurnOutcome(state, rt)
    state.executorStepsSinceReview = 0
    state.phase = 'planning'
    state.updatedAt = Date.now()
    rt.pendingReview = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    rt.executorStepsInTurn = 0
    rt.hadHandbackInTurn = false
    rt.toolErrorsInTurn = 0
    rt.consecutiveToolErrors = 0
    rt.hadAutoFailoverInTurn = false
    rt.compactedBeforeReturn = false

    if (shouldReview && state.handoffsInTurn <= effective.maxHandoffsPerTurn && plannerAvailable) {
      rt.activeReviewKind = 'final_review'
      this.store.pushHistory(sessionId, {
        type: 'final_review',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: state.activePlanSummary || 'Final review',
      })
      this.store.scheduleSave()
      agent.model.select(plannerSel)
      agent.steer(buildReviewNotice('final_review', {
        executor: formatRoute(effective.executor),
        planSummary: state.activePlanSummary,
      }))
      return
    }

    rt.activeReviewKind = null
    if (plannerAvailable) {
      agent.model.select(plannerSel)
    }
    this.store.scheduleSave()
  }

  /**
   * Freeze DSH's core {{provider}} / {{model}} prompt variables to a single pair string
   * while Orchestrator is enabled so switching Planner <-> Executor never alters Line 3
   * of the system prompt (which otherwise triggers Node 0 replacement or repeated in-history copies).
   */
  stabilizePromptAssembly(assembly, agent) {
    if (!assembly || !agent) return assembly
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
    if (!agent) return ''
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return ''
    return buildProtocolSection({ effective })
  }

  checkGuard(execution) {
    const agent = execution?.agent
    if (!agent) return undefined
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    if (!this.isReady(effective)) return undefined
    const state = this.store.ensureSession(sessionId)
    const activeReviewKind = this.runtime.get(sessionId)?.activeReviewKind || null
    const toolArgs = execution?.arguments ?? execution?.args ?? null
    return checkToolGuard(execution.name, state, effective, activeReviewKind, toolArgs)
  }

  isToolAdmitted(toolName, agent) {
    if (!agent) return false
    if (toolName !== HANDOFF_TOOL && toolName !== HANDBACK_TOOL) return false
    const sessionId = agent.id
    const effective = this.store.getEffective(sessionId)
    const state = this.store.getSession(sessionId)
    // Admit BOTH orchestrator tools stably from Step 1 whenever Orchestrator is enabled/entered
    // so assembly.tools never mutates mid-session and preserves prompt-prefix KV cache.
    return this.isReady(effective) || Boolean(state?.entered)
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
    if (state.phase !== 'planning') {
      throw new Error(`${HANDOFF_TOOL} is only available during Planning phase (current phase: ${state.phase}).`)
    }
    const planText = typeof args?.plan === 'string' ? args.plan.trim() : ''
    if (!planText) {
      throw new Error(`${HANDOFF_TOOL} requires a non-empty plan string.`)
    }
    if (state.handoffsInTurn >= effective.maxHandoffsPerTurn) {
      throw new Error(
        `Maximum handoffs per turn (${effective.maxHandoffsPerTurn}) reached. Conclude and report the current status directly to the user.`,
      )
    }
    const avail = validateRouteAvailable(this.llm, effective.executor)
    if (!avail.ok) {
      throw new Error(`Cannot hand off to Executor: ${avail.error}`)
    }

    if (effective.requireUserApproval) {
      const userQuestions = this.getUserQuestions()
      if (userQuestions && typeof userQuestions.ask === 'function') {
        let answer
        try {
          answer = await userQuestions.ask({
            questions: [{
              id: REVIEW_QUESTION_ID,
              header: 'Orchestrator Plan Review',
              question: `Approve this plan and hand off to ${formatRoute(effective.executor)}?`,
              detail: planText,
              options: [
                { label: APPROVE_LABEL, description: `Switch to ${formatRoute(effective.executor)} and execute.` },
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
            return { handedOff: false, executor: formatRoute(effective.executor), summary: 'Cancelled by user' }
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
      }
    }

    const summary = (typeof args?.summary === 'string' && args.summary.trim())
      || firstHeading(planText)
      || 'Execution plan'

    const normFiles = Array.isArray(args?.targetFiles)
      ? args.targetFiles.map((f) => String(f || '').trim()).filter(Boolean)
      : []
    const normVerify = typeof args?.verifyCommand === 'string' ? args.verifyCommand.trim() : ''
    const normReplan = Array.isArray(args?.replanIf)
      ? args.replanIf.map((r) => String(r || '').trim()).filter(Boolean)
      : []
    const sections = [planText]
    if (normFiles.length > 0) sections.push(`Target files:\n${normFiles.map((f) => `- ${f}`).join('\n')}`)
    if (normVerify) sections.push(`Verify:\n\`${normVerify}\``)
    if (normReplan.length > 0) sections.push(`Re-plan if:\n${normReplan.map((r) => `- ${r}`).join('\n')}`)
    const enrichedPlan = sections.join('\n\n')

    const rt = this._runtimeFor(sessionId)
    rt.pendingReview = null
    rt.activeReviewKind = null
    rt.scheduledReviewAfterStep = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.askQuestionCallId = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    rt.compactedBeforeReturn = false
    rt.consecutiveToolErrors = 0
    rt.lastToolErrorSnippet = ''
    rt.hadExecutedInTurn = true
    rt.turnOutcomeRecorded = false

    state.phase = 'executing'
    state.activePlan = enrichedPlan
    state.activePlanSummary = summary
    state.executorStepsSinceReview = 0
    state.handoffsInTurn += 1
    state.totalHandoffs += 1
    state.entered = true
    state.updatedAt = Date.now()

    this.store.pushHistory(sessionId, {
      type: 'handoff',
      fromModel: formatRoute(effective.planner),
      toModel: formatRoute(effective.executor),
      summary,
    })

    const executorSel = toModelSelection(effective.executor)
    agent.model.select(executorSel)
    this.store.scheduleSave()

    return {
      handedOff: true,
      executor: formatRoute(effective.executor),
      summary,
      ...(normFiles.length > 0 ? { targetFiles: normFiles } : {}),
      ...(normVerify ? { verifyCommand: normVerify } : {}),
      ...(normReplan.length > 0 ? { replanIf: normReplan } : {}),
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
    const state = this.store.ensureSession(sessionId)
    if (state.phase !== 'executing') {
      throw new Error(`${HANDBACK_TOOL} is only available during Execution phase (current phase: ${state.phase}).`)
    }
    const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
    const report = typeof args?.report === 'string' ? args.report.trim() : ''
    if (!reason || !report) {
      throw new Error(`${HANDBACK_TOOL} requires both \`reason\` and \`report\`.`)
    }
    const avail = validateRouteAvailable(this.llm, effective.planner)
    if (!avail.ok) {
      throw new Error(`Cannot hand back to Planner: ${avail.error}`)
    }

    const rt = this._runtimeFor(sessionId)
    rt.pendingReview = null
    rt.scheduledReviewAfterStep = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false

    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    rt.hadHandbackInTurn = true
    // Do NOT increment handoffsInTurn on handback; only Planner -> Executor handoffs count toward the limit.
    state.updatedAt = Date.now()

    this.store.pushHistory(sessionId, {
      type: 'handback',
      fromModel: formatRoute(effective.executor),
      toModel: formatRoute(effective.planner),
      summary: state.activePlanSummary || 'Handback to Planner',
      reason,
    })

    const plannerSel = toModelSelection(effective.planner)
    agent.model.select(plannerSel)
    this.store.scheduleSave()

    return {
      handedBack: true,
      planner: formatRoute(effective.planner),
      reason,
      report,
    }
  }

  /** Force a session back into Planning phase manually (from UI or /orchestrator handback). */
  forceHandback(sessionId, agent) {
    const effective = this.store.getEffective(sessionId)
    const state = this.store.ensureSession(sessionId)
    const rt = this._runtimeFor(sessionId)
    const wasExecuting = state.phase === 'executing'
    state.phase = 'planning'
    state.executorStepsSinceReview = 0
    rt.scheduledReviewAfterStep = null
    rt.activeReviewKind = null
    rt.planningStepsInPhase = 0
    rt.pendingPlanningNudge = null
    rt.compressCallId = null
    rt.pendingPhaseAnchor = false
    if (wasExecuting) {
      rt.pendingReview = { kind: 'manual_handback', detail: 'Manually switched back to Planner.' }
      this.store.pushHistory(sessionId, {
        type: 'handback',
        fromModel: formatRoute(effective.executor),
        toModel: formatRoute(effective.planner),
        summary: 'Manual handback',
        reason: 'Requested by user',
      })
    }
    if (agent && effective.planner && validateRouteAvailable(this.llm, effective.planner).ok) {
      agent.model.select(toModelSelection(effective.planner))
    }
    this.store.scheduleSave()
    return this.getSnapshot(sessionId)
  }
}
