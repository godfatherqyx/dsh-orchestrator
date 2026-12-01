import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { fetchModelCatalog, suggestDefaultPair, validateRouteAvailable } from './src/catalog.js'
import { handleOrchestratorCommand } from './src/commands.js'
import { attachCatalogPricing, calculateOrchestratorSavings } from './src/pricing.js'
import { HANDBACK_TOOL, HANDOFF_TOOL } from './src/protocol.js'
import { OrchestratorController } from './src/state-machine.js'
import { OrchestratorStore, normalizeRoute } from './src/storage.js'
import { TelemetryStore, analyzeCacheTelemetry, computeSteadyStateHitRate, summarizeSteps } from './src/telemetry.js'

export default class OrchestratorService extends Service {
  static inject = ['agents', 'llm', 'tools', 'systemPrompt']

  static Config = z.object({
    defaultEnabled: z.boolean().default(false),
    plannerProvider: z.string(),
    plannerModel: z.string(),
    plannerReasoningEffort: z.string(),
    executorProvider: z.string(),
    executorModel: z.string(),
    executorReasoningEffort: z.string(),
    reviewEverySteps: z.natural().min(0).max(100).default(0),
    finalReview: z.union([z.union([z.const('smart'), z.const('always'), z.const('off')]), z.boolean()]).default('smart'),
    requireUserApproval: z.boolean().default(false),
    enforceReadOnlyInPlan: z.boolean().default(true),
    blockShellInPlan: z.boolean().default(false),
    maxHandoffsPerTurn: z.natural().min(1).max(50).default(20),
    compactBeforePlannerTokens: z.natural().min(0).max(500000).default(120000),
    failoverConsecutiveErrors: z.natural().min(0).max(10).default(3),
    overridePersisted: z.boolean().default(false),
    storageDir: z.string(),
  })

  constructor(ctx, config = {}) {
    super(ctx, 'orchestrator')
    this.config = config
    this.store = new OrchestratorStore({ storageDir: config.storageDir })
    this.telemetry = new TelemetryStore({ storageDir: config.storageDir })
    this.controller = new OrchestratorController({
      store: this.store,
      llm: ctx.llm,
      getUserQuestions: () => ctx.get('userQuestions'),
      logger: ctx.logger,
    })
    this._catalogCache = null
    this.typertRemote = bindTypertRemote(this, 'orchestrator')
  }

  async [Service.init]() {
    await this.store.load()
    await this.telemetry.load()
    this.store.applyHostConfig(this.config)
    // Cold restart: runtime counters (checkpoint schedule, error streak, pending
    // review) are process-local and lost on restart. A persisted `executing`
    // phase would leave an unguarded session, so fall back conservatively to
    // Planning with an audit entry (mirrors `onInboxInserted`).
    this.controller.reconcileColdRestart()

    const ctx = this.ctx
    const agentHooks = new Map()

    const attachAgent = (agent) => {
      if (!agent || agentHooks.has(agent)) return
      const disposers = []
      this.controller.onAgentCreated(agent)
      disposers.push(agent.ctx.on('agent/inbox/inserted', ({ agent: target, message }) => {
        this.controller.onInboxInserted(target, message)
      }))
      disposers.push(agent.ctx.on('agent/pre-step', (payload, next) => {
        return this.controller.onPreStep(payload, next)
      }))
      disposers.push(agent.ctx.on('agent/turn-stopping', (payload) => {
        this.controller.onTurnStopping(payload)
      }))
      const disposeAll = () => {
        for (const off of disposers) {
          try { off() } catch { /* ignore */ }
        }
        agentHooks.delete(agent)
      }
      agentHooks.set(agent, disposeAll)
    }

    // Attach to any agents already registered before this plugin loaded.
    if (typeof ctx.agents.list === 'function') {
      for (const agent of ctx.agents.list()) {
        attachAgent(agent)
      }
    }

    ctx.on('agent/created', ({ agent }) => {
      attachAgent(agent)
    })

    ctx.on('agent/disposed', ({ agent }) => {
      const dispose = agentHooks.get(agent)
      if (dispose) dispose()
      this.controller.onAgentDisposed(agent)
    })

    ctx.on('session/event', (session, event) => {
      if (session && event && (event.type === 'step/start' || event.type === 'assistant/message')) {
        const sid = session.id
        const eff = this.store.getEffective(sid)
        const s = this.store.getSession(sid)
        const roleHint = eff.enabled && eff.planner && eff.executor
          ? (s?.phase === 'executing' ? 'executor' : 'planner')
          : 'single'
        const routeHint = roleHint === 'executor' ? eff.executor : (roleHint === 'planner' ? eff.planner : null)
        this.telemetry.recordSessionEvent(session, event, roleHint, routeHint)
      }
      this.controller.onSessionEvent(session, event)
    })

    ctx.effect(() => () => {
      for (const dispose of agentHooks.values()) dispose()
      agentHooks.clear()
      void this.store.flush()
      void this.telemetry.flush()
    }, 'dsh-orchestrator: cleanup')

    ctx.effect(() => ctx.systemPrompt.section({
      name: 'orchestrator:protocol',
      // Place after static tool docs so toggling or switching never invalidates the earlier prefix.
      order: (ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') ?? 10200) - 5,
      text: (context) => this.controller.getPromptSection(context),
    }), 'dsh-orchestrator: system prompt section')

    ctx.effect(() => ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembly = await next()
      return this.controller.stabilizePromptAssembly(assembly, context?.agent)
    }), 'dsh-orchestrator: stabilize model prompt variables')

