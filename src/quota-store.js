import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { defaultStorageDir, isValidSessionId } from './storage.js'

export const HOST_QUOTA_SCHEMA_VERSION = 1

function sanitizeEvents(events) {
  if (!Array.isArray(events)) return []
  return events
    .filter((e) => e && typeof e === 'object' && (e.code === 'ADMITTED' || e.code === 'LIMIT_REJECTED')
      && Number.isSafeInteger(e.used) && e.used >= 0
      && Number.isSafeInteger(e.blocked) && e.blocked >= 0)
    .slice(-20)
    .map((e) => {
      const out = { code: e.code, used: e.used, blocked: e.blocked }
      if (Number.isSafeInteger(e.remaining) && e.remaining >= 0) {
        out.remaining = e.code === 'LIMIT_REJECTED' ? 0 : e.remaining
      }
      return out
    })
}

const ADMISSION_HEX_RE = /^[0-9a-f]{64}$/

/**
 * Sanitize the trailing 20-entry admission tail window (`host-quota.json.admissions`).
 * This is a bounded tail window for inspection, NOT a full persistent billing ledger.
 * `admissionId` must be a unique 64-char lowercase hex string; duplicates and malformed
 * entries are dropped. `callerRequestId` is an optional, repeatable correlation ID.
 */
function sanitizeAdmissions(admissions) {
  if (!Array.isArray(admissions)) return []
  const seen = new Set()
  const out = []
  for (const a of admissions) {
    if (!a || typeof a !== 'object') continue
    if (!Number.isSafeInteger(a.used) || a.used < 0 || !Number.isSafeInteger(a.blocked) || a.blocked < 0) continue
    const aid = typeof a.admissionId === 'string' && ADMISSION_HEX_RE.test(a.admissionId.trim())
      ? a.admissionId.trim()
      : null
    if (!aid || seen.has(aid)) continue
    seen.add(aid)
    const cid = typeof a.callerRequestId === 'string' && a.callerRequestId.trim() && a.callerRequestId.trim().length <= 128
      ? a.callerRequestId.trim()
      : null
    out.push({
      admissionId: aid,
      ...(cid ? { callerRequestId: cid } : {}),
      used: a.used,
      ...(Number.isSafeInteger(a.remaining) && a.remaining >= 0 ? { remaining: a.remaining } : {}),
      blocked: a.blocked,
    })
  }
  // Sort chronologically by monotonic `used` sequence before slicing the latest 20 entries (TAIL-1).
  out.sort((a, b) => a.used - b.used)
  return out.slice(-20)
}

function sanitizeIdList(list, maxLen = 200) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || !ADMISSION_HEX_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return maxLen > 0 ? out.slice(-maxLen) : out
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v))
}

function isValidHexIdArray(arr) {
  return Array.isArray(arr) && arr.every((id) => typeof id === 'string' && ADMISSION_HEX_RE.test(id.trim()))
}

/**
 * Strictly validate and extract `controlledSessions` from a corrupt/backup quota payload.
 * Returns `{ ok: true, sessions }` only when structure and session/admission IDs are trustworthy.
 */
function extractVerifiedControlledSessions(raw) {
  if (typeof raw !== 'string') return { ok: false, sessions: Object.create(null) }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, sessions: Object.create(null) }
  }
  return extractVerifiedControlledSessionsFromObject(parsed)
}

function extractVerifiedControlledSessionsFromObject(parsed) {
  if (!isPlainObject(parsed) || parsed.schemaVersion !== HOST_QUOTA_SCHEMA_VERSION) {
    return { ok: false, sessions: Object.create(null) }
  }
  if (parsed.controlledSessions === undefined) {
    return { ok: true, sessions: Object.create(null) }
  }
  if (!isPlainObject(parsed.controlledSessions)) {
    return { ok: false, sessions: Object.create(null) }
  }
  for (const [sid, val] of Object.entries(parsed.controlledSessions)) {
    if (!isValidSessionId(sid) || !isPlainObject(val)) {
      return { ok: false, sessions: Object.create(null) }
    }
    if (!isValidHexIdArray(val.pendingAdmissionIds)) {
      return { ok: false, sessions: Object.create(null) }
    }
    if (val.admissionIds !== undefined && !isValidHexIdArray(val.admissionIds)) {
      return { ok: false, sessions: Object.create(null) }
    }
    for (const bf of ['locked', 'coldStartLocked', 'faulted']) {
      if (val[bf] !== undefined && typeof val[bf] !== 'boolean') {
        return { ok: false, sessions: Object.create(null) }
      }
    }
    if (val.recoveredAdmissionIds !== undefined && !isValidHexIdArray(val.recoveredAdmissionIds)) {
      return { ok: false, sessions: Object.create(null) }
    }
    if (val.stopByAdmission !== undefined) {
      if (!isPlainObject(val.stopByAdmission)) return { ok: false, sessions: Object.create(null) }
      for (const [aid, flag] of Object.entries(val.stopByAdmission)) {
        if (!ADMISSION_HEX_RE.test(aid) || typeof flag !== 'boolean') {
          return { ok: false, sessions: Object.create(null) }
        }
      }
    }
    if (
      val.externalTransportStopConfirmed !== undefined
      && val.externalTransportStopConfirmed !== null
      && typeof val.externalTransportStopConfirmed !== 'boolean'
    ) {
      return { ok: false, sessions: Object.create(null) }
    }
  }
  return { ok: true, sessions: sanitizeControlledSessions(parsed.controlledSessions) }
}

export function isAdmissionStopConfirmed(entry, aid) {
  if (!entry || typeof entry !== 'object' || typeof aid !== 'string' || !ADMISSION_HEX_RE.test(aid)) {
    return false
  }
  const stopMap = isPlainObject(entry.stopByAdmission) ? entry.stopByAdmission : null
  if (stopMap) {
    return Object.hasOwn(stopMap, aid) && stopMap[aid] === true
  }
  if (Array.isArray(entry.recoveredAdmissionIds) && entry.recoveredAdmissionIds.includes(aid)) {
    return entry.externalTransportStopConfirmed === true
  }
  const pend = Array.isArray(entry.pendingAdmissionIds) ? entry.pendingAdmissionIds : []
  const adms = Array.isArray(entry.admissionIds) ? entry.admissionIds : []
  return pend.length === 0 && adms.length === 1 && adms[0] === aid && entry.externalTransportStopConfirmed === true
}

