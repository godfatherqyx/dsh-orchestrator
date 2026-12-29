import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AdmissionReceiptLedger } from '../src/admission-receipts.js'

const entryUrl = new URL('../index.js', import.meta.url).href

function runFormal(storageDir, codeBody) {
  const script = `
    import { registerHooks } from 'node:module'
    import { existsSync, readFileSync } from 'node:fs'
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
    const makeHarness = async (cfg = {}) => {
      const listeners = {}
      const agentListeners = {}
      const commands = {}
      const bind = (book) => (name, fn, opts) => {
        const list = (book[name] ??= [])
        if (opts?.prepend) list.unshift(fn)
        else list.push(fn)
        return () => {}
      }
      const agent = {
        id: 'P',
        status: 'running',
        session: { id: 'P', header: { cwd: storageDir } },
        ctx: { on: bind(agentListeners) },
        model: { current: () => ({ provider: 'local', model: 'inert' }), select() {} },
        followup() {},
        steer() {},
      }
      const invocation = {
        peer: { principal: { kind: 'owner' }, signal: new AbortController().signal },
        signal: new AbortController().signal,
      }
      const ctx = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        invocation,
        on: bind(listeners),
        effect: (f) => f(),
        get: () => undefined,
        agents: { list: () => [agent], get: (k) => (k === 'P' ? agent : undefined) },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        llm: { listProviders: () => [] },
        remoteAccess: { allows: () => true },
        inject: (keys, fn) => {
          if (keys.includes('commands')) {
            fn({ invocation, commands: { register: (def) => { commands[def.name] = def.handler } } })
          }
        },
      }
      const tally = [0, 0, 0]
      ctx.on('llm/stream', (_o, next) => { tally[0] += 1; return next() })
      const svc = new OrchestratorService(ctx, {
        storageDir,
        maxHostModelAttempts: 5,
        strictAdmissionGate: true,
        persistHostQuota: true,
        ...cfg,
      })
      await svc[initSym]()
      const stream = async (sid = 'P') => {
        const opts = Object.freeze({ sessionId: sid, provider: 'local', model: 'inert', messages: [{ role: 'user', content: 'probe' }] })
        const before = tally.slice()
        let call = null
        let err = null
        const terminal = () => {
          tally[1] += 1
          call = svc.getCurrentAdmissionReceipt()
          return (async function* () { tally[2] += 1 })()
        }
        const invoke = listeners['llm/stream'].reduceRight((next, fn) => () => fn(opts, next), terminal)
        try {
          for await (const _ of invoke()) {}
        } catch (e) {
          err = e.code || 'unexpected'
        }
        return { delta: tally.map((v, i) => v - before[i]), aid: call?.admissionId || null, err }
      }
      const sample = { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }
      const message = async (seq, sid = 'P', usage = sample) => {
        const session = sid === 'P' ? agent.session : { id: sid, header: { cwd: storageDir } }
        for (const fn of listeners['session/event']) {
          await fn(session, { type: 'assistant/message', seq, data: { turn: 1, step: seq, usage } })
        }
      }
      const end = (attemptId, outcome) => {
        agentListeners['agent/assistant-stream'][0]({ agent, frame: { type: 'end', attemptId, outcome } })
      }
      const admit = async (i) => {
        const r = await stream('P')
        const rr = svc.recordAdmissionAttempt({
          sessionId: 'P',
          admissionId: r.aid,
          transportAttemptId: 't' + i,
          reservationId: 'r' + i,
          usage: sample,
        })
        if (!rr.ok) throw new Error('recordAdmissionAttempt failed: ' + rr.reason)
        return r
      }
      const close = (aid, flags = {}) => svc.closeAdmissionStream({
        sessionId: 'P',
        admissionId: aid,
        attemptId: 'P:1',
        seq: 1,
        reservationId: 'r1',
        coveredTransportAttemptIds: ['t1'],
        externalTransportStopConfirmed: true,
        ...flags,
      })
      const recover = async () => (await commands.orchestrator({ agent: { id: 'owner-session' }, rawInput: 'quota recover --confirm offline test' })).kind
      const flushAll = async () => {
        await svc.telemetry.flush()
        await svc.quotaStore.flush()
        await svc.store.flush()
      }
      const readDisk = (aid = null) => {
        const q = JSON.parse(readFileSync(join(storageDir, 'host-quota.json'), 'utf8'))
        const bookPath = join(storageDir, 'admission-receipts.jsonl')
        const rows = existsSync(bookPath)
          ? readFileSync(bookPath, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
          : []
        const telPath = join(storageDir, 'telemetry.json')
        const tel = existsSync(telPath) ? JSON.parse(readFileSync(telPath, 'utf8')) : {}
        const pCtrl = q.controlledSessions?.P || {}
        return {
          used: q.used,
          pendingP: Array.isArray(pCtrl.pendingAdmissionIds) ? pCtrl.pendingAdmissionIds : null,
          oldP: aid ? (pCtrl.pendingAdmissionIds || []).includes(aid) : false,
          stopP: pCtrl.externalTransportStopConfirmed ?? null,
          stopCount: pCtrl.stopByAdmission ? Object.keys(pCtrl.stopByAdmission).length : 0,
          closes: aid ? rows.filter((x) => x.type === 'stream_close' && x.admissionId === aid).length : 0,
          closures: rows.filter((x) => x.type === 'stream_close').map((x) => [x.admissionId, x.attemptId, x.seq]),
          liveP: tel.sessions?.P || null,
          archP: tel.archivedLedgers?.P || null,
          retP: tel.retainedSettlements?.P || null,
        }
      }
      return { svc, stream, message, end, admit, close, recover, flushAll, readDisk }
    }
    ${codeBody}
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, storageDir], {
    encoding: 'utf8',
    timeout: 60000,
  })
  assert.equal(res.status, 0, `formal script failed: ${res.stderr}\n${res.stdout}`)
  return JSON.parse(res.stdout.trim().split('\n').pop())
}

test('R6-1: contradictory end after 5000 eviction or archive-to-live merge escalates to conflict; fresh attempt and identical replay still settle', async () => {
  for (const [label, count, lateKey] of [
    ['end4999', 4999, 'P:1'],
    ['end5000', 5000, 'P:1'],
    ['endFresh', 5000, 'fresh:1'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r6-${label}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        await h.message(1, 'P')
        const second = await h.admit(2)
        await h.message(2, 'P')
        h.end('P:1', { kind: 'committed', seq: 2 })
        for (let i = 0; i < ${count}; i += 1) h.end('other:' + i, { kind: 'committed', seq: i + 3 })
        await h.flushAll()
        console.log(JSON.stringify({ first: first.aid, second: second.aid }))
      `)
      const p2 = runFormal(dir, `
        const h = await makeHarness()
        const firstTry = h.close(${JSON.stringify(p1.first)})
        await h.flushAll()
        console.log(JSON.stringify({ firstTry }))
      `)
      assert.equal(p2.firstTry.ok, false)
      assert.equal(p2.firstTry.reason, count === 4999 ? 'ATTEMPT_SEQ_MISMATCH' : 'ATTEMPT_OUTCOME_EVICTED')

      const p3 = runFormal(dir, `
        const h = await makeHarness()
        h.end(${JSON.stringify(lateKey)}, { kind: 'committed', seq: 1 })
        await h.flushAll()
        console.log(JSON.stringify({ ok: true }))
      `)
      assert.equal(p3.ok, true)

      const p4 = runFormal(dir, `
        const h = await makeHarness()
        const retry = h.close(${JSON.stringify(p1.first)}, { attemptId: ${JSON.stringify(lateKey)} })
        await h.flushAll()
        console.log(JSON.stringify({ retry, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      if (lateKey === 'fresh:1') {
        assert.equal(p4.retry.settled, true)
        assert.equal(p4.disk.closes, 1)
        assert.equal(p4.disk.oldP, false)
      } else {
        assert.equal(p4.retry.ok, false)
        assert.equal(p4.retry.reason, 'ATTEMPT_OUTCOME_CONFLICT')
        assert.equal(p4.disk.closes, 0)
        assert.equal(p4.disk.oldP, true)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Identical replay of a previously evicted committed(1) attempt must settle cleanly
  const dirIdem = mkdtempSync(join(tmpdir(), 'dsh-r6-end-identical-'))
  try {
    const p1 = runFormal(dirIdem, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      h.end('P:1', { kind: 'committed', seq: 1 })
      for (let i = 0; i < 5000; i += 1) h.end('other:' + i, { kind: 'committed', seq: i + 3 })
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    const p2 = runFormal(dirIdem, `
      const h = await makeHarness()
      h.end('P:1', { kind: 'committed', seq: 1 })
      const res = h.close(${JSON.stringify(p1.first)})
      await h.flushAll()
      console.log(JSON.stringify({ res, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
    `)
    assert.equal(p2.res.settled, true)
    assert.equal(p2.disk.closes, 1)
    assert.equal(p2.disk.oldP, false)
  } finally {
    rmSync(dirIdem, { recursive: true, force: true })
  }

  // merged4999 / merged5000: pinned abandoned survives 5000 unpinned abandoned archive-to-live merge
  for (const count of [4999, 5000]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r6-merged-${count}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        h.end('P:1', { kind: 'abandoned' })
        const hot = h.close(first.aid)
        if (hot.reason !== 'ATTEMPT_ABANDONED') throw new Error('expected ATTEMPT_ABANDONED')
        for (let i = 1; i <= 5098; i += 1) await h.message(1, 'other-' + i)
        await h.message(1, 'P')
        const reclose = h.close(first.aid)
        if (reclose.reason !== 'ATTEMPT_ABANDONED') throw new Error('expected ATTEMPT_ABANDONED after prune')
        for (let i = 0; i < ${count}; i += 1) h.end('other:' + i, { kind: 'abandoned' })
        await h.message(1, 'one-extra')
        await h.flushAll()
        console.log(JSON.stringify({ first: first.aid }))
      `)
      const p2 = runFormal(dir, `
        const h = await makeHarness()
        const before = h.close(${JSON.stringify(p1.first)})
        h.end('P:1', { kind: 'committed', seq: 1 })
        const after = h.close(${JSON.stringify(p1.first)})
        await h.flushAll()
        console.log(JSON.stringify({ before, after, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      assert.equal(p2.before.reason, 'ATTEMPT_ABANDONED')
      assert.equal(p2.after.ok, false)
      assert.equal(p2.after.reason, 'ATTEMPT_OUTCOME_CONFLICT')
      assert.equal(p2.disk.closes, 0)
      assert.equal(p2.disk.oldP, true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R6-2: identical message replay preserves historical settlement beyond foldedWalKeys; mutated replay marks conflict and locks P', async () => {
  for (const [label, n, other, repeat] of [
    ['archStep501', 501, 100, 1],
    ['fold1501', 1501, 0, 1],
    ['retainedSame', 1, 5100, 1],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r6-${label}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        await h.message(1, 'P')
        h.end('P:1', { kind: 'committed', seq: 1 })
        const hot = h.close(first.aid)
        if (!hot.settled) throw new Error('expected settled')
        for (let i = 2; i <= ${n}; i += 1) await h.message(i, 'P')
        for (let i = 1; i <= ${other}; i += 1) await h.message(1, 'other-' + i)
        await h.flushAll()
        console.log(JSON.stringify({ first: first.aid }))
      `)
      const p2 = runFormal(dir, `
        const h = await makeHarness()
        await h.message(${repeat}, 'P')
        const link = h.svc.telemetry.hasVerifiedStepLink({ sessionId: 'P', seq: 1, admissionId: ${JSON.stringify(p1.first)}, reservationId: 'r1', attemptId: 'P:1' })
        await h.flushAll()
        console.log(JSON.stringify({ link, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      assert.equal(p2.link.ok, true, `${label}: identical replay must preserve verified link`)
      assert.equal(p2.disk.oldP, false)

      const p3 = runFormal(dir, `
        const h = await makeHarness()
        const rec = await h.recover()
        const probe = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ rec, probe, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      assert.equal(p3.rec, 'success')
      assert.deepEqual(p3.probe.delta, [1, 1, 1], `${label}: P must remain admissible`)
      assert.equal(p3.disk.oldP, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Negative control: contradictory usage on settled step 1 after folding must mark conflict & lock P
  const dirBad = mkdtempSync(join(tmpdir(), 'dsh-r6-replay-mutated-'))
  try {
    const p1 = runFormal(dirBad, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      h.end('P:1', { kind: 'committed', seq: 1 })
      h.close(first.aid)
      for (let i = 2; i <= 1501; i += 1) await h.message(i, 'P')
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    const p2 = runFormal(dirBad, `
      const h = await makeHarness()
      await h.message(1, 'P', { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 99 })
      const link = h.svc.telemetry.hasVerifiedStepLink({ sessionId: 'P', seq: 1, admissionId: ${JSON.stringify(p1.first)}, reservationId: 'r1', attemptId: 'P:1' })
      await h.flushAll()
      console.log(JSON.stringify({ link, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
    `)
    assert.equal(p2.link.ok, false)
    assert.equal(p2.disk.liveP.linkedSteps['1'].conflict, true)

    const p3 = runFormal(dirBad, `
      const h = await makeHarness()
      const probe = await h.stream('P')
      console.log(JSON.stringify({ probe, pending: h.svc.getControlledSessionState('P').pendingAdmissionIds }))
    `)
    assert.deepEqual(p3.probe.delta, [0, 0, 0])
    assert.ok(p3.pending.includes(p1.first))
  } finally {
    rmSync(dirBad, { recursive: true, force: true })
  }
})

test('R6-3: reconciliation covers >200 & >400 strict admissions and ignores explicit ordinary history', async () => {
  for (const mode of ['history201Cold', 'history201Recover']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r6-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 205 })
        const first = await h.admit(1)
        await h.message(1, 'P')
        h.end('P:1', { kind: 'committed', seq: 1 })
        h.close(first.aid, { externalTransportStopConfirmed: undefined })
        for (let i = 2; i <= 201; i += 1) {
          const r = await h.admit(i)
          await h.message(i, 'P')
          h.end('P:' + i, { kind: 'committed', seq: i })
          const res = h.close(r.aid, { attemptId: 'P:' + i, seq: i, reservationId: 'r' + i, coveredTransportAttemptIds: ['t' + i] })
          if (!res.settled) throw new Error('expected settled for ' + i)
        }
        await h.flushAll()
        console.log(JSON.stringify({ first: first.aid }))
      `)
      const qPath = join(dir, 'host-quota.json')
      const q = JSON.parse(readFileSync(qPath, 'utf8'))
      q.controlledSessions.P.pendingAdmissionIds = []
      writeFileSync(qPath, JSON.stringify(q, null, 2), 'utf8')

      if (mode === 'history201Recover') {
        runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 205 })
          await h.recover()
          await h.flushAll()
          console.log(JSON.stringify({ ok: true }))
        `)
      }
      const pEnd = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 205 })
        const before = h.svc.getControlledSessionState('P')
        const probe = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ before, probe, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      assert.deepEqual(pEnd.probe.delta, [0, 0, 0], `${mode}: must block P on unconfirmed admission #1`)
      assert.equal(pEnd.before.locked, true)
      assert.ok(pEnd.before.pendingAdmissionIds.includes(p1.first))
      assert.equal(pEnd.disk.used, 201)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // >400 confirmed strict admissions keep every stopByAdmission entry and stay unlocked
  const dir405 = mkdtempSync(join(tmpdir(), 'dsh-r6-history405-'))
  try {
    const p1 = runFormal(dir405, `
      const h = await makeHarness({ maxHostModelAttempts: 410 })
      let firstAid = null
      for (let i = 1; i <= 405; i += 1) {
        const r = await h.admit(i)
        if (i === 1) firstAid = r.aid
        await h.message(i, 'P')
        h.end('P:' + i, { kind: 'committed', seq: i })
        const res = h.close(r.aid, { attemptId: 'P:' + i, seq: i, reservationId: 'r' + i, coveredTransportAttemptIds: ['t' + i] })
        if (!res.settled) throw new Error('expected settled for ' + i)
      }
      await h.flushAll()
      console.log(JSON.stringify({ firstAid, disk: h.readDisk(firstAid) }))
    `)
    assert.equal(p1.disk.stopCount, 405)

    const p2 = runFormal(dir405, `
      const h = await makeHarness({ maxHostModelAttempts: 410 })
      const rec = await h.recover()
      const probe = await h.stream('P')
      await h.flushAll()
      console.log(JSON.stringify({ rec, probe }))
    `)
    assert.equal(p2.rec, 'success')
    assert.deepEqual(p2.probe.delta, [1, 1, 1])
  } finally {
    rmSync(dir405, { recursive: true, force: true })
  }

  // Ordinary history (strictAdmissionGate: false) must NOT be escalated into strict pending on upgrade
  const dirOrd = mkdtempSync(join(tmpdir(), 'dsh-r6-ordinary-history-'))
  try {
    runFormal(dirOrd, `
      const h = await makeHarness({ strictAdmissionGate: false, maxHostModelAttempts: 10 })
      for (let i = 1; i <= 3; i += 1) await h.stream('P')
      await h.flushAll()
      console.log(JSON.stringify({ ok: true }))
    `)
    const p2 = runFormal(dirOrd, `
      const h = await makeHarness({ strictAdmissionGate: true, maxHostModelAttempts: 10 })
      const state = h.svc.getControlledSessionState('P')
      const probe = await h.stream('P')
      console.log(JSON.stringify({ state, probe }))
    `)
    assert.deepEqual(p2.state.pendingAdmissionIds, [])
    assert.deepEqual(p2.probe.delta, [1, 1, 1])
  } finally {
    rmSync(dirOrd, { recursive: true, force: true })
  }
})

