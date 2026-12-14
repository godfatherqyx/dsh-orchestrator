import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { handleOrchestratorCommand } from '../src/commands.js'
import { CONTRACT_TOOL } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { HANDBACK_TOOL, HANDOFF_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function createHarness(dir, { contractMode = 'on', highContext = false } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const listeners = new Map()
  const aListeners = new Map()
  let includedRegistry = null
  const controller = new OrchestratorController({ store, llm, contracts })
  const agent = {
    id: 'sess-q1q2-1',
    status: 'idle',
    session: { id: 'sess-q1q2-1', header: { cwd: dir } },
    model: {
      provider: PLANNER.provider,
      model: PLANNER.model,
      current() { return { provider: this.provider, model: this.model } },
      select(sel) { this.provider = sel.provider; this.model = sel.model },
    },
    steered: [],
    steer(m) { this.steered.push(m) },
    followup() {},
    ctx: {
      on: (ev, fn) => { const l = aListeners.get(ev) || []; l.push(fn); aListeners.set(ev, l); return () => {} },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of aListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [agent], get: () => agent },
    tools: {
      guard: () => () => {},
      register: () => () => {},
      include: (reg) => { includedRegistry = reg; return () => {} },
    },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }
  const emitHost = (ev, ...args) => {
    for (const fn of listeners.get(ev) || []) fn(...args)
  }

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    emitHost,
    getIncluded: () => includedRegistry,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode,
        planner: PLANNER,
        executor: EXECUTOR,
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
      emitHost('agent/created', { agent })
      if (highContext) {
        controller._runtimeFor(agent.id).lastBilledInput = 150000
      }
    },
    emitBash(callId, command, exitCode, stdoutText = 'ok') {
      emitHost('session/event', agent.session, { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } })
      emitHost('tools/result', { agent, callId }, {
        output: { kind: 'foreground', cwd: dir, exitCode, stdout: { text: stdoutText, truncated: false }, stderr: { text: '', truncated: false } },
        isError: exitCode !== 0,
      })
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: exitCode !== 0 } })
    },
  }
}