export function deriveSessionStopConfirmed(entry) {
  if (!entry || typeof entry !== 'object') return null
  const stopMap = isPlainObject(entry.stopByAdmission) ? entry.stopByAdmission : null
  const pend = Array.isArray(entry.pendingAdmissionIds) ? entry.pendingAdmissionIds : []
  if (pend.length > 0) {
    if (stopMap) {
      if (pend.some((id) => stopMap[id] === false)) return false
      if (pend.every((id) => stopMap[id] === true)) return true
      return null
    }
    return entry.externalTransportStopConfirmed === false ? false : null
  }
  const adms = Array.isArray(entry.admissionIds) ? entry.admissionIds : []
  if (adms.length > 0) {
    if (stopMap) {
      if (Object.values(stopMap).some((v) => v === false) || adms.some((id) => stopMap[id] === false)) return false
      if (adms.every((id) => isAdmissionStopConfirmed(entry, id))) return true
      return null
    }
    if (adms.length === 1) {
      return entry.externalTransportStopConfirmed === true
        ? true
        : (entry.externalTransportStopConfirmed === false ? false : null)
    }
    return entry.externalTransportStopConfirmed === false ? false : null
  }
  if (stopMap) {
    const vals = Object.values(stopMap)
    if (vals.some((v) => v === false)) return false
    if (vals.length > 0 && vals.every((v) => v === true)) return true
  }
  return entry.externalTransportStopConfirmed === true
    ? true
    : (entry.externalTransportStopConfirmed === false ? false : null)
}

function mergeSessionIdBuckets(a, b) {
  const out = Object.create(null)
  for (const src of [a, b]) {
    if (!isPlainObject(src)) continue
    for (const [sid, list] of Object.entries(src)) {
      if (!isValidSessionId(sid) || !Array.isArray(list)) continue
      const cur = out[sid] || []
      const seen = new Set(cur)
      for (const id of list) {
        if (typeof id === 'string' && ADMISSION_HEX_RE.test(id) && !seen.has(id)) {
          cur.push(id)
          seen.add(id)
        }
      }
      if (cur.length > 0) out[sid] = cur
    }
  }
  return out
}

function reconcileControlledSessionsMap(sessionsMap, canOmitFromPending, externalAdmissions = null) {
  if (typeof canOmitFromPending !== 'function' || !isPlainObject(sessionsMap)) return false
  const strictBySession = isPlainObject(externalAdmissions?.strictBySession) ? externalAdmissions.strictBySession : null
  const legacyBySession = isPlainObject(externalAdmissions?.legacyBySession) ? externalAdmissions.legacyBySession : null
  const ordinaryIdSet = new Set(Array.isArray(externalAdmissions?.ordinaryIds) ? externalAdmissions.ordinaryIds : [])
  if (strictBySession) {
    for (const [sid, ids] of Object.entries(strictBySession)) {
      if (!isValidSessionId(sid) || !Array.isArray(ids) || ids.length === 0) continue
      if (!Object.hasOwn(sessionsMap, sid)) {
        sessionsMap[sid] = {
          sessionId: sid,
          locked: false,
          coldStartLocked: false,
          lockReason: null,
          faulted: false,
          externalTransportStopConfirmed: null,
          admissionIds: [],
          pendingAdmissionIds: [],
          updatedAt: Date.now(),
        }
      }
    }
  }
  let anyRestored = false
  for (const [sid, entry] of Object.entries(sessionsMap)) {
    if (!isValidSessionId(sid) || !isPlainObject(entry)) continue
    const pend = Array.isArray(entry.pendingAdmissionIds) ? entry.pendingAdmissionIds : []
    const pendSet = new Set(pend)
    const candidateIds = []
    const seen = new Set()
    const addCandidate = (id) => {
      if (typeof id !== 'string') return
      const clean = id.trim()
      if (!ADMISSION_HEX_RE.test(clean) || seen.has(clean) || ordinaryIdSet.has(clean)) return
      seen.add(clean)
      candidateIds.push(clean)
    }
    if (strictBySession && Array.isArray(strictBySession[sid])) {
      for (const aid of strictBySession[sid]) addCandidate(aid)
    }
    const entryAdmList = Array.isArray(entry.admissionIds) ? entry.admissionIds : []
    if (entryAdmList.length >= 200 && legacyBySession && Array.isArray(legacyBySession[sid])) {
      for (const aid of legacyBySession[sid]) addCandidate(aid)
    }
    for (const aid of entryAdmList) addCandidate(aid)
    if (isPlainObject(entry.stopByAdmission)) {
      for (const aid of Object.keys(entry.stopByAdmission)) addCandidate(aid)
    }
    for (const aid of (Array.isArray(entry.recoveredAdmissionIds) ? entry.recoveredAdmissionIds : [])) addCandidate(aid)
    let restored = false
    for (const aid of candidateIds) {
      if (pendSet.has(aid)) continue
      if (canOmitFromPending(sid, aid, entry) !== true) {
        pend.push(aid)
        pendSet.add(aid)
        restored = true
      }
    }
    if (restored) {
      entry.pendingAdmissionIds = pend
      entry.coldStartLocked = true
      entry.locked = true
      entry.lockReason = entry.lockReason || 'COLD_START_LOCKED'
      entry.externalTransportStopConfirmed = deriveSessionStopConfirmed(entry)
      anyRestored = true
    }
  }
  return anyRestored
}

function mergeControlledSessionsMap(base, extra) {
  const merged = sanitizeControlledSessions(base)
  const add = sanitizeControlledSessions(extra)
  for (const [sid, entry] of Object.entries(add)) {
    const prev = merged[sid]
    if (!prev) {
      merged[sid] = entry
    } else {
      const mergedStop = Object.create(null)
      for (const src of [prev.stopByAdmission, entry.stopByAdmission]) {
        if (!isPlainObject(src)) continue
        for (const [aid, flag] of Object.entries(src)) {
          if (!ADMISSION_HEX_RE.test(aid) || typeof flag !== 'boolean') continue
          mergedStop[aid] = mergedStop[aid] === true || flag === true
        }
      }
      const next = {
        ...prev,
        locked: Boolean(prev.locked || entry.locked),
        coldStartLocked: Boolean(prev.coldStartLocked || entry.coldStartLocked),
        faulted: Boolean(prev.faulted || entry.faulted),
        lockReason: prev.lockReason || entry.lockReason || null,
        admissionIds: sanitizeIdList([...prev.admissionIds, ...entry.admissionIds], 200),
        pendingAdmissionIds: sanitizeIdList([...prev.pendingAdmissionIds, ...entry.pendingAdmissionIds], 0),
        updatedAt: Math.max(prev.updatedAt || 0, entry.updatedAt || 0),
      }
      const recIds = sanitizeIdList([
        ...(Array.isArray(prev.recoveredAdmissionIds) ? prev.recoveredAdmissionIds : []),
        ...(Array.isArray(entry.recoveredAdmissionIds) ? entry.recoveredAdmissionIds : []),
      ], 0)
      if (recIds.length > 0) next.recoveredAdmissionIds = recIds
      if (Object.keys(mergedStop).length > 0) next.stopByAdmission = mergedStop
      next.externalTransportStopConfirmed = deriveSessionStopConfirmed(next)
      merged[sid] = next
    }
  }
  return merged
}

