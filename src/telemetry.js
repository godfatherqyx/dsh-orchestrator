import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { calculateStepsCost } from './pricing.js'
import { defaultStorageDir, isValidSessionId } from './storage.js'

export const DEFAULT_MAX_TELEMETRY_SESSIONS = 100
export const DEFAULT_MAX_STEPS_PER_SESSION = 1000
export const DEFAULT_MAX_ARCHIVED_LEDGERS = 5000
export const CURRENT_TELEMETRY_VERSION = 1

// Canonical long-context tier boundaries used to keep pruned cumulative buckets exact
// under tiered pricing without retaining every individual step row.
const TIER_BANDS = [0, 128001, 200001, 272001, 500001, 1000001]

function billedInputBand(billedInput) {
  const bi = num(billedInput)
  let band = 0
  for (const t of TIER_BANDS) {
    if (bi >= t) band = t
  }
  return band
}

function foldStepIntoBuckets(buckets, step) {
  if (!buckets || !step || typeof step !== 'object') return
  const role = step.role === 'planner' || step.role === 'executor' || step.role === 'reviewer' ? step.role : 'single'
  const provider = String(step.provider || '').trim()
  const model = String(step.model || '').trim()
  const band = billedInputBand(step.billedInput ?? (num(step.uncachedInput) + num(step.cacheRead) + num(step.cacheWrite)))
  const key = `${role}|${provider}|${model}|${band}`
  if (!Object.hasOwn(buckets, key)) {
    buckets[key] = {
      role,
      provider,
      model,
      billedInput: band,
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      stepCount: 0,
    }
  }
  const b = buckets[key]
  b.uncachedInput += num(step.uncachedInput)
  b.cacheRead += num(step.cacheRead)
  b.cacheWrite += num(step.cacheWrite)
  b.output += num(step.output)
  b.stepCount += num(step.stepCount) || 1
}

function mergeBucketsInto(target, source) {
  if (!target || !source || typeof source !== 'object') return
  for (const b of Object.values(source)) {
    if (b && typeof b === 'object') foldStepIntoBuckets(target, b)
  }
}

function foldOverflowSteps(rec, maxSteps) {
  if (!rec || !Array.isArray(rec.steps) || rec.steps.length <= maxSteps) return
  if (!rec.prunedBuckets || typeof rec.prunedBuckets !== 'object') rec.prunedBuckets = Object.create(null)
  const overflow = rec.steps.splice(0, rec.steps.length - maxSteps)
  for (const s of overflow) {
    foldStepIntoBuckets(rec.prunedBuckets, s)
    rec.prunedStepCount = (rec.prunedStepCount || 0) + 1
  }
}

