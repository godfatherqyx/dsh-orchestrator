import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TelemetryStore } from '../src/telemetry.js'

const RC2_EVENTS = {
  mixed: [
    [['main', 1, 1, 'single', 'large', false, [100, 20, 4, 10]], ['main', 1, 2, 'planner', 'large', false, [0, 0, 0, 0]]],
    [['main', 2, 1, 'planner', 'large', false, [80, 60, 0, 15]], ['worker', 1, 1, 'executor', 'small', false, [200, 40, 2, 30], 'main']],
    [['main', 3, 1, 'executor', 'small', true, [10, 5, 0, 2]], ['main', 3, 1, 'executor', 'small', false, [150, 50, 3, 20]]],
  ],
  initial: [
    [['first', 1, 1, 'single', 'small', false, [90, 50, 1, 8]]],
    [['first', 2, 1, 'single', 'small', false, [80, 60, 2, 9]]],
    [['first', 3, 1, 'single', 'small', false, [70, 70, 3, 10]]],
  ],
  repair: [[['second', 1, 1, 'single', 'small', false, [120, 100, 0, 18]]]],
  interrupted: [[['halt', 1, 1, 'single', 'small', true, [35, 0, 0, 4]]]],
  missing: [[['gap', 1, 1, 'single', 'small', true, null], ['gap', 1, 1, 'single', 'small', false, [100, 0, 0, 9]]]],
}

const ALLOWED_STEP_KEYS = new Set([
  'ts',
  'turn',
  'step',
  'provider',
  'model',
  'role',
  'isAttempt',
  'uncachedInput',
  'cacheRead',
  'cacheWrite',
  'billedInput',
  'output',
  'reasoningTokens',
  'total',
  'cacheHitRate',
  'durationMs',
])

test('v1 telemetry wire-format lock: exact canonical WAL and snapshot contract across RC2 synthetic cases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wire-v1-'))
  const realDateNow = Date.now
  let clock = 1800000000000
  Date.now = () => ++clock
  try {
    let totalRows = 0
    let totalAttempts = 0
    let totalWorkerRows = 0
    let totalImplicitFalse = 0

    for (const [caseName, turns] of Object.entries(RC2_EVENTS)) {
      const storageDir = join(dir, caseName)
      const expectedSessions = {}

      for (const events of turns) {
        const store = new TelemetryStore({ storageDir })
        await store.load()

        for (const [id, turn, step, role, model, attempt, tokens, parent] of events) {
          const source = { provider: 'fixture', model }
          const data = { turn, step, message: { source } }
          if (tokens !== null) {
            const [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens] = tokens
            const usage = { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }
            if (attempt) data.stream = [{ chunk: { type: 'usage', usage } }]
            else data.usage = usage
          }
          store.recordSessionEvent(
            { id },
            { type: attempt ? 'assistant/attempt' : 'assistant/message', data },
            role,
            source,
            parent ? { parentSessionId: parent, workerKind: 'isolated_worker' } : null,
          )
        }

        store.scheduleSave(60000)
        await store._writeQueue
        const rawWal = (await readFile(join(storageDir, 'telemetry.json.wal.jsonl'), 'utf8')).trim()
        const wal = rawWal ? rawWal.split('\n').map((line) => JSON.parse(line)) : []
        await store.flush()
        const snapshot = JSON.parse(await readFile(join(storageDir, 'telemetry.json'), 'utf8'))

        const visible = events.filter((e) => e[6] !== null)
        assert.equal(wal.length, visible.length, `${caseName}: WAL length must match non-null usage events`)
        for (const ev of events) {
          if (ev[6] === null) {
            const gapSid = ev[0]
            if (!expectedSessions[gapSid]) expectedSessions[gapSid] = { steps: [] }
            expectedSessions[gapSid].cumulativeIncomplete = true
          }
        }

        for (let i = 0; i < visible.length; i += 1) {
          const [sid, turn, step, role, model, attempt, tokens, parent] = visible[i]
          const item = wal[i]
          assert.equal(item.sid, sid)
          const entry = item.entry
          for (const k of Object.keys(entry)) {
            assert.ok(ALLOWED_STEP_KEYS.has(k), `unexpected telemetry step key "${k}"`)
          }
          assert.equal(entry.turn, turn)
          assert.equal(entry.step, step)
          assert.equal(entry.role, role)
          assert.equal(entry.provider, 'fixture')
          assert.equal(entry.model, model)
          assert.equal(entry.uncachedInput, tokens[0])
          assert.equal(entry.cacheRead, tokens[1])
          assert.equal(entry.cacheWrite, tokens[2])
          assert.equal(entry.output, tokens[3])
          const billed = tokens[0] + tokens[1] + tokens[2]
          assert.equal(entry.billedInput, billed)
          assert.equal(entry.total, billed + tokens[3])
          assert.equal(entry.reasoningTokens, 0)
          assert.equal(entry.durationMs, 0)
          assert.equal(entry.cacheHitRate, billed > 0 ? tokens[1] / billed : null)
          if (attempt) {
            assert.equal(entry.isAttempt, true)
            totalAttempts += 1
          } else {
            assert.equal('isAttempt' in entry, false, 'ordinary message must omit isAttempt')
            totalImplicitFalse += 1
          }
          if (parent) {
            assert.deepEqual(item.meta, { parentSessionId: parent, workerKind: 'isolated_worker' })
            totalWorkerRows += 1
          } else {
            assert.equal('meta' in item, false)
          }

          if (!expectedSessions[sid]) {
            expectedSessions[sid] = {
              steps: [],
              ...(parent ? { parentSessionId: parent, workerKind: 'isolated_worker' } : {}),
            }
          }
          expectedSessions[sid].updatedAt = entry.ts
          expectedSessions[sid].steps.push(entry)
          totalRows += 1
        }

        assert.equal(snapshot.version, 1)
        assert.deepEqual(snapshot, { version: 1, sessions: expectedSessions })
      }
    }

    assert.equal(totalRows, 12)
    assert.equal(totalAttempts, 2)
    assert.equal(totalWorkerRows, 1)
    assert.equal(totalImplicitFalse, 10)
  } finally {
    Date.now = realDateNow
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