export function sanitizeControlledSessions(raw) {
  const out = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [sid, val] of Object.entries(raw)) {
    if (!isValidSessionId(sid)) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const entry = {
      sessionId: sid,
      locked: Boolean(val.locked),
      coldStartLocked: Boolean(val.coldStartLocked),
      lockReason: typeof val.lockReason === 'string' && val.lockReason.trim() ? val.lockReason.trim().slice(0, 128) : null,
      faulted: Boolean(val.faulted),
      externalTransportStopConfirmed: val.externalTransportStopConfirmed === true
        ? true
        : (val.externalTransportStopConfirmed === false ? false : null),
      admissionIds: sanitizeIdList(val.admissionIds, 200),
      // Never silently truncate unsettled pending admissions!
      pendingAdmissionIds: sanitizeIdList(val.pendingAdmissionIds, 0),
      updatedAt: typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt) ? val.updatedAt : Date.now(),
    }
    const recIds = sanitizeIdList(val.recoveredAdmissionIds, 0)
    if (recIds.length > 0) entry.recoveredAdmissionIds = recIds
    if (isPlainObject(val.stopByAdmission)) {
      const stopOut = {}
      for (const aid of Object.keys(val.stopByAdmission)) {
        if (!ADMISSION_HEX_RE.test(aid) || typeof val.stopByAdmission[aid] !== 'boolean') continue
        stopOut[aid] = val.stopByAdmission[aid]
      }
      if (Object.keys(stopOut).length > 0) entry.stopByAdmission = stopOut
    }
    if (entry.stopByAdmission || (entry.pendingAdmissionIds.length > 0 && val.externalTransportStopConfirmed === null)) {
      entry.externalTransportStopConfirmed = deriveSessionStopConfirmed(entry)
    }
    if (typeof val.recoveredAt === 'number' && Number.isFinite(val.recoveredAt)) {
      entry.recoveredAt = val.recoveredAt
    }
    if (typeof val.recoveryReason === 'string' && val.recoveryReason.trim()) {
      entry.recoveryReason = val.recoveryReason.trim().slice(0, 240)
    }
    out[sid] = entry
  }
  return out
}

/**
 * Persistent host-wide `maxHostModelAttempts` counter (`<storageDir>/host-quota.json`).
 * Atomic writes via temp file + rename.
 * Corrupt or invalid files are copied to `.corrupt-<ts>` while a durable
 * `corruptLocked: true` sentinel stays at `filePath` so subsequent cold restarts
 * remain locked until an explicit `resetCorruptLock()` is performed.
 */
export class HostQuotaStore {
  constructor(options = {}) {
    const dir = options.storageDir || defaultStorageDir()
    this.filePath = options.filePath || join(dir, 'host-quota.json')
    this.faultFilePath = `${this.filePath}.fault.json`
    this.auditFilePath = `${this.filePath}.audit.jsonl`
    this.logger = options.logger || null
    this._writeQueue = Promise.resolve()
    this.corrupt = false
    this.corruptBackupPath = null
    this.corruptControlledUnverified = false
    this.readFault = false
    this.protectDiskLedger = false
    this.writeFault = false
    this.writeFaultReason = null
    this.writeFailures = 0
    this.lastWriteError = null
    this._lastTrustedIdentity = null
  }

  getHealth() {
    return {
      corrupt: this.corrupt,
      corruptBackupPath: this.corruptBackupPath,
      readFault: this.readFault,
      protectDiskLedger: this.protectDiskLedger,
      writeFault: this.writeFault,
      writeFaultReason: this.writeFaultReason,
      writeFailures: this.writeFailures,
      lastWriteError: this.lastWriteError,
    }
  }

