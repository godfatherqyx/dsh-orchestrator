import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const entryUrl = new URL('../index.js', import.meta.url).href
const hex = (n) => n.toString(16).padStart(64, '0')

function runFormalScript(storageDir, codeBody, extraArgs = []) {
  const script = `
    import { registerHooks } from 'node:module'
    import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
    import { join } from 'node:path'
    const initSym = Symbol.for('test.init')
    const peers = new Map([
      ['@deepseek-ai/cordis', 'export class Service { static init = Symbol.for("test.init"); constructor(ctx) { this.ctx = ctx } }'],
      ['@deepseek-ai/dsh-tools', 'export const defineTool = (x) => x'],
      ['@deepseek-ai/dsh-typert-protocol', 'export const bindTypertRemote = () => ({})'],
      ['@deepseek-ai/schemastery', 'const x = new Proxy({}, { get: () => () => x }); export default x'],
    ])
    const hook = registerHooks({
      resolve(spec, ctx, next) {
        return peers.has(spec)
          ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(peers.get(spec)) }
          : next(spec, ctx)
      },
    })
    const OrchestratorService = (await import(${JSON.stringify(entryUrl)})).default
    hook.deregister()
    const storageDir = process.argv[1]
    const extra = JSON.parse(process.argv[2] || '[]')
    const makeHarness = async (cfg) => {
      const streamHooks = []
      let downstream = 0
      let terminal = 0
      let consumed = 0
      streamHooks.push({ fn: (opts, next) => { downstream += 1; return next() }, prepend: false })
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: (name, fn, opts) => {
          if (name === 'llm/stream') {
            const rec = { fn, prepend: Boolean(opts?.prepend) }
            if (rec.prepend) streamHooks.unshift(rec)
            else streamHooks.push(rec)
            return () => {
              const i = streamHooks.indexOf(rec)
              if (i >= 0) streamHooks.splice(i, 1)
            }
          }
          return () => {}
        },
        effect: (fn) => fn(),
        get: () => undefined,
        agents: { list: () => [], get: () => undefined },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        llm: { listProviders: () => [] },
        remoteAccess: { allows: () => true },
        inject: () => {},
      }
      const svc = new OrchestratorService(fakeCtx, { storageDir, ...cfg })
      await svc[initSym]()
      const dispatch = async (options) => {
        let i = 0
        let callReceipt = null
        let iterReceipt = null
        const next = () => {
          if (i < streamHooks.length) return streamHooks[i++].fn(options, next)
          terminal += 1
          callReceipt = svc.getCurrentAdmissionReceipt()
          return (async function* () {
            iterReceipt = svc.getCurrentAdmissionReceipt()
            consumed += 1
            yield { type: 'done' }
          })()
        }
        try {
          const out = next()
          if (out && typeof out[Symbol.asyncIterator] === 'function') {
            for await (const _ of out) {}
          }
          return { ok: true, callReceipt, iterReceipt }
        } catch (err) {
          return { ok: false, code: err?.code || null, reason: err?.reason || null, message: err?.message || '' }
        }
      }
      const stats = () => {
        const quotaFile = svc.quotaStore?.filePath
        const auditFile = svc.quotaStore?.auditFilePath
        const diskQuota = quotaFile && existsSync(quotaFile) ? JSON.parse(readFileSync(quotaFile, 'utf8')) : null
        const auditRows = auditFile && existsSync(auditFile)
          ? readFileSync(auditFile, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
          : []
        const receiptEntries = svc.getAdmissionReceipts().entries
        return {
          downstream,
          terminal,
          consumed,
          faultState: svc.getAdmissionFaultState(),
          diskQuota,
          auditRows,
          receiptEntries,
        }
      }
      return { svc, dispatch, stats }
    }
    ${codeBody}
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, storageDir, JSON.stringify(extraArgs)], {
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, `formal script failed: ${res.stderr}`)
  return JSON.parse(res.stdout.trim().split('\n').pop())
}

test('Matrix F1-F5: strict identity contract prevents missing/invalid/omitted sessionId bypass and half-binding', async () => {
  // F1: C omitted, R omitted -> reject, 0/0/0, used=0, no pending/audit/receipt
  const d1 = await mkdtemp(join(tmpdir(), 'dsh-mat-f1-'))
  try {
    const out = runFormalScript(d1, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3 })
      const r1 = await h.dispatch({ provider: 'p', model: 'm' })
      // Subsequent healthy keyed request MUST still succeed (request-level reject, not permanent global lock)
      const r2 = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ r1, r2, stats: h.stats() }))
    `)
    assert.equal(out.r1.ok, false)
    assert.equal(out.r1.code, 'ORCHESTRATOR_REQUEST_LIMIT')
    assert.equal(out.r2.ok, true)
    assert.equal(out.r2.callReceipt.sessionId, 'Q')
    assert.equal(out.r2.iterReceipt.sessionId, 'Q')
    assert.equal(out.stats.downstream, 1)
    assert.equal(out.stats.terminal, 1)
    assert.equal(out.stats.consumed, 1)
    assert.equal(out.stats.diskQuota.used, 1)
    assert.equal(out.stats.auditRows.length, 1)
    assert.equal(out.stats.auditRows[0].sessionId, 'Q')
    assert.equal(out.stats.receiptEntries.length, 1)
    assert.equal(out.stats.receiptEntries[0].admission.sessionId, 'Q')
  } finally {
    await rm(d1, { recursive: true, force: true })
  }

  // F2: C=P, R omitted -> reject (no guessing C fallback, no half-binding)
  const d2 = await mkdtemp(join(tmpdir(), 'dsh-mat-f2-'))
  try {
    const out = runFormalScript(d2, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      const r1 = await h.dispatch({ provider: 'p', model: 'm' })
      console.log(JSON.stringify({ r1, ctrl: h.svc.getControlledSessionState('P'), stats: h.stats() }))
    `)
    assert.equal(out.r1.ok, false)
    assert.equal(out.r1.code, 'ORCHESTRATOR_REQUEST_LIMIT')
    assert.equal(out.stats.downstream, 0)
    assert.equal(out.stats.terminal, 0)
    assert.equal(out.stats.consumed, 0)
    assert.equal(out.stats.auditRows.length, 0)
    assert.equal(out.stats.receiptEntries.length, 0)
    assert.equal(out.ctrl.pendingAdmissionIds.length, 0)
  } finally {
    await rm(d2, { recursive: true, force: true })
  }

  // F3: C=P, R=P leaves pending -> restart -> both R=P and R omitted rejected; new Q allowed
  const d3 = await mkdtemp(join(tmpdir(), 'dsh-mat-f3-'))
  try {
    runFormalScript(d3, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      const r1 = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ r1, stats: h.stats() }))
    `)
    const p2 = runFormalScript(d3, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      const rP = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const rOmit = await h.dispatch({ provider: 'p', model: 'm' })
      const rQ = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ rP, rOmit, rQ, ctrlP: h.svc.getControlledSessionState('P'), stats: h.stats() }))
    `)
    assert.equal(p2.rP.ok, false)
    assert.equal(p2.rOmit.ok, false)
    assert.equal(p2.rQ.ok, true)
    assert.equal(p2.stats.downstream, 1)
    assert.equal(p2.stats.terminal, 1)
    assert.equal(p2.stats.diskQuota.used, 2)
    assert.equal(p2.ctrlP.pendingAdmissionIds.length, 1)
  } finally {
    await rm(d3, { recursive: true, force: true })
  }

  // F4: Pending persists across C removal or C switch (P pending -> restart with C=Q -> P still locked!)
  const d4 = await mkdtemp(join(tmpdir(), 'dsh-mat-f4-'))
  try {
    runFormalScript(d4, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      const r1 = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ r1 }))
    `)
    const p2 = runFormalScript(d4, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'Q' })
      const rP = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const rQ = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ rP, rQ, ctrlP: h.svc.getControlledSessionState('P'), stats: h.stats() }))
    `)
    assert.equal(p2.rP.ok, false)
    assert.equal(p2.ctrlP.coldStartLocked, true)
    assert.equal(p2.ctrlP.pendingAdmissionIds.length, 1)
    assert.equal(p2.rQ.ok, true)
    assert.equal(p2.stats.diskQuota.used, 2)
  } finally {
    await rm(d4, { recursive: true, force: true })
  }

  // F4b: No C at all, R=Q leaves pending -> restart with no C -> Q still locked
  const d4b = await mkdtemp(join(tmpdir(), 'dsh-mat-f4b-'))
  try {
    runFormalScript(d4b, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3 })
      const r1 = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ r1 }))
    `)
    const p2 = runFormalScript(d4b, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3 })
      const rQ = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
      const rR = await h.dispatch({ sessionId: 'R', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ rQ, rR, ctrlQ: h.svc.getControlledSessionState('Q'), stats: h.stats() }))
    `)
    assert.equal(p2.rQ.ok, false)
    assert.equal(p2.ctrlQ.pendingAdmissionIds.length, 1)
    assert.equal(p2.rR.ok, true)
    assert.equal(p2.stats.diskQuota.used, 2)
  } finally {
    await rm(d4b, { recursive: true, force: true })
  }

  // F5: 129-char sessionId, whitespace, reserved keys, null, empty, non-string -> rejected without truncation
  const d5 = await mkdtemp(join(tmpdir(), 'dsh-mat-f5-'))
  try {
    const out = runFormalScript(d5, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const cases = [
        ['len129', 'a'.repeat(129)],
        ['empty', ''],
        ['space', '  '],
        ['trim', ' P '],
        ['proto', '__proto__'],
        ['ctor', 'constructor'],
        ['nullVal', null],
        ['numVal', 123],
      ]
      const results = []
      for (const [label, sid] of cases) {
        const r = await h.dispatch({ sessionId: sid, provider: 'p', model: 'm' })
        results.push({ label, ok: r.ok, code: r.code })
      }
      // Healthy 128-char ID still succeeds
      const ok128 = await h.dispatch({ sessionId: 'b'.repeat(128), provider: 'p', model: 'm' })
      console.log(JSON.stringify({ results, ok128, stats: h.stats() }))
    `)
    for (const r of out.results) {
      assert.equal(r.ok, false, `${r.label} must be rejected`)
      assert.equal(r.code, 'ORCHESTRATOR_REQUEST_LIMIT')
    }
    assert.equal(out.ok128.ok, true)
    assert.equal(out.stats.downstream, 1)
    assert.equal(out.stats.diskQuota.used, 1)
  } finally {
    await rm(d5, { recursive: true, force: true })
  }
})

