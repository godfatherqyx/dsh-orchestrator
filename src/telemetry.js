import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { calculateStepsCost } from './pricing.js'
import { defaultStorageDir } from './storage.js'

export const DEFAULT_MAX_TELEMETRY_SESSIONS = 100
export const DEFAULT_MAX_STEPS_PER_SESSION = 500

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

/** Extract normalized per-step Token & Cache metering from a DSH assistant/message usage block. */
export function extractStepUsage({ turn = 1, step = 1, provider = '', model = '', role = 'single', usage = {}, durationMs = 0, ts = Date.now() }) {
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
  const normalizedRole = role === 'planner' || role === 'executor' ? role : 'single'
  return {
    ts,
    turn: num(turn) || 1,
    step: num(step) || 1,
    provider: String(provider || ''),
    model: String(model || ''),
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
  bucket.uncachedInput += num(step.uncachedInput)
  bucket.cacheRead += num(step.cacheRead)
  bucket.cacheWrite += num(step.cacheWrite)
  bucket.billedInput += num(step.billedInput)
  bucket.output += num(step.output)
  bucket.reasoningTokens += num(step.reasoningTokens)
  bucket.total += num(step.total)
  bucket.cacheHitRate = bucket.billedInput > 0 ? bucket.cacheRead / bucket.billedInput : null
}

/** Aggregate an ordered list of step usage records into summary, byRole, and byModel metrics. */
export function summarizeSteps(steps) {
  const list = Array.isArray(steps) ? steps : []
  const overall = emptyBucket()
  const byRole = {
    planner: emptyBucket(),
    executor: emptyBucket(),
    single: emptyBucket(),
  }
  const byModel = {}

  for (const raw of list) {
    const step = raw && typeof raw.billedInput === 'number' ? raw : extractStepUsage(raw || {})
    addToBucket(overall, step)
    const roleKey = step.role === 'planner' || step.role === 'executor' ? step.role : 'single'
    addToBucket(byRole[roleKey], step)
    const modelKey = step.provider && step.model ? `${step.provider}/${step.model}` : (step.model || step.provider || 'unknown')
    if (!byModel[modelKey]) byModel[modelKey] = emptyBucket()
    addToBucket(byModel[modelKey], step)
  }

  const plannerShare = overall.total > 0 ? byRole.planner.total / overall.total : null
  const executorOffloadRate = overall.total > 0 ? byRole.executor.total / overall.total : null

  return {
    ...overall,
    byRole,
    byModel,
    plannerShare,
    executorOffloadRate,
  }
}

/** Compute steady-state (S2+, excluding cold step 1) cache hit rate for a step list or role. */
export function computeSteadyStateHitRate(steps, role = null) {
  const list = (Array.isArray(steps) ? steps : []).filter((s) => !role || s?.role === role)
  if (list.length <= 1) return null
  let billed = 0
  let read = 0
  for (const s of list.slice(1)) {
    billed += num(s.billedInput) || (num(s.uncachedInput) + num(s.cacheRead) + num(s.cacheWrite))
    read += num(s.cacheRead)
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

  recordSessionEvent(session, event, roleHint = 'single') {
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
      provider: source.provider || '',
      model: source.model || '',
      role: roleHint,
      usage,
      durationMs,
      ts: Date.now(),
    })

    if (!this.data.sessions[sessionId]) {
      this.data.sessions[sessionId] = { updatedAt: entry.ts, steps: [] }
    }
    const rec = this.data.sessions[sessionId]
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

  scheduleSave() {
    const payload = JSON.stringify(this.data, null, 2)
    this._writeQueue = this._writeQueue.then(() => this._atomicWrite(payload)).catch(() => {})
    return this._writeQueue
  }

  async flush() {
    await this._writeQueue
  }

  async _atomicWrite(payload) {
    await mkdir(join(this.filePath, '..'), { recursive: true })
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