test('R6-4: receipt ledger duplicate conflicting close rows reject affected second admission in all 6 row permutations', async () => {
  const a1 = '1'.repeat(64)
  const a2 = '2'.repeat(64)
  const baseRows = [
    { type: 'admission', admissionId: a1, used: 1, remaining: 4, blocked: 0, sessionId: 'P', auditPersisted: true, strict: true },
    { type: 'transport_attempt', admissionId: a1, reservationId: 'r1', transportAttemptId: 't1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } },
    { type: 'admission', admissionId: a2, used: 2, remaining: 3, blocked: 0, sessionId: 'P', auditPersisted: true, strict: true },
    { type: 'transport_attempt', admissionId: a2, reservationId: 'r2', transportAttemptId: 't2', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } },
  ]
  const c1 = { type: 'stream_close', admissionId: a1, reservationId: 'r1', attemptId: 'P:1', sessionId: 'P', seq: 1, coveredTransportAttemptIds: ['t1'] }
  const cDup = { type: 'stream_close', admissionId: a1, reservationId: 'r1', attemptId: 'P:2', sessionId: 'P', seq: 1, coveredTransportAttemptIds: ['t1'] }
  const c2 = { type: 'stream_close', admissionId: a2, reservationId: 'r2', attemptId: 'P:2', sessionId: 'P', seq: 2, coveredTransportAttemptIds: ['t2'] }
  const perms = [
    [c1, cDup, c2],
    [c1, c2, cDup],
    [cDup, c1, c2],
    [cDup, c2, c1],
    [c2, c1, cDup],
    [c2, cDup, c1],
  ]
  for (let idx = 0; idx < perms.length; idx += 1) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r6-perm-${idx}-`))
    try {
      writeFileSync(join(dir, 'admission-receipts.jsonl'), [...baseRows, ...perms[idx]].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      const cold = new AdmissionReceiptLedger({ storageDir: dir })
      assert.equal(cold.loadSync().ok, true)
      assert.equal(cold.getSummary(a1).complete, false, `perm ${idx}: a1 must be incomplete`)
      assert.equal(cold.getSummary(a2).complete, false, `perm ${idx}: a2 must be incomplete`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Exact duplicate on a1 does NOT taint independent a2
  const dirExact = mkdtempSync(join(tmpdir(), 'dsh-r6-row-exact-'))
  try {
    writeFileSync(join(dirExact, 'admission-receipts.jsonl'), [...baseRows, c1, c1, c2].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    const cold = new AdmissionReceiptLedger({ storageDir: dirExact })
    assert.equal(cold.loadSync().ok, true)
    assert.equal(cold.getSummary(a1).complete, false)
    assert.equal(cold.getSummary(a2).complete, true)
  } finally {
    rmSync(dirExact, { recursive: true, force: true })
  }
})

test('R7-1: WAL-only recovery without snapshot restores step/usage and rejects mutated replay', async () => {
  for (const [label, token, unconfirmed] of [
    ['newWalSame', 1, false],
    ['newWalChanged', 99, false],
    ['newWalPending', 99, true],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r7-${label}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        await h.message(1, 'P')
        h.end('P:1', { kind: 'committed', seq: 1 })
        h.close(first.aid, ${unconfirmed} ? { externalTransportStopConfirmed: undefined } : {})
        await h.svc.quotaStore.flush()
        await h.svc.store.flush()
        await h.svc.telemetry._writeQueue
        console.log(JSON.stringify({ first: first.aid }))
      `)
      const p2 = runFormal(dir, `
        const h = await makeHarness()
        const cum = h.svc.telemetry.getCumulativeUsageEntries('P')
        const input = cum.entries.reduce((n, e) => n + (e.billedInput || 0), 0)
        const output = cum.entries.reduce((n, e) => n + (e.output || 0), 0)
        await h.message(1, 'P', { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: ${token} })
        const link = h.svc.telemetry.hasVerifiedStepLink({ sessionId: 'P', seq: 1, admissionId: ${JSON.stringify(p1.first)}, reservationId: 'r1', attemptId: 'P:1' })
        await h.flushAll()
        console.log(JSON.stringify({ entries: cum.entries.length, input, output, link }))
      `)
      const p3 = runFormal(dir, `
        const h = await makeHarness()
        const beforePending = h.svc.getControlledSessionState('P').pendingAdmissionIds
        const close = h.close(${JSON.stringify(p1.first)})
        const probe = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ beforePending, close, probe, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      assert.equal(p2.entries, 1, `${label}: WAL-only recovery must restore 1 step`)
      assert.equal(p2.input, 1)
      assert.equal(p2.output, 1)
      if (token === 1) {
        assert.equal(p2.link.ok, true)
        assert.equal(p3.close.settled, true)
        assert.equal(p3.disk.oldP, false)
        assert.deepEqual(p3.probe.delta, [1, 1, 1])
      } else {
        assert.equal(p2.link.ok, false)
        assert.ok(p3.beforePending.includes(p1.first), `${label}: cold start must restore disputed admission to pending`)
        assert.equal(p3.close.settled, false)
        assert.equal(p3.disk.oldP, true)
        assert.deepEqual(p3.probe.delta, [0, 0, 0])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R7-2: request-finish backfill + identical raw replay stays settled; explicit eventId E1 vs E2 conflicts symmetrically in live and archived tiers', async () => {
  const dirBackfill = mkdtempSync(join(tmpdir(), 'dsh-r7-backfill-'))
  try {
    const p1 = runFormal(dirBackfill, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      h.svc.telemetry.recordAttemptFinish({ sessionId: 'P', attemptId: 'P:1', config: { provider: 'local', model: 'inert' } })
      h.end('P:1', { kind: 'committed', seq: 1 })
      const c = h.close(first.aid)
      if (!c.settled) throw new Error('expected settled')
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    const p2 = runFormal(dirBackfill, `
      const h = await makeHarness()
      await h.message(1, 'P')
      const link = h.svc.telemetry.hasVerifiedStepLink({ sessionId: 'P', seq: 1, admissionId: ${JSON.stringify(p1.first)}, reservationId: 'r1', attemptId: 'P:1' })
      const rec = await h.recover()
      const probe = await h.stream('P')
      await h.flushAll()
      console.log(JSON.stringify({ link, rec, probe, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
    `)
    assert.equal(p2.link.ok, true)
    assert.equal(p2.rec, 'success')
    assert.equal(p2.disk.oldP, false)
    assert.deepEqual(p2.probe.delta, [1, 1, 1])
  } finally {
    rmSync(dirBackfill, { recursive: true, force: true })
  }

  for (const [label, archive] of [['liveE2', false], ['archE2', true]]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r7-${label}-`))
    try {
      const res = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        h.svc.telemetry.recordSessionEvent({ id: 'P' }, { type: 'assistant/message', seq: 1, eventId: 'E1', data: { turn: 1, step: 1, usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } } })
        h.end('P:1', { kind: 'committed', seq: 1 })
        const c1 = h.close(first.aid)
        if (!c1.settled) throw new Error('expected settled')
        if (${archive}) {
          for (let i = 1; i <= 100; i += 1) await h.message(1, 'other-' + i)
        }
        h.svc.telemetry.recordSessionEvent({ id: 'P' }, { type: 'assistant/message', seq: 1, eventId: 'E2', data: { turn: 1, step: 1, usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } } })
        const link = h.svc.telemetry.hasVerifiedStepLink({ sessionId: 'P', seq: 1, admissionId: first.aid, reservationId: 'r1', attemptId: 'P:1' })
        const c2 = h.close(first.aid)
        await h.flushAll()
        console.log(JSON.stringify({ link, c2, disk: h.readDisk(first.aid) }))
      `)
      assert.equal(res.link.ok, false, `${label}: E1 vs E2 must conflict`)
      assert.equal(res.c2.settled, false, `${label}: close must reject`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R7-3: replaying an evicted unrelated abandoned frame does not churn fresh:1 out of attemptOutcomes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-r7-fresh-evicted-'))
  try {
    const p1 = runFormal(dir, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      for (let i = 0; i < 5000; i += 1) h.end('other:' + i, { kind: 'abandoned' })
      h.end('fresh:1', { kind: 'committed', seq: 1 })
      h.end('other:0', { kind: 'abandoned' })
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    const p2 = runFormal(dir, `
      const h = await makeHarness()
      const close = h.close(${JSON.stringify(p1.first)}, { attemptId: 'fresh:1' })
      await h.flushAll()
      console.log(JSON.stringify({ close, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
    `)
    assert.equal(p2.close.settled, true)
    assert.equal(p2.disk.closes, 1)
    assert.equal(p2.disk.oldP, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R7-4: ordinary cold cancel stays out of strict pending, and legacy attemptOutcomesEvicted blocks contradictory post-upgrade close', async () => {
  const dirOrd = mkdtempSync(join(tmpdir(), 'dsh-r7-ordinary-cold-'))
  try {
    const p1 = runFormal(dirOrd, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      h.end('P:1', { kind: 'committed', seq: 1 })
      const c = h.close(first.aid)
      if (!c.settled) throw new Error('expected settled')
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    const p2 = runFormal(dirOrd, `
      const h = await makeHarness({ strictAdmissionGate: false })
      const second = await h.stream('P')
      await h.flushAll()
      console.log(JSON.stringify({ second: second.aid }))
    `)
    runFormal(dirOrd, `
      const h = await makeHarness({ strictAdmissionGate: false })
      h.svc.closeAdmissionStream({ admissionId: ${JSON.stringify(p2.second)}, sessionId: 'P', cancelRequested: true, externalTransportStopConfirmed: true })
      await h.flushAll()
      console.log(JSON.stringify({ ok: true }))
    `)
    const p4 = runFormal(dirOrd, `
      const h = await makeHarness({ strictAdmissionGate: true })
      const rec = await h.recover()
      const pendingBefore = h.svc.getControlledSessionState('P').pendingAdmissionIds
      const probe = await h.stream('P')
      const pendingAfter = h.svc.getControlledSessionState('P').pendingAdmissionIds
      console.log(JSON.stringify({ rec, pendingBefore, probe, pendingAfter }))
    `)
    assert.equal(p4.rec, 'success')
    assert.deepEqual(p4.pendingBefore, [])
    assert.deepEqual(p4.probe.delta, [1, 1, 1])
    assert.deepEqual(p4.pendingAfter, [p4.probe.aid])
    assert.ok(p1.first && p2.second)
  } finally {
    rmSync(dirOrd, { recursive: true, force: true })
  }

  // Upgrade boundary: parentOrdinaryClosed (first ordinary admission lacks strict field) must not block strict P
  const dirParentOrd = mkdtempSync(join(tmpdir(), 'dsh-r7-parent-ord-'))
  try {
    const p1 = runFormal(dirParentOrd, `
      const h = await makeHarness({ strictAdmissionGate: false })
      const first = await h.admit(1)
      await h.message(1, 'P')
      h.end('P:1', { kind: 'committed', seq: 1 })
      const c = h.close(first.aid)
      if (!c.settled) throw new Error('expected settled')
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    for (const fileName of ['admission-receipts.jsonl', 'host-quota.json.audit.jsonl']) {
      const fp = join(dirParentOrd, fileName)
      const lines = readFileSync(fp, 'utf8').split('\n').filter(Boolean).map((line) => {
        const obj = JSON.parse(line)
        delete obj.strict
        return JSON.stringify(obj)
      })
      writeFileSync(fp, lines.join('\n') + '\n', 'utf8')
    }
    const qPath = join(dirParentOrd, 'host-quota.json')
    const q = JSON.parse(readFileSync(qPath, 'utf8'))
    delete q.controlledSessions
    writeFileSync(qPath, JSON.stringify(q), 'utf8')
    const p2 = runFormal(dirParentOrd, `
      const h = await makeHarness({ strictAdmissionGate: true })
      const second = await h.admit(2)
      await h.message(2, 'P')
      h.end('P:2', { kind: 'committed', seq: 2 })
      const c = h.close(second.aid, { seq: 2, attemptId: 'P:2', reservationId: 'r2', coveredTransportAttemptIds: ['t2'] })
      if (!c.settled) throw new Error('expected settled')
      await h.flushAll()
      console.log(JSON.stringify({ second: second.aid }))
    `)
    const p3 = runFormal(dirParentOrd, `
      const h = await makeHarness({ strictAdmissionGate: true })
      const rec = await h.recover()
      const pendingBefore = h.svc.getControlledSessionState('P').pendingAdmissionIds
      const probe = await h.stream('P')
      const pendingAfter = h.svc.getControlledSessionState('P').pendingAdmissionIds
      console.log(JSON.stringify({ rec, pendingBefore, probe, pendingAfter }))
    `)
    assert.equal(p3.rec, 'success')
    assert.deepEqual(p3.pendingBefore, [])
    assert.deepEqual(p3.probe.delta, [1, 1, 1])
    assert.deepEqual(p3.pendingAfter, [p3.probe.aid])
    assert.ok(p1.first && p2.second)
  } finally {
    rmSync(dirParentOrd, { recursive: true, force: true })
  }

  // Upgrade boundary: legacy attemptOutcomesEvicted without evictedAttempts rejects post-upgrade contradictory close
  const dirUp = mkdtempSync(join(tmpdir(), 'dsh-r7-upgrade-evict-'))
  try {
    const p1 = runFormal(dirUp, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      await h.flushAll()
      console.log(JSON.stringify({ first: first.aid }))
    `)
    const telPath = join(dirUp, 'telemetry.json')
    const tel = JSON.parse(readFileSync(telPath, 'utf8'))
    tel.sessions.P.attemptOutcomesEvicted = true
    writeFileSync(telPath, JSON.stringify(tel), 'utf8')
    const p2 = runFormal(dirUp, `
      const h = await makeHarness()
      h.end('P:1', { kind: 'committed', seq: 1 })
      const close = h.close(${JSON.stringify(p1.first)})
      await h.flushAll()
      console.log(JSON.stringify({ close, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
    `)
    assert.equal(p2.close.ok, false)
    assert.equal(p2.close.reason, 'ATTEMPT_OUTCOME_EVICTED')
    assert.equal(p2.disk.closes, 0)
    assert.equal(p2.disk.oldP, true)
  } finally {
    rmSync(dirUp, { recursive: true, force: true })
  }
})
