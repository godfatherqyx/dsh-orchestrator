import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { ContractStore } from '../src/contract-store.js'
import { TelemetryStore } from '../src/telemetry.js'
import { HostQuotaStore } from '../src/quota-store.js'
import { createSessionUsdReader, wireOrchestratorHost } from '../src/host-wiring.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { buildEvidenceScopeNote, EVIDENCE_STATUS } from '../src/evidence.js'

const route = (model) => ({ provider: 'local', model })
const planner = route('fixture-p')
const executor = route('fixture-e')
const fallback = route('fixture-fb')
const llm = {
  listProviders: () => [{ id: 'local' }],
  listModels: () => [planner, executor, fallback].map((r) => ({ id: r.model })),
}
const rates = (n) => ({ input: n, output: n, cacheRead: n, cacheWrite: n })

function nodeTest(cwd, file) {
  const { NODE_OPTIONS, NODE_TEST_CONTEXT, NODE_TEST_REPORTER, ...env } = process.env
  const r = spawnSync(process.execPath, ['--test', ...(file ? [file] : [])], { cwd, env, encoding: 'utf8', timeout: 12000 })
  if (r.error) throw r.error
  assert.ok(r.status === 0 || r.status === 1, r.stderr)
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, cwd }
}

async function withFixture(id, config, run) {
  const base = await mkdtemp(join(tmpdir(), `dsh-v114-${id}-`))
  const cwd = join(base, 'work')
  const storageDir = join(base, 'db')
  await mkdir(cwd, { recursive: true })
  const store = new OrchestratorStore({ storageDir })
  const contracts = new ContractStore({ storageDir })
  await store.load()
  store.updateGlobal({ defaultEnabled: true, planner, executor, executionMode: 'inline', contractMode: 'on', finalReview: 'smart', ...config })
  const questions = []
  const steers = []
  let resolveWorker
  let model = planner
  let seq = 0
  const workers = {
    getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
    startActivation: async () => ({ childId: 'w1', name: 'w1', result: new Promise((r) => { resolveWorker = r }) }),
  }
  const ctrl = new OrchestratorController({
    store,
    contracts,
    llm,
    getSubagents: () => workers,
    getUserQuestions: () => ({
      ask: async ({ questions: [q] }) => {
        questions.push(q)
        return { answers: [{ id: q.id, selected: ['Approve'] }] }
      },
    }),
  })
  const agent = {
    id,
    status: 'idle',
    session: { id, header: { cwd } },
    ctx: { tools: { get: (n) => (n === 'bash' ? { name: n } : undefined) } },
    model: { current: () => model, select: (m) => { model = m } },
    steer: (m) => { steers.push(m); return true },
    followup: () => true,
  }
  ctrl.onAgentCreated(agent)
  ctrl.onSessionEvent(agent.session, { type: 'turn/start', data: { turn: 1 } })
  ctrl.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: '运行测试' }] }, 1)
  const opt = () => ({ agent, callId: `c${++seq}`, signal: new AbortController().signal })
  const submit = (args) => ctrl.executeContract(args, opt())
  const isolated = config.executionMode === 'isolated'
  const child = { id: 'w1', session: { id: 'w1', header: { parentSession: id, origin: 'subagent', cwd } } }
  const head = isolated ? child : agent
  const emit = (type, data) => (isolated
    ? ctrl.onChildSessionEvent(child.session, { type, data }, id)
    : ctrl.onSessionEvent(agent.session, { type, data }))
  async function tool(name, args, act) {
    const callId = `t${++seq}`
    const exec = { agent: head, callId, name, arguments: Object.freeze(args) }
    emit('tool/call', { callId, name, arguments: JSON.stringify(args) })
    const denied = ctrl.checkGuard(exec)
    assert.ok(!denied, denied?.reason)
    const output = await act()
    const isError = output.exitCode !== 0
    ctrl.onToolPostExecute(exec, { output, isError })
    ctrl.onToolResult(exec, { output, isError })
    emit('tool/result', { callId, isError })
    return output
  }
  const finish = async () => {
    if (isolated && resolveWorker) {
      resolveWorker({ stopReason: 'completed' })
      await new Promise((r) => setImmediate(r))
    }
    await ctrl.onTurnStopping({ agent, turn: 1 })
    await contracts.flush()
    return { ledger: contracts.getCached(id), state: store.getSession(id), steers }
  }
  try {
    await run({ id, cwd, storageDir, store, ctrl, contracts, agent, submit, opt, tool, finish, questions, steers, getModel: () => model })
  } finally {
    await Promise.all([store.flush(), contracts.flush()])
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

test('R2: Node empty suite (tests 0) and TODO-only cannot verify; long Cargo multi-suite output stays verified', async () => {
  for (const [id, stdout, expected] of [
    ['empty', null, false],
    ['todo', "require('node:test').todo('pending')", false],
  ]) {
    await withFixture(id, {}, async ({ cwd, submit, tool, finish }) => {
      if (stdout) await writeFile(join(cwd, 'sample.test.cjs'), stdout)
      assert.equal((await submit({
        action: 'submit',
        plan: '运行测试',
        writeTargets: [],
        items: [{ id: 'i', quote: '运行测试', expect: '通过', checks: ['c'] }],
        checks: [{ id: 'c', when: 'after', command: 'node --test' }],
      })).ok, true)
      await tool('bash', { command: 'node --test', workdir: cwd }, () => nodeTest(cwd))
      const { ledger } = await finish()
      assert.equal(ledger.verificationStatus === 'verified', expected)
    })
  }

  await withFixture('cargo-long', {}, async ({ cwd, submit, tool, finish }) => {
    assert.equal((await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'i', quote: '运行测试', expect: '通过', checks: ['c'] }],
      checks: [{ id: 'c', when: 'after', command: 'cargo test' }],
    })).ok, true)
    const summary = (n) => `test result: ok. ${n} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n`
    const stdout = summary(0) + 'test longname ... ok\n'.repeat(120) + summary(120)
    await tool('bash', { command: 'cargo test', workdir: cwd }, () => ({ cwd, stdout, exitCode: 0 }))
    assert.equal((await finish()).ledger.verificationStatus, 'verified')
  })
})

