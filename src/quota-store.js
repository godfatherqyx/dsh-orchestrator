import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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
    .map((e) => ({ code: e.code, used: e.used, blocked: e.blocked }))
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
    this.writeFailures = 0
    this.lastWriteError = null
  }

  getHealth() {
    return {
      corrupt: this.corrupt,
      corruptBackupPath: this.corruptBackupPath,
      writeFailures: this.writeFailures,
      lastWriteError: this.lastWriteError,
    }
  }

  async load() {
    this.corrupt = false
    this.corruptBackupPath = null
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
      return {
        corrupt: false,
        corruptBackupPath: null,
        used: parsed.used,
        blocked: parsed.blocked,
        events: sanitizeEvents(parsed.events),
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { corrupt: false, corruptBackupPath: null, used: 0, blocked: 0, events: [] }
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
      return { corrupt: true, corruptBackupPath: this.corruptBackupPath, used: 0, blocked: 0, events: [] }
    }
  }

  /** Synchronously persist quota state before upstream dispatch (crash-safe). */
  saveSync({ used, blocked, events }) {
    const safeBlocked = Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0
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
          updatedAt: Date.now(),
        }, null, 2)
    this._atomicWriteSync(payload)
  }

  scheduleSave({ used, blocked, events }) {
    const safeBlocked = Number.isSafeInteger(blocked) && blocked >= 0 ? blocked : 0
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

  async flush() {
    await this._writeQueue.catch(() => {})
  }

  _atomicWriteSync(payload) {
    const dir = dirname(this.filePath)
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, payload, 'utf8')
      renameSync(tmpPath, this.filePath)
    } catch (err) {
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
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
    } catch (err) {
      await unlink(tmpPath).catch(() => {})
      this.writeFailures += 1
      this.lastWriteError = err instanceof Error ? err.message : String(err)
      this.logger?.warn?.('[dsh-orchestrator] failed to persist host quota ledger')
      throw err
    }
  }
}
