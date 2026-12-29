import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { buildSchemasteryShape } from './src/config-fields.js'
import { createSessionAccessCheck, createSessionUsdReader, wireOrchestratorHost } from './src/host-wiring.js'
import { isValidSessionId } from './src/storage.js'
import { createOrchestratorRemote } from './src/remote.js'
import { OrchestratorController } from './src/state-machine.js'
import { OrchestratorStore } from './src/storage.js'
import { TelemetryStore } from './src/telemetry.js'
import { ObservationStore } from './src/observation-store.js'
import { ContractStore } from './src/contract-store.js'
import { HostQuotaStore, isAdmissionStopConfirmed } from './src/quota-store.js'
import { AdmissionReceiptLedger } from './src/admission-receipts.js'

// The Gateway rebinds this.ctx on the receiver of each method. Keep the queue
// and catalog per plugin, but never keep the calling Context on the plugin.
function bindRequests(dependencies) {
  const { readHostLlmStreamAttempts, readHostLlmStreamEvents, ...remoteDependencies } = dependencies
  const shared = { mutationQueues: new Map() }
  const { methods } = OrchestratorService.prototype[REMOTE_METHODS]
  const matchesRequest = (invocation, method) => invocation?.service === 'orchestrator'
    && invocation.request?.namespace === 'orchestrator' && invocation.request.method === method
  const liveSignal = signal => {
    try {
      // The native getter checks the receiver and ignores a shadowed `aborted`.
      return Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get.call(signal) === false
    } catch {
      return false
    }
  }
  return Object.fromEntries(methods.map(({ method }) => [method, (ctx, ...args) => {
    const invocation = ctx?.invocation
    const peer = invocation?.peer
    const principal = peer?.principal
    if (!principal?.kind || !matchesRequest(invocation, method)) {
      throw new Error('Forbidden: missing or mismatched remote invocation.')
    }
    // Gateway fixes the principal on the Peer, not in request args. Neither a
    // session grant nor a global action grant makes a non-owner the Host owner.
    if ((method === 'updateGlobal' || method === 'updatePricingOverride')
        && (!Object.hasOwn(principal, 'kind') || principal.kind !== 'owner' || invocation.peer.signal?.aborted)) {
      return { ok: false, error: 'Forbidden: only the host owner can change global settings or pricing.' }
    }
    const canAccessSession = createSessionAccessCheck(ctx, invocation)
    const { request, signal } = invocation
    const peerSignal = peer.signal
    const isLiveOwner = () => ctx.invocation === invocation && invocation.request === request
      && matchesRequest(invocation, method) && invocation.peer === peer && peer.principal === principal
      && Object.hasOwn(principal, 'kind') && principal.kind === 'owner'
      // For host usage and owner diagnostics, require independent peer and request lifetimes.
      && peerSignal !== signal && peer.signal === peerSignal && invocation.signal === signal
      && liveSignal(peerSignal) && liveSignal(signal)
    const ownerAtEntry = isLiveOwner()
    const isOwnerCaller = () => ownerAtEntry && isLiveOwner()
    const api = createOrchestratorRemote({ ...remoteDependencies, canAccessSession, isOwnerCaller }, shared)
    if (method !== 'getState') return api[method](...args)

    // Host-wide usage belongs only on this reply, never on the shared snapshot
    // or in the Remote core (which also builds mutation replies and reports).
    const [sessionId] = args
    return api.getState(sessionId).then(state => {
      // Session permission is independent of ownership, including after the catalog wait.
      if (sessionId != null && sessionId !== '' && !canAccessSession(sessionId)) {
        throw new Error('Forbidden: caller does not have access to this session.')
      }
      if (!isOwnerCaller() || typeof readHostLlmStreamAttempts !== 'function'
          || typeof readHostLlmStreamEvents !== 'function') return state
      const hostLlmStreamAttempts = readHostLlmStreamAttempts()
      if (!hostLlmStreamAttempts) return state
      const hostLlmStreamEvents = readHostLlmStreamEvents()
      if (!Array.isArray(hostLlmStreamEvents)) return state
      return { ...state, hostLlmStreamAttempts, hostLlmStreamEvents }
    })
  }]))
}