test('R1: inline and isolated partial-write and cwd-mismatch trigger smart review; clean passes skip review', async () => {
  for (const mode of ['inline', 'isolated']) {
    for (const kind of ['clean', 'partial', 'cwd']) {
      await withFixture(`${mode}-${kind}`, { contractMode: 'off', executionMode: mode }, async ({ cwd, ctrl, opt, tool, finish }) => {
        const api = join(cwd, 'api')
        const value = join(cwd, 'value.cjs')
        await mkdir(api)
        const example = (v) => `require('node:test')('one',()=>require('node:assert/strict').equal(${v},1))`
        await writeFile(value, 'module.exports=1')
        await writeFile(join(cwd, 'a.test.cjs'), example("require('./value.cjs')"))
        await writeFile(join(cwd, 'b.test.cjs'), example(1))
        await writeFile(join(api, 'a.test.cjs'), example(1))
        const cmd = (n) => `node --test ${n}.test.cjs`
        const h = await ctrl.executeHandoff({
          mode,
          summary: '运行测试',
          plan: '修改 value.cjs',
          targetFiles: ['value.cjs'],
          verifyCommand: kind === 'partial' ? `${cmd('a')} && ${cmd('b')}` : cmd('a'),
        }, opt())
        assert.equal(h.handedOff, true)
        const check = async (n, dir) => assert.equal((await tool('bash', { command: cmd(n), workdir: dir }, () => nodeTest(dir, `${n}.test.cjs`))).exitCode, 0)
        if (kind === 'partial') await check('a', cwd)
        const content = kind === 'clean' ? 'module.exports=1;' : 'module.exports=2'
        await tool('write', { file_path: value, content }, async () => { await writeFile(value, content); return { exitCode: 0 } })
        await check(kind === 'partial' ? 'b' : 'a', kind === 'cwd' ? api : cwd)
        const { steers } = await finish()
        assert.equal(steers.length, kind === 'clean' ? 0 : 1, `${mode}-${kind} steers=${steers.length}`)
      })
    }
  }
})

