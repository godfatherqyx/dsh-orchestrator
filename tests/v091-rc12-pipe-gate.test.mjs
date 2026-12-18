import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EvidenceTracker, EVIDENCE_STATUS } from '../src/evidence.js'
import { ContractStore } from '../src/contract-store.js'
import { matchVerifyCommand, validateContractVerifyCommand } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { IsolatedWorkerRegistry } from '../src/workers.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function createRc12Harness(dir, { sessionId = 'sess-rc12-1' } = {}) {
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
    emitHost,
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
    emitBash(command, { exitCode = 0, stdout = 'ok', workdir = dir, missingExit = false, timedOut = false, background = false } = {}) {
      const callId = `bash-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command, workdir } } })
      const output = missingExit
        ? { stdout, stderr: '', missingOutput: true }
        : (background
          ? { background: true, jobId: 'job-bg-1', stdout: 'started' }
          : { exitCode, stdout, stderr: '', signal: null, timedOut, aborted: false })
      controller.onToolPostExecute({ agent, callId }, { output })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: !missingExit && !background && !timedOut && exitCode !== 0, output } })
    },
    async stop() {
      return agent.ctx.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
    },
  }
}

function feedWorkerBash(reg, wid, callId, command, exitCode = 0) {
  reg.recordChildEvent(wid, {
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: { command } },
  })
  reg.recordToolOutcome(wid, callId, {
    exitCode,
    signal: null,
    timedOut: false,
    aborted: false,
    stdout: exitCode === 0 ? 'ok' : 'fail',
    stderr: '',
  })
  reg.recordChildEvent(wid, {
    type: 'tool/result',
    data: { callId, isError: exitCode !== 0, output: { exitCode } },
  })
}

test('RC12 #1: upfront rejection of ALL top-level pipes across all 5 entrypoints with atomic rollback & positive controls', async () => {
  const pipedCmds = [
    'node a.js | cat',
    'node a.js | head -n 1',
    'node a.js | tail -n 1',
    'node a.js|cat',
    'node a.js | grep ok',
    'node a.js | sed -n 1p | wc -l',
    'node a.js | wc -l && node b.js',
    'node a.js 2>&1 | cat',
    'node a.js |& cat',
    String.raw`node a.js \>|cat`,
    String.raw`node a.js \> |cat`,
    String.raw`node a.js \\\>|head -n 1`,
    String.raw`node a.js \\\\\>|tail -n 1`,
    `node a.js '>'|cat`,
  ]

  const safeCmds = [
    `node -e "console.log('ok | cat')"`,
    `node -e 'console.log("a | b || c ; d")'`,
    String.raw`echo ok \| cat`,
    String.raw`node a.js \>\|cat`,
    `node a.js 'a>|b'`,
    'node a.js',
    'node a.js 2>&1',
    'node a.js && node b.js',
  ]

  for (const cmd of pipedCmds) {
    const res = validateContractVerifyCommand(cmd)
    assert.equal(res.ok, false, `Expected validateContractVerifyCommand to reject pipe: ${cmd}`)
    assert.match(res.reason, /pipe/i)
    assert.match(res.hint || '', /\|/)
  }

  for (const cmd of safeCmds) {
    const res = validateContractVerifyCommand(cmd)
    assert.equal(res.ok, true, `Expected validateContractVerifyCommand to accept safe cmd: ${cmd}`)
    const vm = matchVerifyCommand(cmd, cmd)
    assert.equal(vm.matched, true)
    assert.equal(vm.pipedDisplay, false)
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc12-1-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    const sid = 's-rc12-1'
    const h = createRc12Harness(dir, { sessionId: sid })
    await h.init()
    h.claim('Fix src/a.js')

    for (const cmd of pipedCmds) {
      // 1. checks[]
      const r1 = await h.submit({
        plan: 'Fix',
        writeTargets: ['src/a.js'],
        checks: [{ id: 'chk-pipe', command: cmd, when: 'after', owner: 'executor' }],
      })
      assert.equal(r1.ok, false, `checks[] must reject: ${cmd}`)
      assert.match(r1.error, /chk-pipe/)
      assert.match(r1.error, /pipe/i)
      assert.equal(await h.contracts.readCommitted(sid), null)

      // 2. verify (string element in verify[])
      const r2 = await h.submit({
        plan: 'Fix',
        writeTargets: ['src/a.js'],
        verify: [cmd],
      })
      assert.equal(r2.ok, false, `verify[string] must reject: ${cmd}`)
      assert.match(r2.error, /pipe/i)
      assert.equal(await h.contracts.readCommitted(sid), null)

      // 3. verify (object element in verify[])
      const r3 = await h.submit({
        plan: 'Fix',
        writeTargets: ['src/a.js'],
        verify: [{ id: 'v-obj', command: cmd, owner: 'executor' }],
      })
      assert.equal(r3.ok, false, `verify[object] must reject: ${cmd}`)
      assert.match(r3.error, /v-obj/)
      assert.match(r3.error, /pipe/i)
      assert.equal(await h.contracts.readCommitted(sid), null)

      // 4. verifyCommand
      const r4 = await h.submit({
        plan: 'Fix',
        writeTargets: ['src/a.js'],
        verifyCommand: cmd,
      })
      assert.equal(r4.ok, false, `verifyCommand must reject: ${cmd}`)
      assert.match(r4.error, /pipe/i)
      assert.equal(await h.contracts.readCommitted(sid), null)
    }

    // 5. bind (single + batch) atomicity and zero supplementBatch quota deduction
    const okSub = await h.submit({
      plan: 'Fix',
      writeTargets: ['src/a.js'],
      checks: [
        { id: 'c1', when: 'after', owner: 'executor' },
        { id: 'b-good', when: 'after', owner: 'executor' },
        { id: 'b-bad', when: 'after', owner: 'executor' },
      ],
    })
    assert.equal(okSub.ok, true)
    const beforeLedger = await h.contracts.readCommitted(sid)
    const beforeUsage = beforeLedger.remainingActions.supplementBatch

    const badBindSingle = await h.bind({
      id: 'c1',
      command: 'node a.js | head -n 1',
    })
    assert.equal(badBindSingle.ok, false)
    assert.match(badBindSingle.error, /c1/)
    assert.match(badBindSingle.error, /pipe/i)
    let afterLedger = await h.contracts.readCommitted(sid)
    assert.equal(!afterLedger.checks.find((c) => c.id === 'c1').bound, true)
    assert.equal(afterLedger.remainingActions.supplementBatch, beforeUsage)

    const badBindBatch = await h.bind({
      bindings: [
        { id: 'b-good', command: 'node a.js' },
        { id: 'b-bad', command: 'node a.js | tail -n 1' },
      ],
    })
    assert.equal(badBindBatch.ok, false)
    assert.match(badBindBatch.error, /b-bad/)
    afterLedger = await h.contracts.readCommitted(sid)
    assert.equal(!afterLedger.checks.find((c) => c.id === 'b-good').bound, true)
    assert.equal(!afterLedger.checks.find((c) => c.id === 'b-bad').bound, true)
    assert.equal(afterLedger.remainingActions.supplementBatch, beforeUsage)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('RC12 #2: runtime defense-in-depth blocks legacy piped contracts, __repo_regression__, appended pipes, and preserves timeout/missing/stale guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc12-2-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    const sid = 's-rc12-2'
    const h = createRc12Harness(dir, { sessionId: sid })
    await h.init()
    h.claim('Fix src/a.js')

    const sub = await h.submit({
      plan: 'Fix',
      writeTargets: ['src/a.js'],
      checks: [
        { id: 'chk-legacy', command: 'node a.js', when: 'after', owner: 'executor' },
        { id: 'chk-clean', command: 'node b.js', when: 'after', owner: 'executor' },
      ],
      repoRegression: 'node reg.js',
    })
    assert.equal(sub.ok, true)

    // Simulate a legacy cold-restarted ledger that already contains piped check + piped regression.
    const rt = h.controller._runtimeFor(sid)
    const legacyChk = rt.contract.checks.find((c) => c.id === 'chk-legacy')
    legacyChk.command = 'node a.js | cat'
    rt.contract.repoRegression = 'node reg.js | tail -n 1'
    rt.contractTracker.checks.get('chk-legacy').command = 'node a.js | cat'
    rt.contractTracker.regression = {
      id: '__repo_regression__',
      command: 'node reg.js | tail -n 1',
      when: 'after',
      status: EVIDENCE_STATUS.MISSING,
      requiredSubcommands: ['node reg.js | tail -n 1'],
      matchedSubcommands: [],
    }
    h.emitEdit(join(dir, 'src/a.js'))

    // Execute both legacy piped commands with exitCode 0 -> must stay UNKNOWN (never PASSED)
    h.emitBash('node a.js | cat', { exitCode: 0, stdout: 'masked failure' })
    h.emitBash('node reg.js | tail -n 1', { exitCode: 0, stdout: 'masked reg failure' })
    // Execute clean check with appended pipe -> must also stay UNKNOWN
    h.emitBash('node b.js | grep ok', { exitCode: 0, stdout: 'ok' })

    assert.equal(rt.contractTracker.checks.get('chk-legacy')?.status, EVIDENCE_STATUS.UNKNOWN)
    assert.equal(rt.contractTracker.checks.get('chk-legacy')?.reason, 'piped_display_obscured_exit')
    assert.equal(rt.contractTracker.regression?.status, EVIDENCE_STATUS.UNKNOWN)
    assert.equal(rt.contractTracker.regression?.reason, 'piped_display_obscured_exit')
    assert.equal(rt.contractTracker.checks.get('chk-clean')?.status, EVIDENCE_STATUS.UNKNOWN)
    assert.equal(rt.contractTracker.checks.get('chk-clean')?.reason, 'piped_display_obscured_exit')

    // Preserved guards: timeout, missingOutput, and post-check edit (stale)
    h.emitBash('node b.js', { exitCode: 0, timedOut: true })
    assert.equal(rt.contractTracker.checks.get('chk-clean')?.status, EVIDENCE_STATUS.UNKNOWN)
    h.emitBash('node b.js', { missingExit: true })
    assert.equal(rt.contractTracker.checks.get('chk-clean')?.status, EVIDENCE_STATUS.UNKNOWN)
    h.emitBash('node b.js', { exitCode: 0 })
    assert.equal(rt.contractTracker.checks.get('chk-clean')?.status, EVIDENCE_STATUS.PASSED)
    h.emitEdit(join(dir, 'src/a.js'))
    assert.equal(rt.contractTracker.checks.get('chk-clean')?.status, EVIDENCE_STATUS.STALE)

    // Turn-stopping must NOT accept legacy piped checks as verified
    await h.stop()
    assert.notEqual(rt.contract.phase, 'verified')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('RC12 #3: partial-subcommand pipe bypass cannot pass IsolatedWorkerRegistry, state-machine verifyEvidence, or EvidenceTracker', async () => {
  // 1. IsolatedWorkerRegistry: cmd1 | cat (exit 0) then cmd2 (exit 0) must NOT pass
  {
    const reg = new IsolatedWorkerRegistry()
    const wid = 'w-pipe-partial-1'
    reg.register('p1', {
      workerId: wid,
      executor: 'workbuddy/hy4flash-free',
      verifyCommand: 'node one.js && node two.js',
    })
    feedWorkerBash(reg, wid, 'c1', 'node one.js | cat', 0)
    assert.equal(reg.getWorker(wid).verifyStatus, 'unconfirmed')
    feedWorkerBash(reg, wid, 'c2', 'node two.js', 0)
    assert.notEqual(reg.getWorker(wid).verifyStatus, 'passed')

    // Also: cmd1 (exit 0) -> cmd1 | cat (exit 0) -> cmd2 (exit 0) must NOT pass
    const wid2 = 'w-pipe-partial-2'
    reg.register('p1', {
      workerId: wid2,
      executor: 'workbuddy/hy4flash-free',
      verifyCommand: 'node one.js && node two.js',
    })
    feedWorkerBash(reg, wid2, 'd1', 'node one.js', 0)
    feedWorkerBash(reg, wid2, 'd2', 'node one.js | cat', 0)
    assert.equal(reg.getWorker(wid2).verifyStatus, 'unconfirmed')
    feedWorkerBash(reg, wid2, 'd3', 'node two.js', 0)
    assert.notEqual(reg.getWorker(wid2).verifyStatus, 'passed')
  }

  // 2. EvidenceTracker: pipedDisplay=true strips matchedSubs and marks UNKNOWN
  {
    const tracker = new EvidenceTracker({
      checks: [{ id: 'c-compound', command: 'node one.js && node two.js', when: 'after', owner: 'executor' }],
    })
    tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 0, callId: 'e1', checkId: 'c-compound', workRev: 1 })
    const r1 = tracker.recordCallResult({
      sessionId: 's1',
      generation: 1,
      wave: 0,
      callId: 'e1',
      checkId: 'c-compound',
      matchedSubs: ['node one.js'],
      result: { output: { exitCode: 0, stdout: 'ok', stderr: '', signal: null, timedOut: false, aborted: false } },
      pipedDisplay: false,
      currentWorkRev: 1,
    })
    assert.equal(r1.status, EVIDENCE_STATUS.MISSING)
    assert.equal(r1.reason, 'partial_subcommands_only')

    tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 0, callId: 'e2', checkId: 'c-compound', workRev: 1 })
    const r2 = tracker.recordCallResult({
      sessionId: 's1',
      generation: 1,
      wave: 0,
      callId: 'e2',
      checkId: 'c-compound',
      matchedSubs: ['node one.js'],
      result: { output: { exitCode: 0, stdout: 'ok', stderr: '', signal: null, timedOut: false, aborted: false } },
      pipedDisplay: true,
      currentWorkRev: 1,
    })
    assert.equal(r2.status, EVIDENCE_STATUS.UNKNOWN)
    assert.deepEqual(tracker.checks.get('c-compound').matchedSubcommands, [])
  }

  // 3. state-machine non-contract verifyEvidence: cmd1 | cat then cmd2 must NOT pass
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc12-3-'))
  try {
    const h = createRc12Harness(dir, { sessionId: 's-rc12-3' })
    await h.init()
    h.store.updateGlobal({ contractMode: 'off' })
    h.store.ensureSession('s-rc12-3').phase = 'executing'
    const rt = h.controller._runtimeFor('s-rc12-3')
    rt.verifyEvidence = {
      command: 'node one.js && node two.js',
      requiredSubcommands: ['node one.js', 'node two.js'],
      matchedSubcommands: [],
      status: 'not-observed',
      callId: null,
    }
    h.emitBash('node one.js | cat', { exitCode: 0 })
    assert.equal(rt.verifyEvidence.status, 'unconfirmed')
    assert.deepEqual(rt.verifyEvidence.matchedSubcommands, [])

    h.emitBash('node two.js', { exitCode: 0 })
    assert.notEqual(rt.verifyEvidence.status, 'passed')
  } finally {
    await cleanupTempDir(dir)
  }
})
