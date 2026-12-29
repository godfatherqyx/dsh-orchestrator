import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { calculateStepsCost } from './pricing.js'
import { defaultStorageDir, isValidSessionId } from './storage.js'
import {
  bucketEntriesToSteps,
  areStepsCompatibleSameEvent,
  clearDisputedStepAttribution,
  collectCumulativeUsage,
  foldOverflowSteps,
  foldStepIntoBuckets,
  ledgerNum as num,
  legacyStepDedupKey,
  mergeBucketsInto,
  pruneTelemetrySessions,
  signaturesMatch,
  stepDedupKey,
  stepIdentityKeys,
  stepPayloadSignature,
} from './telemetry-ledger.js'

export const DEFAULT_MAX_TELEMETRY_SESSIONS = 100
export const DEFAULT_MAX_STEPS_PER_SESSION = 1000
export const DEFAULT_MAX_ARCHIVED_LEDGERS = 5000
export const CURRENT_TELEMETRY_VERSION = 1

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
export function extractStepUsage({
  turn = 1,
  step = 1,
  provider = '',
  model = '',
  reasoningEffort = '',
  role = 'single',
  usage = {},
  durationMs = 0,
  ts = Date.now(),
  isAttempt = false,
  eventId = null,
  seq = null,
  requestId = null,
  retryOfRequestId = null,
  attemptIndex = null,
  providerRequestId = null,
  providerRequestIdConflict = false,
  providerTraceId = null,
  providerTraceIdConflict = false,
  providerBillingId = null,
  admissionId = null,
  reservationId = null,
}) {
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
  const cleanStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const eid = cleanStr(eventId)
  const rid = cleanStr(requestId)
  const retryRid = cleanStr(retryOfRequestId)
  const provRid = cleanStr(providerRequestId)
  const provTid = cleanStr(providerTraceId)
  const provBid = cleanStr(providerBillingId)
  const admId = cleanStr(admissionId)
  const resId = cleanStr(reservationId)
  const validSeq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null
  const validAttemptIdx = typeof attemptIndex === 'number' && Number.isSafeInteger(attemptIndex) && attemptIndex > 0 ? attemptIndex : null
  return {
    ts,
    turn: num(turn) || 1,
    step: num(step) || 1,
    provider: String(provider || ''),
    model: String(model || ''),
    ...(effort ? { reasoningEffort: effort } : {}),
    role: normalizedRole,
    ...(isAttempt ? { isAttempt: true } : {}),
    ...(eid ? { eventId: eid } : {}),
    ...(validSeq !== null ? { seq: validSeq } : {}),
    ...(rid ? { requestId: rid } : {}),
    ...(retryRid ? { retryOfRequestId: retryRid } : {}),
    ...(validAttemptIdx !== null ? { attemptIndex: validAttemptIdx } : {}),
    ...(provRid ? { providerRequestId: provRid } : {}),
    ...(providerRequestIdConflict ? { providerRequestIdConflict: true } : {}),
    ...(provTid ? { providerTraceId: provTid } : {}),
    ...(providerTraceIdConflict ? { providerTraceIdConflict: true } : {}),
    ...(provBid ? { providerBillingId: provBid } : {}),
    ...(admId ? { admissionId: admId } : {}),
    ...(resId ? { reservationId: resId } : {}),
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
  if (typeof step?.attemptCount === 'number' && step.attemptCount > 0 && step.isBucket) {
    bucket.stepCount += num(step.stepCount)
    bucket.retryAttemptCount += num(step.retryAttemptCount)
    bucket.attemptCount += num(step.attemptCount)
  } else {
    if (!isAttempt) bucket.stepCount += num(step?.stepCount) || 1
    else bucket.retryAttemptCount += num(step?.retryAttemptCount) || 1
    bucket.attemptCount += 1
  }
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

const MAX_DURABLE_ATTEMPT_OUTCOMES = 5000

function isValidAttemptIdKey(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && v !== '__proto__' && v !== 'constructor' && v !== 'prototype'
}

function normalizeAttemptOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return null
  if (outcome.kind === 'abandoned') return { kind: 'abandoned' }
  if (outcome.kind === 'conflict') return { kind: 'conflict' }
  if (outcome.kind === 'committed' && Number.isSafeInteger(outcome.seq) && outcome.seq >= 0) {
    return { kind: 'committed', seq: outcome.seq }
  }
  return null
}

function sanitizeAttemptOutcomes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = Object.create(null)
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidAttemptIdKey(k)) continue
    const norm = normalizeAttemptOutcome(v)
    if (!norm) continue
    out[k] = norm
    count += 1
  }
  return count > 0 ? out : null
}

