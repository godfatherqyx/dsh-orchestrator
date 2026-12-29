import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

const HEX64 = /^[0-9a-f]{64}$/

function cleanStr(v, max = 200) {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s && s.length <= max ? s : null
}

function validateOptionalStr(v, max = 200) {
  if (v === undefined || v === null) return { valid: true, value: null }
  if (typeof v !== 'string') return { valid: false, value: null }
  const s = v.trim()
  return s.length > 0 && s.length <= max
    ? { valid: true, value: s }
    : { valid: false, value: null }
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return null
  const pick = (a, b) => {
    const raw = Object.hasOwn(u, a) ? u[a] : (Object.hasOwn(u, b) ? u[b] : undefined)
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null
  }
  const inputTokens = pick('inputTokens', 'uncachedInput')
  const cacheReadTokens = pick('cacheReadTokens', 'cacheRead')
  const cacheWriteTokens = pick('cacheWriteTokens', 'cacheWrite')
  const outputTokens = pick('outputTokens', 'output')
  if (inputTokens === null && cacheReadTokens === null && cacheWriteTokens === null && outputTokens === null) {
    return null
  }
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }
}

/**
 * Append-only, out-of-band receipt ledger binding B-side stream admissions
 * to explicit adapter transport attempts, close coverage manifests, and
 * committed `(sessionId, seq)` events without mutating frozen host requests.
 */
export class AdmissionReceiptLedger {
  constructor({ storageDir, filePath, logger = null } = {}) {
    this.filePath = filePath || join(storageDir || process.cwd(), 'admission-receipts.jsonl')
    this.logger = logger
    this.admissions = new Map()
    this.transportAttempts = new Map()
    this.attemptsByAdmission = new Map()
    this.closures = new Map()
    this.closuresByAttempt = new Map()
    this.closuresByStep = new Map()
    this.conflicts = []
    this.readFault = false
    this.writeFailures = 0
    this.lastError = null
  }

