import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdmissionReceiptLedger } from '../src/admission-receipts.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'

const ADM_1 = 'a'.repeat(64)
const ADM_2 = 'b'.repeat(64)
const ADM_3 = 'c'.repeat(64)
const ADM_UNAUDITED = 'd'.repeat(64)

test('AdmissionReceiptLedger: supports host-retry (2/2) and in-stream retry (1/1 with 2/2 transport coverage), reloads cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adm-ledger-'))
  try {
    const ledger = new AdmissionReceiptLedger({ storageDir: dir })
    const tel = new TelemetryStore({ storageDir: dir })
    await tel.load()

    // --- Track 1: host retry (2 streams, 2 admissions, 2 sends, seq 14 + 17) ---
    assert.equal(ledger.recordAdmission({
      admissionId: ADM_1, used: 1, remaining: 1, blocked: 0,
      sessionId: 'sess-h', provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium', auditPersisted: true,
    }).ok, true)
    assert.equal(ledger.recordAdmission({
      admissionId: ADM_2, used: 2, remaining: 0, blocked: 0,
      sessionId: 'sess-h', provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium', auditPersisted: true,
    }).ok, true)

    assert.equal(ledger.recordTransportAttempt({
      admissionId: ADM_1, reservationId: 'res-h', transportAttemptId: 'tx-h-1',
      intent: 'send', route: { provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium' },
      usage: { inputTokens: 21, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 },
    }).ok, true)
    assert.equal(ledger.recordTransportAttempt({
      admissionId: ADM_2, reservationId: 'res-h', transportAttemptId: 'tx-h-2', retryOf: 'tx-h-1',
      intent: 'retry', route: { provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium' },
      usage: { inputTokens: 22, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 },
    }).ok, true)

    assert.equal(ledger.closeStream({
      admissionId: ADM_1, reservationId: 'res-h', attemptId: 'sess-h:1', sessionId: 'sess-h', seq: 14,
      coveredTransportAttemptIds: ['tx-h-1'],
    }).ok, true)
    assert.equal(ledger.closeStream({
      admissionId: ADM_2, reservationId: 'res-h', attemptId: 'sess-h:2', sessionId: 'sess-h', seq: 17,
      coveredTransportAttemptIds: ['tx-h-2'],
    }).ok, true)

    // --- Track 2: in-stream retry (1 stream, 1 admission, 2 sends, seq 14) ---
    assert.equal(ledger.recordAdmission({
      admissionId: ADM_3, used: 1, remaining: 1, blocked: 0,
      sessionId: 'sess-s', provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium', auditPersisted: true,
    }).ok, true)
    assert.equal(ledger.recordTransportAttempt({
      admissionId: ADM_3, reservationId: 'res-s', transportAttemptId: 'tx-s-1', intent: 'send',
      usage: { inputTokens: 21, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 },
    }).ok, true)
    assert.equal(ledger.recordTransportAttempt({
      admissionId: ADM_3, reservationId: 'res-s', transportAttemptId: 'tx-s-2', retryOf: 'tx-s-1', intent: 'retry',
      usage: { inputTokens: 22, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 },
    }).ok, true)
    assert.equal(ledger.closeStream({
      admissionId: ADM_3, reservationId: 'res-s', attemptId: 'sess-s:1', sessionId: 'sess-s', seq: 14,
      coveredTransportAttemptIds: ['tx-s-1', 'tx-s-2'],
    }).ok, true)

    // Link explicit admissionId into TelemetryStore and cold-reload with 0 conflicts
    tel.recordSessionEvent({ id: 'sess-s' }, {
      type: 'assistant/message',
      seq: 14,
      data: { turn: 1, step: 1, usage: { inputTokens: 43, cacheReadTokens: 8, cacheWriteTokens: 4, outputTokens: 6 } },
    }, 'single', { provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium' })
    const linked = tel.linkAdmissionToStep({ sessionId: 'sess-s', seq: 14, admissionId: ADM_3, reservationId: 'res-s' })
    assert.equal(linked.ok, true)
    await tel._writeQueue
    await tel.flush()

    const tel2 = new TelemetryStore({ storageDir: dir })
    await tel2.load()
    assert.equal(tel2.walConflicts.length, 0)
    assert.equal(tel2.data.sessions['sess-s'].steps[0].admissionId, ADM_3)
    assert.equal(tel2.data.sessions['sess-s'].steps[0].reservationId, 'res-s')

    // Cold reload AdmissionReceiptLedger
    const cold = new AdmissionReceiptLedger({ storageDir: dir })
    assert.equal(cold.loadSync().ok, true)
    const s3 = cold.getSummary(ADM_3)
    assert.equal(s3.complete, true)
    assert.equal(s3.attempts.length, 2)
    assert.equal(s3.attempts[1].retryOf, 'tx-s-1')
    assert.deepEqual(s3.closure.coveredTransportAttemptIds, ['tx-s-1', 'tx-s-2'])
    assert.equal(cold.getSummary().conflicts.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AdmissionReceiptLedger: rejects unknown/unaudited admissions, duplicates, coverage mismatches, and double close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adm-neg-'))
  try {
    const ledger = new AdmissionReceiptLedger({ storageDir: dir })
    assert.equal(ledger.recordTransportAttempt({ admissionId: ADM_1, reservationId: 'r', transportAttemptId: 't1' }).reason, 'UNKNOWN_ADMISSION')

    ledger.recordAdmission({ admissionId: ADM_UNAUDITED, used: 1, remaining: 1, blocked: 0, auditPersisted: false })
    assert.equal(ledger.recordTransportAttempt({ admissionId: ADM_UNAUDITED, reservationId: 'r', transportAttemptId: 't-un' }).reason, 'AUDIT_NOT_PERSISTED')

    ledger.recordAdmission({ admissionId: ADM_1, used: 1, remaining: 1, blocked: 0, auditPersisted: true })
    assert.equal(ledger.recordTransportAttempt({ admissionId: ADM_1, reservationId: 'res-1', transportAttemptId: 'tx-1' }).ok, true)
    assert.equal(ledger.recordTransportAttempt({ admissionId: ADM_1, reservationId: 'res-1', transportAttemptId: 'tx-1' }).reason, 'DUPLICATE_TRANSPORT_ATTEMPT')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', coveredTransportAttemptIds: [] }).reason, 'COVERAGE_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', coveredTransportAttemptIds: ['tx-1', 'tx-1'] }).reason, 'DUPLICATE_COVERAGE_ID')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-wrong', coveredTransportAttemptIds: ['tx-1'] }).reason, 'RESERVATION_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', sessionId: 'sess-a', seq: 1, coveredTransportAttemptIds: ['tx-1'] }).ok, true)
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', coveredTransportAttemptIds: ['tx-1'] }).reason, 'ALREADY_CLOSED')
    assert.equal(ledger.recordTransportAttempt({ admissionId: ADM_1, reservationId: 'res-1', transportAttemptId: 'tx-late' }).reason, 'STREAM_ALREADY_CLOSED')

    // session mismatch, missing session/seq incomplete, and mutated-usage replay conflict
    ledger.recordAdmission({ admissionId: ADM_2, used: 2, remaining: 0, blocked: 0, sessionId: 'sess-ok', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_2, reservationId: 'res-2', transportAttemptId: 'tx-2', usage: { inputTokens: 10, outputTokens: 1 } })
    assert.equal(ledger.closeStream({ admissionId: ADM_2, reservationId: 'res-2', sessionId: 'sess-other', seq: 1, coveredTransportAttemptIds: ['tx-2'] }).reason, 'SESSION_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: ADM_2, reservationId: 'res-2', coveredTransportAttemptIds: ['tx-2'] }).ok, true)
    assert.equal(ledger.getSummary(ADM_2).complete, false)

    const { appendFileSync } = await import('node:fs')
    appendFileSync(ledger.filePath, `${JSON.stringify({
      type: 'transport_attempt',
      admissionId: ADM_2,
      reservationId: 'res-2',
      transportAttemptId: 'tx-2',
      usage: { inputTokens: 99, outputTokens: 1 },
    })}\n`, 'utf8')
    const cold = new AdmissionReceiptLedger({ storageDir: dir })
    assert.equal(cold.loadSync().ok, true)
    assert.ok(cold.getSummary().conflicts.some((c) => c.kind === 'transport_attempt_conflict'))
    assert.equal(cold.getSummary(ADM_2).complete, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host-wiring: undefined onAdmission return does NOT mark auditPersisted=true and getCurrentAdmissionReceipt propagates across lazy async iterator', async () => {
  const listeners = new Map()
  const handoffs = []
  const ctx = {
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
    effect(fn) { fn() },
    tools: { guard() { return () => {} }, execute: undefined },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    logger: { warn() {} },
  }
  const store = {
    getEffective: () => ({ enabled: false }),
    getSession: () => null,
    data: { sessions: {} },
  }
  const controller = {
    onAgentCreated() {}, onAgentDisposed() {}, onSessionEvent() {},
    resolveParentSessionId: () => null, isSubagentSession: () => false,
    checkGuard: () => ({ allow: true }), runtime: new Map(),
  }
  const wired = wireOrchestratorHost({
    ctx,
    defineTool: (d) => d,
    maxHostModelAttempts: 2,
    quotaPersistence: {
      used: 0, blocked: 0, events: [], admissions: [],
      onUpdate: () => {},
      onAdmission: () => undefined,
      onAdmissionHandoff: (h) => handoffs.push(h),
    },
    controller,
    store,
    telemetry: { recordSessionEvent() {} },
    canAccessSession: () => true,
  })
  const admit = listeners.get('llm/stream')
  assert.equal(wired.getCurrentAdmissionReceipt(), null)
  const seenInside = []
  const stream = admit({ sessionId: 's1', provider: 'p', model: 'm' }, () => ({
    async *[Symbol.asyncIterator]() {
      seenInside.push(wired.getCurrentAdmissionReceipt())
      await new Promise((r) => setTimeout(r, 5))
      seenInside.push(wired.getCurrentAdmissionReceipt())
      yield { type: 'text', text: 'ok' }
    },
  }))
  const chunks = []
  for await (const ch of stream) chunks.push(ch)
  assert.equal(chunks.length, 1)
  assert.equal(handoffs.length, 1)
  assert.equal(handoffs[0].auditPersisted, false)
  assert.equal(seenInside.length, 2)
  assert.equal(seenInside[0].admissionId, handoffs[0].admissionId)
  assert.equal(seenInside[1].admissionId, handoffs[0].admissionId)
  assert.equal(wired.getCurrentAdmissionReceipt(), null)
})