/** Durable atomic JSON store for live per-session Token & Cache telemetry. */
export class TelemetryStore {
  constructor(options = {}) {
    const dir = options.storageDir || defaultStorageDir()
    this.filePath = options.filePath || join(dir, 'telemetry.json')
    this.walPath = `${this.filePath}.wal.jsonl`
    this.walConflicts = []
    this.maxSessions = options.maxSessions || DEFAULT_MAX_TELEMETRY_SESSIONS
    this.maxStepsPerSession = options.maxStepsPerSession || DEFAULT_MAX_STEPS_PER_SESSION
    this.maxArchivedLedgers = options.maxArchivedLedgers || DEFAULT_MAX_ARCHIVED_LEDGERS
    this.getTierThresholds = typeof options.getTierThresholds === 'function' ? options.getTierThresholds : null
    this.logger = options.logger || null
    this.data = { version: CURRENT_TELEMETRY_VERSION, sessions: Object.create(null) }
    this._stepStarts = new Map()
    this._attemptRouteMeta = new Map()
    this._attemptCommittedSeq = new Map()
    this._abandonedAttempts = new Set()
    this._summaryCache = new Map()
    this._writeQueue = Promise.resolve()
    this._saveTimer = null
    this.corruptBackupPath = null
    this.newerVersionDetected = false
    this.walReplayedCount = 0
    this.walReadFault = false
    this._walConflictOrEnrichTouched = false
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
            const postLegacyBuckets = Object.create(null)
            if (val.postLegacyBuckets && typeof val.postLegacyBuckets === 'object') mergeBucketsInto(postLegacyBuckets, val.postLegacyBuckets)
            const cleanSigs = (obj) => {
              if (!obj || typeof obj !== 'object') return null
              const out = Object.create(null)
              for (const [k, v] of Object.entries(obj)) {
                if (typeof k === 'string' && typeof v === 'string') out[k] = v
              }
              return Object.keys(out).length > 0 ? out : null
            }
            const archSigs = cleanSigs(val.foldedWalSignatures)
            const archOutcomes = sanitizeAttemptOutcomes(val.attemptOutcomes)
            const archPinned = Array.isArray(val.pinnedAttemptIds)
              ? [...new Set(val.pinnedAttemptIds.filter((k) => isValidAttemptIdKey(k)))].slice(-MAX_DURABLE_ATTEMPT_OUTCOMES)
              : []
            archivedLedgers[sid] = {
              updatedAt: num(val.updatedAt) || 0,
              prunedBuckets,
              ...(Object.keys(postLegacyBuckets).length > 0 ? { postLegacyBuckets } : {}),
              prunedStepCount: num(val.prunedStepCount),
              ...(Array.isArray(val.foldedWalKeys) ? { foldedWalKeys: val.foldedWalKeys.filter((k) => typeof k === 'string') } : {}),
              ...(archSigs ? { foldedWalSignatures: archSigs } : {}),
              ...(archOutcomes ? { attemptOutcomes: archOutcomes } : {}),
              ...(archPinned.length > 0 ? { pinnedAttemptIds: archPinned } : {}),
              ...(val.attemptOutcomesEvicted === true ? { attemptOutcomesEvicted: true } : {}),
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
            const recSigs = (() => {
              if (!val.foldedWalSignatures || typeof val.foldedWalSignatures !== 'object') return null
              const out = Object.create(null)
              for (const [k, v] of Object.entries(val.foldedWalSignatures)) {
                if (typeof k === 'string' && typeof v === 'string') out[k] = v
              }
              return Object.keys(out).length > 0 ? out : null
            })()
            const recOutcomes = sanitizeAttemptOutcomes(val.attemptOutcomes)
            const recPinned = Array.isArray(val.pinnedAttemptIds)
              ? [...new Set(val.pinnedAttemptIds.filter((k) => isValidAttemptIdKey(k)))].slice(-MAX_DURABLE_ATTEMPT_OUTCOMES)
              : []
            const rec = {
              updatedAt: num(val.updatedAt) || Date.now(),
              steps: val.steps.slice(),
              ...(val.prunedBuckets && typeof val.prunedBuckets === 'object' ? { prunedBuckets } : {}),
              ...(val.prunedStepCount !== undefined ? { prunedStepCount: num(val.prunedStepCount) } : {}),
              ...(Array.isArray(val.foldedWalKeys) ? { foldedWalKeys: val.foldedWalKeys.filter((k) => typeof k === 'string') } : {}),
              ...(recSigs ? { foldedWalSignatures: recSigs } : {}),
              ...(recOutcomes ? { attemptOutcomes: recOutcomes } : {}),
              ...(recPinned.length > 0 ? { pinnedAttemptIds: recPinned } : {}),
              ...(val.attemptOutcomesEvicted === true ? { attemptOutcomesEvicted: true } : {}),
              ...(Array.isArray(val.foldedChildIds) ? { foldedChildIds: val.foldedChildIds.filter((c) => isValidSessionId(c)) } : {}),
              ...(val.cumulativeIncomplete || (!hasLedgerFields && val.steps.length >= this.maxStepsPerSession) ? { cumulativeIncomplete: true } : {}),
              ...(typeof val.parentSessionId === 'string' && val.parentSessionId ? { parentSessionId: val.parentSessionId } : {}),
              ...(typeof val.workerKind === 'string' && val.workerKind ? { workerKind: val.workerKind } : {}),
            }
            foldOverflowSteps(rec, this.maxStepsPerSession, { sessionId: sid, extraThresholds: this._extraThresholds() })
            sessions[sid] = rec
          }
        }
      }
      const hasArchived = Object.keys(archivedLedgers).length > 0
      const archivedEvictedIds = Array.isArray(parsed?.archivedEvictedIds)
        ? parsed.archivedEvictedIds.filter((s) => isValidSessionId(s))
        : []
      this.data = {
        version: this.newerVersionDetected ? prevVersion : CURRENT_TELEMETRY_VERSION,
        sessions,
        ...(hasArchived ? { archivedLedgers } : {}),
        ...(archivedEvictedIds.length > 0 ? { archivedEvictedIds } : {}),
        ...(parsed?.archivedEvicted ? { archivedEvicted: true } : {}),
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
    this.walReadFault = false
    this._walConflictOrEnrichTouched = false
    await this._replayWal()
    if ((this.walReplayedCount > 0 || this._walConflictOrEnrichTouched) && !this.newerVersionDetected) {
      try {
        await this._writeSnapshotAndClearWal(JSON.stringify(this.data))
      } catch (err) {
        this.logger?.warn?.(`[dsh-orchestrator] Failed to compact WAL after replay: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return this.data
  }

  _extraThresholds() {
    try {
      const list = this.getTierThresholds ? this.getTierThresholds() : []
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  _stepDedupKey(sessionId, entry) {
    return stepDedupKey(sessionId, entry)
  }

  async _replayWal() {
    let rawWal = ''
    try {
      rawWal = await readFile(this.walPath, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return 0
      this.walReadFault = true
      this.logger?.warn?.(`[dsh-orchestrator] Failed to read telemetry WAL: ${err instanceof Error ? err.message : String(err)}`)
      return 0
    }
    const existingKeys = new Set()
    const existingSigs = new Map()
    const existingStepsByKey = new Map()
    this.walConflicts = []
    for (const [sid, rec] of Object.entries(this.data.sessions)) {
      for (const st of (rec?.steps || [])) {
        const sig = stepPayloadSignature(st)
        for (const k of stepIdentityKeys(sid, st)) {
          existingKeys.add(k)
          existingSigs.set(k, sig)
          if (!existingStepsByKey.has(k)) existingStepsByKey.set(k, { sid, step: st })
        }
      }
      for (const fk of (rec?.foldedWalKeys || [])) {
        existingKeys.add(fk)
      }
      if (rec?.foldedWalSignatures && typeof rec.foldedWalSignatures === 'object') {
        for (const [fk, sig] of Object.entries(rec.foldedWalSignatures)) {
          existingKeys.add(fk)
          existingSigs.set(fk, sig)
        }
      }
    }
    if (this.data.archivedLedgers) {
      for (const arch of Object.values(this.data.archivedLedgers)) {
        for (const fk of (arch?.foldedWalKeys || [])) {
          existingKeys.add(fk)
        }
        if (arch?.foldedWalSignatures && typeof arch.foldedWalSignatures === 'object') {
          for (const [fk, sig] of Object.entries(arch.foldedWalSignatures)) {
            existingKeys.add(fk)
            existingSigs.set(fk, sig)
          }
        }
      }
    }
    const ENRICH_FIELDS = ['eventId', 'provider', 'model', 'reasoningEffort', 'providerRequestId', 'providerTraceId', 'admissionId', 'reservationId']
    const extraThresholds = this._extraThresholds()
    const rawLines = rawWal.split('\n')
    const enrichBySeq = new Map()
    const enrichConflictsBySeq = new Map()
    const parsedEntries = []
    for (const line of rawLines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let item
      try {
        item = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (item?.type === 'attempt_end' && isValidSessionId(item.sid) && isValidAttemptIdKey(item.attemptId)) {
        const res = this._recordDurableAttemptOutcome(item.sid, item.attemptId, item.outcome)
        if (res.changed || res.evictedUnlinked) this._walConflictOrEnrichTouched = true
        continue
      }
      if (item?.type === 'attempt_pin' && isValidSessionId(item.sid) && isValidAttemptIdKey(item.attemptId)) {
        const rec = Object.hasOwn(this.data.sessions, item.sid) ? this.data.sessions[item.sid] : null
        if (rec) {
          const list = Array.isArray(rec.pinnedAttemptIds) ? rec.pinnedAttemptIds : []
          if (!list.includes(item.attemptId) && list.length < MAX_DURABLE_ATTEMPT_OUTCOMES) {
            list.push(item.attemptId)
            rec.pinnedAttemptIds = list
            this._walConflictOrEnrichTouched = true
          }
        }
        continue
      }
      if (item?.type === 'attempt_outcomes_evicted' && isValidSessionId(item.sid)) {
        if (!Object.hasOwn(this.data.sessions, item.sid)) {
          this.data.sessions[item.sid] = { updatedAt: Date.now(), steps: [] }
        }
        if (this.data.sessions[item.sid].attemptOutcomesEvicted !== true) {
          this.data.sessions[item.sid].attemptOutcomesEvicted = true
          this._walConflictOrEnrichTouched = true
        }
        continue
      }
      if (item?.type === 'enrich' && isValidSessionId(item.sid) && Number.isSafeInteger(item.seq) && item.patch && typeof item.patch === 'object') {
        const ek = `${item.sid}::${item.seq}`
        const prev = enrichBySeq.get(ek) || {}
        let conflicts = enrichConflictsBySeq.get(ek)
        if (!conflicts) {
          conflicts = new Set()
          enrichConflictsBySeq.set(ek, conflicts)
        }
        const merged = { ...prev }
        for (const field of ENRICH_FIELDS) {
          const val = item.patch[field]
          if (typeof val !== 'string' || !val.trim()) continue
          const cleanVal = val.trim()
          if (conflicts.has(field)) continue
          if (merged[field] && merged[field] !== cleanVal) {
            delete merged[field]
            conflicts.add(field)
          } else {
            merged[field] = cleanVal
          }
        }
        for (const flag of ['providerRequestIdConflict', 'providerTraceIdConflict', 'admissionIdConflict', 'reservationIdConflict']) {
          if (item.patch[flag] === true) merged[flag] = true
        }
        enrichBySeq.set(ek, merged)
        continue
      }
      parsedEntries.push(item)
    }
    const markConflictIncomplete = (sid, key) => {
      this.walConflicts.push({ sid, key })
      const hasArch = Boolean(this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sid))
      if (hasArch) {
        this.data.archivedLedgers[sid].cumulativeIncomplete = true
      }
      if (Object.hasOwn(this.data.sessions, sid)) {
        this.data.sessions[sid].cumulativeIncomplete = true
      } else if (!hasArch) {
        this.data.sessions[sid] = { updatedAt: Date.now(), steps: [], cumulativeIncomplete: true }
      }
      this._summaryCache.delete(sid)
    }
    const applyEnrich = (sid, target, patch, conflicts) => {
      if (!target || !patch) return false
      let touched = false
      let conflicted = false
      for (const field of ENRICH_FIELDS) {
        if (conflicts && conflicts.has(field)) {
          delete target[field]
          target[`${field}Conflict`] = true
          touched = true
          conflicted = true
          continue
        }
        const val = patch[field]
        if (typeof val === 'string' && val.trim()) {
          const cleanVal = val.trim()
          if (!target[field]) {
            target[field] = cleanVal
            touched = true
          } else if (target[field] !== cleanVal) {
            delete target[field]
            target[`${field}Conflict`] = true
            touched = true
            conflicted = true
          }
        }
      }
      for (const flag of ['providerRequestIdConflict', 'providerTraceIdConflict', 'admissionIdConflict', 'reservationIdConflict']) {
        if (patch[flag] === true && !target[flag]) {
          target[flag] = true
          touched = true
          conflicted = true
        }
      }
      if (conflicted) {
        markConflictIncomplete(sid, `enrich:${sid}:${target.seq}`)
      }
      return touched
    }
    // Pre-apply unambiguous enrich patches to snapshot steps so snapshot+full WAL
    // compares identically against enriched snapshots (while conflicting patches still fail closed).
    for (const [ek, patch] of enrichBySeq.entries()) {
      const sep = ek.lastIndexOf('::')
      if (sep <= 0) continue
      const sid = ek.slice(0, sep)
      const seq = Number(ek.slice(sep + 2))
      const rec = this.data.sessions?.[sid]
      if (!rec || !Array.isArray(rec.steps)) continue
      const step = rec.steps.find((s) => s && s.seq === seq)
      if (!step) continue
      const conflicts = enrichConflictsBySeq.get(ek)
      const beforeKey = this._stepDedupKey(sid, step)
      if (applyEnrich(sid, step, patch, conflicts)) {
        existingKeys.add(beforeKey)
        existingSigs.set(beforeKey, stepPayloadSignature(step))
        this._summaryCache.delete(sid)
      }
    }
    let replayed = 0
    for (const item of parsedEntries) {
      const sid = item?.sid
      const entry = item?.entry
      if (!isValidSessionId(sid) || !entry || typeof entry !== 'object') continue
      if (Number.isSafeInteger(entry.seq)) {
        const ek = `${sid}::${entry.seq}`
        const patch = enrichBySeq.get(ek)
        const conflicts = enrichConflictsBySeq.get(ek)
        if (patch || (conflicts && conflicts.size > 0)) {
          applyEnrich(sid, entry, patch || {}, conflicts)
        }
      }
      const idKeys = stepIdentityKeys(sid, entry)
      const legacyKey = legacyStepDedupKey(sid, entry)
      const sig = stepPayloadSignature(entry)
      const matchedKey = idKeys.find((k) => existingKeys.has(k))
        ?? (legacyKey && existingKeys.has(legacyKey) ? legacyKey : null)
      if (matchedKey !== null) {
        const existingRef = existingStepsByKey.get(matchedKey)
        const existingStep = existingRef?.step || null
        if (existingStep && areStepsCompatibleSameEvent(existingStep, entry)) {
          let enriched = false
          for (const field of ['eventId', 'reasoningEffort', 'requestId', 'retryOfRequestId', 'providerRequestId', 'providerTraceId', 'providerBillingId', 'admissionId', 'reservationId']) {
            const val = typeof entry[field] === 'string' && entry[field].trim() ? entry[field].trim() : null
            if (val && !existingStep[field]) {
              existingStep[field] = val
              enriched = true
            }
          }
          const updatedSig = stepPayloadSignature(existingStep)
          for (const k of [...idKeys, ...stepIdentityKeys(sid, existingStep)]) {
            existingKeys.add(k)
            existingSigs.set(k, updatedSig)
            if (!existingStepsByKey.has(k)) existingStepsByKey.set(k, existingRef)
          }
          if (enriched) {
            this._walConflictOrEnrichTouched = true
            this._summaryCache.delete(sid)
          }
        } else if (existingSigs.has(matchedKey) && !signaturesMatch(existingSigs.get(matchedKey), sig, entry)) {
          this._walConflictOrEnrichTouched = true
          this.walConflicts.push({ sid, key: matchedKey })
          const hasArch = Boolean(this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sid))
          if (hasArch) {
            this.data.archivedLedgers[sid].cumulativeIncomplete = true
          }
          if (Object.hasOwn(this.data.sessions, sid)) {
            const rec = this.data.sessions[sid]
            rec.cumulativeIncomplete = true
            const targetStep = existingStep || (Array.isArray(rec.steps)
              ? rec.steps.find((s) => s && (stepIdentityKeys(sid, s).includes(matchedKey) || legacyStepDedupKey(sid, s) === matchedKey))
              : null)
            if (targetStep) {
              clearDisputedStepAttribution(targetStep, entry)
            }
          } else if (!hasArch) {
            this.data.sessions[sid] = { updatedAt: num(entry.ts) || Date.now(), steps: [], cumulativeIncomplete: true }
          }
          this._summaryCache.delete(sid)
          this.logger?.warn?.(`[dsh-orchestrator] Telemetry WAL event conflict detected for ${sid}; marking session incomplete.`)
        }
        continue
      }
      if (!Object.hasOwn(this.data.sessions, sid)) {
        this.data.sessions[sid] = { updatedAt: num(entry.ts) || Date.now(), steps: [] }
      }
      const rec = this.data.sessions[sid]
      for (const k of idKeys) {
        existingKeys.add(k)
        existingSigs.set(k, sig)
        existingStepsByKey.set(k, { sid, step: entry })
      }
      if (item.meta && typeof item.meta.parentSessionId === 'string' && item.meta.parentSessionId) {
        rec.parentSessionId = item.meta.parentSessionId
      }
      if (item.meta && typeof item.meta.workerKind === 'string' && item.meta.workerKind) {
        rec.workerKind = item.meta.workerKind
      }
      rec.steps.push(entry)
      foldOverflowSteps(rec, this.maxStepsPerSession, { sessionId: sid, extraThresholds })
      rec.updatedAt = Math.max(rec.updatedAt || 0, num(entry.ts) || Date.now())
      this._summaryCache.delete(sid)
      replayed += 1
    }
    if (replayed > 0) this._prune()
    this.walReplayedCount = replayed
    return replayed
  }

  _attemptKey(sessionId, attemptId) {
    return `${sessionId}::${attemptId}`
  }

  _capMap(map, limit = 500) {
    if (map.size <= limit) return
    const excess = map.size - limit
    let i = 0
    for (const k of map.keys()) {
      map.delete(k)
      if (++i >= excess) break
    }
  }

  _backfillCommittedAttempt(sessionId, seq, meta) {
    if (!meta || !isValidSessionId(sessionId) || !Number.isSafeInteger(seq)) return false
    const rec = this.data.sessions?.[sessionId]
    if (!rec || !Array.isArray(rec.steps)) return false
    const step = rec.steps.find((s) => s && s.seq === seq)
    if (!step) return false
    let changed = false
    const patch = {}
    const fill = (field, val) => {
      if (typeof val !== 'string' || !val.trim()) return
      if (!step[field]) {
        const cleanVal = val.trim()
        step[field] = cleanVal
        patch[field] = cleanVal
        changed = true
      }
    }
    fill('provider', meta.provider)
    fill('model', meta.model)
    fill('reasoningEffort', meta.reasoningEffort)
    if (meta.providerRequestId) {
      if (!step.providerRequestId) {
        step.providerRequestId = meta.providerRequestId
        patch.providerRequestId = meta.providerRequestId
        changed = true
      } else if (step.providerRequestId !== meta.providerRequestId) {
        step.providerRequestIdConflict = true
        patch.providerRequestIdConflict = true
        changed = true
      }
    }
    if (meta.providerTraceId) {
      if (!step.providerTraceId) {
        step.providerTraceId = meta.providerTraceId
        patch.providerTraceId = meta.providerTraceId
        changed = true
      } else if (step.providerTraceId !== meta.providerTraceId) {
        step.providerTraceIdConflict = true
        patch.providerTraceIdConflict = true
        changed = true
      }
    }
    if (changed) {
      this._summaryCache.delete(sessionId)
      if (!this.newerVersionDetected && Object.keys(patch).length > 0) {
        this._enqueueWalAppend(`${JSON.stringify({ type: 'enrich', sid: sessionId, seq, patch })}\n`)
      }
      this.scheduleSave()
    }
    return changed
  }

  /**
   * Observe DSH 0.4 `agent/request-finish` metadata without mutating retry flow.
   * Handles both arrival orders: before or after `agent/assistant-stream` `end.outcome`.
   */
  recordAttemptFinish({ sessionId, attemptId, config = null, reason = null } = {}) {
    if (!isValidSessionId(sessionId) || typeof attemptId !== 'string' || !attemptId) return null
    const key = this._attemptKey(sessionId, attemptId)
    if (this._abandonedAttempts.has(key)) return null
    const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
    const meta = {
      provider: clean(config?.provider),
      model: clean(config?.model),
      reasoningEffort: clean(config?.reasoningEffort),
      providerRequestId: clean(reason?.failure?.requestId) ?? clean(reason?.requestId),
      providerTraceId: clean(reason?.failure?.traceId) ?? clean(reason?.traceId),
    }
    const committedSeq = this._attemptCommittedSeq.get(key)
    if (committedSeq !== undefined) {
      this._backfillCommittedAttempt(sessionId, committedSeq, meta)
      return meta
    }
    this._attemptRouteMeta.set(key, meta)
    this._capMap(this._attemptRouteMeta, 500)
    return meta
  }

  /**
   * Side-effect-free precheck matching `linkAdmissionToStep` so callers can refuse
   * closing a stream ledger before mutating durable `stream_close` records.
   * Checks ALL steps sharing `(sessionId, seq)` so ambiguity can never pick first-match.
   */
  _getDurableAttemptOutcome(sessionId, attemptId) {
    if (!isValidSessionId(sessionId) || !isValidAttemptIdKey(attemptId)) return null
    const liveRec = Object.hasOwn(this.data.sessions, sessionId) ? this.data.sessions[sessionId] : null
    if (liveRec?.attemptOutcomes && Object.hasOwn(liveRec.attemptOutcomes, attemptId)) {
      return liveRec.attemptOutcomes[attemptId]
    }
    const archRec = this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sessionId)
      ? this.data.archivedLedgers[sessionId]
      : null
    if (archRec?.attemptOutcomes && Object.hasOwn(archRec.attemptOutcomes, attemptId)) {
      return archRec.attemptOutcomes[attemptId]
    }
    return null
  }

  _pinAttemptOutcome(sessionId, attemptId) {
    if (!isValidSessionId(sessionId) || !isValidAttemptIdKey(attemptId)) return
    if (!Object.hasOwn(this.data.sessions, sessionId)) return
    const rec = this.data.sessions[sessionId]
    const list = Array.isArray(rec.pinnedAttemptIds) ? rec.pinnedAttemptIds : []
    if (!list.includes(attemptId) && list.length < MAX_DURABLE_ATTEMPT_OUTCOMES) {
      list.push(attemptId)
      rec.pinnedAttemptIds = list
      if (!this.newerVersionDetected) {
        this._enqueueWalAppend(`${JSON.stringify({ type: 'attempt_pin', sid: sessionId, attemptId })}\n`)
      }
      this.scheduleSave()
    }
  }

  _recordDurableAttemptOutcome(sessionId, attemptId, outcome) {
    const norm = normalizeAttemptOutcome(outcome)
    if (!isValidSessionId(sessionId) || !isValidAttemptIdKey(attemptId) || !norm) {
      return { changed: false, outcome: null, evictedUnlinked: false }
    }
    if (!Object.hasOwn(this.data.sessions, sessionId)) {
      this.data.sessions[sessionId] = { updatedAt: Date.now(), steps: [] }
    }
    const rec = this.data.sessions[sessionId]
    if (!rec.attemptOutcomes || typeof rec.attemptOutcomes !== 'object') {
      rec.attemptOutcomes = Object.create(null)
    }
    const prev = Object.hasOwn(rec.attemptOutcomes, attemptId) ? rec.attemptOutcomes[attemptId] : null
    if (prev) {
      if (prev.kind === 'conflict') return { changed: false, outcome: prev, evictedUnlinked: false }
      if (prev.kind === norm.kind && (norm.kind !== 'committed' || prev.seq === norm.seq)) {
        return { changed: false, outcome: prev, evictedUnlinked: false }
      }
      const next = { kind: 'conflict' }
      rec.attemptOutcomes[attemptId] = next
      return { changed: true, outcome: next, evictedUnlinked: false }
    }
    let evictedUnlinked = false
    const keys = Object.keys(rec.attemptOutcomes)
    if (keys.length >= MAX_DURABLE_ATTEMPT_OUTCOMES) {
      const pinnedSet = new Set(Array.isArray(rec.pinnedAttemptIds) ? rec.pinnedAttemptIds : [])
      const linkedSeqs = new Set(
        (rec.steps || [])
          .filter((s) => s && typeof s.admissionId === 'string' && s.admissionId)
          .map((s) => s.seq),
      )
      // Priority 1: evict already-linked committed outcomes without losing unresolved evidence.
      let evictKey = keys.find((k) => rec.attemptOutcomes[k]?.kind === 'committed' && !pinnedSet.has(k) && linkedSeqs.has(rec.attemptOutcomes[k].seq))
      if (!evictKey) {
        // Priority 2: evict oldest unpinned committed outcome and record durable eviction flag.
        evictKey = keys.find((k) => rec.attemptOutcomes[k]?.kind === 'committed' && !pinnedSet.has(k))
          || keys.find((k) => !pinnedSet.has(k))
          || keys[0]
        if (evictKey) {
          if (rec.attemptOutcomesEvicted !== true) evictedUnlinked = true
          rec.attemptOutcomesEvicted = true
        }
      }
      if (evictKey) delete rec.attemptOutcomes[evictKey]
    }
    rec.attemptOutcomes[attemptId] = norm
    return { changed: true, outcome: norm, evictedUnlinked }
  }

  _checkAttemptOutcomeAgainstSeq(sessionId, attemptId, seq, admissionId = null) {
    if (typeof attemptId !== 'string' || !attemptId) return null
    const durable = this._getDurableAttemptOutcome(sessionId, attemptId)
    if (durable) {
      if (durable.kind === 'abandoned') {
        this._pinAttemptOutcome(sessionId, attemptId)
        return { ok: false, reason: 'ATTEMPT_ABANDONED' }
      }
      if (durable.kind === 'conflict') {
        this._pinAttemptOutcome(sessionId, attemptId)
        return { ok: false, reason: 'ATTEMPT_OUTCOME_CONFLICT' }
      }
      if (durable.kind === 'committed' && durable.seq !== seq) {
        this._pinAttemptOutcome(sessionId, attemptId)
        return { ok: false, reason: 'ATTEMPT_SEQ_MISMATCH' }
      }
      return null
    }
    const aKey = this._attemptKey(sessionId, attemptId)
    if (this._abandonedAttempts.has(aKey)) return { ok: false, reason: 'ATTEMPT_ABANDONED' }
    const committedSeq = this._attemptCommittedSeq.get(aKey)
    if (Number.isSafeInteger(committedSeq) && committedSeq !== seq) {
      return { ok: false, reason: 'ATTEMPT_SEQ_MISMATCH' }
    }
    const liveRec = Object.hasOwn(this.data.sessions, sessionId) ? this.data.sessions[sessionId] : null
    const archRec = this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sessionId)
      ? this.data.archivedLedgers[sessionId]
      : null
    if (liveRec?.attemptOutcomesEvicted === true || archRec?.attemptOutcomesEvicted === true) {
      // Allow idempotent replay only when this exact admission is already cleanly linked to the target step.
      const matches = liveRec && Array.isArray(liveRec.steps) ? liveRec.steps.filter((s) => s && s.seq === seq) : []
      if (
        matches.length === 1
        && admissionId
        && matches[0].admissionId === admissionId
        && !matches[0].identityConflict
        && !matches[0].admissionIdConflict
        && !matches[0].reservationIdConflict
      ) {
        return null
      }
      return { ok: false, reason: 'ATTEMPT_OUTCOME_EVICTED' }
    }
    return null
  }

  canLinkAdmissionToStep({ sessionId, seq, admissionId, reservationId = null, attemptId = null } = {}) {
    if (!isValidSessionId(sessionId) || !Number.isSafeInteger(seq) || seq < 0) {
      return { ok: false, reason: 'INVALID_TARGET' }
    }
    if (typeof admissionId !== 'string' || !/^[0-9a-f]{64}$/.test(admissionId)) {
      return { ok: false, reason: 'INVALID_ADMISSION_ID' }
    }
    const attemptErr = this._checkAttemptOutcomeAgainstSeq(sessionId, attemptId, seq, admissionId)
    if (attemptErr) return attemptErr
    const rec = this.data.sessions?.[sessionId]
    const matches = rec && Array.isArray(rec.steps) ? rec.steps.filter((s) => s && s.seq === seq) : []
    if (matches.length === 0) return { ok: false, reason: 'STEP_NOT_FOUND' }
    if (matches.length > 1) return { ok: false, reason: 'AMBIGUOUS_STEP_TARGET' }
    const step = matches[0]
    if (step.identityConflict === true) {
      return { ok: false, reason: 'IDENTITY_CONFLICT' }
    }
    if (step.admissionIdConflict === true || (step.admissionId && step.admissionId !== admissionId)) {
      return { ok: false, reason: 'ADMISSION_ID_CONFLICT' }
    }
    if (step.reservationIdConflict === true || (typeof reservationId === 'string' && reservationId.trim() && step.reservationId && step.reservationId !== reservationId.trim())) {
      return { ok: false, reason: 'RESERVATION_ID_CONFLICT' }
    }
    return { ok: true }
  }

  /**
   * Explicitly link a verified out-of-band admission receipt to a committed `(sessionId, seq)` step.
   * Validates the entire `(admissionId, reservationId)` pair atomically BEFORE mutating either field.
   */
  linkAdmissionToStep({ sessionId, seq, admissionId, reservationId = null, attemptId = null } = {}) {
    if (!isValidSessionId(sessionId) || !Number.isSafeInteger(seq) || seq < 0) {
      return { ok: false, reason: 'INVALID_TARGET' }
    }
    if (typeof admissionId !== 'string' || !/^[0-9a-f]{64}$/.test(admissionId)) {
      return { ok: false, reason: 'INVALID_ADMISSION_ID' }
    }
    const attemptErr = this._checkAttemptOutcomeAgainstSeq(sessionId, attemptId, seq, admissionId)
    if (attemptErr) return attemptErr
    const cleanRid = typeof reservationId === 'string' && reservationId.trim() ? reservationId.trim() : null
    const rec = this.data.sessions?.[sessionId]
    const matches = rec && Array.isArray(rec.steps) ? rec.steps.filter((s) => s && s.seq === seq) : []
    if (matches.length === 0) return { ok: false, reason: 'STEP_NOT_FOUND' }
    if (matches.length > 1) return { ok: false, reason: 'AMBIGUOUS_STEP_TARGET' }
    const step = matches[0]
    if (step.identityConflict === true) {
      return { ok: false, reason: 'IDENTITY_CONFLICT', sessionId, seq, admissionId: null, reservationId: null }
    }
    if (step.admissionIdConflict === true) {
      return { ok: false, reason: 'ADMISSION_ID_CONFLICT', sessionId, seq, admissionId: null, reservationId: step.reservationId || null }
    }
    if (step.reservationIdConflict === true) {
      return { ok: false, reason: 'RESERVATION_ID_CONFLICT', sessionId, seq, admissionId: step.admissionId || null, reservationId: null }
    }
    const admConflict = Boolean(step.admissionId && step.admissionId !== admissionId)
    const resConflict = Boolean(cleanRid && step.reservationId && step.reservationId !== cleanRid)
    if (admConflict || resConflict) {
      const patch = {}
      if (admConflict) {
        delete step.admissionId
        step.admissionIdConflict = true
        patch.admissionIdConflict = true
        this.walConflicts.push({ sid: sessionId, key: `admission:${sessionId}:${seq}` })
      }
      if (resConflict) {
        delete step.reservationId
        step.reservationIdConflict = true
        patch.reservationIdConflict = true
        this.walConflicts.push({ sid: sessionId, key: `reservation:${sessionId}:${seq}` })
      }
      rec.cumulativeIncomplete = true
      this._summaryCache.delete(sessionId)
      if (!this.newerVersionDetected) {
        this._enqueueWalAppend(`${JSON.stringify({ type: 'enrich', sid: sessionId, seq, patch })}\n`)
      }
      this.scheduleSave()
      return {
        ok: false,
        reason: admConflict ? 'ADMISSION_ID_CONFLICT' : 'RESERVATION_ID_CONFLICT',
        sessionId,
        seq,
        admissionId: step.admissionId || null,
        reservationId: step.reservationId || null,
      }
    }
    const patch = {}
    if (!step.admissionId) {
      step.admissionId = admissionId
      patch.admissionId = admissionId
    }
    if (cleanRid && !step.reservationId) {
      step.reservationId = cleanRid
      patch.reservationId = cleanRid
    }
    if (Object.keys(patch).length > 0) {
      this._summaryCache.delete(sessionId)
      if (!this.newerVersionDetected) {
        this._enqueueWalAppend(`${JSON.stringify({ type: 'enrich', sid: sessionId, seq, patch })}\n`)
      }
      this.scheduleSave()
    }
    return {
      ok: true,
      sessionId,
      seq,
      admissionId: step.admissionId || null,
      reservationId: step.reservationId || null,
    }
  }

  /**
   * Observe DSH 0.4 `agent/assistant-stream` terminal frame (`frame.type === 'end'`).
   * Pairs `attemptId` with committed `(sessionId, seq)` or marks `abandoned` without billing.
   */
  recordAttemptStreamEnd({ sessionId, attemptId, outcome = null } = {}) {
    if (!isValidSessionId(sessionId) || !isValidAttemptIdKey(attemptId)) return null
    const key = this._attemptKey(sessionId, attemptId)
    const norm = normalizeAttemptOutcome(outcome)
    if (!norm) return null
    const durableRes = this._recordDurableAttemptOutcome(sessionId, attemptId, norm)
    if (durableRes.changed || durableRes.evictedUnlinked) {
      if (!this.newerVersionDetected) {
        if (durableRes.evictedUnlinked) {
          this._enqueueWalAppend(`${JSON.stringify({ type: 'attempt_outcomes_evicted', sid: sessionId })}\n`)
        }
        if (durableRes.changed) {
          this._enqueueWalAppend(`${JSON.stringify({ type: 'attempt_end', sid: sessionId, attemptId, outcome: durableRes.outcome })}\n`)
        }
      }
      this.scheduleSave()
    }
    if (norm.kind === 'abandoned') {
      this._attemptRouteMeta.delete(key)
      this._attemptCommittedSeq.delete(key)
      this._abandonedAttempts.add(key)
      if (this._abandonedAttempts.size > 500) {
        const first = this._abandonedAttempts.values().next().value
        if (first) this._abandonedAttempts.delete(first)
      }
      return { kind: 'abandoned' }
    }
    if (norm.kind === 'committed') {
      this._attemptCommittedSeq.set(key, norm.seq)
      this._capMap(this._attemptCommittedSeq, 500)
      const meta = this._attemptRouteMeta.get(key)
      if (meta) {
        this._attemptRouteMeta.delete(key)
        this._backfillCommittedAttempt(sessionId, norm.seq, meta)
      }
      return { kind: 'committed', seq: norm.seq }
    }
    return durableRes.outcome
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
    if (!usage) {
      // Observed model event without usage and without independent unsent proof:
      // mark session incomplete so exact budget reads fail closed instead of dropping silently.
      if (event.unsent !== true && event.data?.unsent !== true) {
        const hadActive = Object.hasOwn(this.data.sessions, sessionId)
        const arch = this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sessionId)
          ? this.data.archivedLedgers[sessionId]
          : null
        if (hadActive) {
          this.data.sessions[sessionId].cumulativeIncomplete = true
        } else if (arch) {
          arch.cumulativeIncomplete = true
        } else {
          this.data.sessions[sessionId] = { updatedAt: Date.now(), steps: [], cumulativeIncomplete: true }
        }
        this._summaryCache.delete(sessionId)
        this.scheduleSave()
      }
      return null
    }

    const turn = num(event.data?.turn) || 1
    const step = num(event.data?.step) || 1
    const key = `${sessionId}:${turn}:${step}`
    const startedAt = this._stepStarts.get(key)
    if (!isAttempt) this._stepStarts.delete(key)
    const durationMs = (!isAttempt && startedAt) ? Math.max(0, Date.now() - startedAt) : 0

    const source = event.data?.message?.source || {}
    const eventId = event.eventId ?? event.id ?? event.data?.eventId ?? event.data?.message?.id ?? null
    const seq = event.seq ?? event.data?.seq ?? null
    const requestId = event.requestId ?? event.data?.requestId ?? null
    const retryOfRequestId = event.retryOfRequestId ?? event.data?.retryOfRequestId ?? null
    const attemptIndex = event.attemptIndex ?? event.data?.attemptIndex ?? null
    const cleanId = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
    let streamFinishRequestId = null
    let streamFinishTraceId = null
    let streamFinishRequestIdConflict = false
    let streamFinishTraceIdConflict = false
    const streamRecords = Array.isArray(event.data?.stream) ? event.data.stream : []
    for (const rec of streamRecords) {
      const chunk = rec && typeof rec === 'object' ? (rec.chunk && typeof rec.chunk === 'object' ? rec.chunk : rec) : null
      if (!chunk || chunk.type !== 'finish') continue
      const fRid = cleanId(chunk.requestId) ?? cleanId(chunk.reason?.failure?.requestId)
      const fTid = cleanId(chunk.traceId) ?? cleanId(chunk.reason?.failure?.traceId)
      if (fRid) {
        if (streamFinishRequestId && streamFinishRequestId !== fRid) streamFinishRequestIdConflict = true
        else streamFinishRequestId = fRid
      }
      if (fTid) {
        if (streamFinishTraceId && streamFinishTraceId !== fTid) streamFinishTraceIdConflict = true
        else streamFinishTraceId = fTid
      }
    }
    const directProviderRequestId = cleanId(event.providerRequestId) ?? cleanId(event.data?.providerRequestId) ?? cleanId(event.data?.failure?.requestId)
    const providerRequestIdConflict = streamFinishRequestIdConflict || Boolean(directProviderRequestId && streamFinishRequestId && directProviderRequestId !== streamFinishRequestId)
    const providerRequestId = providerRequestIdConflict ? null : (directProviderRequestId ?? streamFinishRequestId ?? null)
    const directProviderTraceId = cleanId(event.providerTraceId) ?? cleanId(event.data?.providerTraceId) ?? cleanId(event.data?.failure?.traceId)
    const providerTraceIdConflict = streamFinishTraceIdConflict || Boolean(directProviderTraceId && streamFinishTraceId && directProviderTraceId !== streamFinishTraceId)
    const providerTraceId = providerTraceIdConflict ? null : (directProviderTraceId ?? streamFinishTraceId ?? null)
    const providerBillingId = event.providerBillingId ?? event.data?.providerBillingId ?? null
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
      eventId,
      seq,
      requestId,
      retryOfRequestId,
      attemptIndex,
      providerRequestId,
      providerRequestIdConflict,
      providerTraceId,
      providerTraceIdConflict,
      providerBillingId,
    })

    const hadActiveSession = Object.hasOwn(this.data.sessions, sessionId)
    if (!hadActiveSession) {
      this.data.sessions[sessionId] = { updatedAt: entry.ts, steps: [] }
    }
    const rec = this.data.sessions[sessionId]
    if (meta && typeof meta.parentSessionId === 'string' && meta.parentSessionId) {
      rec.parentSessionId = meta.parentSessionId
    }
    if (meta && typeof meta.workerKind === 'string' && meta.workerKind) {
      rec.workerKind = meta.workerKind
    }
    const entryKeys = stepIdentityKeys(sessionId, entry)
    const entryKey = entryKeys[0]
    const legacyKey = legacyStepDedupKey(sessionId, entry)
    const entrySig = stepPayloadSignature(entry)
    if (entry.eventId || entry.seq !== undefined) {
      const lookupSig = (container, k) => (container?.foldedWalSignatures && Object.hasOwn(container.foldedWalSignatures, k)
        ? container.foldedWalSignatures[k]
        : null)
      const lookupKey = (container, k) => Boolean(Array.isArray(container?.foldedWalKeys) && container.foldedWalKeys.includes(k))
      const existingMatch = rec.steps.find((st) => stepIdentityKeys(sessionId, st).some((k) => entryKeys.includes(k)))
      const arch = this.data.archivedLedgers && Object.hasOwn(this.data.archivedLedgers, sessionId)
        ? this.data.archivedLedgers[sessionId]
        : null
      const candidateKeys = [...new Set([...entryKeys, legacyKey])]
      const matchSig = existingMatch
        ? stepPayloadSignature(existingMatch)
        : candidateKeys.map((k) => lookupSig(rec, k) ?? lookupSig(arch, k)).find((v) => v !== null) ?? null
      const hasKnownKey = Boolean(existingMatch)
        || matchSig !== null
        || candidateKeys.some((k) => lookupKey(rec, k) || lookupKey(arch, k))
      if (hasKnownKey) {
        if (existingMatch && areStepsCompatibleSameEvent(existingMatch, entry)) {
          let enriched = false
          for (const field of ['eventId', 'reasoningEffort', 'requestId', 'retryOfRequestId', 'providerRequestId', 'providerTraceId', 'providerBillingId', 'admissionId', 'reservationId']) {
            const val = typeof entry[field] === 'string' && entry[field].trim() ? entry[field].trim() : null
            if (val && !existingMatch[field]) {
              existingMatch[field] = val
              enriched = true
            }
          }
          if (enriched) {
            this._summaryCache.delete(sessionId)
            this.scheduleSave()
          }
        } else if (matchSig !== null && !signaturesMatch(matchSig, entrySig, entry)) {
          if (!Array.isArray(this.walConflicts)) this.walConflicts = []
          this.walConflicts.push({ sid: sessionId, key: entryKey })
          if (existingMatch) clearDisputedStepAttribution(existingMatch, entry)
          rec.cumulativeIncomplete = true
          if (arch) arch.cumulativeIncomplete = true
          if (arch && !hadActiveSession) delete this.data.sessions[sessionId]
          this._summaryCache.delete(sessionId)
          this.scheduleSave()
          this.logger?.warn?.(`[dsh-orchestrator] Telemetry event conflict detected for ${sessionId}; marking session incomplete.`)
        } else if (arch && !hadActiveSession) {
          delete this.data.sessions[sessionId]
        }
        return existingMatch || entry
      }
    }
    rec.steps.push(entry)
    foldOverflowSteps(rec, this.maxStepsPerSession, { sessionId, extraThresholds: this._extraThresholds() })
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
  getCumulativeUsageEntries(sessionId, options = {}) {
    return collectCumulativeUsage(this.data, sessionId, {
      isValidSessionId,
      canAccessSession: options.canAccessSession ?? (() => true),
      enforceFullTree: Boolean(options.enforceFullTree),
    })
  }

  getCumulativeSessionTelemetry(sessionId, options = {}) {
    const cum = this.getCumulativeUsageEntries(sessionId, options)
    return {
      ...cum,
      summary: summarizeSteps(cum.entries),
    }
  }

  _prune(protectedSessionId = null) {
    pruneTelemetrySessions(this.data, {
      maxSessions: this.maxSessions,
      maxArchivedLedgers: this.maxArchivedLedgers,
      protectedSessionId,
      summaryCache: this._summaryCache,
      extraThresholds: this._extraThresholds(),
    })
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