export default class OrchestratorService extends Service {
  static inject = ['agents', 'llm', 'tools', 'systemPrompt', 'remoteAccess']

  static Config = z.object(buildSchemasteryShape(z))

  #hostStreams

  constructor(ctx, config = {}) {
    super(ctx, 'orchestrator')
    this.config = config
    this.store = new OrchestratorStore({ storageDir: config.storageDir, logger: ctx.logger })
    this._cachedRuntimeCosts = {}
    this.telemetry = new TelemetryStore({
      storageDir: config.storageDir,
      logger: ctx.logger,
      getTierThresholds: () => {
        const thresholds = []
        const collect = (entry) => {
          if (!Array.isArray(entry?.tiers)) return
          for (const t of entry.tiers) {
            if (typeof t?.inputTokensAbove === 'number' && Number.isFinite(t.inputTokensAbove)) {
              thresholds.push(t.inputTokensAbove)
            }
          }
        }
        for (const v of Object.values(this.store.getPricingOverrides() || {})) collect(v)
        for (const v of Object.values(this._cachedRuntimeCosts || {})) collect(v)
        return thresholds
      },
    })
    this.observations = new ObservationStore({ storageDir: config.storageDir, logger: ctx.logger })
    this.contracts = new ContractStore({ storageDir: config.storageDir, logger: ctx.logger })
    this.quotaStore = (config.persistHostQuota || config.strictAdmissionGate)
      ? new HostQuotaStore({ storageDir: config.storageDir, logger: ctx.logger })
      : null
    this.admissionReceipts = new AdmissionReceiptLedger({ storageDir: config.storageDir, logger: ctx.logger })
    // Bind through a closure so Cordis Proxy receivers never fail private-field brand checks.
    this.getCurrentAdmissionReceipt = () => this.#hostStreams?.getCurrentAdmissionReceipt?.() || null
    this.getAdmissionFaultState = () => this.#hostStreams?.getAdmissionFaultState?.() || { locked: false, reason: null, strictAdmissionGate: Boolean(config.strictAdmissionGate), controlledSessionId: config.controlledSessionId || null }
    this.getControlledSessionState = (sid) => this.#hostStreams?.getControlledSessionState?.(sid) || null
    this.recoverControlledSession = (opts) => this.#hostStreams?.recoverControlledSession?.(opts) || { ok: false, error: 'Host stream gate is not initialized.' }
    // Background lifecycle hooks are local, never a substitute for Remote identity.
    this._localSessionAccess = createSessionAccessCheck(ctx)
    this.controller = new OrchestratorController({
      store: this.store,
      llm: ctx.llm,
      observations: this.observations,
      contracts: this.contracts,
      getUserQuestions: () => (typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined),
      getCompaction: () => (typeof ctx.get === 'function' ? ctx.get('compaction') : undefined),
      getSubagents: () => (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined),
      getWorkingDirectory: () => (typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined),
      getSessionUsd: createSessionUsdReader({
        telemetry: this.telemetry,
        store: this.store,
        getRuntimeCosts: () => this._cachedRuntimeCosts,
        canAccessSession: this._localSessionAccess,
      }),
      logger: ctx.logger,
    })
    this.remote = bindRequests({
      store: this.store,
      telemetry: this.telemetry,
      observations: this.observations,
      contracts: this.contracts,
      quotaStore: this.quotaStore,
      controller: this.controller,
      llm: ctx.llm,
      readHostLlmStreamAttempts: () => this.#hostStreams?.readHostLlmStreamAttempts(),
      readHostLlmStreamEvents: () => this.#hostStreams?.readHostLlmStreamEvents(),
      recoverHostQuota: (opts) => this.#hostStreams?.recoverHostQuota(opts),
      onCatalogUpdated: (costs) => { this._cachedRuntimeCosts = costs },
      getAgents: () => (typeof ctx.agents.list === 'function' ? ctx.agents.list() : []),
      getAgent: (id) => (typeof ctx.agents.get === 'function' ? ctx.agents.get(id) : undefined),
      syncAgentModelForPhase: (agent) => this.controller.syncAgentModelForPhase(agent),
    })
    this.typertRemote = bindTypertRemote(this, 'orchestrator')
  }

