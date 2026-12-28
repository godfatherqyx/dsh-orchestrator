import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { normalizePricingOverride } from './pricing.js'
import {
  defaultGlobalConfig,
  normalizeContractMode as normalizeContractModeValue,
  normalizeExecutionMode as normalizeExecutionModeValue,
  normalizeFinalReview as normalizeFinalReviewValue,
  normalizePolicyValue,
  POLICY_FIELDS,
  POLICY_FIELD_MAP,
  SESSION_OVERRIDABLE_KEYS,
} from './config-fields.js'

export const DEFAULT_MAX_SESSIONS = 200
export const DEFAULT_MAX_HISTORY = 50
export const CURRENT_STORAGE_VERSION = 4

export const MAX_ACTIVE_PLAN_CHARS = 8192
export const MAX_PLAN_SUMMARY_CHARS = 300
export const MAX_HISTORY_SUMMARY_CHARS = 300
export const MAX_HISTORY_REASON_CHARS = 500

const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/

/** Derived from src/config-fields.js — the single source of truth for policy defaults. */
export const DEFAULT_GLOBAL_CONFIG = defaultGlobalConfig()

/** Normalize finalReview policy ('smart' | 'always' | 'off'), tolerating legacy booleans. */
export function normalizeFinalReview(value, fallback = DEFAULT_GLOBAL_CONFIG.finalReview) {
  return normalizeFinalReviewValue(value, fallback)
}

/** Normalize executionMode ('auto' | 'inline' | 'isolated'). */
export function normalizeExecutionMode(value, fallback = DEFAULT_GLOBAL_CONFIG.executionMode) {
  return normalizeExecutionModeValue(value, fallback)
}

/** Normalize contractMode ('off' | 'record' | 'on'). */
export function normalizeContractMode(value, fallback = DEFAULT_GLOBAL_CONFIG.contractMode) {
  return normalizeContractModeValue(value, fallback)
}

/** Keys that must never be used as plain-object map keys (prototype pollution surface). */
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
function safeMapKey(key) {
  const k = String(key || '').trim()
  return k && !UNSAFE_MAP_KEYS.has(k) ? k : ''
}

/** Validate a session ID to prevent prototype pollution and path/key injection. */
export function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false
  const trimmed = sessionId.trim()
  if (!trimmed || trimmed !== sessionId) return false
  if (UNSAFE_MAP_KEYS.has(trimmed)) return false
  return SESSION_ID_RE.test(trimmed)
}

function capString(val, maxLen) {
  if (typeof val !== 'string') return null
  return val.length > maxLen ? val.slice(0, maxLen) : val
}

/** Normalize a route selection object or return null if invalid. */
export function normalizeRoute(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || !model) return null
  const effort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : ''
  return effort ? { provider, model, reasoningEffort: effort } : { provider, model }
}

function normalizePositiveInt(value, fallback, min = 0, max = 100) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n < min) return min
  if (n > max) return max
  return n
}

function normalizeGlobal(raw) {
  const g = raw && typeof raw === 'object' ? raw : {}
  const out = {
    planner: normalizeRoute(g.planner),
    executor: normalizeRoute(g.executor),
    fallbackExecutor: normalizeRoute(g.fallbackExecutor),
    reviewer: normalizeRoute(g.reviewer),
  }
  for (const field of POLICY_FIELDS) {
    out[field.key] = normalizePolicyValue(field, g[field.key], field.defaultValue)
  }
  return out
}

function normalizeHistoryEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const summary = typeof raw.summary === 'string' ? capString(raw.summary, MAX_HISTORY_SUMMARY_CHARS) : ''
  const reason = typeof raw.reason === 'string' && raw.reason ? capString(raw.reason, MAX_HISTORY_REASON_CHARS) : null
  return {
    ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : Date.now(),
    type: typeof raw.type === 'string' ? raw.type : 'handoff',
    fromModel: typeof raw.fromModel === 'string' ? raw.fromModel : '',
    toModel: typeof raw.toModel === 'string' ? raw.toModel : '',
    summary,
    ...(reason ? { reason } : {}),
  }
}

