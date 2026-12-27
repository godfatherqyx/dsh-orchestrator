import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TelemetryStore } from '../src/telemetry.js'
import { compareStrategyCohorts, evaluateTaskCohort } from '../src/benchmark-accounting.js'
import { HostQuotaStore } from '../src/quota-store.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'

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

test('live folded event redelivery deduplicates same payload and rejects differing payload without inflating spend', async () => {
  const mkEv = (eventId, inputTokens) => ({
    type: 'assistant/attempt',
    eventId,
    data: {
      turn: 1,
      step: 1,
      message: { source: { provider: 'fixture', model: 'low' } },
      stream: [{ type: 'usage', usage: { inputTokens, outputTokens: 0 } }],
    },
  })
  const sumInput = (store, sid) => {
    const rec = store.data.sessions[sid]
    const live = (rec?.steps || []).reduce((a, s) => a + s.uncachedInput, 0)
    const pruned = Object.values(rec?.prunedBuckets || {}).reduce((a, b) => a + b.uncachedInput, 0)
    return live + pruned
  }

  // Same payload redelivery after A is folded out by B: stays 300, zero conflict
  const dir1 = await mkdtemp(join(tmpdir(), 'orch-live-fold-same-'))
  const s1 = new TelemetryStore({ storageDir: dir1, maxStepsPerSession: 1 })
  await s1.load()
  s1.recordSessionEvent({ id: 's' }, mkEv('A', 100), 'executor')
  s1.recordSessionEvent({ id: 's' }, mkEv('B', 200), 'executor')
  s1.recordSessionEvent({ id: 's' }, mkEv('A', 100), 'executor')
  assert.equal(sumInput(s1, 's'), 300)
  assert.equal(s1.walConflicts.length, 0)
  assert.equal(Boolean(s1.data.sessions.s.cumulativeIncomplete), false)

  // Differing payload redelivery after A is folded out by B: stays 300, flagged conflict & incomplete
  const dir2 = await mkdtemp(join(tmpdir(), 'orch-live-fold-diff-'))
  const s2 = new TelemetryStore({ storageDir: dir2, maxStepsPerSession: 1 })
  await s2.load()
  s2.recordSessionEvent({ id: 's' }, mkEv('A', 100), 'executor')
  s2.recordSessionEvent({ id: 's' }, mkEv('B', 200), 'executor')
  s2.recordSessionEvent({ id: 's' }, mkEv('A', 101), 'executor')
  assert.equal(sumInput(s2, 's'), 300)
  assert.equal(s2.walConflicts.length, 1)
  assert.equal(s2.data.sessions.s.cumulativeIncomplete, true)
})

test('benchmark accounting resolves outer parent/child ownership and ignores 1ms ts-only drift', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  const bareStep = (eventId, ts = 1000, uncachedInput = 100) => ({
    eventId,
    ts,
    turn: 1,
    step: 1,
    provider: 'fixture',
    model: 'low',
    role: 'executor',
    uncachedInput,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  })

  // Same explicit eventId across root and worker (outer sessionId only) => event_conflict, no winner
  const sharedIdAcrossOwner = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      sessionId: 'root',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps: [bareStep('same-id', 1000, 100)],
      childSessions: [{ sessionId: 'worker-1', steps: [bareStep('same-id', 1000, 100)] }],
    }],
  })
  const distinctIds = evaluateTaskCohort({
    strategy: 'C',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      sessionId: 'root',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps: [bareStep('id-root', 1000, 100)],
      childSessions: [{ sessionId: 'worker-1', steps: [bareStep('id-worker', 1000, 100)] }],
    }],
  })
  assert.equal(sharedIdAcrossOwner.eventConflictCount, 1)
  assert.equal(distinctIds.eventConflictCount, 0)
  assert.equal(distinctIds.totalStepCount, 2)
  assert.equal(Math.round(distinctIds.totalSpendUsd * 1e6), 200)
  const cmp = compareStrategyCohorts([sharedIdAcrossOwner, distinctIds])
  assert.equal(cmp.winner, null)
  assert.equal(cmp.reason, 'event_conflict')

  // Same session, same content, ts differs by 1ms => clean dedup, zero conflict
  const tsDrift = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      sessionId: 'root',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps: [bareStep('dup-ts', 1000, 100), bareStep('dup-ts', 1001, 100)],
    }],
  })
  assert.equal(tsDrift.eventConflictCount, 0)
  assert.equal(tsDrift.totalStepCount, 1)
  assert.equal(Math.round(tsDrift.totalSpendUsd * 1e6), 100)
})