  async [Service.init]() {
    await this.store.load()
    await this.telemetry.load()
    const receiptLoad = this.admissionReceipts.loadSync()
    const receiptLoadFailed = receiptLoad?.ok !== true
    this.store.applyHostConfig(this.config)
    // Cold restart: runtime counters (checkpoint schedule, error streak, pending
    // review) are process-local and lost on restart. A persisted `executing`
    // phase would leave an unguarded session, so fall back conservatively to
    // Planning with an audit entry (mirrors `onInboxInserted`).
    this.controller.reconcileColdRestart()

    const { createOnlyTarget } = this.config
    let isAgentLoopRequest
    if (createOnlyTarget !== undefined) {
      // Keep the strict gates installed even on hosts without the loop marker.
      try { isAgentLoopRequest = (await import('@deepseek-ai/dsh-llm')).isAgentLoopRequest }
      catch { /* the strict pre-step gate will reject */ }
    }
    const strictAdmissionGate = this.config.strictAdmissionGate === true
    const rawControlledSid = this.config.controlledSessionId
    const hasControlledSidConfig = Object.hasOwn(this.config, 'controlledSessionId') && rawControlledSid !== undefined && rawControlledSid !== ''
    const controlledSessionId = hasControlledSidConfig && isValidSessionId(rawControlledSid)
      ? rawControlledSid
      : null
    let quotaPersistence = null
    if (strictAdmissionGate || (this.quotaStore && this.config.maxHostModelAttempts !== undefined)) {
      const getReceiptSummary = () => {
        let maxUsed = 0
        for (const adm of this.admissionReceipts.admissions.values()) {
          if (Number.isSafeInteger(adm?.used) && adm.used > maxUsed) maxUsed = adm.used
        }
        return {
          ok: !receiptLoadFailed && !this.admissionReceipts.conflicts.some((c) => c.kind === 'corrupt_line'),
          count: this.admissionReceipts.admissions.size,
          maxUsed,
        }
      }
      const canOmitFromPending = strictAdmissionGate
        ? (sid, aid, entry) => {
            // Proof B: explicit owner/operator session recovery for this exact admission ID.
            if (
              Array.isArray(entry?.recoveredAdmissionIds)
              && entry.recoveredAdmissionIds.includes(aid)
              && typeof entry?.recoveredAt === 'number'
              && typeof entry?.recoveryReason === 'string'
              && entry.recoveryReason.trim().length >= 3
              && isAdmissionStopConfirmed(entry, aid)
            ) {
              return true
            }
            // Proof A: complete receipt closure, confirmed stop, and valid historical telemetry step link.
            if (receiptLoadFailed || this.telemetry.walReadFault) return false
            const sum = this.admissionReceipts.getSummary(aid)
            if (!sum || sum.complete !== true || !sum.closure || sum.closure.sessionId !== sid) return false
            if (!isAdmissionStopConfirmed(entry, aid)) return false
            const check = this.telemetry.hasVerifiedStepLink({
              sessionId: sid,
              seq: sum.closure.seq,
              admissionId: aid,
              reservationId: sum.closure.reservationId,
              attemptId: sum.closure.attemptId,
            })
            return Boolean(check?.ok)
          }
        : null
      const getReceiptAdmissionsBySession = () => {
        const strictBySession = Object.create(null)
        const legacyBySession = Object.create(null)
        const ordinaryIds = []
        for (const adm of this.admissionReceipts.admissions.values()) {
          if (!adm?.sessionId || !isValidSessionId(adm.sessionId)) continue
          if (adm.strict === false) {
            ordinaryIds.push(adm.admissionId)
            continue
          }
          const bucket = adm.strict === true ? strictBySession : legacyBySession
          const list = bucket[adm.sessionId] || (bucket[adm.sessionId] = [])
          if (!list.includes(adm.admissionId)) list.push(adm.admissionId)
        }
        return { strictBySession, legacyBySession, ordinaryIds }
      }
      const receiptAdmissionsBySession = strictAdmissionGate ? getReceiptAdmissionsBySession() : null
      const initialQuota = this.quotaStore
        ? await this.quotaStore.load({ receiptSummary: getReceiptSummary(), canOmitFromPending, receiptAdmissionsBySession })
        : {}
      const initFaults = []
      if (strictAdmissionGate) {
        if (!this.config.persistHostQuota) initFaults.push('STRICT_MISSING_QUOTA_PERSISTENCE')
        if (this.config.maxHostModelAttempts === undefined) initFaults.push('STRICT_MISSING_ATTEMPT_LIMIT')
        if (hasControlledSidConfig && !controlledSessionId) initFaults.push('STRICT_INVALID_CONTROLLED_SESSION_ID')
        if (this.store.readFault) initFaults.push('STRICT_STATE_READ_FAULT')
        if (this.telemetry.walReadFault) initFaults.push('STRICT_TELEMETRY_WAL_READ_FAULT')
        if (receiptLoadFailed) initFaults.push('STRICT_RECEIPT_READ_FAULT')
      }
      const initFaultReason = initFaults[0] || null
      quotaPersistence = {
        ...initialQuota,
        strictAdmissionGate,
        controlledSessionId,
        receiptLoadFailed,
        receiptAdmissions: [...this.admissionReceipts.admissions.values()].flatMap((a) => {
          const sids = Array.isArray(a.claimedSessionIds) && a.claimedSessionIds.length > 0
            ? a.claimedSessionIds
            : (a.sessionId ? [a.sessionId] : [])
          return sids.map((sid) => ({ admissionId: a.admissionId, sessionId: sid, strict: a.strict }))
        }),
        receiptAdmissionsBySession,
        canOmitFromPending,
        initFaults,
        hasPersistHostQuota: Boolean(this.config.persistHostQuota && this.quotaStore),
        ...(initFaultReason ? { initFaultReason } : {}),
        onUpdate: this.quotaStore ? (snapshot) => {
          if (strictAdmissionGate && this.quotaStore.protectDiskLedger) {
            throw Object.assign(new Error('Main quota ledger is protected; refusing sidecar-only write.'), { code: 'QUOTA_LEDGER_PROTECTED' })
          }
          this.quotaStore.saveSync(snapshot)
        } : undefined,
        onAdmission: this.quotaStore ? (receipt) => this.quotaStore.appendAdmissionAuditSync(receipt) : undefined,
        onAdmissionHandoff: (handoff) => this.admissionReceipts.recordAdmission(handoff),
        onSidecarFaultUpdate: this.quotaStore ? (snapshot) => { this.quotaStore.saveSidecarFaultSync(snapshot) } : undefined,
        verifyPersisted: this.quotaStore ? (expectedUsed) => this.quotaStore.verifyTrustedUncommittedSync(expectedUsed) : undefined,
        recoverLock: this.quotaStore
          ? (opts) => this.quotaStore.recoverLock({
              ...opts,
              receiptSummary: getReceiptSummary(),
              canOmitFromPending,
              receiptAdmissionsBySession: strictAdmissionGate ? getReceiptAdmissionsBySession() : null,
            })
          : undefined,
        onRecover: this.quotaStore ? () => {
          this.quotaStore.writeFault = false
          this.quotaStore.writeFaultReason = null
          this.quotaStore.readFault = false
          this.quotaStore.protectDiskLedger = false
        } : undefined,
        flush: () => (this.quotaStore ? this.quotaStore.flush() : Promise.resolve()),
      }
    }
    this.controller._checkControlledDispatchAllowed = (sid) => this.#hostStreams?.checkControlledDispatchAllowed?.(sid) ?? { ok: true }
    this.#hostStreams = wireOrchestratorHost({
      ctx: this.ctx,
      maxHostModelAttempts: this.config.maxHostModelAttempts,
      quotaPersistence,
      createOnlyTarget,
      isAgentLoopRequest,
      controller: this.controller,
      store: this.store,
      telemetry: this.telemetry,
      observations: this.observations,
      contracts: this.contracts,
      defineTool,
      canAccessSession: this._localSessionAccess,
    })
  }

  // ---- Typert Remote methods for Client UI ----
  // Real implementations live in src/remote.js (dependency-free, unit-testable).
  // Signatures stay simple (no defaults/destructuring/rest) for the typert gateway.

  async getCatalog(force) {
    return this.remote.getCatalog(this.ctx, force)
  }

  async getState(sessionId) {
    return this.remote.getState(this.ctx, sessionId)
  }

  async updateGlobal(patch) {
    return this.remote.updateGlobal(this.ctx, patch)
  }

  async updateSession(sessionId, patch) {
    return this.remote.updateSession(this.ctx, sessionId, patch)
  }

  async resetSession(sessionId) {
    return this.remote.resetSession(this.ctx, sessionId)
  }

  async forceHandback(sessionId) {
    return this.remote.forceHandback(this.ctx, sessionId)
  }

  async getTelemetry(sessionId) {
    return this.remote.getTelemetry(this.ctx, sessionId)
  }

  async updatePricingOverride(modelKey, pricing) {
    return this.remote.updatePricingOverride(this.ctx, modelKey, pricing)
  }

  async stopWorker(sessionId, workerId) {
    return this.remote.stopWorker(this.ctx, sessionId, workerId)
  }

  async compactSession(sessionId) {
    return this.remote.compactSession(this.ctx, sessionId)
  }

  async generateBrief(sessionId) {
    return this.remote.generateBrief(this.ctx, sessionId)
  }

  async exportReport(format, sessionId) {
    return this.remote.exportReport(this.ctx, format, sessionId)
  }

  recordAdmissionAttempt(payload) {
    const blockReason = this.#hostStreams?.getStrictLedgerBlockReason?.()
    if (blockReason) {
      return { ok: false, reason: blockReason }
    }
    const hostOwner = payload?.admissionId ? (this.#hostStreams?.getAdmissionOwner?.(payload.admissionId) || null) : null
    const receiptOwner = payload?.admissionId ? (this.admissionReceipts.admissions.get(payload.admissionId)?.sessionId || null) : null
    if (hostOwner && receiptOwner && hostOwner !== receiptOwner) {
      return { ok: false, reason: 'CONTROLLED_SESSION_CONFLICT' }
    }
    const owner = hostOwner || receiptOwner || null
    if (owner && payload?.sessionId && payload.sessionId !== owner) {
      return { ok: false, reason: 'SESSION_OWNER_MISMATCH' }
    }
    if (this.config.strictAdmissionGate === true && owner && !payload?.sessionId) {
      return { ok: false, reason: 'MISSING_SESSION_ID' }
    }
    const res = this.admissionReceipts.recordTransportAttempt(payload)
    if (res?.ok && payload?.admissionId) {
      this.#hostStreams?.notifyAdmissionAttempt?.({ admissionId: payload.admissionId, sessionId: owner || payload.sessionId || null })
    }
    return res
  }

  closeAdmissionStream(payload) {
    const blockReason = this.#hostStreams?.getStrictLedgerBlockReason?.()
    if (blockReason) {
      return { ok: false, settled: false, reason: blockReason }
    }
    const hostOwner = payload?.admissionId ? (this.#hostStreams?.getAdmissionOwner?.(payload.admissionId) || null) : null
    const receiptOwner = payload?.admissionId ? (this.admissionReceipts.admissions.get(payload.admissionId)?.sessionId || null) : null
    if (hostOwner && receiptOwner && hostOwner !== receiptOwner) {
      return { ok: false, settled: false, reason: 'CONTROLLED_SESSION_CONFLICT' }
    }
    const owner = hostOwner || receiptOwner || null
    if (owner && payload?.sessionId && payload.sessionId !== owner) {
      return { ok: false, settled: false, reason: 'SESSION_OWNER_MISMATCH' }
    }
    const cancelRequested = Boolean(payload?.cancelRequested)
    if (cancelRequested) {
      if (payload?.admissionId) {
        const notifyRes = this.#hostStreams?.notifyAdmissionClosed?.({
          admissionId: payload.admissionId,
          cancelRequested: true,
          settlePending: false,
          externalTransportStopConfirmed: payload.externalTransportStopConfirmed ?? null,
        })
        if (notifyRes && notifyRes.ok === false) {
          return { ok: false, cancelRequested: true, settled: false, reason: notifyRes.reason || 'CLOSE_PERSIST_FAILED' }
        }
      }
      return { ok: true, cancelRequested: true, settled: false }
    }
    const res = this.admissionReceipts.closeStream(payload, {
      validateBeforeClose: ({ sessionId, seq, admissionId, reservationId, attemptId }) => {
        if (sessionId && Number.isSafeInteger(seq)) {
          return this.telemetry.canLinkAdmissionToStep({ sessionId, seq, admissionId, reservationId, attemptId })
        }
        return { ok: true }
      },
    })
    if (!res.ok) return res
    let linkOk = true
    let linkError = null
    if (res.entry?.sessionId && Number.isSafeInteger(res.entry.seq)) {
      const linkRes = this.telemetry.linkAdmissionToStep({
        sessionId: res.entry.sessionId,
        seq: res.entry.seq,
        admissionId: res.entry.admissionId,
        reservationId: res.entry.reservationId,
        attemptId: res.entry.attemptId || payload?.attemptId || null,
      })
      if (!linkRes?.ok) {
        linkOk = false
        linkError = linkRes?.reason || 'TELEMETRY_LINK_FAILED'
      }
    }
    const receiptSummary = this.admissionReceipts.getSummary(res.entry.admissionId)
    const receiptComplete = receiptSummary?.complete === true
    const stopConfirmed = payload?.externalTransportStopConfirmed === true
    const requireStop = Boolean(this.config.strictAdmissionGate === true || payload?.externalTransportStopConfirmed === false)
    const canSettle = Boolean(linkOk && receiptComplete && (!requireStop || stopConfirmed))
    let notifyRes = { ok: true }
    if (payload?.admissionId) {
      notifyRes = this.#hostStreams?.notifyAdmissionClosed?.({
        admissionId: payload.admissionId,
        cancelRequested: false,
        settlePending: canSettle,
        externalTransportStopConfirmed: payload.externalTransportStopConfirmed ?? null,
        alreadyClosed: Boolean(res?.idempotent),
      }) || { ok: true }
    }
    if (notifyRes.ok === false) {
      return {
        ...res,
        ok: false,
        telemetryLinked: linkOk,
        settled: false,
        complete: receiptComplete,
        reason: notifyRes.reason || 'CLOSE_PERSIST_FAILED',
        ...(linkOk ? {} : { linkError }),
      }
    }
    if (!linkOk) {
      return { ...res, ok: false, telemetryLinked: false, settled: false, complete: receiptComplete, linkError }
    }
    if (!canSettle) {
      return {
        ...res,
        ok: false,
        telemetryLinked: linkOk,
        settled: false,
        complete: receiptComplete,
        reason: !receiptComplete ? 'RECEIPT_INCOMPLETE' : 'EXTERNAL_STOP_NOT_CONFIRMED',
      }
    }
    return res.entry?.sessionId && Number.isSafeInteger(res.entry.seq)
      ? { ...res, telemetryLinked: true, settled: true, complete: true }
      : { ...res, settled: true, complete: true }
  }

  getAdmissionReceipts(admissionId = null) {
    return this.admissionReceipts.getSummary(admissionId)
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