function normalizePersistedWorker(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.workerId !== 'string' || !raw.workerId.trim()) return null
  return {
    workerId: raw.workerId.trim(),
    name: typeof raw.name === 'string' ? capString(raw.name, 80) : raw.workerId.trim(),
    summary: typeof raw.summary === 'string' ? capString(raw.summary, 240) : '',
    executor: typeof raw.executor === 'string' ? capString(raw.executor, 120) : '',
    status: raw.status === 'stopRequested' || raw.status === 'unconfirmed' ? raw.status : 'running',
    wave: Number.isSafeInteger(raw.wave) && raw.wave > 0 ? raw.wave : 1,
    ...(typeof raw.boundRunId === 'string' && raw.boundRunId.trim() ? { boundRunId: capString(raw.boundRunId.trim(), 120) } : {}),
    ...(raw.residencyActive === true ? { residencyActive: true } : {}),
    ...(Array.isArray(raw.previousRunIds) && raw.previousRunIds.length > 0
      ? { previousRunIds: [...new Set(raw.previousRunIds.map((r) => (typeof r === 'string' ? r.trim() : '')).filter(Boolean))].slice(-20) }
      : {}),
    targetFiles: Array.isArray(raw.targetFiles) ? raw.targetFiles.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 40) : [],
    verifyCommand: typeof raw.verifyCommand === 'string' ? capString(raw.verifyCommand, 300) : '',
    startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : Date.now(),
    workspaceRoot: typeof raw.workspaceRoot === 'string' ? capString(raw.workspaceRoot, 300) : '',
  }
}

/** Create a fresh default per-session state object. */
export function createDefaultSessionState(now = Date.now()) {
  return {
    phase: 'planning',
    directOnce: false,
    activePlan: null,
    activePlanSummary: null,
    executorStepsSinceReview: 0,
    handoffsInTurn: 0,
    totalHandoffs: 0,
    completedTurns: 0,
    firstPassTurns: 0,
    reworkTurns: 0,
    autoFailoverCount: 0,
    entered: false,
    updatedAt: now,
    history: [],
    activeWorkers: [],
    unconfirmedColdRestartWorkers: [],
  }
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object') return createDefaultSessionState()
  const base = createDefaultSessionState(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now())
  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled
  if (raw.planner !== undefined) base.planner = raw.planner === null ? null : normalizeRoute(raw.planner)
  if (raw.executor !== undefined) base.executor = raw.executor === null ? null : normalizeRoute(raw.executor)
  if (raw.fallbackExecutor !== undefined) base.fallbackExecutor = raw.fallbackExecutor === null ? null : normalizeRoute(raw.fallbackExecutor)
  if (raw.reviewer !== undefined) base.reviewer = raw.reviewer === null ? null : normalizeRoute(raw.reviewer)
  for (const key of SESSION_OVERRIDABLE_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null) {
      const field = POLICY_FIELD_MAP[key]
      const val = normalizePolicyValue(field, raw[key], undefined)
      if (val !== undefined) base[key] = val
    }
  }
  base.phase = raw.phase === 'executing' || raw.phase === 'reviewing' || raw.phase === 'direct' ? raw.phase : 'planning'
  base.directOnce = base.phase === 'direct' ? Boolean(raw.directOnce) : false
  base.activePlan = typeof raw.activePlan === 'string' ? capString(raw.activePlan, MAX_ACTIVE_PLAN_CHARS) : null
  base.activePlanSummary = typeof raw.activePlanSummary === 'string' ? capString(raw.activePlanSummary, MAX_PLAN_SUMMARY_CHARS) : null
  base.executorStepsSinceReview = normalizePositiveInt(raw.executorStepsSinceReview, 0, 0, 10000)
  base.handoffsInTurn = normalizePositiveInt(raw.handoffsInTurn, 0, 0, 10000)
  base.totalHandoffs = normalizePositiveInt(raw.totalHandoffs, 0, 0, 1000000)
  base.completedTurns = normalizePositiveInt(raw.completedTurns, 0, 0, 1000000)
  base.firstPassTurns = normalizePositiveInt(raw.firstPassTurns, 0, 0, 1000000)
  base.reworkTurns = normalizePositiveInt(raw.reworkTurns, Math.max(0, base.completedTurns - base.firstPassTurns), 0, 1000000)
  base.autoFailoverCount = normalizePositiveInt(raw.autoFailoverCount, 0, 0, 1000000)
  base.entered = Boolean(raw.entered)
  if (Array.isArray(raw.history)) {
    base.history = raw.history.map(normalizeHistoryEntry).filter(Boolean).slice(-DEFAULT_MAX_HISTORY)
  }
  if (Array.isArray(raw.activeWorkers)) {
    base.activeWorkers = raw.activeWorkers.map(normalizePersistedWorker).filter(Boolean).slice(0, 10)
  }
  if (Array.isArray(raw.unconfirmedColdRestartWorkers)) {
    base.unconfirmedColdRestartWorkers = raw.unconfirmedColdRestartWorkers.map(normalizePersistedWorker).filter(Boolean).slice(0, 10)
  }
  return base
}

