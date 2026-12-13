import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { buildSchemasteryShape } from './src/config-fields.js'
import { createSessionAccessCheck, createSessionUsdReader, wireOrchestratorHost } from './src/host-wiring.js'
import { createOrchestratorRemote } from './src/remote.js'
import { OrchestratorController } from './src/state-machine.js'
import { OrchestratorStore } from './src/storage.js'
import { TelemetryStore } from './src/telemetry.js'
import { ObservationStore } from './src/observation-store.js'
import { ContractStore } from './src/contract-store.js'

export default class OrchestratorService extends Service {
  static inject = ['agents', 'llm', 'tools', 'systemPrompt']

  static Config = z.object(buildSchemasteryShape(z))

  constructor(ctx, config = {}) {
    super(ctx, 'orchestrator')
    this.config = config
    this.store = new OrchestratorStore({ storageDir: config.storageDir, logger: ctx.logger })
    this.telemetry = new TelemetryStore({ storageDir: config.storageDir, logger: ctx.logger })
    this.observations = new ObservationStore({ storageDir: config.storageDir, logger: ctx.logger })
    this.contracts = new ContractStore({ storageDir: config.storageDir, logger: ctx.logger })
    this._canAccessSession = createSessionAccessCheck(ctx)
    this.controller = new OrchestratorController({
      store: this.store,
      llm: ctx.llm,
      observations: this.observations,
      contracts: this.contracts,
      getUserQuestions: () => (typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined),
      getCompaction: () => (typeof ctx.get === 'function' ? ctx.get('compaction') : undefined),
      getSubagents: () => (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined),
      getSessionUsd: createSessionUsdReader({
        telemetry: this.telemetry,
        store: this.store,
        canAccessSession: this._canAccessSession,
      }),
      logger: ctx.logger,
    })
    this.remote = createOrchestratorRemote({
      store: this.store,
      telemetry: this.telemetry,
      observations: this.observations,
      controller: this.controller,
      llm: ctx.llm,
      getAgents: () => (typeof ctx.agents.list === 'function' ? ctx.agents.list() : []),
      getAgent: (id) => (typeof ctx.agents.get === 'function' ? ctx.agents.get(id) : undefined),
      syncAgentModelForPhase: (agent) => this.controller.syncAgentModelForPhase(agent),
      canAccessSession: this._canAccessSession,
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

    wireOrchestratorHost({
      ctx: this.ctx,
      controller: this.controller,
      store: this.store,
      telemetry: this.telemetry,
      observations: this.observations,
      contracts: this.contracts,
      defineTool,
      canAccessSession: this._canAccessSession,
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

  async compactSession(sessionId) {
    return this.remote.compactSession(sessionId)
  }

  async generateBrief(sessionId) {
    return this.remote.generateBrief(sessionId)
  }

  async exportReport(format, sessionId) {
    return this.remote.exportReport(format, sessionId)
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
      direct('compactSession'),
      direct('generateBrief'),
      direct('exportReport'),
    ]),
  }),
  enumerable: false,
  writable: false,
  configurable: false,
})
