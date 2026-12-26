import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { DEFAULT_CONTRACT_QUOTAS } from './decision.js'
import { defaultStorageDir, isValidSessionId } from './storage.js'

export const CONTRACT_LEDGER_SCHEMA_VERSION = 1

/**
 * Per-session isolated contract ledger (`<storageDir>/contracts/<sessionId>.json`).
 * Persists minimal metadata & verification state; never stores diffs, full prompts, secrets, or command stdout.
 */
export class ContractStore {
  constructor(options = {}) {
    const dir = options.storageDir || defaultStorageDir()
    this.dir = options.contractsDir || join(dir, 'contracts')
    this.logger = options.logger || null
    this._queues = new Map()
    this._cache = new Map()
    this._newerVersionSessions = new Set()
    this._corruptSessions = new Set()
    this._guardStops = new Map()
    this.writeFailures = 0
    this.lastWriteError = null
  }

  getHealth() {
    return {
      corruptSessionCount: this._corruptSessions.size,
      newerVersionSessionCount: this._newerVersionSessions.size,
      writeFailures: this.writeFailures,
      lastWriteError: this.lastWriteError,
    }
  }

  _fileFor(sessionId) {
    if (!isValidSessionId(sessionId)) return null
    return join(this.dir, `${sessionId}.json`)
  }

  _enqueue(sessionId, fn) {
    const prev = this._queues.get(sessionId) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this._queues.set(sessionId, next)
    next.catch(() => {})
    return next
  }

  isReadOnlyProtected(sessionId) {
    return this._newerVersionSessions.has(sessionId) || this._corruptSessions.has(sessionId)
  }

