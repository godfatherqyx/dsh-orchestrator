import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { calculateStepsCost } from './pricing.js'
import { defaultStorageDir } from './storage.js'

export const DEFAULT_MAX_TELEMETRY_SESSIONS = 100
export const DEFAULT_MAX_STEPS_PER_SESSION = 1000

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

/** Extract normalized per-step Token & Cache metering from a DSH assistant/message usage block. */
export function extractStepUsage({ turn = 1, step = 1, provider = '', model = '', reasoningEffort = '', role = 'single', usage = {}, durationMs = 0, ts = Date.now() }) {
  const uncachedInput = num(usage.inputTokens)
  const cacheRead = num(usage.cacheReadTokens)
  const cacheWrite = num(usage.cacheWriteTokens)
  const billedInput = uncachedInput + cacheRead + cacheWrite
  const output = num(usage.outputTokens)
  const reasoningTokens = num(usage.reasoningTokens)
  const total = typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
    ? usage.totalTokens
    : billedInput + output
  const cacheHitRate = billedInput > 0 ? cacheRead / billedInput : null
  const normalizedRole = role === 'planner' || role === 'executor' || role === 'reviewer' ? role : 'single'
  const effort = String(reasoningEffort || '').trim()
  return {
    ts,
    turn: num(turn) || 1,
    step: num(step) || 1,
    provider: String(provider || ''),
    model: String(model || ''),
    ...(effort ? { reasoningEffort: effort } : {}),
    role: normalizedRole,
    uncachedInput,
    cacheRead,
    cacheWrite,
    billedInput,
    output,
    reasoningTokens,
    total,
    cacheHitRate,
    durationMs: num(durationMs),
  }
}

function emptyBucket() {
  return {
    stepCount: 0,
    durationMs: 0,
    avgDurationMs: 0,
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    billedInput: 0,
    output: 0,
    reasoningTokens: 0,
    total: 0,
    cacheHitRate: null,
  }
}

function addToBucket(bucket, step) {
  bucket.stepCount += 1
  bucket.durationMs += num(step.durationMs)
  bucket.avgDurationMs = bucket.stepCount > 0 ? Math.round(bucket.durationMs / bucket.stepCount) : 0
  bucket.uncachedInput += num(step.uncachedInput)
  bucket.cacheRead += num(step.cacheRead)
  bucket.cacheWrite += num(step.cacheWrite)
  bucket.billedInput += num(step.billedInput)
  bucket.output += num(step.output)
  bucket.reasoningTokens += num(step.reasoningTokens)
  bucket.total += num(step.total)
  bucket.cacheHitRate = bucket.billedInput > 0 ? bucket.cacheRead / bucket.billedInput : null
}

const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
function safeModelMapKey(provider, model) {
  const raw = provider && model ? `${provider}/${model}` : (model || provider || 'unknown')
  return UNSAFE_MAP_KEYS.has(raw) ? 'unknown' : raw
}

/** Aggregate an ordered list of step usage records into summary, byRole, byModel, and byRoleModel metrics. */
export function summarizeSteps(steps) {
  const list = Array.isArray(steps) ? steps : []
  const overall = emptyBucket()
  const byRole = {
    planner: emptyBucket(),
    executor: emptyBucket(),
    reviewer: emptyBucket(),
    single: emptyBucket(),
  }
  const byModel = Object.create(null)
  const byRoleModel = {
    planner: Object.create(null),
    executor: Object.create(null),
    reviewer: Object.create(null),
    single: Object.create(null),
  }

  for (const raw of list) {
    const step = raw && typeof raw.billedInput === 'number' ? raw : extractStepUsage(raw || {})
    addToBucket(overall, step)
    const roleKey = step.role === 'planner' || step.role === 'executor' || step.role === 'reviewer' ? step.role : 'single'
    addToBucket(byRole[roleKey], step)
    const modelKey = safeModelMapKey(step.provider, step.model)
    if (!byModel[modelKey]) byModel[modelKey] = emptyBucket()
    addToBucket(byModel[modelKey], step)

    let rm = byRoleModel[roleKey][modelKey]
    if (!rm) {
      rm = {
        ...emptyBucket(),
        key: modelKey,
        provider: String(step.provider || ''),
        model: String(step.model || ''),
        efforts: [],
        avgDurationMs: 0,
      }
      byRoleModel[roleKey][modelKey] = rm
    }
    addToBucket(rm, step)
    const eff = String(step.reasoningEffort || '').trim()
    if (eff && !rm.efforts.includes(eff)) rm.efforts.push(eff)
    rm.avgDurationMs = rm.stepCount > 0 ? Math.round(rm.durationMs / rm.stepCount) : 0
  }

  const plainByModel = {}
  for (const [k, v] of Object.entries(byModel)) plainByModel[k] = v
  const plainByRoleModel = { planner: {}, executor: {}, reviewer: {}, single: {} }
  for (const roleKey of ['planner', 'executor', 'reviewer', 'single']) {
    for (const [k, v] of Object.entries(byRoleModel[roleKey])) {
      v.efforts.sort()
      plainByRoleModel[roleKey][k] = v
    }
  }

  const orchTotal = byRole.planner.total + byRole.executor.total + byRole.reviewer.total
  const plannerShare = orchTotal > 0 ? byRole.planner.total / orchTotal : (overall.total > 0 ? byRole.planner.total / overall.total : null)
  const executorOffloadRate = orchTotal > 0 ? byRole.executor.total / orchTotal : (overall.total > 0 ? byRole.executor.total / overall.total : null)

  return {
    ...overall,
    byRole,
    byModel: plainByModel,
    byRoleModel: plainByRoleModel,
    plannerShare,
    executorOffloadRate,
  }
}

