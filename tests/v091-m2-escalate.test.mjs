import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONTRACT_TOOL, validateContractEscalate, validateContractSubmit } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { EVIDENCE_STATUS, EvidenceTracker } from '../src/evidence.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { buildContractProtocolSection, HANDBACK_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function freezeDeep(obj) {
  if (!obj || typeof obj !== 'object') return obj
  Object.freeze(obj)
  for (const v of Object.values(obj)) freezeDeep(v)
  return obj
}

function createM2Harness(dir, { sessionId = 'sess-m2-1' } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  trackDirStores(dir, [store, telemetry, contracts])

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const hostListeners = new Map()
  const agentListeners = new Map()
  const guards = []
  let includedRegistry = null
  const controller = new OrchestratorController({ store, llm, contracts })

  const agent = {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, header: { cwd: dir } },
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
    tools: {
      guard: (fn) => { guards.push(fn); return () => {} },
      register: () => () => {},
      include: (reg) => { includedRegistry = reg; return () => {} },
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
  const emitHostAsync = async (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) await fn(...args)
  }

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    emitHost,
    getIncluded: () => includedRegistry,
    isGuarded: (name, args = {}) => guards.some((g) => Boolean(g({ agent, name, arguments: args }))),
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        planner: PLANNER,
        executor: EXECUTOR,
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
      emitHost('agent/created', { agent })
    },
    claim(text, turn = 1) {
      controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
    },
    async emitTool(name, args, value = { exitCode: 0, stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false } }) {
      const callId = `m2-call-${++step}`
      emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name, arguments: JSON.stringify(args) } })
      const resObj = { isError: false, value, content: [{ type: 'text', text: 'ok' }], meta: { cwd: dir } }
      await emitHostAsync('tools/post-execute', { agent, callId }, resObj, async () => ({ kind: 'accept' }))
      emitHost('tools/result', { agent, callId }, freezeDeep(resObj))
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: false } })
      return callId
    },
    async emitWrite(filePath, content = 'updated\n') {
      const callId = `m2-w-${++step}`
      emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name: 'edit', arguments: JSON.stringify({ filePath }) } })
      await writeFile(join(dir, filePath), content, 'utf8')
      const resObj = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'edited' }] }
      await emitHostAsync('tools/post-execute', { agent, callId }, resObj, async () => ({ kind: 'accept' }))
      emitHost('tools/result', { agent, callId }, freezeDeep(resObj))
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: false } })
    },
    async emitBash(command, exitCode = 0, stdoutText = '1 passed') {
      return this.emitTool('bash', { command }, {
        kind: 'foreground',
        cwd: dir,
        exitCode,
        stdout: { text: stdoutText, truncated: false },
        stderr: { text: '', truncated: false },
      })
    },
  }
}