  async _readCommittedUnlocked(sessionId) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) {
      return { protected: true, record: null }
    }
    if (this._cache.has(sessionId)) {
      return { protected: false, record: this._cache.get(sessionId) }
    }
    try {
      const raw = await readFile(file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') throw new Error('Invalid contract ledger root')
      const ver = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1
      if (ver > CONTRACT_LEDGER_SCHEMA_VERSION) {
        this._newerVersionSessions.add(sessionId)
        this.logger?.warn?.(`[dsh-orchestrator] Contract ledger for ${sessionId} has newer schemaVersion ${ver}; refusing overwrite.`)
        return { protected: true, record: { ...parsed, _newerVersion: true } }
      }
      this._cache.set(sessionId, parsed)
      return { protected: false, record: parsed }
    } catch (err) {
      if (err && err.code === 'ENOENT') return { protected: false, record: null }
      this._corruptSessions.add(sessionId)
      const backup = `${file}.corrupt-${Date.now()}`
      try { await rename(file, backup) } catch { /* ignore */ }
      this.logger?.warn?.(`[dsh-orchestrator] Corrupt contract ledger for ${sessionId} backed up to ${backup}`)
      return { protected: true, record: null }
    }
  }

  async _commitUnlocked(sessionId, file, existing, record) {
    const payload = {
      schemaVersion: CONTRACT_LEDGER_SCHEMA_VERSION,
      taskId: record.taskId,
      generation: record.generation || 1,
      contractRev: record.contractRev || 1,
      workRev: record.workRev || 0,
      owner: record.owner || 'inline',
      workStatus: record.workStatus || 'running',
      verificationStatus: record.verificationStatus || 'pending',
      items: Array.isArray(record.items) ? record.items : [],
      checks: Array.isArray(record.checks) ? record.checks : [],
      ...(record.artifactVerdict ? { artifactVerdict: record.artifactVerdict } : {}),
      ...(typeof record.scopeNote === 'string' && record.scopeNote ? { scopeNote: record.scopeNote } : {}),
      latestReview: record.latestReview !== undefined
        ? (record.latestReview || null)
        : (existing && existing.taskId === record.taskId && (existing.generation || 1) === (record.generation || 1) ? (existing.latestReview ?? null) : null),
      riskIds: Array.isArray(record.riskIds) ? record.riskIds : [],
      remainingActions: { ...DEFAULT_CONTRACT_QUOTAS, ...(record.remainingActions || {}) },
      dedupedFailures: Array.isArray(record.dedupedFailures) ? record.dedupedFailures : [],
      pendingActionId: record.pendingActionId !== undefined ? (record.pendingActionId || null) : (existing?.pendingActionId ?? null),
      settledActionIds: record.settledActionIds !== undefined
        ? (Array.isArray(record.settledActionIds) ? record.settledActionIds.slice(-32) : [])
        : (Array.isArray(existing?.settledActionIds) ? existing.settledActionIds.slice(-32) : []),
      settledActions: record.settledActions !== undefined
        ? (Array.isArray(record.settledActions) ? record.settledActions.slice(-32) : [])
        : (Array.isArray(existing?.settledActions) ? existing.settledActions.slice(-32) : []),
      reconciledActions: record.reconciledActions !== undefined
        ? (Array.isArray(record.reconciledActions) ? record.reconciledActions.slice(-16) : [])
        : (Array.isArray(existing?.reconciledActions) ? existing.reconciledActions.slice(-16) : []),
      archivedTasks: record.archivedTasks !== undefined
        ? (Array.isArray(record.archivedTasks) ? record.archivedTasks.slice(-8) : [])
        : (Array.isArray(existing?.archivedTasks) ? existing.archivedTasks.slice(-8) : []),
      outcome: record.outcome || null,
      updatedAt: Date.now(),
    }
    await this._atomicWrite(file, JSON.stringify(payload, null, 2))
    this._cache.set(sessionId, payload)
    return payload
  }

  async loadSession(sessionId) {
    return this._enqueue(sessionId, async () => {
      const res = await this._readCommittedUnlocked(sessionId)
      return res.record
    })
  }

  async readCommitted(sessionId) {
    return this._enqueue(sessionId, async () => {
      const res = await this._readCommittedUnlocked(sessionId)
      return res.record
    })
  }

  loadSessionSync(sessionId) {
    const file = this._fileFor(sessionId)
    if (!file || !existsSync(file)) return null
    try {
      const raw = readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') throw new Error('Invalid contract ledger root')
      const ver = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1
      if (ver > CONTRACT_LEDGER_SCHEMA_VERSION) {
        this._newerVersionSessions.add(sessionId)
        this.logger?.warn?.(`[dsh-orchestrator] Contract ledger for ${sessionId} has newer schemaVersion ${ver}; refusing overwrite.`)
        return { ...parsed, _newerVersion: true }
      }
      this._cache.set(sessionId, parsed)
      return parsed
    } catch {
      this._corruptSessions.add(sessionId)
      const backup = `${file}.corrupt-${Date.now()}`
      try { renameSync(file, backup) } catch { /* ignore */ }
      this.logger?.warn?.(`[dsh-orchestrator] Corrupt contract ledger for ${sessionId} backed up to ${backup}`)
      return null
    }
  }

  getCached(sessionId) {
    return this._cache.get(sessionId) || null
  }

  async _atomicWrite(file, content) {
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      await mkdir(this.dir, { recursive: true })
      await writeFile(tmp, content, 'utf8')
      await rename(tmp, file)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      this.writeFailures += 1
      this.lastWriteError = err instanceof Error ? err.message : String(err)
      throw err
    }
  }

  _atomicWriteSync(file, content) {
    mkdirSync(this.dir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
  }

  /**
   * Synchronously converge an active non-pending contract ledger (`running`/`reviewing`)
   * to `paused` on host cold restart. Ledgers with `pendingActionId` are left untouched
   * so human `/orchestrator contract reconcile` remains explicit.
   */
  pauseActiveOnColdRestartSync(sessionId) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) return null
    const current = this.getCached(sessionId) || this.loadSessionSync(sessionId)
    if (!current || current._newerVersion || this.isReadOnlyProtected(sessionId) || current.pendingActionId) {
      return null
    }
    if (current.workStatus !== 'running' && current.workStatus !== 'reviewing') {
      return null
    }
    const hasPassedItem = Array.isArray(current.items) && current.items.some((i) => i && i.status === 'passed')
    const verificationStatus = current.verificationStatus === 'verified'
      ? 'verified'
      : (hasPassedItem ? 'partial' : 'unverified')
    const payload = {
      schemaVersion: CONTRACT_LEDGER_SCHEMA_VERSION,
      taskId: current.taskId,
      generation: current.generation || 1,
      contractRev: current.contractRev || 1,
      workRev: current.workRev || 0,
      owner: current.owner || 'inline',
      workStatus: 'paused',
      verificationStatus,
      items: Array.isArray(current.items) ? current.items : [],
      checks: Array.isArray(current.checks) ? current.checks : [],
      latestReview: current.latestReview ?? null,
      riskIds: [...new Set([...(Array.isArray(current.riskIds) ? current.riskIds : []), 'interrupted_restart'])],
      remainingActions: { ...DEFAULT_CONTRACT_QUOTAS, ...(current.remainingActions || {}) },
      dedupedFailures: Array.isArray(current.dedupedFailures) ? current.dedupedFailures : [],
      pendingActionId: null,
      settledActionIds: Array.isArray(current.settledActionIds) ? current.settledActionIds.slice(-32) : [],
      settledActions: Array.isArray(current.settledActions) ? current.settledActions.slice(-32) : [],
      reconciledActions: Array.isArray(current.reconciledActions) ? current.reconciledActions.slice(-16) : [],
      archivedTasks: Array.isArray(current.archivedTasks) ? current.archivedTasks.slice(-8) : [],
      outcome: 'interrupted_restart',
      updatedAt: Date.now(),
    }
    try {
      this._atomicWriteSync(file, JSON.stringify(payload, null, 2))
      this._cache.set(sessionId, payload)
      return payload
    } catch {
      return null
    }
  }

  saveSession(sessionId, record) {
    return this._saveSession(sessionId, record)
  }

  // A successful commit always installs a new record. Compare the exact
  // previous object (or null for an empty ledger) inside the writer queue,
  // and return our own committed object, never a later cache lookup.
  saveSessionIfCurrent(sessionId, expected, record) {
    return this._saveSession(sessionId, record, { expected })
  }

  // An ordinary writer must not reopen a stopped generation, even if the
  // atomic pause failed or a different task has since replaced the ledger.
  _guardFenced(sessionId, record) {
    const rev = this._guardStops.get(sessionId)?.get(`${record.generation || 1}:${record.contractRev || 1}:${record.taskId}`)
    return rev !== undefined && (record.workRev || 0) <= rev
  }

  _guardStopped(sessionId, record) {
    return !!record && (record.outcome === 'guard_violation'
      || (Array.isArray(record.riskIds) && record.riskIds.includes('guard_violation'))
      || this._guardFenced(sessionId, record))
  }

  pauseForGuardViolation(sessionId, evidence, firstWorkRev) {
    // Reserve a position synchronously. Never read, await, and enqueue a
    // second save: a begin/settle/reconcile may already own the writer.
    return this._enqueue(sessionId, async () => {
      const { protected: locked, record } = await this._readCommittedUnlocked(sessionId)
      if (locked || this.isReadOnlyProtected(sessionId) || record?._newerVersion) return false
      // Even if a different, newer row won the queue, reject late saves
      // from the refused revision without fencing that newer row.
      let stops = this._guardStops.get(sessionId)
      if (!stops) this._guardStops.set(sessionId, stops = new Map())
      const key = `${evidence.generation}:${evidence.contractRev}:${evidence.taskId}`
      stops.set(key, Math.max(stops.get(key) ?? 0, evidence.workRev))
      if (!record || (Object.hasOwn(record, 'sessionId') && record.sessionId !== sessionId)
        || record.taskId !== evidence.taskId || record.generation !== evidence.generation
        || record.contractRev !== evidence.contractRev || !Number.isSafeInteger(record.workRev)
        || record.workRev < firstWorkRev || record.workRev > evidence.workRev
        || record.outcome === 'interrupted_restart') return false
      if (record.workStatus === 'abandoned') return null
      if (record.outcome === 'guard_violation') return record
      // Only tracker evidence belongs to the turn. Pending actions, quotas,
      // settlement and reconciliation receipts belong to the committed row.
      return this._commitUnlocked(sessionId, this._fileFor(sessionId), record, {
        ...record,
        workRev: evidence.workRev,
        items: evidence.items,
        checks: evidence.checks,
        latestReview: null,
        workStatus: 'paused',
        verificationStatus: evidence.items.some(item => item.status === 'passed') ? 'partial' : 'unverified',
        outcome: 'guard_violation',
        riskIds: [...new Set([...(record.riskIds || []), 'guard_violation'])],
      })
    })
  }

  _saveSession(sessionId, record, condition = null) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) return Promise.resolve(false)
    return this._enqueue(sessionId, async () => {
      const cur = await this._readCommittedUnlocked(sessionId)
      if (cur.protected || this.isReadOnlyProtected(sessionId)) return false
      if (condition && cur.record !== condition.expected) return false
      if (this._guardFenced(sessionId, record)) return false
      if (this._guardStopped(sessionId, cur.record)) {
        // Only the start of a fresh task may supersede a stop. A late
        // terminal save is not admission, even if it names a different task.
        if (cur.record.pendingActionId || record.pendingActionId || record.outcome
          || (record.workStatus || 'running') !== 'running' || record.verificationStatus === 'verified'
          || (record.taskId === cur.record.taskId && (record.generation || 1) <= cur.record.generation)) return false
      }
      const committed = await this._commitUnlocked(sessionId, file, cur.record, record)
      return condition ? committed : true
    })
  }

  /**
   * Persist `pendingActionId` and deduct quota BEFORE dispatching the action.
   */
  async beginAction(sessionId, actionId, deductKey = null, retryGroupKey = null) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) return { ok: false, error: 'ledger_unavailable_or_protected' }
    return this._enqueue(sessionId, async () => {
      const cur = await this._readCommittedUnlocked(sessionId)
      const current = cur.record
      if (cur.protected || !current || current._newerVersion || this.isReadOnlyProtected(sessionId)) {
        return { ok: false, error: 'ledger_unavailable_or_protected' }
      }
      if (this._guardStopped(sessionId, current)) return { ok: false, error: 'guard_violation' }
      if (Array.isArray(current.settledActionIds) && current.settledActionIds.includes(actionId)) {
        return { ok: false, error: `action_already_settled:${actionId}` }
      }
      if (current.pendingActionId) {
        return { ok: false, error: `pending_action_active:${current.pendingActionId}` }
      }
      const nextQuotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(current.remainingActions || {}) }
      if (deductKey && Object.hasOwn(nextQuotas, deductKey)) {
        if (nextQuotas[deductKey] <= 0) return { ok: false, error: `quota_exhausted:${deductKey}` }
        nextQuotas[deductKey] -= 1
      }
      const dedup = new Set(current.dedupedFailures || [])
      if (retryGroupKey) dedup.add(retryGroupKey)
      const next = {
        ...current,
        remainingActions: nextQuotas,
        dedupedFailures: [...dedup],
        pendingActionId: actionId,
      }
      try {
        const committed = await this._commitUnlocked(sessionId, file, current, next)
        return { ok: true, record: committed }
      } catch {
        return { ok: false, error: 'persist_failed' }
      }
    })
  }

  _matchesSettledIdentity(record, actionId, expected = null) {
    const settledEntries = Array.isArray(record?.settledActions) ? record.settledActions : []
    if (expected && expected.taskId !== undefined && expected.generation !== undefined) {
      if (settledEntries.some((r) => r && r.actionId === actionId && r.taskId === expected.taskId && Number(r.generation || 1) === Number(expected.generation))) {
        return { matched: true, mismatch: false }
      }
      if (settledEntries.some((r) => r && r.actionId === actionId)) {
        return { matched: false, mismatch: true }
      }
      if (Array.isArray(record?.settledActionIds) && record.settledActionIds.includes(actionId)) {
        if (record.taskId === expected.taskId && Number(record.generation || 1) === Number(expected.generation)) {
          return { matched: true, mismatch: false }
        }
        return { matched: false, mismatch: true }
      }
      return { matched: false, mismatch: false }
    }
    return {
      matched: Array.isArray(record?.settledActionIds) && record.settledActionIds.includes(actionId),
      mismatch: false,
    }
  }

  /**
   * Idempotently settle an action by `actionId`.
   */
  async settleAction(sessionId, actionId, patch = {}, expected = null) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) return { ok: false, error: 'ledger_unavailable' }
    return this._enqueue(sessionId, async () => {
      const cur = await this._readCommittedUnlocked(sessionId)
      const current = cur.record
      if (cur.protected || !current || current._newerVersion || this.isReadOnlyProtected(sessionId)) {
        return { ok: false, error: 'ledger_unavailable' }
      }
      const existingReconciled = Array.isArray(current.reconciledActions) ? current.reconciledActions : []
      const hasExpected = Boolean(expected && expected.taskId !== undefined && expected.generation !== undefined)
      if (
        existingReconciled.some((r) => (
          r
          && r.actionId === actionId
          && r.resolution === 'abandoned_unverified'
          && (!hasExpected || (r.taskId === expected.taskId && Number(r.generation || 1) === Number(expected.generation)))
        ))
        && current.pendingActionId !== actionId
      ) {
        return { ok: false, conflict: true, error: `action_already_abandoned:${actionId}`, record: current }
      }
      const settled = new Set(current.settledActionIds || [])
      const settledMatch = this._matchesSettledIdentity(current, actionId, expected)
      if (current.pendingActionId !== actionId) {
        if (settledMatch.matched) {
          return { ok: true, idempotent: true, record: current }
        }
        if (settledMatch.mismatch) {
          return { ok: false, error: 'reconcile_mismatch' }
        }
      }
      if (!current.pendingActionId || current.pendingActionId !== actionId) {
        return { ok: false, error: `pending_action_mismatch:${current.pendingActionId || 'none'}` }
      }
      if (hasExpected && (current.taskId !== expected.taskId || Number(current.generation || 1) !== Number(expected.generation))) {
        return { ok: false, error: 'reconcile_mismatch' }
      }
      if (this._guardStopped(sessionId, current)) return { ok: false, error: 'guard_violation' }
      settled.add(actionId)
      const prevSettledActions = Array.isArray(current.settledActions) ? current.settledActions : []
      const curGen = Number(current.generation || 1)
      const nextSettledActions = prevSettledActions.some(
        (r) => r && r.actionId === actionId && r.taskId === current.taskId && Number(r.generation || 1) === curGen,
      )
        ? prevSettledActions
        : [...prevSettledActions, { actionId, taskId: current.taskId, generation: curGen, at: Date.now() }]
      const next = {
        ...current,
        ...patch,
        pendingActionId: null,
        settledActionIds: [...settled],
        settledActions: nextSettledActions,
      }
      try {
        const committed = await this._commitUnlocked(sessionId, file, current, next)
        return { ok: true, idempotent: false, record: committed }
      } catch {
        return { ok: false, error: 'persist_failed' }
      }
    })
  }

  /**
   * Explicitly abandon a paused/stalled pending action after human inspection,
   * preserving original taskId, consumed quotas, dedupedFailures, and audit trail.
   */
  async reconcileAbandonPendingAction(sessionId, { taskId, generation, actionId, reason = 'user_abandoned' } = {}) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) {
      return { ok: false, error: 'ledger_unavailable_or_protected' }
    }
    return this._enqueue(sessionId, async () => {
      const cur = await this._readCommittedUnlocked(sessionId)
      const current = cur.record
      if (cur.protected || !current || current._newerVersion || this.isReadOnlyProtected(sessionId)) {
        return { ok: false, error: 'ledger_unavailable_or_protected' }
      }
      if (reason === 'cold_restart_superseded_by_new_turn' && this._guardStopped(sessionId, current)) {
        return { ok: false, error: 'guard_violation' }
      }
      const existingReconciled = Array.isArray(current.reconciledActions) ? current.reconciledActions : []
      if (
        existingReconciled.some((r) => r && r.actionId === actionId && r.taskId === taskId && Number(r.generation || 1) === Number(generation) && r.resolution === 'abandoned_unverified')
        && current.pendingActionId !== actionId
      ) {
        return { ok: true, idempotent: true, record: current }
      }
      const settledCheck = this._matchesSettledIdentity(current, actionId, { taskId, generation })
      if (settledCheck.matched && current.pendingActionId !== actionId) {
        return { ok: false, conflict: true, error: `action_already_settled:${actionId}`, record: current }
      }
      if (
        !current.pendingActionId
        || current.pendingActionId !== actionId
        || current.taskId !== taskId
        || Number(current.generation || 1) !== Number(generation)
      ) {
        return { ok: false, error: 'reconcile_mismatch' }
      }
      const riskIds = [...new Set([...(Array.isArray(current.riskIds) ? current.riskIds : []), 'reconciled_abandoned'])]
      const at = Date.now()
      const next = {
        ...current,
        workStatus: 'abandoned',
        verificationStatus: 'unverified',
        outcome: 'abandoned',
        pendingActionId: null,
        riskIds,
        reconciledActions: [
          ...existingReconciled,
          {
            actionId,
            taskId: current.taskId,
            generation: current.generation || 1,
            resolution: 'abandoned_unverified',
            reason: String(reason || 'user_abandoned'),
            at,
          },
        ],
        archivedTasks: [
          ...(Array.isArray(current.archivedTasks) ? current.archivedTasks : []),
          {
            taskId: current.taskId,
            generation: current.generation || 1,
            contractRev: current.contractRev || 1,
            workRev: current.workRev || 0,
            actionId,
            owner: current.owner || 'inline',
            workStatus: 'abandoned',
            verificationStatus: 'unverified',
            outcome: 'abandoned',
            remainingActions: { ...DEFAULT_CONTRACT_QUOTAS, ...(current.remainingActions || {}) },
            dedupedFailures: Array.isArray(current.dedupedFailures) ? [...current.dedupedFailures] : [],
            riskIds,
            reconciledAt: at,
          },
        ],
      }
      try {
        const committed = await this._commitUnlocked(sessionId, file, current, next)
        return { ok: true, idempotent: false, record: committed }
      } catch {
        return { ok: false, error: 'persist_failed' }
      }
    })
  }

  /**
   * Roll back an unstarted pending action when handback/preemption wins the async boundary.
   */
  async abortUnstartedAction(sessionId, { taskId, generation, actionId, remainingActions, dedupedFailures, reason = 'handback_preempted' } = {}) {
    const file = this._fileFor(sessionId)
    if (!file || this.isReadOnlyProtected(sessionId)) {
      return { ok: false, error: 'ledger_unavailable_or_protected' }
    }
    return this._enqueue(sessionId, async () => {
      const cur = await this._readCommittedUnlocked(sessionId)
      const current = cur.record
      if (cur.protected || !current || current._newerVersion || this.isReadOnlyProtected(sessionId)) {
        return { ok: false, error: 'ledger_unavailable_or_protected' }
      }
      if (
        !current.pendingActionId
        || current.pendingActionId !== actionId
        || current.taskId !== taskId
        || Number(current.generation || 1) !== Number(generation)
      ) {
        return { ok: false, error: 'abort_mismatch' }
      }
      if (this._guardStopped(sessionId, current)) return { ok: false, error: 'guard_violation' }
      const next = {
        ...current,
        workStatus: 'paused',
        outcome: 'pause',
        pendingActionId: null,
        remainingActions: remainingActions ? { ...DEFAULT_CONTRACT_QUOTAS, ...remainingActions } : current.remainingActions,
        dedupedFailures: Array.isArray(dedupedFailures) ? [...dedupedFailures] : current.dedupedFailures,
        riskIds: [...new Set([...(Array.isArray(current.riskIds) ? current.riskIds : []), reason])],
      }
      try {
        const committed = await this._commitUnlocked(sessionId, file, current, next)
        return { ok: true, record: committed }
      } catch {
        return { ok: false, error: 'persist_failed' }
      }
    })
  }

  async deleteSession(sessionId) {
    const file = this._fileFor(sessionId)
    return this._enqueue(sessionId, async () => {
      this._cache.delete(sessionId)
      this._newerVersionSessions.delete(sessionId)
      this._corruptSessions.delete(sessionId)
      this._guardStops.delete(sessionId)
      if (!file) return false
      try {
        await unlink(file)
        return true
      } catch (err) {
        return Boolean(err && err.code === 'ENOENT')
      }
    })
  }

  async flush() {
    await Promise.all([...this._queues.values()].map((p) => p.catch(() => {})))
  }
}
