import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONTRACT_TOOL } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { buildContractProtocolSection, buildProtocolSection, matchVerifyCommand } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }
const REVIEWER = { provider: 'openai', model: 'gpt-6.2-rev' }

function createRc5Harness(dir, { sessionId = 'sess-rc5-1' } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  trackDirStores(dir, [store, telemetry, contracts])

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-rev' }]
      : [{ id: 'hy4flash-free' }]),
  }
  const hostListeners = new Map()
  const agentListeners = new Map()
  const registeredTools = new Map()
  let activeSubagents = []
  const controller = new OrchestratorController({
    store,
    llm,
    contracts,
    getSubagents: () => ({ list: () => activeSubagents }),
  })

  let currentModel = { ...PLANNER }
  const agent = {
    id: sessionId,
    cwd: dir,
    status: 'idle',
    model: {
      current: () => currentModel,
      select: (sel) => { currentModel = { provider: sel.provider, model: sel.model } },
    },
    steered: [],
    steer(m) { this.steered.push(m) },
    followup() {},
    ctx: {
      on: (ev, fn) => {
        const l = agentListeners.get(ev) || []
        l.push(fn)
        agentListeners.set(ev, l)
        return () => {}
      },
      emitPreStep: async (p) => {
        let res = { kind: 'continue', messages: p.messages || [] }
        for (const fn of agentListeners.get('agent/pre-step') || []) {
          res = await fn(p, () => res)
        }
        return res
      },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of agentListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [agent], get: (id) => (id === sessionId ? agent : undefined) },
    tools: {
      guard: () => () => {},
      register: (def) => {
        registeredTools.set(def.name, def)
        return () => {}
      },
      include: () => () => {},
    },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => {
      const l = hostListeners.get(ev) || []
      l.push(fn)
      hostListeners.set(ev, l)
      return () => {}
    },
    effect: (fn) => { fn() },
  }

  let step = 0
  const emitHost = (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) fn(...args)
  }

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    setActiveSubagents: (list) => { activeSubagents = list },
    async init({ restart = false } = {}) {
      await store.load()
      await telemetry.load()
      if (!restart) {
        store.updateGlobal({
          defaultEnabled: true,
          contractMode: 'on',
          finalReview: 'smart',
          planner: PLANNER,
          executor: EXECUTOR,
        })
      }
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
      if (restart) controller.reconcileColdRestart()
      emitHost('agent/created', { agent })
    },
    claim(text, turn = 1) {
      controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
    },
    async submit(input) {
      return controller.executeContract({ action: 'submit', ...input }, {
        agent,
        callId: `sub-${++step}`,
        signal: new AbortController().signal,
      })
    },
    emitEdit(filePath) {
      const callId = `edit-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'edit', arguments: { file_path: filePath } } })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: false } })
    },
    emitBash(command, { exitCode = 0, stdout = 'ok', workdir = dir, outCwd } = {}) {
      const callId = `bash-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command, workdir } } })
      const output = { exitCode, stdout, stderr: '', signal: null, timedOut: false, aborted: false }
      if (outCwd !== undefined) output.cwd = outCwd
      controller.onToolPostExecute({ agent, callId }, { output })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: exitCode !== 0, output } })
    },
    async stop() {
      return agent.ctx.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
    },
  }
}

