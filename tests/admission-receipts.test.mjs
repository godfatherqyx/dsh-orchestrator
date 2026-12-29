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
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', attemptId: 'sess-a:1', sessionId: 'sess-a', seq: 1, coveredTransportAttemptIds: [] }).reason, 'COVERAGE_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', attemptId: 'sess-a:1', sessionId: 'sess-a', seq: 1, coveredTransportAttemptIds: ['tx-1', 'tx-1'] }).reason, 'DUPLICATE_COVERAGE_ID')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-wrong', attemptId: 'sess-a:1', sessionId: 'sess-a', seq: 1, coveredTransportAttemptIds: ['tx-1'] }).reason, 'RESERVATION_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', attemptId: 'sess-a:1', sessionId: 'sess-a', seq: 1, coveredTransportAttemptIds: ['tx-1'] }).ok, true)
    assert.equal(ledger.closeStream({ admissionId: ADM_1, reservationId: 'res-1', attemptId: 'sess-a:1', sessionId: 'sess-a', seq: 2, coveredTransportAttemptIds: ['tx-1'] }).reason, 'ALREADY_CLOSED')
    assert.equal(ledger.recordTransportAttempt({ admissionId: ADM_1, reservationId: 'res-1', transportAttemptId: 'tx-late' }).reason, 'STREAM_ALREADY_CLOSED')

    // session mismatch, missing fields refused without writing terminal record, and mutated-usage replay conflict
    ledger.recordAdmission({ admissionId: ADM_2, used: 2, remaining: 0, blocked: 0, sessionId: 'sess-ok', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_2, reservationId: 'res-2', transportAttemptId: 'tx-2', usage: { inputTokens: 10, outputTokens: 1 } })
    assert.equal(ledger.closeStream({ admissionId: ADM_2, reservationId: 'res-2', attemptId: 'sess-ok:1', sessionId: 'sess-other', seq: 1, coveredTransportAttemptIds: ['tx-2'] }).reason, 'SESSION_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: ADM_2, reservationId: 'res-2', coveredTransportAttemptIds: ['tx-2'] }).reason, 'MISSING_ATTEMPT_ID')
    assert.equal(ledger.getSummary(ADM_2).closure, null)
    assert.equal(ledger.getSummary(ADM_2).complete, false)

    // Pre-close failure leaves stream open so retry after step commits succeeds cleanly
    const ADM_RETRY_CLOSE = 'e'.repeat(64)
    ledger.recordAdmission({ admissionId: ADM_RETRY_CLOSE, used: 3, remaining: 0, blocked: 0, sessionId: 'sess-rc', auditPersisted: true })
    ledger.recordTransportAttempt({
      admissionId: ADM_RETRY_CLOSE, reservationId: 'res-rc', transportAttemptId: 'tx-rc-1',
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
    })
    const tel = new TelemetryStore({ storageDir: dir })
    await tel.load()
    const failClose = ledger.closeStream(
      { admissionId: ADM_RETRY_CLOSE, reservationId: 'res-rc', attemptId: 'sess-rc:1', sessionId: 'sess-rc', seq: 99, coveredTransportAttemptIds: ['tx-rc-1'] },
      { validateBeforeClose: (p) => tel.canLinkAdmissionToStep(p) },
    )
    assert.equal(failClose.ok, false)
    assert.equal(failClose.reason, 'STEP_NOT_FOUND')
    assert.equal(ledger.getSummary(ADM_RETRY_CLOSE).closure, null)
    tel.recordSessionEvent({ id: 'sess-rc' }, { type: 'assistant/message', seq: 99, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 2 } } })
    const okClose = ledger.closeStream(
      { admissionId: ADM_RETRY_CLOSE, reservationId: 'res-rc', attemptId: 'sess-rc:1', sessionId: 'sess-rc', seq: 99, coveredTransportAttemptIds: ['tx-rc-1'] },
      { validateBeforeClose: (p) => tel.canLinkAdmissionToStep(p) },
    )
    assert.equal(okClose.ok, true)
    assert.equal(ledger.getSummary(ADM_RETRY_CLOSE).complete, true)
    await tel._writeQueue
    await tel.flush()

    // Dangling retryOf and missing usage must NOT report complete=true
    const ADM_DANGLING = 'f'.repeat(64)
    ledger.recordAdmission({ admissionId: ADM_DANGLING, used: 4, remaining: 0, blocked: 0, sessionId: 'sess-dg', auditPersisted: true })
    ledger.recordTransportAttempt({
      admissionId: ADM_DANGLING, reservationId: 'res-dg', transportAttemptId: 'tx-dg-2', retryOf: 'tx-missing-parent',
      usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
    })
    assert.equal(ledger.closeStream({
      admissionId: ADM_DANGLING, reservationId: 'res-dg', attemptId: 'sess-dg:1', sessionId: 'sess-dg', seq: 1,
      coveredTransportAttemptIds: ['tx-dg-2'],
    }).ok, true)
    assert.equal(ledger.getSummary(ADM_DANGLING).complete, false)

    const ADM_NOUSAGE = '1'.repeat(64)
    ledger.recordAdmission({ admissionId: ADM_NOUSAGE, used: 5, remaining: 0, blocked: 0, sessionId: 'sess-nu', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_NOUSAGE, reservationId: 'res-nu', transportAttemptId: 'tx-nu-1' })
    assert.equal(ledger.closeStream({
      admissionId: ADM_NOUSAGE, reservationId: 'res-nu', attemptId: 'sess-nu:1', sessionId: 'sess-nu', seq: 1,
      coveredTransportAttemptIds: ['tx-nu-1'],
    }).ok, true)
    assert.equal(ledger.getSummary(ADM_NOUSAGE).complete, false)

    // Partial/empty/negative usage must NOT coerce to 0 and pass complete=true
    const ADM_PARTIAL = '2'.repeat(64)
    ledger.recordAdmission({ admissionId: ADM_PARTIAL, used: 6, remaining: 0, blocked: 0, sessionId: 'sess-pu', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_PARTIAL, reservationId: 'res-pu', transportAttemptId: 'tx-pu-1', usage: { inputTokens: 10 } })
    assert.equal(ledger.closeStream({
      admissionId: ADM_PARTIAL, reservationId: 'res-pu', attemptId: 'sess-pu:1', sessionId: 'sess-pu', seq: 1,
      coveredTransportAttemptIds: ['tx-pu-1'],
    }).ok, true)
    assert.equal(ledger.getSummary(ADM_PARTIAL).complete, false)

    // Valid cross-stream host retry chain with distinct reservations (R1 != R2) and distinct usages [21,4,2,3] -> [22,4,2,3]
    const ADM_X1 = '3'.repeat(64)
    const ADM_X2 = '4'.repeat(64)
    const usageFail = { inputTokens: 21, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 }
    const usageOk = { inputTokens: 22, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 }
    ledger.recordAdmission({ admissionId: ADM_X1, used: 7, remaining: 1, blocked: 0, sessionId: 'sess-xr', auditPersisted: true })
    ledger.recordAdmission({ admissionId: ADM_X2, used: 8, remaining: 0, blocked: 0, sessionId: 'sess-xr', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_X1, reservationId: 'res-xr-1', transportAttemptId: 'tx-xr-1', intent: 'send', usage: usageFail })
    ledger.recordTransportAttempt({ admissionId: ADM_X2, reservationId: 'res-xr-2', transportAttemptId: 'tx-xr-2', retryOf: 'tx-xr-1', intent: 'retry', usage: usageOk })
    assert.equal(ledger.closeStream({ admissionId: ADM_X1, reservationId: 'res-xr-1', attemptId: 'sess-xr:1', sessionId: 'sess-xr', seq: 14, coveredTransportAttemptIds: ['tx-xr-1'] }).ok, true)
    assert.equal(ledger.closeStream({ admissionId: ADM_X2, reservationId: 'res-xr-2', attemptId: 'sess-xr:2', sessionId: 'sess-xr', seq: 17, coveredTransportAttemptIds: ['tx-xr-2'] }).ok, true)
    assert.equal(ledger.getSummary(ADM_X1).complete, true)
    assert.equal(ledger.getSummary(ADM_X2).complete, true)

    // Cross-session retryOf MUST fail complete=false even when parent is closed
    const ADM_XS = '6'.repeat(64)
    ledger.recordAdmission({ admissionId: ADM_XS, used: 10, remaining: 0, blocked: 0, sessionId: 'sess-other-xr', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_XS, reservationId: 'res-xs', transportAttemptId: 'tx-xs-1', retryOf: 'tx-xr-1', intent: 'retry', usage: usageOk })
    assert.equal(ledger.closeStream({ admissionId: ADM_XS, reservationId: 'res-xs', attemptId: 'sess-other-xr:1', sessionId: 'sess-other-xr', seq: 1, coveredTransportAttemptIds: ['tx-xs-1'] }).ok, true)
    assert.equal(ledger.getSummary(ADM_XS).complete, false)

    // Historical incomplete parent (injected via JSONL) MUST make child complete=false even when child itself is well-formed
    const ADM_IP = '7'.repeat(64)
    const ADM_IC = '8'.repeat(64)
    const { appendFileSync } = await import('node:fs')
    ledger.recordAdmission({ admissionId: ADM_IP, used: 11, remaining: 1, blocked: 0, sessionId: 'sess-ip', auditPersisted: true })
    ledger.recordAdmission({ admissionId: ADM_IC, used: 12, remaining: 0, blocked: 0, sessionId: 'sess-ip', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_IP, reservationId: 'res-ip-1', transportAttemptId: 'tx-ip-1', intent: 'send', usage: usageFail })
    ledger.recordTransportAttempt({ admissionId: ADM_IC, reservationId: 'res-ip-2', transportAttemptId: 'tx-ip-2', retryOf: 'tx-ip-1', intent: 'retry', usage: usageOk })
    // Refused via API (missing attemptId)
    assert.equal(ledger.closeStream({ admissionId: ADM_IP, reservationId: 'res-ip-1', sessionId: 'sess-ip', seq: 14, coveredTransportAttemptIds: ['tx-ip-1'] }).reason, 'MISSING_ATTEMPT_ID')
    // Inject legacy incomplete stream_close directly into JSONL and reload
    appendFileSync(ledger.filePath, `${JSON.stringify({ type: 'stream_close', admissionId: ADM_IP, reservationId: 'res-ip-1', sessionId: 'sess-ip', seq: 14, coveredTransportAttemptIds: ['tx-ip-1'] })}\n`, 'utf8')
    ledger.loadSync()
    ledger.closeStream({ admissionId: ADM_IC, reservationId: 'res-ip-2', attemptId: 'sess-ip:2', sessionId: 'sess-ip', seq: 17, coveredTransportAttemptIds: ['tx-ip-2'] })
    assert.equal(ledger.getSummary(ADM_IP).complete, false)
    assert.equal(ledger.getSummary(ADM_IC).complete, false)

    // Preexisting conflict flag on telemetry step must block canLinkAdmissionToStep even with original IDs
    tel.linkAdmissionToStep({ sessionId: 'sess-rc', seq: 99, admissionId: '0'.repeat(64), reservationId: 'res-rc' })
    assert.equal(tel.canLinkAdmissionToStep({ sessionId: 'sess-rc', seq: 99, admissionId: ADM_RETRY_CLOSE, reservationId: 'res-rc' }).ok, false)
    await tel._writeQueue
    await tel.flush()

    // Self-loop retryOf must fail complete=false
    const ADM_LOOP = '5'.repeat(64)
    ledger.recordAdmission({ admissionId: ADM_LOOP, used: 9, remaining: 0, blocked: 0, sessionId: 'sess-lp', auditPersisted: true })
    ledger.recordTransportAttempt({ admissionId: ADM_LOOP, reservationId: 'res-lp', transportAttemptId: 'tx-lp-1', retryOf: 'tx-lp-1', usage: usageOk })
    assert.equal(ledger.closeStream({ admissionId: ADM_LOOP, reservationId: 'res-lp', attemptId: 'sess-lp:1', sessionId: 'sess-lp', seq: 1, coveredTransportAttemptIds: ['tx-lp-1'] }).ok, true)
    assert.equal(ledger.getSummary(ADM_LOOP).complete, false)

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
