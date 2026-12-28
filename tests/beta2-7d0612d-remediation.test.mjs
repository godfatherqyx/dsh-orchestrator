import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'

const entryUrl = new URL('../index.js', import.meta.url).href

function runFormal(storageDir, codeBody, { allowFail = false } = {}) {
  const script = `
    import { registerHooks } from 'node:module'
    import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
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
    const makeHarness = async (cfg, extra = {}) => {
      const streamHooks = []
      const commandHandlers = new Map()
      const eventHandlers = new Map()
      let downstream = 0
      let terminal = 0
      let consumed = 0
      streamHooks.push({ fn: (opts, next) => { downstream += 1; return next() }, prepend: false })
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        invocation: extra.invocation || { peer: { principal: { kind: 'owner' }, signal: { aborted: false } }, signal: { aborted: false } },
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
          if (!eventHandlers.has(name)) eventHandlers.set(name, [])
          eventHandlers.get(name).push(fn)
          return () => {}
        },
        effect: (fn) => fn(),
        get: () => undefined,
        agents: { list: () => [], get: () => undefined },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        llm: { listProviders: () => [] },
        remoteAccess: { allows: () => true },
        inject: (deps, fn) => {
          if (Array.isArray(deps) && deps.includes('commands')) {
            fn({
              invocation: fakeCtx.invocation,
              commands: { register: (def) => commandHandlers.set(def.name, def.handler) },
            })
          }
        },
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
          return { ok: true, callReceipt, iterReceipt, flow: '111' }
        } catch (err) {
          return { ok: false, code: err?.code || null, reason: err?.reason || null, flow: '000' }
        }
      }
      const readDiskQuota = () => {
        const f = svc.quotaStore?.filePath
        return f && existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null
      }
      const runOwnerCmd = (rawInput) => {
        const handler = commandHandlers.get('orchestrator')
        return handler({ agent: { id: 'owner-session' }, rawInput })
      }
      const counters = () => ({ downstream, terminal, consumed })
      const resetCounters = () => { downstream = 0; terminal = 0; consumed = 0 }
      return { svc, dispatch, readDiskQuota, runOwnerCmd, counters, resetCounters }
    }
    const seedValidClosePrereq = (svc, { sid = 'P', aid, rid = 'res-1', tid = 'tx-1', attemptId = 'P:1', seq = 1, usage = { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, retryOf = null, streamEnd = { kind: 'committed', seq: 1 } } = {}) => {
      svc.telemetry.recordSessionEvent({ id: sid }, { type: 'assistant/message', seq, data: { turn: 1, step: seq, usage: { inputTokens: 1, outputTokens: 1 } } })
      if (streamEnd) {
        svc.telemetry.recordAttemptStreamEnd({ sessionId: sid, attemptId, outcome: streamEnd })
      }
      return svc.recordAdmissionAttempt({
        admissionId: aid,
        sessionId: sid,
        reservationId: rid,
        transportAttemptId: tid,
        ...(retryOf ? { retryOf } : {}),
        ...(usage ? { usage } : {}),
      })
    }
    ${codeBody}
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, storageDir], {
    encoding: 'utf8',
  })
  if (!allowFail) {
    assert.equal(res.status, 0, `formal script failed: ${res.stderr}\n${res.stdout}`)
  }
  return JSON.parse(res.stdout.trim().split('\n').pop())
}

test('WP1-1: corrupt host-quota.json (events=null) preserves pending P admission across owner quota recover and restart (same/switch/omit C)', async () => {
  for (const [label, cfgNext] of [['sameC', 'P'], ['switchC', 'Q'], ['omitC', null]]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-wp1-corrupt-${label}-`))
    try {
      const c1 = cfgNext === null ? {} : { controlledSessionId: 'P' }
      const c2 = cfgNext === null ? {} : { controlledSessionId: cfgNext }
      const p1 = runFormal(dir, `
        const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5, ...${JSON.stringify(c1)} })
        const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
        console.log(JSON.stringify({ aid: r.callReceipt.admissionId, q: h.readDiskQuota() }))
      `)
      assert.equal(p1.q.used, 1)
      assert.ok(p1.q.controlledSessions.P.pendingAdmissionIds.includes(p1.aid))

      // Corrupt only top-level events -> null
      const qPath = join(dir, 'host-quota.json')
      const raw = JSON.parse(await readFile(qPath, 'utf8'))
      raw.events = null
      await writeFile(qPath, JSON.stringify(raw, null, 2), 'utf8')

      const p2 = runFormal(dir, `
        const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5, ...${JSON.stringify(c2)} })
        const preFault = h.svc.getAdmissionFaultState()
        const rec = await h.runOwnerCmd('quota recover --confirm offline audit')
        const afterMem = h.svc.getControlledSessionState('P')
        const afterDisk = h.readDiskQuota()
        console.log(JSON.stringify({ preFault, rec, afterMem, afterDisk }))
      `)
      assert.equal(p2.preFault.locked, true, `${label}: must lock on corrupt ledger`)
      assert.equal(p2.rec.kind, 'success', `${label}: owner recovery succeeds from verified backup`)
      assert.ok(p2.afterMem.pendingAdmissionIds.includes(p1.aid), `${label}: memory MUST retain pending P admission after recover`)
      assert.ok(p2.afterDisk.controlledSessions?.P?.pendingAdmissionIds?.includes(p1.aid), `${label}: disk MUST retain pending P admission after recover`)

      const p3 = runFormal(dir, `
        const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5, ...${JSON.stringify(c2)} })
        const rP = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
        const rQ = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
        console.log(JSON.stringify({ rP, rQ, stP: h.svc.getControlledSessionState('P'), used: h.readDiskQuota().used }))
      `)
      assert.equal(p3.rP.ok, false, `${label}: P MUST remain cold-locked on restart`)
      assert.equal(p3.stP.pendingAdmissionIds.includes(p1.aid), true, `${label}: old pending aid preserved`)
      assert.equal(p3.rQ.ok, true, `${label}: independent healthy Q still allowed`)
      assert.equal(p3.used, 2, `${label}: shared used=1->2`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('WP1-2: unparseable corrupt host-quota.json refuses blind owner recovery in strict mode (keeps backup & lock)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wp1-garbled-'))
  try {
    runFormal(dir, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ ok: true }))
    `)
    await writeFile(join(dir, 'host-quota.json'), '{"used":1,"broken":', 'utf8')
    const p2 = runFormal(dir, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const rec = await h.runOwnerCmd('quota recover --confirm offline audit')
      const rP = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ rec, rP, fault: h.svc.getAdmissionFaultState() }))
    `)
    assert.equal(p2.rec.kind, 'error', 'strict owner recovery must refuse unverified garbled backup')
    assert.equal(p2.rP.ok, false)
    assert.equal(p2.fault.locked, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WP1-3: owner recovery and closeAdmissionStream interleaving cannot resurrect closed pending admission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wp1-interleave-'))
  try {
    const p1 = runFormal(dir, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ aid: r.callReceipt.admissionId }))
    `)
    const p2 = runFormal(dir, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      seedValidClosePrereq(h.svc, { sid: 'P', aid: ${JSON.stringify(p1.aid)} })
      const origRecover = h.svc.quotaStore.recoverLock.bind(h.svc.quotaStore)
      let releaseRec
      let startedRec
      const startedP = new Promise((r) => { startedRec = r })
      const gateP = new Promise((r) => { releaseRec = r })
      h.svc.quotaStore.recoverLock = async (opts) => {
        const res = await origRecover(opts)
        startedRec()
        await gateP
        return res
      }
      const recPromise = h.runOwnerCmd('quota recover --confirm offline audit')
      await startedP
      const closeRes = h.svc.closeAdmissionStream({
        admissionId: ${JSON.stringify(p1.aid)},
        sessionId: 'P',
        reservationId: 'res-1',
        attemptId: 'P:1',
        seq: 1,
        coveredTransportAttemptIds: ['tx-1'],
        externalTransportStopConfirmed: true,
      })
      releaseRec()
      const recRes = await recPromise
      const memPend = h.svc.getControlledSessionState('P').pendingAdmissionIds
      const diskPend = h.readDiskQuota()?.controlledSessions?.P?.pendingAdmissionIds || []
      console.log(JSON.stringify({ closeRes, recRes, memPend, diskPend }))
    `)
    if (p2.closeRes.ok) {
      assert.deepEqual(p2.memPend, [], 'closed admission must not be resurrected in memory')
      assert.deepEqual(p2.diskPend, [], 'closed admission must not be resurrected on disk')
    } else {
      assert.equal(p2.closeRes.reason, 'RECOVERY_IN_PROGRESS', 'concurrent close must fail cleanly as retriable')
      assert.ok(p2.memPend.includes(p1.aid), 'pending stays intact when close refused')
      assert.ok(p2.diskPend.includes(p1.aid), 'disk pending stays intact when close refused')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WP1-4: ambiguous commit (replace then throw EIO) prevents closing P from overwriting disk used=2 / Q', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wp1-ambig-'))
  try {
    const out = runFormal(dir, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const rP = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      seedValidClosePrereq(h.svc, { sid: 'P', aid: rP.callReceipt.admissionId })
      const orig = h.svc.quotaStore.saveSync.bind(h.svc.quotaStore)
      h.svc.quotaStore.saveSync = (snap) => {
        orig(snap)
        throw Object.assign(new Error('EIO after rename'), { code: 'EIO' })
      }
      const rQ = await h.dispatch({ sessionId: 'Q', provider: 'p', model: 'm' })
      h.svc.quotaStore.saveSync = orig
      const beforeClose = h.readDiskQuota()
      const closeP = h.svc.closeAdmissionStream({
        admissionId: rP.callReceipt.admissionId,
        sessionId: 'P',
        reservationId: 'res-1',
        attemptId: 'P:1',
        seq: 1,
        coveredTransportAttemptIds: ['tx-1'],
        externalTransportStopConfirmed: true,
      })
      const afterClose = h.readDiskQuota()
      console.log(JSON.stringify({ rQ, beforeClose, closeP, afterClose }))
    `)
    assert.equal(out.rQ.ok, false)
    assert.equal(out.beforeClose.used, 2)
    assert.ok(out.beforeClose.controlledSessions.Q)
    assert.equal(out.closeP.ok, false, 'closing P must NOT overwrite ambiguous disk state')
    assert.equal(out.afterClose.used, 2, 'disk used=2 must NOT be dropped back to 1')
    assert.ok(out.afterClose.controlledSessions.Q, 'disk Q record must NOT be erased')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WP1-5: cross-ledger ownership conflict locks at startup; ordinary keyed history->strict blocks wrong Q claim', async () => {
  const dirConflict = await mkdtemp(join(tmpdir(), 'dsh-wp1-xconflict-'))
  try {
    const p1 = runFormal(dirConflict, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ aid: r.callReceipt.admissionId }))
    `)
    // Move P entry to Q in host-quota.json while receipt still says P
    const qPath = join(dirConflict, 'host-quota.json')
    const q = JSON.parse(await readFile(qPath, 'utf8'))
    q.controlledSessions.Q = { ...q.controlledSessions.P, sessionId: 'Q' }
    delete q.controlledSessions.P
    await writeFile(qPath, JSON.stringify(q, null, 2), 'utf8')

    const p2 = runFormal(dirConflict, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const fs = h.svc.getAdmissionFaultState()
      const rP = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const badAttempt = h.svc.recordAdmissionAttempt({ admissionId: ${JSON.stringify(p1.aid)}, sessionId: 'Q', reservationId: 'r-x', transportAttemptId: 'tx-x', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
      console.log(JSON.stringify({ fs, rP, badAttempt }))
    `)
    assert.equal(p2.fs.locked, true, 'cross-ledger ownership conflict must lock host')
    assert.ok(p2.fs.startupFaults.includes('STRICT_CONTROLLED_SESSION_CONFLICT'))
    assert.equal(p2.rP.ok, false)
    assert.equal(p2.badAttempt.ok, false)
  } finally {
    await rm(dirConflict, { recursive: true, force: true })
  }

  // Ordinary keyed history -> strict mode restart: Q must NOT claim P's admission
  const dirHist = await mkdtemp(join(tmpdir(), 'dsh-wp1-ord2strict-'))
  try {
    const p1 = runFormal(dirHist, `
      const h = await makeHarness({ strictAdmissionGate: false, persistHostQuota: true, maxHostModelAttempts: 5 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      console.log(JSON.stringify({ aid: r.callReceipt.admissionId }))
    `)
    const p2 = runFormal(dirHist, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const wrongAttempt = h.svc.recordAdmissionAttempt({ admissionId: ${JSON.stringify(p1.aid)}, sessionId: 'Q', reservationId: 'res-1', transportAttemptId: 'tx-bad', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
      const goodAttempt = seedValidClosePrereq(h.svc, { sid: 'P', aid: ${JSON.stringify(p1.aid)} })
      const goodClose = h.svc.closeAdmissionStream({ admissionId: ${JSON.stringify(p1.aid)}, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], externalTransportStopConfirmed: true })
      console.log(JSON.stringify({ wrongAttempt, goodAttempt, goodClose }))
    `)
    assert.equal(p2.wrongAttempt.ok, false, 'wrong Q attempt must be rejected on ordinary keyed receipt')
    assert.equal(p2.goodAttempt.ok, true, 'owner P attempt still succeeds')
    assert.equal(p2.goodClose.ok, true, 'owner P close still succeeds')
  } finally {
    await rm(dirHist, { recursive: true, force: true })
  }
})

test('WP2-1: close/cancel save failure propagates CLOSE_PERSIST_FAILED and preserves pending for idempotent retry (real EACCES & injected EIO)', async () => {
  // Injected EIO on close and cancel
  const dirEio = await mkdtemp(join(tmpdir(), 'dsh-wp2-eio-'))
  try {
    const out = runFormal(dirEio, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const aid = r.callReceipt.admissionId
      seedValidClosePrereq(h.svc, { sid: 'P', aid })
      const orig = h.svc.quotaStore.saveSync.bind(h.svc.quotaStore)
      h.svc.quotaStore.saveSync = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) }
      const cancelFail = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], cancelRequested: true })
      const closeFail = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], externalTransportStopConfirmed: true })
      const pendAfterFail = h.svc.getControlledSessionState('P').pendingAdmissionIds
      const lifeAfterFail = h.svc.getControlledSessionState('P').lifecycle
      h.svc.quotaStore.saveSync = orig
      const closeRetry = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], externalTransportStopConfirmed: true })
      const pendAfterRetry = h.svc.getControlledSessionState('P').pendingAdmissionIds
      const lifeAfterRetry = h.svc.getControlledSessionState('P').lifecycle
      console.log(JSON.stringify({ cancelFail, closeFail, pendAfterFail, lifeAfterFail, closeRetry, pendAfterRetry, lifeAfterRetry }))
    `)
    assert.equal(out.cancelFail.ok, false, 'cancel save failure must return ok:false')
    assert.equal(out.closeFail.ok, false, 'close save failure must return ok:false')
    assert.equal(out.closeFail.telemetryLinked, true, 'must honestly report partial telemetry link success')
    assert.equal(out.pendAfterFail.length, 1)
    assert.equal(out.lifeAfterFail.terminal.length, 0)
    assert.equal(out.closeRetry.ok, true)
    assert.equal(out.pendAfterRetry.length, 0)
    assert.equal(out.lifeAfterRetry.terminal.length, 1)
  } finally {
    await rm(dirEio, { recursive: true, force: true })
  }

  // Real directory EACCES (non-root POSIX)
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const dirPerm = await mkdtemp(join(tmpdir(), 'dsh-wp2-eacces-'))
    try {
      const p1 = runFormal(dirPerm, `
        const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
        const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
        const aid = r.callReceipt.admissionId
        seedValidClosePrereq(h.svc, { sid: 'P', aid })
        await h.svc.quotaStore.flush()
        await h.svc.telemetry.flush()
        const chmodDir = (mode) => chmodSync(storageDir, mode)
        chmodDir(0o555)
        let closeRes
        try {
          closeRes = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], externalTransportStopConfirmed: true })
        } finally {
          chmodDir(0o700)
        }
        console.log(JSON.stringify({ aid, closeRes, pend: h.svc.getControlledSessionState('P').pendingAdmissionIds }))
      `)
      assert.equal(p1.closeRes.ok, false, 'real EACCES on main ledger MUST return ok:false')
      assert.equal(p1.pend.length, 1)

      const p2 = runFormal(dirPerm, `
        const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
        const retry = h.svc.closeAdmissionStream({ admissionId: ${JSON.stringify(p1.aid)}, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], externalTransportStopConfirmed: true })
        console.log(JSON.stringify({ retry, pend: h.svc.getControlledSessionState('P').pendingAdmissionIds }))
      `)
      assert.equal(p2.retry.ok, true)
      assert.equal(p2.pend.length, 0)
    } finally {
      await chmod(dirPerm, 0o700).catch(() => {})
      await rm(dirPerm, { recursive: true, force: true })
    }
  }
})

test('WP2-2: settlement refuses externalTransportStopConfirmed=false, missing usage, broken retryOf, abandoned/wrong-seq attempt, and prevents terminal stop downgrade', async () => {
  const cases = [
    ['stopFalse', { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, retryOf: null, streamEnd: { kind: 'committed', seq: 1 }, stopConfirmed: false }],
    ['missingUsage', { usage: null, retryOf: null, streamEnd: { kind: 'committed', seq: 1 }, stopConfirmed: true }],
    ['brokenRetryOf', { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, retryOf: 'tx-missing', streamEnd: { kind: 'committed', seq: 1 }, stopConfirmed: true }],
    ['abandonedAttempt', { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, retryOf: null, streamEnd: { kind: 'abandoned' }, stopConfirmed: true }],
    ['wrongSeqAttempt', { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, retryOf: null, streamEnd: { kind: 'committed', seq: 2 }, stopConfirmed: true }],
  ]
  for (const [label, opts] of cases) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-wp2-${label}-`))
    try {
      const out = runFormal(dir, `
        const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
        const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
        const aid = r.callReceipt.admissionId
        seedValidClosePrereq(h.svc, { sid: 'P', aid, usage: ${JSON.stringify(opts.usage)}, retryOf: ${JSON.stringify(opts.retryOf)}, streamEnd: ${JSON.stringify(opts.streamEnd)} })
        const closeRes = h.svc.closeAdmissionStream({
          admissionId: aid,
          sessionId: 'P',
          reservationId: 'res-1',
          attemptId: 'P:1',
          seq: 1,
          coveredTransportAttemptIds: ['tx-1'],
          externalTransportStopConfirmed: ${JSON.stringify(opts.stopConfirmed)},
        })
        const st = h.svc.getControlledSessionState('P')
        console.log(JSON.stringify({ closeRes, pend: st.pendingAdmissionIds, life: st.lifecycle }))
      `)
      assert.equal(out.closeRes.ok, false, `${label}: close must not claim full settlement success`)
      assert.equal(out.pend.length, 1, `${label}: pending admission must stay intact`)
      assert.equal(out.life.terminal.length, 0, `${label}: must not enter terminal`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Positive control + replay cancel(false) after terminal must NOT flip stopConfirmed true->false
  const dirPos = await mkdtemp(join(tmpdir(), 'dsh-wp2-pos-'))
  try {
    const out = runFormal(dirPos, `
      const h = await makeHarness({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 5 })
      const r = await h.dispatch({ sessionId: 'P', provider: 'p', model: 'm' })
      const aid = r.callReceipt.admissionId
      seedValidClosePrereq(h.svc, { sid: 'P', aid })
      const closeOk = h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], externalTransportStopConfirmed: true })
      const st1 = h.svc.getControlledSessionState('P')
      h.svc.closeAdmissionStream({ admissionId: aid, sessionId: 'P', reservationId: 'res-1', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['tx-1'], cancelRequested: true, externalTransportStopConfirmed: false })
      const st2 = h.svc.getControlledSessionState('P')
      console.log(JSON.stringify({ closeOk, st1, st2 }))
    `)
    assert.equal(out.closeOk.ok, true)
    assert.equal(out.st1.externalTransportStopConfirmed, true)
    assert.equal(out.st2.externalTransportStopConfirmed, true, 'replay cancel(false) after terminal must NOT downgrade stopConfirmed')
  } finally {
    await rm(dirPos, { recursive: true, force: true })
  }
})