test('M2 #1: pre-OOB escalate switches to read-only Planner, revises writeTargets conservatively, preserves before baseline & concludes verified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m2-happy-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'test'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    await writeFile(join(dir, 'test/existing.test.js'), 'export const t = 1\n', 'utf8')

    const h = createM2Harness(dir)
    await h.init()
    h.claim('Fix bug in a.js and verify type tests')

    const sub1 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix src/a.js and add test/old.test.js',
      writeTargets: ['src/a.js', 'test/old.test.js'],
      items: [{ id: 'it1', quote: 'Fix bug in a.js', expect: 'tests pass', checks: ['before-chk', 'after-chk'] }],
      checks: [
        { id: 'before-chk', when: 'before', command: 'npm run baseline' },
        { id: 'after-chk', when: 'after', command: 'npm test' },
      ],
    }, { agent: h.agent, callId: 'sub-1', signal: new AbortController().signal })
    assert.equal(sub1.ok, true)
    assert.equal(sub1.owner, 'inline')
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')

    // Run before baseline, then edit declared src/a.js
    await h.emitBash('npm run baseline', 0, 'baseline ok')
    await h.emitWrite('src/a.js', 'export const a = 2\n')
    const rt = h.controller._runtimeFor(h.agent.id)
    const workRevBeforeEsc = rt.contract.workRev

    // Executor discovers test/existing.test.js is the real target BEFORE writing outside writeTargets
    const esc = await h.controller.executeContract({
      action: 'escalate',
      reason: 'target_scope_change',
      summary: 'Need to update existing test/existing.test.js instead of creating test/old.test.js',
      proposedTargets: ['src/a.js', 'test/existing.test.js'],
      options: ['Update test/existing.test.js', 'Create separate test/old.test.js'],
    }, { agent: h.agent, callId: 'esc-1', signal: new AbortController().signal })

    assert.equal(esc.ok, true)
    assert.equal(esc.action, 'escalate')
    assert.equal(esc.taskId, sub1.taskId)
    assert.equal(esc.contractRev, 1)
    assert.equal(esc.workRev, workRevBeforeEsc)
    assert.match(esc.summary, /Modified files so far: src\/a\.js/)
    assert.match(esc.summary, /before-chk=passed/)
    assert.match(esc.summary, /Proposed targets: src\/a\.js, test\/existing\.test\.js/)

    // Phase & model switched back to read-only Planner; ledger persisted waiting + pendingActionId; quota deducted 2 -> 1
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')
    assert.equal(h.agent.model.current().model, PLANNER.model)
    assert.equal(h.isGuarded('edit', { filePath: 'src/a.js' }), true)
    const diskAfterEsc = await h.contracts.readCommitted(h.agent.id)
    assert.equal(diskAfterEsc.workStatus, 'waiting')
    assert.ok(diskAfterEsc.pendingActionId)
    assert.equal(diskAfterEsc.remainingActions.escalate, 1)

    // Planner revises writeTargets on the same taskId & settles pendingActionId
    const sub2 = await h.controller.executeContract({
      action: 'submit',
      taskId: sub1.taskId,
      contractRev: 1,
      plan: 'Fix src/a.js and update test/existing.test.js',
      writeTargets: ['src/a.js', 'test/existing.test.js'],
      items: [{ id: 'it1', quote: 'Fix bug in a.js', expect: 'tests pass', checks: ['before-chk', 'after-chk'] }],
      checks: [
        { id: 'before-chk', when: 'before', command: 'npm run baseline' },
        { id: 'after-chk', when: 'after', command: 'npm test' },
      ],
    }, { agent: h.agent, callId: 'sub-2', signal: new AbortController().signal })

    assert.equal(sub2.ok, true)
    assert.equal(sub2.taskId, sub1.taskId)
    assert.equal(sub2.contractRev, 2)
    assert.equal(sub2.workRev, workRevBeforeEsc)
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')
    assert.equal(h.agent.model.current().model, EXECUTOR.model)
    // Immutable before baseline is preserved & does not deadlock edits!
    assert.equal(rt.contractTracker.checks.get('before-chk').status, EVIDENCE_STATUS.PASSED)
    assert.equal(rt.contractTracker.hasPendingBeforeChecks(), false)
    assert.ok(rt.modifiedFiles.has('src/a.js'))

    const diskAfterRev = await h.contracts.readCommitted(h.agent.id)
    assert.equal(diskAfterRev.pendingActionId, null)
    assert.equal(diskAfterRev.remainingActions.escalate, 1)

    // Executor edits newly authorized target & passes after check
    await h.emitWrite('test/existing.test.js', 'export const t = 2\n')
    await h.emitBash('npm test', 0, '2 passed')
    const cont = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(cont, false)
    const finalDisk = await h.contracts.readCommitted(h.agent.id)
    assert.equal(finalDisk.verificationStatus, 'verified')
    assert.equal(finalDisk.outcome, 'verified')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M2 #2: retroactive OOB & undeclared test edit cannot escalate; locks writes and freezes at turn-stopping', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m2-oob-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'tests'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    await writeFile(join(dir, 'src/undeclared.js'), 'export const u = 1\n', 'utf8')
    await writeFile(join(dir, 'tests/foo.test.js'), 'export const tf = 1\n', 'utf8')

    // 2a. Out-of-bounds edit before calling escalate
    const h1 = createM2Harness(dir, { sessionId: 'sess-oob-1' })
    await h1.init()
    h1.claim('Update a.js')
    await h1.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h1.agent, callId: 's1', signal: new AbortController().signal })

    await h1.emitWrite('src/undeclared.js', 'export const u = 2\n')
    const escOob = await h1.controller.executeContract({
      action: 'escalate',
      reason: 'out_of_bounds_after_fact',
      summary: 'Already edited src/undeclared.js',
      proposedTargets: ['src/a.js', 'src/undeclared.js'],
    }, { agent: h1.agent, callId: 'e1', signal: new AbortController().signal })
    assert.equal(escOob.ok, false)
    assert.match(escOob.error, /out_of_bounds/i)
    assert.equal(h1.store.getSession(h1.agent.id).phase, 'executing')
    assert.equal(h1.controller._runtimeFor(h1.agent.id).contractWriteLocked, true)
    assert.equal(h1.isGuarded('edit', { filePath: 'src/a.js' }), true)
    assert.equal(h1.isGuarded('bash', { command: 'rm -rf foo' }), true)

    await h1.emitBash('npm test', 0, '1 passed')
    const cont1 = await h1.agent.ctx.emitTurnStopping({ agent: h1.agent, signal: new AbortController().signal })
    assert.equal(cont1, false)
    assert.equal((await h1.contracts.readCommitted(h1.agent.id)).outcome, 'freeze_and_escalate')

    // 2b. Undeclared test file edit before calling escalate
    const h2 = createM2Harness(dir, { sessionId: 'sess-oob-2' })
    await h2.init()
    h2.claim('Update a.js')
    await h2.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h2.agent, callId: 's2', signal: new AbortController().signal })

    await h2.emitWrite('tests/foo.test.js', 'export const tf = 2\n')
    const escTest = await h2.controller.executeContract({
      action: 'escalate',
      reason: 'test_edit',
      summary: 'Already touched test file',
    }, { agent: h2.agent, callId: 'e2', signal: new AbortController().signal })
    assert.equal(escTest.ok, false)
    assert.match(escTest.error, /undeclared_test_edit|out_of_bounds/i)
    assert.equal(h2.controller._runtimeFor(h2.agent.id).contractWriteLocked, true)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M2 #3: escalate fails closed on in-flight calls, active writers, and unresolved pendingActionId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m2-inflight-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createM2Harness(dir)
    await h.init()
    h.claim('Update a.js')
    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 's1', signal: new AbortController().signal })
    assert.equal(sub.ok, true)

    // 3a. In-flight check call (tool/call without tool/result)
    h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'inflight-chk', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    const rChk = await h.controller.executeContract({
      action: 'escalate',
      reason: 'blocked',
      summary: 'Still running check',
    }, { agent: h.agent, callId: 'e1', signal: new AbortController().signal })
    assert.equal(rChk.ok, false)
    assert.match(rChk.error, /in-flight/i)
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')
    h.emitHost('tools/result', { agent: h.agent, callId: 'inflight-chk' }, { isError: false, value: { exitCode: 0, stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false } } })
    h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId: 'inflight-chk', isError: false } })

    // 3b. In-flight write call
    h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { turn: 1, step: 2, callId: 'inflight-w', name: 'edit', arguments: JSON.stringify({ filePath: 'a.js' }) } })
    const rWrite = await h.controller.executeContract({
      action: 'escalate',
      reason: 'blocked',
      summary: 'Write in flight',
    }, { agent: h.agent, callId: 'e2', signal: new AbortController().signal })
    assert.equal(rWrite.ok, false)
    assert.match(rWrite.error, /in-flight/i)
    h.emitHost('tools/result', { agent: h.agent, callId: 'inflight-w' }, { isError: false, value: { ok: true } })
    h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId: 'inflight-w', isError: false } })

    // 3c. Active unmanaged subagent / worker
    const rt = h.controller._runtimeFor(h.agent.id)
    rt.spawnedSubagentInExec = true
    const rWriter = await h.controller.executeContract({
      action: 'escalate',
      reason: 'blocked',
      summary: 'Active writer running',
    }, { agent: h.agent, callId: 'e3', signal: new AbortController().signal })
    assert.equal(rWriter.ok, false)
    assert.match(rWriter.error, /active writers/i)
    rt.spawnedSubagentInExec = false

    // 3d. Unresolved pendingActionId on disk cannot be bypassed
    await h.contracts.beginAction(h.agent.id, 'foreign-pending-1', 'localFix')
    const rPend = await h.controller.executeContract({
      action: 'escalate',
      reason: 'blocked',
      summary: 'Pending action exists',
    }, { agent: h.agent, callId: 'e4', signal: new AbortController().signal })
    assert.equal(rPend.ok, false)
    assert.match(rPend.error, /Unresolved pending contract action/i)
    assert.equal((await h.contracts.readCommitted(h.agent.id)).pendingActionId, 'foreign-pending-1')
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M2 #4: role guard, stale revision rejection, quota exhaustion, and conservative evidence carry-over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m2-rev-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createM2Harness(dir)
    await h.init()
    h.claim('Update a.js')

    // Role guard: Planner in planning phase cannot call escalate
    const rPlan = await h.controller.executeContract({
      action: 'escalate',
      reason: 'test',
      summary: 'Planner should not escalate',
    }, { agent: h.agent, callId: 'e-plan', signal: new AbortController().signal })
    assert.equal(rPlan.ok, false)

    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 's1', signal: new AbortController().signal })
    assert.equal(sub.ok, true)

    // Stale taskId / contractRev / workRev rejected
    const badTask = validateContractEscalate(h.controller._runtimeFor(h.agent.id).contract, { reason: 'x', summary: 'y' }, { callerRole: 'executor', taskId: 'wrong-task' })
    assert.equal(badTask.ok, false)
    const badRev = validateContractEscalate(h.controller._runtimeFor(h.agent.id).contract, { reason: 'x', summary: 'y' }, { callerRole: 'executor', contractRev: 99 })
    assert.equal(badRev.ok, false)
    const badWork = validateContractEscalate(h.controller._runtimeFor(h.agent.id).contract, { reason: 'x', summary: 'y' }, { callerRole: 'executor', workRev: 99 })
    assert.equal(badWork.ok, false)

    // Stale revision on submit revision rejected
    const badSub = validateContractSubmit({
      plan: 'Revise',
      taskId: sub.taskId,
      contractRev: 99,
      writeTargets: ['a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { userText: 'Update a.js', existingContract: h.controller._runtimeFor(h.agent.id).contract })
    assert.equal(badSub.ok, false)
    assert.equal(badSub.errors[0].code, 'STALE_REVISION')

    // Quota exhaustion: 2 escalations succeed, 3rd fails closed
    for (let i = 1; i <= 2; i += 1) {
      const esc = await h.controller.executeContract({
        action: 'escalate',
        reason: `scope_${i}`,
        summary: `Escalation #${i}`,
      }, { agent: h.agent, callId: `esc-${i}`, signal: new AbortController().signal })
      assert.equal(esc.ok, true)
      const rev = await h.controller.executeContract({
        action: 'submit',
        taskId: sub.taskId,
        contractRev: i,
        plan: `Revised plan ${i}`,
        writeTargets: ['a.js'],
        items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: `sub-rev-${i}`, signal: new AbortController().signal })
      assert.equal(rev.ok, true)
    }

    const esc3 = await h.controller.executeContract({
      action: 'escalate',
      reason: 'scope_3',
      summary: 'Escalation #3 should exceed quota',
    }, { agent: h.agent, callId: 'esc-3', signal: new AbortController().signal })
    assert.equal(esc3.ok, false)
    assert.match(esc3.error, /quota_exhausted/i)
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')

    // Unit check for conservative evidence carry-over
    const cBase = {
      taskId: 't-carry',
      contractRev: 1,
      workRev: 1,
      items: [{ id: 'it1', checks: ['before-1', 'after-1'] }],
      checks: [
        { id: 'before-1', when: 'before', command: 'npm run base' },
        { id: 'after-1', when: 'after', command: 'npm test' },
      ],
    }
    const prev = new EvidenceTracker(cBase)
    prev.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'b1', checkId: 'before-1', workRev: 0 })
    prev.recordCallResult({ sessionId: 's', generation: 1, wave: 0, callId: 'b1', checkId: 'before-1', currentWorkRev: 0, result: { output: { exitCode: 0 } } })
    prev.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'a1', checkId: 'after-1', workRev: 1 })
    prev.recordCallResult({ sessionId: 's', generation: 1, wave: 0, callId: 'a1', checkId: 'after-1', currentWorkRev: 1, result: { output: { exitCode: 0 } } })

    const nextSame = new EvidenceTracker({ ...cBase, contractRev: 2 })
    nextSame.carryOverOnRevision(prev, { nextContract: { ...cBase, contractRev: 2 }, targetsChanged: false, verifiedDigestsMatch: true })
    assert.equal(nextSame.checks.get('before-1').status, EVIDENCE_STATUS.PASSED)
    assert.equal(nextSame.checks.get('after-1').status, EVIDENCE_STATUS.PASSED)

    const nextChanged = new EvidenceTracker({ ...cBase, contractRev: 2 })
    nextChanged.carryOverOnRevision(prev, { nextContract: { ...cBase, contractRev: 2 }, targetsChanged: true, verifiedDigestsMatch: false })
    assert.equal(nextChanged.checks.get('before-1').status, EVIDENCE_STATUS.PASSED)
    assert.equal(nextChanged.checks.get('after-1').status, EVIDENCE_STATUS.STALE)
    assert.equal(nextChanged.checks.get('after-1').reason, 'contract_revised')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M2 #5: Planner conclude after escalate settles cleanly, abort preserves pendingActionId, planner_self escalates, and protocol stays < 1600 chars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m2-pause-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')

    // 5a. Planner concludes without resubmitting -> settles pendingActionId & pauses cleanly
    const h1 = createM2Harness(dir, { sessionId: 'sess-pause-1' })
    await h1.init()
    h1.claim('Update a.js')
    await h1.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h1.agent, callId: 's1', signal: new AbortController().signal })

    const esc1 = await h1.controller.executeContract({
      action: 'escalate',
      reason: 'need_user_choice',
      summary: 'Need user confirmation before continuing',
    }, { agent: h1.agent, callId: 'e1', signal: new AbortController().signal })
    assert.equal(esc1.ok, true)

    const contPause = await h1.agent.ctx.emitTurnStopping({ agent: h1.agent, signal: new AbortController().signal })
    assert.equal(contPause, false)
    const diskPause = await h1.contracts.readCommitted(h1.agent.id)
    assert.equal(diskPause.workStatus, 'paused')
    assert.equal(diskPause.outcome, 'escalated_pause')
    assert.equal(diskPause.pendingActionId, null)

    // 5b. planner_self escalation clears plannerSelfExecuting & locks out edits in Planning
    const h2 = createM2Harness(dir, { sessionId: 'sess-self-1' })
    await h2.init()
    h2.claim('Update a.js')
    await h2.emitTool('read', { file_path: join(dir, 'a.js') }, { content: 'export const a = 1\n' })
    const subSelf = await h2.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js locally',
      writeTargets: ['a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h2.agent, callId: 's-self', signal: new AbortController().signal })
    assert.equal(subSelf.ok, true)
    assert.equal(subSelf.owner, 'self')
    assert.equal(h2.controller.isToolAdmitted(HANDBACK_TOOL, h2.agent), false)

    const escSelf = await h2.controller.executeContract({
      action: 'escalate',
      reason: 'need_broader_scope',
      summary: 'Self execution needs additional target',
    }, { agent: h2.agent, callId: 'e-self', signal: new AbortController().signal })
    assert.equal(escSelf.ok, true)
    assert.equal(h2.controller._runtimeFor(h2.agent.id).plannerSelfExecuting, false)
    assert.equal(h2.isGuarded('edit', { filePath: 'a.js' }), true)

    // 5c. Aborted turn after escalate preserves pendingActionId for recovery
    const ac = new AbortController()
    ac.abort()
    const contAbort = await h2.agent.ctx.emitTurnStopping({ agent: h2.agent, signal: ac.signal })
    assert.equal(contAbort, false)
    const diskAbort = await h2.contracts.readCommitted(h2.agent.id)
    assert.ok(diskAbort.pendingActionId)
    assert.equal(diskAbort.outcome, 'pause')

    // 5d. Aborted escalate signal never mutates state/ledger
    const h3 = createM2Harness(dir, { sessionId: 'sess-abort-esc' })
    await h3.init()
    h3.claim('Update a.js')
    await h3.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it1', quote: 'Update a.js', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h3.agent, callId: 's3', signal: new AbortController().signal })
    const acEsc = new AbortController()
    acEsc.abort()
    const resAborted = await h3.controller.executeContract({
      action: 'escalate',
      reason: 'aborted',
      summary: 'Should not transition when signal aborted',
    }, { agent: h3.agent, callId: 'e-abort', signal: acEsc.signal })
    assert.equal(resAborted.ok, false)
    assert.equal(h3.store.getSession(h3.agent.id).phase, 'executing')
    assert.equal(h3.controller._runtimeFor(h3.agent.id).contractWriteLocked, false)
    assert.equal((await h3.contracts.readCommitted(h3.agent.id)).remainingActions.escalate, 2)

    // 5e. Protocol section budget < 1,600 chars & mentions escalate
    const promptSec = buildContractProtocolSection({
      effective: {
        enabled: true,
        enforceReadOnlyInPlan: true,
        planner: PLANNER,
        executor: EXECUTOR,
        reviewer: { provider: 'openai', model: 'gpt-6.2-sol' },
      },
    })
    assert.ok(promptSec.length < 1600, `prompt length=${promptSec.length}`)
    assert.match(promptSec, /action: "escalate"/)
    assert.ok(h1.getIncluded().get(CONTRACT_TOOL, h1.agent))
  } finally {
    await cleanupTempDir(dir)
  }
})