test('RC5 #1: provably equivalent command/cwd matching accepts safe variants and rejects narrowing or mismatched cwd', async () => {
  // Positive command variants (exact or strictly tool-provable equivalent flags)
  assert.equal(matchVerifyCommand('npm test', 'npm test').matched, true)
  assert.equal(matchVerifyCommand('npx vitest run --no-watch', 'npx vitest run').matched, true)
  assert.equal(matchVerifyCommand('CI=true npm test', 'CI=true npm test').matched, true)

  // Negative controls: narrowing, behavior-changing, coverage, chaining, cd
  for (const bad of [
    'npm test -- -t foo',
    'npm test -- --grep bar',
    'pytest -k test_one',
    'npx vitest run tests/a.test.ts',
    'npm test -- --only',
    'npm test -- --bail',
    'npm test -- --coverage',
    'NODE_ENV=production npm test',
    'npm test; echo ok',
    'npm test || true',
    'cd other && npm test',
  ]) {
    const plan = bad.startsWith('pytest') ? 'pytest' : (bad.startsWith('npx vitest') ? 'npx vitest run' : 'npm test')
    assert.equal(matchVerifyCommand(bad, plan).matched, false, `Expected rejected: ${bad}`)
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc5-1-'))
  try {
    const repo = join(dir, 'repo')
    const other = join(dir, 'other')
    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(other, { recursive: true })
    await writeFile(join(repo, 'src/a.js'), 'export const a = 1\n', 'utf8')

    // Positive cwd: host shell omits out.cwd, but workdir matches check cwd '.'
    const h = createRc5Harness(repo, { sessionId: 's-rc5-1-pos' })
    await h.init()
    h.claim('Fix bug in src/a.js')
    const sub = await h.submit({
      plan: 'Fix src/a.js and test',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix bug in src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test', cwd: '.' }],
    })
    assert.equal(sub.ok, true)
    h.emitEdit(join(repo, 'src/a.js'))
    h.emitBash('npm test', { exitCode: 0, workdir: repo, outCwd: undefined })
    const cont = await h.stop()
    assert.equal(cont, false)
    const disk = await h.contracts.readCommitted('s-rc5-1-pos')
    assert.equal(disk.workStatus, 'done')
    assert.equal(disk.verificationStatus, 'verified')

    // Negative cwd: structured out.cwd points to different dir -> cwd_mismatch, never verified
    const dirNeg = await mkdtemp(join(tmpdir(), 'dsh-rc5-1-neg-'))
    try {
      await mkdir(join(dirNeg, 'src'), { recursive: true })
      await writeFile(join(dirNeg, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const hNeg = createRc5Harness(dirNeg, { sessionId: 's-rc5-1-neg' })
      await hNeg.init()
      hNeg.claim('Fix bug in src/a.js')
      await hNeg.submit({
        plan: 'Fix src/a.js and test',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix bug in src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test', cwd: '.' }],
      })
      hNeg.emitEdit(join(dirNeg, 'src/a.js'))
      hNeg.emitBash('npm test', { exitCode: 0, workdir: dirNeg, outCwd: other })
      assert.equal(await hNeg.stop(), true)
      assert.equal(await hNeg.stop(), false)
      const diskNeg = await hNeg.contracts.readCommitted('s-rc5-1-neg')
      assert.notEqual(diskNeg.verificationStatus, 'verified')
      assert.equal(diskNeg.workStatus, 'paused')
    } finally {
      await cleanupTempDir(dirNeg)
    }
  } finally {
    await cleanupTempDir(dir)
  }
})

test('RC5 #2: cold-restart recovery archives paused pendingActionId safely on Turn 2 while blocking unsafe states', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc5-2-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')

    // Positive: Turn 1 pauses with pending_action_unconfirmed -> cold restart -> Turn 2 recovers and verifies
    const h1 = createRc5Harness(dir, { sessionId: 's-rc5-2' })
    await h1.init()
    h1.claim('Fix bug in src/a.js')
    await h1.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix bug in src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    assert.equal(await h1.stop(), true)
    assert.equal(await h1.stop(), false)
    const afterT1 = await h1.contracts.readCommitted('s-rc5-2')
    assert.equal(afterT1.workStatus, 'paused')
    assert.ok(afterT1.pendingActionId)
    const staleActionId = afterT1.pendingActionId

    const h2 = createRc5Harness(dir, { sessionId: 's-rc5-2' })
    await h2.init({ restart: true })
    // Before Turn 2 submit, stale pendingActionId is preserved on disk for manual reconcile
    assert.equal((await h2.contracts.readCommitted('s-rc5-2')).pendingActionId, staleActionId)

    h2.claim('Continue Turn 2 and fix src/a.js', 2)
    const pre = await h2.agent.ctx.emitPreStep({ agent: h2.agent, messages: [], step: 1, signal: new AbortController().signal })
    assert.ok(pre.messages.some((m) => /\[orchestrator: cold_restart\]/.test(m?.content?.[0]?.text || '')))

    const sub2 = await h2.submit({
      plan: 'Turn 2 fix src/a.js and verify',
      summary: 'Turn 2 fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    assert.equal(sub2.ok, true)
    const afterSub2 = await h2.contracts.readCommitted('s-rc5-2')
    assert.equal(afterSub2.pendingActionId, null)
    assert.ok(afterSub2.reconciledActions.some((r) => r.actionId === staleActionId && r.resolution === 'abandoned_unverified'))
    assert.ok(afterSub2.archivedTasks.some((t) => t.actionId === staleActionId && t.verificationStatus === 'unverified'))

    h2.emitEdit(join(dir, 'src/a.js'))
    h2.emitBash('npm test', { exitCode: 0, workdir: dir })
    assert.equal(await h2.stop(), false)
    const finalDisk = await h2.contracts.readCommitted('s-rc5-2')
    assert.equal(finalDisk.workStatus, 'done')
    assert.equal(finalDisk.verificationStatus, 'verified')

    // Negative controls: unsafe states MUST still block submit
    const negCases = [
      { name: 'running_crash', patch: { workStatus: 'running', riskIds: [] }, workers: 0 },
      { name: 'unknown_side_effects', patch: { workStatus: 'paused', riskIds: ['unknown_side_effects'] }, workers: 0 },
      { name: 'in_flight', patch: { workStatus: 'paused', riskIds: ['pending_action_in_flight'] }, workers: 0 },
      { name: 'active_worker', patch: { workStatus: 'paused', riskIds: ['pending_action_unconfirmed'] }, workers: 1 },
    ]
    for (const nc of negCases) {
      const nd = await mkdtemp(join(tmpdir(), `dsh-rc5-2-${nc.name}-`))
      try {
        await mkdir(join(nd, 'src'), { recursive: true })
        await writeFile(join(nd, 'src/a.js'), 'export const a = 1\n', 'utf8')
        const sid = `s-${nc.name}`
        const nh1 = createRc5Harness(nd, { sessionId: sid })
        await nh1.init()
        nh1.claim('Try Turn 1')
        await nh1.submit({
          plan: 'Turn 1',
          summary: 'Turn 1',
          writeTargets: ['src/a.js'],
          items: [{ id: 'i1', quote: 'Try Turn 1', expect: 'ok', checks: ['c1'] }],
          checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
        })
        await nh1.stop()
        if (nc.patch.workStatus !== 'running') {
          await nh1.stop()
        }
        if (nc.patch.riskIds.length > 0) {
          const cur = await nh1.contracts.readCommitted(sid)
          await nh1.contracts._enqueue(sid, async () => {
            const file = nh1.contracts._fileFor(sid)
            return nh1.contracts._commitUnlocked(sid, file, cur, { ...cur, ...nc.patch })
          })
        }
        if (nc.workers > 0) {
          nh1.store.ensureSession(sid).activeWorkers = [{ workerId: 'w-1', executor: 'workbuddy/hy4flash-free', summary: 'bg' }]
          nh1.store.scheduleSave()
          await nh1.store.flush()
        }
        const nh2 = createRc5Harness(nd, { sessionId: sid })
        if (nc.workers > 0) nh2.setActiveSubagents([{ childId: 'w-1', status: 'running' }])
        await nh2.init({ restart: true })
        nh2.claim('Try Turn 2', 2)
        const blocked = await nh2.submit({
          plan: 'Turn 2',
          summary: 'Turn 2',
          writeTargets: ['src/a.js'],
          items: [{ id: 'i1', quote: 'Try Turn 2', expect: 'ok', checks: ['c1'] }],
          checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
        })
        assert.equal(blocked.ok, false, `Expected blocked for ${nc.name}`)
        assert.match(blocked.error, /Unresolved pending contract action|ineligible/)
      } finally {
        await cleanupTempDir(nd)
      }
    }
  } finally {
    await cleanupTempDir(dir)
  }
})

test('RC5 #3: coverage/artifact guard catches both explicit --coverage and default-config artifacts without auto-deleting, and keeps protocol compact', async () => {
  // Protocol length checks
  const longEff = {
    enabled: true,
    enforceReadOnlyInPlan: true,
    blockShellInPlan: true,
    finalReview: 'smart',
    reviewEverySteps: 10,
    failoverConsecutiveErrors: 3,
    planner: { provider: 'openai', model: 'very-long-planner-model-id-2026' },
    executor: { provider: 'workbuddy', model: 'very-long-executor-model-id-2026' },
    reviewer: { provider: 'anthropic', model: 'very-long-reviewer-model-id-2026' },
  }
  assert.ok(buildContractProtocolSection({ effective: longEff }).length < 1600)
  assert.ok(buildProtocolSection({ effective: longEff }).length < 1800)

  // Path A (explicit --coverage) & Path B (default config creating coverage/ without --coverage flag)
  for (const mode of ['explicit', 'default']) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc5-3-${mode}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const h = createRc5Harness(dir, { sessionId: `s-cov-${mode}` })
      await h.init()
      h.claim('Fix src/a.js')
      const cmd = mode === 'explicit' ? 'npm test -- --coverage' : 'npm test'
      const sub = await h.submit({
        plan: 'Fix src/a.js and test',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: cmd }],
      })
      assert.equal(sub.ok, true)
      if (mode === 'explicit') {
        assert.match(sub.summary, /Advisory: avoid --coverage/)
      }
      h.emitEdit(join(dir, 'src/a.js'))
      // Simulate test runner writing untracked coverage/ output
      await mkdir(join(dir, 'coverage'), { recursive: true })
      const artPath = join(dir, mode === 'explicit' ? 'coverage/lcov.info' : 'coverage/index.html')
      await writeFile(artPath, 'cov', 'utf8')
      h.emitBash(cmd, { exitCode: 0, workdir: dir })
      assert.equal(await h.stop(), false)
      const disk = await h.contracts.readCommitted(`s-cov-${mode}`)
      assert.equal(disk.workStatus, 'paused')
      assert.equal(disk.outcome, 'freeze_and_escalate')
      assert.ok(disk.riskIds.includes('untracked_test_artifacts'))
      // Must NOT auto-delete user/generated files
      assert.equal(existsSync(artPath), true)
    } finally {
      await cleanupTempDir(dir)
    }
  }

  // Baseline immunity: pre-existing coverage/ before submit does not block verified
  const dirBase = await mkdtemp(join(tmpdir(), 'dsh-rc5-3-base-'))
  try {
    await mkdir(join(dirBase, 'src'), { recursive: true })
    await mkdir(join(dirBase, 'coverage'), { recursive: true })
    await writeFile(join(dirBase, 'src/a.js'), 'export const a = 1\n', 'utf8')
    await writeFile(join(dirBase, 'coverage/existing.txt'), 'old', 'utf8')
    const hBase = createRc5Harness(dirBase, { sessionId: 's-cov-base' })
    await hBase.init()
    hBase.claim('Fix src/a.js')
    await hBase.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    hBase.emitEdit(join(dirBase, 'src/a.js'))
    hBase.emitBash('npm test', { exitCode: 0, workdir: dirBase })
    assert.equal(await hBase.stop(), false)
    const diskBase = await hBase.contracts.readCommitted('s-cov-base')
    assert.equal(diskBase.workStatus, 'done')
    assert.equal(diskBase.verificationStatus, 'verified')
  } finally {
    await cleanupTempDir(dirBase)
  }
})
