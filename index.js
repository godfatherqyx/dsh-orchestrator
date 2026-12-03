import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { handleOrchestratorCommand } from './src/commands.js'
import { HANDBACK_TOOL, HANDOFF_TOOL } from './src/protocol.js'
import { createOrchestratorRemote } from './src/remote.js'
import { OrchestratorController } from './src/state-machine.js'
import { OrchestratorStore } from './src/storage.js'
import { TelemetryStore } from './src/telemetry.js'

export default class OrchestratorService extends Service {
  static inject = ['agents', 'llm', 'tools', 'systemPrompt']

  static Config = z.object({
    defaultEnabled: z.boolean().default(false),
    executionMode: z.union([z.const('auto'), z.const('inline'), z.const('isolated')]).default('auto'),
    maxParallelWorkers: z.natural().min(1).max(5).default(3),
    plannerProvider: z.string(),
    plannerModel: z.string(),
    plannerReasoningEffort: z.string(),
    executorProvider: z.string(),
    executorModel: z.string(),
    executorReasoningEffort: z.string(),
    fallbackExecutorProvider: z.string(),
    fallbackExecutorModel: z.string(),
    fallbackExecutorReasoningEffort: z.string(),
    reviewerProvider: z.string(),
    reviewerModel: z.string(),
    reviewerReasoningEffort: z.string(),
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
      getUserQuestions: () => (typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined),
      getCompaction: () => (typeof ctx.get === 'function' ? ctx.get('compaction') : undefined),
      getSubagents: () => (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined),
      logger: ctx.logger,
    })
    this.remote = createOrchestratorRemote({
      store: this.store,
      telemetry: this.telemetry,
      controller: this.controller,
      llm: ctx.llm,
      getAgents: () => (typeof ctx.agents.list === 'function' ? ctx.agents.list() : []),
      getAgent: (id) => (typeof ctx.agents.get === 'function' ? ctx.agents.get(id) : undefined),
      syncAgentModelForPhase: (agent) => this.controller.syncAgentModelForPhase(agent),
      canAccessSession: (sessionId) => {
        const ra = typeof ctx.get === 'function' ? ctx.get('remoteAccess') : undefined
        if (ra && typeof ra.allows === 'function') {
          return Boolean(ra.allows({ kind: 'session', id: sessionId }))
        }
        return true
      },
    })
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
      disposers.push(agent.ctx.on('agent/inbox/claimed', ({ agent: target, message, turn }) => {
        this.controller.onInboxClaimed(target, message, turn)
      }))
      disposers.push(agent.ctx.on('agent/pre-step', (payload, next) => {
        return this.controller.onPreStep(payload, next)
      }))
      disposers.push(agent.ctx.on('agent/turn-stopping', (payload) => {
        this.controller.onTurnStopping(payload)
      }))
      disposers.push(agent.ctx.on('agent/status', ({ status }) => {
        void this.controller.onAgentStatus(agent, status)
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

    if (typeof ctx.inject === 'function') {
      ctx.inject(['subagents'], (subCtx) => {
        subCtx.on('subagent/end', (info) => {
          this.controller.onSubagentEnd?.(info)
        })
      })
    }

    ctx.on('session/event', (session, event) => {
      if (session && event) {
        const parentSessionId = this.controller.resolveParentSessionId(session)
        if (parentSessionId) {
          this.controller.onChildSessionEvent(session, event, parentSessionId)
          if (event.type === 'step/start' || event.type === 'assistant/message') {
            const pEff = this.store.getEffective(parentSessionId)
            const managed = this.controller.isManagedWorker(session.id)
            const roleHint = (pEff.enabled && pEff.planner && pEff.executor) ? 'executor' : 'single'
            const routeHint = pEff.executor || null
            this.telemetry.recordSessionEvent(session, event, roleHint, routeHint, {
              parentSessionId,
              workerKind: managed ? 'isolated_worker' : 'subagent',
            })
          }
          return
        }
      }
      if (session && event && (event.type === 'step/start' || event.type === 'assistant/message')) {
        const sid = session.id
        const eff = this.store.getEffective(sid)
        const s = this.store.getSession(sid)
        const roleHint = eff.enabled && eff.planner && eff.executor
          ? (s?.phase === 'direct'
            ? 'single'
            : (s?.phase === 'executing' ? 'executor' : (s?.phase === 'reviewing' ? 'reviewer' : 'planner')))
          : 'single'
        const rt = this.controller.runtime.get(sid)
        const routeHint = s?.phase === 'direct'
          ? eff.executor
          : (roleHint === 'executor'
            ? (rt?.activeExecutorRoute || eff.executor)
            : (roleHint === 'reviewer' ? (eff.reviewer || eff.planner) : (roleHint === 'planner' ? eff.planner : null)))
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
        'Planning or Final Review phase only. Submit a concise plan or targeted fix instructions (short bullets for small tasks, or structured milestone spec with target files/contracts/verify cmds; never paste full source files) and hand execution to the Executor.',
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
        review: {
          type: 'string',
          description: 'Optional final-review hint when finalReview is smart: "required", "skip", or "auto" (default).',
        },
        mode: {
          type: 'string',
          description: 'Optional execution mode when policy is auto: "inline" (same session) or "isolated" (clean spawn Worker).',
        },
        resumeWorkerId: {
          type: 'string',
          description: 'Optional workerId from an earlier Isolated Worker in this session to send follow-up fixes reusing its warm cache.',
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
            review: { type: 'string' },
            mode: { type: 'string' },
            workerId: { type: 'string' },
            workerName: { type: 'string' },
            resumed: { type: 'boolean' },
            fallbackReason: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: (_args, res) => {
          const extras = []
          if (Array.isArray(res.targetFiles) && res.targetFiles.length > 0) extras.push(`Target files: ${res.targetFiles.join(', ')}`)
          if (res.verifyCommand) extras.push(`Verify: ${res.verifyCommand}`)
          if (Array.isArray(res.replanIf) && res.replanIf.length > 0) extras.push(`Re-plan if: ${res.replanIf.join('; ')}`)
          if (res.review && res.review !== 'auto') extras.push(`Review: ${res.review}`)
          if (res.fallbackReason) extras.push(`Note: ${res.fallbackReason}`)
          const extraText = extras.length > 0 ? `\n${extras.join('\n')}` : ''
          let text
          if (!res.handedOff) {
            text = `Handoff paused (${res.error || res.summary}); remaining in Planning phase.`
          } else if (res.mode === 'isolated' && res.resumed) {
            text = `[orchestrator: isolated worker resumed] Sent follow-up fix instructions to Worker ${res.workerId} (${res.executor}): ${res.summary}.${extraText}\nMain Planner stays in Planning phase (zero switch tax); wait for the Worker completion notice.`
          } else if (res.mode === 'isolated') {
            text = `[orchestrator: isolated worker started] Delegated to isolated Worker ${res.workerId} (${res.executor}): ${res.summary}.${extraText}\nMain Planner stays in Planning phase (zero switch tax) and will receive the Worker completion notice automatically.`
          } else {
            text = `[orchestrator: phase -> executing] Plan handed off to Executor (${res.executor}): ${res.summary}.${extraText}\nBegin carrying out the plan in batches from the next step. File tools (edit/write) are FULLY UNLOCKED in Execution phase — prefer edit/write over bash heredocs or inline python file-writing scripts. On passing all verification checks, conclude directly to the user without calling ${HANDBACK_TOOL}.`
          }
          return [{ type: 'text', text }]
        },
      },
      execute: (args, exec) => this.controller.executeHandoff(args, exec),
      presentCall: (args) => {
        const parts = [args.plan]
        if (Array.isArray(args.targetFiles) && args.targetFiles.length > 0) parts.push(`\nTarget files:\n${args.targetFiles.map((f) => `- ${f}`).join('\n')}`)
        if (args.verifyCommand) parts.push(`\nVerify: \`${args.verifyCommand}\``)
        if (Array.isArray(args.replanIf) && args.replanIf.length > 0) parts.push(`\nRe-plan if:\n${args.replanIf.map((r) => `- ${r}`).join('\n')}`)
        if (args.review && args.review !== 'auto') parts.push(`\nReview: \`${args.review}\``)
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
        'Execution or Direct Executor phase only. Hand control back (or escalate out of Direct mode) to the Planner model when verification fails twice, blocked by persistent errors, root cause is unclear, scope expands into cross-module design, or a Re-plan trigger fires.',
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
            fromDirect: { type: 'boolean' },
            error: { type: 'string' },
          },
        },
        render: (_args, res) => [{
          type: 'text',
          text: !res.handedBack
            ? `Handback paused (${res.error || res.reason}); remaining in current phase.`
            : (res.fromDirect
              ? `[orchestrator: phase -> planning] [plan review] Direct Executor escalated to Planner (${res.planner}).\nReason: ${res.reason}\nReport:\n${res.report}`
              : `[orchestrator: phase -> planning] [plan review] Executor handed control back to Planner (${res.planner}).\nReason: ${res.reason}\nReport:\n${res.report}`),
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
        input: { hint: '[status|on|off|exec [once]|plan|pair <planner> <executor>|planner <model>|executor <model>|models]' },
        handler: ({ agent, rawInput }) => handleOrchestratorCommand({
          agent,
          rawInput,
          controller: this.controller,
          store: this.store,
          llm: ctx.llm,
          telemetry: this.telemetry,
        }),
      })
    })
  }

  // ---- Typert Remote methods for Client UI ----
  // Real implementations live in src/remote.js (dependency-free, unit-testable).
  // Signatures stay simple (no defaults/destructuring/rest) for the typert gateway.

  async getCatalog(force) {
    return this.remote.getCatalog(force)
  }

  async getState(sessionId) {
    return this.remote.getState(sessionId)
  }

  async updateGlobal(patch) {
    return this.remote.updateGlobal(patch)
  }

  async updateSession(sessionId, patch) {
    return this.remote.updateSession(sessionId, patch)
  }

  async resetSession(sessionId) {
    return this.remote.resetSession(sessionId)
  }

  async forceHandback(sessionId) {
    return this.remote.forceHandback(sessionId)
  }

  async getTelemetry(sessionId) {
    return this.remote.getTelemetry(sessionId)
  }

  async updatePricingOverride(modelKey, pricing) {
    return this.remote.updatePricingOverride(modelKey, pricing)
  }

  async stopWorker(sessionId, workerId) {
    return this.remote.stopWorker(sessionId, workerId)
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
      direct('stopWorker'),
    ]),
  }),
  enumerable: false,
  writable: false,
  configurable: false,
})
