// Cumulative telemetry ledger helpers extracted from src/telemetry.js.
// Keeps pruned spend exact across tier boundaries, avoids child-archive double
// counting on resumed Workers, and deduplicates WAL replays across prunedBuckets.

export const TIER_BANDS = [0, 128001, 200001, 272001, 500001, 1000001]
export const FINE_BAND_SIZE = 4096
export const MAX_FOLDED_WAL_KEYS = 500
export const MAX_LINKED_STEPS_PER_SESSION = 100000
export const MAX_RETAINED_SETTLEMENT_SESSIONS = 100000
export const MAX_RETAINED_COMMITTED_OUTCOMES = 64
export const MAX_EVICTED_ATTEMPT_OUTCOMES = 50000

const HEX64_RE = /^[0-9a-f]{64}$/
const SEQ_KEY_RE = /^(?:0|[1-9]\d*)$/
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function cleanSettlementStr(v, max = 200) {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s && s.length <= max ? s : null
}

function isSafeAttemptKey(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && !UNSAFE_KEYS.has(v)
}

export function encodeCompactAttemptOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return null
  if (outcome.kind === 'conflict') return 'conflict'
  if (outcome.kind === 'abandoned') return 'abandoned'
  if (outcome.kind === 'committed' && Number.isSafeInteger(outcome.seq) && outcome.seq >= 0) return outcome.seq
  return null
}

export function decodeCompactAttemptOutcome(raw) {
  if (raw === 'conflict') return { kind: 'conflict' }
  if (raw === 'abandoned') return { kind: 'abandoned' }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return { kind: 'committed', seq: raw }
  return null
}

export function sanitizeEvictedAttempts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = Object.create(null)
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (!isSafeAttemptKey(k)) continue
    const decoded = decodeCompactAttemptOutcome(v)
    if (!decoded) continue
    out[k] = encodeCompactAttemptOutcome(decoded)
    count += 1
  }
  return count > 0 ? out : null
}

function capEvictedAttemptsOnContainer(container) {
  if (!container?.evictedAttempts || typeof container.evictedAttempts !== 'object') return
  const keys = Object.keys(container.evictedAttempts)
  if (keys.length <= MAX_EVICTED_ATTEMPT_OUTCOMES) return
  const keepConflict = []
  const keepOther = []
  for (const k of keys) {
    if (container.evictedAttempts[k] === 'conflict') keepConflict.push(k)
    else keepOther.push(k)
  }
  const allowOther = Math.max(0, MAX_EVICTED_ATTEMPT_OUTCOMES - keepConflict.length)
  const dropCount = keepOther.length - allowOther
  if (dropCount > 0) {
    for (let i = 0; i < dropCount; i += 1) {
      delete container.evictedAttempts[keepOther[i]]
    }
    container.evictedAttemptsOverflow = true
  }
}

export function recordEvictedAttemptOnContainer(container, attemptId, outcome) {
  if (!container || !isSafeAttemptKey(attemptId)) return false
  const enc = encodeCompactAttemptOutcome(outcome)
  if (enc === null) return false
  if (!container.evictedAttempts || typeof container.evictedAttempts !== 'object') {
    container.evictedAttempts = Object.create(null)
  }
  if (!Object.hasOwn(container.evictedAttempts, attemptId)) {
    container.evictedAttempts[attemptId] = enc
    capEvictedAttemptsOnContainer(container)
    return true
  }
  const prev = container.evictedAttempts[attemptId]
  if (prev === 'conflict') return false
  if (prev === enc) return false
  container.evictedAttempts[attemptId] = 'conflict'
  return true
}

export function mergeEvictedAttemptMaps(sources) {
  const out = Object.create(null)
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue
    for (const [aid, raw] of Object.entries(src)) {
      if (!isSafeAttemptKey(aid)) continue
      const decoded = decodeCompactAttemptOutcome(raw)
      if (!decoded) continue
      const enc = encodeCompactAttemptOutcome(decoded)
      if (!Object.hasOwn(out, aid)) {
        out[aid] = enc
      } else if (out[aid] !== 'conflict' && out[aid] !== enc) {
        out[aid] = 'conflict'
      }
    }
  }
  return out
}

function crossCheckOutcomesAgainstEvicted(outcomesMap, evictedMap) {
  if (!outcomesMap || !evictedMap) return
  for (const [aid, o] of Object.entries(outcomesMap)) {
    if (!Object.hasOwn(evictedMap, aid)) continue
    const ev = decodeCompactAttemptOutcome(evictedMap[aid])
    if (!ev) continue
    if (ev.kind === 'conflict' || o.kind === 'conflict' || ev.kind !== o.kind || (ev.kind === 'committed' && ev.seq !== o.seq)) {
      outcomesMap[aid] = { kind: 'conflict' }
      evictedMap[aid] = 'conflict'
    }
  }
}