test('Matrix F6-F7: session recovery never clears host WAL read fault and fails closed on saveSync EIO', async () => {
  // F6: Telemetry WAL occupied by directory (EISDIR) -> session recovery MUST NOT clear lock
  const d6 = await mkdtemp(join(tmpdir(), 'dsh-mat-f6-'))
  try {
    await mkdir(join(d6, 'telemetry.json.wal.jsonl'))
    const out = runFormalScript(d6, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      const pre = h.stats().faultState
      const walFault = h.svc.telemetry.walReadFault
      const rec = h.svc.recoverControlledSession({ sessionId: 'P', reason: 'try clear wal fault', confirmExternalStop: true })
      const r1 = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ pre, walFault, rec, r1, post: h.stats() }))
    `)
    assert.equal(out.walFault, true)
    assert.equal(out.pre.locked, true)
    assert.equal(out.pre.reason, 'STRICT_TELEMETRY_WAL_READ_FAULT')
    assert.equal(out.rec.ok, false, 'session recovery MUST NOT clear host WAL read fault')
    assert.equal(out.r1.ok, false)
    assert.equal(out.post.downstream, 0)
    assert.equal(out.post.terminal, 0)
    assert.equal(out.post.diskQuota, null)
  } finally {
    await rm(d6, { recursive: true, force: true })
  }

  // F7: Cold restart with pending -> inject single saveSync EIO during recoverControlledSession -> stays locked & pending intact
  const d7 = await mkdtemp(join(tmpdir(), 'dsh-mat-f7-'))
  try {
    runFormalScript(d7, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ ok: true }))
    `)
    const out = runFormalScript(d7, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 3, controlledSessionId: 'P' })
      const orig = h.svc.quotaStore.saveSync.bind(h.svc.quotaStore)
      h.svc.quotaStore.saveSync = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) }
      const recFail = h.svc.recoverControlledSession({ sessionId: 'P', reason: 'external stop verified', confirmExternalStop: true })
      const afterFail = h.svc.getControlledSessionState('P')
      const rBlocked = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      // Restore write -> recovery now succeeds only after persistence succeeds
      h.svc.quotaStore.saveSync = orig
      const recOk = h.svc.recoverControlledSession({ sessionId: 'P', reason: 'external stop verified', confirmExternalStop: true })
      const afterOk = h.svc.getControlledSessionState('P')
      console.log(JSON.stringify({ recFail, afterFail, rBlocked, recOk, afterOk }))
    `)
    assert.equal(out.recFail.ok, false, 'recovery MUST fail when saveSync throws EIO')
    assert.equal(out.afterFail.locked, true, 'session MUST remain locked after failed recovery save')
    assert.equal(out.afterFail.pendingAdmissionIds.length, 1, 'pendingAdmissionIds MUST remain intact')
    assert.equal(out.rBlocked.ok, false)
    assert.equal(out.recOk.ok, true)
    assert.equal(out.afterOk.locked, false)
    assert.equal(out.afterOk.pendingAdmissionIds.length, 0)
  } finally {
    await rm(d7, { recursive: true, force: true })
  }
})

test('Matrix QA07-QA08: pending capacity pre-rejects #201 without dropping #1; formal close refuses wrong session owner', async () => {
  // QA07: 200 unsettled admissions remain intact; #201 is pre-rejected without dropping #1
  const d7 = await mkdtemp(join(tmpdir(), 'dsh-mat-qa07-'))
  try {
    const out = runFormalScript(d7, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 205 })
      let admitted = 0
      let firstId = null
      let lastRes = null
      for (let i = 0; i < 201; i++) {
        const r = await h.dispatch({ sessionId: 'S', provider: 'p', model: 'm' })
        if (r.ok) {
          admitted += 1
          if (!firstId) firstId = r.callReceipt.admissionId
        }
        lastRes = r
      }
      const st = h.svc.getControlledSessionState('S')
      console.log(JSON.stringify({ admitted, firstId, lastRes, pendingLen: st.pendingAdmissionIds.length, hasFirst: st.pendingAdmissionIds.includes(firstId), used: h.stats().diskQuota.used }))
    `)
    assert.equal(out.admitted, 200)
    assert.equal(out.lastRes.ok, false)
    assert.equal(out.pendingLen, 200)
    assert.equal(out.hasFirst, true, 'first unsettled admission MUST NOT be silently evicted')
    assert.equal(out.used, 200)
  } finally {
    await rm(d7, { recursive: true, force: true })
  }

  // QA08: Cross-session recordAdmissionAttempt / closeAdmissionStream rejected; cancel does not upgrade to terminal
  const d8 = await mkdtemp(join(tmpdir(), 'dsh-mat-qa08-'))
  try {
    const out = runFormalScript(d8, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 4 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const aid = r.callReceipt.admissionId
      const badAttempt = h.svc.recordAdmissionAttempt({ admissionId: aid, sessionId: 'Q', reservationId: 'res-1', transportAttemptId: 'tx-bad', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
      const okAttempt = h.svc.recordAdmissionAttempt({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', transportAttemptId: 'tx-1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
      const badClose = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'Q', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'] })
      const cancelRes = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], cancelRequested: true })
      const afterCancel = h.svc.getControlledSessionState('P')
      console.log(JSON.stringify({ badAttempt, okAttempt, badClose, cancelRes, afterCancel }))
    `)
    assert.equal(out.badAttempt.ok, false)
    assert.equal(out.okAttempt.ok, true)
    assert.equal(out.badClose.ok, false)
    assert.equal(out.afterCancel.pendingAdmissionIds.length, 1, 'cancelRequested must keep admission pending')
  } finally {
    await rm(d8, { recursive: true, force: true })
  }

  // QA08b: duplicate cancelRequested never upgrades to terminal; late attempt after terminal increments lateReceipts
  const d8b = await mkdtemp(join(tmpdir(), 'dsh-mat-qa08b-'))
  try {
    const out = runFormalScript(d8b, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 4 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const aid = r.callReceipt.admissionId
      h.svc.telemetry.recordSessionEvent({ id: 'P' }, { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 1, outputTokens: 1 } } })
      h.svc.recordAdmissionAttempt({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', transportAttemptId: 'tx-1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
      h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], cancelRequested: true })
      const s1 = h.svc.getControlledSessionState('P')
      // Replay cancel -> must stay in cancelRequested, never move to terminal
      h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], cancelRequested: true })
      const s2 = h.svc.getControlledSessionState('P')
      // Normal terminal close -> moves to terminal and settles pending
      h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], cancelRequested: false, externalTransportStopConfirmed: true })
      const s3 = h.svc.getControlledSessionState('P')
      // Late attempt after terminal -> rejected by receipt ledger and does not reopen pending
      const late = h.svc.recordAdmissionAttempt({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', transportAttemptId: 'tx-late', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
      const s4 = h.svc.getControlledSessionState('P')
      console.log(JSON.stringify({ s1, s2, s3, late, s4 }))
    `)
    assert.equal(out.s1.lifecycle.cancelRequested.length, 1)
    assert.equal(out.s1.lifecycle.terminal.length, 0)
    assert.equal(out.s2.lifecycle.cancelRequested.length, 1)
    assert.equal(out.s2.lifecycle.terminal.length, 0)
    assert.equal(out.s2.pendingAdmissionIds.length, 1)
    assert.equal(out.s3.lifecycle.terminal.length, 1)
    assert.equal(out.s3.pendingAdmissionIds.length, 0)
    assert.equal(out.late.ok, false)
    assert.equal(out.s4.pendingAdmissionIds.length, 0)
  } finally {
    await rm(d8b, { recursive: true, force: true })
  }

  // Invalid controlledSessionId & multi-reason startupFaults & cross-session admissionId conflict
  const dCfg = await mkdtemp(join(tmpdir(), 'dsh-mat-cfg-'))
  try {
    await mkdir(join(dCfg, 'telemetry.json.wal.jsonl'))
    const out = runFormalScript(dCfg, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, controlledSessionId: '__proto__' })
      const fs = h.stats().faultState
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ fs, r, stats: h.stats() }))
    `)
    assert.equal(out.fs.locked, true)
    assert.ok(out.fs.startupFaults.includes('STRICT_MISSING_ATTEMPT_LIMIT'))
    assert.ok(out.fs.startupFaults.includes('STRICT_INVALID_CONTROLLED_SESSION_ID'))
    assert.ok(out.fs.startupFaults.includes('STRICT_TELEMETRY_WAL_READ_FAULT'))
    assert.equal(out.r.ok, false)
    assert.equal(out.stats.downstream, 0)
    assert.equal(out.stats.terminal, 0)
  } finally {
    await rm(dCfg, { recursive: true, force: true })
  }

  const dConflict = await mkdtemp(join(tmpdir(), 'dsh-mat-conflict-'))
  try {
    const dupAid = hex(0x999)
    await writeFile(join(dConflict, 'host-quota.json'), JSON.stringify({
      schemaVersion: 1,
      used: 1,
      blocked: 0,
      events: [],
      controlledSessions: {
        P: { sessionId: 'P', locked: false, coldStartLocked: false, lockReason: null, faulted: false, externalTransportStopConfirmed: null, admissionIds: [dupAid], pendingAdmissionIds: [dupAid], updatedAt: 1000 },
        Q: { sessionId: 'Q', locked: false, coldStartLocked: false, lockReason: null, faulted: false, externalTransportStopConfirmed: null, admissionIds: [dupAid], pendingAdmissionIds: [dupAid], updatedAt: 1000 },
      },
    }), 'utf8')
    const out = runFormalScript(dConflict, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const fs = h.stats().faultState
      const r = await h.dispatch({ sessionId: 'R', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ fs, r, stats: h.stats() }))
    `)
    assert.equal(out.fs.locked, true)
    assert.ok(out.fs.startupFaults.includes('STRICT_CONTROLLED_SESSION_CONFLICT'))
    assert.equal(out.r.ok, false)
    assert.equal(out.stats.downstream, 0)
  } finally {
    await rm(dConflict, { recursive: true, force: true })
  }
})

