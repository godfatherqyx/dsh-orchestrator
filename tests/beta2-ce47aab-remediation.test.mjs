import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const entryUrl = new URL('../index.js', import.meta.url).href
const isNonRootPosix = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

function runFormal(storageDir, codeBody) {
  const script = `
    import { registerHooks } from 'node:module'
    import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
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
        return { delta: tally.map((v, i) => v - before[i]), aid: call?.admissionId || null, iterAid: iter?.admissionId || null, err }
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
          used: q?.used ?? null,
          floor: q?.recoveredUsedFloor ?? null,
          sentinel: Boolean(q?.corruptLocked),
          unverified: Boolean(q?.corruptControlledUnverified),
          pointsToBackup: Boolean(q?.corruptBackupPath),
          pendingP,
          oldP: Boolean(aid && pendingP && pendingP.includes(aid)),
          stopP: m.P?.externalTransportStopConfirmed ?? null,
          closes: aid ? recs.filter((x) => x.type === 'stream_close' && x.admissionId === aid).length : 0,
          admissions: recs.filter((x) => x.type === 'admission').length,
          receiptUsed: recs.filter((x) => x.type === 'admission').map((x) => x.used),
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

test('WP1-R3-1: sentinelReadable and sentinelReadFault refuse owner recovery and keep P blocked; intactReadFault succeeds preserving P', { skip: !isNonRootPosix }, async () => {
  for (const mode of ['sentinelReadable', 'sentinelReadFault', 'intactReadFault']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-ce47-srf-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid }))
      `)
      if (mode.startsWith('sentinel')) {
        const qfile = join(dir, 'host-quota.json')
        const q = JSON.parse(readFileSync(qfile, 'utf8'))
        q.controlledSessions.P.pendingAdmissionIds = null
        writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')
        runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
          await h.flushAll()
          console.log(JSON.stringify({ disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
        `)
      }
      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true }, { readFault: ${JSON.stringify(mode.endsWith('ReadFault'))} })
        const rec = await h.recover()
        await h.flushAll()
        console.log(JSON.stringify({ rec, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      const p3 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const probeP = await h.stream('P')
        const probeQ = await h.stream('Q')
        await h.flushAll()
        console.log(JSON.stringify({ probeP, probeQ, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.deepEqual(p3.probeP.delta, [0, 0, 0], `${mode}: P must remain blocked`)
      assert.equal(p3.disk.closes, 0)
      if (mode === 'intactReadFault') {
        assert.equal(p2.rec.kind, 'success')
        assert.equal(p2.disk.oldP, true)
        assert.deepEqual(p3.probeQ.delta, [1, 1, 1])
      } else {
        assert.equal(p2.rec.kind, 'error', `${mode}: unverified sentinel must refuse recovery`)
        assert.equal(p2.disk.sentinel, true)
        assert.equal(p2.disk.pointsToBackup, true)
        assert.deepEqual(p3.probeQ.delta, [0, 0, 0])
      }
    } finally {
      try { chmodSync(join(dir, 'host-quota.json'), 0o600) } catch {}
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Negative control: untrusted external / symlink corruptBackupPath must be refused
  const dirExt = mkdtempSync(join(tmpdir(), 'dsh-ce47-extbak-'))
  const dirOut = mkdtempSync(join(tmpdir(), 'dsh-ce47-out-'))
  try {
    const extBak = join(dirOut, 'host-quota.json.corrupt-999')
    writeFileSync(extBak, JSON.stringify({ schemaVersion: 1, used: 1, blocked: 0, events: [], controlledSessions: {} }), 'utf8')
    const linkBak = join(dirExt, 'host-quota.json.corrupt-123')
    symlinkSync(extBak, linkBak)
    writeFileSync(join(dirExt, 'host-quota.json'), JSON.stringify({
      schemaVersion: 1,
      corruptLocked: true,
      corruptBackupPath: linkBak,
      recoveredUsedFloor: 1,
      blocked: 0,
      lockedAt: Date.now(),
    }, null, 2), 'utf8')
    const out = runFormal(dirExt, `
      const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
      const rec = await h.recover()
      console.log(JSON.stringify({ rec }))
    `)
    assert.equal(out.rec.kind, 'error', 'symlink corruptBackupPath must be rejected')
  } finally {
    rmSync(dirExt, { recursive: true, force: true })
    rmSync(dirOut, { recursive: true, force: true })
  }
})

test('WP2-R3-2: attempt outcome eviction at 5000 never turns committed-seq veto or abandoned veto into settled=true', async () => {
  for (const mode of ['wrongSeqCapHot', 'wrongSeqCapCold', 'wrongSeqCapBeforeFirstClose', 'abandonedCap']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-ce47-cap-${mode}-`))
    try {
      const outcomeKind = mode === 'abandonedCap' ? 'abandoned' : 'committed'
      const outcomeSeq = mode === 'abandonedCap' ? null : 2
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.emitAssistantMessage(1)
        const outcome = ${JSON.stringify(outcomeKind)} === 'abandoned' ? { kind: 'abandoned' } : { kind: 'committed', seq: ${JSON.stringify(outcomeSeq)} }
        h.emitStreamEnd('P:1', outcome)
        h.svc.recordAdmissionAttempt({
          sessionId: 'P',
          admissionId: r.aid,
          transportAttemptId: 't1',
          reservationId: 'r1',
          usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
        })
        await h.flushAll()
        let firstClose = null
        if (${JSON.stringify(mode)} !== 'wrongSeqCapBeforeFirstClose') {
          firstClose = h.close(r.aid)
        }
        for (let i = 0; i < 4999; i += 1) h.emitStreamEnd('other:' + i, { kind: 'committed', seq: i + 3 })
        await h.svc.telemetry.flush()
        const midClose = ${JSON.stringify(mode)} !== 'wrongSeqCapBeforeFirstClose' ? h.close(r.aid) : null
        h.emitStreamEnd('other:4999', { kind: 'committed', seq: 5002 })
        await h.flushAll()
        const hotAfter = ${JSON.stringify(mode)} === 'wrongSeqCapCold' ? null : h.close(r.aid)
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid, firstClose, midClose, hotAfter, disk: h.readDisk(r.aid) }))
      `)
      if (p1.firstClose) assert.equal(p1.firstClose.ok, false)
      if (p1.midClose) assert.equal(p1.midClose.ok, false)
      if (p1.hotAfter) {
        assert.equal(p1.hotAfter.ok, false, `${mode}: hot close after 5000th frame must stay rejected`)
        assert.equal(p1.hotAfter.settled ?? false, false)
      }
      assert.equal(p1.disk.oldP, true)
      assert.equal(p1.disk.closes, 0)

      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const cold = h.close(${JSON.stringify(p1.aid)})
        await h.flushAll()
        console.log(JSON.stringify({ cold, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      assert.equal(p2.cold.ok, false, `${mode}: cold retry after 5000th frame must stay rejected`)
      assert.equal(p2.disk.oldP, true)
      assert.equal(p2.disk.closes, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Healthy positive control after 5000-frame eviction: new attempt with matching seq still settles cleanly
  const dirOk = mkdtempSync(join(tmpdir(), 'dsh-ce47-cap-ok-'))
  try {
    const out = runFormal(dirOk, `
      const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
      for (let i = 0; i < 5005; i += 1) h.emitStreamEnd('noise:' + i, { kind: 'committed', seq: i + 10 })
      const r = await h.stream('P')
      await h.emitAssistantMessage(1)
      h.emitStreamEnd('P:fresh', { kind: 'committed', seq: 1 })
      h.svc.recordAdmissionAttempt({
        sessionId: 'P',
        admissionId: r.aid,
        transportAttemptId: 't-fresh',
        reservationId: 'r-fresh',
        usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
      })
      const closed = h.close(r.aid, { attemptId: 'P:fresh', reservationId: 'r-fresh', coveredTransportAttemptIds: ['t-fresh'] })
      const replay = h.close(r.aid, { attemptId: 'P:fresh', reservationId: 'r-fresh', coveredTransportAttemptIds: ['t-fresh'] })
      await h.flushAll()
      console.log(JSON.stringify({ closed, replay, disk: h.readDisk(r.aid) }))
    `)
    assert.equal(out.closed.ok, true)
    assert.equal(out.closed.settled, true)
    assert.equal(out.replay.ok, true)
    assert.equal(out.replay.idempotent, true)
    assert.equal(out.disk.closes, 1)
    assert.equal(out.disk.oldP, false)
  } finally {
    rmSync(dirOk, { recursive: true, force: true })
  }
})

test('WP1-R3-3: stale integer used=1 on normal cold start never allows a 3rd admission under limit=2', async () => {
  for (const mode of ['limitIntact', 'usedStale', 'usedStaleRecover']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-ce47-stale-${mode}-`))
    try {
      runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
        await h.stream('P')
        await h.stream('P')
        await h.flushAll()
        console.log(JSON.stringify({ ok: true }))
      `)
      if (mode !== 'limitIntact') {
        const qfile = join(dir, 'host-quota.json')
        const q = JSON.parse(readFileSync(qfile, 'utf8'))
        q.used = 1
        writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')
      }
      if (mode === 'usedStaleRecover') {
        runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
          await h.recover()
          await h.flushAll()
          console.log(JSON.stringify({ ok: true }))
        `)
      }
      const pEnd = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 2, strictAdmissionGate: true, persistHostQuota: true })
        const probeQ = await h.stream('Q')
        await h.flushAll()
        console.log(JSON.stringify({ probeQ, disk: h.readDisk() }))
      `)
      assert.deepEqual(pEnd.probeQ.delta, [0, 0, 0], `${mode}: Q must be rejected at limit=2`)
      assert.equal(pEnd.disk.admissions, 2, `${mode}: total admissions must stay 2`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP1-R3-4: empty pendingAdmissionIds without closure or session recovery still locks P; properClose and properSessionRecover succeed', async () => {
  for (const mode of ['emptyRecover', 'emptyColdStart', 'intactRecover', 'properClose', 'properSessionRecover']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-ce47-empty-${mode}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        if (${JSON.stringify(mode)} === 'properClose') {
          await h.emitAssistantMessage(1)
          h.emitStreamEnd('P:1', { kind: 'committed', seq: 1 })
          h.svc.recordAdmissionAttempt({ sessionId: 'P', admissionId: r.aid, transportAttemptId: 't1', reservationId: 'r1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
          const c = h.close(r.aid)
          if (!c.ok) throw new Error('properClose failed: ' + JSON.stringify(c))
        }
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid }))
      `)
      if (mode.startsWith('empty')) {
        const qfile = join(dir, 'host-quota.json')
        const q = JSON.parse(readFileSync(qfile, 'utf8'))
        q.controlledSessions.P.pendingAdmissionIds = []
        writeFileSync(qfile, JSON.stringify(q, null, 2), 'utf8')
      }
      if (mode === 'properSessionRecover') {
        runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
          const rec = h.svc.recoverControlledSession({ sessionId: 'P', reason: 'external stop verified', confirmExternalStop: true })
          if (!rec.ok) throw new Error('session recover failed: ' + JSON.stringify(rec))
          await h.flushAll()
          console.log(JSON.stringify({ rec }))
        `)
      } else if (mode !== 'emptyColdStart') {
        runFormal(dir, `
          const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
          await h.recover()
          await h.flushAll()
          console.log(JSON.stringify({ ok: true }))
        `)
      }
      const pEnd = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const probeP = await h.stream('P')
        const memPendingP = h.svc.getControlledSessionState('P').pendingAdmissionIds
        await h.flushAll()
        console.log(JSON.stringify({ probeP, memPendingP, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      if (mode === 'properClose' || mode === 'properSessionRecover') {
        assert.deepEqual(pEnd.probeP.delta, [1, 1, 1], `${mode}: properly resolved P must proceed`)
      } else {
        assert.deepEqual(pEnd.probeP.delta, [0, 0, 0], `${mode}: unresolved P must remain blocked`)
        assert.equal(pEnd.memPendingP.includes(p1.aid), true, `${mode}: unresolved aid must be reconciled in memory`)
        if (mode !== 'emptyColdStart') {
          assert.equal(pEnd.disk.oldP, true, `${mode}: unresolved aid must remain in disk pendingAdmissionIds`)
        }
        assert.equal(pEnd.disk.closes, 0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP2-R3-5: duplicate transport_attempt with invalid retryOf rejects regardless of row order; identical duplicate still settles', async () => {
  for (const name of ['dupIdentical', 'dup200', 'dup201', 'dup201First']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-ce47-dup-${name}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r = await h.stream('P')
        await h.emitAssistantMessage(1)
        h.emitStreamEnd('P:1', { kind: 'committed', seq: 1 })
        h.svc.recordAdmissionAttempt({ sessionId: 'P', admissionId: r.aid, transportAttemptId: 't1', reservationId: 'r1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid }))
      `)
      const bfile = join(dir, 'admission-receipts.jsonl')
      const rows = readFileSync(bfile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const copy = { ...rows[1] }
      if (name !== 'dupIdentical') copy.retryOf = 'x'.repeat(name === 'dup200' ? 200 : 201)
      rows.splice(name === 'dup201First' ? 1 : 2, 0, copy)
      writeFileSync(bfile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const closeRes = h.close(${JSON.stringify(p1.aid)})
        await h.flushAll()
        console.log(JSON.stringify({ closeRes, disk: h.readDisk(${JSON.stringify(p1.aid)}) }))
      `)
      if (name === 'dupIdentical') {
        assert.equal(p2.closeRes.ok, true)
        assert.equal(p2.closeRes.settled, true)
        assert.equal(p2.disk.closes, 1)
        assert.equal(p2.disk.oldP, false)
      } else {
        assert.equal(p2.closeRes.ok, false, `${name}: invalid duplicate row must reject settlement`)
        assert.equal(p2.disk.closes, 0)
        assert.equal(p2.disk.oldP, true)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('WP2-R3-6: replaying old closed admission never flips new pending admission stopP to true', async () => {
  for (const variant of ['noReplay', 'replayOld']) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-ce47-stop-${variant}-`))
    try {
      const p1 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: false, persistHostQuota: true })
        const r = await h.stream('P')
        await h.emitAssistantMessage(1)
        h.emitStreamEnd('P:1', { kind: 'committed', seq: 1 })
        h.svc.recordAdmissionAttempt({ sessionId: 'P', admissionId: r.aid, transportAttemptId: 't1', reservationId: 'r1', usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
        const c = h.close(r.aid)
        await h.flushAll()
        console.log(JSON.stringify({ aid: r.aid, c }))
      `)
      assert.equal(p1.c.ok, true)

      const p2 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        const r2 = await h.stream('P')
        const cancel1 = h.close(r2.aid, { cancelRequested: true, externalTransportStopConfirmed: false })
        const pre = h.svc.getControlledSessionState('P').externalTransportStopConfirmed
        let oldReplay = null
        let post = pre
        let cancel2 = null
        if (${JSON.stringify(variant)} === 'replayOld') {
          oldReplay = h.close(${JSON.stringify(p1.aid)})
          post = h.svc.getControlledSessionState('P').externalTransportStopConfirmed
          cancel2 = h.close(r2.aid, { cancelRequested: true, externalTransportStopConfirmed: false })
        }
        await h.flushAll()
        console.log(JSON.stringify({ aid2: r2.aid, cancel1, pre, oldReplay, post, cancel2, disk: h.readDisk(r2.aid) }))
      `)
      assert.equal(p2.pre, false)
      assert.equal(p2.post, false, `${variant}: replaying old close must NOT flip stopP to true`)
      assert.equal(p2.disk.stopP, false)
      assert.deepEqual(p2.disk.pendingP, [p2.aid2])
      if (variant === 'replayOld') {
        assert.equal(p2.oldReplay.ok, true)
        assert.equal(p2.oldReplay.idempotent, true)
      }
      const p3 = runFormal(dir, `
        const h = await makeHarness({ maxHostModelAttempts: 5, strictAdmissionGate: true, persistHostQuota: true })
        console.log(JSON.stringify({ disk: h.readDisk(${JSON.stringify(p2.aid2)}) }))
      `)
      assert.equal(p3.disk.stopP, false, `${variant}: cold read stopP must remain false`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
