import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { defaultStorageDir } from './storage.js'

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
    this.logger = options.logger || null
    this._writeQueue = Promise.resolve()
    this.corrupt = false
    this.corruptBackupPath = null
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
      writeFault: this.writeFault,
      writeFaultReason: this.writeFaultReason,
      writeFailures: this.writeFailures,
      lastWriteError: this.lastWriteError,
    }
  }

  async load() {
    this.corrupt = false
    this.corruptBackupPath = null
    this.writeFault = false
    this.writeFaultReason = null
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid host quota ledger root')
      }
      if (parsed.schemaVersion === HOST_QUOTA_SCHEMA_VERSION && parsed.corruptLocked === true) {
        this.corrupt = true
        this.corruptBackupPath = typeof parsed.corruptBackupPath === 'string' ? parsed.corruptBackupPath : null
        this.lastWriteError = 'corrupt_quota_ledger'
        this.logger?.warn?.('[dsh-orchestrator] host quota ledger remains corrupt-locked; failing closed')
        return {
          corrupt: true,
          corruptBackupPath: this.corruptBackupPath,
          writeFault: false,
          writeFaultReason: null,
          used: 0,
          blocked: Number.isSafeInteger(parsed.blocked) && parsed.blocked >= 0 ? parsed.blocked : 0,
          events: [],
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
      this.writeFault = Boolean(parsed.writeFault)
      this.writeFaultReason = this.writeFault && typeof parsed.writeFaultReason === 'string' ? parsed.writeFaultReason : null
      if (!this.writeFault) this._recordTrustedIdentity(parsed.used)
      return {
        corrupt: false,
        corruptBackupPath: null,
        writeFault: this.writeFault,
        writeFaultReason: this.writeFaultReason,
        used: parsed.used,
        blocked: parsed.blocked,
        events: sanitizeEvents(parsed.events),
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._lastTrustedIdentity = { missing: true, used: 0, dev: null, ino: null }
        return { corrupt: false, corruptBackupPath: null, writeFault: false, writeFaultReason: null, used: 0, blocked: 0, events: [] }
      }
      this.corrupt = true
      this.lastWriteError = 'corrupt_quota_ledger'
      const backup = `${this.filePath}.corrupt-${Date.now()}`
      try {
        await copyFile(this.filePath, backup)
        this.corruptBackupPath = backup
      } catch {
        // Keep fail-closed corrupt flag even if backup copy fails.
      }
      try {
        this._atomicWriteSync(JSON.stringify({
          schemaVersion: HOST_QUOTA_SCHEMA_VERSION,
          corruptLocked: true,
          corruptBackupPath: this.corruptBackupPath,
          blocked: 0,
          lockedAt: Date.now(),
        }, null, 2))
      } catch {
        // Original corrupt file remains untouched at filePath because copyFile was used.
      }
      this.logger?.warn?.('[dsh-orchestrator] host quota ledger is corrupt; failing closed')
      return { corrupt: true, corruptBackupPath: this.corruptBackupPath, writeFault: false, writeFaultReason: null, used: 0, blocked: 0, events: [] }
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
  saveSync({ used, blocked, events, writeFault = false, writeFaultReason = null }) {
    const safeBlocked = Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0
    if (writeFault) {
      this.writeFault = true
      this.writeFaultReason = typeof writeFaultReason === 'string' ? writeFaultReason : 'WRITE_FAILED'
    } else if (!this.corrupt) {
      this.writeFault = false
      this.writeFaultReason = null
    }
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
          ...(this.writeFault ? { writeFault: true, writeFaultReason: this.writeFaultReason } : {}),
          updatedAt: Date.now(),
        }, null, 2)
    this._atomicWriteSync(payload)
  }

  scheduleSave({ used, blocked, events, writeFault = false, writeFaultReason = null }) {
    const safeBlocked = Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0
    const nextFault = Boolean(writeFault || this.writeFault)
    const nextReason = nextFault ? (typeof writeFaultReason === 'string' ? writeFaultReason : (this.writeFaultReason || 'WRITE_FAILED')) : null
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