  readAuditSummarySync() {
    const ids = new Set()
    let exists = false
    let readFault = false
    let maxUsed = 0
    let raw
    try {
      raw = readFileSync(this.auditFilePath, 'utf8')
      exists = true
    } catch (err) {
      if (!err || err.code !== 'ENOENT') readFault = true
      return { exists, readFault, count: 0, maxUsed: 0 }
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (!isPlainObject(parsed)) {
          readFault = true
          continue
        }
        if (typeof parsed.admissionId === 'string' && ADMISSION_HEX_RE.test(parsed.admissionId.trim())) {
          ids.add(parsed.admissionId.trim())
        }
        if (Number.isSafeInteger(parsed.used) && parsed.used >= 0 && parsed.used > maxUsed) {
          maxUsed = parsed.used
        }
        if (Number.isSafeInteger(parsed.preservedUsed) && parsed.preservedUsed >= 0 && parsed.preservedUsed > maxUsed) {
          maxUsed = parsed.preservedUsed
        }
      } catch {
        readFault = true
      }
    }
    return { exists, readFault, count: ids.size, maxUsed }
  }

  _extractUsedFloor(raw, { receiptSummary = null, auditSummary = null } = {}) {
    let floor = 0
    const bump = (v) => {
      if (Number.isSafeInteger(v) && v > floor) floor = v
    }
    if (typeof raw === 'string') {
      for (const m of raw.matchAll(/"used"\s*:\s*(\d+)/g)) {
        bump(Number(m[1]))
      }
      try {
        const parsed = JSON.parse(raw)
        if (isPlainObject(parsed)) {
          bump(parsed.used)
          bump(parsed.recoveredUsedFloor)
          if (Array.isArray(parsed.events)) {
            for (const ev of parsed.events) {
              if (ev && typeof ev === 'object') bump(ev.used)
            }
          }
          if (Array.isArray(parsed.admissions)) {
            const admIds = new Set()
            for (const a of parsed.admissions) {
              if (!a || typeof a !== 'object') continue
              bump(a.used)
              if (typeof a.admissionId === 'string' && ADMISSION_HEX_RE.test(a.admissionId.trim())) {
                admIds.add(a.admissionId.trim())
              }
            }
            bump(admIds.size)
          }
          const ctrlIds = new Set()
          const scanCtrl = (obj) => {
            if (!isPlainObject(obj)) return
            for (const val of Object.values(obj)) {
              if (!isPlainObject(val)) continue
              for (const listKey of ['admissionIds', 'pendingAdmissionIds']) {
                if (Array.isArray(val[listKey])) {
                  for (const id of val[listKey]) {
                    if (typeof id === 'string' && ADMISSION_HEX_RE.test(id.trim())) {
                      ctrlIds.add(id.trim())
                    }
                  }
                }
              }
            }
          }
          scanCtrl(parsed.controlledSessions)
          scanCtrl(parsed.recoveredControlledSessions)
          bump(ctrlIds.size)
        }
      } catch { /* raw regex max already applied */ }
    }
    const aud = auditSummary || this.readAuditSummarySync()
    bump(aud?.count)
    bump(aud?.maxUsed)
    bump(receiptSummary?.count)
    bump(receiptSummary?.maxUsed)
    return floor
  }

  _readSidecarFaultSync() {
    try {
      const raw = readFileSync(this.faultFilePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return null
      return parsed
    } catch {
      return null
    }
  }

  saveSidecarFaultSync({ blocked = 0, reason = 'READ_FAILED', usedFloor = 0 } = {}) {
    const dir = dirname(this.faultFilePath)
    const tmpPath = `${this.faultFilePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      mkdirSync(dir, { recursive: true })
      const prev = this._readSidecarFaultSync()
      const payload = JSON.stringify({
        schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
        readFault: true,
        reason: typeof reason === 'string' && reason ? reason : (prev?.reason || 'READ_FAILED'),
        usedFloor: Math.max(
          Number.isSafeInteger(usedFloor) && usedFloor >= 0 ? usedFloor : 0,
          Number.isSafeInteger(prev?.usedFloor) && prev.usedFloor >= 0 ? prev.usedFloor : 0,
        ),
        blocked: Math.max(
          Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0,
          Number.isSafeInteger(prev?.blocked) && prev.blocked >= 0 ? prev.blocked : 0,
        ),
        updatedAt: Date.now(),
      }, null, 2)
      writeFileSync(tmpPath, payload, 'utf8')
      renameSync(tmpPath, this.faultFilePath)
    } catch {
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
    }
  }

  _resolveTrustedBackupPath(candidatePath) {
    if (typeof candidatePath !== 'string' || !candidatePath.trim()) return null
    try {
      const ledgerDir = dirname(this.filePath)
      const expectedDir = realpathSync(ledgerDir)
      const expectedPrefix = `${basename(this.filePath)}.corrupt-`
      const base = basename(candidatePath)
      if (!base.startsWith(expectedPrefix) || base.includes('/') || base.includes('\\') || base.includes('..')) {
        return null
      }
      if (resolve(ledgerDir, base) !== resolve(candidatePath)) return null
      const st = lstatSync(candidatePath)
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return null
      if (realpathSync(dirname(candidatePath)) !== expectedDir) return null
      return resolve(candidatePath)
    } catch {
      return null
    }
  }

  readAuditAdmissionsBySessionSync() {
    const strictBySession = Object.create(null)
    const legacyBySession = Object.create(null)
    const ordinaryIds = []
    const ordinarySeen = new Set()
    let raw
    try {
      raw = readFileSync(this.auditFilePath, 'utf8')
    } catch {
      return { strictBySession, legacyBySession, ordinaryIds }
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (!isPlainObject(parsed) || parsed.action !== 'llm_stream_admission') continue
        const aid = typeof parsed.admissionId === 'string' && ADMISSION_HEX_RE.test(parsed.admissionId.trim())
          ? parsed.admissionId.trim()
          : null
        const sid = isValidSessionId(parsed.sessionId) ? parsed.sessionId : null
        if (!aid || !sid) continue
        if (parsed.strict === false) {
          if (!ordinarySeen.has(aid)) {
            ordinarySeen.add(aid)
            ordinaryIds.push(aid)
          }
          continue
        }
        const target = parsed.strict === true ? strictBySession : legacyBySession
        const list = target[sid] || (target[sid] = [])
        if (!list.includes(aid)) list.push(aid)
      } catch { /* ignore malformed lines; readAuditSummarySync flags readFault */ }
    }
    return { strictBySession, legacyBySession, ordinaryIds }
  }

  _mergeExternalAdmissions(receiptAdmissionsBySession = null) {
    const auditBySession = this.readAuditAdmissionsBySessionSync()
    const ordinaryIds = [...new Set([
      ...(Array.isArray(auditBySession.ordinaryIds) ? auditBySession.ordinaryIds : []),
      ...(Array.isArray(receiptAdmissionsBySession?.ordinaryIds) ? receiptAdmissionsBySession.ordinaryIds : []),
    ])]
    return {
      strictBySession: mergeSessionIdBuckets(auditBySession.strictBySession, receiptAdmissionsBySession?.strictBySession),
      legacyBySession: mergeSessionIdBuckets(auditBySession.legacyBySession, receiptAdmissionsBySession?.legacyBySession),
      ordinaryIds,
    }
  }

  async load({ receiptSummary = null, canOmitFromPending = null, receiptAdmissionsBySession = null } = {}) {
    this.corrupt = false
    this.corruptBackupPath = null
    this.corruptControlledUnverified = false
    this.readFault = false
    this.protectDiskLedger = false
    this.writeFault = false
    this.writeFaultReason = null
    const sidecar = this._readSidecarFaultSync()
    const sidecarBlocked = Number.isSafeInteger(sidecar?.blocked) && sidecar.blocked >= 0 ? sidecar.blocked : 0
    const sidecarUsed = Number.isSafeInteger(sidecar?.usedFloor) && sidecar.usedFloor >= 0 ? sidecar.usedFloor : 0
    const auditSummary = this.readAuditSummarySync()
    let raw
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const witnessFloor = Math.max(
          0,
          sidecarUsed,
          auditSummary.count,
          auditSummary.maxUsed,
          Number.isSafeInteger(receiptSummary?.count) && receiptSummary.count >= 0 ? receiptSummary.count : 0,
          Number.isSafeInteger(receiptSummary?.maxUsed) && receiptSummary.maxUsed >= 0 ? receiptSummary.maxUsed : 0,
        )
        if (sidecar && sidecar.readFault) {
          this.readFault = true
          this.writeFault = true
          this.protectDiskLedger = true
          this.writeFaultReason = typeof sidecar.reason === 'string' ? sidecar.reason : 'READ_FAILED'
          this.lastWriteError = 'quota_ledger_unreadable'
          return {
            corrupt: false,
            corruptBackupPath: null,
            readFault: true,
            protectDiskLedger: true,
            writeFault: true,
            writeFaultReason: this.writeFaultReason,
            used: witnessFloor,
            blocked: sidecarBlocked,
            events: [],
          }
        }
        this._lastTrustedIdentity = { missing: true, used: witnessFloor, dev: null, ino: null }
        return { corrupt: false, corruptBackupPath: null, readFault: false, protectDiskLedger: false, writeFault: false, writeFaultReason: null, used: witnessFloor, blocked: 0, events: [] }
      }
      // Unreadable file (e.g. EACCES, EPERM, EBUSY, EIO): fail closed WITHOUT touching/overwriting filePath.
      this.readFault = true
      this.writeFault = true
      this.protectDiskLedger = true
      this.writeFaultReason = (typeof err?.code === 'string' && /^[A-Z_]+$/.test(err.code)) ? err.code : 'READ_FAILED'
      this.lastWriteError = 'quota_ledger_unreadable'
      this.saveSidecarFaultSync({ blocked: sidecarBlocked, reason: this.writeFaultReason })
      this.logger?.warn?.('[dsh-orchestrator] host quota ledger is unreadable; failing closed without overwriting original file')
      return {
        corrupt: false,
        corruptBackupPath: null,
        readFault: true,
        protectDiskLedger: true,
        writeFault: true,
        writeFaultReason: this.writeFaultReason,
        used: 0,
        blocked: sidecarBlocked,
        events: [],
      }
    }

    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid host quota ledger root')
      }
      if (parsed.schemaVersion === HOST_QUOTA_SCHEMA_VERSION && parsed.corruptLocked === true) {
        this.corrupt = true
        const rawBackupRef = typeof parsed.corruptBackupPath === 'string' ? parsed.corruptBackupPath : null
        this.corruptBackupPath = this._resolveTrustedBackupPath(rawBackupRef)
        this.corruptControlledUnverified = Boolean(parsed.corruptControlledUnverified || (rawBackupRef && !this.corruptBackupPath))
        this.lastWriteError = 'corrupt_quota_ledger'
        const witnessFloor = Math.max(0, sidecarUsed, this._extractUsedFloor(raw, { receiptSummary, auditSummary }))
        const recoveredFloor = Math.max(
          Number.isSafeInteger(parsed.recoveredUsedFloor) && parsed.recoveredUsedFloor >= 0 ? parsed.recoveredUsedFloor : 0,
          witnessFloor,
        )
        const recoveredControlled = parsed.recoveredControlledSessions
          ? sanitizeControlledSessions(parsed.recoveredControlledSessions)
          : Object.create(null)
        reconcileControlledSessionsMap(recoveredControlled, canOmitFromPending, this._mergeExternalAdmissions(receiptAdmissionsBySession))
        this.logger?.warn?.('[dsh-orchestrator] host quota ledger remains corrupt-locked; failing closed')
        return {
          corrupt: true,
          corruptBackupPath: this.corruptBackupPath,
          readFault: false,
          protectDiskLedger: false,
          writeFault: false,
          writeFaultReason: null,
          used: recoveredFloor,
          blocked: Number.isSafeInteger(parsed.blocked) && parsed.blocked >= 0 ? parsed.blocked : 0,
          events: [],
          ...(Object.keys(recoveredControlled).length > 0 ? { controlledSessions: recoveredControlled } : {}),
        }
      }
      if (
        parsed.schemaVersion !== HOST_QUOTA_SCHEMA_VERSION
        || !Number.isSafeInteger(parsed.used) || parsed.used < 0
        || !Number.isSafeInteger(parsed.blocked) || parsed.blocked < 0
        || !Array.isArray(parsed.events)
      ) {
        throw new Error('Invalid host quota ledger schema')
      }
      const verifiedCtrl = extractVerifiedControlledSessionsFromObject(parsed)
      if (!verifiedCtrl.ok) {
        throw new Error('Invalid host quota controlledSessions schema')
      }
      const witnessFloor = Math.max(
        parsed.used,
        sidecarUsed,
        this._extractUsedFloor(raw, { receiptSummary, auditSummary }),
      )
      this.writeFault = Boolean(parsed.writeFault)
      this.writeFaultReason = this.writeFault && typeof parsed.writeFaultReason === 'string' ? parsed.writeFaultReason : null
      const controlledSessions = verifiedCtrl.sessions
      reconcileControlledSessionsMap(controlledSessions, canOmitFromPending, this._mergeExternalAdmissions(receiptAdmissionsBySession))
      if (!this.writeFault) this._recordTrustedIdentity(parsed.used)
      return {
        corrupt: false,
        corruptBackupPath: null,
        readFault: false,
        protectDiskLedger: false,
        writeFault: this.writeFault,
        writeFaultReason: this.writeFaultReason,
        used: witnessFloor,
        blocked: parsed.blocked,
        events: sanitizeEvents(parsed.events),
        admissions: sanitizeAdmissions(parsed.admissions),
        controlledSessions,
      }
    } catch {
      this.corrupt = true
      this.lastWriteError = 'corrupt_quota_ledger'
      const recoveredUsedFloor = this._extractUsedFloor(raw, { receiptSummary })
      const verifiedCtrl = extractVerifiedControlledSessions(raw)
      this.corruptControlledUnverified = !verifiedCtrl.ok
      const hasRecoveredCtrl = verifiedCtrl.ok && Object.keys(verifiedCtrl.sessions).length > 0
      const backup = `${this.filePath}.corrupt-${Date.now()}`
      let backupVerified = false
      try {
        await copyFile(this.filePath, backup)
        const st = lstatSync(backup)
        if (st.isFile()) {
          this.corruptBackupPath = backup
          backupVerified = true
        }
      } catch {
        // Backup failed: protect the original file from being overwritten!
        this.protectDiskLedger = true
        this.saveSidecarFaultSync({ blocked: sidecarBlocked, reason: 'BACKUP_FAILED', usedFloor: recoveredUsedFloor })
      }
      if (backupVerified) {
        try {
          this._atomicWriteSync(JSON.stringify({
            schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
            corruptLocked: true,
            corruptBackupPath: this.corruptBackupPath,
            recoveredUsedFloor,
            ...(hasRecoveredCtrl ? { recoveredControlledSessions: verifiedCtrl.sessions } : {}),
            ...(this.corruptControlledUnverified ? { corruptControlledUnverified: true } : {}),
            blocked: 0,
            lockedAt: Date.now(),
          }, null, 2))
        } catch {
          // Original corrupt file remains untouched at filePath because copyFile was used.
          this.protectDiskLedger = true
        }
      }
      this.logger?.warn?.('[dsh-orchestrator] host quota ledger is corrupt; failing closed')
      return {
        corrupt: true,
        corruptBackupPath: this.corruptBackupPath,
        readFault: false,
        protectDiskLedger: this.protectDiskLedger,
        writeFault: false,
        writeFaultReason: null,
        used: recoveredUsedFloor,
        blocked: sidecarBlocked,
        events: [],
        ...(hasRecoveredCtrl ? { controlledSessions: verifiedCtrl.sessions } : {}),
      }
    }
  }

  _recordTrustedIdentity(used) {
    try {
      const st = lstatSync(this.filePath, { bigint: true })
      if (st.isFile()) {
        this._lastTrustedIdentity = { missing: false, used, dev: st.dev, ino: st.ino }
      }
    } catch {
      // Leave identity unchanged if stat fails
    }
  }

  _readPersistedWithIdentitySync() {
    try {
      const st = lstatSync(this.filePath, { bigint: true })
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false }
      if (parsed.schemaVersion !== HOST_QUOTA_SCHEMA_VERSION) return { ok: false }
      if (parsed.corruptLocked === true) return { ok: true, corruptLocked: true, used: 0, blocked: Number.isSafeInteger(parsed.blocked) && parsed.blocked >= 0 ? parsed.blocked : 0, dev: st.dev, ino: st.ino }
      if (!Number.isSafeInteger(parsed.used) || parsed.used < 0 || !Number.isSafeInteger(parsed.blocked) || parsed.blocked < 0) return { ok: false }
      return {
        ok: true,
        missing: false,
        corruptLocked: false,
        writeFault: Boolean(parsed.writeFault),
        used: parsed.used,
        blocked: parsed.blocked,
        dev: st.dev,
        ino: st.ino,
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: true, missing: true, corruptLocked: false, writeFault: false, used: 0, blocked: 0, dev: null, ino: null }
      }
      return { ok: false }
    }
  }

  /** Synchronously inspect the on-disk ledger (JSON-safe DTO without BigInt). */
  readPersistedSync() {
    const res = this._readPersistedWithIdentitySync()
    if (!res.ok) return { ok: false }
    return {
      ok: true,
      ...(res.missing !== undefined ? { missing: res.missing } : {}),
      corruptLocked: Boolean(res.corruptLocked),
      ...(res.writeFault !== undefined ? { writeFault: Boolean(res.writeFault) } : {}),
      used: res.used,
      blocked: res.blocked,
    }
  }

  /** Confirm an uncommitted write left the ORIGINAL trusted ledger file intact and fault-free. */
  verifyTrustedUncommittedSync(expectedUsed) {
    const d = this._readPersistedWithIdentitySync()
    if (!d.ok || d.corruptLocked || d.writeFault || d.used !== expectedUsed) return false
    const trusted = this._lastTrustedIdentity
    if (!trusted) return false
    if (trusted.missing) return Boolean(d.missing && expectedUsed === 0)
    return Boolean(!d.missing && d.dev === trusted.dev && d.ino === trusted.ino)
  }

  /** Synchronously persist quota state before upstream dispatch (crash-safe). */
  saveSync({ used, blocked, events, admissions = [], controlledSessions = null, writeFault = false, writeFaultReason = null }) {
    if (this.protectDiskLedger) {
      this.saveSidecarFaultSync({ blocked, reason: writeFaultReason || this.writeFaultReason || 'PROTECTED', usedFloor: used })
      return
    }
    const safeBlocked = Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0
    if (writeFault) {
      this.writeFault = true
      this.writeFaultReason = typeof writeFaultReason === 'string' ? writeFaultReason : 'WRITE_FAILED'
    } else if (!this.corrupt) {
      this.writeFault = false
      this.writeFaultReason = null
    }
    const safeAdmissions = sanitizeAdmissions(admissions)
    const safeControlled = controlledSessions ? sanitizeControlledSessions(controlledSessions) : null
    const hasControlled = Boolean(safeControlled && Object.keys(safeControlled).length > 0)
    const payload = this.corrupt
      ? JSON.stringify({
          schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
          corruptLocked: true,
          corruptBackupPath: this.corruptBackupPath,
          recoveredUsedFloor: Number.isSafeInteger(used) && used >= 0 ? used : 0,
          blocked: safeBlocked,
          updatedAt: Date.now(),
        }, null, 2)
      : JSON.stringify({
          schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
          used: Number.isSafeInteger(used) && used >= 0 ? used : 0,
          blocked: safeBlocked,
          events: sanitizeEvents(events),
          ...(safeAdmissions.length > 0 ? { admissions: safeAdmissions } : {}),
          ...(hasControlled ? { controlledSessions: safeControlled } : {}),
          ...(this.writeFault ? { writeFault: true, writeFaultReason: this.writeFaultReason } : {}),
          updatedAt: Date.now(),
        }, null, 2)
    this._atomicWriteSync(payload)
  }

  scheduleSave({ used, blocked, events, controlledSessions = null, writeFault = false, writeFaultReason = null }) {
    const safeBlocked = Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0
    const nextFault = Boolean(writeFault || this.writeFault)
    const nextReason = nextFault ? (typeof writeFaultReason === 'string' ? writeFaultReason : (this.writeFaultReason || 'WRITE_FAILED')) : null
    const safeControlled = controlledSessions ? sanitizeControlledSessions(controlledSessions) : null
    const hasControlled = Boolean(safeControlled && Object.keys(safeControlled).length > 0)
    const payload = this.corrupt
      ? JSON.stringify({
          schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
          corruptLocked: true,
          corruptBackupPath: this.corruptBackupPath,
          blocked: safeBlocked,
          updatedAt: Date.now(),
        }, null, 2)
      : JSON.stringify({
          schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
          used: Number.isSafeInteger(used) && used >= 0 ? used : 0,
          blocked: safeBlocked,
          events: sanitizeEvents(events),
          ...(hasControlled ? { controlledSessions: safeControlled } : {}),
          ...(nextFault ? { writeFault: true, writeFaultReason: nextReason } : {}),
          updatedAt: Date.now(),
        }, null, 2)
    const p = this._writeQueue.catch(() => {}).then(() => this._atomicWrite(payload))
    this._writeQueue = p
    p.catch(() => {})
    return p
  }

  /** Explicitly clear a durable corrupt lock (admin/recovery action only). */
  async resetCorruptLock() {
    this.corrupt = false
    this.corruptBackupPath = null
    this.writeFault = false
    this.writeFaultReason = null
    this.lastWriteError = null
    const payload = JSON.stringify({
      schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
      used: 0,
      blocked: 0,
      events: [],
      updatedAt: Date.now(),
    }, null, 2)
    await this._atomicWrite(payload)
  }

  /** Explicitly clear a persisted write-fault lock while preserving recorded usage. */
  async clearWriteFault() {
    const current = this.readPersistedSync()
    if (!current.ok || current.corruptLocked) throw new Error('Cannot clear write fault while ledger is corrupt or unreadable')
    this.writeFault = false
    this.writeFaultReason = null
    this.lastWriteError = null
    const payload = JSON.stringify({
      schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
      used: current.used,
      blocked: current.blocked,
      events: [],
      updatedAt: Date.now(),
    }, null, 2)
    await this._atomicWrite(payload)
  }

  /**
   * Owner-only auditable recovery for a locked quota ledger.
   * Refuses if the original ledger is still unreadable on disk or if `reason` is empty.
   * Strictly preserves the maximum known historical `used` count (never zeroes prior usage).
   */
  async recoverLock({ reason, inMemoryUsed = 0, inMemoryBlocked = 0, inMemoryAdmissions = [], inMemoryControlledSessions = null, floorUsed = 0, limit = null, requireVerifiedControlled = false, receiptSummary = null, canOmitFromPending = null, receiptAdmissionsBySession = null } = {}) {
    const cleanReason = typeof reason === 'string' ? reason.trim().replace(/\s+/g, ' ').slice(0, 240) : ''
    if (cleanReason.length < 3) {
      return { ok: false, error: 'Recovery reason is required (at least 3 characters).' }
    }
    const auditSummary = this.readAuditSummarySync()
    let diskRaw = null
    let diskUsed = 0
    let diskBlocked = 0
    let diskAdmissions = []
    let diskControlledSessions = Object.create(null)
    let needsBackup = false
    let diskIsCorruptSentinel = false
    let sentinelUnverified = false
    let rawSentinelBackup = null
    try {
      diskRaw = await readFile(this.filePath, 'utf8')
      try {
        const parsed = JSON.parse(diskRaw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.corruptLocked === true) {
            diskIsCorruptSentinel = true
            sentinelUnverified = Boolean(parsed.corruptControlledUnverified || this.corruptControlledUnverified)
            rawSentinelBackup = typeof parsed.corruptBackupPath === 'string' ? parsed.corruptBackupPath : null
            diskUsed = Number.isSafeInteger(parsed.recoveredUsedFloor) && parsed.recoveredUsedFloor >= 0 ? parsed.recoveredUsedFloor : 0
            diskBlocked = Number.isSafeInteger(parsed.blocked) && parsed.blocked >= 0 ? parsed.blocked : 0
            if (parsed.recoveredControlledSessions !== undefined) {
              const sentinelCtrl = extractVerifiedControlledSessionsFromObject({
                schemaVersion: parsed.schemaVersion,
                controlledSessions: parsed.recoveredControlledSessions,
              })
              if (sentinelCtrl.ok) {
                diskControlledSessions = sentinelCtrl.sessions
              } else if (requireVerifiedControlled) {
                return { ok: false, error: 'Corrupt ledger controlled session record could not be verified; repair original ledger and reload.' }
              }
            }
          } else {
            diskUsed = Math.max(
              Number.isSafeInteger(parsed.used) && parsed.used >= 0 ? parsed.used : 0,
              this._extractUsedFloor(diskRaw, { receiptSummary, auditSummary }),
            )
            diskBlocked = Number.isSafeInteger(parsed.blocked) && parsed.blocked >= 0 ? parsed.blocked : 0
            diskAdmissions = sanitizeAdmissions(parsed.admissions)
            const verifiedDiskCtrl = extractVerifiedControlledSessionsFromObject(parsed)
            if (verifiedDiskCtrl.ok) {
              diskControlledSessions = verifiedDiskCtrl.sessions
            } else {
              needsBackup = true
            }
          }
          if (parsed.schemaVersion !== HOST_QUOTA_SCHEMA_VERSION || (parsed.corruptLocked !== true && (!Number.isSafeInteger(parsed.used) || parsed.used < 0 || !Array.isArray(parsed.events)))) {
            needsBackup = true
          }
        } else {
          diskUsed = this._extractUsedFloor(diskRaw, { receiptSummary, auditSummary })
          needsBackup = true
        }
      } catch {
        diskUsed = this._extractUsedFloor(diskRaw, { receiptSummary, auditSummary })
        needsBackup = true
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        return { ok: false, error: 'Original quota ledger is still unreadable on disk; restore read permissions before recovering.' }
      }
    }

    let backupUsed = 0
    let backupPath = this._resolveTrustedBackupPath(this.corruptBackupPath)
    if (diskIsCorruptSentinel) {
      const trustedSentinelBackup = this._resolveTrustedBackupPath(rawSentinelBackup)
      if (requireVerifiedControlled) {
        if (!rawSentinelBackup || !trustedSentinelBackup || (backupPath && backupPath !== trustedSentinelBackup)) {
          return { ok: false, error: 'Corrupt sentinel has no trusted verifiable backup ledger; repair original ledger and reload.' }
        }
      }
      backupPath = trustedSentinelBackup || backupPath
    }
    let backupControlledSessions = Object.create(null)
    let backupRaw = null
    if (needsBackup) {
      if (diskRaw !== null) {
        const rawCtrl = extractVerifiedControlledSessions(diskRaw)
        if (rawCtrl.ok) {
          backupControlledSessions = mergeControlledSessionsMap(backupControlledSessions, rawCtrl.sessions)
        } else if (requireVerifiedControlled) {
          return { ok: false, error: 'Corrupt ledger backup cannot be verified for unresolved controlled sessions; repair original ledger and reload.' }
        }
      }
      const nextBackup = `${this.filePath}.corrupt-${Date.now()}`
      try {
        await copyFile(this.filePath, nextBackup)
        backupPath = nextBackup
      } catch {
        return { ok: false, error: 'Failed to back up original quota ledger before recovery.' }
      }
    }
    if (backupPath) {
      try {
        backupRaw = await readFile(backupPath, 'utf8')
        backupUsed = this._extractUsedFloor(backupRaw, { receiptSummary, auditSummary })
      } catch {
        if (requireVerifiedControlled) {
          return { ok: false, error: 'Corrupt backup ledger is unreadable; cannot safely recover controlled sessions.' }
        }
      }
      if (backupRaw !== null) {
        const bCtrl = extractVerifiedControlledSessions(backupRaw)
        if (bCtrl.ok) {
          backupControlledSessions = mergeControlledSessionsMap(backupControlledSessions, bCtrl.sessions)
        } else if (requireVerifiedControlled) {
          return { ok: false, error: 'Corrupt backup ledger cannot be verified for unresolved controlled sessions; repair original ledger and reload.' }
        }
      }
    }

    if (diskIsCorruptSentinel && requireVerifiedControlled) {
      if (sentinelUnverified || backupRaw === null || !extractVerifiedControlledSessions(backupRaw).ok) {
        return { ok: false, error: 'Corrupt sentinel backup cannot be verified for unresolved controlled sessions; repair original ledger and reload.' }
      }
    }

    if (requireVerifiedControlled) {
      const sourceRaw = diskIsCorruptSentinel ? backupRaw : diskRaw
      if (sourceRaw !== null) {
        let sourceHasValidUsed = false
        try {
          const sourceObj = JSON.parse(sourceRaw)
          sourceHasValidUsed = Boolean(isPlainObject(sourceObj) && Number.isSafeInteger(sourceObj.used) && sourceObj.used >= 0)
        } catch {
          sourceHasValidUsed = false
        }
        if (!sourceHasValidUsed) {
          const hasAuditWitness = !auditSummary.readFault && auditSummary.exists && auditSummary.count > 0
          const hasReceiptWitness = receiptSummary?.ok === true && receiptSummary.count > 0
          const hasOwnerFloor = Number.isSafeInteger(floorUsed) && floorUsed > 0
          const witnessOk = !auditSummary.readFault && receiptSummary?.ok !== false && (hasAuditWitness || hasReceiptWitness || hasOwnerFloor)
          if (!witnessOk) {
            return { ok: false, error: 'Quota ledger top-level used count is corrupt and witness history is insufficient; repair original ledger or supply verified floor.' }
          }
        }
      }
    }

    const sidecar = this._readSidecarFaultSync()
    const sidecarUsed = Number.isSafeInteger(sidecar?.usedFloor) && sidecar.usedFloor >= 0 ? sidecar.usedFloor : 0
    const sidecarBlocked = Number.isSafeInteger(sidecar?.blocked) && sidecar.blocked >= 0 ? sidecar.blocked : 0
    const preservedUsed = Math.max(
      0,
      Number.isSafeInteger(inMemoryUsed) && inMemoryUsed >= 0 ? inMemoryUsed : 0,
      Number.isSafeInteger(floorUsed) && floorUsed >= 0 ? floorUsed : 0,
      diskUsed,
      backupUsed,
      sidecarUsed,
      auditSummary.count,
      auditSummary.maxUsed,
      Number.isSafeInteger(receiptSummary?.count) && receiptSummary.count >= 0 ? receiptSummary.count : 0,
      Number.isSafeInteger(receiptSummary?.maxUsed) && receiptSummary.maxUsed >= 0 ? receiptSummary.maxUsed : 0,
    )
    const preservedBlocked = Math.max(
      0,
      Number.isSafeInteger(inMemoryBlocked) && inMemoryBlocked >= 0 ? inMemoryBlocked : 0,
      diskBlocked,
      sidecarBlocked,
    )

    // Synthesize a consistent tail matching client-src/03-store.js invariants.
    const synthEvents = []
    if (Number.isSafeInteger(limit) && limit >= 1) {
      const totalEv = Math.min(20, preservedUsed + preservedBlocked)
      const tailBlocked = Math.min(preservedBlocked, totalEv)
      const tailAdmitted = totalEv - tailBlocked
      const baseUsed = Math.max(0, preservedUsed - tailAdmitted)
      const baseBlocked = Math.max(0, preservedBlocked - tailBlocked)
      for (let i = 1; i <= tailAdmitted; i += 1) {
        const u = baseUsed + i
        synthEvents.push({ code: 'ADMITTED', used: u, remaining: Math.max(0, limit - u), blocked: baseBlocked })
      }
      for (let i = 1; i <= tailBlocked; i += 1) {
        synthEvents.push({ code: 'LIMIT_REJECTED', used: preservedUsed, remaining: 0, blocked: baseBlocked + i })
      }
    }

    const prevCorrupt = this.corrupt
    const prevWriteFault = this.writeFault
    const prevReadFault = this.readFault
    const preservedAdmissions = sanitizeAdmissions([
      ...diskAdmissions,
      ...(Array.isArray(inMemoryAdmissions) ? inMemoryAdmissions : []),
    ])
    const memControlled = sanitizeControlledSessions(inMemoryControlledSessions)
    const mergedControlled = mergeControlledSessionsMap(
      mergeControlledSessionsMap(diskControlledSessions, backupControlledSessions),
      memControlled,
    )
    reconcileControlledSessionsMap(mergedControlled, canOmitFromPending, this._mergeExternalAdmissions(receiptAdmissionsBySession))
    const hasMergedControlled = Object.keys(mergedControlled).length > 0
    const payload = JSON.stringify({
      schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
      used: preservedUsed,
      blocked: preservedBlocked,
      events: synthEvents,
      ...(preservedAdmissions.length > 0 ? { admissions: preservedAdmissions } : {}),
      ...(hasMergedControlled ? { controlledSessions: mergedControlled } : {}),
      updatedAt: Date.now(),
    }, null, 2)
    await this._atomicWrite(payload)
    this.corrupt = false
    this.corruptBackupPath = null
    this.corruptControlledUnverified = false
    this.readFault = false
    this.protectDiskLedger = false
    this.writeFault = false
    this.writeFaultReason = null
    this.lastWriteError = null
    this._recordTrustedIdentity(preservedUsed)
    await unlink(this.faultFilePath).catch(() => {})
    const auditRecord = {
      ts: Date.now(),
      action: 'owner_quota_recover',
      preservedUsed,
      preservedBlocked,
      prevCorrupt,
      prevWriteFault,
      prevReadFault,
      backupPath: backupPath || null,
      reason: cleanReason,
    }
    try {
      await mkdir(dirname(this.auditFilePath), { recursive: true })
      await appendFile(this.auditFilePath, `${JSON.stringify(auditRecord)}\n`, 'utf8')
    } catch { /* audit best-effort */ }
    return { ok: true, used: preservedUsed, blocked: preservedBlocked, events: synthEvents, admissions: preservedAdmissions, controlledSessions: mergedControlled, audit: auditRecord }
  }

  /**
   * Synchronously append a full admission receipt to the append-only audit log
   * (`host-quota.json.audit.jsonl`), overcoming the 20-entry diagnostic tail window.
   * Returns `{ ok: true, record }` or `{ ok: false, error }` so callers never treat
   * a missing audit record as reconciled.
   */
  appendAdmissionAuditSync(receipt) {
    if (!receipt || typeof receipt !== 'object') {
      return { ok: false, error: 'INVALID_RECEIPT' }
    }
    const record = {
      ts: Date.now(),
      action: 'llm_stream_admission',
      admissionId: receipt.admissionId ?? null,
      ...(receipt.callerRequestId ? { callerRequestId: receipt.callerRequestId } : {}),
      used: receipt.used,
      remaining: receipt.remaining,
      blocked: receipt.blocked,
      ...(receipt.sessionId ? { sessionId: receipt.sessionId } : {}),
      ...(receipt.provider ? { provider: receipt.provider } : {}),
      ...(receipt.model ? { model: receipt.model } : {}),
      ...(receipt.reasoningEffort ? { reasoningEffort: receipt.reasoningEffort } : {}),
      ...(receipt.purpose ? { purpose: receipt.purpose } : {}),
      ...(typeof receipt.strict === 'boolean' ? { strict: receipt.strict } : {}),
    }
    try {
      mkdirSync(dirname(this.auditFilePath), { recursive: true })
      appendFileSync(this.auditFilePath, `${JSON.stringify(record)}\n`, 'utf8')
      return { ok: true, record }
    } catch (err) {
      this.auditWriteFailures = (this.auditWriteFailures || 0) + 1
      this.lastAuditError = err instanceof Error ? err.message : String(err)
      return { ok: false, error: this.lastAuditError }
    }
  }

  /** Synchronously read all admission IDs recorded in the append-only audit log. */
  readAuditAdmissionIdsSync() {
    const ids = new Set()
    let readFault = false
    try {
      const raw = readFileSync(this.auditFilePath, 'utf8')
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          if (typeof parsed?.admissionId === 'string' && ADMISSION_HEX_RE.test(parsed.admissionId.trim())) {
            ids.add(parsed.admissionId.trim())
          }
        } catch {
          readFault = true
        }
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') readFault = true
    }
    return { ids, readFault }
  }

  async flush() {
    await this._writeQueue.catch(() => {})
  }

  _atomicWriteSync(payload) {
    const dir = dirname(this.filePath)
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    let renamed = false
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, payload, 'utf8')
      renamed = true
      renameSync(tmpPath, this.filePath)
      if (!this.corrupt && !this.writeFault) {
        try {
          const parsed = JSON.parse(payload)
          if (Number.isSafeInteger(parsed?.used) && parsed.used >= 0) this._recordTrustedIdentity(parsed.used)
        } catch { /* ignore */ }
      }
    } catch (err) {
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
      if (!renamed && err && typeof err === 'object') {
        try { err.quotaUncommitted = true } catch { /* ignore */ }
      }
      this.writeFault = true
      this.writeFaultReason = (typeof err?.code === 'string' && /^[A-Z_]+$/.test(err.code)) ? err.code : 'WRITE_FAILED'
      this.writeFailures += 1
      this.lastWriteError = err instanceof Error ? err.message : String(err)
      this.logger?.warn?.('[dsh-orchestrator] failed to persist host quota ledger')
      throw err
    }
  }

  async _atomicWrite(payload) {
    const dir = dirname(this.filePath)
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(tmpPath, payload, 'utf8')
      await rename(tmpPath, this.filePath)
      if (!this.corrupt && !this.writeFault) {
        try {
          const parsed = JSON.parse(payload)
          if (Number.isSafeInteger(parsed?.used) && parsed.used >= 0) this._recordTrustedIdentity(parsed.used)
        } catch { /* ignore */ }
      }
    } catch (err) {
      await unlink(tmpPath).catch(() => {})
      this.writeFault = true
      this.writeFaultReason = (typeof err?.code === 'string' && /^[A-Z_]+$/.test(err.code)) ? err.code : 'WRITE_FAILED'
      this.writeFailures += 1
      this.lastWriteError = err instanceof Error ? err.message : String(err)
      this.logger?.warn?.('[dsh-orchestrator] failed to persist host quota ledger')
      throw err
    }
  }
}