test('Q1(a): active contract hides and blocks legacy handback across include/guard/cached execute, while non-contract fallback keeps legacy handback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-q1-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dir, { contractMode: 'on' })
    await h.init()
    const reg = h.getIncluded()

    // In planning before submit: HANDBACK_TOOL is visible in include; cache its definition
    const cachedHandback = reg.get(HANDBACK_TOOL, h.agent)
    assert.ok(cachedHandback)
    assert.ok(reg.getAll(h.agent).some((t) => t.name === HANDBACK_TOOL))
    assert.ok(reg.get(CONTRACT_TOOL, h.agent))

    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)
    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Update a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'c-sub', signal: new AbortController().signal })
    assert.equal(sub.ok, true)
    assert.equal(sub.owner, 'inline')
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')
    assert.equal(h.agent.model.provider, EXECUTOR.provider)

    // Active contract execution hides & blocks HANDBACK_TOOL in include, checkGuard, and cached execute
    assert.equal(reg.get(HANDBACK_TOOL, h.agent), undefined)
    assert.equal(reg.getAll(h.agent).some((t) => t.name === HANDBACK_TOOL), false)
    const guardRes = h.controller.checkGuard({ agent: h.agent, name: HANDBACK_TOOL, arguments: { reason: 'stuck', report: 'detail' } })
    assert.ok(guardRes?.reason)
    assert.match(guardRes.reason, /active contract/i)

    await assert.rejects(
      () => cachedHandback.execute({ reason: 'stuck', report: 'detail' }, { agent: h.agent }),
      /active contract/i,
    )
    // Must not mutate phase, model, or contract ledger
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')
    assert.equal(h.agent.model.provider, EXECUTOR.provider)
    assert.ok(h.controller._runtimeFor(h.agent.id).contract)
    assert.equal(h.contracts.getCached(h.agent.id).workStatus, 'running')

    // Positive control: contractMode="on" with high context falls back to legacy handoff -> HANDBACK_TOOL works
    const hLegacy = createHarness(dir, { contractMode: 'on', highContext: true })
    await hLegacy.init()
    const regLeg = hLegacy.getIncluded()
    assert.ok(regLeg.get(HANDOFF_TOOL, hLegacy.agent))
    hLegacy.controller.onInboxClaimed(hLegacy.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run task' }] }, 1)
    const hoff = await hLegacy.controller.executeHandoff({
      mode: 'inline',
      plan: '- Run task',
      targetFiles: ['a.js'],
    }, { agent: hLegacy.agent, callId: 'ho1', signal: new AbortController().signal })
    assert.equal(hoff.handedOff, true)
    assert.ok(regLeg.get(HANDBACK_TOOL, hLegacy.agent))
    assert.equal(hLegacy.controller.checkGuard({ agent: hLegacy.agent, name: HANDBACK_TOOL, arguments: { reason: 'blocked', report: 'need help' } }), undefined)
    const hbRes = await hLegacy.controller.executeHandback({ reason: 'blocked', report: 'need help' }, { agent: hLegacy.agent })
    assert.equal(hbRes.handedBack, true)
    assert.equal(hLegacy.store.getSession(hLegacy.agent.id).phase, 'planning')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Q1(a) pre-dispatch authority guard: pauses safely without deducting quota or steering read-only Planner when role/model mismatches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-q1-auth-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dir, { contractMode: 'on' })
    await h.init()
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-auth', signal: new AbortController().signal })
    assert.equal(sub.ok, true)

    h.emitBash('b1', 'npm test', 1, 'FAIL')
    // Simulate phase drifted to read-only planning while contract owner is inline
    h.store.getSession(h.agent.id).phase = 'planning'
    h.agent.model.select(PLANNER)

    const cont = await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
    assert.equal(cont, false)
    assert.equal(h.agent.steered.length, 0)
    const ledger = h.contracts.getCached(h.agent.id)
    assert.equal(ledger.workStatus, 'paused')
    assert.equal(ledger.outcome, 'pause')
    assert.equal(ledger.pendingActionId, null)
    assert.equal(ledger.remainingActions.localFix, 1)
    assert.ok(ledger.riskIds.includes('owner_role_mismatch'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Q2(a): explicit human /orchestrator contract reconcile (preview, safety gates, rollback, abandon, idempotency, late result, and settle)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-q2-rec-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dir, { contractMode: 'on' })
    await h.init()

    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
    const sub1 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-1', signal: new AbortController().signal })
    assert.equal(sub1.ok, true)

    // Fail once -> executor_local_fix dispatched -> stop without running fix -> pending_action_unconfirmed
    h.emitBash('b1', 'npm test', 1, 'FAIL')
    const cont1 = await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
    assert.equal(cont1, true)
    const cont2 = await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
    assert.equal(cont2, false)

    const pausedLedger = h.contracts.getCached(h.agent.id)
    assert.equal(pausedLedger.outcome, 'pause')
    assert.ok(pausedLedger.pendingActionId)
    assert.equal(pausedLedger.remainingActions.localFix, 0)
    const oldTaskId = pausedLedger.taskId
    const oldGen = pausedLedger.generation
    const oldPendingId = pausedLedger.pendingActionId

    // Ordinary new user turn must NOT clear pendingActionId
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Start unrelated task' }] }, 2)
    assert.equal(h.contracts.getCached(h.agent.id).pendingActionId, oldPendingId)
    const blockedSub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Unrelated task',
      writeTargets: ['a.js'],
      items: [{ id: 'i2', quote: 'Start unrelated task', expect: 'ok', checks: ['c2'] }],
      checks: [{ id: 'c2', when: 'after', command: 'npm run lint' }],
    }, { agent: h.agent, callId: 'sub-blocked', signal: new AbortController().signal })
    assert.equal(blockedSub.ok, false)
    assert.match(blockedSub.error, /Unresolved pending contract action/)

    // Preview command shows exact IDs and does not mutate ledger
    const preview = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: 'contract reconcile',
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(preview.kind, 'success')
    assert.match(preview.text, new RegExp(oldTaskId))
    assert.match(preview.text, new RegExp(oldPendingId))
    assert.match(preview.text, /--abandon/)

    // --settle rejected when there is no matching terminal evidence
    const settleNoEv = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --settle --task "${oldTaskId}" --gen ${oldGen} --action "${oldPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(settleNoEv.kind, 'error')
    assert.match(settleNoEv.text, /No matching terminal evidence/)

    // --abandon rejected while writer/agent is still running
    h.agent.status = 'running'
    const abandonBusy = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${oldTaskId}" --gen ${oldGen} --action "${oldPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(abandonBusy.kind, 'error')
    assert.match(abandonBusy.text, /stopped/i)
    h.agent.status = 'idle'

    // --abandon rejected on mismatched taskId
    const abandonMismatch = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "wrong-task" --gen ${oldGen} --action "${oldPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(abandonMismatch.kind, 'error')
    assert.match(abandonMismatch.text, /mismatch/i)

    // Simulated disk write failure rolls back cache and preserves pendingActionId block
    const origAtomicWrite = h.contracts._atomicWrite.bind(h.contracts)
    h.contracts._atomicWrite = async () => { throw new Error('EIO simulated') }
    const abandonWriteFail = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${oldTaskId}" --gen ${oldGen} --action "${oldPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    h.contracts._atomicWrite = origAtomicWrite
    assert.equal(abandonWriteFail.kind, 'error')
    assert.equal(h.contracts.getCached(h.agent.id).pendingActionId, oldPendingId)

    // Valid --abandon succeeds and preserves original taskId, quotas, dedup, and audit
    const abandonOk = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${oldTaskId}" --gen ${oldGen} --action "${oldPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(abandonOk.kind, 'success')
    const afterAbandon = h.contracts.getCached(h.agent.id)
    assert.equal(afterAbandon.pendingActionId, null)
    assert.equal(afterAbandon.workStatus, 'abandoned')
    assert.equal(afterAbandon.verificationStatus, 'unverified')
    assert.equal(afterAbandon.outcome, 'abandoned')
    assert.equal(afterAbandon.taskId, oldTaskId)
    assert.equal(afterAbandon.remainingActions.localFix, 0)
    assert.ok(afterAbandon.dedupedFailures.includes('fail:c1:0'))
    assert.equal(afterAbandon.reconciledActions.length, 1)
    assert.equal(afterAbandon.archivedTasks.length, 1)

    // New independent task can now submit cleanly
    const sub2 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Run lint',
      writeTargets: ['a.js'],
      items: [{ id: 'i2', quote: 'Start unrelated task', expect: 'lint passes', checks: ['c2'] }],
      checks: [{ id: 'c2', when: 'after', command: 'npm run lint' }],
    }, { agent: h.agent, callId: 'sub-2', signal: new AbortController().signal })
    assert.equal(sub2.ok, true)
    const newTaskId = sub2.taskId
    assert.notEqual(newTaskId, oldTaskId)

    // Repeating old abandon command is idempotent and does NOT touch the new task
    const repeatAbandon = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${oldTaskId}" --gen ${oldGen} --action "${oldPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(repeatAbandon.kind, 'success')
    assert.match(repeatAbandon.text, /Already reconciled/)
    assert.equal(h.controller._runtimeFor(h.agent.id).contract.taskId, newTaskId)

    // Late tool/result from old task callId does NOT affect new task checks
    h.emitHost('tools/result', { agent: h.agent, callId: 'b1' }, {
      output: { kind: 'foreground', cwd: dir, exitCode: 0, stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false } },
      isError: false,
    })
    assert.equal(h.controller._runtimeFor(h.agent.id).contractTracker.checks.get('c2').status, 'missing')

    // Positive --settle test when matching terminal evidence IS present and writer is stopped
    h.emitBash('b2', 'npm run lint', 1, 'LINT FAIL')
    await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 2, signal: new AbortController().signal })
    const newPendingId = h.contracts.getCached(h.agent.id).pendingActionId
    assert.ok(newPendingId)
    h.emitBash('b3', 'npm run lint', 0, 'LINT OK')
    h.store.getSession(h.agent.id).phase = 'planning'
    const settleOk = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --settle --task "${newTaskId}" --gen 1 --action "${newPendingId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(settleOk.kind, 'success')
    assert.match(settleOk.text, /Settled pending action/)
    assert.equal(h.contracts.getCached(h.agent.id).pendingActionId, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Finding #1a & #1b: serialized ContractStore blocks concurrent submit and handles concurrent duplicate --abandon cleanly during faulting _atomicWrite barrier', async () => {
  // 1a. Concurrent new turn submit while --abandon write hangs and then throws EIO
  const dirA = await mkdtemp(join(tmpdir(), 'dsh-f1a-'))
  try {
    await writeFile(join(dirA, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dirA, { contractMode: 'on' })
    await h.init()
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
    const sub1 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-f1a', signal: new AbortController().signal })
    assert.equal(sub1.ok, true)

    h.emitBash('b1', 'npm test', 1, 'FAIL')
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal }), true)
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal }), false)

    const oldLedger = await h.contracts.readCommitted(h.agent.id)
    const origWrite = h.contracts._atomicWrite.bind(h.contracts)
    let enteredBarrier
    const barrierEntered = new Promise((r) => { enteredBarrier = r })
    let releaseBarrier
    const barrierGate = new Promise((r) => { releaseBarrier = r })
    let armed = true
    h.contracts._atomicWrite = async (file, content) => {
      if (armed && content.includes('"outcome": "abandoned"')) {
        armed = false
        enteredBarrier()
        await barrierGate
        throw new Error('EIO barrier')
      }
      return origWrite(file, content)
    }

    const abandonP = handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${oldLedger.taskId}" --gen ${oldLedger.generation} --action "${oldLedger.pendingActionId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    await barrierEntered

    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'New task T2' }] }, 2)
    const submitP = h.controller.executeContract({
      action: 'submit',
      plan: 'New task T2',
      writeTargets: ['a.js'],
      items: [{ id: 'i2', quote: 'New task T2', expect: 'passes', checks: ['c2'] }],
      checks: [{ id: 'c2', when: 'after', command: 'npm run lint' }],
    }, { agent: h.agent, callId: 'sub-f1a-2', signal: new AbortController().signal })

    releaseBarrier()
    const [abandonRes, submitRes] = await Promise.all([abandonP, submitP])
    assert.equal(abandonRes.kind, 'error')
    assert.equal(submitRes.ok, false)
    assert.match(submitRes.error, /Unresolved pending contract action/)
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')
    assert.equal(h.agent.model.provider, PLANNER.provider)

    const diskStore = new ContractStore({ storageDir: dirA })
    const reloaded = await diskStore.loadSession(h.agent.id)
    assert.equal(reloaded.taskId, oldLedger.taskId)
    assert.equal(reloaded.outcome, 'pause')
    assert.equal(reloaded.pendingActionId, oldLedger.pendingActionId)
  } finally {
    await rm(dirA, { recursive: true, force: true })
  }

  // 1b. Concurrent duplicate --abandon: (i) when 1st fails EIO and 2nd succeeds on disk; (ii) when both fail EIO
  for (const failBoth of [false, true]) {
    const dirB = await mkdtemp(join(tmpdir(), `dsh-f1b-${failBoth}-`))
    try {
      await writeFile(join(dirB, 'a.js'), 'export const a = 1\n', 'utf8')
      const h = createHarness(dirB, { contractMode: 'on' })
      await h.init()
      h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
      await h.controller.executeContract({
        action: 'submit',
        plan: 'Fix a.js',
        writeTargets: ['a.js'],
        items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: 'sub-f1b', signal: new AbortController().signal })
      h.emitBash('b1', 'npm test', 1, 'FAIL')
      await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
      await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })

      const oldLedger = await h.contracts.readCommitted(h.agent.id)
      const origWrite = h.contracts._atomicWrite.bind(h.contracts)
      let enteredBarrier
      const barrierEntered = new Promise((r) => { enteredBarrier = r })
      let releaseBarrier
      const barrierGate = new Promise((r) => { releaseBarrier = r })
      let abandonWrites = 0
      h.contracts._atomicWrite = async (file, content) => {
        if (content.includes('"outcome": "abandoned"')) {
          abandonWrites += 1
          if (abandonWrites === 1) {
            enteredBarrier()
            await barrierGate
            throw new Error('EIO #1')
          }
          if (failBoth) throw new Error('EIO #2')
        }
        return origWrite(file, content)
      }

      const cmd = `contract reconcile --abandon --task "${oldLedger.taskId}" --gen ${oldLedger.generation} --action "${oldLedger.pendingActionId}"`
      const p1 = handleOrchestratorCommand({
        agent: h.agent, rawInput: cmd, controller: h.controller, store: h.store,
        llm: { listProviders: () => [], listModels: async () => [] }, telemetry: h.telemetry,
      })
      await barrierEntered
      const p2 = handleOrchestratorCommand({
        agent: h.agent, rawInput: cmd, controller: h.controller, store: h.store,
        llm: { listProviders: () => [], listModels: async () => [] }, telemetry: h.telemetry,
      })
      releaseBarrier()
      const [r1, r2] = await Promise.all([p1, p2])

      assert.equal(r1.kind, 'error')
      const diskStore = new ContractStore({ storageDir: dirB })
      const reloaded = await diskStore.loadSession(h.agent.id)
      if (failBoth) {
        assert.equal(r2.kind, 'error')
        assert.equal(reloaded.outcome, 'pause')
        assert.equal(reloaded.pendingActionId, oldLedger.pendingActionId)
      } else {
        assert.equal(r2.kind, 'success')
        assert.equal(reloaded.outcome, 'abandoned')
        assert.equal(reloaded.pendingActionId, null)
      }
    } finally {
      await rm(dirB, { recursive: true, force: true })
    }
  }
})

