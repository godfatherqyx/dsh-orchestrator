import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyContractBind } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { buildContractProtocolSection } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function createRc11Harness(dir, { sessionId = 'sess-rc11-1' } = {}) {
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
  const controller = new OrchestratorController({ store, llm, contracts })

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
    contracts,
    controller,
    agent,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        finalReview: 'smart',
        planner: PLANNER,
        executor: EXECUTOR,
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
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
    async bind(input) {
      return controller.executeContract({ action: 'bind', ...input }, {
        agent,
        callId: `bind-${++step}`,
        signal: new AbortController().signal,
      })
    },
    emitEdit(filePath) {
      const callId = `edit-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'edit', arguments: { file_path: filePath } } })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: false } })
    },
    emitBash(command, { exitCode = 0, stdout = 'ok', workdir = dir, missingExit = false, background = false } = {}) {
      const callId = `bash-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command, workdir } } })
      const output = missingExit
        ? { stdout, stderr: '', missingOutput: true }
        : (background
          ? { background: true, jobId: 'job-bg-1', stdout: 'started' }
          : { exitCode, stdout, stderr: '', signal: null, timedOut: false, aborted: false })
      controller.onToolPostExecute({ agent, callId }, { output })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: !missingExit && !background && exitCode !== 0, output } })
    },
    async stop() {
      return agent.ctx.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
    },
  }
}