test('conflict incomplete flag persists across flush and cold reload for live, folded, and archived paths', async () => {
  const mkEv = (eventId, inputTokens) => ({
    type: 'assistant/attempt',
    eventId,
    data: {
      turn: 1,
      step: 1,
      message: { source: { provider: 'fixture', model: 'low' } },
      stream: [{ type: 'usage', usage: { inputTokens, outputTokens: 0 } }],
    },
  })
  for (const mode of ['live', 'folded', 'archived']) {
    const storageDir = await mkdtemp(join(tmpdir(), `orch-a3-persist-${mode}-`))
    const open = async () => {
      const db = new TelemetryStore({
        storageDir,
        maxStepsPerSession: mode === 'live' ? 4 : 1,
        maxSessions: 1,
        maxArchivedLedgers: 4,
      })
      await db.load()
      return db
    }
    const db = await open()
    db.recordSessionEvent({ id: 'root' }, mkEv('evt-a', 100), 'executor')
    db.recordSessionEvent({ id: 'root' }, mkEv('evt-b', 200), 'executor')
    if (mode === 'archived') {
      db.recordSessionEvent({ id: 'other' }, mkEv('evt-c', 7), 'executor')
    }
    await db.flush()
    db.recordSessionEvent({ id: 'root' }, mkEv('evt-a', 101), 'executor')
    assert.equal(db.walConflicts.length, 1, `${mode}: conflict count`)
    assert.equal(db.getCumulativeUsageEntries('root').incomplete, true, `${mode}: hot incomplete`)
    await db.flush()
    const reloaded = await open()
    const cold = reloaded.getCumulativeUsageEntries('root')
    assert.equal(cold.incomplete, true, `${mode}: cold incomplete must persist`)
    assert.equal(cold.entries.reduce((n, e) => n + e.uncachedInput, 0), 300, `${mode}: total input stays 300`)
    if (mode === 'archived') {
      assert.equal(Object.hasOwn(reloaded.data.sessions, 'root'), false, 'archived session must not resurrect')
    }
  }
})

test('benchmark accounting rejects contradictory inner vs outer parent/child ownership', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  const baseStep = {
    eventId: 'shared-evt',
    ts: 1000,
    turn: 1,
    step: 1,
    provider: 'fixture',
    model: 'low',
    role: 'executor',
    uncachedInput: 100,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  }
  const makeCohort = (strategy, childFields) => evaluateTaskCohort({
    strategy,
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      sessionId: 'root',
      steps: [{ ...baseStep }],
      childSessions: [{ sessionId: 'worker', parentSessionId: 'root', steps: [{ ...baseStep, ...childFields }] }],
    }],
  })
  const control = makeCohort('distinct', { eventId: 'other-evt' })
  for (const childFields of [
    { sessionId: 'root' },
    { parentSessionId: null },
    { sessionId: 'root', parentSessionId: null },
  ]) {
    const probe = makeCohort('probe', childFields)
    assert.equal(probe.eventConflictCount, 1, JSON.stringify(childFields))
    const cmp = compareStrategyCohorts([control, probe])
    assert.equal(cmp.winner, null)
    assert.equal(cmp.reason, 'event_conflict')
  }
})

