import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdmissionReceiptLedger } from '../src/admission-receipts.js'
import { TelemetryStore } from '../src/telemetry.js'
import { stepPayloadSignature, signaturesMatch } from '../src/telemetry-ledger.js'

const hex = (n) => n.toString(16).padStart(64, '0')
const USAGE_1 = { inputTokens: 21, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 }
const USAGE_2 = { inputTokens: 22, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 }

test('Beta.2 R1: closeStream rejects missing attemptId/sessionId/seq without writing terminal record, supports idempotent retry and rejects conflicting close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-b2-r1-'))
  try {
    const ledger = new AdmissionReceiptLedger({ storageDir: dir })
    const adm = hex(1)
    ledger.recordAdmission({ admissionId: adm, used: 1, remaining: 1, blocked: 0, sessionId: 's-r1', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: adm, reservationId: 'r-1', transportAttemptId: 't-1', intent: 'send', usage: USAGE_1 })

    // 4 missing-field rejections MUST NOT persist stream_close
    assert.equal(ledger.closeStream({ admissionId: adm, reservationId: 'r-1', sessionId: 's-r1', seq: 1, coveredTransportAttemptIds: ['t-1'] }).reason, 'MISSING_ATTEMPT_ID')
    assert.equal(ledger.closeStream({ admissionId: adm, reservationId: 'r-1', attemptId: 's-r1:1', seq: 1, coveredTransportAttemptIds: ['t-1'] }).reason, 'MISSING_SESSION_ID')
    assert.equal(ledger.closeStream({ admissionId: adm, reservationId: 'r-1', attemptId: 's-r1:1', sessionId: 's-r1', coveredTransportAttemptIds: ['t-1'] }).reason, 'INVALID_SEQ')
    assert.equal(ledger.closeStream({ admissionId: adm, reservationId: 'r-1', coveredTransportAttemptIds: ['t-1'] }).ok, false)
    assert.equal(ledger.getSummary(adm).closure, null)

    // Completing original evidence succeeds once
    const first = ledger.closeStream({ admissionId: adm, reservationId: 'r-1', attemptId: 's-r1:1', sessionId: 's-r1', seq: 14, coveredTransportAttemptIds: ['t-1'] })
    assert.equal(first.ok, true)
    assert.equal(first.idempotent, undefined)
    assert.equal(ledger.getSummary(adm).complete, true)

    const linesAfterFirst = (await readFile(ledger.filePath, 'utf8')).trim().split('\n').length

    // Exact duplicate submit returns idempotent success without writing a second line
    const dup = ledger.closeStream({ admissionId: adm, reservationId: 'r-1', attemptId: 's-r1:1', sessionId: 's-r1', seq: 14, coveredTransportAttemptIds: ['t-1'] })
    assert.equal(dup.ok, true)
    assert.equal(dup.idempotent, true)
    assert.equal((await readFile(ledger.filePath, 'utf8')).trim().split('\n').length, linesAfterFirst)

    // Conflicting close MUST be rejected and never overwrite
    const conflict = ledger.closeStream({ admissionId: adm, reservationId: 'r-1', attemptId: 's-r1:1', sessionId: 's-r1', seq: 15, coveredTransportAttemptIds: ['t-1'] })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.reason, 'ALREADY_CLOSED')
    assert.equal(ledger.getSummary(adm).closure.seq, 14)

    // Cold reload keeps idempotency and single record
    const cold = new AdmissionReceiptLedger({ storageDir: dir })
    assert.equal(cold.loadSync().ok, true)
    assert.equal(cold.getSummary(adm).complete, true)
    assert.equal(cold.closeStream({ admissionId: adm, reservationId: 'r-1', attemptId: 's-r1:1', sessionId: 's-r1', seq: 14, coveredTransportAttemptIds: ['t-1'] }).idempotent, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Beta.2 R2: base WAL rows detect admissionId/reservationId conflicts in both orders, snapshot+WAL, duplicate idempotence, and 18-tuple legacy compat', async () => {
  const mkEntry = (extra) => ({
    ts: 1000, turn: 1, step: 1, seq: 14,
    provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium', role: 'single',
    uncachedInput: 21, cacheRead: 4, cacheWrite: 2, billedInput: 27, output: 3, reasoningTokens: 0, total: 30, cacheHitRate: 4 / 27, durationMs: 0,
    ...extra,
  })
  const admA = hex(0xa)
  const admB = hex(0xb)

  for (const [label, e1, e2] of [
    ['adm-AB', mkEntry({ admissionId: admA }), mkEntry({ admissionId: admB })],
    ['adm-BA', mkEntry({ admissionId: admB }), mkEntry({ admissionId: admA })],
    ['res-AB', mkEntry({ reservationId: 'res-A' }), mkEntry({ reservationId: 'res-B' })],
    ['res-BA', mkEntry({ reservationId: 'res-B' }), mkEntry({ reservationId: 'res-A' })],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-b2-r2-${label}-`))
    try {
      const tel = new TelemetryStore({ storageDir: dir })
      const lines = [
        JSON.stringify({ sid: 's-r2', entry: e1 }),
        JSON.stringify({ sid: 's-r2', entry: e2 }),
      ]
      await writeFile(tel.walPath, `${lines.join('\n')}\n`, 'utf8')
      await tel.load()
      assert.ok(tel.walConflicts.length > 0, `${label} must detect base-row conflict`)
      assert.equal(tel.data.sessions['s-r2'].cumulativeIncomplete, true, `${label} must mark cumulativeIncomplete`)
      const conflictingStep = tel.data.sessions['s-r2'].steps[0]
      if (label.startsWith('adm-')) {
        assert.equal(conflictingStep.admissionId, undefined, `${label} must clear ambiguous admissionId`)
        assert.equal(conflictingStep.admissionIdConflict, true, `${label} must flag admissionIdConflict`)
        assert.equal(tel.canLinkAdmissionToStep({ sessionId: 's-r2', seq: 14, admissionId: admA }).ok, false)
        assert.equal(tel.canLinkAdmissionToStep({ sessionId: 's-r2', seq: 14, admissionId: admB }).ok, false)
      } else {
        assert.equal(conflictingStep.reservationId, undefined, `${label} must clear ambiguous reservationId`)
        assert.equal(conflictingStep.reservationIdConflict, true, `${label} must flag reservationIdConflict`)
        assert.equal(tel.canLinkAdmissionToStep({ sessionId: 's-r2', seq: 14, admissionId: admA, reservationId: 'res-A' }).ok, false)
        assert.equal(tel.canLinkAdmissionToStep({ sessionId: 's-r2', seq: 14, admissionId: admA, reservationId: 'res-B' }).ok, false)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Snapshot A + base WAL B
  const snapDir = await mkdtemp(join(tmpdir(), 'dsh-b2-r2-snap-'))
  try {
    const tel = new TelemetryStore({ storageDir: snapDir })
    await writeFile(tel.filePath, JSON.stringify({
      version: 1,
      sessions: { 's-r2': { updatedAt: 1000, steps: [mkEntry({ admissionId: admA })] } },
    }), 'utf8')
    await writeFile(tel.walPath, `${JSON.stringify({ sid: 's-r2', entry: mkEntry({ admissionId: admB }) })}\n`, 'utf8')
    await tel.load()
    assert.ok(tel.walConflicts.length > 0)
    assert.equal(tel.data.sessions['s-r2'].cumulativeIncomplete, true)
  } finally {
    await rm(snapDir, { recursive: true, force: true })
  }

  // Duplicate identical base row counts once with 0 conflicts
  const dupDir = await mkdtemp(join(tmpdir(), 'dsh-b2-r2-dup-'))
  try {
    const tel = new TelemetryStore({ storageDir: dupDir })
    const same = JSON.stringify({ sid: 's-r2', entry: mkEntry({ admissionId: admA, reservationId: 'res-A' }) })
    await writeFile(tel.walPath, `${same}\n${same}\n`, 'utf8')
    await tel.load()
    assert.equal(tel.walConflicts.length, 0)
    assert.equal(tel.data.sessions['s-r2'].steps.length, 1)
    assert.equal(tel.data.sessions['s-r2'].cumulativeIncomplete, undefined)
  } finally {
    await rm(dupDir, { recursive: true, force: true })
  }

  // Legacy 18-tuple signature remains compatible only when candidate has no admissionId/reservationId
  const sig18 = JSON.stringify(JSON.parse(stepPayloadSignature(mkEntry({}))).slice(0, 18))
  assert.equal(signaturesMatch(sig18, stepPayloadSignature(mkEntry({}))), true)
  assert.equal(signaturesMatch(sig18, stepPayloadSignature(mkEntry({ admissionId: admA }))), false)
  assert.equal(signaturesMatch(sig18, stepPayloadSignature(mkEntry({ reservationId: 'res-A' }))), false)
})

test('Beta.2 R3: 40-hop cross-admission retry chain evaluates in linear time with zero full scans and matches hot/cold', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-b2-r3-'))
  try {
    const ledger = new AdmissionReceiptLedger({ storageDir: dir })
    const N = 40
    let prevTid = null
    for (let i = 1; i <= N; i++) {
      const adm = hex(i)
      const rid = `res-${i}`
      const tid = `tx-${i}`
      const usage = i % 2 === 1 ? USAGE_1 : USAGE_2
      assert.equal(ledger.recordAdmission({ admissionId: adm, used: i, remaining: 100 - i, blocked: 0, sessionId: 's-chain', auditPersisted: true }).ok, true)
      assert.equal(ledger.recordTransportAttempt({
        admissionId: adm,
        reservationId: rid,
        transportAttemptId: tid,
        ...(prevTid ? { retryOf: prevTid, intent: 'retry' } : { intent: 'send' }),
        usage,
      }).ok, true)
      assert.equal(ledger.closeStream({
        admissionId: adm,
        reservationId: rid,
        attemptId: `s-chain:${i}`,
        sessionId: 's-chain',
        seq: i,
        coveredTransportAttemptIds: [tid],
      }).ok, true)
      prevTid = tid
    }
    const lastAdm = hex(N)
    assert.equal(ledger.getSummary(lastAdm).complete, true)
    assert.equal(ledger.getSummary().entries.every((e) => e.complete), true)

    const cold = new AdmissionReceiptLedger({ storageDir: dir })
    assert.equal(cold.loadSync().ok, true)
    let parentLookups = 0
    const origGet = cold.transportAttempts.get.bind(cold.transportAttempts)
    cold.transportAttempts.get = (k) => { parentLookups += 1; return origGet(k) }
    assert.equal(cold.getSummary(lastAdm).complete, true)
    assert.equal(parentLookups, N - 1, `expected O(N) parent lookups (${N - 1}), got ${parentLookups}`)
    parentLookups = 0
    const full = cold.getSummary()
    assert.equal(full.entries.length, N)
    assert.equal(full.entries.every((e) => e.complete), true)
    assert.equal(parentLookups, N - 1, `expected O(N) full-summary lookups (${N - 1}), got ${parentLookups}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