    ctx.effect(() => ctx.tools.guard((execution) => {
      return this.controller.checkGuard(execution)
    }), 'dsh-orchestrator: phase tool guard')

    ctx.effect(() => ctx.tools.register(defineTool({
      name: HANDOFF_TOOL,
      description:
        'Planning phase only. Submit a concise plan (short bullets for small tasks, or structured milestone spec with target files/contracts/verify cmds for large tasks; never paste full source files) and hand execution to the Executor.',
      parameters: {
        summary: {
          type: 'string',
          description: 'Short 3-8 word summary of the execution plan.',
        },
        plan: {
          type: 'string',
          required: true,
          description: 'Concise bullets for small tasks or structured milestone spec (never paste full function bodies—leave coding and builds to the Executor).',
        },
        targetFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of target file paths the Executor should read/modify.',
        },
        verifyCommand: {
          type: 'string',
          description: 'Optional exact command to verify completion (e.g. "npm test && npm run build").',
        },
        replanIf: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional explicit triggers requiring Executor to hand control back to Planner.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            handedOff: { type: 'boolean', required: true },
            executor: { type: 'string', required: true },
            summary: { type: 'string', required: true },
            targetFiles: { type: 'array', items: { type: 'string' } },
            verifyCommand: { type: 'string' },
            replanIf: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, res) => {
          const extras = []
          if (Array.isArray(res.targetFiles) && res.targetFiles.length > 0) extras.push(`Target files: ${res.targetFiles.join(', ')}`)
          if (res.verifyCommand) extras.push(`Verify: ${res.verifyCommand}`)
          if (Array.isArray(res.replanIf) && res.replanIf.length > 0) extras.push(`Re-plan if: ${res.replanIf.join('; ')}`)
          const extraText = extras.length > 0 ? `\n${extras.join('\n')}` : ''
          return [{
            type: 'text',
            text: res.handedOff
              ? `[orchestrator: phase -> executing] Plan handed off to Executor (${res.executor}): ${res.summary}.${extraText}\nBegin carrying out the plan in batches from the next step. File tools (edit/write) are FULLY UNLOCKED in Execution phase — prefer edit/write over bash heredocs or inline python file-writing scripts. On passing all verification checks, conclude directly to the user without calling ${HANDBACK_TOOL}.`
              : `Handoff paused (${res.summary}); remaining in Planning phase.`,
          }]
        },
      },
      execute: (args, exec) => this.controller.executeHandoff(args, exec),
      presentCall: (args) => {
        const parts = [args.plan]
        if (Array.isArray(args.targetFiles) && args.targetFiles.length > 0) parts.push(`\nTarget files:\n${args.targetFiles.map((f) => `- ${f}`).join('\n')}`)
        if (args.verifyCommand) parts.push(`\nVerify: \`${args.verifyCommand}\``)
        if (Array.isArray(args.replanIf) && args.replanIf.length > 0) parts.push(`\nRe-plan if:\n${args.replanIf.map((r) => `- ${r}`).join('\n')}`)
        return {
          card: 'generic',
          title: args.summary || 'Orchestrator Plan Handoff',
          kind: 'other',
          content: [{ type: 'text', text: parts.join('\n') }],
        }
      },
      presentResult: (_args, result) => ({
        card: 'generic',
        title: 'Handoff to Executor',
        content: result.content,
      }),
    }), {
      when: ({ agent }) => this.controller.isToolAdmitted(HANDOFF_TOOL, agent),
    }), 'dsh-orchestrator: handoff tool')

    ctx.effect(() => ctx.tools.register(defineTool({
      name: HANDBACK_TOOL,
      description:
        'Execution phase only. Hand control back to the Planner model when blocked, when a verification fails twice, when a design decision is needed, or when a Re-plan trigger fires.',
      parameters: {
        reason: {
          type: 'string',
          required: true,
          description: 'Why control is being handed back to the Planner.',
        },
        report: {
          type: 'string',
          required: true,
          description: 'Concise factual report: what succeeded, what failed or is ambiguous, exact errors/outputs, and options seen.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            handedBack: { type: 'boolean', required: true },
            planner: { type: 'string', required: true },
            reason: { type: 'string', required: true },
            report: { type: 'string', required: true },
          },
        },
        render: (_args, res) => [{
          type: 'text',
          text: `[orchestrator: phase -> planning] [plan review] Executor handed control back to Planner (${res.planner}).\nReason: ${res.reason}\nReport:\n${res.report}`,
        }],
      },
      execute: (args, exec) => this.controller.executeHandback(args, exec),
      presentCall: (args) => ({
        card: 'generic',
        title: `Handback: ${args.reason}`,
        kind: 'other',
        content: [{ type: 'text', text: args.report }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: 'Handback to Planner',
        content: result.content,
      }),
    }), {
      when: ({ agent }) => this.controller.isToolAdmitted(HANDBACK_TOOL, agent),
    }), 'dsh-orchestrator: handback tool')

    ctx.inject(['commands'], (cmdCtx) => {
      cmdCtx.commands.register({
        definitionId: 'dsh-orchestrator',
        name: 'orchestrator',
        description: 'Configure and control two-tier Planner ↔ Executor model orchestration',
        input: { hint: '[status|on|off|pair <planner> <executor>|planner <model>|executor <model>|models]' },
        handler: ({ agent, rawInput }) => handleOrchestratorCommand({
          agent,
          rawInput,
          controller: this.controller,
          store: this.store,
          llm: ctx.llm,
        }),
      })
    })
  }

  // ---- Typert Remote methods for Client UI ----

  async getCatalog(force) {
    if (!force && this._catalogCache && (Date.now() - this._catalogCache.ts) < 15000) {
      const enriched = attachCatalogPricing(this._catalogCache.raw, this.store.getPricingOverrides())
      return { ...enriched, suggestedPair: suggestDefaultPair(enriched) }
    }
    const catalog = await fetchModelCatalog(this.ctx.llm)
    this._catalogCache = { ts: Date.now(), raw: catalog }
    const enriched = attachCatalogPricing(catalog, this.store.getPricingOverrides())
    return {
      ...enriched,
      suggestedPair: suggestDefaultPair(enriched),
    }
  }

  _buildImpactAndSessions() {
    const overrides = this.store.getPricingOverrides()
    const telMap = new Map(this.telemetry.listSessionSummaries().map((t) => [t.sessionId, t.summary]))
    const rawSessions = this.controller.listSessionsSummary()

    const orchestratedSteps = []
    let orchestratedCount = 0
    let totalActualUsd = 0
    let totalActualPlannerUsd = 0
    let totalActualExecutorUsd = 0
    let totalPlannerOnlyUsd = 0
    let totalSavedUsd = 0
    let totalSwitchTaxUsd = 0
    let pricedSessionCount = 0

    let aggOverallBilled = 0
    let aggOverallRead = 0
    let aggSameModelBilled = 0
    let aggSameModelRead = 0
    let aggExecSameBilled = 0
    let aggExecSameRead = 0
    let aggSwitchCount = 0
    let aggSwitchBilled = 0
    let aggSwitchRead = 0
    let aggSwitchUncached = 0
    let totalCompletedTurns = 0
    let totalFirstPassTurns = 0
    let totalAutoFailovers = 0
    const unpricedModelSet = new Set()

    const sessions = rawSessions.map((s) => {
      const tel = telMap.get(s.sessionId) || null
      const steps = this.telemetry.data.sessions?.[s.sessionId]?.steps || []
      const isOrchestrated = Boolean(s.enabled || s.totalHandoffs > 0 || (tel && (tel.byRole.planner.stepCount > 0 || tel.byRole.executor.stepCount > 0)))
      const savings = steps.length > 0 && s.planner ? calculateOrchestratorSavings(steps, s.planner, overrides) : null
      const cacheMetrics = steps.length > 0 ? analyzeCacheTelemetry(steps) : null

      if (isOrchestrated && (steps.length > 0 || (s.completedTurns || 0) > 0)) {
        totalCompletedTurns += s.completedTurns || 0
        totalFirstPassTurns += s.firstPassTurns || 0
        totalAutoFailovers += s.autoFailoverCount || 0
      }

      if (isOrchestrated && steps.length > 0) {
        orchestratedCount += 1
        orchestratedSteps.push(...steps)
        if (cacheMetrics?.raw) {
          aggOverallBilled += cacheMetrics.raw.overallBilled
          aggOverallRead += cacheMetrics.raw.overallRead
          aggSameModelBilled += cacheMetrics.raw.sameModelBilled
          aggSameModelRead += cacheMetrics.raw.sameModelRead
          aggExecSameBilled += cacheMetrics.raw.executorSameModelBilled
          aggExecSameRead += cacheMetrics.raw.executorSameModelRead
          aggSwitchCount += cacheMetrics.raw.switchCount
          aggSwitchBilled += cacheMetrics.raw.switchBilled
          aggSwitchRead += cacheMetrics.raw.switchRead
          aggSwitchUncached += cacheMetrics.raw.switchUncachedTokens
        }
        if (savings) {
          totalActualUsd += savings.actualUsd
          totalActualPlannerUsd += savings.byRole?.planner || 0
          totalActualExecutorUsd += savings.byRole?.executor || 0
          totalSwitchTaxUsd += savings.switchTaxUsd || 0
          for (const key of savings.unpricedModels || []) unpricedModelSet.add(key)
          if (typeof savings.plannerOnlyUsd === 'number') {
            totalPlannerOnlyUsd += savings.plannerOnlyUsd
            totalSavedUsd += savings.savedUsd || 0
            pricedSessionCount += 1
          }
        }
      }

      return {
        ...s,
        telemetry: tel
          ? {
              ...tel,
              executorSteadyHitRate: cacheMetrics?.executorSteadyHitRate ?? null,
              cacheMetrics: cacheMetrics
                ? {
                    overallHitRate: cacheMetrics.overallHitRate,
                    sameModelSteadyHitRate: cacheMetrics.sameModelSteadyHitRate,
                    executorSteadyHitRate: cacheMetrics.executorSteadyHitRate,
                    switchCount: cacheMetrics.switchCount,
                    switchHitRate: cacheMetrics.switchHitRate,
                    switchUncachedTokens: cacheMetrics.switchUncachedTokens,
                  }
                : null,
            }
          : null,
        savings,
      }
    })

    const impactSummary = summarizeSteps(orchestratedSteps)
    const firstPassRate = totalCompletedTurns > 0 ? totalFirstPassTurns / totalCompletedTurns : null
    const impact = {
      sessionCount: orchestratedCount,
      pricedSessionCount,
      summary: impactSummary,
      overallHitRate: aggOverallBilled > 0 ? aggOverallRead / aggOverallBilled : null,
      sameModelSteadyHitRate: aggSameModelBilled > 0 ? aggSameModelRead / aggSameModelBilled : null,
      executorSteadyHitRate: aggExecSameBilled > 0 ? aggExecSameRead / aggExecSameBilled : null,
      switchCount: aggSwitchCount,
      switchHitRate: aggSwitchBilled > 0 ? aggSwitchRead / aggSwitchBilled : null,
      switchUncachedTokens: aggSwitchUncached,
      switchTaxUsd: pricedSessionCount > 0 ? totalSwitchTaxUsd : null,
      completedTurns: totalCompletedTurns,
      firstPassTurns: totalFirstPassTurns,
      firstPassRate,
      autoFailoverCount: totalAutoFailovers,
      lowFirstPassWarning: totalCompletedTurns >= 3 && firstPassRate !== null && firstPassRate < 0.70,
      stepOffloadRate: impactSummary.stepCount > 0 ? impactSummary.byRole.executor.stepCount / impactSummary.stepCount : null,
      actualUsd: totalActualUsd,
      actualByRole: { planner: totalActualPlannerUsd, executor: totalActualExecutorUsd },
      plannerOnlyUsd: pricedSessionCount > 0 ? totalPlannerOnlyUsd : null,
      savedUsd: pricedSessionCount > 0 ? totalSavedUsd : null,
      savedPct: totalPlannerOnlyUsd > 0 ? totalSavedUsd / totalPlannerOnlyUsd : null,
      unpricedModels: [...unpricedModelSet].sort(),
    }

    return { sessions, impact }
  }

  async getState(sessionId) {
    const snap = this.controller.getSnapshot(sessionId)
    const { sessions, impact } = this._buildImpactAndSessions()
    return {
      ...snap,
      sessions,
      impact,
    }
  }

  async updateGlobal(patch) {
    if (patch && typeof patch === 'object') {
      for (const role of ['planner', 'executor']) {
        if (patch[role]) {
          const r = normalizeRoute(patch[role])
          if (!r) return { ok: false, error: `Invalid ${role} route.` }
          const avail = validateRouteAvailable(this.ctx.llm, r, this._catalogCache?.raw || null)
          if (!avail.ok) return { ok: false, error: avail.error }
        }
      }
    }
    const next = this.store.updateGlobal(patch)
    await this.store.flush()
    if (typeof this.ctx.agents.list === 'function') {
      for (const agent of this.ctx.agents.list()) {
        if (agent.status === 'idle') this.controller.syncAgentModelForPhase(agent)
      }
    }
    return { ok: true, global: next }
  }

  async updateSession(sessionId, patch) {
    if (!sessionId || typeof sessionId !== 'string') {
      return { ok: false, error: 'sessionId is required.' }
    }
    if (patch && typeof patch === 'object') {
      for (const role of ['planner', 'executor']) {
        if (patch[role]) {
          const r = normalizeRoute(patch[role])
          if (!r) return { ok: false, error: `Invalid ${role} route.` }
          const avail = validateRouteAvailable(this.ctx.llm, r, this._catalogCache?.raw || null)
          if (!avail.ok) return { ok: false, error: avail.error }
        }
      }
    }
    if (patch?.enabled === true) {
      const state = this.store.ensureSession(sessionId)
      state.entered = true
      state.phase = 'planning'
      state.executorStepsSinceReview = 0
    }
    this.store.updateSession(sessionId, patch)
    await this.store.flush()
    const agent = typeof this.ctx.agents.get === 'function' ? this.ctx.agents.get(sessionId) : undefined
    if (agent && (agent.status === 'idle' || patch?.enabled === true || patch?.planner || patch?.executor)) {
      this.controller.syncAgentModelForPhase(agent)
    }
    return { ok: true, ...(await this.getState(sessionId)) }
  }

  async resetSession(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') {
      return { ok: false, error: 'sessionId is required.' }
    }
    this.store.resetSessionOverrides(sessionId)
    await this.store.flush()
    const agent = typeof this.ctx.agents.get === 'function' ? this.ctx.agents.get(sessionId) : undefined
    if (agent && agent.status === 'idle') {
      this.controller.syncAgentModelForPhase(agent)
    }
    return { ok: true, ...(await this.getState(sessionId)) }
  }

  async forceHandback(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') {
      return { ok: false, error: 'sessionId is required.' }
    }
    const agent = typeof this.ctx.agents.get === 'function' ? this.ctx.agents.get(sessionId) : undefined
    const snap = this.controller.forceHandback(sessionId, agent)
    await this.store.flush()
    return { ok: true, ...snap, sessions: this.controller.listSessionsSummary() }
  }

  async getTelemetry(sessionId) {
    const sessionTel = sessionId ? this.telemetry.getSessionTelemetry(sessionId) : null
    if (sessionTel && sessionTel.steps.length > 0) {
      const eff = this.store.getEffective(sessionId)
      sessionTel.summary.executorSteadyHitRate = computeSteadyStateHitRate(sessionTel.steps, 'executor')
      sessionTel.savings = eff?.planner
        ? calculateOrchestratorSavings(sessionTel.steps, eff.planner, this.store.getPricingOverrides())
        : null
    }
    return {
      session: sessionTel,
      sessions: this.telemetry.listSessionSummaries(),
    }
  }

  async updatePricingOverride(modelKey, pricing) {
    if (!modelKey || typeof modelKey !== 'string') {
      return { ok: false, error: 'modelKey is required.' }
    }
    const overrides = this.store.setPricingOverride(modelKey, pricing)
    await this.store.flush()
    return { ok: true, pricingOverrides: overrides, catalog: await this.getCatalog(false) }
  }
}

const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const direct = (method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) })
Object.defineProperty(OrchestratorService.prototype, REMOTE_METHODS, {
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      direct('getCatalog'),
      direct('getState'),
      direct('updateGlobal'),
      direct('updateSession'),
      direct('resetSession'),
      direct('forceHandback'),
      direct('getTelemetry'),
      direct('updatePricingOverride'),
    ]),
  }),
  enumerable: false,
  writable: false,
  configurable: false,
})