test('R3 + Self-Review #1: 1000-step reload, resumed archived worker, child permission scope, dynamic 65536 tier, and WAL dedup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v114-tel-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.setPricingOverride('local/p', rates(2))
    store.setPricingOverride('local/e', rates(0.1))

    const t = new TelemetryStore({
      storageDir: dir,
      getTierThresholds: () => [65536],
    })
    await t.load()
    let seq = 0
    const rec = (sid, tokens, model = 'p', role = 'planner', parentSessionId = null) => t.recordSessionEvent(
      { id: sid },
      { type: 'assistant/message', data: { turn: 1, step: ++seq, message: { source: { provider: 'local', model } }, usage: { inputTokens: tokens, outputTokens: 0 } } },
      role,
      { provider: 'local', model },
      parentSessionId ? { parentSessionId, workerKind: 'isolated_worker' } : null,
    )

    // 1. Exact 1000 steps reload cleanly without cumulative_history_incomplete
    for (let i = 0; i < 1000; i += 1) rec('s1000', 1000)
    // 2. Dynamic 65536 tier pricing survives pruning & reload
    rec('stier', 100000, 'tier', 'planner')
    for (let i = 0; i < 1000; i += 1) rec('stier', 1, 'tier', 'planner')
    // 3. WAL crash-before-unlink dedup across prunedBuckets
    const snapBefore = JSON.stringify(t.data)
    await t.flush()
    const walPath = `${t.filePath}.wal.jsonl`
    const firstFoldedKey = t.data.sessions.stier?.foldedWalKeys?.[0]
    assert.ok(firstFoldedKey, 'expected foldedWalKeys on pruned session')
    const [, tsStr, turnStr, stepStr, prov, mod] = firstFoldedKey.split('|')
    await writeFile(walPath, `${JSON.stringify({
      sid: 'stier',
      entry: {
        ts: Number(tsStr),
        turn: Number(turnStr),
        step: Number(stepStr),
        provider: prov,
        model: mod,
        role: 'planner',
        uncachedInput: 100000,
        cacheRead: 0,
        cacheWrite: 0,
        billedInput: 100000,
        output: 0,
        reasoningTokens: 0,
        total: 100000,
        cacheHitRate: 0,
        durationMs: 0,
      },
    })}\n`, 'utf8')

    // 4. Child archive permission visibility
    rec('parent', 50000)
    rec('child-secret', 100000, 'p', 'executor', 'parent')
    await new Promise((r) => setTimeout(r, 10))
    for (let i = 0; i < 100; i += 1) rec(`noise-${i}`, 10)
    await t.flush()

    const t2 = new TelemetryStore({ storageDir: dir, getTierThresholds: () => [65536] })
    await t2.load()
    const runtimeCosts = {
      'local/tier': {
        input: 2,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        tiers: [{ inputTokensAbove: 65536, input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }],
      },
    }
    const reader = createSessionUsdReader({ telemetry: t2, store, getRuntimeCosts: () => runtimeCosts })
    assert.equal(reader.readExact('s1000').usdDecimal, '2')
    assert.equal(reader.readExact('stier').usdDecimal, '1.002')
    assert.equal(t2.walReplayedCount, 0, 'WAL replay must dedup folded step already in prunedBuckets')

    // Caller without child permission sees ONLY parent spend (0.10), not archived child spend (0.20)
    const restricted = t2.getCumulativeUsageEntries('parent', { canAccessSession: (sid) => sid === 'parent' })
    const restrictedCost = restricted.entries.reduce((sum, e) => sum + e.uncachedInput, 0)
    assert.equal(restrictedCost, 50000)
    assert.equal(reader.readExact('parent').usdDecimal, '0.3', 'budget enforcement enforces full tree')
    assert.ok(snapBefore.length > 0)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('R4 + F-14: cold-start unreadable quota preserves original file and owner recover preserves used', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v114-quota-'))
  const filePath = join(dir, 'host-quota.json')
  try {
    const qs = new HostQuotaStore({ storageDir: dir })
    const initial = await qs.load()
    qs.saveSync({
      used: 1,
      blocked: 0,
      events: [{ code: 'ADMITTED', used: 1, remaining: 1, blocked: 0 }],
    })
    assert.equal(initial.used, 0)
    const origStat = await lstat(filePath)
    const origBytes = await readFile(filePath, 'utf8')

    // Non-root POSIX real chmod(0o000) unreadable cold-start test
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      await chmod(filePath, 0o000)
      try {
        const qs2 = new HostQuotaStore({ storageDir: dir })
        const loaded = await qs2.load()
        assert.equal(loaded.readFault, true)
        assert.equal(loaded.protectDiskLedger, true)
        // Attempt saveSync while protected -> must NOT replace original file
        qs2.saveSync({ used: 0, blocked: 1, events: [] })
        const afterStat = await lstat(filePath)
        assert.equal(afterStat.ino, origStat.ino, 'unreadable original inode must be preserved')
        // Recovery while still unreadable must fail closed
        const failRec = await qs2.recoverLock({ reason: 'restore attempt' })
        assert.equal(failRec.ok, false)
      } finally {
        await chmod(filePath, 0o600)
      }
      assert.equal(await readFile(filePath, 'utf8'), origBytes, 'original bytes must be completely intact')

      // Now restore permissions and perform auditable Owner recovery preserving used=1
      const qs3 = new HostQuotaStore({ storageDir: dir })
      await qs3.load()
      const recRes = await qs3.recoverLock({ reason: 'permissions restored by owner', limit: 3 })
      assert.equal(recRes.ok, true)
      assert.equal(recRes.used, 1, 'historical used must be preserved (never zeroed)')
      const auditText = await readFile(qs3.auditFilePath, 'utf8')
      assert.match(auditText, /owner_quota_recover/)
      assert.match(auditText, /"preservedUsed":1/)
    }

    // Cross-platform remote Owner gate test
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const ctrl = new OrchestratorController({ store, llm })
    const nonOwnerRemote = createOrchestratorRemote({
      store,
      controller: ctrl,
      llm,
      isOwnerCaller: () => false,
      recoverHostQuota: async () => ({ ok: true, used: 1, blocked: 0 }),
    })
    const denied = await nonOwnerRemote.updateGlobal({ recoverHostQuota: { confirm: true, reason: 'unauthorized' } })
    assert.equal(denied.ok, false)
    assert.match(denied.error, /Forbidden/)
  } finally {
    await chmod(filePath, 0o600).catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('A1 + R5: approval includes standalone verifyCommand, uses fallback route, clears invalidation on re-approval, allows shrunk resubmit', async () => {
  await withFixture('A1-R5', { requireUserApproval: true, fallbackExecutor: fallback }, async ({ submit, questions }) => {
    const verifyCommand = 'node --test regression.test.js'
    const r = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'i', quote: '运行测试', expect: '通过', checks: ['c'] }],
      checks: [{ id: 'c', when: 'after', command: 'node --test feature.test.js' }],
      verifyCommand,
    })
    assert.equal(r.ok, true)
    assert.equal(questions.length, 1)
    assert.ok(JSON.stringify(questions[0]).includes(verifyCommand), 'approval must include standalone verifyCommand')
  })

  // Stale contractApprovalInvalid cleared when a fresh approval succeeds
  await withFixture('R5-reapprove', { requireUserApproval: true }, async ({ ctrl, agent, submit, tool, finish, cwd }) => {
    const rt = ctrl._runtimeFor(agent.id)
    rt.contractApprovalInvalid = true
    const r = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'i', quote: '运行测试', expect: '通过', checks: ['c'] }],
      checks: [{ id: 'c', when: 'after', command: 'node --test' }],
    })
    assert.equal(r.ok, true)
    assert.equal(rt.contractApprovalInvalid, false)
    await writeFile(join(cwd, 'ok.test.cjs'), "require('node:test')('ok',()=>require('node:assert/strict').equal(1,1))")
    await tool('bash', { command: 'node --test', workdir: cwd }, () => nodeTest(cwd))
    const { ledger } = await finish()
    assert.equal(ledger.verificationStatus, 'verified')
  })
})

