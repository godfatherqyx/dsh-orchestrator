import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
      const message = async (seq, sid = 'P') => {
        const session = sid === 'P' ? agent.session : { id: sid, header: { cwd: storageDir } }
        for (const fn of listeners['session/event']) {
          await fn(session, { type: 'assistant/message', seq, data: { turn: 1, step: seq, usage: sample } })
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
          closes: aid ? rows.filter((x) => x.type === 'stream_close' && x.admissionId === aid).length : 0,
          closures: rows.filter((x) => x.type === 'stream_close').map((x) => [x.admissionId, x.attemptId, x.seq]),
          archiveEvicted: Array.isArray(tel.archivedEvictedIds) && tel.archivedEvictedIds.includes('P'),
          pArchived: Boolean(tel.archivedLedgers && Object.hasOwn(tel.archivedLedgers, 'P')),
          pRetained: Boolean(tel.retainedSettlements && Object.hasOwn(tel.retainedSettlements, 'P')),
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

test('R5-1: whole-archive >5000 eviction preserves abandoned veto (with or without prior close) and escalates conflicting replay', async () => {
  for (const mode of ['archiveKeep', 'archiveEvict', 'archiveEvictNeverTried']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r5-arch-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        h.end('P:1', { kind: 'abandoned' })
        let hot = null
        if (${JSON.stringify(mode)} !== 'archiveEvictNeverTried') {
          hot = h.close(first.aid)
        }
        await h.flushAll()
        console.log(JSON.stringify({ aid: first.aid, hot }))
      `)
      if (p1.hot) assert.equal(p1.hot.reason, 'ATTEMPT_ABANDONED')

      runFormal(dir, `
        const h = await makeHarness()
        for (let i = 1; i <= 5098; i += 1) await h.message(1, 'other-' + i)
        await h.flushAll()
        console.log(JSON.stringify({ ok: true }))
      `)

      if (mode !== 'archiveEvictNeverTried') {
        const p3 = runFormal(dir, `
          const h = await makeHarness()
          await h.message(1, 'P')
          const close = h.close(${JSON.stringify(p1.aid)})
          await h.flushAll()
          console.log(JSON.stringify({ close }))
        `)
        assert.equal(p3.close.reason, 'ATTEMPT_ABANDONED')
      }

      const p4 = runFormal(dir, `
        const h = await makeHarness()
        const extra = ${JSON.stringify(mode)} !== 'archiveKeep'
        if (extra) {
          await h.message(1, 'one-extra')
          if (${JSON.stringify(mode)} === 'archiveEvictNeverTried') await h.message(1, 'two-extra')
        }
        await h.flushAll()
        console.log(JSON.stringify({ disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      if (mode !== 'archiveKeep') assert.equal(p4.disk.archiveEvicted, true)

      const p5 = runFormal(dir, `
        const h = await makeHarness()
        if (${JSON.stringify(mode)} === 'archiveEvictNeverTried') {
          await h.message(1, 'P')
        }
        const close = h.close(${JSON.stringify(p1.aid)})
        await h.flushAll()
        console.log(JSON.stringify({ close, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.equal(p5.close.ok, false, `${mode}: evicted archive must not settle abandoned attempt`)
      assert.equal(p5.close.reason, 'ATTEMPT_ABANDONED', `${mode}: must preserve ATTEMPT_ABANDONED reason`)
      assert.equal(p5.disk.closes, 0)
      assert.equal(p5.disk.oldP, true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Conflicting committed end after archive must escalate to ATTEMPT_OUTCOME_CONFLICT
  const dirConflict = mkdtempSync(join(tmpdir(), 'dsh-r5-arch-conflict-'))
  try {
    const out = runFormal(dirConflict, `
      const h = await makeHarness()
      const first = await h.admit(1)
      h.end('P:1', { kind: 'abandoned' })
      for (let i = 1; i <= 100; i += 1) await h.message(1, 'other-' + i)
      await h.message(1, 'P')
      h.end('P:1', { kind: 'committed', seq: 1 })
      const close = h.close(first.aid)
      await h.flushAll()
      console.log(JSON.stringify({ close, disk: h.readDisk(first.aid) }))
    `)
    assert.equal(out.close.ok, false)
    assert.equal(out.close.reason, 'ATTEMPT_OUTCOME_CONFLICT')
    assert.equal(out.disk.closes, 0)
    assert.equal(out.disk.oldP, true)
  } finally {
    rmSync(dirConflict, { recursive: true, force: true })
  }
})

test('R5-2: linked-outcome 5000-frame eviction cannot bind one attempt to two different steps; receipt ledger enforces unique bindings', async () => {
  for (const mode of ['bound4999', 'bound5000', 'unlinked5000']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r5-bound-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        await h.message(1, 'P')
        const second = await h.admit(2)
        await h.message(2, 'P')
        h.end('P:1', { kind: 'committed', seq: 2 })
        if (${JSON.stringify(mode)} !== 'unlinked5000') {
          const s2 = h.close(second.aid, { seq: 2, attemptId: 'P:1', reservationId: 'r2', coveredTransportAttemptIds: ['t2'] })
          if (!s2.settled) throw new Error('second close failed: ' + JSON.stringify(s2))
        }
        const count = Number(${JSON.stringify(mode)}.slice(-4))
        for (let i = 0; i < count; i += 1) h.end('other:' + i, { kind: 'committed', seq: i + 3 })
        await h.flushAll()
        console.log(JSON.stringify({ first: first.aid, second: second.aid }))
      `)
      const p2 = runFormal(dir, `
        const h = await makeHarness()
        const close = h.close(${JSON.stringify(p1.first)})
        await h.flushAll()
        console.log(JSON.stringify({ close, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      const expected = mode === 'unlinked5000' ? 'ATTEMPT_OUTCOME_EVICTED' : 'ATTEMPT_SEQ_MISMATCH'
      assert.equal(p2.close.ok, false)
      assert.equal(p2.close.reason, expected)
      assert.equal(p2.disk.closes, 0)
      assert.equal(p2.disk.oldP, true)
      if (mode !== 'unlinked5000') {
        assert.deepEqual(p2.disk.closures, [[p1.second, 'P:1', 2]])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Direct AdmissionReceiptLedger cross-admission attempt/step collision & cold JSONL conflict detection
  const dirLed = mkdtempSync(join(tmpdir(), 'dsh-r5-receipt-bind-'))
  try {
    const a1 = '1'.repeat(64)
    const a2 = '2'.repeat(64)
    const a3 = '3'.repeat(64)
    const ledger = new AdmissionReceiptLedger({ storageDir: dirLed })
    for (const [i, aid] of [[1, a1], [2, a2], [3, a3]]) {
      assert.equal(ledger.recordAdmission({ admissionId: aid, used: i, remaining: 5 - i, blocked: 0, sessionId: 'P', auditPersisted: true }).ok, true)
      assert.equal(ledger.recordTransportAttempt({ admissionId: aid, sessionId: 'P', reservationId: 'r' + i, transportAttemptId: 't' + i, usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } }).ok, true)
    }
    assert.equal(ledger.closeStream({ admissionId: a1, sessionId: 'P', reservationId: 'r1', attemptId: 'P:1', seq: 2, coveredTransportAttemptIds: ['t1'] }).ok, true)
    assert.equal(ledger.closeStream({ admissionId: a2, sessionId: 'P', reservationId: 'r2', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['t2'] }).reason, 'ATTEMPT_SEQ_MISMATCH')
    assert.equal(ledger.closeStream({ admissionId: a2, sessionId: 'P', reservationId: 'r2', attemptId: 'P:1', seq: 2, coveredTransportAttemptIds: ['t2'] }).reason, 'ADMISSION_ID_CONFLICT')
    assert.equal(ledger.closeStream({ admissionId: a3, sessionId: 'P', reservationId: 'r3', attemptId: 'P:9', seq: 2, coveredTransportAttemptIds: ['t3'] }).reason, 'ADMISSION_ID_CONFLICT')

    // Raw JSONL tamper injecting a cross-admission duplicate attempt binding must flag conflicts on reload
    appendFileSync(ledger.filePath, `${JSON.stringify({ type: 'stream_close', admissionId: a2, sessionId: 'P', reservationId: 'r2', attemptId: 'P:1', seq: 1, coveredTransportAttemptIds: ['t2'] })}\n`, 'utf8')
    const cold = new AdmissionReceiptLedger({ storageDir: dirLed })
    assert.equal(cold.loadSync().ok, true)
    assert.ok(cold.conflicts.some((c) => c.kind === 'attempt_closure_conflict'))
    assert.equal(cold.getSummary(a1).complete, false)
    assert.equal(cold.getSummary(a2).complete, false)
  } finally {
    rmSync(dirLed, { recursive: true, force: true })
  }
})

test('R5-3: per-admission stop proof never borrows another admission stop; freshPending stays null in memory, disk, and cold load', async () => {
  for (const mode of ['pairUnknownEmpty', 'pairUnknownCold', 'pairTrue']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r5-stop-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        await h.message(1, 'P')
        h.end('P:1', { kind: 'committed', seq: 1 })
        const flag = ${JSON.stringify(mode)} === 'pairTrue' ? true : undefined
        h.close(first.aid, { externalTransportStopConfirmed: flag })
        const second = await h.admit(2)
        await h.message(2, 'P')
        h.end('P:2', { kind: 'committed', seq: 2 })
        h.close(second.aid, { seq: 2, attemptId: 'P:2', reservationId: 'r2', coveredTransportAttemptIds: ['t2'] })
        await h.flushAll()
        console.log(JSON.stringify({ first: first.aid, second: second.aid }))
      `)
      if (mode !== 'pairTrue') {
        const qPath = join(dir, 'host-quota.json')
        const q = JSON.parse(readFileSync(qPath, 'utf8'))
        q.controlledSessions.P.pendingAdmissionIds = []
        writeFileSync(qPath, JSON.stringify(q, null, 2), 'utf8')
      }
      if (mode === 'pairUnknownEmpty') {
        runFormal(dir, `
          const h = await makeHarness()
          await h.recover()
          await h.flushAll()
          console.log(JSON.stringify({ ok: true }))
        `)
      }
      const pEnd = runFormal(dir, `
        const h = await makeHarness()
        const before = h.svc.getControlledSessionState('P')
        const probe = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ before, probe, disk: h.readDisk(${JSON.stringify(p1.first)}) }))
      `)
      if (mode === 'pairTrue') {
        assert.deepEqual(pEnd.probe.delta, [1, 1, 1])
      } else {
        assert.deepEqual(pEnd.probe.delta, [0, 0, 0], `${mode}: must block P when first admission lacks per-ID stop`)
        assert.equal(pEnd.before.locked, true)
        assert.equal(pEnd.before.stopP ?? pEnd.before.externalTransportStopConfirmed, null)
        assert.ok(pEnd.before.pendingAdmissionIds.includes(p1.first))
        assert.equal(pEnd.disk.used, 2)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // freshPending: second unconfirmed pending admission must clear in-memory stop to null
  const dirFresh = mkdtempSync(join(tmpdir(), 'dsh-r5-fresh-'))
  try {
    const p1 = runFormal(dirFresh, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      h.end('P:1', { kind: 'committed', seq: 1 })
      const c1 = h.close(first.aid)
      if (!c1.settled) throw new Error('expected settled')
      const fresh = await h.stream('P')
      const memStop = h.svc.getControlledSessionState('P').externalTransportStopConfirmed
      await h.flushAll()
      console.log(JSON.stringify({ memStop, fresh: fresh.aid, disk: h.readDisk(fresh.aid) }))
    `)
    const p2 = runFormal(dirFresh, `
      const h = await makeHarness()
      console.log(JSON.stringify({ coldStop: h.svc.getControlledSessionState('P').externalTransportStopConfirmed }))
    `)
    assert.equal(p1.memStop, null)
    assert.equal(p1.disk.stopP, null)
    assert.equal(p2.coldStop, null)
  } finally {
    rmSync(dirFresh, { recursive: true, force: true })
  }
})

test('R5-4: settled admissions stay settled across step folding, archiving, and archive eviction; unlinked folded step cannot forge closure', async () => {
  for (const mode of ['settled99', 'settled100', 'settled1000Steps', 'settled5101']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-r5-settle-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness()
        const first = await h.admit(1)
        await h.message(1, 'P')
        h.end('P:1', { kind: 'committed', seq: 1 })
        const hot = h.close(first.aid)
        if (!hot.settled) throw new Error('expected settled')
        if (${JSON.stringify(mode)} === 'settled99') {
          for (let i = 1; i <= 99; i += 1) await h.message(1, 'other-' + i)
        } else if (${JSON.stringify(mode)} === 'settled100') {
          for (let i = 1; i <= 100; i += 1) await h.message(1, 'other-' + i)
        } else if (${JSON.stringify(mode)} === 'settled1000Steps') {
          for (let i = 2; i <= 1005; i += 1) await h.message(i, 'P')
        } else if (${JSON.stringify(mode)} === 'settled5101') {
          for (let i = 1; i <= 5101; i += 1) await h.message(1, 'other-' + i)
        }
        await h.flushAll()
        console.log(JSON.stringify({ aid: first.aid, disk: h.readDisk(first.aid) }))
      `)
      const p2 = runFormal(dir, `
        const h = await makeHarness()
        const before = h.svc.getControlledSessionState('P')
        const rec = await h.recover()
        const replay = h.close(${JSON.stringify(p1.aid)})
        const probe = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ before, rec, replay, probe, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.deepEqual(p2.before.pendingAdmissionIds, [], `${mode}: settled admission must not be resurrected`)
      assert.equal(p2.rec, 'success')
      assert.equal(p2.replay.ok, true, `${mode}: idempotent close replay must succeed`)
      assert.equal(p2.replay.settled, true)
      assert.equal(p2.replay.idempotent, true)
      assert.deepEqual(p2.probe.delta, [1, 1, 1], `${mode}: P must remain admissible`)
      assert.equal(p2.disk.oldP, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Negative control: unlinked step archived + forged stream_close + emptied pendingAdmissionIds MUST restore pending & block P
  const dirForge = mkdtempSync(join(tmpdir(), 'dsh-r5-forge-'))
  try {
    const p1 = runFormal(dirForge, `
      const h = await makeHarness()
      const first = await h.admit(1)
      await h.message(1, 'P')
      for (let i = 1; i <= 100; i += 1) await h.message(1, 'other-' + i)
      await h.flushAll()
      console.log(JSON.stringify({ aid: first.aid }))
    `)
    const qPath = join(dirForge, 'host-quota.json')
    const q = JSON.parse(readFileSync(qPath, 'utf8'))
    q.controlledSessions.P.pendingAdmissionIds = []
    q.controlledSessions.P.stopByAdmission = { [p1.aid]: true }
    q.controlledSessions.P.externalTransportStopConfirmed = true
    writeFileSync(qPath, JSON.stringify(q, null, 2), 'utf8')
    appendFileSync(join(dirForge, 'admission-receipts.jsonl'), `${JSON.stringify({
      type: 'stream_close',
      admissionId: p1.aid,
      reservationId: 'r1',
      attemptId: 'P:1',
      sessionId: 'P',
      seq: 1,
      coveredTransportAttemptIds: ['t1'],
    })}\n`, 'utf8')

    const p2 = runFormal(dirForge, `
      const h = await makeHarness()
      const before = h.svc.getControlledSessionState('P')
      const probe = await h.stream('P')
      console.log(JSON.stringify({ before, probe }))
    `)
    assert.ok(p2.before.pendingAdmissionIds.includes(p1.aid), 'unlinked forged close must restore pending')
    assert.deepEqual(p2.probe.delta, [0, 0, 0])
  } finally {
    rmSync(dirForge, { recursive: true, force: true })
  }
})
