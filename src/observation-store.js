import { appendFile, mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { defaultStorageDir, isValidSessionId } from './storage.js'

/**
 * Append-only local observation ledger for `contractMode: 'record' | 'on'`.
 * Physically isolated from `telemetry.json` (v1) and `state.json` (v4).
 * Never stores source code, diffs, secrets, or command stdout; failures never block execution.
 */
export class ObservationStore {
  constructor(options = {}) {
    const dir = options.storageDir || defaultStorageDir()
    this.dir = options.obsDir || join(dir, 'observations')
    this.logger = options.logger || null
    this._writeQueue = Promise.resolve()
    this.droppedCount = 0
    this.lastError = null
    this.recordedCount = 0
  }

  _fileFor(sessionId) {
    if (!isValidSessionId(sessionId)) return null
    return join(this.dir, `${sessionId}.jsonl`)
  }

  getHealth() {
    return {
      dir: this.dir,
      recordedCount: this.recordedCount,
      droppedCount: this.droppedCount,
      lastError: this.lastError,
    }
  }

  record(sessionId, event) {
    try {
      const file = this._fileFor(sessionId)
      if (!file || !event || typeof event !== 'object') return false
      const row = {
        ts: typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now(),
        sessionId,
        ...event,
      }
      const line = `${JSON.stringify(row)}\n`
      this.recordedCount += 1
      const p = this._writeQueue.catch(() => {}).then(async () => {
        await mkdir(this.dir, { recursive: true })
        await appendFile(file, line, 'utf8')
      })
      this._writeQueue = p
      p.catch((err) => {
        this.droppedCount += 1
        this.lastError = err instanceof Error ? err.message : String(err)
        this.logger?.warn?.('[dsh-orchestrator] observation write dropped: %s', this.lastError)
      })
      return true
    } catch (err) {
      this.droppedCount += 1
      this.lastError = err instanceof Error ? err.message : String(err)
      return false
    }
  }

  async readSession(sessionId, limit = 200) {
    const file = this._fileFor(sessionId)
    if (!file) return { observations: [], missing: true }
    try {
      await this._writeQueue.catch(() => {})
      const raw = await readFile(file, 'utf8')
      const rows = []
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          rows.push(JSON.parse(trimmed))
        } catch {
          // Ignore partial tail line on crash
        }
      }
      const cap = Math.max(1, Math.trunc(Number(limit) || 200))
      return {
        observations: rows.length > cap ? rows.slice(-cap) : rows,
        missing: false,
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') return { observations: [], missing: true }
      return {
        observations: [],
        missing: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async deleteSession(sessionId) {
    const file = this._fileFor(sessionId)
    if (!file) return false
    try {
      await this._writeQueue.catch(() => {})
      await unlink(file)
      return true
    } catch (err) {
      if (err && err.code === 'ENOENT') return true
      return false
    }
  }

  async flush() {
    await this._writeQueue.catch(() => {})
  }
}