test('WP3: locked session emits zero automatic followups on error fallback and post-compaction final review (healthy control=1)', async () => {
  const llm = {
    listProviders: () => [{ id: 'local' }],
    listModels: () => [{ id: 'plan' }, { id: 'exec' }, { id: 'backup' }],
  }

  // 1. Error fallback followup
  for (const lockedAfterHandoff of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-wp3-fb-${lockedAfterHandoff}-`))
    try {
      const store = new OrchestratorStore({ storageDir: dir })
      store.scheduleSave = () => {}
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'off',
        executionMode: 'inline',
        planner: { provider: 'local', model: 'plan' },
        executor: { provider: 'local', model: 'exec' },
        fallbackExecutor: { provider: 'local', model: 'backup' },
      })
      let locked = false
      let followups = 0
      const ctrl = new OrchestratorController({ store, llm })
      ctrl._checkControlledDispatchAllowed = () => (locked ? { ok: false, code: 'ORCHESTRATOR_REQUEST_LIMIT' } : { ok: true })
      const agent = {
        id: 's-fb',
        status: 'running',
        session: { id: 's-fb', header: { cwd: dir } },
        model: {
          cur: { provider: 'local', model: 'plan' },
          current() { return this.cur },
          select(m) { this.cur = m },
        },
        followup() { followups += 1 },
        steer() { followups += 1 },
      }
      ctrl.onAgentCreated(agent)
      await ctrl.executeHandoff({ plan: 'Do work', targetFiles: ['a.js'], mode: 'inline' }, { agent, signal: new AbortController().signal })
      if (lockedAfterHandoff) locked = true
      ctrl.onSessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '429' } } } })
      assert.equal(followups, lockedAfterHandoff ? 0 : 1, `fallback followup locked=${lockedAfterHandoff}`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // 2. Post-compaction final review followup (lock arrives while compactNow is awaiting)
  for (const lockDuringCompact of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-wp3-cmp-${lockDuringCompact}-`))
    try {
      const store = new OrchestratorStore({ storageDir: dir })
      store.scheduleSave = () => {}
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'off',
        executionMode: 'inline',
        planner: { provider: 'local', model: 'plan' },
        executor: { provider: 'local', model: 'exec' },
        finalReview: 'always',
        compactBeforePlannerTokens: 20000,
      })
      let locked = false
      let followups = 0
      let resolveCompact
      const compactPromise = new Promise((r) => { resolveCompact = r })
      const ctrl = new OrchestratorController({
        store,
        llm,
        getCompaction: () => ({ compactNow: async () => compactPromise }),
      })
      ctrl._checkControlledDispatchAllowed = () => (locked ? { ok: false, code: 'ORCHESTRATOR_REQUEST_LIMIT' } : { ok: true })
      const agent = {
        id: 's-cmp',
        status: 'idle',
        session: { id: 's-cmp', header: { cwd: dir } },
        model: {
          cur: { provider: 'local', model: 'plan' },
          current() { return this.cur },
          select(m) { this.cur = m },
        },
        followup() { followups += 1 },
        steer() { followups += 1 },
      }
      ctrl.onAgentCreated(agent)
      await ctrl.executeHandoff({ plan: 'Do work', targetFiles: ['a.js'], mode: 'inline' }, { agent, signal: new AbortController().signal })
      ctrl.onSessionEvent(agent.session, { type: 'assistant/message', data: { usage: { inputTokens: 21000, outputTokens: 50 } } })
      await ctrl.onTurnStopping({ agent, turn: 1 })
      const compactTask = ctrl.onAgentStatus(agent, 'idle')
      if (lockDuringCompact) locked = true
      resolveCompact({ shadowedTokenCount: 10000 })
      await compactTask
      assert.equal(followups, lockDuringCompact ? 0 : 1, `post-compact followup locked=${lockDuringCompact}`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})