export function sanitizeLinkedSteps(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = Object.create(null)
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (!SEQ_KEY_RE.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue
    if (v.conflict === true) {
      out[k] = { conflict: true }
      count += 1
      continue
    }
    const admissionId = typeof v.admissionId === 'string' && HEX64_RE.test(v.admissionId.trim())
      ? v.admissionId.trim()
      : null
    if (!admissionId) continue
    const reservationId = cleanSettlementStr(v.reservationId)
    const attemptId = cleanSettlementStr(v.attemptId)
    const eventId = cleanSettlementStr(v.eventId)
    const sig = typeof v.sig === 'string' && v.sig ? v.sig : null
    out[k] = {
      admissionId,
      ...(reservationId ? { reservationId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(sig ? { sig } : {}),
    }
    count += 1
  }
  return count > 0 ? out : null
}

export function mergeLinkedStepEntry(map, seqKey, incoming) {
  if (!map || typeof map !== 'object' || !SEQ_KEY_RE.test(String(seqKey)) || !incoming || typeof incoming !== 'object') {
    return false
  }
  const key = String(seqKey)
  if (incoming.conflict === true) {
    const prev = Object.hasOwn(map, key) ? map[key] : null
    if (prev?.conflict === true) return false
    map[key] = { conflict: true }
    return true
  }
  const admissionId = typeof incoming.admissionId === 'string' && HEX64_RE.test(incoming.admissionId.trim())
    ? incoming.admissionId.trim()
    : null
  if (!admissionId) return false
  const reservationId = cleanSettlementStr(incoming.reservationId)
  const attemptId = cleanSettlementStr(incoming.attemptId)
  const eventId = cleanSettlementStr(incoming.eventId)
  const sig = typeof incoming.sig === 'string' && incoming.sig ? incoming.sig : null
  if (!Object.hasOwn(map, key)) {
    map[key] = {
      admissionId,
      ...(reservationId ? { reservationId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(sig ? { sig } : {}),
    }
    return true
  }
  const prev = map[key]
  if (prev?.conflict === true) return false
  if (
    prev.admissionId !== admissionId
    || (prev.reservationId && reservationId && prev.reservationId !== reservationId)
    || (prev.attemptId && attemptId && prev.attemptId !== attemptId)
    || (prev.eventId && eventId && prev.eventId !== eventId)
  ) {
    map[key] = { conflict: true }
    return true
  }
  let changed = false
  if (reservationId && !prev.reservationId) {
    prev.reservationId = reservationId
    changed = true
  }
  if (attemptId && !prev.attemptId) {
    prev.attemptId = attemptId
    changed = true
  }
  if (eventId && !prev.eventId) {
    prev.eventId = eventId
    changed = true
  }
  if (sig && prev.sig !== sig) {
    prev.sig = sig
    changed = true
  }
  return changed
}

function capLinkedStepsOnContainer(container) {
  if (!container?.linkedSteps) return
  const keys = Object.keys(container.linkedSteps)
  if (keys.length <= MAX_LINKED_STEPS_PER_SESSION) return
  keys.sort((a, b) => Number(a) - Number(b))
  const dropCount = keys.length - MAX_LINKED_STEPS_PER_SESSION
  for (let i = 0; i < dropCount; i += 1) {
    delete container.linkedSteps[keys[i]]
  }
  container.linkedStepsEvicted = true
}

export function recordStepSettlementOnContainer(container, step) {
  if (!container || !step || typeof step !== 'object' || !Number.isSafeInteger(step.seq) || step.seq < 0) return false
  const hasConflict = Boolean(
    step.identityConflict
    || step.admissionIdConflict
    || step.reservationIdConflict
    || step.attemptIdConflict,
  )
  const cleanAdm = typeof step.admissionId === 'string' && HEX64_RE.test(step.admissionId.trim())
    ? step.admissionId.trim()
    : null
  if (!hasConflict && !cleanAdm) return false
  if (!container.linkedSteps || typeof container.linkedSteps !== 'object') {
    container.linkedSteps = Object.create(null)
  }
  const changed = mergeLinkedStepEntry(container.linkedSteps, String(step.seq), hasConflict
    ? { conflict: true }
    : {
        admissionId: cleanAdm,
        reservationId: step.reservationId,
        attemptId: step.attemptId,
        eventId: step.eventId,
        sig: stepPayloadSignature(step),
      })
  capLinkedStepsOnContainer(container)
  return changed
}

export function mergeLinkedStepsMap(targetContainer, sourceMap) {
  if (!targetContainer || !sourceMap || typeof sourceMap !== 'object') return false
  let changed = false
  for (const [k, v] of Object.entries(sourceMap)) {
    if (!SEQ_KEY_RE.test(k) || !v || typeof v !== 'object') continue
    if (!targetContainer.linkedSteps || typeof targetContainer.linkedSteps !== 'object') {
      targetContainer.linkedSteps = Object.create(null)
    }
    if (mergeLinkedStepEntry(targetContainer.linkedSteps, k, v)) changed = true
  }
  capLinkedStepsOnContainer(targetContainer)
  return changed
}

function mergeOutcomeMaps(sources) {
  const out = Object.create(null)
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue
    for (const [aid, item] of Object.entries(src)) {
      if (!isSafeAttemptKey(aid) || !item || typeof item !== 'object') continue
      const prev = Object.hasOwn(out, aid) ? out[aid] : null
      if (!prev) {
        if (item.kind === 'abandoned' || item.kind === 'conflict') {
          out[aid] = { kind: item.kind }
        } else if (item.kind === 'committed' && Number.isSafeInteger(item.seq) && item.seq >= 0) {
          out[aid] = { kind: 'committed', seq: item.seq }
        }
      } else if (prev.kind === 'conflict') {
        continue
      } else if (prev.kind !== item.kind || (prev.kind === 'committed' && prev.seq !== item.seq)) {
        out[aid] = { kind: 'conflict' }
      }
    }
  }
  return out
}

function mergePinnedLists(sources, maxLen = 5000) {
  const set = new Set()
  for (const list of sources) {
    if (!Array.isArray(list)) continue
    for (const id of list) {
      if (isSafeAttemptKey(id)) set.add(id)
    }
  }
  const arr = [...set]
  return arr.length > maxLen ? arr.slice(-maxLen) : arr
}

function hasSettlementEvidence(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.linkedSteps && Object.keys(entry.linkedSteps).length > 0) return true
  if (entry.linkedStepsEvicted === true) return true
  if (entry.attemptOutcomes && Object.keys(entry.attemptOutcomes).length > 0) return true
  if (entry.evictedAttempts && Object.keys(entry.evictedAttempts).length > 0) return true
  if (entry.evictedAttemptsOverflow === true) return true
  if (entry.legacyOutcomesEvicted === true) return true
  if (Array.isArray(entry.pinnedAttemptIds) && entry.pinnedAttemptIds.length > 0) return true
  if (entry.attemptOutcomesEvicted === true) return true
  return false
}

export function ledgerNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

export function extractStableEventId(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.eventId === 'string' && entry.eventId.trim()) return entry.eventId.trim()
  if (typeof entry.id === 'string' && entry.id.trim()) return entry.id.trim()
  if (typeof entry.seq === 'number' && Number.isSafeInteger(entry.seq) && entry.seq >= 0) {
    return `seq:${entry.seq}`
  }
  return null
}

export function stepDedupKey(sessionId, entry) {
  const sid = String(sessionId || '')
  if (entry && typeof entry === 'object') {
    if (typeof entry.eventId === 'string' && entry.eventId.trim()) {
      return JSON.stringify(['gid', sid, entry.eventId.trim()])
    }
    if (typeof entry.id === 'string' && entry.id.trim()) {
      return JSON.stringify(['gid', sid, entry.id.trim()])
    }
    if (typeof entry.seq === 'number' && Number.isSafeInteger(entry.seq) && entry.seq >= 0) {
      return JSON.stringify(['seq', sid, entry.seq])
    }
  }
  return JSON.stringify([
    'fb',
    sid,
    entry?.ts || 0,
    entry?.turn || 0,
    entry?.step || 0,
    entry?.provider || '',
    entry?.model || '',
    entry?.isAttempt ? 1 : 0,
  ])
}

export function stepIdentityKeys(sessionId, entry) {
  const sid = String(sessionId || '')
  const keys = []
  if (entry && typeof entry === 'object') {
    const gid = typeof entry.eventId === 'string' && entry.eventId.trim()
      ? entry.eventId.trim()
      : (typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : null)
    if (gid !== null) keys.push(JSON.stringify(['gid', sid, gid]))
    if (typeof entry.seq === 'number' && Number.isSafeInteger(entry.seq) && entry.seq >= 0) {
      keys.push(JSON.stringify(['seq', sid, entry.seq]))
    }
  }
  if (keys.length === 0) keys.push(stepDedupKey(sessionId, entry))
  return keys
}

export function areStepsCompatibleSameEvent(existing, incoming) {
  if (!existing || !incoming || typeof existing !== 'object' || typeof incoming !== 'object') return false
  const cleanStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const roleA = existing.role === 'planner' || existing.role === 'executor' || existing.role === 'reviewer' ? existing.role : 'single'
  const roleB = incoming.role === 'planner' || incoming.role === 'executor' || incoming.role === 'reviewer' ? incoming.role : 'single'
  if (roleA !== roleB) return false
  if ((ledgerNum(existing.turn) || 1) !== (ledgerNum(incoming.turn) || 1)) return false
  if ((ledgerNum(existing.step) || 1) !== (ledgerNum(incoming.step) || 1)) return false
  if (Boolean(existing.isAttempt) !== Boolean(incoming.isAttempt)) return false
  const uiA = ledgerNum(existing.uncachedInput)
  const uiB = ledgerNum(incoming.uncachedInput)
  const crA = ledgerNum(existing.cacheRead)
  const crB = ledgerNum(incoming.cacheRead)
  const cwA = ledgerNum(existing.cacheWrite)
  const cwB = ledgerNum(incoming.cacheWrite)
  const biA = ledgerNum(existing.billedInput ?? (uiA + crA + cwA))
  const biB = ledgerNum(incoming.billedInput ?? (uiB + crB + cwB))
  if (uiA !== uiB || crA !== crB || cwA !== cwB || biA !== biB) return false
  if (ledgerNum(existing.output) !== ledgerNum(incoming.output)) return false
  if (ledgerNum(existing.reasoningTokens) !== ledgerNum(incoming.reasoningTokens)) return false
  const seqA = typeof existing.seq === 'number' && Number.isSafeInteger(existing.seq) && existing.seq >= 0 ? existing.seq : null
  const seqB = typeof incoming.seq === 'number' && Number.isSafeInteger(incoming.seq) && incoming.seq >= 0 ? incoming.seq : null
  if (seqA !== null && seqB !== null && seqA !== seqB) return false
  for (const field of ['provider', 'model', 'eventId', 'reasoningEffort', 'requestId', 'retryOfRequestId', 'providerRequestId', 'providerTraceId', 'providerBillingId', 'admissionId', 'reservationId']) {
    const a = cleanStr(existing[field])
    const b = cleanStr(incoming[field])
    if (a !== null && b !== null && a !== b) return false
  }
  const idxA = typeof existing.attemptIndex === 'number' && Number.isSafeInteger(existing.attemptIndex) && existing.attemptIndex > 0 ? existing.attemptIndex : null
  const idxB = typeof incoming.attemptIndex === 'number' && Number.isSafeInteger(incoming.attemptIndex) && incoming.attemptIndex > 0 ? incoming.attemptIndex : null
  if (idxA !== null && idxB !== null && idxA !== idxB) return false
  return true
}

export function clearDisputedStepAttribution(step, incoming = null) {
  if (!step || typeof step !== 'object') return
  step.identityConflict = true
  const cleanStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  for (const field of ['eventId', 'admissionId', 'reservationId', 'attemptId', 'providerRequestId', 'providerTraceId', 'reasoningEffort']) {
    if (incoming && typeof incoming === 'object') {
      const a = cleanStr(step[field])
      const b = cleanStr(incoming[field])
      if (a !== b && (a !== null || b !== null)) {
        step[`${field}Conflict`] = true
      }
    }
    if (field in step) delete step[field]
  }
}

export function legacyStepDedupKey(sessionId, entry) {
  const eid = extractStableEventId(entry)
  if (eid !== null) {
    return `${sessionId}|eid:${eid}`
  }
  return `${sessionId}|${entry?.ts || 0}|${entry?.turn || 0}|${entry?.step || 0}|${entry?.provider || ''}|${entry?.model || ''}|${entry?.isAttempt ? 1 : 0}`
}

export function stepPayloadSignature(entry) {
  if (!entry || typeof entry !== 'object') return ''
  const uncachedInput = ledgerNum(entry.uncachedInput)
  const cacheRead = ledgerNum(entry.cacheRead)
  const cacheWrite = ledgerNum(entry.cacheWrite)
  const billedInput = ledgerNum(entry.billedInput ?? (uncachedInput + cacheRead + cacheWrite))
  return JSON.stringify([
    entry.role === 'planner' || entry.role === 'executor' || entry.role === 'reviewer' ? entry.role : 'single',
    String(entry.provider || ''),
    String(entry.model || ''),
    String(entry.reasoningEffort || '').trim(),
    ledgerNum(entry.turn) || 1,
    ledgerNum(entry.step) || 1,
    Boolean(entry.isAttempt),
    uncachedInput,
    cacheRead,
    cacheWrite,
    billedInput,
    ledgerNum(entry.output),
    ledgerNum(entry.reasoningTokens),
    typeof entry.requestId === 'string' && entry.requestId.trim() ? entry.requestId.trim() : null,
    typeof entry.retryOfRequestId === 'string' && entry.retryOfRequestId.trim() ? entry.retryOfRequestId.trim() : null,
    typeof entry.attemptIndex === 'number' && Number.isSafeInteger(entry.attemptIndex) && entry.attemptIndex > 0 ? entry.attemptIndex : null,
    typeof entry.providerRequestId === 'string' && entry.providerRequestId.trim() ? entry.providerRequestId.trim() : null,
    typeof entry.providerBillingId === 'string' && entry.providerBillingId.trim() ? entry.providerBillingId.trim() : null,
    typeof entry.admissionId === 'string' && entry.admissionId.trim() ? entry.admissionId.trim() : null,
    typeof entry.reservationId === 'string' && entry.reservationId.trim() ? entry.reservationId.trim() : null,
  ])
}

/**
 * Compare a stored signature against a candidate entry signature.
 * Supports exact match for current 20-element signatures and conservative
 * backward-compatibility with legacy Alpha.3 15-element signatures and
 * Beta.1 18-element signatures ONLY when the candidate does not carry newer fields.
 */
export function signaturesMatch(storedSig, candidateSig, candidateEntry = null) {
  if (typeof storedSig !== 'string' || typeof candidateSig !== 'string') return false
  if (storedSig === candidateSig) return true
  let oldArr
  let curArr
  try {
    oldArr = JSON.parse(storedSig)
    curArr = JSON.parse(candidateSig)
  } catch {
    return false
  }
  if (!Array.isArray(oldArr) || !Array.isArray(curArr)) return false
  if (oldArr.length === 15 && curArr.length === 20) {
    const hasNewEffort = curArr[3] !== ''
    const hasNewProvRid = curArr[16] !== null
    const hasNewProvBid = curArr[17] !== null
    const hasNewAdm = curArr[18] !== null
    const hasNewRes = curArr[19] !== null
    if (hasNewEffort || hasNewProvRid || hasNewProvBid || hasNewAdm || hasNewRes) return false
    const projected = [...curArr.slice(0, 3), ...curArr.slice(4, 16)]
    return JSON.stringify(oldArr) === JSON.stringify(projected)
  }
  if (oldArr.length === 18 && curArr.length === 20) {
    const hasNewAdm = curArr[18] !== null
    const hasNewRes = curArr[19] !== null
    if (hasNewAdm || hasNewRes) return false
    return JSON.stringify(oldArr) === JSON.stringify(curArr.slice(0, 18))
  }
  return false
}

export function isSignatureCompatibleReplay(storedSig, candidateSig, candidateEntry = null) {
  if (signaturesMatch(storedSig, candidateSig, candidateEntry)) return true
  let oldArr
  let curArr
  try {
    oldArr = JSON.parse(storedSig)
    curArr = JSON.parse(candidateSig)
  } catch {
    return false
  }
  if (!Array.isArray(oldArr) || !Array.isArray(curArr) || oldArr.length !== 20 || curArr.length !== 20) {
    return false
  }
  for (const idx of [0, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    if (oldArr[idx] !== curArr[idx]) return false
  }
  for (const idx of [1, 2, 3]) {
    if (oldArr[idx] !== '' && curArr[idx] !== '' && oldArr[idx] !== curArr[idx]) return false
  }
  for (const idx of [13, 14, 15, 16, 17, 18, 19]) {
    if (oldArr[idx] !== null && curArr[idx] !== null && oldArr[idx] !== curArr[idx]) return false
  }
  return true
}

/**
 * Compute a bucket band aligned to both canonical long-context tier thresholds,
 * any dynamically supplied runtime/override thresholds, and 4K-token sub-bands.
 */
export function billedInputBand(billedInput, extraThresholds = []) {
  const bi = ledgerNum(billedInput)
  const thresholds = new Set(TIER_BANDS)
  if (Array.isArray(extraThresholds)) {
    for (const t of extraThresholds) {
      if (typeof t === 'number' && Number.isFinite(t) && t >= 0) {
        thresholds.add(t + 1)
      }
    }
  }
  let tierBase = 0
  for (const t of thresholds) {
    if (bi >= t && t > tierBase) tierBase = t
  }
  const fine = Math.floor(bi / FINE_BAND_SIZE) * FINE_BAND_SIZE
  return Math.max(tierBase, fine)
}

export function foldStepIntoBuckets(buckets, step, extraThresholds = [], explicitBand = null) {
  if (!buckets || !step || typeof step !== 'object') return
  const role = step.role === 'planner' || step.role === 'executor' || step.role === 'reviewer' ? step.role : 'single'
  const provider = String(step.provider || '').trim()
  const model = String(step.model || '').trim()
  const isAttempt = Boolean(step.isAttempt)
  const bi = ledgerNum(step.billedInput ?? (ledgerNum(step.uncachedInput) + ledgerNum(step.cacheRead) + ledgerNum(step.cacheWrite)))
  const minBi = typeof step.minBilledInput === 'number' && Number.isFinite(step.minBilledInput) ? step.minBilledInput : bi
  const maxBi = typeof step.maxBilledInput === 'number' && Number.isFinite(step.maxBilledInput) ? step.maxBilledInput : bi
  const band = typeof explicitBand === 'number' && Number.isFinite(explicitBand)
    ? explicitBand
    : (typeof step.band === 'number' && Number.isFinite(step.band)
      ? step.band
      : billedInputBand(bi, extraThresholds))
  const key = `${role}|${provider}|${model}|${isAttempt ? 'a' : 's'}|${band}`
  if (!Object.hasOwn(buckets, key)) {
    buckets[key] = {
      role,
      provider,
      model,
      band,
      ...(isAttempt ? { isAttempt: true } : {}),
      billedInput: band,
      minBilledInput: minBi,
      maxBilledInput: maxBi,
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoningTokens: 0,
      total: 0,
      durationMs: 0,
      stepCount: 0,
      attemptCount: 0,
      retryAttemptCount: 0,
    }
  }
  const b = buckets[key]
  b.minBilledInput = Math.min(b.minBilledInput, minBi)
  b.maxBilledInput = Math.max(b.maxBilledInput, maxBi)
  b.billedInput = b.maxBilledInput
  b.uncachedInput += ledgerNum(step.uncachedInput)
  b.cacheRead += ledgerNum(step.cacheRead)
  b.cacheWrite += ledgerNum(step.cacheWrite)
  b.output += ledgerNum(step.output)
  b.reasoningTokens += ledgerNum(step.reasoningTokens)
  b.total += ledgerNum(step.total) || (ledgerNum(step.uncachedInput) + ledgerNum(step.cacheRead) + ledgerNum(step.cacheWrite) + ledgerNum(step.output))
  b.durationMs += ledgerNum(step.durationMs)
  if (typeof step.attemptCount === 'number' && step.attemptCount > 0) {
    b.stepCount += ledgerNum(step.stepCount)
    b.attemptCount += ledgerNum(step.attemptCount)
    b.retryAttemptCount += ledgerNum(step.retryAttemptCount)
  } else if (isAttempt) {
    b.retryAttemptCount += 1
    b.attemptCount += 1
  } else {
    b.stepCount += ledgerNum(step.stepCount) || 1
    b.attemptCount += 1
  }
}

export function mergeBucketsInto(target, source, extraThresholds = []) {
  if (!target || !source || typeof source !== 'object') return
  for (const [k, b] of Object.entries(source)) {
    if (!b || typeof b !== 'object') continue
    let explicitBand = null
    if (typeof b.band === 'number' && Number.isFinite(b.band)) {
      explicitBand = b.band
    } else {
      const parts = k.split('|')
      const last = Number(parts[parts.length - 1])
      if (Number.isFinite(last)) explicitBand = last
    }
    foldStepIntoBuckets(target, b, extraThresholds, explicitBand)
  }
}

export function recordFoldedWalKey(rec, key, signature = null) {
  if (!rec || !key) return
  if (!Array.isArray(rec.foldedWalKeys)) rec.foldedWalKeys = []
  if (!rec.foldedWalKeys.includes(key)) {
    rec.foldedWalKeys.push(key)
    if (rec.foldedWalKeys.length > MAX_FOLDED_WAL_KEYS) {
      const removed = rec.foldedWalKeys.splice(0, rec.foldedWalKeys.length - MAX_FOLDED_WAL_KEYS)
      if (rec.foldedWalSignatures && typeof rec.foldedWalSignatures === 'object') {
        for (const oldKey of removed) delete rec.foldedWalSignatures[oldKey]
      }
    }
  }
  if (typeof signature === 'string' && signature) {
    if (!rec.foldedWalSignatures || typeof rec.foldedWalSignatures !== 'object') {
      rec.foldedWalSignatures = Object.create(null)
    }
    rec.foldedWalSignatures[key] = signature
  }
}

/**
 * Mark exact-size records (`steps.length === maxSteps`) with `prunedStepCount: 0`
 * so reloading a fresh 1,000-step session is NEVER mistaken for a legacy truncated ledger.
 * Records with `< maxSteps` remain untouched (preserving v1 wire format).
 */
export function recordFoldedEventIdOnContainer(container, step) {
  if (!container || !step || typeof step !== 'object' || !Number.isSafeInteger(step.seq) || step.seq < 0) return
  const eid = typeof step.eventId === 'string' && step.eventId.trim() ? step.eventId.trim() : null
  if (!eid) return
  if (!container.foldedEventIds || typeof container.foldedEventIds !== 'object') {
    container.foldedEventIds = Object.create(null)
  }
  const key = String(step.seq)
  if (Object.hasOwn(container.foldedEventIds, key)) {
    if (container.foldedEventIds[key] !== eid) container.foldedEventIds[key] = '__conflict__'
    return
  }
  container.foldedEventIds[key] = eid
  const keys = Object.keys(container.foldedEventIds)
  if (keys.length > MAX_FOLDED_WAL_KEYS) {
    const excess = keys.length - MAX_FOLDED_WAL_KEYS
    for (let i = 0; i < excess; i += 1) {
      delete container.foldedEventIds[keys[i]]
    }
  }
}

export function foldOverflowSteps(rec, maxSteps, { sessionId = '', extraThresholds = [] } = {}) {
  if (!rec || !Array.isArray(rec.steps)) return
  if (rec.steps.length === maxSteps && !rec.cumulativeIncomplete && rec.prunedStepCount === undefined) {
    rec.prunedStepCount = 0
  }
  if (rec.steps.length <= maxSteps) return
  if (!rec.prunedBuckets || typeof rec.prunedBuckets !== 'object') rec.prunedBuckets = Object.create(null)
  const overflow = rec.steps.splice(0, rec.steps.length - maxSteps)
  for (const s of overflow) {
    recordStepSettlementOnContainer(rec, s)
    recordFoldedEventIdOnContainer(rec, s)
    foldStepIntoBuckets(rec.prunedBuckets, s, extraThresholds)
    rec.prunedStepCount = ledgerNum(rec.prunedStepCount) + 1
    if (sessionId) {
      const sig = stepPayloadSignature(s)
      for (const dk of stepIdentityKeys(sessionId, s)) {
        recordFoldedWalKey(rec, dk, sig)
      }
    }
  }
}

export function bucketEntriesToSteps(buckets) {
  if (!buckets || typeof buckets !== 'object') return []
  const out = []
  for (const b of Object.values(buckets)) {
    if (!b || typeof b !== 'object') continue
    const uncachedInput = ledgerNum(b.uncachedInput)
    const cacheRead = ledgerNum(b.cacheRead)
    const cacheWrite = ledgerNum(b.cacheWrite)
    const output = ledgerNum(b.output)
    const stepCount = ledgerNum(b.stepCount)
    const attemptCount = ledgerNum(b.attemptCount) || stepCount || (b.isAttempt ? 1 : 0)
    const retryAttemptCount = ledgerNum(b.retryAttemptCount) || (b.isAttempt ? attemptCount : 0)
    out.push({
      role: b.role || 'single',
      provider: b.provider || '',
      model: b.model || '',
      ...(b.isAttempt ? { isAttempt: true } : {}),
      billedInput: uncachedInput + cacheRead + cacheWrite,
      ...(typeof b.minBilledInput === 'number' ? { minBilledInput: b.minBilledInput } : {}),
      ...(typeof b.maxBilledInput === 'number' ? { maxBilledInput: b.maxBilledInput } : {}),
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      reasoningTokens: ledgerNum(b.reasoningTokens),
      total: ledgerNum(b.total) || (uncachedInput + cacheRead + cacheWrite + output),
      durationMs: ledgerNum(b.durationMs),
      stepCount,
      attemptCount,
      retryAttemptCount,
      isBucket: true,
    })
  }
  return out
}

/**
 * Archive evicted session entries strictly under their own `archivedLedgers[k]`
 * key (never merging into parent buckets), so a Worker resumed later with the
 * same ID accurately adds only its new spend without double-counting or dropping spend.
 */
export function pruneTelemetrySessions(data, { maxSessions, maxArchivedLedgers, protectedSessionId = null, summaryCache = null, extraThresholds = [] }) {
  const keys = Object.keys(data.sessions)
  if (keys.length <= maxSessions) return
  if (!data.archivedLedgers) data.archivedLedgers = Object.create(null)
  const candidates = protectedSessionId ? keys.filter((k) => k !== protectedSessionId) : keys
  candidates.sort((a, b) => (data.sessions[a]?.updatedAt || 0) - (data.sessions[b]?.updatedAt || 0))
  const drop = keys.length - maxSessions
  for (let i = 0; i < drop && i < candidates.length; i += 1) {
    const k = candidates[i]
    const evicted = data.sessions[k]
    if (evicted) {
      const ledgerBuckets = Object.create(null)
      const postLegacyBuckets = Object.create(null)
      const prevArch = Object.hasOwn(data.archivedLedgers, k) ? data.archivedLedgers[k] : null
      const parentId = evicted.parentSessionId || prevArch?.parentSessionId || ''
      const parentFolded = Boolean(
        parentId
        && ((data.sessions?.[parentId]?.foldedChildIds || []).includes(k)
          || (data.archivedLedgers?.[parentId]?.foldedChildIds || []).includes(k)),
      )
      if (evicted.prunedBuckets) {
        mergeBucketsInto(ledgerBuckets, evicted.prunedBuckets, extraThresholds)
        if (parentFolded) mergeBucketsInto(postLegacyBuckets, evicted.prunedBuckets, extraThresholds)
      }
      let prunedStepCount = ledgerNum(evicted.prunedStepCount)
      const foldedWalKeys = Array.isArray(evicted.foldedWalKeys) ? evicted.foldedWalKeys.slice() : []
      const foldedWalSignatures = Object.create(null)
      if (evicted.foldedWalSignatures && typeof evicted.foldedWalSignatures === 'object') {
        Object.assign(foldedWalSignatures, evicted.foldedWalSignatures)
      }
      for (const s of (evicted.steps || [])) {
        foldStepIntoBuckets(ledgerBuckets, s, extraThresholds)
        if (parentFolded) foldStepIntoBuckets(postLegacyBuckets, s, extraThresholds)
        prunedStepCount += 1
        const sig = stepPayloadSignature(s)
        for (const dk of stepIdentityKeys(k, s)) {
          if (!foldedWalKeys.includes(dk)) foldedWalKeys.push(dk)
          foldedWalSignatures[dk] = sig
        }
      }
      const foldedChildIds = Array.isArray(evicted.foldedChildIds) ? evicted.foldedChildIds.slice() : []
      if (prevArch) {
        if (prevArch.prunedBuckets) mergeBucketsInto(ledgerBuckets, prevArch.prunedBuckets, extraThresholds)
        if (prevArch.postLegacyBuckets) mergeBucketsInto(postLegacyBuckets, prevArch.postLegacyBuckets, extraThresholds)
        prunedStepCount += ledgerNum(prevArch.prunedStepCount)
        for (const cid of prevArch.foldedChildIds || []) {
          if (!foldedChildIds.includes(cid)) foldedChildIds.push(cid)
        }
        for (const fk of prevArch.foldedWalKeys || []) {
          if (!foldedWalKeys.includes(fk)) foldedWalKeys.push(fk)
        }
        if (prevArch.foldedWalSignatures && typeof prevArch.foldedWalSignatures === 'object') {
          for (const [fk, sig] of Object.entries(prevArch.foldedWalSignatures)) {
            if (!Object.hasOwn(foldedWalSignatures, fk)) foldedWalSignatures[fk] = sig
          }
        }
      }
      const trimmedWalKeys = foldedWalKeys.length > MAX_FOLDED_WAL_KEYS
        ? foldedWalKeys.slice(-MAX_FOLDED_WAL_KEYS)
        : foldedWalKeys
      const trimmedWalSignatures = Object.create(null)
      for (const fk of trimmedWalKeys) {
        if (Object.hasOwn(foldedWalSignatures, fk)) trimmedWalSignatures[fk] = foldedWalSignatures[fk]
      }
      const prevRet = data.retainedSettlements && Object.hasOwn(data.retainedSettlements, k)
        ? data.retainedSettlements[k]
        : null
      const archHolder = {
        linkedSteps: Object.create(null),
        linkedStepsEvicted: Boolean(prevRet?.linkedStepsEvicted || prevArch?.linkedStepsEvicted || evicted.linkedStepsEvicted),
      }
      mergeLinkedStepsMap(archHolder, prevRet?.linkedSteps)
      mergeLinkedStepsMap(archHolder, prevArch?.linkedSteps)
      mergeLinkedStepsMap(archHolder, evicted.linkedSteps)
      for (const s of (evicted.steps || [])) {
        recordStepSettlementOnContainer(archHolder, s)
      }
      const archivedOutcomes = mergeOutcomeMaps([
        prevRet?.attemptOutcomes,
        prevArch?.attemptOutcomes,
        evicted.attemptOutcomes,
      ])
      const archivedEvictedMap = mergeEvictedAttemptMaps([
        prevRet?.evictedAttempts,
        prevArch?.evictedAttempts,
        evicted.evictedAttempts,
      ])
      crossCheckOutcomesAgainstEvicted(archivedOutcomes, archivedEvictedMap)
      const archivedEvictedOverflow = Boolean(
        prevRet?.evictedAttemptsOverflow || prevArch?.evictedAttemptsOverflow || evicted.evictedAttemptsOverflow,
      )
      const archivedPinned = mergePinnedLists([
        prevRet?.pinnedAttemptIds,
        prevArch?.pinnedAttemptIds,
        evicted.pinnedAttemptIds,
      ], 5000)
      const archivedOutcomesEvicted = Boolean(
        prevRet?.attemptOutcomesEvicted || prevArch?.attemptOutcomesEvicted || evicted.attemptOutcomesEvicted,
      )
      const archivedLegacyOutcomesEvicted = Boolean(
        prevRet?.legacyOutcomesEvicted || prevArch?.legacyOutcomesEvicted || evicted.legacyOutcomesEvicted,
      )
      const archivedFoldedEventIds = Object.create(null)
      for (const src of [prevArch?.foldedEventIds, evicted.foldedEventIds]) {
        if (!src || typeof src !== 'object') continue
        for (const [sk, ev] of Object.entries(src)) {
          if (!SEQ_KEY_RE.test(sk) || typeof ev !== 'string' || !ev) continue
          if (Object.hasOwn(archivedFoldedEventIds, sk) && archivedFoldedEventIds[sk] !== ev) {
            archivedFoldedEventIds[sk] = '__conflict__'
          } else {
            archivedFoldedEventIds[sk] = ev
          }
        }
      }
      for (const s of (evicted.steps || [])) {
        recordFoldedEventIdOnContainer({ foldedEventIds: archivedFoldedEventIds }, s)
      }
      data.archivedLedgers[k] = {
        updatedAt: ledgerNum(evicted.updatedAt) || Date.now(),
        prunedBuckets: ledgerBuckets,
        ...(Object.keys(postLegacyBuckets).length > 0 ? { postLegacyBuckets } : {}),
        prunedStepCount,
        ...(trimmedWalKeys.length > 0 ? { foldedWalKeys: trimmedWalKeys } : {}),
        ...(Object.keys(trimmedWalSignatures).length > 0 ? { foldedWalSignatures: trimmedWalSignatures } : {}),
        ...(Object.keys(archivedFoldedEventIds).length > 0 ? { foldedEventIds: archivedFoldedEventIds } : {}),
        ...(Object.keys(archHolder.linkedSteps).length > 0 ? { linkedSteps: archHolder.linkedSteps } : {}),
        ...(archHolder.linkedStepsEvicted ? { linkedStepsEvicted: true } : {}),
        ...(Object.keys(archivedOutcomes).length > 0 ? { attemptOutcomes: archivedOutcomes } : {}),
        ...(Object.keys(archivedEvictedMap).length > 0 ? { evictedAttempts: archivedEvictedMap } : {}),
        ...(archivedEvictedOverflow ? { evictedAttemptsOverflow: true } : {}),
        ...(archivedLegacyOutcomesEvicted ? { legacyOutcomesEvicted: true } : {}),
        ...(archivedPinned.length > 0 ? { pinnedAttemptIds: archivedPinned } : {}),
        ...(archivedOutcomesEvicted ? { attemptOutcomesEvicted: true } : {}),
        ...(foldedChildIds.length > 0 ? { foldedChildIds } : {}),
        ...(parentId ? { parentSessionId: parentId } : {}),
        ...((evicted.cumulativeIncomplete || prevArch?.cumulativeIncomplete) ? { cumulativeIncomplete: true } : {}),
      }
      if (prevRet && data.retainedSettlements) {
        delete data.retainedSettlements[k]
        if (Object.keys(data.retainedSettlements).length === 0) delete data.retainedSettlements
      }
    }
    delete data.sessions[k]
    summaryCache?.delete?.(k)
  }

  const archKeys = Object.keys(data.archivedLedgers)
  if (archKeys.length > maxArchivedLedgers) {
    archKeys.sort((a, b) => (data.archivedLedgers[a]?.updatedAt || 0) - (data.archivedLedgers[b]?.updatedAt || 0))
    for (let i = 0; i < archKeys.length - maxArchivedLedgers; i += 1) {
      const oldKey = archKeys[i]
      const oldEntry = data.archivedLedgers[oldKey]
      const pid = oldEntry?.parentSessionId
      if (pid && Object.hasOwn(data.sessions, pid)) {
        data.sessions[pid].cumulativeIncomplete = true
      } else if (pid && Object.hasOwn(data.archivedLedgers, pid)) {
        data.archivedLedgers[pid].cumulativeIncomplete = true
      }
      if (hasSettlementEvidence(oldEntry)) {
        if (Object.hasOwn(data.sessions, oldKey)) {
          const live = data.sessions[oldKey]
          if (oldEntry.linkedStepsEvicted) live.linkedStepsEvicted = true
          mergeLinkedStepsMap(live, oldEntry.linkedSteps)
          const livePinned = mergePinnedLists([oldEntry.pinnedAttemptIds, live.pinnedAttemptIds], 5000)
          if (livePinned.length > 0) live.pinnedAttemptIds = livePinned
          const mergedEvicted = mergeEvictedAttemptMaps([oldEntry.evictedAttempts, live.evictedAttempts])
          const mergedEvictedHolder = {
            evictedAttempts: mergedEvicted,
            evictedAttemptsOverflow: Boolean(oldEntry.evictedAttemptsOverflow || live.evictedAttemptsOverflow),
          }
          const mergedOutcomes = mergeOutcomeMaps([oldEntry.attemptOutcomes, live.attemptOutcomes])
          crossCheckOutcomesAgainstEvicted(mergedOutcomes, mergedEvictedHolder.evictedAttempts)
          let evictedDuringMerge = Boolean(oldEntry.attemptOutcomesEvicted || live.attemptOutcomesEvicted)
          const outKeys = Object.keys(mergedOutcomes)
          if (outKeys.length > 5000) {
            const pinnedSet = new Set(livePinned)
            const linkedSeqs = new Set()
            for (const s of (live.steps || [])) {
              if (s && typeof s.admissionId === 'string' && s.admissionId) linkedSeqs.add(s.seq)
            }
            if (live.linkedSteps && typeof live.linkedSteps === 'object') {
              for (const [sk, lv] of Object.entries(live.linkedSteps)) {
                if (lv && !lv.conflict && lv.admissionId) linkedSeqs.add(Number(sk))
              }
            }
            const p1 = []
            const p2 = []
            const p3 = []
            const p4 = []
            for (const aid of outKeys) {
              const o = mergedOutcomes[aid]
              if (o.kind === 'conflict' || pinnedSet.has(aid)) p1.push(aid)
              else if (o.kind === 'abandoned') p2.push(aid)
              else if (o.kind === 'committed' && !linkedSeqs.has(o.seq)) p3.push(aid)
              else p4.push(aid)
            }
            const nextOutcomes = Object.create(null)
            let rem = 5000
            for (const tier of [p1, p2, p3, p4]) {
              if (rem <= 0) break
              const take = tier.slice(-rem)
              for (const aid of take) nextOutcomes[aid] = mergedOutcomes[aid]
              rem -= take.length
            }
            for (const aid of outKeys) {
              if (!Object.hasOwn(nextOutcomes, aid)) {
                recordEvictedAttemptOnContainer(mergedEvictedHolder, aid, mergedOutcomes[aid])
                evictedDuringMerge = true
              }
            }
            live.attemptOutcomes = nextOutcomes
          } else if (outKeys.length > 0) {
            live.attemptOutcomes = mergedOutcomes
          }
          if (Object.keys(mergedEvictedHolder.evictedAttempts).length > 0) {
            capEvictedAttemptsOnContainer(mergedEvictedHolder)
            live.evictedAttempts = mergedEvictedHolder.evictedAttempts
          }
          if (mergedEvictedHolder.evictedAttemptsOverflow) live.evictedAttemptsOverflow = true
          if (oldEntry.legacyOutcomesEvicted) live.legacyOutcomesEvicted = true
          if (evictedDuringMerge) live.attemptOutcomesEvicted = true
        } else {
          if (!data.retainedSettlements) data.retainedSettlements = Object.create(null)
          const prevRet = Object.hasOwn(data.retainedSettlements, oldKey) ? data.retainedSettlements[oldKey] : null
          const retHolder = {
            linkedSteps: Object.create(null),
            linkedStepsEvicted: Boolean(prevRet?.linkedStepsEvicted || oldEntry.linkedStepsEvicted),
          }
          mergeLinkedStepsMap(retHolder, prevRet?.linkedSteps)
          mergeLinkedStepsMap(retHolder, oldEntry.linkedSteps)
          const retPinned = mergePinnedLists([prevRet?.pinnedAttemptIds, oldEntry.pinnedAttemptIds], 5000)
          const pinnedSet = new Set(retPinned)
          const retEvictedHolder = {
            evictedAttempts: mergeEvictedAttemptMaps([prevRet?.evictedAttempts, oldEntry.evictedAttempts]),
            evictedAttemptsOverflow: Boolean(prevRet?.evictedAttemptsOverflow || oldEntry.evictedAttemptsOverflow),
          }
          const allOutcomes = mergeOutcomeMaps([prevRet?.attemptOutcomes, oldEntry.attemptOutcomes])
          crossCheckOutcomesAgainstEvicted(allOutcomes, retEvictedHolder.evictedAttempts)
          let retEvicted = Boolean(prevRet?.attemptOutcomesEvicted || oldEntry.attemptOutcomesEvicted)
          const compactOutcomes = Object.create(null)
          const committedKeys = []
          for (const [aid, o] of Object.entries(allOutcomes)) {
            if (o.kind === 'abandoned' || o.kind === 'conflict' || pinnedSet.has(aid)) {
              compactOutcomes[aid] = o
            } else {
              committedKeys.push(aid)
            }
          }
          if (committedKeys.length > MAX_RETAINED_COMMITTED_OUTCOMES) {
            retEvicted = true
            const keepStart = committedKeys.length - MAX_RETAINED_COMMITTED_OUTCOMES
            for (let j = 0; j < keepStart; j += 1) {
              const droppedAid = committedKeys[j]
              recordEvictedAttemptOnContainer(retEvictedHolder, droppedAid, allOutcomes[droppedAid])
            }
            for (const aid of committedKeys.slice(keepStart)) {
              compactOutcomes[aid] = allOutcomes[aid]
            }
          } else {
            for (const aid of committedKeys) compactOutcomes[aid] = allOutcomes[aid]
          }
          capEvictedAttemptsOnContainer(retEvictedHolder)
          data.retainedSettlements[oldKey] = {
            updatedAt: Math.max(ledgerNum(prevRet?.updatedAt), ledgerNum(oldEntry.updatedAt)) || Date.now(),
            ...(Object.keys(retHolder.linkedSteps).length > 0 ? { linkedSteps: retHolder.linkedSteps } : {}),
            ...(retHolder.linkedStepsEvicted ? { linkedStepsEvicted: true } : {}),
            ...(Object.keys(compactOutcomes).length > 0 ? { attemptOutcomes: compactOutcomes } : {}),
            ...(Object.keys(retEvictedHolder.evictedAttempts).length > 0 ? { evictedAttempts: retEvictedHolder.evictedAttempts } : {}),
            ...(retEvictedHolder.evictedAttemptsOverflow ? { evictedAttemptsOverflow: true } : {}),
            ...((prevRet?.legacyOutcomesEvicted || oldEntry.legacyOutcomesEvicted) ? { legacyOutcomesEvicted: true } : {}),
            ...(retPinned.length > 0 ? { pinnedAttemptIds: retPinned } : {}),
            ...(retEvicted ? { attemptOutcomesEvicted: true } : {}),
          }
        }
      }
      if (!Array.isArray(data.archivedEvictedIds)) data.archivedEvictedIds = []
      if (!data.archivedEvictedIds.includes(oldKey)) {
        data.archivedEvictedIds.push(oldKey)
      }
      delete data.archivedLedgers[oldKey]
    }
  }
  if (data.retainedSettlements) {
    const retKeys = Object.keys(data.retainedSettlements)
    if (retKeys.length > MAX_RETAINED_SETTLEMENT_SESSIONS) {
      retKeys.sort((a, b) => (data.retainedSettlements[a]?.updatedAt || 0) - (data.retainedSettlements[b]?.updatedAt || 0))
      for (let i = 0; i < retKeys.length - MAX_RETAINED_SETTLEMENT_SESSIONS; i += 1) {
        const oldRetKey = retKeys[i]
        if (!Array.isArray(data.retainedEvictedIds)) data.retainedEvictedIds = []
        if (!data.retainedEvictedIds.includes(oldRetKey)) {
          data.retainedEvictedIds.push(oldRetKey)
        }
        delete data.retainedSettlements[oldRetKey]
      }
    }
  }
}

/**
 * Collect cumulative usage entries (active + pruned + archived) for a session
 * and its children, preserving per-caller permission visibility across archiving
 * unless `enforceFullTree: true` is passed for budget enforcement.
 */
export function collectCumulativeUsage(data, sessionId, { isValidSessionId, canAccessSession = () => true, enforceFullTree = false } = {}) {
  if (!isValidSessionId(sessionId)) {
    return { incomplete: false, entries: [], childCount: 0, prunedStepCount: 0 }
  }
  if (!enforceFullTree && (typeof canAccessSession !== 'function' || canAccessSession(sessionId) !== true)) {
    return { incomplete: false, entries: [], childCount: 0, prunedStepCount: 0 }
  }

  const entries = []
  let incomplete = false
  let prunedStepCount = 0
  const legacyFolded = new Set()
  const childIds = new Set()

  const rec = data?.sessions && Object.hasOwn(data.sessions, sessionId) ? data.sessions[sessionId] : null
  const arch = data?.archivedLedgers && Object.hasOwn(data.archivedLedgers, sessionId) ? data.archivedLedgers[sessionId] : null
  if (Array.isArray(data?.archivedEvictedIds) && data.archivedEvictedIds.includes(sessionId)) {
    incomplete = true
  }

  if (rec) {
    if (rec.cumulativeIncomplete) incomplete = true
    prunedStepCount += ledgerNum(rec.prunedStepCount)
    for (const cid of rec.foldedChildIds || []) legacyFolded.add(cid)
    if (rec.prunedBuckets) entries.push(...bucketEntriesToSteps(rec.prunedBuckets))
    entries.push(...(rec.steps || []))
  }
  if (arch) {
    if (arch.cumulativeIncomplete) incomplete = true
    prunedStepCount += ledgerNum(arch.prunedStepCount)
    for (const cid of arch.foldedChildIds || []) legacyFolded.add(cid)
    if (arch.prunedBuckets) entries.push(...bucketEntriesToSteps(arch.prunedBuckets))
  }

  const allChildCandidates = new Set([
    ...Object.keys(data?.sessions || {}),
    ...Object.keys(data?.archivedLedgers || {}),
  ])
  for (const cid of allChildCandidates) {
    if (cid === sessionId) continue
    const crec = data?.sessions && Object.hasOwn(data.sessions, cid) ? data.sessions[cid] : null
    const carec = data?.archivedLedgers && Object.hasOwn(data.archivedLedgers, cid) ? data.archivedLedgers[cid] : null
    const parentId = crec?.parentSessionId || carec?.parentSessionId
    if (parentId !== sessionId) continue
    if (!enforceFullTree && (typeof canAccessSession !== 'function' || canAccessSession(cid) !== true)) continue
    childIds.add(cid)
    // Skip archived legacy buckets ONLY if a v1.1.3 snapshot already folded this child ID into parent,
    // while still counting post-legacy deltas written after the upgrade.
    if (carec) {
      if (!legacyFolded.has(cid)) {
        if (carec.cumulativeIncomplete) incomplete = true
        prunedStepCount += ledgerNum(carec.prunedStepCount)
        if (carec.prunedBuckets) entries.push(...bucketEntriesToSteps(carec.prunedBuckets))
      } else if (carec.postLegacyBuckets) {
        entries.push(...bucketEntriesToSteps(carec.postLegacyBuckets))
      }
    }
    if (crec) {
      if (crec.cumulativeIncomplete) incomplete = true
      prunedStepCount += ledgerNum(crec.prunedStepCount)
      if (crec.prunedBuckets) entries.push(...bucketEntriesToSteps(crec.prunedBuckets))
      entries.push(...(crec.steps || []))
    }
  }

  return { incomplete, entries, childCount: childIds.size, prunedStepCount }
}