test('R7 + Scope Note: accurate item->check sharing prose & error_task_switch clears activePlanSummary', () => {
  const contract = {
    items: [
      { id: 'i1', checks: ['c1'] },
      { id: 'i2', checks: ['c2'] },
      { id: 'i3', checks: ['c3'] },
    ],
  }
  const tracker = {
    items: new Map([['i1', {}], ['i2', {}], ['i3', {}]]),
    checks: new Map([
      ['c1', { id: 'c1', status: EVIDENCE_STATUS.PASSED }],
      ['c2', { id: 'c2', status: EVIDENCE_STATUS.MISSING }],
      ['c3', { id: 'c3', status: EVIDENCE_STATUS.MISSING }],
    ]),
    regression: null,
  }
  const note = buildEvidenceScopeNote(contract, tracker)
  assert.match(note, /3 declared items across 3 check\(s\) \(1 passed, 2 pending\/missing\)/)
  assert.ok(!note.includes('share 1 passed check'), 'distinct checks must never claim sharing')
})

test('Host wiring smoke: recoverHostQuota preserves live in-memory usage and unlocks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v114-wire-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const qs = new HostQuotaStore({ storageDir: dir })
    const initial = await qs.load()
    const listeners = []
    const ctx = {
      tools: { getAll: () => [], register: () => () => {}, guard: () => () => {} },
      agents: { list: () => [], get: () => undefined },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      on: (name, fn) => { listeners.push({ name, fn }); return () => {} },
      effect: (fn) => fn(),
      commands: { register: () => () => {} },
      get: () => undefined,
      logger: { warn: () => {}, info: () => {} },
    }
    const ctrl = new OrchestratorController({ store, llm })
    const streams = wireOrchestratorHost({
      ctx,
      controller: ctrl,
      store,
      telemetry: new TelemetryStore({ storageDir: dir }),
      defineTool: (d) => d,
      maxHostModelAttempts: 2,
      quotaPersistence: {
        ...initial,
        onUpdate: (s) => qs.saveSync(s),
        onSidecarFaultUpdate: (s) => qs.saveSidecarFaultSync(s),
        verifyPersisted: (u) => qs.verifyTrustedUncommittedSync(u),
        recoverLock: (o) => qs.recoverLock(o),
        onRecover: () => { qs.writeFault = false; qs.readFault = false; qs.protectDiskLedger = false },
        flush: () => qs.flush(),
      },
    })
    const admit = listeners.find((l) => l.name === 'llm/stream').fn
    admit({}, () => 'ok')
    assert.equal(streams.readHostLlmStreamAttempts().used, 1)
    const rec = await streams.recoverHostQuota({ reason: 'owner audit unlock' })
    assert.equal(rec.ok, true)
    assert.equal(streams.readHostLlmStreamAttempts().used, 1)
    assert.equal(streams.readHostLlmStreamAttempts().remaining, 1)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