/** Merge global defaults with session-level overrides. */
export function resolveEffectiveConfig(storeData, sessionId) {
  const globalCfg = storeData.global
  const sessions = storeData.sessions
  const session = (sessionId && sessions && Object.hasOwn(sessions, sessionId))
    ? sessions[sessionId]
    : undefined
  const out = {
    enabled: session && typeof session.enabled === 'boolean' ? session.enabled : globalCfg.defaultEnabled,
    planner: session && session.planner !== undefined ? session.planner : globalCfg.planner,
    executor: session && session.executor !== undefined ? session.executor : globalCfg.executor,
    fallbackExecutor: session && session.fallbackExecutor !== undefined ? session.fallbackExecutor : globalCfg.fallbackExecutor,
    reviewer: session && session.reviewer !== undefined ? session.reviewer : globalCfg.reviewer,
  }
  for (const key of SESSION_OVERRIDABLE_KEYS) {
    const field = POLICY_FIELD_MAP[key]
    const gVal = globalCfg[key]
    out[key] = (session && session[key] !== undefined)
      ? normalizePolicyValue(field, session[key], gVal)
      : gVal
  }
  return out
}

/** Default directory under $DSH_HOME/storages/dsh-orchestrator. */
export function defaultStorageDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'storages', 'dsh-orchestrator')
}

function normalizePricingOverridesMap(raw) {
  const out = Object.create(null)
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw)) {
    const key = safeMapKey(k)
    if (!key) continue
    const norm = normalizePricingOverride(v)
    if (norm) out[key] = norm
  }
  return out
}

/** Durable atomic JSON store for global orchestrator config and session states. */
export class OrchestratorStore {
  constructor(options = {}) {
    const dir = options.storageDir || defaultStorageDir()
    this.filePath = options.filePath || join(dir, 'state.json')
    this.maxSessions = options.maxSessions || DEFAULT_MAX_SESSIONS
    this.maxHistory = options.maxHistory || DEFAULT_MAX_HISTORY
    this.logger = options.logger || null
    this.data = {
      version: CURRENT_STORAGE_VERSION,
      global: normalizeGlobal({}),
      sessions: Object.create(null),
      pricingOverrides: Object.create(null),
    }
    this._writeQueue = Promise.resolve()
    this._saveTimer = null
    this._loaded = false
    this._persistedFileExists = false
    this.corruptBackupPath = null
    this.newerVersionDetected = false
    this.readFault = false
    this.writeFailures = 0
    this.lastWriteError = null
  }