function stepModelKey(step) {
  const p = String(step?.provider || '').trim()
  const m = String(step?.model || '').trim()
  return p && m ? `${p}/${m}` : (m || p || '')
}

function stepRouteKey(step) {
  const base = stepModelKey(step)
  if (!base) return ''
  const effort = String(step?.reasoningEffort || '').trim()
  return effort ? `${base}@${effort}` : base
}

function stepBilledInput(step) {
  return num(step?.billedInput) || (num(step?.uncachedInput) + num(step?.cacheRead) + num(step?.cacheWrite))
}

/**
 * Analyze single-session cache behavior with zero cross-session concatenation bias:
 * - overallHitRate: full-volume hit rate across all steps (including cold starts)
 * - sameModelSteadyHitRate: hit rate across consecutive same-route steps (diagnostics)
 * - switchHitRate / switchCount / switchUncachedTokens: cold-start cost on model/effort switches
 */
export function analyzeCacheTelemetry(steps) {
  const list = Array.isArray(steps) ? steps : []
  let overallBilled = 0
  let overallRead = 0
  let sameModelBilled = 0
  let sameModelRead = 0
  let executorSameModelBilled = 0
  let executorSameModelRead = 0
  let plannerSameModelBilled = 0
  let plannerSameModelRead = 0
  let switchCount = 0
  let switchBilled = 0
  let switchRead = 0
  let switchUncachedTokens = 0

  for (let i = 0; i < list.length; i += 1) {
    const cur = list[i]
    const bi = stepBilledInput(cur)
    const cr = num(cur?.cacheRead)
    overallBilled += bi
    overallRead += cr

    if (i === 0) continue
    const prev = list[i - 1]
    const curKey = stepRouteKey(cur)
    const prevKey = stepRouteKey(prev)
    const hasBothKeys = Boolean(curKey && prevKey)
    const isSwitch = hasBothKeys
      ? curKey !== prevKey
      : Boolean(cur?.role && prev?.role && cur.role !== prev.role)
    const sameModel = hasBothKeys && curKey === prevKey

    if (isSwitch) {
      switchCount += 1
      switchBilled += bi
      switchRead += cr
      switchUncachedTokens += num(cur?.uncachedInput) + num(cur?.cacheWrite)
    } else if (sameModel) {
      sameModelBilled += bi
      sameModelRead += cr
      if (cur?.role === 'executor') {
        executorSameModelBilled += bi
        executorSameModelRead += cr
      } else if (cur?.role === 'planner') {
        plannerSameModelBilled += bi
        plannerSameModelRead += cr
      }
    }
  }

  return {
    overallHitRate: overallBilled > 0 ? overallRead / overallBilled : null,
    sameModelSteadyHitRate: sameModelBilled > 0 ? sameModelRead / sameModelBilled : null,
    executorSteadyHitRate: executorSameModelBilled > 0 ? executorSameModelRead / executorSameModelBilled : null,
    plannerSteadyHitRate: plannerSameModelBilled > 0 ? plannerSameModelRead / plannerSameModelBilled : null,
    switchCount,
    switchHitRate: switchBilled > 0 ? switchRead / switchBilled : null,
    switchUncachedTokens,
    switchBilledInput: switchBilled,
    raw: {
      overallBilled,
      overallRead,
      sameModelBilled,
      sameModelRead,
      executorSameModelBilled,
      executorSameModelRead,
      plannerSameModelBilled,
      plannerSameModelRead,
      switchCount,
      switchBilled,
      switchRead,
      switchUncachedTokens,
    },
  }
}