test('Beta: undeclared run.sessionId does not conflict with step.sessionId, while WAL archived conflict avoids empty active session', async () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  const c = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps: [{ ...mkEntry({ eventId: 'only-step-sid', uncachedInput: 100 }), sessionId: 'root' }],
    }],
  })
  assert.equal(c.eventConflictCount, 0)
  assert.equal(c.totalStepCount, 1)
  assert.equal(Math.round(c.totalSpendUsd * 1e6), 100)

  const storageDir = await mkdtemp(join(tmpdir(), 'orch-beta-wal-arch-'))
  const db = new TelemetryStore({ storageDir, maxStepsPerSession: 1, maxSessions: 1, maxArchivedLedgers: 4 })
  await db.load()
  const mkEv = (eventId, inputTokens) => ({
    type: 'assistant/attempt',
    eventId,
    data: {
      turn: 1,
      step: 1,
      message: { source: { provider: 'fixture', model: 'low' } },
      stream: [{ type: 'usage', usage: { inputTokens, outputTokens: 0 } }],
    },
  })
  db.recordSessionEvent({ id: 'root' }, mkEv('e-a', 100), 'executor')
  db.recordSessionEvent({ id: 'root' }, mkEv('e-b', 200), 'executor')
  db.recordSessionEvent({ id: 'other' }, mkEv('e-c', 7), 'executor')
  await db.flush()
  await writeFile(
    join(storageDir, 'telemetry.json.wal.jsonl'),
    `${JSON.stringify({ sid: 'root', entry: mkEntry({ eventId: 'e-a', uncachedInput: 101 }) })}\n`,
    'utf8',
  )
  const reopened = new TelemetryStore({ storageDir, maxStepsPerSession: 1, maxSessions: 1, maxArchivedLedgers: 4 })
  await reopened.load()
  assert.equal(Object.hasOwn(reopened.data.sessions, 'root'), false)
  assert.equal(reopened.data.archivedLedgers.root.cumulativeIncomplete, true)
  const cold = reopened.getCumulativeUsageEntries('root')
  assert.equal(cold.incomplete, true)
  assert.equal(cold.entries.reduce((n, e) => n + e.uncachedInput, 0), 300)
})

test('Beta: reasoningEffort and providerBillingId drift trigger event_conflict; dual-track host vs in-stream retry both total 61', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  const make = (steps) => evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{
      taskId: 't',
      sessionId: 'root',
      started: true,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      steps,
    }],
  })
  const effortConflict = make([
    { ...mkEntry({ eventId: 'same-e', uncachedInput: 100 }), reasoningEffort: 'low' },
    { ...mkEntry({ eventId: 'same-e', uncachedInput: 100 }), reasoningEffort: 'high' },
  ])
  assert.equal(effortConflict.eventConflictCount, 1)

  const billingConflict = make([
    { ...mkEntry({ eventId: 'same-b', uncachedInput: 100 }), providerBillingId: 'bill-1' },
    { ...mkEntry({ eventId: 'same-b', uncachedInput: 100 }), providerBillingId: 'bill-2' },
  ])
  assert.equal(billingConflict.eventConflictCount, 1)

  // First dual-track vector: same step failed 30 + succeeded 31
  const hostRetry = make([
    mkEntry({ eventId: 'h-fail', uncachedInput: 30, isAttempt: true, requestId: 'req-1', attemptIndex: 1 }),
    { ...mkEntry({ eventId: 'h-ok', uncachedInput: 31, isAttempt: false, requestId: 'req-2', attemptIndex: 1 }), retryOfRequestId: 'req-1' },
  ])
  const streamRetry = make([
    mkEntry({ eventId: 's-fail', uncachedInput: 30, isAttempt: true, requestId: 'req-s', attemptIndex: 1 }),
    mkEntry({ eventId: 's-ok', uncachedInput: 31, isAttempt: false, requestId: 'req-s', attemptIndex: 2 }),
  ])
  assert.equal(hostRetry.eventConflictCount, 0)
  assert.equal(streamRetry.eventConflictCount, 0)
  assert.equal(Math.round(hostRetry.totalSpendUsd * 1e6), 61)
  assert.equal(Math.round(streamRetry.totalSpendUsd * 1e6), 61)
  const cmp = compareStrategyCohorts([hostRetry, { ...streamRetry, strategy: 'C' }])
  assert.equal(cmp.winner, null)
  assert.equal(cmp.reason, 'tie')
})

