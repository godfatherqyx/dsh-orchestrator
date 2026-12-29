import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const entryUrl = new URL('../index.js', import.meta.url).href

function runFormal(storageDir, codeBody) {
  const script = `
    import { registerHooks } from 'node:module'
    import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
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

    const makeHarness = async (cfg, { readFault = false } = {}) => {
      const listeners = {}
      const agentListeners = {}
      const commands = {}
      const tally = [0, 0, 0]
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
          if (Array.isArray(keys) && keys.includes('commands')) {
            fn({ invocation, commands: { register: (def) => { commands[def.name] = def.handler } } })
          }
        },
      }
      ctx.on('llm/stream', (_o, next) => { tally[0] += 1; return next() })
      const svc = new OrchestratorService(ctx, { storageDir, ...cfg })
      const qfile = join(storageDir, 'host-quota.json')
      if (readFault) {
        chmodSync(qfile, 0o000)
        try {
          await svc[initSym]()
        } finally {
          chmodSync(qfile, 0o600)
        }
      } else {
        await svc[initSym]()
      }

      const stream = async (sid) => {
        const opts = Object.freeze({
          sessionId: sid,
          provider: 'local',
          model: 'inert',
          messages: [{ role: 'user', content: 'offline probe' }],
        })
        const before = tally.slice()
        let call = null
        let iter = null
        let err = null
        const terminal = () => {
          tally[1] += 1
          call = svc.getCurrentAdmissionReceipt()
          return (async function* () {
            tally[2] += 1
            iter = svc.getCurrentAdmissionReceipt()
          })()
        }
        const invoke = listeners['llm/stream'].reduceRight((next, fn) => () => fn(opts, next), terminal)
        try {
          for await (const _ of invoke()) { /* empty sentinel */ }
        } catch (e) {
          err = e?.code || 'unexpected'
        }
        return {
          delta: tally.map((v, i) => v - before[i]),
          aid: call?.admissionId || null,
          iterAid: iter?.admissionId || null,
          err,
        }
      }
      const emitAssistantMessage = async (seq = 1, usage = { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }) => {
        for (const fn of (listeners['session/event'] || [])) {
          await fn(agent.session, { type: 'assistant/message', seq, data: { turn: 1, step: seq, usage } })
        }
      }
      const emitStreamEnd = (attemptId, outcome) => {
        agentListeners['agent/assistant-stream'][0]({ agent, frame: { type: 'end', attemptId, outcome } })
      }
      const recover = async () => commands.orchestrator({ agent: { id: 'owner-session' }, rawInput: 'quota recover --confirm offline owner review' })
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
      const readDisk = (aid = null) => {
        const q = existsSync(qfile) ? JSON.parse(readFileSync(qfile, 'utf8')) : null
        const bfile = join(storageDir, 'admission-receipts.jsonl')
        const recs = existsSync(bfile) ? readFileSync(bfile, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l)) : []
        const m = q?.controlledSessions || {}
        const pendingP = Array.isArray(m.P?.pendingAdmissionIds) ? m.P.pendingAdmissionIds : null
        return {
          used: q?.used ?? q?.recoveredUsedFloor ?? null,
          corruptLocked: Boolean(q?.corruptLocked),
          pendingP,
          oldP: Boolean(aid && pendingP && pendingP.includes(aid)),
          stopP: m.P?.externalTransportStopConfirmed ?? null,
          stopQ: m.Q?.externalTransportStopConfirmed ?? null,
          closes: aid ? recs.filter((x) => x.type === 'stream_close' && x.admissionId === aid).length : 0,
          admissions: recs.filter((x) => x.type === 'admission').length,
        }
      }
      const flushAll = async () => {
        await svc.telemetry.flush()
        await svc.quotaStore.flush()
        await svc.store.flush()
      }
      return { svc, stream, emitAssistantMessage, emitStreamEnd, recover, close, readDisk, flushAll }
    }

    ${codeBody}
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, storageDir], { encoding: 'utf8' })
  assert.equal(res.status, 0, `formal script failed:\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`)
  return JSON.parse(res.stdout.trim().split('\n').pop())
}

const isNonRootPosix = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

test('WP1-1: usage floor preserved across eventsDefault, eventsReordered, usedNull; usedNullNoWitness refuses blind recover', async () => {
  for (const name of ['eventsDefault', 'eventsReordered', 'usedNull']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp1-1-${name}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
        const r1 = await h.stream('P')
        const r2 = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ r1, r2, disk: h.readDisk(r1.aid) }))
      `)
      assert.deepEqual(p1.r1.delta, [1, 1, 1])
      assert.deepEqual(p1.r2.delta, [1, 1, 1])
      assert.equal(p1.disk.used, 2)
      assert.equal(p1.disk.admissions, 2)

      const qfile = join(dir, 'host-quota.json')
      let q = JSON.parse(readFileSync(qfile, 'utf8'))
      if (name === 'eventsDefault') q.events = null
      else if (name === 'eventsReordered') {
        q.events = null
        q = { admissions: q.admissions, ...q }
      } else if (name === 'usedNull') {
        q.used = null
      }
      writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')

      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
        const rec = await h.recover()
        await h.flushAll()
        console.log(JSON.stringify({ rec, disk: h.readDisk(${JSON.stringify(p1.r1.aid)}) }))
      `)
      assert.equal(p2.rec.kind, 'success', `${name}: verifiable recovery should succeed`)
      assert.equal(p2.disk.used, 2, `${name}: recovered used must remain 2`)
      assert.equal(p2.disk.oldP, true, `${name}: old P pending must stay intact`)

      const p3 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
        const probeQ = await h.stream('Q')
        await h.flushAll()
        console.log(JSON.stringify({ probeQ, disk: h.readDisk(${JSON.stringify(p1.r1.aid)}) }))
      `)
      assert.deepEqual(p3.probeQ.delta, [0, 0, 0], `${name}: Q must be rejected when limit=2 and used=2`)
      assert.equal(p3.probeQ.err, 'ORCHESTRATOR_REQUEST_LIMIT')
      assert.equal(p3.disk.used, 2)
      assert.equal(p3.disk.admissions, 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Negative control: used=null with NO readable witness logs (audit & receipts deleted)
  const dirNW = mkdtempSync(join(tmpdir(), 'dsh-57b4-wp1-1-nowitness-'))
  try {
    const p1 = runFormal(dirNW, `
      const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
      const r1 = await h.stream('P')
      const r2 = await h.stream('P')
      await h.flushAll()
      console.log(JSON.stringify({ aid: r1.aid }))
    `)
    const qfile = join(dirNW, 'host-quota.json')
    const q = JSON.parse(readFileSync(qfile, 'utf8'))
    q.used = null
    writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')
    rmSync(join(dirNW, 'host-quota.json.audit.jsonl'), { force: true })
    rmSync(join(dirNW, 'admission-receipts.jsonl'), { force: true })

    const p2 = runFormal(dirNW, `
      const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
      const rec = await h.recover()
      const probeQ = await h.stream('Q')
      console.log(JSON.stringify({ rec, probeQ, locked: h.svc.getAdmissionFaultState().locked }))
    `)
    assert.equal(p2.rec.kind, 'error', 'usedNull with no witness logs must refuse blind recovery')
    assert.equal(p2.locked, true)
    assert.deepEqual(p2.probeQ.delta, [0, 0, 0])
  } finally {
    rmSync(dirNW, { recursive: true, force: true })
  }
})

