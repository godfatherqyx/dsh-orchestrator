import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TelemetryStore } from '../src/telemetry.js'
import { compareStrategyCohorts, evaluateTaskCohort } from '../src/benchmark-accounting.js'

function mkEntry({ eventId, seq, ts = 1700000000000, uncachedInput = 100, isAttempt = true, requestId = null, attemptIndex = null }) {
  return {
    ts,
    turn: 1,
    step: 1,
    provider: 'fixture',
    model: 'low',
    role: 'executor',
    ...(isAttempt ? { isAttempt: true } : {}),
    ...(eventId ? { eventId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(requestId ? { requestId } : {}),
    ...(attemptIndex !== null ? { attemptIndex } : {}),
    uncachedInput,
    cacheRead: 0,
    cacheWrite: 0,
    billedInput: uncachedInput,
    output: 0,
    reasoningTokens: 0,
    total: uncachedInput,
    cacheHitRate: 0,
    durationMs: 0,
  }
}

test('WAL replay: same-ms distinct eventIds count separately (100 + 200 = 300)', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-wal-eid-'))
  const store = new TelemetryStore({ storageDir })
  await store.load()
  const lines = [
    JSON.stringify({ sid: 's1', entry: mkEntry({ eventId: 'evt-a', ts: 123456, uncachedInput: 100 }) }),
    JSON.stringify({ sid: 's1', entry: mkEntry({ eventId: 'evt-b', ts: 123456, uncachedInput: 200 }) }),
  ].join('\n') + '\n'
  await writeFile(join(storageDir, 'telemetry.json.wal.jsonl'), lines, 'utf8')
  const reloaded = new TelemetryStore({ storageDir })
  await reloaded.load()
  const totalInput = reloaded.data.sessions.s1.steps.reduce((acc, s) => acc + s.uncachedInput, 0)
  assert.equal(reloaded.data.sessions.s1.steps.length, 2)
  assert.equal(totalInput, 300)
  assert.equal(reloaded.walConflicts.length, 0)
  assert.equal(Boolean(reloaded.data.sessions.s1.cumulativeIncomplete), false)
})

test('WAL replay: identical eventId with identical payload deduplicates cleanly (100)', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-wal-dup-'))
  const seed = {
    version: 1,
    sessions: {
      s1: { updatedAt: 123456, steps: [mkEntry({ eventId: 'evt-same', ts: 123456, uncachedInput: 100 })] },
    },
  }
  await writeFile(join(storageDir, 'telemetry.json'), JSON.stringify(seed), 'utf8')
  await writeFile(
    join(storageDir, 'telemetry.json.wal.jsonl'),
    `${JSON.stringify({ sid: 's1', entry: mkEntry({ eventId: 'evt-same', ts: 123999, uncachedInput: 100 }) })}\n`,
    'utf8',
  )
  const store = new TelemetryStore({ storageDir })
  await store.load()
  assert.equal(store.data.sessions.s1.steps.length, 1)
  assert.equal(store.data.sessions.s1.steps[0].uncachedInput, 100)
  assert.equal(store.walConflicts.length, 0)
  assert.equal(Boolean(store.data.sessions.s1.cumulativeIncomplete), false)
})

test('WAL replay: identical eventId with different payload marks conflict & incomplete', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-wal-conflict-'))
  const seed = {
    version: 1,
    sessions: {
      s1: { updatedAt: 123456, steps: [mkEntry({ eventId: 'evt-c', ts: 123456, uncachedInput: 100 })] },
    },
  }
  await writeFile(join(storageDir, 'telemetry.json'), JSON.stringify(seed), 'utf8')
  await writeFile(
    join(storageDir, 'telemetry.json.wal.jsonl'),
    `${JSON.stringify({ sid: 's1', entry: mkEntry({ eventId: 'evt-c', ts: 123456, uncachedInput: 200 }) })}\n`,
    'utf8',
  )
  const store = new TelemetryStore({ storageDir })
  await store.load()
  assert.equal(store.data.sessions.s1.steps.length, 1)
  assert.equal(store.walConflicts.length, 1)
  assert.equal(store.data.sessions.s1.cumulativeIncomplete, true)
})