test('Beta: host admission layer mints unique 64-hex admissionId, keeps repeatable callerRequestId, and bounds tail window to 20', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-beta-adm-rid-'))
  const qs1 = new HostQuotaStore({ storageDir })
  const loaded1 = await qs1.load()
  let admitFn = null
  const ctx = {
    effect: (fn) => fn(),
    on: (name, cb) => { if (name === 'llm/stream') admitFn = cb; return () => {} },
    tools: { guard: () => () => {}, include: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
  }
  const h1 = wireOrchestratorHost({
    ctx,
    controller: { isToolAdmitted: () => false },
    store: {},
    telemetry: null,
    quotaPersistence: {
      ...loaded1,
      onUpdate: (state) => qs1.saveSync(state),
    },
    defineTool: (x) => x,
    maxHostModelAttempts: 30,
  })
  const preset = 'c'.repeat(64)
  assert.equal(admitFn({}, () => 'ok'), 'ok')
  // Repeated caller requestId still mints two distinct admissionIds
  assert.equal(admitFn({ requestId: preset }, () => 'ok'), 'ok')
  assert.equal(admitFn({ requestId: preset }, () => 'ok'), 'ok')
  const firstThree = h1.readHostAdmissions()
  assert.equal(firstThree.length, 3)
  assert.equal(h1.readHostLlmStreamEvents().length, 3)
  assert.equal('requestId' in h1.readHostLlmStreamEvents()[0], false)
  assert.match(firstThree[0].admissionId, /^[0-9a-f]{64}$/)
  assert.equal('callerRequestId' in firstThree[0], false)
  assert.notEqual(firstThree[1].admissionId, firstThree[2].admissionId)
  assert.equal(firstThree[1].callerRequestId, preset)
  assert.equal(firstThree[2].callerRequestId, preset)

  // Push total admissions to 22 -> tail window keeps entries 3..22 (length 20)
  for (let i = 4; i <= 22; i += 1) {
    assert.equal(admitFn({ requestId: `r-${i}` }, () => 'ok'), 'ok')
  }
  const tail = h1.readHostAdmissions()
  assert.equal(tail.length, 20)
  assert.equal(tail[0].used, 3)
  assert.equal(tail[19].used, 22)

  const qs2 = new HostQuotaStore({ storageDir })
  const loaded2 = await qs2.load()
  assert.equal(loaded2.admissions.length, 20)
  assert.equal(loaded2.admissions[0].admissionId, tail[0].admissionId)
  assert.equal(loaded2.admissions[19].admissionId, tail[19].admissionId)
  assert.equal(loaded2.admissions[19].callerRequestId, 'r-22')
})