function bucketEntriesToSteps(buckets) {
  if (!buckets || typeof buckets !== 'object') return []
  const out = []
  for (const b of Object.values(buckets)) {
    if (!b || typeof b !== 'object') continue
    out.push({
      role: b.role || 'single',
      provider: b.provider || '',
      model: b.model || '',
      billedInput: num(b.billedInput),
      uncachedInput: num(b.uncachedInput),
      cacheRead: num(b.cacheRead),
      cacheWrite: num(b.cacheWrite),
      output: num(b.output),
    })
  }
  return out
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

/**
 * Extract usage from a DSH `assistant/message` or `assistant/attempt` event,
 * matching `@deepseek-ai/dsh-token-meter` (`data.usage` or last `stream` usage chunk).
 */
export function extractEventUsage(event) {
  if (!event || !event.data) return null
  if (event.type === 'assistant/message' && event.data.usage && typeof event.data.usage === 'object') {
    return event.data.usage
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return null
  const stream = event.data.stream
  if (!Array.isArray(stream) || stream.length === 0) return null
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const item = stream[i]
    if (!item || typeof item !== 'object') continue
    if (item.chunk && item.chunk.type === 'usage' && item.chunk.usage && typeof item.chunk.usage === 'object') {
      return item.chunk.usage
    }
    if (item.type === 'usage' && item.usage && typeof item.usage === 'object') {
      return item.usage
    }
  }
  return null
}

/** Extract normalized per-step Token & Cache metering from a DSH assistant/message or assistant/attempt usage block. */
export function extractStepUsage({ turn = 1, step = 1, provider = '', model = '', reasoningEffort = '', role = 'single', usage = {}, durationMs = 0, ts = Date.now(), isAttempt = false }) {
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
    ...(isAttempt ? { isAttempt: true } : {}),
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
    attemptCount: 0,
    retryAttemptCount: 0,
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
  const isAttempt = Boolean(step?.isAttempt)
  if (!isAttempt) bucket.stepCount += 1
  else bucket.retryAttemptCount += 1
  bucket.attemptCount += 1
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

/**
 * Aggregate cache telemetry across multiple independent sessions (e.g. parent + isolated workers)
 * by analyzing each session's own timeline separately and summing raw numerators/denominators.
 */
export function aggregateCacheTelemetry(sessionStepGroups) {
  const groups = Array.isArray(sessionStepGroups) ? sessionStepGroups : []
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

  for (const group of groups) {
    if (!Array.isArray(group) || group.length === 0) continue
    const a = analyzeCacheTelemetry(group)
    overallBilled += a.raw.overallBilled
    overallRead += a.raw.overallRead
    sameModelBilled += a.raw.sameModelBilled
    sameModelRead += a.raw.sameModelRead
    executorSameModelBilled += a.raw.executorSameModelBilled
    executorSameModelRead += a.raw.executorSameModelRead
    plannerSameModelBilled += a.raw.plannerSameModelBilled
    plannerSameModelRead += a.raw.plannerSameModelRead
    switchCount += a.raw.switchCount
    switchBilled += a.raw.switchBilled
    switchRead += a.raw.switchRead
    switchUncachedTokens += a.raw.switchUncachedTokens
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

/**
 * Single shared parent + child worker telemetry aggregator used by Dashboard,
 * getTelemetry, and `/orchestrator usage`.
 */
export function aggregateSessionTelemetry(telemetryStore, sessionId, { canAccessSession = null, overrides = {}, runtimeCostsByKey = {} } = {}) {
  const baseTel = telemetryStore.getSessionTelemetry(sessionId)
  const rawChildIds = typeof telemetryStore.getChildSessionIds === 'function'
    ? telemetryStore.getChildSessionIds(sessionId)
    : []
  const childIds = typeof canAccessSession === 'function'
    ? rawChildIds.filter((cid) => canAccessSession(cid))
    : rawChildIds

  const sessionStepGroups = [baseTel.steps.slice()]
  const mergedSteps = baseTel.steps.slice()
  const childSessions = []

  for (const cid of childIds) {
    const cTel = telemetryStore.getSessionTelemetry(cid)
    if (cTel.steps.length === 0) continue
    sessionStepGroups.push(cTel.steps.slice())
    mergedSteps.push(...cTel.steps)
    const cCost = calculateStepsCost(cTel.steps, overrides, runtimeCostsByKey)
    const sessions = telemetryStore.data?.sessions
    const child = sessions && Object.hasOwn(sessions, cid) ? sessions[cid] : undefined
    childSessions.push({
      sessionId: cid,
      workerKind: child?.workerKind || 'subagent',
      stepCount: cTel.summary.stepCount,
      attemptCount: cTel.summary.attemptCount,
      total: cTel.summary.total,
      cacheHitRate: cTel.summary.cacheHitRate,
      costUsd: cCost.totalUsd,
    })
  }

  if (childSessions.length > 0) {
    mergedSteps.sort((a, b) => (a.ts || 0) - (b.ts || 0))
  }
  const summary = childSessions.length > 0 ? summarizeSteps(mergedSteps) : baseTel.summary
  const orchGroups = sessionStepGroups.map((g) => g.filter((st) => st?.role !== 'single')).filter((g) => g.length > 0)
  const cacheMetrics = orchGroups.length > 0 ? aggregateCacheTelemetry(orchGroups) : null

  if (cacheMetrics) {
    summary.executorSteadyHitRate = cacheMetrics.executorSteadyHitRate ?? null
    summary.cacheMetrics = {
      overallHitRate: cacheMetrics.overallHitRate,
      sameModelSteadyHitRate: cacheMetrics.sameModelSteadyHitRate,
      executorSteadyHitRate: cacheMetrics.executorSteadyHitRate,
      switchCount: cacheMetrics.switchCount,
      switchHitRate: cacheMetrics.switchHitRate,
      switchUncachedTokens: cacheMetrics.switchUncachedTokens,
    }
  } else {
    summary.executorSteadyHitRate = null
    summary.cacheMetrics = null
  }

  return {
    sessionId: baseTel.sessionId,
    updatedAt: baseTel.updatedAt,
    steps: mergedSteps,
    sessionStepGroups,
    summary,
    cacheMetrics,
    childSessions,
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
    this.walPath = `${this.filePath}.wal.jsonl`
    this.maxSessions = options.maxSessions || DEFAULT_MAX_TELEMETRY_SESSIONS
    this.maxStepsPerSession = options.maxStepsPerSession || DEFAULT_MAX_STEPS_PER_SESSION
    this.maxArchivedLedgers = options.maxArchivedLedgers || DEFAULT_MAX_ARCHIVED_LEDGERS
    this.logger = options.logger || null
    this.data = { version: CURRENT_TELEMETRY_VERSION, sessions: Object.create(null) }
    this._stepStarts = new Map()
    this._summaryCache = new Map()
    this._writeQueue = Promise.resolve()
    this._saveTimer = null
    this.corruptBackupPath = null
    this.newerVersionDetected = false
    this.walReplayedCount = 0
    this.writeFailures = 0
    this.walWriteFailures = 0
    this.lastWriteError = null
  }

  getHealth() {
    return {
      corruptBackupPath: this.corruptBackupPath,
      newerVersionDetected: this.newerVersionDetected,
      walReplayedCount: this.walReplayedCount,
      writeFailures: this.writeFailures,
      walWriteFailures: this.walWriteFailures,
      lastWriteError: this.lastWriteError,
    }
  }

  async load() {
    this.corruptBackupPath = null
    this.newerVersionDetected = false
    this._summaryCache.clear()
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      const prevVersion = typeof parsed?.version === 'number' ? parsed.version : 1
      if (prevVersion > CURRENT_TELEMETRY_VERSION) {
        this.newerVersionDetected = true
        this.logger?.warn?.(`[dsh-orchestrator] telemetry.json version ${prevVersion} is newer than supported ${CURRENT_TELEMETRY_VERSION}; refusing to overwrite.`)
      }
      const sessions = Object.create(null)
      const archivedLedgers = Object.create(null)
      if (parsed && parsed.archivedLedgers && typeof parsed.archivedLedgers === 'object') {
        for (const [sid, val] of Object.entries(parsed.archivedLedgers)) {
          if (isValidSessionId(sid) && val && typeof val === 'object') {
            const prunedBuckets = Object.create(null)
            if (val.prunedBuckets && typeof val.prunedBuckets === 'object') mergeBucketsInto(prunedBuckets, val.prunedBuckets)
            archivedLedgers[sid] = {
              updatedAt: num(val.updatedAt) || 0,
              prunedBuckets,
              prunedStepCount: num(val.prunedStepCount),
              ...(typeof val.parentSessionId === 'string' && val.parentSessionId ? { parentSessionId: val.parentSessionId } : {}),
              ...(Array.isArray(val.foldedChildIds) ? { foldedChildIds: val.foldedChildIds.filter((c) => isValidSessionId(c)) } : {}),
              ...(val.cumulativeIncomplete ? { cumulativeIncomplete: true } : {}),
            }
          }
        }
      }
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [sid, val] of Object.entries(parsed.sessions)) {
          if (isValidSessionId(sid) && val && Array.isArray(val.steps)) {
            const prunedBuckets = Object.create(null)
            if (val.prunedBuckets && typeof val.prunedBuckets === 'object') mergeBucketsInto(prunedBuckets, val.prunedBuckets)
            const hasLedgerFields = val.prunedStepCount !== undefined || val.prunedBuckets !== undefined
            const rec = {
              updatedAt: num(val.updatedAt) || Date.now(),
              steps: val.steps.slice(),
              ...(val.prunedBuckets && typeof val.prunedBuckets === 'object' ? { prunedBuckets } : {}),
              ...(val.prunedStepCount !== undefined ? { prunedStepCount: num(val.prunedStepCount) } : {}),
              ...(Array.isArray(val.foldedChildIds) ? { foldedChildIds: val.foldedChildIds.filter((c) => isValidSessionId(c)) } : {}),
              ...(val.cumulativeIncomplete || (!hasLedgerFields && val.steps.length >= this.maxStepsPerSession) ? { cumulativeIncomplete: true } : {}),
              ...(typeof val.parentSessionId === 'string' && val.parentSessionId ? { parentSessionId: val.parentSessionId } : {}),
              ...(typeof val.workerKind === 'string' && val.workerKind ? { workerKind: val.workerKind } : {}),
            }
            foldOverflowSteps(rec, this.maxStepsPerSession)
            sessions[sid] = rec
          }
        }
      }
      const hasArchived = Object.keys(archivedLedgers).length > 0
      this.data = {
        version: this.newerVersionDetected ? prevVersion : CURRENT_TELEMETRY_VERSION,
        sessions,
        ...(hasArchived ? { archivedLedgers } : {}),
      }
      this._prune()
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        const backupPath = `${this.filePath}.corrupt-${Date.now()}`
        try {
          await rename(this.filePath, backupPath)
          this.corruptBackupPath = backupPath
          this.logger?.warn?.(`[dsh-orchestrator] Corrupt telemetry.json moved to ${backupPath}: ${err instanceof Error ? err.message : String(err)}`)
        } catch (renameErr) {
          this.logger?.warn?.(`[dsh-orchestrator] Failed to read telemetry.json (${err instanceof Error ? err.message : String(err)}); backup failed: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`)
        }
      }
      this.data = { version: CURRENT_TELEMETRY_VERSION, sessions: Object.create(null) }
    }
    this.walReplayedCount = 0
    await this._replayWal()
    if (this.walReplayedCount > 0 && !this.newerVersionDetected) {
      try {
        await this._writeSnapshotAndClearWal(JSON.stringify(this.data))
      } catch (err) {
        this.logger?.warn?.(`[dsh-orchestrator] Failed to compact WAL after replay: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return this.data
  }

  _stepDedupKey(sessionId, entry) {
    return `${sessionId}|${entry?.ts || 0}|${entry?.turn || 0}|${entry?.step || 0}|${entry?.provider || ''}|${entry?.model || ''}|${entry?.isAttempt ? 1 : 0}`
  }

  async _replayWal() {
    let rawWal = ''
    try {
      rawWal = await readFile(this.walPath, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return 0
      this.logger?.warn?.(`[dsh-orchestrator] Failed to read telemetry WAL: ${err instanceof Error ? err.message : String(err)}`)
      return 0
    }
    const existingKeys = new Set()
    for (const [sid, rec] of Object.entries(this.data.sessions)) {
      for (const st of (rec?.steps || [])) {
        existingKeys.add(this._stepDedupKey(sid, st))
      }
    }
    let replayed = 0
    for (const line of rawWal.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let item
      try {
        item = JSON.parse(trimmed)
      } catch {
        continue
      }
      const sid = item?.sid
      const entry = item?.entry
      if (!isValidSessionId(sid) || !entry || typeof entry !== 'object') continue
      const key = this._stepDedupKey(sid, entry)
      if (existingKeys.has(key)) continue
      existingKeys.add(key)
      if (!Object.hasOwn(this.data.sessions, sid)) {
        this.data.sessions[sid] = { updatedAt: num(entry.ts) || Date.now(), steps: [] }
      }
      const rec = this.data.sessions[sid]
      if (item.meta && typeof item.meta.parentSessionId === 'string' && item.meta.parentSessionId) {
        rec.parentSessionId = item.meta.parentSessionId
      }
      if (item.meta && typeof item.meta.workerKind === 'string' && item.meta.workerKind) {
        rec.workerKind = item.meta.workerKind
      }
      rec.steps.push(entry)
      foldOverflowSteps(rec, this.maxStepsPerSession)
      rec.updatedAt = Math.max(rec.updatedAt || 0, num(entry.ts) || Date.now())
      this._summaryCache.delete(sid)
      replayed += 1
    }
    if (replayed > 0) this._prune()
    this.walReplayedCount = replayed
    return replayed
  }

  recordSessionEvent(session, event, roleHint = 'single', routeHint = null, meta = null) {
    if (!session || !event) return null
    const sessionId = session.id
    if (!isValidSessionId(sessionId)) return null

    if (event.type === 'step/start') {
      const key = `${sessionId}:${event.data?.turn || 1}:${event.data?.step || 1}`
      this._stepStarts.set(key, Date.now())
      if (this._stepStarts.size > 500) {
        const firstKey = this._stepStarts.keys().next().value
        if (firstKey) this._stepStarts.delete(firstKey)
      }
      return null
    }

    const isAttempt = event.type === 'assistant/attempt'
    if (event.type !== 'assistant/message' && !isAttempt) return null
    const usage = extractEventUsage(event)
    if (!usage) return null

    const turn = num(event.data?.turn) || 1
    const step = num(event.data?.step) || 1
    const key = `${sessionId}:${turn}:${step}`
    const startedAt = this._stepStarts.get(key)
    if (!isAttempt) this._stepStarts.delete(key)
    const durationMs = (!isAttempt && startedAt) ? Math.max(0, Date.now() - startedAt) : 0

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
      isAttempt,
    })

    if (!Object.hasOwn(this.data.sessions, sessionId)) {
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
    foldOverflowSteps(rec, this.maxStepsPerSession)
    rec.updatedAt = entry.ts
    this._summaryCache.delete(sessionId)
    this._prune(sessionId)
    if (!this.newerVersionDetected) {
      const walMeta = meta && (meta.parentSessionId || meta.workerKind)
        ? {
            ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
            ...(meta.workerKind ? { workerKind: meta.workerKind } : {}),
          }
        : undefined
      const walLine = `${JSON.stringify({ sid: sessionId, entry, ...(walMeta ? { meta: walMeta } : {}) })}\n`
      this._enqueueWalAppend(walLine)
    }
    this.scheduleSave()
    return entry
  }

  _enqueueWalAppend(line) {
    const p = this._writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(this.walPath), { recursive: true })
      await appendFile(this.walPath, line, 'utf8')
    })
    this._writeQueue = p
    p.catch((err) => {
      this.walWriteFailures += 1
      this.lastWriteError = err instanceof Error ? err.message : String(err)
    })
    return p
  }

  _getCachedSummary(sessionId, rec) {
    const cached = this._summaryCache.get(sessionId)
    if (cached && cached.updatedAt === rec.updatedAt && cached.len === rec.steps.length) {
      return cached.summary
    }
    const summary = summarizeSteps(rec.steps)
    this._summaryCache.set(sessionId, { updatedAt: rec.updatedAt, len: rec.steps.length, summary })
    return summary
  }

  getSessionTelemetry(sessionId) {
    const rec = isValidSessionId(sessionId) && Object.hasOwn(this.data.sessions, sessionId)
      ? this.data.sessions[sessionId]
      : undefined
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
      summary: this._getCachedSummary(sessionId, rec),
    }
  }

  listSessionSummaries() {
    const out = []
    for (const [sessionId, rec] of Object.entries(this.data.sessions)) {
      out.push({
        sessionId,
        updatedAt: rec.updatedAt,
        summary: this._getCachedSummary(sessionId, rec),
      })
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return out
  }

  getParentSessionId(sessionId) {
    if (!isValidSessionId(sessionId) || !Object.hasOwn(this.data.sessions, sessionId)) return null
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
    if (isValidSessionId(sessionId) && Object.hasOwn(this.data.sessions, sessionId)) {
      delete this.data.sessions[sessionId]
      this._summaryCache.delete(sessionId)
      this.scheduleSave()
    }
  }

  /**
   * Return cumulative usage entries (surviving steps + pruned tier-banded buckets
   * + surviving/archived child sessions) without double-counting or losing pruned spend.
   */
  getCumulativeUsageEntries(sessionId, { canAccessSession = () => true } = {}) {
    if (!isValidSessionId(sessionId) || typeof canAccessSession !== 'function' || canAccessSession(sessionId) !== true) {
      return { incomplete: false, entries: [], childCount: 0 }
    }
    const entries = []
    let incomplete = false
    const folded = new Set()
    const seenChildren = new Set()

    const rec = Object.hasOwn(this.data.sessions, sessionId) ? this.data.sessions[sessionId] : null
    const arch = this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sessionId)
      ? this.data.archivedLedgers[sessionId]
      : null

    if (rec) {
      if (rec.cumulativeIncomplete) incomplete = true
      for (const cid of rec.foldedChildIds || []) folded.add(cid)
      if (rec.prunedBuckets) entries.push(...bucketEntriesToSteps(rec.prunedBuckets))
      entries.push(...(rec.steps || []))
    }
    if (arch) {
      if (arch.cumulativeIncomplete) incomplete = true
      for (const cid of arch.foldedChildIds || []) folded.add(cid)
      if (arch.prunedBuckets) entries.push(...bucketEntriesToSteps(arch.prunedBuckets))
    }

    for (const [cid, crec] of Object.entries(this.data.sessions)) {
      if (cid === sessionId || crec?.parentSessionId !== sessionId) continue
      if (folded.has(cid)) continue
      if (canAccessSession(cid) !== true) continue
      seenChildren.add(cid)
      if (crec.cumulativeIncomplete) incomplete = true
      if (crec.prunedBuckets) entries.push(...bucketEntriesToSteps(crec.prunedBuckets))
      entries.push(...(crec.steps || []))
    }

    if (this.data.archivedLedgers) {
      for (const [cid, carec] of Object.entries(this.data.archivedLedgers)) {
        if (cid === sessionId || carec?.parentSessionId !== sessionId) continue
        if (folded.has(cid) || seenChildren.has(cid)) continue
        if (canAccessSession(cid) !== true) continue
        seenChildren.add(cid)
        if (carec.cumulativeIncomplete) incomplete = true
        if (carec.prunedBuckets) entries.push(...bucketEntriesToSteps(carec.prunedBuckets))
      }
    }

    return { incomplete, entries, childCount: seenChildren.size }
  }

  _prune(protectedSessionId = null) {
    const keys = Object.keys(this.data.sessions)
    if (keys.length <= this.maxSessions) return
    if (!this.data.archivedLedgers) this.data.archivedLedgers = Object.create(null)
    const candidates = protectedSessionId ? keys.filter((k) => k !== protectedSessionId) : keys
    candidates.sort((a, b) => (this.data.sessions[a]?.updatedAt || 0) - (this.data.sessions[b]?.updatedAt || 0))
    const drop = keys.length - this.maxSessions
    for (let i = 0; i < drop && i < candidates.length; i += 1) {
      const k = candidates[i]
      const evicted = this.data.sessions[k]
      if (evicted) {
        const ledgerBuckets = Object.create(null)
        if (evicted.prunedBuckets) mergeBucketsInto(ledgerBuckets, evicted.prunedBuckets)
        let prunedStepCount = num(evicted.prunedStepCount)
        for (const s of (evicted.steps || [])) {
          foldStepIntoBuckets(ledgerBuckets, s)
          prunedStepCount += 1
        }
        const foldedChildIds = Array.isArray(evicted.foldedChildIds) ? evicted.foldedChildIds.slice() : []
        const parentId = evicted.parentSessionId
        if (parentId && isValidSessionId(parentId)) {
          const parentTarget = Object.hasOwn(this.data.sessions, parentId)
            ? this.data.sessions[parentId]
            : (Object.hasOwn(this.data.archivedLedgers, parentId) ? this.data.archivedLedgers[parentId] : null)
          if (parentTarget) {
            if (!Array.isArray(parentTarget.foldedChildIds)) parentTarget.foldedChildIds = []
            if (!parentTarget.foldedChildIds.includes(k)) {
              if (!parentTarget.prunedBuckets || typeof parentTarget.prunedBuckets !== 'object') {
                parentTarget.prunedBuckets = Object.create(null)
              }
              mergeBucketsInto(parentTarget.prunedBuckets, ledgerBuckets)
              parentTarget.prunedStepCount = num(parentTarget.prunedStepCount) + prunedStepCount
              if (evicted.cumulativeIncomplete) parentTarget.cumulativeIncomplete = true
              parentTarget.foldedChildIds.push(k)
            }
          }
        }
        const prevArch = Object.hasOwn(this.data.archivedLedgers, k) ? this.data.archivedLedgers[k] : null
        if (prevArch) {
          if (prevArch.prunedBuckets) mergeBucketsInto(ledgerBuckets, prevArch.prunedBuckets)
          prunedStepCount += num(prevArch.prunedStepCount)
          for (const cid of prevArch.foldedChildIds || []) {
            if (!foldedChildIds.includes(cid)) foldedChildIds.push(cid)
          }
        }
        this.data.archivedLedgers[k] = {
          updatedAt: num(evicted.updatedAt) || Date.now(),
          prunedBuckets: ledgerBuckets,
          prunedStepCount,
          ...(foldedChildIds.length > 0 ? { foldedChildIds } : {}),
          ...(parentId ? { parentSessionId: parentId } : {}),
          ...((evicted.cumulativeIncomplete || prevArch?.cumulativeIncomplete) ? { cumulativeIncomplete: true } : {}),
        }
      }
      delete this.data.sessions[k]
      this._summaryCache.delete(k)
    }
    const archKeys = Object.keys(this.data.archivedLedgers)
    if (archKeys.length > this.maxArchivedLedgers) {
      archKeys.sort((a, b) => (this.data.archivedLedgers[a]?.updatedAt || 0) - (this.data.archivedLedgers[b]?.updatedAt || 0))
      for (let i = 0; i < archKeys.length - this.maxArchivedLedgers; i += 1) {
        delete this.data.archivedLedgers[archKeys[i]]
      }
    }
  }

  /** Debounce persistence: many steps in one turn share a single atomic write. */
  scheduleSave(delayMs = 250) {
    if (this.newerVersionDetected) return this._writeQueue
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      const payload = JSON.stringify(this.data)
      const writePromise = this._writeQueue.catch(() => {}).then(() => this._writeSnapshotAndClearWal(payload))
      this._writeQueue = writePromise
      writePromise.catch(() => {})
    }, delayMs)
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref()
    return this._writeQueue
  }

  async flush() {
    if (this.newerVersionDetected) {
      throw new Error(`Refusing to overwrite newer telemetry.json (version ${this.data.version} > ${CURRENT_TELEMETRY_VERSION})`)
    }
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      const payload = JSON.stringify(this.data)
      const writePromise = this._writeQueue.catch(() => {}).then(() => this._writeSnapshotAndClearWal(payload))
      this._writeQueue = writePromise
      await writePromise
      return
    }
    await this._writeQueue
  }

  async _writeSnapshotAndClearWal(payload) {
    await this._atomicWrite(payload)
    await unlink(this.walPath).catch((err) => {
      if (!err || err.code !== 'ENOENT') throw err
    })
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
}