test('WP1-2: pendingIntact stays cold-locked; pendingNull locks as corrupt and refuses blind recover', async () => {
  for (const name of ['pendingIntact', 'pendingNull']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp1-2-${name}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid, disk: h.readDisk(r.aid) }))
      `)
      if (name === 'pendingNull') {
        const qfile = join(dir, 'host-quota.json')
        const q = JSON.parse(readFileSync(qfile, 'utf8'))
        q.controlledSessions.P.pendingAdmissionIds = null
        writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')
      }
      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const probeP = await h.stream('P')
        const fault = h.svc.getAdmissionFaultState()
        const rec = ${name === 'pendingNull' ? 'await h.recover()' : 'null'}
        await h.flushAll()
        console.log(JSON.stringify({ probeP, fault, rec, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.deepEqual(p2.probeP.delta, [0, 0, 0], `${name}: P must be blocked`)
      assert.equal(p2.probeP.err, 'ORCHESTRATOR_REQUEST_LIMIT')
      assert.equal(p2.disk.used, 1)
      if (name === 'pendingIntact') {
        assert.equal(p2.disk.oldP, true)
      } else {
        assert.equal(p2.fault.locked, true, 'pendingNull must lock host')
        assert.equal(p2.disk.corruptLocked, true, 'pendingNull must write corruptLocked sentinel')
        assert.equal(p2.rec.kind, 'error', 'pendingNull must refuse blind recovery')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP1+WP2-3: unloaded main ledger (readFault) never reports settled=true; readable cold retry settles once', { skip: !isNonRootPosix }, async () => {
  for (const variant of ['noClose', 'writeDenied']) {
    for (const readFault of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp12-3-${variant}-${readFault}-`))
      try {
        const p1 = runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
          const r = await h.stream('P')
          await h.emitAssistantMessage(1)
          h.emitStreamEnd('P:1', { kind: 'committed', seq: 1 })
          const att = h.svc.recordAdmissionAttempt({ sessionId: 'P', admissionId: r.aid, transportAttemptId: 't1', reservationId: 'r1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
          await h.flushAll()
          let hot = null
          if (${JSON.stringify(variant)} === 'writeDenied') {
            chmodSync(storageDir, 0o555)
            try { hot = h.close(r.aid) } finally { chmodSync(storageDir, 0o700) }
          }
          console.log(JSON.stringify({ aid: r.aid, att: att.ok, hot, disk: h.readDisk(r.aid) }))
        `)
        assert.equal(p1.att, true)
        assert.equal(p1.disk.oldP, true)
        if (variant === 'writeDenied') assert.equal(p1.hot.reason, 'CLOSE_PERSIST_FAILED')

        const p2 = runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true }, { readFault: ${JSON.stringify(readFault)} })
          const closeRes = h.close(${JSON.stringify(p1.aid)})
          await h.flushAll()
          console.log(JSON.stringify({ closeRes, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
        `)
        if (!readFault) {
          assert.equal(p2.closeRes.ok, true)
          assert.equal(p2.closeRes.settled, true)
          assert.equal(p2.disk.oldP, false)
          assert.equal(p2.disk.closes, 1)
          assert.equal(p2.disk.used, 1)
        } else {
          assert.equal(p2.closeRes.ok, false, `${variant}ReadFault must not return ok:true`)
          assert.equal(p2.closeRes.settled, false, `${variant}ReadFault must not claim settled:true`)
          assert.equal(p2.closeRes.reason, 'QUOTA_NOT_LOADED')
          assert.equal(p2.disk.oldP, true)
          assert.equal(p2.disk.stopP, null)
          // Third healthy process can now settle cleanly once
          const p3 = runFormal(dir, `
            const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
            const retry = h.close(${JSON.stringify(p1.aid)})
            await h.flushAll()
            console.log(JSON.stringify({ retry, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
          `)
          assert.equal(p3.retry.ok, true)
          assert.equal(p3.retry.settled, true)
          assert.equal(p3.disk.oldP, false)
          assert.equal(p3.disk.closes, 1)
          assert.equal(p3.disk.used, 1)
        }
      } finally {
        try { chmodSync(dir, 0o700) } catch {}
        try { chmodSync(join(dir, 'host-quota.json'), 0o600) } catch {}
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
})