test('RC11 #1: checks, verify, verifyCommand, and bind reject heredoc/unsafe chaining upfront with actionable error and zero state/quota mutation', async () => {
  assert.ok(buildContractProtocolSection({ effective: { enabled: true, enforceReadOnlyInPlan: true, planner: PLANNER, executor: EXECUTOR } }).length < 1600)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc11-1-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    const sid = 's-rc11-1'
    const h = createRc11Harness(dir, { sessionId: sid })
    await h.init()
    h.claim('Fix src/a.js')

    const unsafeCmds = [
      "node <<'JS'\nprocess.exitCode = 0\nJS",
      'node smoke.js; true',
      'node smoke.js || true',
      'node smoke.js\ntrue',
      'node smoke.js &',
      'cd src && node smoke.js',
    ]

    for (const badCmd of unsafeCmds) {
      const rChecks = await h.submit({
        plan: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'ok', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: badCmd }],
      })
      assert.equal(rChecks.ok, false)
      assert.match(rChecks.error, /Check "c1"/)
      assert.match(rChecks.error, /single-line/)

      const rVerify = await h.submit({
        plan: 'Fix src/a.js',
        targets: ['src/a.js'],
        verify: [badCmd],
      })
      assert.equal(rVerify.ok, false)
      assert.match(rVerify.error, /single-line/)

      const rVerifyCmd = await h.submit({
        plan: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'ok', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'node smoke.js' }],
        verifyCommand: badCmd,
      })
      assert.equal(rVerifyCmd.ok, false)
      assert.match(rVerifyCmd.error, /verifyCommand/)
    }
    assert.equal(await h.contracts.readCommitted(sid), null)

    // Submit with unbound checks, then try bad bind -> zero half-bound state, zero quota consumption
    const subUnbound = await h.submit({
      plan: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'ok', checks: ['c1', 'c2'] }],
      checks: [{ id: 'c1', when: 'after' }, { id: 'c2', when: 'after' }],
    })
    assert.equal(subUnbound.ok, true)

    const badBind = await h.bind({
      bindings: [
        { id: 'c1', command: 'node smoke.js' },
        { id: 'c2', command: "node <<'JS'\nprocess.exitCode=0\nJS" },
      ],
    })
    assert.equal(badBind.ok, false)
    assert.match(badBind.error, /Check "c2"/)
    const ledgerAfterBadBind = await h.contracts.readCommitted(sid)
    assert.equal(ledgerAfterBadBind.checks.every((c) => !c.bound), true)
    assert.equal(ledgerAfterBadBind.remainingActions.supplementBatch, 1)

    // Pure applyContractBind atomic rollback on second bad binding
    const pureContract = h.controller._runtimeFor(sid).contract
    const pureRes = applyContractBind(pureContract, {
      bindings: [{ id: 'c1', command: 'node smoke.js' }, { id: 'c2', command: 'node x.js; true' }],
    }, { callerRole: 'executor', taskId: pureContract.taskId, contractRev: pureContract.contractRev })
    assert.equal(pureRes.ok, false)
    assert.equal(pureContract.checks.every((c) => !c.bound), true)

    // Valid quoted-semicolon command succeeds
    const okBind = await h.bind({
      bindings: [
        { id: 'c1', command: "node -e 'let n=1; n++'" },
        { id: 'c2', command: 'node smoke.js' },
      ],
    })
    assert.equal(okBind.ok, true)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('RC11 #2: multi-check separate execution settles supplement cleanly, truncates long steer echo, and rejects forged/compound/drifted evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc11-2-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    const sid = 's-rc11-2'
    const h = createRc11Harness(dir, { sessionId: sid })
    await h.init()
    h.claim('Fix src/a.js')

    const longCmd = `node -e "${'a=1;'.repeat(45)}process.exit(0)"`
    assert.ok(longCmd.length > 160)
    const sub = await h.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [
        { id: 'i1', quote: 'Fix src/a.js', expect: 'c1 passes', checks: ['c1'] },
        { id: 'i2', quote: 'Fix src/a.js', expect: 'c2 passes', checks: ['c2'] },
      ],
      checks: [
        { id: 'c1', when: 'after', command: 'npm test' },
        { id: 'c2', when: 'after', command: longCmd },
      ],
    })
    assert.equal(sub.ok, true)
    h.emitEdit(join(dir, 'src/a.js'))

    // Run c1 + combined c1&&extra (ignored) + forged missingExit c2 -> supplement steer fires
    h.emitBash('npm test', { exitCode: 0, workdir: dir })
    h.emitBash('npm test && node extra.js', { exitCode: 0, workdir: dir })
    h.emitBash(longCmd, { missingExit: true, workdir: dir })
    assert.equal(await h.stop(), true)

    const steerText = h.agent.steered.at(-1)?.content?.[0]?.text || ''
    assert.match(steerText, /Run each missing\/stale check separately/)
    assert.equal(steerText.includes(longCmd), false)
    assert.ok(steerText.includes('...'))

    // Now run c2 separately with real exitCode 0 on same workRev -> settles pendingActionId -> done/verified
    h.emitBash(longCmd, { exitCode: 0, workdir: dir })
    assert.equal(await h.stop(), false)
    const disk = await h.contracts.readCommitted(sid)
    assert.equal(disk.workStatus, 'done')
    assert.equal(disk.verificationStatus, 'verified')
    assert.equal(disk.pendingActionId, null)

    // Negative control: real edit after checks pass increments workRev -> stale -> cannot verify without re-run
    const sidDrift = 's-rc11-drift'
    const hDrift = createRc11Harness(dir, { sessionId: sidDrift })
    await hDrift.init()
    hDrift.claim('Fix src/a.js')
    await hDrift.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    hDrift.emitEdit(join(dir, 'src/a.js'))
    hDrift.emitBash('npm test', { exitCode: 0, workdir: dir })
    hDrift.emitEdit(join(dir, 'src/a.js')) // post-check write -> workRev drift -> stale!
    assert.equal(await hDrift.stop(), true)
    assert.equal(await hDrift.stop(), false)
    const driftDisk = await hDrift.contracts.readCommitted(sidDrift)
    assert.notEqual(driftDisk.verificationStatus, 'verified')
    assert.equal(driftDisk.workStatus, 'paused')

    // Negative control: unknown background side effect blocks verified
    const sidBg = 's-rc11-bg'
    const hBg = createRc11Harness(dir, { sessionId: sidBg })
    await hBg.init()
    hBg.claim('Fix src/a.js')
    await hBg.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    hBg.emitEdit(join(dir, 'src/a.js'))
    hBg.emitBash('npm test', { exitCode: 0, workdir: dir })
    hBg.emitBash('node helper.js > out.txt', { background: true, workdir: dir })
    assert.equal(await hBg.stop(), false)
    const bgDisk = await hBg.contracts.readCommitted(sidBg)
    assert.notEqual(bgDisk.verificationStatus, 'verified')
    assert.equal(bgDisk.workStatus, 'paused')
  } finally {
    await cleanupTempDir(dir)
  }
})