/** Compute same-model steady-state cache hit rate (excludes cold-start switch steps). */
export function computeSteadyStateHitRate(steps, role = null) {
  const analysis = analyzeCacheTelemetry(steps)
  if (role === 'executor') return analysis.executorSteadyHitRate
  if (role === 'planner') return analysis.plannerSteadyHitRate
  if (!role) return analysis.sameModelSteadyHitRate
  const list = Array.isArray(steps) ? steps : []
  let billed = 0
  let read = 0
  for (let i = 1; i < list.length; i += 1) {
    const cur = list[i]
    if (cur?.role !== role) continue
    const prev = list[i - 1]
    const curKey = stepRouteKey(cur)
    const prevKey = stepRouteKey(prev)
    const same = Boolean(curKey && prevKey && curKey === prevKey)
    if (!same) continue
    billed += stepBilledInput(cur)
    read += num(cur?.cacheRead)
  }
  return billed > 0 ? read / billed : null
}

/** Aggregate an ordered list of step records along with model-bound USD cost. */
export function summarizeStepsWithCost(steps, pricingOverrides = {}, runtimeCostsByKey = {}) {
  const summary = summarizeSteps(steps)
  const cost = calculateStepsCost(steps, pricingOverrides, runtimeCostsByKey)
  return { summary, cost }
}

/** Compare Baseline (Arm A) vs Orchestrator (Arm B) summaries (and optional model-bound costs). */
export function compareArms(baselineSummary, orchestratorSummary, baselineCost = null, orchestratorCost = null) {
  const b = baselineSummary || emptyBucket()
  const o = orchestratorSummary || emptyBucket()
  const bHit = b.cacheHitRate
  const oHit = o.cacheHitRate
  const cacheHitDelta = bHit !== null && oHit !== null ? oHit - bHit : null
  const totalTokenDeltaPct = b.total > 0 ? (o.total - b.total) / b.total : null
  const plannerTotal = o.byRole?.planner?.total ?? 0
  const highTierSavingsPct = b.total > 0 ? (b.total - plannerTotal) / b.total : null
  const executorOffloadPct = o.executorOffloadRate ?? null
  const durationDeltaPct = b.durationMs > 0 ? (o.durationMs - b.durationMs) / b.durationMs : null
  const stepDelta = o.stepCount - b.stepCount
  const baseUsd = baselineCost?.totalUsd
  const orchUsd = orchestratorCost?.totalUsd
  const costSavingsPct = typeof baseUsd === 'number' && baseUsd > 0 && typeof orchUsd === 'number'
    ? (baseUsd - orchUsd) / baseUsd
    : null
  return {
    cacheHitDelta,
    totalTokenDeltaPct,
    highTierSavingsPct,
    executorOffloadPct,
    durationDeltaPct,
    stepDelta,
    ...(typeof baseUsd === 'number' ? { baselineCostUsd: baseUsd } : {}),
    ...(typeof orchUsd === 'number' ? { orchestratorCostUsd: orchUsd } : {}),
    ...(costSavingsPct !== null ? { costSavingsPct } : {}),
  }
}

/** Durable atomic JSON store for live per-session Token & Cache telemetry. */
export class TelemetryStore {
  constructor(options = {}) {
    const dir = options.storageDir || defaultStorageDir()
    this.filePath = options.filePath || join(dir, 'telemetry.json')
    this.maxSessions = options.maxSessions || DEFAULT_MAX_TELEMETRY_SESSIONS
    this.maxStepsPerSession = options.maxStepsPerSession || DEFAULT_MAX_STEPS_PER_SESSION
    this.data = { version: 1, sessions: {} }
    this._stepStarts = new Map()
    this._writeQueue = Promise.resolve()
    this._saveTimer = null
  }