test('Finding #2: manual /orchestrator handback overlapping beginAction write aborts unstarted dispatch without steering read-only Planner', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-f2-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dir, { contractMode: 'on' })
    await h.init()
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-f2', signal: new AbortController().signal })

    h.emitBash('b1', 'npm test', 1, 'FAIL')

    const origWrite = h.contracts._atomicWrite.bind(h.contracts)
    let enteredBarrier
    const barrierEntered = new Promise((r) => { enteredBarrier = r })
    let releaseBarrier
    const barrierGate = new Promise((r) => { releaseBarrier = r })
    let armed = true
    h.contracts._atomicWrite = async (file, content) => {
      const parsed = JSON.parse(content)
      if (armed && parsed.pendingActionId && parsed.pendingActionId.includes('executor_local_fix')) {
        armed = false
        enteredBarrier()
        await barrierGate
      }
      return origWrite(file, content)
    }

    const stopPromise = h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
    await barrierEntered

    const hbRes = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: 'handback',
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(hbRes.kind, 'success')
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')
    assert.equal(h.agent.model.provider, PLANNER.provider)

    releaseBarrier()
    const cont = await stopPromise
    assert.equal(cont, false)
    assert.equal(h.agent.steered.length, 0)
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')

    const diskStore = new ContractStore({ storageDir: dir })
    const reloaded = await diskStore.loadSession(h.agent.id)
    assert.equal(reloaded.pendingActionId, null)
    assert.equal(reloaded.remainingActions.localFix, 1)
    assert.equal(reloaded.workStatus, 'paused')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Finding #3: old-task failed tools/result + session/event tool/result injection does not taint new task, while current-task non-check errors still pause', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-f3-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dir, { contractMode: 'on' })
    await h.init()

    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-f3-1', signal: new AbortController().signal })
    h.emitBash('b1', 'npm test', 1, 'FAIL')
    await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
    await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })

    const oldLedger = await h.contracts.readCommitted(h.agent.id)
    const abRes = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${oldLedger.taskId}" --gen ${oldLedger.generation} --action "${oldLedger.pendingActionId}"`,
      controller: h.controller,
      store: h.store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry: h.telemetry,
    })
    assert.equal(abRes.kind, 'success')

    // Start independent new task T2
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run lint' }] }, 2)
    const sub2 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Run lint',
      writeTargets: ['a.js'],
      items: [{ id: 'i2', quote: 'Run lint', expect: 'lint passes', checks: ['c2'] }],
      checks: [{ id: 'c2', when: 'after', command: 'npm run lint' }],
    }, { agent: h.agent, callId: 'sub-f3-2', signal: new AbortController().signal })
    assert.equal(sub2.ok, true)

    // Inject late old-task failure (both tools/result and session/event tool/result) with NO new tool/call
    h.emitHost('tools/result', { agent: h.agent, callId: 'b1' }, {
      output: {
        kind: 'foreground', cwd: dir, exitCode: 1,
        stdout: { text: '', truncated: false },
        stderr: { text: 'sandbox denied', truncated: false },
        sandbox: { mode: 'workspace-write', denied: true },
      },
      isError: true,
    })
    h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId: 'b1', isError: true } })

    // T2's own check passes cleanly -> must deliver_done (verified), NOT paused/permission_denied
    h.emitBash('b2', 'npm run lint', 0, 'OK')
    const contDone = await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 2, signal: new AbortController().signal })
    assert.equal(contDone, false)
    const t2Ledger = await h.contracts.readCommitted(h.agent.id)
    assert.equal(t2Ledger.workStatus, 'done')
    assert.equal(t2Ledger.verificationStatus, 'verified')
    assert.equal(t2Ledger.outcome, 'verified')

    // Positive control: current-task non-check tool permission error STILL pauses
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Edit a.js' }] }, 3)
    const sub3 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Edit a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i3', quote: 'Edit a.js', expect: 'passes', checks: ['c3'] }],
      checks: [{ id: 'c3', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-f3-3', signal: new AbortController().signal })
    assert.equal(sub3.ok, true)
    h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { callId: 'e1', name: 'edit_file', arguments: JSON.stringify({ path: 'a.js' }) } })
    h.emitHost('tools/result', { agent: h.agent, callId: 'e1' }, {
      output: { kind: 'foreground', cwd: dir, exitCode: 1, stdout: { text: '', truncated: false }, stderr: { text: 'permission denied', truncated: false } },
      isError: true,
    })
    h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId: 'e1', isError: true } })
    const contPause = await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 3, signal: new AbortController().signal })
    assert.equal(contPause, false)
    const t3Ledger = await h.contracts.readCommitted(h.agent.id)
    assert.equal(t3Ledger.outcome, 'pause')
    assert.ok(t3Ledger.riskIds.includes('permission_denied'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Finding #4: opposite reconcile decision (--settle after --abandon, or --abandon after --settle) returns conflict error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-f4-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createHarness(dir, { contractMode: 'on' })
    await h.init()

    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-f4-1', signal: new AbortController().signal })
    h.emitBash('b1', 'npm test', 1, 'FAIL')
    await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })
    await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 1, signal: new AbortController().signal })

    const l1 = await h.contracts.readCommitted(h.agent.id)
    const ab = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${l1.taskId}" --gen ${l1.generation} --action "${l1.pendingActionId}"`,
      controller: h.controller, store: h.store, llm: { listProviders: () => [], listModels: async () => [] }, telemetry: h.telemetry,
    })
    assert.equal(ab.kind, 'success')

    const settleAfterAbandon = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --settle --task "${l1.taskId}" --gen ${l1.generation} --action "${l1.pendingActionId}"`,
      controller: h.controller, store: h.store, llm: { listProviders: () => [], listModels: async () => [] }, telemetry: h.telemetry,
    })
    assert.equal(settleAfterAbandon.kind, 'error')
    assert.match(settleAfterAbandon.text, /Conflict.*abandoned/i)

    // Opposite direction: --abandon after --settle
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run lint' }] }, 2)
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Run lint',
      writeTargets: ['a.js'],
      items: [{ id: 'i2', quote: 'Run lint', expect: 'passes', checks: ['c2'] }],
      checks: [{ id: 'c2', when: 'after', command: 'npm run lint' }],
    }, { agent: h.agent, callId: 'sub-f4-2', signal: new AbortController().signal })
    h.emitBash('b2', 'npm run lint', 1, 'FAIL')
    await h.agent.ctx.emitTurnStopping({ agent: h.agent, turn: 2, signal: new AbortController().signal })
    const l2 = await h.contracts.readCommitted(h.agent.id)
    h.emitBash('b3', 'npm run lint', 0, 'OK')
    h.store.getSession(h.agent.id).phase = 'planning'

    const stOk = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --settle --task "${l2.taskId}" --gen ${l2.generation} --action "${l2.pendingActionId}"`,
      controller: h.controller, store: h.store, llm: { listProviders: () => [], listModels: async () => [] }, telemetry: h.telemetry,
    })
    assert.equal(stOk.kind, 'success')

    const abandonAfterSettle = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: `contract reconcile --abandon --task "${l2.taskId}" --gen ${l2.generation} --action "${l2.pendingActionId}"`,
      controller: h.controller, store: h.store, llm: { listProviders: () => [], listModels: async () => [] }, telemetry: h.telemetry,
    })
    assert.equal(abandonAfterSettle.kind, 'error')
    assert.match(abandonAfterSettle.text, /Conflict.*settled/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