test('Beta: effective step session scopes local seq and cohort rejects cross-task global eventId reuse', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  // 1. Two steps with different step.sessionId, same seq=7, no outer run.sessionId, no eventId => 2 steps, 0 conflicts
  const seqScoped = evaluateTaskCohort({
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
        { ...mkEntry({ seq: 7, uncachedInput: 100 }), sessionId: 'sess-1' },
        { ...mkEntry({ seq: 7, uncachedInput: 200 }), sessionId: 'sess-2' },
      ],
    }],
  })
  assert.equal(seqScoped.eventConflictCount, 0)
  assert.equal(seqScoped.totalStepCount, 2)
  assert.equal(Math.round(seqScoped.totalSpendUsd * 1e6), 300)

  // 2. Same explicit global eventId reused across two tasks in the SAME cohort => event_conflict even with identical payload
  const sharedAcrossTasks = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t1', 't2'],
    pricingOverrides: price,
    runs: [
      { taskId: 't1', sessionId: 's1', started: true, delivered: true, externalAccepted: true, claimedDone: true, steps: [mkEntry({ eventId: 'global-dup', uncachedInput: 100 })] },
      { taskId: 't2', sessionId: 's2', started: true, delivered: true, externalAccepted: true, claimedDone: true, steps: [mkEntry({ eventId: 'global-dup', uncachedInput: 100 })] },
    ],
  })
  const cleanCohort = evaluateTaskCohort({
    strategy: 'C',
    preassignedTasks: ['t1', 't2'],
    pricingOverrides: price,
    runs: [
      { taskId: 't1', sessionId: 's1', started: true, delivered: true, externalAccepted: true, claimedDone: true, steps: [mkEntry({ eventId: 'global-dup', uncachedInput: 100 })] },
      { taskId: 't2', sessionId: 's2', started: true, delivered: true, externalAccepted: true, claimedDone: true, steps: [mkEntry({ eventId: 'global-other', uncachedInput: 100 })] },
    ],
  })
  assert.equal(sharedAcrossTasks.eventConflictCount, 2)
  assert.equal(sharedAcrossTasks.knownSpendFloorUsd, 0)
  assert.equal(cleanCohort.eventConflictCount, 0)
  const cmp = compareStrategyCohorts([sharedAcrossTasks, cleanCohort])
  assert.equal(cmp.winner, null)
  assert.equal(cmp.reason, 'event_conflict')

  // 3. Same synthetic eventId in two DIFFERENT strategy cohorts compares cleanly (tie)
  const otherStrategy = { ...cleanCohort, strategy: 'B' }
  const cmpClean = compareStrategyCohorts([otherStrategy, cleanCohort])
  assert.equal(cmpClean.winner, null)
  assert.equal(cmpClean.reason, 'tie')
})

test('Beta: tuple dedup keys eliminate cross-namespace collision and conflict withholds totalSpendUsd', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } }
  // 1. sessionId="gid:worker" + seq=7 MUST NOT collide with eventId="worker|seq:7"
  const noCollision = evaluateTaskCohort({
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
        { ...mkEntry({ seq: 7, uncachedInput: 30 }), sessionId: 'gid:worker' },
        { ...mkEntry({ eventId: 'worker|seq:7', uncachedInput: 31 }), sessionId: 'other' },
      ],
    }],
  })
  assert.equal(noCollision.eventConflictCount, 0)
  assert.equal(noCollision.totalStepCount, 2)
  assert.equal(Math.round(noCollision.totalSpendUsd * 1e6), 61)

  // 2. Disputed 30/31 payload conflict returns totalSpendUsd=null regardless of order
  const a = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{ taskId: 't', sessionId: 's', started: true, delivered: true, externalAccepted: true, claimedDone: true, steps: [mkEntry({ eventId: 'disp', uncachedInput: 30 }), mkEntry({ eventId: 'disp', uncachedInput: 31 })] }],
  })
  const b = evaluateTaskCohort({
    strategy: 'B',
    preassignedTasks: ['t'],
    pricingOverrides: price,
    runs: [{ taskId: 't', sessionId: 's', started: true, delivered: true, externalAccepted: true, claimedDone: true, steps: [mkEntry({ eventId: 'disp', uncachedInput: 31 }), mkEntry({ eventId: 'disp', uncachedInput: 30 })] }],
  })
  assert.equal(a.eventConflictCount, 1)
  assert.equal(b.eventConflictCount, 1)
  assert.equal(a.totalSpendUsd, null)
  assert.equal(b.totalSpendUsd, null)
  assert.equal(a.costPerVerifiedDelivery, null)
  assert.equal(b.costPerVerifiedDelivery, null)
})

