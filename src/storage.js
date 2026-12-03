import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { normalizePricingOverride } from './pricing.js'
import { defaultGlobalConfig, normalizeExecutionMode as normalizeExecutionModeValue, normalizeFinalReview as normalizeFinalReviewValue, SESSION_OVERRIDABLE_KEYS } from './config-fields.js'

export const DEFAULT_MAX_SESSIONS = 200
export const DEFAULT_MAX_HISTORY = 50
export const CURRENT_STORAGE_VERSION = 4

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

/** Keys that must never be used as plain-object map keys (prototype pollution surface). */
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
function safeMapKey(key) {
  const k = String(key || '').trim()
  return k && !UNSAFE_MAP_KEYS.has(k) ? k : ''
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

function normalizeCompactThreshold(value, fallback = DEFAULT_GLOBAL_CONFIG.compactBeforePlannerTokens) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n <= 0) return 0
  if (n < 20000) return 20000
  if (n > 500000) return 500000
  return n
}

function normalizeGlobal(raw) {
  const g = raw && typeof raw === 'object' ? raw : {}
  return {
    defaultEnabled: typeof g.defaultEnabled === 'boolean' ? g.defaultEnabled : DEFAULT_GLOBAL_CONFIG.defaultEnabled,
    planner: normalizeRoute(g.planner),
    executor: normalizeRoute(g.executor),
    fallbackExecutor: normalizeRoute(g.fallbackExecutor),
    reviewer: normalizeRoute(g.reviewer),
    executionMode: normalizeExecutionMode(g.executionMode, DEFAULT_GLOBAL_CONFIG.executionMode),
    maxParallelWorkers: normalizePositiveInt(g.maxParallelWorkers, DEFAULT_GLOBAL_CONFIG.maxParallelWorkers, 1, 5),
    reviewEverySteps: normalizePositiveInt(g.reviewEverySteps, DEFAULT_GLOBAL_CONFIG.reviewEverySteps, 0, 100),
    finalReview: normalizeFinalReview(g.finalReview, DEFAULT_GLOBAL_CONFIG.finalReview),
    requireUserApproval: typeof g.requireUserApproval === 'boolean' ? g.requireUserApproval : DEFAULT_GLOBAL_CONFIG.requireUserApproval,
    enforceReadOnlyInPlan: typeof g.enforceReadOnlyInPlan === 'boolean' ? g.enforceReadOnlyInPlan : DEFAULT_GLOBAL_CONFIG.enforceReadOnlyInPlan,
    blockShellInPlan: typeof g.blockShellInPlan === 'boolean' ? g.blockShellInPlan : DEFAULT_GLOBAL_CONFIG.blockShellInPlan,
    maxHandoffsPerTurn: normalizePositiveInt(g.maxHandoffsPerTurn, DEFAULT_GLOBAL_CONFIG.maxHandoffsPerTurn, 1, 50),
    compactBeforePlannerTokens: normalizeCompactThreshold(g.compactBeforePlannerTokens, DEFAULT_GLOBAL_CONFIG.compactBeforePlannerTokens),
    failoverConsecutiveErrors: normalizePositiveInt(g.failoverConsecutiveErrors, DEFAULT_GLOBAL_CONFIG.failoverConsecutiveErrors, 0, 10),
  }
}

function normalizeHistoryEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : Date.now(),
    type: typeof raw.type === 'string' ? raw.type : 'handoff',
    fromModel: typeof raw.fromModel === 'string' ? raw.fromModel : '',
    toModel: typeof raw.toModel === 'string' ? raw.toModel : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    ...(typeof raw.reason === 'string' && raw.reason ? { reason: raw.reason } : {}),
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
    autoFailoverCount: 0,
    entered: false,
    updatedAt: now,
    history: [],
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
  if (raw.executionMode !== undefined && raw.executionMode !== null) {
    const em = normalizeExecutionMode(raw.executionMode, null)
    if (em) base.executionMode = em
  }
  if (raw.maxParallelWorkers !== undefined) base.maxParallelWorkers = normalizePositiveInt(raw.maxParallelWorkers, DEFAULT_GLOBAL_CONFIG.maxParallelWorkers, 1, 5)
  if (raw.reviewEverySteps !== undefined) base.reviewEverySteps = normalizePositiveInt(raw.reviewEverySteps, DEFAULT_GLOBAL_CONFIG.reviewEverySteps, 0, 100)
  if (raw.finalReview !== undefined && raw.finalReview !== null) {
    const fr = normalizeFinalReview(raw.finalReview, null)
    if (fr) base.finalReview = fr
  }
  if (typeof raw.requireUserApproval === 'boolean') base.requireUserApproval = raw.requireUserApproval
  if (typeof raw.enforceReadOnlyInPlan === 'boolean') base.enforceReadOnlyInPlan = raw.enforceReadOnlyInPlan
  if (typeof raw.blockShellInPlan === 'boolean') base.blockShellInPlan = raw.blockShellInPlan
  if (raw.maxHandoffsPerTurn !== undefined) base.maxHandoffsPerTurn = normalizePositiveInt(raw.maxHandoffsPerTurn, DEFAULT_GLOBAL_CONFIG.maxHandoffsPerTurn, 1, 50)
  if (raw.compactBeforePlannerTokens !== undefined) base.compactBeforePlannerTokens = normalizeCompactThreshold(raw.compactBeforePlannerTokens, DEFAULT_GLOBAL_CONFIG.compactBeforePlannerTokens)
  if (raw.failoverConsecutiveErrors !== undefined) base.failoverConsecutiveErrors = normalizePositiveInt(raw.failoverConsecutiveErrors, DEFAULT_GLOBAL_CONFIG.failoverConsecutiveErrors, 0, 10)
  base.phase = raw.phase === 'executing' || raw.phase === 'reviewing' || raw.phase === 'direct' ? raw.phase : 'planning'
  base.directOnce = base.phase === 'direct' ? Boolean(raw.directOnce) : false
  base.activePlan = typeof raw.activePlan === 'string' ? raw.activePlan : null
  base.activePlanSummary = typeof raw.activePlanSummary === 'string' ? raw.activePlanSummary : null
  base.executorStepsSinceReview = normalizePositiveInt(raw.executorStepsSinceReview, 0, 0, 10000)
  base.handoffsInTurn = normalizePositiveInt(raw.handoffsInTurn, 0, 0, 10000)
  base.totalHandoffs = normalizePositiveInt(raw.totalHandoffs, 0, 0, 1000000)
  base.completedTurns = normalizePositiveInt(raw.completedTurns, 0, 0, 1000000)
  base.firstPassTurns = normalizePositiveInt(raw.firstPassTurns, 0, 0, 1000000)
  base.autoFailoverCount = normalizePositiveInt(raw.autoFailoverCount, 0, 0, 1000000)
  base.entered = Boolean(raw.entered)
  if (Array.isArray(raw.history)) {
    base.history = raw.history.map(normalizeHistoryEntry).filter(Boolean).slice(-DEFAULT_MAX_HISTORY)
  }
  return base
}