test('WP2-4: durable attempt vetoes survive restart and 500-frame rollover; healthy & missingUsage controls preserved', async () => {
  for (const variant of ['healthy', 'missingUsage', 'abandoned', 'wrongSeq', 'abandonedRoll', 'wrongSeqRoll']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp2-4-${variant}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.emitAssistantMessage(1)
        const outcome = ${JSON.stringify(variant)}.startsWith('abandoned')
          ? { kind: 'abandoned' }
          : { kind: 'committed', seq: ${JSON.stringify(variant)}.startsWith('wrong') ? 2 : 1 }
        h.emitStreamEnd('P:1', outcome)
        const att = h.svc.recordAdmissionAttempt({
          sessionId: 'P',
          admissionId: r.aid,
          transportAttemptId: 't1',
          reservationId: 'r1',
          ...(${JSON.stringify(variant)} === 'missingUsage' ? {} : { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } }),
        })
        await h.flushAll()
        let hot = null
        let afterRoll = null
        if (!${JSON.stringify(variant)}.endsWith('Roll')) {
          hot = h.close(r.aid)
        } else {
          for (let i = 0; i < 500; i += 1) h.emitStreamEnd('other:' + i, outcome)
          afterRoll = h.close(r.aid)
        }
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid, att: att.ok, hot, afterRoll, disk: h.readDisk(r.aid) }))
      `)
      assert.equal(p1.att, true)
      if (variant === 'healthy') {
        assert.equal(p1.hot.ok, true)
        assert.equal(p1.hot.settled, true)
        assert.equal(p1.disk.oldP, false)
        assert.equal(p1.disk.closes, 1)
      } else if (variant === 'missingUsage') {
        assert.equal(p1.hot.ok, false)
        assert.equal(p1.hot.reason, 'RECEIPT_INCOMPLETE')
        assert.equal(p1.disk.oldP, true)
      } else if (variant.endsWith('Roll')) {
        const expected = variant.startsWith('abandoned') ? 'ATTEMPT_ABANDONED' : 'ATTEMPT_SEQ_MISMATCH'
        assert.equal(p1.afterRoll.ok, false, `${variant}: veto must survive 500 rollover frames`)
        assert.equal(p1.afterRoll.reason, expected)
        assert.equal(p1.disk.oldP, true)
        assert.equal(p1.disk.closes, 0)
      } else {
        const expected = variant === 'abandoned' ? 'ATTEMPT_ABANDONED' : 'ATTEMPT_SEQ_MISMATCH'
        assert.equal(p1.hot.ok, false)
        assert.equal(p1.hot.reason, expected)
        assert.equal(p1.disk.oldP, true)
        assert.equal(p1.disk.closes, 0)
      }

      // Cold restart retry
      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const cold = h.close(${JSON.stringify(p1.aid)})
        const walConflicts = h.svc.telemetry.walConflicts.length
        await h.flushAll()
        console.log(JSON.stringify({ cold, walConflicts, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.equal(p2.walConflicts, 0, `${variant}: zero WAL conflicts on reload`)
      if (variant === 'healthy') {
        assert.equal(p2.cold.ok, true)
        assert.equal(p2.cold.idempotent, true)
        assert.equal(p2.disk.closes, 1)
        assert.equal(p2.disk.oldP, false)
      } else if (variant === 'missingUsage') {
        assert.equal(p2.cold.ok, false)
        assert.equal(p2.disk.oldP, true)
      } else {
        const expected = variant.startsWith('abandoned') ? 'ATTEMPT_ABANDONED' : 'ATTEMPT_SEQ_MISMATCH'
        assert.equal(p2.cold.ok, false, `${variant}: veto must survive cold restart`)
        assert.equal(p2.cold.reason, expected)
        assert.equal(p2.disk.oldP, true)
        assert.equal(p2.disk.closes, 0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP1-3.1: cross-ledger conflict detected after readFault owner recovery; Q cancel cannot write stopQ=false', { skip: !isNonRootPosix }, async () => {
  for (const readFault of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp1-31-${readFault}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid }))
      `)
      const qfile = join(dir, 'host-quota.json')
      const q = JSON.parse(readFileSync(qfile, 'utf8'))
      q.controlledSessions.Q = { ...q.controlledSessions.P, sessionId: 'Q' }
      delete q.controlledSessions.P
      writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')

      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true }, { readFault: ${JSON.stringify(readFault)} })
        const rec = await h.recover()
        const faults = h.svc.getAdmissionFaultState().startupFaults
        const cancelQ = h.close(${JSON.stringify(p1.aid)}, { sessionId: 'Q', cancelRequested: true, externalTransportStopConfirmed: false })
        await h.flushAll()
        console.log(JSON.stringify({ rec, faults, cancelQ, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.ok(p2.faults.includes('STRICT_CONTROLLED_SESSION_CONFLICT'), `readFault=${readFault}: conflict must be detected`)
      assert.equal(p2.cancelQ.ok, false, `readFault=${readFault}: Q cancel must be rejected`)
      assert.equal(p2.disk.stopQ, null, `readFault=${readFault}: stopQ must NOT be overwritten to false`)
    } finally {
      try { chmodSync(join(dir, 'host-quota.json'), 0o600) } catch {}
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP2-3.2: parent200 returns RECEIPT_INCOMPLETE; parent201 is rejected outright instead of dropping retryOf', async () => {
  for (const len of [200, 201]) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp2-32-${len}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.emitAssistantMessage(1)
        h.emitStreamEnd('P:1', { kind: 'committed', seq: 1 })
        const att = h.svc.recordAdmissionAttempt({
          sessionId: 'P',
          admissionId: r.aid,
          transportAttemptId: 't1',
          reservationId: 'r1',
          usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
          retryOf: 'x'.repeat(${len}),
        })
        const hot = h.close(r.aid)
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid, att: { ok: att.ok, reason: att.reason || null }, hot, disk: h.readDisk(r.aid) }))
      `)
      if (len === 200) {
        assert.equal(p1.att.ok, true)
        assert.equal(p1.hot.ok, false)
        assert.equal(p1.hot.reason, 'RECEIPT_INCOMPLETE')
        assert.equal(p1.disk.oldP, true)
      } else {
        assert.equal(p1.att.ok, false, 'parent201 must be rejected')
        assert.equal(p1.att.reason, 'INVALID_RETRY_OF')
        assert.equal(p1.hot.ok, false)
        assert.equal(p1.hot.reason, 'NO_TRANSPORT_ATTEMPTS')
        assert.equal(p1.disk.oldP, true)
      }
      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const cold = h.close(${JSON.stringify(p1.aid)})
        console.log(JSON.stringify({ cold, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.equal(p2.cold.ok, false)
      assert.equal(p2.disk.oldP, true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP2-3.3: cold-start terminal_cancelFalse and terminal_stopFalse never downgrade stopP from true to false', async () => {
  for (const op of ['cancelFalse', 'stopFalse']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-57b4-wp2-33-${op}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.emitAssistantMessage(1)
        h.emitStreamEnd('P:1', { kind: 'committed', seq: 1 })
        h.svc.recordAdmissionAttempt({
          sessionId: 'P',
          admissionId: r.aid,
          transportAttemptId: 't1',
          reservationId: 'r1',
          usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
        })
        const hot = h.close(r.aid)
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid, hot, disk: h.readDisk(r.aid) }))
      `)
      assert.equal(p1.hot.ok, true)
      assert.equal(p1.disk.stopP, true)

      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const replay = h.close(${JSON.stringify(p1.aid)}, ${op === 'cancelFalse' ? '{ cancelRequested: true, externalTransportStopConfirmed: false }' : '{ externalTransportStopConfirmed: false }'})
        await h.flushAll()
        console.log(JSON.stringify({ replay, stopMem: h.svc.getControlledSessionState('P').externalTransportStopConfirmed, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      if (op === 'stopFalse') {
        assert.equal(p2.replay.ok, false)
        assert.equal(p2.replay.reason, 'EXTERNAL_STOP_NOT_CONFIRMED')
      }
      assert.equal(p2.stopMem, true, `${op}: in-memory stopP must stay true`)
      assert.equal(p2.disk.stopP, true, `${op}: on-disk stopP must stay true`)
      assert.equal(p2.disk.oldP, false)
      assert.equal(p2.disk.used, 1)

      const p3 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        console.log(JSON.stringify({ disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.equal(p3.disk.stopP, true, `${op}: cold-read stopP must stay true`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