test('folded overflow and archived ledger preserve WAL signatures across restart', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-wal-fold-'))
  const store = new TelemetryStore({ storageDir, maxSessions: 1, maxStepsPerSession: 1, maxArchivedLedgers: 5 })
  await store.load()
  const ev = (eventId, inputTokens) => ({
    type: 'assistant/attempt',
    eventId,
    requestId: 'req-1',
    attemptIndex: eventId === 'e1' ? 1 : 2,
    data: {
      turn: 1,
      step: 1,
      message: { source: { provider: 'fixture', model: 'low' } },
      stream: [{ type: 'usage', usage: { inputTokens, outputTokens: 0 } }],
    },
  })
  store.recordSessionEvent({ id: 'a' }, ev('e1', 100), 'executor')
  store.recordSessionEvent({ id: 'a' }, ev('e2', 200), 'executor')
  // Trigger archive of session 'a'
  store.recordSessionEvent({ id: 'b' }, ev('e3', 50), 'executor')
  await store.flush()

  // Replay identical e1 (should dedup) + conflicting e2 (should flag conflict)
  const wal = [
    JSON.stringify({ sid: 'a', entry: mkEntry({ eventId: 'e1', uncachedInput: 100, requestId: 'req-1', attemptIndex: 1 }) }),
    JSON.stringify({ sid: 'a', entry: mkEntry({ eventId: 'e2', uncachedInput: 999, requestId: 'req-1', attemptIndex: 2 }) }),
  ].join('\n') + '\n'
  await writeFile(join(storageDir, 'telemetry.json.wal.jsonl'), wal, 'utf8')
  const reloaded = new TelemetryStore({ storageDir, maxSessions: 1, maxStepsPerSession: 1, maxArchivedLedgers: 5 })
  await reloaded.load()
  assert.equal(reloaded.walConflicts.length, 1)
  assert.equal(reloaded.data.archivedLedgers.a.cumulativeIncomplete, true)
})

test('legacy ledger without eventId/seq loads without fabricating IDs', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-wal-legacy-'))
  const legacyEntry = mkEntry({ ts: 123456, uncachedInput: 100 })
  await writeFile(
    join(storageDir, 'telemetry.json'),
    JSON.stringify({ version: 1, sessions: { s1: { updatedAt: 123456, steps: [legacyEntry] } } }),
    'utf8',
  )
  await writeFile(
    join(storageDir, 'telemetry.json.wal.jsonl'),
    `${JSON.stringify({ sid: 's1', entry: legacyEntry })}\n`,
    'utf8',
  )
  const store = new TelemetryStore({ storageDir })
  await store.load()
  assert.equal(store.data.sessions.s1.steps.length, 1)
  assert.equal('eventId' in store.data.sessions.s1.steps[0], false)
  assert.equal(store.walConflicts.length, 0)
})

test('recordSessionEvent supports native seq and rejects same-ID differing payload', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-rec-seq-'))
  const store = new TelemetryStore({ storageDir })
  await store.load()
  const mkEv = (seq, inputTokens) => ({
    type: 'assistant/attempt',
    seq,
    data: {
      turn: 1,
      step: 1,
      message: { source: { provider: 'fixture', model: 'low' } },
      stream: [{ type: 'usage', usage: { inputTokens, outputTokens: 0 } }],
    },
  })
  store.recordSessionEvent({ id: 's1' }, mkEv(10, 100), 'executor')
  store.recordSessionEvent({ id: 's1' }, mkEv(11, 200), 'executor')
  assert.equal(store.data.sessions.s1.steps.length, 2)
  assert.equal(store.data.sessions.s1.steps.reduce((a, b) => a + b.uncachedInput, 0), 300)
  // Duplicate same seq with differing input marks conflict
  store.recordSessionEvent({ id: 's1' }, mkEv(10, 500), 'executor')
  assert.equal(store.data.sessions.s1.steps.length, 2)
  assert.equal(store.data.sessions.s1.cumulativeIncomplete, true)
})

test('benchmark accounting uses eventId/seq over timestamps and flags payload conflicts', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  const cohort = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps: [
        mkEntry({ eventId: 'evt-1', ts: 123, uncachedInput: 100 }),
        mkEntry({ eventId: 'evt-2', ts: 123, uncachedInput: 200 }),
      ],
    }],
  })
  assert.equal(cohort.totalStepCount, 2)
  assert.equal(Math.round(cohort.totalSpendUsd * 1e6), 300)

  const conflictCohort = evaluateTaskCohort({
    strategy: 'C',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps: [
        mkEntry({ seq: 5, ts: 123, uncachedInput: 100 }),
        mkEntry({ seq: 5, ts: 123, uncachedInput: 200 }),
      ],
    }],
  })
  assert.equal(conflictCohort.eventConflictCount, 1)
  const cmp = compareStrategyCohorts([cohort, conflictCohort])
  assert.equal(cmp.winner, null)
  assert.equal(cmp.reason, 'event_conflict')
})
