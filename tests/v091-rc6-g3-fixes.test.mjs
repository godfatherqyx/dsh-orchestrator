import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ContractStore } from '../src/contract-store.js'
import { matchVerifyCommand } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function createRc6Harness(dir, { sessionId = 'sess-rc6-1', getSubagents } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  trackDirStores(dir, [store, telemetry, contracts])

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-6.2-sol' }]
      : [{ id: 'hy4flash-free' }]),
  }
  const hostListeners = new Map()
  const agentListeners = new Map()
  const controller = new OrchestratorController({
    store,
    llm,
    contracts,
    getSubagents: getSubagents || (() => ({ list: () => [] })),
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
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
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
    emitBash(command, { exitCode = 0, stdout = 'ok', workdir = dir } = {}) {
      const callId = `bash-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command, workdir } } })
      const output = { exitCode, stdout, stderr: '', signal: null, timedOut: false, aborted: false }
      controller.onToolPostExecute({ agent, callId }, { output })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: exitCode !== 0, output } })
    },
    async stop() {
      return agent.ctx.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
    },
  }
}

test('RC6 #1-3: blocks version flags (-v) and changed env vars (CI=false vs CI=true) in matchVerifyCommand and turn-stopping', async () => {
  // Unit assertions for counterexamples 1-3
  assert.equal(matchVerifyCommand('npm test -v', 'npm test').matched, false)
  assert.equal(matchVerifyCommand('node --test -v', 'node --test').matched, false)
  assert.equal(matchVerifyCommand('CI=false npm test', 'CI=true npm test').matched, false)
  assert.equal(matchVerifyCommand('npm test', 'CI=true npm test').matched, false)
  // Exact env prefix still passes
  assert.equal(matchVerifyCommand('CI=true npm test', 'CI=true npm test').matched, true)

  for (const [idx, planCmd, execCmd] of [
    [1, 'npm test', 'npm test -v'],
    [2, 'node --test', 'node --test -v'],
    [3, 'CI=true npm test', 'CI=false npm test'],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc6-ce${idx}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const h = createRc6Harness(dir, { sessionId: `s-ce-${idx}` })
      await h.init()
      h.claim('Fix src/a.js')
      await h.submit({
        plan: 'Fix src/a.js',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: planCmd }],
      })
      h.emitEdit(join(dir, 'src/a.js'))
      h.emitBash(execCmd, { exitCode: 0, stdout: 'v10.9.9', workdir: dir })
      assert.equal(await h.stop(), true)
      assert.equal(await h.stop(), false)
      const disk = await h.contracts.readCommitted(`s-ce-${idx}`)
      assert.notEqual(disk.verificationStatus, 'verified')
      assert.equal(disk.workStatus, 'paused')
    } finally {
      await cleanupTempDir(dir)
    }
  }
})

test('RC6 #4-6: cold-restart blocks when worker status throws/unknown, preserves pendingActionId on invalid submit, and allows confirmed-stopped recovery', async () => {
  // #4 (getStatus throws) & #5 (getStatus returns unknown) MUST block Turn 2 submit and preserve pendingActionId
  for (const kind of ['throws', 'unknown', 'confirmed_stopped']) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc6-w-${kind}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const sid = `s-w-${kind}`
      const h1 = createRc6Harness(dir, { sessionId: sid })
      await h1.init()
      h1.claim('Fix src/a.js')
      await h1.submit({
        plan: 'Fix src/a.js',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      })
      assert.equal(await h1.stop(), true)
      assert.equal(await h1.stop(), false)
      h1.store.ensureSession(sid).activeWorkers = [{ workerId: 'w-old-1', executor: 'workbuddy/hy4flash-free', summary: 'old' }]
      h1.store.scheduleSave()
      await h1.store.flush()
      const beforeRestart = await h1.contracts.readCommitted(sid)
      assert.ok(beforeRestart.pendingActionId)

      const h2 = createRc6Harness(dir, {
        sessionId: sid,
        getSubagents: () => ({
          getStatus: () => {
            if (kind === 'throws') throw new Error('subagent store unreachable')
            if (kind === 'unknown') return { status: 'unknown' }
            return { status: 'stopped' }
          },
        }),
      })
      await h2.init({ restart: true })
      h2.claim('Continue Turn 2', 2)
      const sub2 = await h2.submit({
        plan: 'Continue Turn 2',
        summary: 'Continue Turn 2',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Continue Turn 2', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      })
      if (kind === 'confirmed_stopped') {
        assert.equal(sub2.ok, true)
        assert.equal((await h2.contracts.readCommitted(sid)).pendingActionId, null)
      } else {
        assert.equal(sub2.ok, false)
        assert.match(sub2.error, /Unresolved pending contract action/)
        assert.equal((await h2.contracts.readCommitted(sid)).pendingActionId, beforeRestart.pendingActionId)
      }
    } finally {
      await cleanupTempDir(dir)
    }
  }

  // #6: Invalid submit (only plan, missing required fields) after cold restart MUST preserve pendingActionId & ledger
  const dir6 = await mkdtemp(join(tmpdir(), 'dsh-rc6-ce6-'))
  try {
    await mkdir(join(dir6, 'src'), { recursive: true })
    await writeFile(join(dir6, 'src/a.js'), 'export const a = 1\n', 'utf8')
    const sid = 's-ce-6'
    const h1 = createRc6Harness(dir6, { sessionId: sid })
    await h1.init()
    h1.claim('Fix src/a.js')
    await h1.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    assert.equal(await h1.stop(), true)
    assert.equal(await h1.stop(), false)
    const oldLedger = await h1.contracts.readCommitted(sid)
    assert.ok(oldLedger.pendingActionId)

    const h2 = createRc6Harness(dir6, { sessionId: sid })
    await h2.init({ restart: true })
    h2.claim('Turn 2 incomplete submit', 2)
    const badSub = await h2.submit({ plan: 'Only plan provided, missing targets/items/checks' })
    assert.equal(badSub.ok, false)
    const afterBadSub = await h2.contracts.readCommitted(sid)
    assert.equal(afterBadSub.pendingActionId, oldLedger.pendingActionId)
    assert.equal(afterBadSub.workStatus, 'paused')
    assert.equal(afterBadSub.reconciledActions?.length || 0, 0)

    // Budget rejection after valid fields MUST also preserve pendingActionId & ledger
    h2.store.updateGlobal({ sessionBudgetUsd: 0.0001 })
    const budgetSub = await h2.submit({
      plan: 'Continue Turn 2',
      summary: 'Continue Turn 2',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Turn 2 incomplete submit', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    assert.equal(budgetSub.ok, false)
    assert.match(budgetSub.error, /budget cap/i)
    const afterBudgetSub = await h2.contracts.readCommitted(sid)
    assert.equal(afterBudgetSub.pendingActionId, oldLedger.pendingActionId)
    assert.equal(afterBudgetSub.workStatus, 'paused')
    assert.equal(afterBudgetSub.reconciledActions?.length || 0, 0)
  } finally {
    await cleanupTempDir(dir6)
  }
})

test('RC6 #7: non-Git workspace detects per-file coverage/new.txt even when coverage/old.txt existed at baseline, without auto-deleting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc6-ce7-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'coverage'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    await writeFile(join(dir, 'coverage/old.txt'), 'baseline', 'utf8')

    const h = createRc6Harness(dir, { sessionId: 's-ce-7' })
    await h.init()
    h.claim('Fix src/a.js')
    await h.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    h.emitEdit(join(dir, 'src/a.js'))
    await writeFile(join(dir, 'coverage/new.txt'), 'new artifact', 'utf8')
    h.emitBash('npm test', { exitCode: 0, workdir: dir })
    assert.equal(await h.stop(), false)
    const disk = await h.contracts.readCommitted('s-ce-7')
    assert.notEqual(disk.verificationStatus, 'verified')
    assert.equal(disk.workStatus, 'paused')
    assert.ok(disk.riskIds.includes('untracked_test_artifacts'))
    // Must NEVER auto-delete user files
    assert.equal(existsSync(join(dir, 'coverage/old.txt')), true)
    assert.equal(existsSync(join(dir, 'coverage/new.txt')), true)
  } finally {
    await cleanupTempDir(dir)
  }
})