/** Merge global defaults with session-level overrides. */
export function resolveEffectiveConfig(storeData, sessionId) {
  const globalCfg = storeData.global
  const session = sessionId ? storeData.sessions[sessionId] : undefined
  return {
    enabled: session && typeof session.enabled === 'boolean' ? session.enabled : globalCfg.defaultEnabled,
    planner: session && session.planner !== undefined ? session.planner : globalCfg.planner,
    executor: session && session.executor !== undefined ? session.executor : globalCfg.executor,
    fallbackExecutor: session && session.fallbackExecutor !== undefined ? session.fallbackExecutor : globalCfg.fallbackExecutor,
    reviewer: session && session.reviewer !== undefined ? session.reviewer : globalCfg.reviewer,
    executionMode: session && session.executionMode !== undefined ? normalizeExecutionMode(session.executionMode, globalCfg.executionMode) : globalCfg.executionMode,
    maxParallelWorkers: session && typeof session.maxParallelWorkers === 'number' ? session.maxParallelWorkers : globalCfg.maxParallelWorkers,
    reviewEverySteps: session && typeof session.reviewEverySteps === 'number' ? session.reviewEverySteps : globalCfg.reviewEverySteps,
    finalReview: session && session.finalReview !== undefined ? normalizeFinalReview(session.finalReview, globalCfg.finalReview) : globalCfg.finalReview,
    requireUserApproval: session && typeof session.requireUserApproval === 'boolean' ? session.requireUserApproval : globalCfg.requireUserApproval,
    enforceReadOnlyInPlan: session && typeof session.enforceReadOnlyInPlan === 'boolean' ? session.enforceReadOnlyInPlan : globalCfg.enforceReadOnlyInPlan,
    blockShellInPlan: session && typeof session.blockShellInPlan === 'boolean' ? session.blockShellInPlan : globalCfg.blockShellInPlan,
    maxHandoffsPerTurn: session && typeof session.maxHandoffsPerTurn === 'number' ? session.maxHandoffsPerTurn : globalCfg.maxHandoffsPerTurn,
    compactBeforePlannerTokens: session && typeof session.compactBeforePlannerTokens === 'number' ? session.compactBeforePlannerTokens : globalCfg.compactBeforePlannerTokens,
    failoverConsecutiveErrors: session && typeof session.failoverConsecutiveErrors === 'number' ? session.failoverConsecutiveErrors : globalCfg.failoverConsecutiveErrors,
  }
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
    this.data = {
      version: CURRENT_STORAGE_VERSION,
      global: normalizeGlobal({}),
      sessions: {},
      pricingOverrides: Object.create(null),
    }
    this._writeQueue = Promise.resolve()
    this._loaded = false
    this._persistedFileExists = false
  }

  async load() {
    let migrated = false
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      const sessions = {}
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [sid, val] of Object.entries(parsed.sessions)) {
          if (!sid) continue
          // Auto-prune orphaned ephemeral benchmark sessions left behind by aborted runs.
          if (sid.startsWith('bench-')) {
            migrated = true
            continue
          }
          sessions[sid] = normalizeSession(val)
        }
      }
      const globalCfg = normalizeGlobal(parsed && parsed.global)
      const prevVersion = parsed?.version || 1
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
        if (prevVersion < 4) {
          if (globalCfg.finalReview === 'always') globalCfg.finalReview = 'smart'
          for (const s of Object.values(sessions)) {
            if (s && s.finalReview === 'always') s.finalReview = 'smart'
          }
        }
      }
      this.data = {
        version: CURRENT_STORAGE_VERSION,
        global: globalCfg,
        sessions,
        pricingOverrides: normalizePricingOverridesMap(parsed && parsed.pricingOverrides),
      }
      this._pruneSessions()
      this._persistedFileExists = true
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // Corrupted or unreadable file falls back cleanly without crashing host startup.
      }
      this._persistedFileExists = false
      this.data = {
        version: CURRENT_STORAGE_VERSION,
        global: normalizeGlobal({}),
        sessions: {},
        pricingOverrides: Object.create(null),
      }
    }
    this._loaded = true
    if (migrated) this.scheduleSave()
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
    if (typeof config.defaultEnabled === 'boolean' && canApplyPolicy) {
      g.defaultEnabled = config.defaultEnabled
    }
    if (config.executionMode !== undefined && canApplyPolicy) {
      g.executionMode = normalizeExecutionMode(config.executionMode, g.executionMode)
    }
    if (typeof config.maxParallelWorkers === 'number' && canApplyPolicy) {
      g.maxParallelWorkers = normalizePositiveInt(config.maxParallelWorkers, g.maxParallelWorkers, 1, 5)
    }
    if (typeof config.reviewEverySteps === 'number' && canApplyPolicy) {
      g.reviewEverySteps = normalizePositiveInt(config.reviewEverySteps, g.reviewEverySteps, 0, 100)
    }
    if (config.finalReview !== undefined && canApplyPolicy) g.finalReview = normalizeFinalReview(config.finalReview, g.finalReview)
    if (typeof config.requireUserApproval === 'boolean' && canApplyPolicy) g.requireUserApproval = config.requireUserApproval
    if (typeof config.enforceReadOnlyInPlan === 'boolean' && canApplyPolicy) g.enforceReadOnlyInPlan = config.enforceReadOnlyInPlan
    if (typeof config.blockShellInPlan === 'boolean' && canApplyPolicy) g.blockShellInPlan = config.blockShellInPlan
    if (typeof config.maxHandoffsPerTurn === 'number' && canApplyPolicy) {
      g.maxHandoffsPerTurn = normalizePositiveInt(config.maxHandoffsPerTurn, g.maxHandoffsPerTurn, 1, 50)
    }
    if (typeof config.compactBeforePlannerTokens === 'number' && canApplyPolicy) {
      g.compactBeforePlannerTokens = normalizeCompactThreshold(config.compactBeforePlannerTokens, g.compactBeforePlannerTokens)
    }
    if (typeof config.failoverConsecutiveErrors === 'number' && canApplyPolicy) {
      g.failoverConsecutiveErrors = normalizePositiveInt(config.failoverConsecutiveErrors, g.failoverConsecutiveErrors, 0, 10)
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
    this.scheduleSave()
    return this.getPricingOverrides()
  }

  resetPricingOverrides() {
    this.data.pricingOverrides = Object.create(null)
    this.scheduleSave()
    return Object.create(null)
  }

  getSession(sessionId) {
    return this.data.sessions[sessionId]
  }

  ensureSession(sessionId) {
    let s = this.data.sessions[sessionId]
    if (!s) {
      s = createDefaultSessionState()
      this.data.sessions[sessionId] = s
      this._pruneSessions()
    }
    return s
  }

  getEffective(sessionId) {
    return resolveEffectiveConfig(this.data, sessionId)
  }

  updateGlobal(patch) {
    if (!patch || typeof patch !== 'object') return this.getGlobal()
    const g = this.data.global
    if (typeof patch.defaultEnabled === 'boolean') g.defaultEnabled = patch.defaultEnabled
    if (patch.planner !== undefined) g.planner = patch.planner === null ? null : normalizeRoute(patch.planner)
    if (patch.executor !== undefined) g.executor = patch.executor === null ? null : normalizeRoute(patch.executor)
    if (patch.fallbackExecutor !== undefined) g.fallbackExecutor = patch.fallbackExecutor === null ? null : normalizeRoute(patch.fallbackExecutor)
    if (patch.reviewer !== undefined) g.reviewer = patch.reviewer === null ? null : normalizeRoute(patch.reviewer)
    if (patch.executionMode !== undefined) g.executionMode = normalizeExecutionMode(patch.executionMode, g.executionMode)
    if (patch.maxParallelWorkers !== undefined) g.maxParallelWorkers = normalizePositiveInt(patch.maxParallelWorkers, g.maxParallelWorkers, 1, 5)
    if (patch.reviewEverySteps !== undefined) g.reviewEverySteps = normalizePositiveInt(patch.reviewEverySteps, g.reviewEverySteps, 0, 100)
    if (patch.finalReview !== undefined) g.finalReview = normalizeFinalReview(patch.finalReview, g.finalReview)
    if (typeof patch.requireUserApproval === 'boolean') g.requireUserApproval = patch.requireUserApproval
    if (typeof patch.enforceReadOnlyInPlan === 'boolean') g.enforceReadOnlyInPlan = patch.enforceReadOnlyInPlan
    if (typeof patch.blockShellInPlan === 'boolean') g.blockShellInPlan = patch.blockShellInPlan
    if (patch.maxHandoffsPerTurn !== undefined) g.maxHandoffsPerTurn = normalizePositiveInt(patch.maxHandoffsPerTurn, g.maxHandoffsPerTurn, 1, 50)
    if (patch.compactBeforePlannerTokens !== undefined) g.compactBeforePlannerTokens = normalizeCompactThreshold(patch.compactBeforePlannerTokens, g.compactBeforePlannerTokens)
    if (patch.failoverConsecutiveErrors !== undefined) g.failoverConsecutiveErrors = normalizePositiveInt(patch.failoverConsecutiveErrors, g.failoverConsecutiveErrors, 0, 10)
    this.scheduleSave()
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
    if ('executionMode' in patch) {
      if (patch.executionMode === undefined || patch.executionMode === null) delete s.executionMode
      else {
        const em = normalizeExecutionMode(patch.executionMode, null)
        if (em) s.executionMode = em
      }
    }
    if ('maxParallelWorkers' in patch) {
      if (patch.maxParallelWorkers === undefined || patch.maxParallelWorkers === null) delete s.maxParallelWorkers
      else s.maxParallelWorkers = normalizePositiveInt(patch.maxParallelWorkers, DEFAULT_GLOBAL_CONFIG.maxParallelWorkers, 1, 5)
    }
    if ('reviewEverySteps' in patch) {
      if (patch.reviewEverySteps === undefined || patch.reviewEverySteps === null) delete s.reviewEverySteps
      else s.reviewEverySteps = normalizePositiveInt(patch.reviewEverySteps, DEFAULT_GLOBAL_CONFIG.reviewEverySteps, 0, 100)
    }
    if ('finalReview' in patch) {
      if (patch.finalReview === undefined || patch.finalReview === null) delete s.finalReview
      else {
        const fr = normalizeFinalReview(patch.finalReview, null)
        if (fr) s.finalReview = fr
      }
    }
    if ('compactBeforePlannerTokens' in patch) {
      if (patch.compactBeforePlannerTokens === undefined || patch.compactBeforePlannerTokens === null) delete s.compactBeforePlannerTokens
      else s.compactBeforePlannerTokens = normalizeCompactThreshold(patch.compactBeforePlannerTokens, DEFAULT_GLOBAL_CONFIG.compactBeforePlannerTokens)
    }
    if ('failoverConsecutiveErrors' in patch) {
      if (patch.failoverConsecutiveErrors === undefined || patch.failoverConsecutiveErrors === null) delete s.failoverConsecutiveErrors
      else s.failoverConsecutiveErrors = normalizePositiveInt(patch.failoverConsecutiveErrors, DEFAULT_GLOBAL_CONFIG.failoverConsecutiveErrors, 0, 10)
    }
    if ('requireUserApproval' in patch) {
      if (patch.requireUserApproval === undefined || patch.requireUserApproval === null) delete s.requireUserApproval
      else if (typeof patch.requireUserApproval === 'boolean') s.requireUserApproval = patch.requireUserApproval
    }
    if ('enforceReadOnlyInPlan' in patch) {
      if (patch.enforceReadOnlyInPlan === undefined || patch.enforceReadOnlyInPlan === null) delete s.enforceReadOnlyInPlan
      else if (typeof patch.enforceReadOnlyInPlan === 'boolean') s.enforceReadOnlyInPlan = patch.enforceReadOnlyInPlan
    }
    if ('blockShellInPlan' in patch) {
      if (patch.blockShellInPlan === undefined || patch.blockShellInPlan === null) delete s.blockShellInPlan
      else if (typeof patch.blockShellInPlan === 'boolean') s.blockShellInPlan = patch.blockShellInPlan
    }
    if ('maxHandoffsPerTurn' in patch) {
      if (patch.maxHandoffsPerTurn === undefined || patch.maxHandoffsPerTurn === null) delete s.maxHandoffsPerTurn
      else s.maxHandoffsPerTurn = normalizePositiveInt(patch.maxHandoffsPerTurn, DEFAULT_GLOBAL_CONFIG.maxHandoffsPerTurn, 1, 50)
    }
    s.updatedAt = Date.now()
    this.scheduleSave()
    return s
  }

  resetSessionOverrides(sessionId) {
    const s = this.ensureSession(sessionId)
    delete s.enabled
    delete s.planner
    delete s.executor
    delete s.fallbackExecutor
    delete s.reviewer
    // Derived from SESSION_OVERRIDABLE_KEYS so newly added policy fields cannot
    // be forgotten here (compactBeforePlannerTokens/failover used to leak).
    for (const key of SESSION_OVERRIDABLE_KEYS) delete s[key]
    s.updatedAt = Date.now()
    this.scheduleSave()
    return s
  }

  pushHistory(sessionId, entry) {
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

  _pruneSessions() {
    const keys = Object.keys(this.data.sessions)
    if (keys.length <= this.maxSessions) return
    // Evict unused empty sessions first so real orchestrated history is preserved.
    keys.sort((a, b) => {
      const sa = this.data.sessions[a]
      const sb = this.data.sessions[b]
      const ea = this.isEmptyUnusedSession(sa) ? 0 : 1
      const eb = this.isEmptyUnusedSession(sb) ? 0 : 1
      if (ea !== eb) return ea - eb
      return (sa?.updatedAt || 0) - (sb?.updatedAt || 0)
    })
    const removeCount = keys.length - this.maxSessions
    for (let i = 0; i < removeCount; i += 1) {
      delete this.data.sessions[keys[i]]
    }
  }

  scheduleSave() {
    this._pruneSessions()
    const payload = JSON.stringify(this.data, null, 2)
    const writePromise = this._writeQueue.catch(() => {}).then(() => this._atomicWrite(payload))
    this._writeQueue = writePromise
    // Prevent unhandledRejection for fire-and-forget callers while letting await flush() / scheduleSave() reject.
    writePromise.catch(() => {})
    return writePromise
  }

  async flush() {
    await this._writeQueue
  }

  async _atomicWrite(payload) {
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, this.filePath)
      this._persistedFileExists = true
    } catch (err) {
      try { await unlink(tmp) } catch { /* ignore */ }
      throw err
    }
  }
}