  getHealth() {
    return {
      corruptBackupPath: this.corruptBackupPath,
      newerVersionDetected: this.newerVersionDetected,
      readFault: this.readFault,
      writeFailures: this.writeFailures,
      lastWriteError: this.lastWriteError,
    }
  }

  async load() {
    let migrated = false
    this.corruptBackupPath = null
    this.newerVersionDetected = false
    this.readFault = false
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      const prevVersion = typeof parsed?.version === 'number' ? parsed.version : 1
      if (prevVersion > CURRENT_STORAGE_VERSION) {
        this.newerVersionDetected = true
        this.logger?.warn?.(`[dsh-orchestrator] state.json version ${prevVersion} is newer than supported ${CURRENT_STORAGE_VERSION}; refusing to overwrite.`)
      }
      const sessions = Object.create(null)
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [sid, val] of Object.entries(parsed.sessions)) {
          if (!isValidSessionId(sid)) continue
          sessions[sid] = normalizeSession(val)
        }
      }
      const globalCfg = normalizeGlobal(parsed && parsed.global)
      // Migrate legacy v1/v2 defaults -> v3 event-driven defaults (reviewEverySteps=0, maxHandoffsPerTurn=20)
      if (prevVersion < CURRENT_STORAGE_VERSION) {
        migrated = true
        if (prevVersion < 2 && globalCfg.reviewEverySteps === 6 && globalCfg.finalReview === 'always') {
          globalCfg.finalReview = DEFAULT_GLOBAL_CONFIG.finalReview
        }
        if (prevVersion < 3) {
          if (globalCfg.reviewEverySteps === 12 || globalCfg.reviewEverySteps === 6) {
            globalCfg.reviewEverySteps = DEFAULT_GLOBAL_CONFIG.reviewEverySteps
          }
          if (globalCfg.maxHandoffsPerTurn === 8) {
            globalCfg.maxHandoffsPerTurn = DEFAULT_GLOBAL_CONFIG.maxHandoffsPerTurn
          }
        }
      }
      this.data = {
        version: this.newerVersionDetected ? prevVersion : CURRENT_STORAGE_VERSION,
        global: globalCfg,
        sessions,
        pricingOverrides: normalizePricingOverridesMap(parsed && parsed.pricingOverrides),
      }
      this._pruneSessions()
      this._persistedFileExists = true
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.readFault = true
        const backupPath = `${this.filePath}.corrupt-${Date.now()}`
        try {
          await rename(this.filePath, backupPath)
          this.corruptBackupPath = backupPath
          this.logger?.warn?.(`[dsh-orchestrator] Corrupt state.json moved to ${backupPath}: ${err instanceof Error ? err.message : String(err)}`)
        } catch (renameErr) {
          this.logger?.warn?.(`[dsh-orchestrator] Failed to read state.json (${err instanceof Error ? err.message : String(err)}); backup failed: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`)
        }
      }
      this._persistedFileExists = false
      this.data = {
        version: CURRENT_STORAGE_VERSION,
        global: normalizeGlobal({}),
        sessions: Object.create(null),
        pricingOverrides: Object.create(null),
      }
    }
    this._loaded = true
    if (migrated && !this.newerVersionDetected) this.scheduleSave(0)
    return this.data
  }

  /** Apply initial cordis.patch.yml defaults when persisted routes are unset or overridePersisted is true. */
  applyHostConfig(config) {
    if (!config || typeof config !== 'object') return
    const force = Boolean(config.overridePersisted)
    const isFresh = !this._persistedFileExists && !this._hasExplicitPersistedGlobal()
    const canApplyPolicy = force || isFresh
    const g = this.data.global
    if (force || g.planner === null) {
      const planner = normalizeRoute({
        provider: config.plannerProvider,
        model: config.plannerModel,
        reasoningEffort: config.plannerReasoningEffort,
      })
      if (planner) g.planner = planner
    }
    if (force || g.executor === null) {
      const executor = normalizeRoute({
        provider: config.executorProvider,
        model: config.executorModel,
        reasoningEffort: config.executorReasoningEffort,
      })
      if (executor) g.executor = executor
    }
    if (force || g.fallbackExecutor === null) {
      const fallbackExecutor = normalizeRoute({
        provider: config.fallbackExecutorProvider,
        model: config.fallbackExecutorModel,
        reasoningEffort: config.fallbackExecutorReasoningEffort,
      })
      if (fallbackExecutor) g.fallbackExecutor = fallbackExecutor
    }
    if (force || g.reviewer === null) {
      const reviewer = normalizeRoute({
        provider: config.reviewerProvider,
        model: config.reviewerModel,
        reasoningEffort: config.reviewerReasoningEffort,
      })
      if (reviewer) g.reviewer = reviewer
    }
    if (canApplyPolicy) {
      for (const field of POLICY_FIELDS) {
        if (config[field.key] !== undefined) {
          g[field.key] = normalizePolicyValue(field, config[field.key], g[field.key])
        }
      }
    }
  }

  _hasExplicitPersistedGlobal() {
    return this.data.global.planner !== null || this.data.global.executor !== null || this.data.global.fallbackExecutor !== null || this.data.global.reviewer !== null || this.data.global.defaultEnabled
  }

  getGlobal() {
    return { ...this.data.global }
  }

  getPricingOverrides() {
    const out = Object.create(null)
    for (const [k, v] of Object.entries(this.data.pricingOverrides || {})) {
      if (safeMapKey(k)) out[k] = v
    }
    return out
  }

  setPricingOverride(modelKey, pricing) {
    const key = safeMapKey(modelKey)
    if (!key) return this.getPricingOverrides()
    if (!this.data.pricingOverrides) this.data.pricingOverrides = Object.create(null)
    if (pricing === null || pricing === undefined) {
      delete this.data.pricingOverrides[key]
    } else {
      const norm = normalizePricingOverride(pricing)
      if (!norm) return this.getPricingOverrides()
      this.data.pricingOverrides[key] = norm
    }
    this.scheduleSave(0)
    return this.getPricingOverrides()
  }

  resetPricingOverrides() {
    this.data.pricingOverrides = Object.create(null)
    this.scheduleSave(0)
    return Object.create(null)
  }

  getSession(sessionId) {
    if (!isValidSessionId(sessionId)) return undefined
    return Object.hasOwn(this.data.sessions, sessionId) ? this.data.sessions[sessionId] : undefined
  }

  ensureSession(sessionId) {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid sessionId: ${String(sessionId)}`)
    }
    let s = Object.hasOwn(this.data.sessions, sessionId) ? this.data.sessions[sessionId] : undefined
    if (!s) {
      s = createDefaultSessionState()
      this.data.sessions[sessionId] = s
    }
    return s
  }

  getEffective(sessionId) {
    return resolveEffectiveConfig(this.data, isValidSessionId(sessionId) ? sessionId : undefined)
  }

  updateGlobal(patch) {
    if (!patch || typeof patch !== 'object') return this.getGlobal()
    const g = this.data.global
    if (patch.planner !== undefined) g.planner = patch.planner === null ? null : normalizeRoute(patch.planner)
    if (patch.executor !== undefined) g.executor = patch.executor === null ? null : normalizeRoute(patch.executor)
    if (patch.fallbackExecutor !== undefined) g.fallbackExecutor = patch.fallbackExecutor === null ? null : normalizeRoute(patch.fallbackExecutor)
    if (patch.reviewer !== undefined) g.reviewer = patch.reviewer === null ? null : normalizeRoute(patch.reviewer)
    for (const field of POLICY_FIELDS) {
      if (patch[field.key] !== undefined) {
        g[field.key] = normalizePolicyValue(field, patch[field.key], g[field.key])
      }
    }
    this.scheduleSave(0)
    return this.getGlobal()
  }

  updateSession(sessionId, patch) {
    const s = this.ensureSession(sessionId)
    if (!patch || typeof patch !== 'object') return s
    if ('enabled' in patch) {
      if (patch.enabled === undefined || patch.enabled === null) delete s.enabled
      else if (typeof patch.enabled === 'boolean') s.enabled = patch.enabled
    }
    if ('planner' in patch) {
      if (patch.planner === undefined) delete s.planner
      else s.planner = patch.planner === null ? null : normalizeRoute(patch.planner)
    }
    if ('executor' in patch) {
      if (patch.executor === undefined) delete s.executor
      else s.executor = patch.executor === null ? null : normalizeRoute(patch.executor)
    }
    if ('fallbackExecutor' in patch) {
      if (patch.fallbackExecutor === undefined) delete s.fallbackExecutor
      else s.fallbackExecutor = patch.fallbackExecutor === null ? null : normalizeRoute(patch.fallbackExecutor)
    }
    if ('reviewer' in patch) {
      if (patch.reviewer === undefined) delete s.reviewer
      else s.reviewer = patch.reviewer === null ? null : normalizeRoute(patch.reviewer)
    }
    for (const key of SESSION_OVERRIDABLE_KEYS) {
      if (!(key in patch)) continue
      if (patch[key] === undefined || patch[key] === null) {
        delete s[key]
      } else {
        const field = POLICY_FIELD_MAP[key]
        const val = normalizePolicyValue(field, patch[key], undefined)
        if (val !== undefined) s[key] = val
      }
    }
    if (typeof s.activePlan === 'string') s.activePlan = capString(s.activePlan, MAX_ACTIVE_PLAN_CHARS)
    if (typeof s.activePlanSummary === 'string') s.activePlanSummary = capString(s.activePlanSummary, MAX_PLAN_SUMMARY_CHARS)
    s.updatedAt = Date.now()
    this.scheduleSave(0, sessionId)
    return s
  }

  resetSessionOverrides(sessionId) {
    const s = this.ensureSession(sessionId)
    delete s.enabled
    delete s.planner
    delete s.executor
    delete s.fallbackExecutor
    delete s.reviewer
    for (const key of SESSION_OVERRIDABLE_KEYS) delete s[key]
    s.updatedAt = Date.now()
    this.scheduleSave(0)
    return s
  }

  pushHistory(sessionId, entry) {
    if (!isValidSessionId(sessionId)) return
    const s = this.ensureSession(sessionId)
    const normalized = normalizeHistoryEntry({ ts: Date.now(), ...entry })
    if (!normalized) return
    s.history.push(normalized)
    if (s.history.length > this.maxHistory) {
      s.history.splice(0, s.history.length - this.maxHistory)
    }
    s.updatedAt = Date.now()
  }

  isEmptyUnusedSession(s) {
    if (!s || typeof s !== 'object') return false
    if (s.entered) return false
    if (Array.isArray(s.history) && s.history.length > 0) return false
    if (s.activePlan || s.activePlanSummary) return false
    if ((s.totalHandoffs || 0) > 0 || (s.completedTurns || 0) > 0) return false
    if (s.enabled !== undefined || s.planner !== undefined || s.executor !== undefined) return false
    if (s.fallbackExecutor !== undefined || s.reviewer !== undefined) return false
    return SESSION_OVERRIDABLE_KEYS.every((k) => s[k] === undefined)
  }

  _pruneSessions(protectedSessionId = null) {
    const keys = Object.keys(this.data.sessions)
    if (keys.length <= this.maxSessions) return
    const candidates = protectedSessionId ? keys.filter((k) => k !== protectedSessionId) : keys
    candidates.sort((a, b) => {
      const sa = this.data.sessions[a]
      const sb = this.data.sessions[b]
      const ea = this.isEmptyUnusedSession(sa) ? 0 : 1
      const eb = this.isEmptyUnusedSession(sb) ? 0 : 1
      if (ea !== eb) return ea - eb
      return (sa?.updatedAt || 0) - (sb?.updatedAt || 0)
    })
    const removeCount = keys.length - this.maxSessions
    for (let i = 0; i < removeCount && i < candidates.length; i += 1) {
      delete this.data.sessions[candidates[i]]
    }
  }

  _enqueueWrite(payload) {
    const writePromise = this._writeQueue.catch(() => {}).then(() => this._atomicWrite(payload))
    this._writeQueue = writePromise
    writePromise.catch(() => {})
    return writePromise
  }

  scheduleSave(delayMs = 200, protectedSessionId = null) {
    if (this.newerVersionDetected) {
      return Promise.reject(new Error(`Refusing to overwrite newer state.json (version ${this.data.version} > ${CURRENT_STORAGE_VERSION})`))
    }
    this._pruneSessions(protectedSessionId)
    if (delayMs <= 0) {
      if (this._saveTimer) {
        clearTimeout(this._saveTimer)
        this._saveTimer = null
      }
      return this._enqueueWrite(JSON.stringify(this.data))
    }
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._pruneSessions(protectedSessionId)
      this._enqueueWrite(JSON.stringify(this.data))
    }, delayMs)
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref()
    return this._writeQueue
  }

  async flush() {
    if (this.newerVersionDetected) {
      throw new Error(`Refusing to overwrite newer state.json (version ${this.data.version} > ${CURRENT_STORAGE_VERSION})`)
    }
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      this._pruneSessions()
      await this._enqueueWrite(JSON.stringify(this.data))
      return
    }
    await this._writeQueue
  }

  async _atomicWrite(payload) {
    const dir = dirname(this.filePath)
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(tmpPath, payload, 'utf8')
      await rename(tmpPath, this.filePath)
    } catch (err) {
      await unlink(tmpPath).catch(() => {})
      this.writeFailures += 1
      this.lastWriteError = err instanceof Error ? err.message : String(err)
      throw err
    }
  }

  listSessionsSummary() {
    return Object.entries(this.data.sessions)
      .map(([sessionId, s]) => ({
        sessionId,
        enabled: s.enabled,
        phase: s.phase,
        directOnce: Boolean(s.directOnce),
        executionMode: s.executionMode,
        maxParallelWorkers: s.maxParallelWorkers,
        planner: s.planner,
        executor: s.executor,
        fallbackExecutor: s.fallbackExecutor,
        reviewer: s.reviewer,
        reviewEverySteps: s.reviewEverySteps,
        finalReview: s.finalReview,
        compactBeforePlannerTokens: s.compactBeforePlannerTokens,
        failoverConsecutiveErrors: s.failoverConsecutiveErrors,
        requireUserApproval: s.requireUserApproval,
        enforceReadOnlyInPlan: s.enforceReadOnlyInPlan,
        blockShellInPlan: s.blockShellInPlan,
        maxHandoffsPerTurn: s.maxHandoffsPerTurn,
        billingMode: s.billingMode,
        sessionBudgetUsd: s.sessionBudgetUsd,
        sessionBudgetPlannerSteps: s.sessionBudgetPlannerSteps,
        activePlanSummary: s.activePlanSummary,
        executorStepsSinceReview: s.executorStepsSinceReview,
        handoffsInTurn: s.handoffsInTurn,
        totalHandoffs: s.totalHandoffs,
        completedTurns: s.completedTurns || 0,
        firstPassTurns: s.firstPassTurns || 0,
        reworkTurns: s.reworkTurns || 0,
        autoFailoverCount: s.autoFailoverCount || 0,
        entered: s.entered,
        updatedAt: s.updatedAt,
        historyCount: Array.isArray(s.history) ? s.history.length : 0,
      }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  }
}