test('Beta: sanitizeAdmissions drops malformed/duplicate admissionIds and recoverLock preserves tail window', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-beta-adm-sanitize-'))
  const goodA = 'a'.repeat(64)
  const goodB = 'b'.repeat(64)
  await writeFile(
    join(storageDir, 'host-quota.json'),
    JSON.stringify({
      schemaVersion: 1,
      used: 2,
      blocked: 0,
      events: [
        { code: 'ADMITTED', used: 1, remaining: 4, blocked: 0 },
        { code: 'ADMITTED', used: 2, remaining: 3, blocked: 0 },
      ],
      admissions: [
        { admissionId: 'not-hex', used: 1, remaining: 4, blocked: 0 },
        { admissionId: goodA, used: 1, remaining: 4, blocked: 0 },
        { admissionId: goodA, used: 2, remaining: 3, blocked: 0 },
        { requestId: 'x'.repeat(200), used: 2, remaining: 3, blocked: 0 },
        { admissionId: goodB, callerRequestId: 'caller-1', used: 2, remaining: 3, blocked: 0 },
      ],
      writeFault: true,
      writeFaultReason: 'EIO',
    }),
    'utf8',
  )
  const qs = new HostQuotaStore({ storageDir })
  const loaded = await qs.load()
  assert.equal(loaded.admissions.length, 2)
  assert.equal(loaded.admissions[0].admissionId, goodA)
  assert.equal(loaded.admissions[1].admissionId, goodB)

  const rec = await qs.recoverLock({
    reason: 'offline recovery test',
    inMemoryUsed: loaded.used,
    inMemoryBlocked: loaded.blocked,
    inMemoryAdmissions: loaded.admissions,
    limit: 5,
  })
  assert.equal(rec.ok, true)
  assert.equal(rec.admissions.length, 2)

  const qs2 = new HostQuotaStore({ storageDir })
  const loaded2 = await qs2.load()
  assert.equal(loaded2.admissions.length, 2)
  assert.equal(loaded2.admissions[0].admissionId, goodA)
  assert.equal(loaded2.admissions[1].admissionId, goodB)
})

test('Beta: cross-task global eventId conflict excludes BOTH tasks from knownSpendFloorUsd regardless of preassignedTasks order', () => {
  const price = { 'fixture/low': { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } }
  const runOne = {
    taskId: 'one',
    sessionId: 's1',
    started: true,
    delivered: true,
    externalAccepted: true,
    claimedDone: true,
    steps: [mkEntry({ eventId: 'shared-cross', uncachedInput: 30 })],
  }
  const runTwo = {
    taskId: 'two',
    sessionId: 's2',
    started: true,
    delivered: true,
    externalAccepted: true,
    claimedDone: true,
    steps: [{ ...mkEntry({ eventId: 'shared-cross', uncachedInput: 0 }), output: 31, billedInput: 0, total: 31 }],
  }
  const fwd = evaluateTaskCohort({ strategy: 'B', preassignedTasks: ['one', 'two'], runs: [runOne, runTwo], pricingOverrides: price })
  const rev = evaluateTaskCohort({ strategy: 'B', preassignedTasks: ['two', 'one'], runs: [runOne, runTwo], pricingOverrides: price })
  for (const c of [fwd, rev]) {
    assert.ok(c.eventConflictCount > 0)
    assert.equal(c.totalSpendUsd, null)
    assert.equal(c.knownSpendFloorUsd, 0)
    assert.deepEqual(c.rows.map((r) => r.knownSpendUsd), [0, 0])
  }
})

test('Beta: onAdmission publishes persisted receipt synchronously before next() and skips on persistence failure', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-beta-on-adm-'))
  const qs = new HostQuotaStore({ storageDir })
  const loaded = await qs.load()
  let admitFn = null
  let failSave = false
  const timeline = []
  const ctx = {
    effect: (fn) => fn(),
    on: (name, cb) => { if (name === 'llm/stream') admitFn = cb; return () => {} },
    tools: { guard: () => () => {}, include: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
  }
  wireOrchestratorHost({
    ctx,
    controller: { isToolAdmitted: () => false },
    store: {},
    telemetry: null,
    quotaPersistence: {
      ...loaded,
      onUpdate: (state) => {
        if (failSave) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        qs.saveSync(state)
        timeline.push('persisted')
      },
      onAdmission: (receipt) => {
        assert.equal(Object.isFrozen(receipt), true)
        timeline.push({ event: 'admission', ...receipt })
      },
    },
    defineTool: (x) => x,
    maxHostModelAttempts: 3,
  })
  admitFn({ requestId: 'caller-xyz' }, () => { timeline.push('next'); return 'ok' })
  assert.equal(timeline[0], 'persisted')
  assert.equal(timeline[1].event, 'admission')
  assert.match(timeline[1].admissionId, /^[0-9a-f]{64}$/)
  assert.equal(timeline[1].callerRequestId, 'caller-xyz')
  assert.equal(timeline[1].used, 1)
  assert.equal(timeline[1].remaining, 2)
  assert.equal(timeline[2], 'next')

  // Persistence failure must NOT invoke onAdmission or next()
  failSave = true
  timeline.length = 0
  assert.throws(() => admitFn({ requestId: 'caller-fail' }, () => { timeline.push('next') }), { code: 'ORCHESTRATOR_REQUEST_LIMIT' })
  assert.deepEqual(timeline, [])
})