test('Matrix QA09: locking controlled session during pending userQuestions.ask prevents spawn/resume after Approve', async () => {
  const { OrchestratorController } = await import('../src/state-machine.js')
  const { OrchestratorStore } = await import('../src/storage.js')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mat-qa09-'))
  let store = null
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      executionMode: 'isolated',
      requireUserApproval: true,
      planner: { provider: 'mock', model: 'plan' },
      executor: { provider: 'mock', model: 'exec' },
    })
    let locked = false
    let spawnCalls = 0
    let sendCalls = 0
    let resolveAsk
    const askPromise = new Promise((r) => { resolveAsk = r })
    const ctrl = new OrchestratorController({
      store,
      llm: { listProviders: () => [{ id: 'mock' }], listModels: () => [{ id: 'plan' }, { id: 'exec' }] },
      getUserQuestions: () => ({ ask: () => askPromise }),
      getSubagents: () => ({
        startActivation: async () => { spawnCalls += 1; return { sessionId: 'child-1' } },
        sendMessage: async () => { sendCalls += 1; return 'ok' },
      }),
      logger: { warn() {}, info() {} },
    })
    ctrl._checkControlledDispatchAllowed = () => (locked ? { ok: false, code: 'ORCHESTRATOR_REQUEST_LIMIT' } : { ok: true })
    const agent = { id: 's-race', status: 'idle', session: { id: 's-race', header: { cwd: dir } }, model: { current: () => ({ provider: 'mock', model: 'plan' }), select: () => {} } }
    ctrl.onAgentCreated(agent)
    const pending = ctrl.executeHandoff({ summary: 't', plan: 'do work', mode: 'isolated' }, { agent, callId: 'h1', signal: new AbortController().signal })
    // Lock arrives while approval UI is pending
    locked = true
    resolveAsk({ answers: [{ id: 'orchestrator-plan-review', selected: ['Approve'] }] })
    await assert.rejects(pending, { code: 'ORCHESTRATOR_REQUEST_LIMIT' })
    assert.equal(spawnCalls, 0)
    assert.equal(sendCalls, 0)
  } finally {
    await store?.flush?.().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
