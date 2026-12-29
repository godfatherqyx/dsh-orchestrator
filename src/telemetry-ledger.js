// Cumulative telemetry ledger helpers extracted from src/telemetry.js.
// Keeps pruned spend exact across tier boundaries, avoids child-archive double
// counting on resumed Workers, and deduplicates WAL replays across prunedBuckets.

export const TIER_BANDS = [0, 128001, 200001, 272001, 500001, 1000001]
export const FINE_BAND_SIZE = 4096
export const MAX_FOLDED_WAL_KEYS = 500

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
  if (String(existing.provider || '') !== String(incoming.provider || '')) return false
  if (String(existing.model || '') !== String(incoming.model || '')) return false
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
  for (const field of ['eventId', 'reasoningEffort', 'requestId', 'retryOfRequestId', 'providerRequestId', 'providerTraceId', 'providerBillingId', 'admissionId', 'reservationId']) {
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
  for (const field of ['eventId', 'admissionId', 'reservationId', 'providerRequestId', 'providerTraceId', 'reasoningEffort']) {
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
export function foldOverflowSteps(rec, maxSteps, { sessionId = '', extraThresholds = [] } = {}) {
  if (!rec || !Array.isArray(rec.steps)) return
  if (rec.steps.length === maxSteps && !rec.cumulativeIncomplete && rec.prunedStepCount === undefined) {
    rec.prunedStepCount = 0
  }
  if (rec.steps.length <= maxSteps) return
  if (!rec.prunedBuckets || typeof rec.prunedBuckets !== 'object') rec.prunedBuckets = Object.create(null)
  const overflow = rec.steps.splice(0, rec.steps.length - maxSteps)
  for (const s of overflow) {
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
      const archivedOutcomes = Object.create(null)
      const mergeOutcomeMap = (src) => {
        if (!src || typeof src !== 'object' || Array.isArray(src)) return
        for (const [aid, out] of Object.entries(src)) {
          if (!aid || aid === '__proto__' || aid === 'constructor' || aid === 'prototype') continue
          if (!out || typeof out !== 'object') continue
          const prev = archivedOutcomes[aid]
          if (!prev) {
            if (out.kind === 'abandoned' || out.kind === 'conflict') {
              archivedOutcomes[aid] = { kind: out.kind }
            } else if (out.kind === 'committed' && Number.isSafeInteger(out.seq) && out.seq >= 0) {
              archivedOutcomes[aid] = { kind: 'committed', seq: out.seq }
            }
          } else if (prev.kind === 'conflict') {
            continue
          } else if (prev.kind !== out.kind || (prev.kind === 'committed' && prev.seq !== out.seq)) {
            archivedOutcomes[aid] = { kind: 'conflict' }
          }
        }
      }
      mergeOutcomeMap(prevArch?.attemptOutcomes)
      mergeOutcomeMap(evicted.attemptOutcomes)
      const pinnedSet = new Set()
      for (const srcList of [prevArch?.pinnedAttemptIds, evicted.pinnedAttemptIds]) {
        if (!Array.isArray(srcList)) continue
        for (const id of srcList) {
          if (typeof id === 'string' && id.length > 0 && id.length <= 200) pinnedSet.add(id)
        }
      }
      const archivedPinned = [...pinnedSet].slice(-5000)
      const archivedOutcomesEvicted = Boolean(prevArch?.attemptOutcomesEvicted || evicted.attemptOutcomesEvicted)
      data.archivedLedgers[k] = {
        updatedAt: ledgerNum(evicted.updatedAt) || Date.now(),
        prunedBuckets: ledgerBuckets,
        ...(Object.keys(postLegacyBuckets).length > 0 ? { postLegacyBuckets } : {}),
        prunedStepCount,
        ...(trimmedWalKeys.length > 0 ? { foldedWalKeys: trimmedWalKeys } : {}),
        ...(Object.keys(trimmedWalSignatures).length > 0 ? { foldedWalSignatures: trimmedWalSignatures } : {}),
        ...(Object.keys(archivedOutcomes).length > 0 ? { attemptOutcomes: archivedOutcomes } : {}),
        ...(archivedPinned.length > 0 ? { pinnedAttemptIds: archivedPinned } : {}),
        ...(archivedOutcomesEvicted ? { attemptOutcomesEvicted: true } : {}),
        ...(foldedChildIds.length > 0 ? { foldedChildIds } : {}),
        ...(parentId ? { parentSessionId: parentId } : {}),
        ...((evicted.cumulativeIncomplete || prevArch?.cumulativeIncomplete) ? { cumulativeIncomplete: true } : {}),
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
      if (!Array.isArray(data.archivedEvictedIds)) data.archivedEvictedIds = []
      if (!data.archivedEvictedIds.includes(oldKey)) {
        data.archivedEvictedIds.push(oldKey)
      }
      delete data.archivedLedgers[oldKey]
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