test('Beta: appendAdmissionAuditSync logs beyond 20-entry window with GenerateOptions route context and telemetry extracts native failure.requestId', async () => {
  const { readFile } = await import('node:fs/promises')
  const storageDir = await mkdtemp(join(tmpdir(), 'orch-beta-audit-'))
  const qs = new HostQuotaStore({ storageDir })
  const loaded = await qs.load()
  let admitFn = null
  const ctx = {
    effect: (fn) => fn(),
    on: (name, cb) => { if (name === 'llm/stream') admitFn = cb; return () => {} },
    tools: { guard: () => () => {}, include: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
  }
  wireOrchestratorHost({
    ctx,
    controller: { isToolAdmitted: () => false },
    store: {},
    telemetry: null,
    quotaPersistence: {
      ...loaded,
      onUpdate: (state) => qs.saveSync(state),
      onAdmission: (receipt) => qs.appendAdmissionAuditSync(receipt),
    },
    defineTool: (x) => x,
    maxHostModelAttempts: 30,
  })
  for (let i = 1; i <= 25; i += 1) {
    admitFn({
      sessionId: 'sess-1',
      provider: 'fixture',
      model: 'work',
      reasoningEffort: 'medium',
      purpose: 'agent',
    }, () => 'ok')
  }
  const lines = (await readFile(qs.auditFilePath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 25)
  assert.equal(lines[0].action, 'llm_stream_admission')
  assert.equal(lines[0].used, 1)
  assert.equal(lines[24].used, 25)
  assert.equal(lines[24].sessionId, 'sess-1')
  assert.equal(lines[24].provider, 'fixture')
  assert.equal(lines[24].model, 'work')
  assert.equal(lines[24].reasoningEffort, 'medium')
  assert.equal(lines[24].purpose, 'agent')
  assert.equal(new Set(lines.map((l) => l.admissionId)).size, 25)

  // Native DSH rc.5 failure.requestId extraction (never fabricated when absent)
  const tDir = await mkdtemp(join(tmpdir(), 'orch-beta-fail-rid-'))
  const tel = new TelemetryStore({ storageDir: tDir })
  await tel.load()
  const e1 = tel.recordSessionEvent({ id: 'sess-1' }, {
    type: 'assistant/attempt',
    seq: 14,
    data: {
      turn: 1,
      step: 1,
      failure: { requestId: 'prov-req-123' },
      message: { source: { provider: 'fixture', model: 'work' } },
      stream: [{ type: 'usage', usage: { inputTokens: 30, outputTokens: 0 } }],
    },
  }, 'executor')
  assert.equal(e1.providerRequestId, 'prov-req-123')
  const e2 = tel.recordSessionEvent({ id: 'sess-1' }, {
    type: 'assistant/attempt',
    seq: 15,
    data: {
      turn: 1,
      step: 1,
      message: { source: { provider: 'fixture', model: 'work' } },
      stream: [{ type: 'usage', usage: { inputTokens: 31, outputTokens: 0 } }],
    },
  }, 'executor')
  assert.equal('providerRequestId' in e2, false)
})