  _appendSync(record) {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8')
      return { ok: true }
    } catch (err) {
      this.writeFailures += 1
      this.lastError = err instanceof Error ? err.message : String(err)
      return { ok: false, error: this.lastError }
    }
  }

  loadSync() {
    this.admissions.clear()
    this.transportAttempts.clear()
    this.attemptsByAdmission.clear()
    this.closures.clear()
    this.closuresByAttempt.clear()
    this.closuresByStep.clear()
    this.conflicts = []
    this.readFault = false
    let raw
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // On Windows, reading under a non-directory parent path throws ENOENT instead of ENOTDIR.
        try {
          if (!statSync(dirname(this.filePath)).isDirectory()) {
            this.readFault = true
            this.lastError = err instanceof Error ? err.message : String(err)
            return { ok: false, error: this.lastError }
          }
        } catch (parentErr) {
          if (parentErr && parentErr.code && parentErr.code !== 'ENOENT') {
            this.readFault = true
            this.lastError = parentErr instanceof Error ? parentErr.message : String(parentErr)
            return { ok: false, error: this.lastError }
          }
        }
        return { ok: true, count: 0 }
      }
      this.readFault = true
      this.lastError = err instanceof Error ? err.message : String(err)
      return { ok: false, error: this.lastError }
    }
    let count = 0
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let rec
      try {
        rec = JSON.parse(trimmed)
      } catch {
        this.conflicts.push({ kind: 'corrupt_line' })
        continue
      }
      count += 1
      if (rec?.type === 'admission' && HEX64.test(rec.admissionId || '')) {
        this._ingestAdmission(rec)
      } else if (rec?.type === 'transport_attempt' && rec.transportAttemptId) {
        this._ingestAttempt(rec)
      } else if (rec?.type === 'stream_close' && HEX64.test(rec.admissionId || '')) {
        this._ingestClose(rec)
      } else {
        this.conflicts.push({ kind: 'malformed_record' })
        if (HEX64.test(rec?.admissionId || '') && this.admissions.has(rec.admissionId)) {
          this.admissions.get(rec.admissionId).conflict = true
        }
      }
    }
    return { ok: true, count }
  }

  _ingestAdmission(rec, { persisted = true } = {}) {
    const sidCheck = validateOptionalStr(rec.sessionId, 200)
    const cidCheck = validateOptionalStr(rec.callerRequestId, 200)
    const usedValid = rec.used === undefined || rec.used === null || (Number.isSafeInteger(rec.used) && rec.used >= 0)
    const recUsed = usedValid && Number.isSafeInteger(rec.used) ? rec.used : null
    const recStrict = rec.strict === true ? true : (rec.strict === false ? false : null)
    const recInvalid = !sidCheck.valid || !cidCheck.valid || !usedValid
    const prev = this.admissions.get(rec.admissionId)
    if (prev) {
      if (sidCheck.valid && sidCheck.value && !prev.claimedSessionIds.includes(sidCheck.value)) {
        prev.claimedSessionIds.push(sidCheck.value)
      }
      if (recStrict === true && prev.strict !== true) {
        prev.strict = true
      }
      const strictConflict = typeof prev.strict === 'boolean' && typeof recStrict === 'boolean' && prev.strict !== recStrict
      if (recInvalid || prev.conflict || prev.sessionId !== sidCheck.value || prev.claimedSessionIds.length > 1 || prev.used !== recUsed || prev.auditPersisted !== (rec.auditPersisted === true) || strictConflict) {
        this.conflicts.push({ kind: 'admission_conflict', admissionId: rec.admissionId })
        prev.conflict = true
      }
      if (!persisted) prev.receiptPersisted = false
      return prev
    }
    const entry = {
      admissionId: rec.admissionId,
      callerRequestId: cidCheck.value,
      used: recUsed,
      remaining: typeof rec.remaining === 'number' && Number.isSafeInteger(rec.remaining) ? rec.remaining : null,
      blocked: typeof rec.blocked === 'number' && Number.isSafeInteger(rec.blocked) ? rec.blocked : null,
      sessionId: sidCheck.value,
      claimedSessionIds: sidCheck.valid && sidCheck.value ? [sidCheck.value] : [],
      strict: recStrict,
      provider: cleanStr(rec.provider),
      model: cleanStr(rec.model),
      reasoningEffort: cleanStr(rec.reasoningEffort),
      purpose: cleanStr(rec.purpose),
      auditPersisted: rec.auditPersisted === true,
      receiptPersisted: persisted === true && rec.receiptPersisted !== false,
      ts: typeof rec.ts === 'number' ? rec.ts : Date.now(),
      conflict: recInvalid,
    }
    if (recInvalid) {
      this.conflicts.push({ kind: 'invalid_admission', admissionId: rec.admissionId })
    }
    this.admissions.set(rec.admissionId, entry)
    return entry
  }

  _ingestAttempt(rec) {
    const tid = rec.transportAttemptId
    const admValid = typeof rec.admissionId === 'string' && HEX64.test(rec.admissionId)
    const resCheck = validateOptionalStr(rec.reservationId, 200)
    const sidCheck = validateOptionalStr(rec.sessionId, 200)
    const retryCheck = validateOptionalStr(rec.retryOf, 200)
    const intentCheck = validateOptionalStr(rec.intent, 64)
    const normUsage = normalizeUsage(rec.usage)
    const usageInvalid = rec.usage !== undefined && rec.usage !== null && normUsage === null
    const recInvalid = !admValid || !resCheck.valid || !resCheck.value || !sidCheck.valid || !retryCheck.valid || !intentCheck.valid || usageInvalid
    const normRoute = rec.route && typeof rec.route === 'object'
      ? {
          provider: cleanStr(rec.route.provider),
          model: cleanStr(rec.route.model),
          reasoningEffort: cleanStr(rec.route.reasoningEffort),
        }
      : null
    if (this.transportAttempts.has(tid)) {
      const prev = this.transportAttempts.get(tid)
      const sameSig = !recInvalid
        && !prev.conflict
        && prev.admissionId === rec.admissionId
        && prev.reservationId === resCheck.value
        && (prev.sessionId || null) === sidCheck.value
        && (prev.retryOf || null) === retryCheck.value
        && (prev.intent || null) === intentCheck.value
        && JSON.stringify(prev.route) === JSON.stringify(normRoute)
        && JSON.stringify(prev.usage) === JSON.stringify(normUsage)
      if (!sameSig) {
        this.conflicts.push({
          kind: recInvalid ? (!retryCheck.valid ? 'invalid_retry_of' : 'invalid_transport_attempt') : 'transport_attempt_conflict',
          transportAttemptId: tid,
        })
        prev.conflict = true
        if (admValid && rec.admissionId !== prev.admissionId) {
          let otherBucket = this.attemptsByAdmission.get(rec.admissionId)
          if (!otherBucket) {
            otherBucket = []
            this.attemptsByAdmission.set(rec.admissionId, otherBucket)
          }
          otherBucket.push({ ...prev, admissionId: rec.admissionId, conflict: true })
        }
      }
      return prev
    }
    const entry = {
      admissionId: rec.admissionId,
      reservationId: resCheck.value,
      sessionId: sidCheck.value,
      transportAttemptId: tid,
      retryOf: retryCheck.value,
      intent: intentCheck.value,
      route: normRoute,
      usage: normUsage,
      ts: typeof rec.ts === 'number' ? rec.ts : Date.now(),
      conflict: recInvalid,
    }
    if (recInvalid) {
      this.conflicts.push({ kind: !retryCheck.valid ? 'invalid_retry_of' : 'invalid_transport_attempt', transportAttemptId: tid })
    }
    this.transportAttempts.set(tid, entry)
    let bucket = this.attemptsByAdmission.get(entry.admissionId)
    if (!bucket) {
      bucket = []
      this.attemptsByAdmission.set(entry.admissionId, bucket)
    }
    bucket.push(entry)
    return entry
  }

  _ingestClose(rec) {
    const entry = {
      admissionId: rec.admissionId,
      reservationId: rec.reservationId,
      attemptId: cleanStr(rec.attemptId),
      sessionId: cleanStr(rec.sessionId),
      seq: Number.isSafeInteger(rec.seq) && rec.seq >= 0 ? rec.seq : null,
      coveredTransportAttemptIds: Array.isArray(rec.coveredTransportAttemptIds)
        ? rec.coveredTransportAttemptIds.filter((id) => typeof id === 'string' && id.trim())
        : [],
      ts: typeof rec.ts === 'number' ? rec.ts : Date.now(),
      conflict: Boolean(rec.conflict),
    }
    const prev = this.closures.get(rec.admissionId)
    if (prev) {
      this.conflicts.push({ kind: 'duplicate_stream_close', admissionId: rec.admissionId })
      prev.conflict = true
      entry.conflict = true
    } else {
      this.closures.set(rec.admissionId, entry)
    }
    if (entry.sessionId && entry.attemptId) {
      const aKey = `${entry.sessionId}::${entry.attemptId}`
      let bucket = this.closuresByAttempt.get(aKey)
      if (!bucket) {
        bucket = []
        this.closuresByAttempt.set(aKey, bucket)
      }
      const foreign = bucket.filter((other) => other.admissionId !== entry.admissionId)
      if (foreign.length > 0) {
        entry.conflict = true
        const canonical = this.closures.get(entry.admissionId)
        if (canonical) canonical.conflict = true
        for (const other of foreign) {
          other.conflict = true
          const otherCanonical = this.closures.get(other.admissionId)
          if (otherCanonical) otherCanonical.conflict = true
        }
        this.conflicts.push({
          kind: 'attempt_closure_conflict',
          sessionId: entry.sessionId,
          attemptId: entry.attemptId,
          admissionId: entry.admissionId,
        })
      }
      bucket.push(entry)
    }
    if (entry.sessionId && entry.seq !== null) {
      const sKey = `${entry.sessionId}::${entry.seq}`
      let bucket = this.closuresByStep.get(sKey)
      if (!bucket) {
        bucket = []
        this.closuresByStep.set(sKey, bucket)
      }
      const foreign = bucket.filter((other) => other.admissionId !== entry.admissionId)
      if (foreign.length > 0) {
        entry.conflict = true
        const canonical = this.closures.get(entry.admissionId)
        if (canonical) canonical.conflict = true
        for (const other of foreign) {
          other.conflict = true
          const otherCanonical = this.closures.get(other.admissionId)
          if (otherCanonical) otherCanonical.conflict = true
        }
        this.conflicts.push({
          kind: 'step_closure_conflict',
          sessionId: entry.sessionId,
          seq: entry.seq,
          admissionId: entry.admissionId,
        })
      }
      bucket.push(entry)
    }
    return prev || entry
  }

  recordAdmission(receipt) {
    if (!receipt || typeof receipt !== 'object' || !HEX64.test(receipt.admissionId || '')) {
      return { ok: false, reason: 'INVALID_ADMISSION_ID' }
    }
    const record = {
      type: 'admission',
      ts: Date.now(),
      admissionId: receipt.admissionId,
      ...(receipt.callerRequestId ? { callerRequestId: cleanStr(receipt.callerRequestId) } : {}),
      used: receipt.used ?? null,
      remaining: receipt.remaining ?? null,
      blocked: receipt.blocked ?? null,
      ...(receipt.sessionId ? { sessionId: cleanStr(receipt.sessionId) } : {}),
      ...(receipt.provider ? { provider: cleanStr(receipt.provider) } : {}),
      ...(receipt.model ? { model: cleanStr(receipt.model) } : {}),
      ...(receipt.reasoningEffort ? { reasoningEffort: cleanStr(receipt.reasoningEffort) } : {}),
      ...(receipt.purpose ? { purpose: cleanStr(receipt.purpose) } : {}),
      ...(typeof receipt.strict === 'boolean' ? { strict: receipt.strict } : {}),
      auditPersisted: receipt.auditPersisted === true,
    }
    const saved = this._appendSync(record)
    const entry = this._ingestAdmission(record, { persisted: saved.ok })
    if (!saved.ok) return { ok: false, reason: 'LEDGER_WRITE_FAILED', error: saved.error, entry }
    return { ok: true, entry }
  }

  recordTransportAttempt({ admissionId, sessionId = null, reservationId, transportAttemptId, retryOf = null, intent = null, route = null, usage = null } = {}) {
    if (!HEX64.test(admissionId || '')) return { ok: false, reason: 'INVALID_ADMISSION_ID' }
    const adm = this.admissions.get(admissionId)
    if (!adm) return { ok: false, reason: 'UNKNOWN_ADMISSION' }
    if (sessionId !== undefined && sessionId !== null && !cleanStr(sessionId, 200)) {
      return { ok: false, reason: 'INVALID_SESSION_ID' }
    }
    if (retryOf !== undefined && retryOf !== null && !cleanStr(retryOf, 200)) {
      return { ok: false, reason: 'INVALID_RETRY_OF' }
    }
    if (intent !== undefined && intent !== null && !cleanStr(intent, 64)) {
      return { ok: false, reason: 'INVALID_INTENT' }
    }
    const cleanAttemptSid = cleanStr(sessionId, 200)
    if (adm.sessionId && cleanAttemptSid && adm.sessionId !== cleanAttemptSid) {
      return { ok: false, reason: 'SESSION_MISMATCH' }
    }
    if (adm.auditPersisted !== true) return { ok: false, reason: 'AUDIT_NOT_PERSISTED' }
    if (adm.receiptPersisted !== true) return { ok: false, reason: 'RECEIPT_NOT_PERSISTED' }
    if (adm.conflict) return { ok: false, reason: 'ADMISSION_CONFLICT' }
    const rid = cleanStr(reservationId)
    const tid = cleanStr(transportAttemptId)
    if (!rid) return { ok: false, reason: 'MISSING_RESERVATION_ID' }
    if (!tid) return { ok: false, reason: 'MISSING_TRANSPORT_ATTEMPT_ID' }
    if (this.transportAttempts.has(tid)) {
      this.conflicts.push({ kind: 'duplicate_transport_attempt', transportAttemptId: tid, admissionId })
      return { ok: false, reason: 'DUPLICATE_TRANSPORT_ATTEMPT' }
    }
    if (this.closures.has(admissionId)) {
      return { ok: false, reason: 'STREAM_ALREADY_CLOSED' }
    }
    const record = {
      type: 'transport_attempt',
      ts: Date.now(),
      admissionId,
      reservationId: rid,
      transportAttemptId: tid,
      ...(cleanStr(retryOf) ? { retryOf: cleanStr(retryOf) } : {}),
      ...(cleanStr(intent, 64) ? { intent: cleanStr(intent, 64) } : {}),
      ...(route && typeof route === 'object' ? {
        route: {
          provider: cleanStr(route.provider),
          model: cleanStr(route.model),
          reasoningEffort: cleanStr(route.reasoningEffort),
        },
      } : {}),
      ...(normalizeUsage(usage) ? { usage: normalizeUsage(usage) } : {}),
    }
    const saved = this._appendSync(record)
    if (!saved.ok) return { ok: false, reason: 'LEDGER_WRITE_FAILED', error: saved.error }
    const entry = this._ingestAttempt(record)
    return { ok: true, entry }
  }

  closeStream({ admissionId, reservationId, attemptId = null, sessionId = null, seq = null, coveredTransportAttemptIds = [] } = {}, { validateBeforeClose = null } = {}) {
    if (!HEX64.test(admissionId || '')) return { ok: false, reason: 'INVALID_ADMISSION_ID' }
    const adm = this.admissions.get(admissionId)
    if (!adm) return { ok: false, reason: 'UNKNOWN_ADMISSION' }
    if (adm.auditPersisted !== true) return { ok: false, reason: 'AUDIT_NOT_PERSISTED' }
    if (adm.receiptPersisted !== true) return { ok: false, reason: 'RECEIPT_NOT_PERSISTED' }
    if (adm.conflict) return { ok: false, reason: 'ADMISSION_CONFLICT' }
    const rid = cleanStr(reservationId)
    if (!rid) return { ok: false, reason: 'MISSING_RESERVATION_ID' }
    const closeAttemptId = cleanStr(attemptId)
    if (!closeAttemptId) return { ok: false, reason: 'MISSING_ATTEMPT_ID' }
    const closeSid = cleanStr(sessionId)
    if (!closeSid) return { ok: false, reason: 'MISSING_SESSION_ID' }
    if (adm.sessionId && adm.sessionId !== closeSid) {
      return { ok: false, reason: 'SESSION_MISMATCH' }
    }
    if (!Number.isSafeInteger(seq) || seq < 0) return { ok: false, reason: 'INVALID_SEQ' }

    const recorded = this.attemptsByAdmission.get(admissionId) || []
    if (recorded.length === 0) return { ok: false, reason: 'NO_TRANSPORT_ATTEMPTS' }
    if (recorded.some((a) => a.reservationId !== rid || a.conflict)) {
      return { ok: false, reason: 'RESERVATION_MISMATCH' }
    }
    const covered = Array.isArray(coveredTransportAttemptIds)
      ? coveredTransportAttemptIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
      : []
    const coveredSet = new Set(covered)
    if (coveredSet.size !== covered.length) return { ok: false, reason: 'DUPLICATE_COVERAGE_ID' }
    const recordedSet = new Set(recorded.map((a) => a.transportAttemptId))
    if (coveredSet.size !== recordedSet.size || [...recordedSet].some((id) => !coveredSet.has(id))) {
      return { ok: false, reason: 'COVERAGE_MISMATCH' }
    }

    if (this.closures.has(admissionId)) {
      const prev = this.closures.get(admissionId)
      const prevSet = new Set(prev.coveredTransportAttemptIds || [])
      const sameClosure = !prev.conflict
        && prev.reservationId === rid
        && prev.attemptId === closeAttemptId
        && prev.sessionId === closeSid
        && prev.seq === seq
        && prevSet.size === coveredSet.size
        && [...coveredSet].every((id) => prevSet.has(id))
      if (sameClosure) return { ok: true, idempotent: true, entry: prev }
      return { ok: false, reason: 'ALREADY_CLOSED' }
    }

    const boundAttempts = this.closuresByAttempt.get(`${closeSid}::${closeAttemptId}`) || []
    const foreignAttempt = boundAttempts.find((b) => b.admissionId !== admissionId)
    if (foreignAttempt) {
      const seqMismatch = boundAttempts.find((b) => b.admissionId !== admissionId && b.seq !== seq)
      const reason = seqMismatch ? 'ATTEMPT_SEQ_MISMATCH' : 'ADMISSION_ID_CONFLICT'
      return { ok: false, reason, telemetryLinked: false, linkError: reason }
    }
    const boundSteps = this.closuresByStep.get(`${closeSid}::${seq}`) || []
    if (boundSteps.some((b) => b.admissionId !== admissionId)) {
      return { ok: false, reason: 'ADMISSION_ID_CONFLICT', telemetryLinked: false, linkError: 'ADMISSION_ID_CONFLICT' }
    }

    if (typeof validateBeforeClose === 'function') {
      const pre = validateBeforeClose({
        admissionId,
        reservationId: rid,
        attemptId: cleanStr(attemptId),
        sessionId: closeSid,
        seq: Number.isSafeInteger(seq) && seq >= 0 ? seq : null,
      })
      if (pre && pre.ok === false) {
        return { ok: false, reason: pre.reason || 'PRE_CLOSE_VALIDATION_FAILED', telemetryLinked: false, linkError: pre.reason || 'PRE_CLOSE_VALIDATION_FAILED' }
      }
    }

    const record = {
      type: 'stream_close',
      ts: Date.now(),
      admissionId,
      reservationId: rid,
      ...(cleanStr(attemptId) ? { attemptId: cleanStr(attemptId) } : {}),
      ...(cleanStr(sessionId) ? { sessionId: cleanStr(sessionId) } : {}),
      ...(Number.isSafeInteger(seq) && seq >= 0 ? { seq } : {}),
      coveredTransportAttemptIds: [...coveredSet],
    }
    const saved = this._appendSync(record)
    if (!saved.ok) return { ok: false, reason: 'LEDGER_WRITE_FAILED', error: saved.error }
    const entry = this._ingestClose(record)
    return { ok: true, entry }
  }

  getSummary(admissionId = null) {
    const memo = new Map()
    const build = (adm, visiting = new Set()) => {
      if (memo.has(adm.admissionId)) return memo.get(adm.admissionId)
      if (visiting.has(adm.admissionId)) {
        return { admission: adm, attempts: [], closure: this.closures.get(adm.admissionId) || null, complete: false }
      }
      visiting.add(adm.admissionId)
      const attempts = this.attemptsByAdmission.get(adm.admissionId) || []
      const closure = this.closures.get(adm.admissionId) || null
      const recordedSet = new Set(attempts.map((a) => a.transportAttemptId))
      const coveredList = closure ? closure.coveredTransportAttemptIds : []
      const coveredSet = new Set(coveredList)
      const exactSetMatch = Boolean(
        closure
        && coveredSet.size === coveredList.length
        && coveredSet.size === recordedSet.size
        && [...recordedSet].every((id) => coveredSet.has(id))
        && attempts.every((a) => a.reservationId === closure.reservationId),
      )
      const exactCommit = Boolean(
        closure
        && closure.attemptId
        && closure.sessionId
        && Number.isSafeInteger(closure.seq)
        && closure.seq >= 0
        && (!adm.sessionId || closure.sessionId === adm.sessionId),
      )
      const validRetryParents = attempts.every((a) => {
        if (!a.retryOf) return true
        const seen = new Set([a.transportAttemptId])
        let cur = a
        while (cur.retryOf) {
          if (seen.has(cur.retryOf)) return false
          const parent = this.transportAttempts.get(cur.retryOf)
          if (!parent || parent.conflict) return false
          const parentAdm = this.admissions.get(parent.admissionId)
          if (!parentAdm || parentAdm.conflict) return false
          const sameAdmission = parent.admissionId === cur.admissionId
          if (sameAdmission) {
            if (parent.reservationId !== cur.reservationId) return false
          } else {
            // Cross-admission retries (e.g. host retry with separate reservations R1 != R2)
            // require identical non-empty sessionId and a complete conflict-free parent admission.
            // Stop walking once parentAdm is validated via memoized build() to stay strictly O(N).
            if (!adm.sessionId || !parentAdm.sessionId || parentAdm.sessionId !== adm.sessionId) return false
            return build(parentAdm, visiting).complete
          }
          seen.add(parent.transportAttemptId)
          cur = parent
        }
        return true
      })
      visiting.delete(adm.admissionId)
      const validUsages = attempts.every((a) => Boolean(
        a.usage
        && Number.isSafeInteger(a.usage.inputTokens) && a.usage.inputTokens >= 0
        && Number.isSafeInteger(a.usage.cacheReadTokens) && a.usage.cacheReadTokens >= 0
        && Number.isSafeInteger(a.usage.cacheWriteTokens) && a.usage.cacheWriteTokens >= 0
        && Number.isSafeInteger(a.usage.outputTokens) && a.usage.outputTokens >= 0,
      ))
      const complete = Boolean(
        adm.auditPersisted
        && adm.receiptPersisted !== false
        && !adm.conflict
        && closure
        && !closure.conflict
        && attempts.length > 0
        && !attempts.some((a) => a.conflict)
        && exactSetMatch
        && exactCommit
        && validRetryParents
        && validUsages,
      )
      const result = {
        admission: adm,
        attempts,
        closure,
        complete,
      }
      // Cache both complete and incomplete non-cycle outcomes so broken long chains stay O(N).
      memo.set(adm.admissionId, result)
      return result
    }
    if (admissionId) {
      const adm = this.admissions.get(admissionId)
      return adm ? build(adm) : null
    }
    return {
      entries: [...this.admissions.values()].map((adm) => build(adm)),
      conflicts: this.conflicts.slice(),
      writeFailures: this.writeFailures,
      lastError: this.lastError,
    }
  }
}