  async load() {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      const sessions = {}
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [sid, val] of Object.entries(parsed.sessions)) {
          if (sid && val && Array.isArray(val.steps)) {
            sessions[sid] = {
              updatedAt: num(val.updatedAt) || Date.now(),
              steps: val.steps.slice(-this.maxStepsPerSession),
              ...(typeof val.parentSessionId === 'string' && val.parentSessionId ? { parentSessionId: val.parentSessionId } : {}),
              ...(typeof val.workerKind === 'string' && val.workerKind ? { workerKind: val.workerKind } : {}),
            }
          }
        }
      }
      this.data = { version: 1, sessions }
      this._prune()
    } catch {
      this.data = { version: 1, sessions: {} }
    }
    return this.data
  }

  recordSessionEvent(session, event, roleHint = 'single', routeHint = null, meta = null) {
    if (!session || !event) return null
    const sessionId = session.id
    if (!sessionId) return null

    if (event.type === 'step/start') {
      const key = `${sessionId}:${event.data?.turn || 1}:${event.data?.step || 1}`
      this._stepStarts.set(key, Date.now())
      if (this._stepStarts.size > 500) {
        const firstKey = this._stepStarts.keys().next().value
        if (firstKey) this._stepStarts.delete(firstKey)
      }
      return null
    }

    if (event.type !== 'assistant/message') return null
    const usage = event.data?.usage
    if (!usage) return null

    const turn = num(event.data?.turn) || 1
    const step = num(event.data?.step) || 1
    const key = `${sessionId}:${turn}:${step}`
    const startedAt = this._stepStarts.get(key)
    this._stepStarts.delete(key)
    const durationMs = startedAt ? Math.max(0, Date.now() - startedAt) : 0

    const source = event.data?.message?.source || {}
    const entry = extractStepUsage({
      turn,
      step,
      provider: source.provider || routeHint?.provider || '',
      model: source.model || routeHint?.model || '',
      reasoningEffort: source.reasoningEffort || routeHint?.reasoningEffort || '',
      role: roleHint,
      usage,
      durationMs,
      ts: Date.now(),
    })

    if (!this.data.sessions[sessionId]) {
      this.data.sessions[sessionId] = { updatedAt: entry.ts, steps: [] }
    }
    const rec = this.data.sessions[sessionId]
    if (meta && typeof meta.parentSessionId === 'string' && meta.parentSessionId) {
      rec.parentSessionId = meta.parentSessionId
    }
    if (meta && typeof meta.workerKind === 'string' && meta.workerKind) {
      rec.workerKind = meta.workerKind
    }
    rec.steps.push(entry)
    if (rec.steps.length > this.maxStepsPerSession) {
      rec.steps.splice(0, rec.steps.length - this.maxStepsPerSession)
    }
    rec.updatedAt = entry.ts
    this._prune()
    this.scheduleSave()
    return entry
  }

  getSessionTelemetry(sessionId) {
    const rec = sessionId ? this.data.sessions[sessionId] : undefined
    if (!rec) {
      return {
        sessionId: sessionId || '',
        updatedAt: 0,
        steps: [],
        summary: summarizeSteps([]),
      }
    }
    return {
      sessionId,
      updatedAt: rec.updatedAt,
      steps: rec.steps.slice(),
      summary: summarizeSteps(rec.steps),
    }
  }

  listSessionSummaries() {
    const out = []
    for (const [sessionId, rec] of Object.entries(this.data.sessions)) {
      out.push({
        sessionId,
        updatedAt: rec.updatedAt,
        summary: summarizeSteps(rec.steps),
      })
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return out
  }

  getParentSessionId(sessionId) {
    return this.data.sessions[sessionId]?.parentSessionId || null
  }

  getChildSessionIds(parentSessionId) {
    if (!parentSessionId) return []
    const out = []
    for (const [sid, rec] of Object.entries(this.data.sessions)) {
      if (rec?.parentSessionId === parentSessionId) out.push(sid)
    }
    return out
  }

  deleteSession(sessionId) {
    if (sessionId && this.data.sessions[sessionId]) {
      delete this.data.sessions[sessionId]
      this.scheduleSave()
    }
  }

  _prune() {
    const keys = Object.keys(this.data.sessions)
    if (keys.length <= this.maxSessions) return
    keys.sort((a, b) => (this.data.sessions[a]?.updatedAt || 0) - (this.data.sessions[b]?.updatedAt || 0))
    const drop = keys.length - this.maxSessions
    for (let i = 0; i < drop; i += 1) {
      delete this.data.sessions[keys[i]]
    }
  }

  /** Debounce persistence: many steps in one turn share a single atomic write. */
  scheduleSave(delayMs = 250) {
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      const payload = JSON.stringify(this.data, null, 2)
      const writePromise = this._writeQueue.catch(() => {}).then(() => this._atomicWrite(payload))
      this._writeQueue = writePromise
      writePromise.catch(() => {})
    }, delayMs)
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref()
    return this._writeQueue
  }

  async flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      const payload = JSON.stringify(this.data, null, 2)
      const writePromise = this._writeQueue.catch(() => {}).then(() => this._atomicWrite(payload))
      this._writeQueue = writePromise
      writePromise.catch(() => {})
    }
    await this._writeQueue
  }

  async _atomicWrite(payload) {
    await mkdir(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, this.filePath)
    } catch (err) {
      try { await unlink(tmp) } catch { /* ignore */ }
      throw err
    }
  }
}
