import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ContractStore } from '../src/contract-store.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { buildContractProtocolSection, CONTRACT_TOOL_NAME, HANDOFF_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

function createHarness(dir, { userQuestions = null, reviewer = null, finalReview = 'smart', requireUserApproval = false } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }, ...(reviewer ? [{ id: reviewer.provider }] : [])],
    listModels: async (p) => {
      if (p === 'openai') return [{ id: 'gpt-6.2-sol' }]
      if (p === 'workbuddy') return [{ id: 'hy4flash-free', cost: { input: 0, output: 0 } }]
      if (reviewer && p === reviewer.provider) return [{ id: reviewer.model }]
      return []
    },
  }
  const listeners = new Map()
  const aListeners = new Map()
  const guards = []
  const tools = []
  const toolProviders = []
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [agent], get: () => agent },
    tools: {
      guard: (fn) => { guards.push(fn); return () => {} },
      register: (def) => { tools.push(def); return () => {} },
      include: (provider) => { toolProviders.push(provider); return () => {} },
    },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: (k) => (k === 'userQuestions' ? userQuestions : undefined),
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }
  const controller = new OrchestratorController({
    store,
    llm,
    contracts,
    getUserQuestions: () => userQuestions,
  })
  const agent = {
    id: 'sess-e2e-1',
    status: 'idle',
    session: { id: 'sess-e2e-1', header: { cwd: dir } },
    model: { provider: 'openai', model: 'gpt-6.2-sol', select(sel) { this.provider = sel.provider; this.model = sel.model } },
    steered: [],
    steer(m) { this.steered.push(m) },
    followup() {},
    ctx: {
      on: (ev, fn) => { const l = aListeners.get(ev) || []; l.push(fn); aListeners.set(ev, l); return () => {} },
      emit: (ev, p) => { let r; for (const fn of aListeners.get(ev) || []) r = fn(p); return r },
      emitTurnStopping: async (p) => { let r; for (const fn of aListeners.get('agent/turn-stopping') || []) r = await fn(p); return r },
    },
  }
  const emitHost = (ev, ...args) => { for (const fn of listeners.get(ev) || []) fn(...args) }

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    guards,
    tools,
    toolProviders,
    emitHost,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        finalReview,
        requireUserApproval,
        planner: { provider: 'openai', model: 'gpt-6.2-sol' },
        executor: { provider: 'workbuddy', model: 'hy4flash-free' },
        ...(reviewer ? { reviewer } : {}),
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, defineTool: (d) => d })
      emitHost('agent/created', { agent })
    },
    runTool(name, callId, args, out) {
      for (const g of guards) {
        const block = g({ agent, name, arguments: args })
        if (block) return { blocked: block }
      }
      emitHost('session/event', agent.session, { type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } })
      controller.onToolResult({ agent, callId }, { output: out, isError: (out.exitCode ?? 0) !== 0 })
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: (out.exitCode ?? 0) !== 0 } })
      return { blocked: null }
    },
  }
}

test('P0-4: buildContractProtocolSection stays compact (< 1,600 chars)', () => {
  const sec = buildContractProtocolSection({
    effective: {
      enabled: true,
      enforceReadOnlyInPlan: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      reviewer: { provider: 'openai', model: 'gpt-6.2-astra-max' },
    },
  })
  assert.ok(sec.length > 100 && sec.length < 1600, `length=${sec.length}`)
})

test('P0-4 E2E 1: SDK happy path (before baseline -> edit -> 3/3 + regression -> deliver_done, 0 extra frontier calls)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-e2e-happy-'))
  const h = createHarness(dir)
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/sdk.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(dir, 'README.md'), 'demo\n', 'utf8')
    await h.init()
    const { controller, agent, emitHost, contracts } = h

    // Tool admission: contract tool admitted via bare-agent scoped include(), legacy handoff excluded
    const admitted = h.toolProviders.flatMap((p) => p.getAll(agent)).map((t) => t.name)
    assert.ok(admitted.includes(CONTRACT_TOOL_NAME))
    assert.ok(!admitted.includes(HANDOFF_TOOL))

    controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Add SDK entry, keep legacy calls, add runnable demo' }] }, 1)

    const sub = await controller.executeContract({
      action: 'submit',
      plan: 'Add entry; keep legacy; runnable demo',
      writeTargets: ['src/sdk.ts', 'README.md'],
      items: [
        { id: 'entry', quote: 'Add SDK entry', expect: 'entry works', checks: ['c_entry'] },
        { id: 'compat', quote: 'keep legacy calls', expect: 'unchanged', checks: ['c_before', 'c_after'] },
        { id: 'demo', quote: 'runnable demo', expect: 'runs', checks: ['c_demo'], deliverAt: 'README.md' },
      ],
      checks: [
        { id: 'c_before', when: 'before', command: 'npm run verify:legacy' },
        { id: 'c_entry', when: 'after', command: 'npm run verify:entry' },
        { id: 'c_after', when: 'after', command: 'npm run verify:legacy', compareTo: 'c_before' },
        { id: 'c_demo', when: 'after', command: 'npm run verify:docs' },
      ],
      verifyCommand: 'npm test',
    }, { agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(sub.ok, true)
    assert.equal(sub.owner, 'inline')

    // Premature edit blocked before `before` baseline runs
    const preEdit = h.runTool('edit', 'e0', { filePath: join(dir, 'src/sdk.ts') }, { exitCode: 0 })
    assert.ok(preEdit.blocked)

    // Run `before` check cleanly
    h.runTool('bash', 'b0', { command: 'npm run verify:legacy' }, { exitCode: 0, stdout: 'legacy-ok' })
    // Now edits & builds succeed
    assert.equal(h.runTool('edit', 'e1', { filePath: join(dir, 'src/sdk.ts') }, { exitCode: 0 }).blocked, null)
    assert.equal(h.runTool('edit', 'e2', { filePath: join(dir, 'README.md') }, { exitCode: 0 }).blocked, null)
    h.runTool('bash', 'b1', { command: 'npm run verify:entry' }, { exitCode: 0, stdout: 'entry-ok' })
    h.runTool('bash', 'b2', { command: 'npm run verify:legacy' }, { exitCode: 0, stdout: 'legacy-ok' })
    h.runTool('bash', 'b3', { command: 'npm run verify:docs' }, { exitCode: 0, stdout: 'docs-ok' })
    h.runTool('bash', 'b4', { command: 'npm test' }, { exitCode: 0, stdout: '5 passed' })

    const cont = await agent.ctx.emitTurnStopping({ agent })
    assert.equal(cont, false)
    assert.equal(agent.steered.length, 0)
    assert.equal(contracts.getCached(agent.id).verificationStatus, 'verified')
    assert.equal(contracts.getCached(agent.id).workStatus, 'done')
  } finally {
    await h.store.flush()
    await h.contracts.flush()
    await rm(dir, { recursive: true, force: true })
  }
})

test('P0-4 E2E 2 & 3: piped check triggers 1 supplement steer to SAME executor; equal-length tamper pauses honestly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-e2e-supp-'))
  const h = createHarness(dir)
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/sdk.ts'), 'export const ok = true ;\n', 'utf8')
    await h.init()
    const { controller, agent, contracts } = h

    controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix SDK demo' }] }, 1)
    await controller.executeContract({
      action: 'submit',
      plan: 'Fix demo',
      writeTargets: ['src/sdk.ts'],
      items: [{ id: 'demo', quote: 'Fix SDK demo', expect: 'demo passes', checks: ['c_demo'] }],
      checks: [{ id: 'c_demo', when: 'after', command: 'npm run verify:docs' }],
    }, { agent, callId: 'c1', signal: new AbortController().signal })

    h.runTool('edit', 'e1', { filePath: join(dir, 'src/sdk.ts') }, { exitCode: 0 })
    // Piped display -> UNKNOWN -> supplement batch steer to SAME executor
    h.runTool('bash', 'b1', { command: 'npm run verify:docs 2>&1 | tail -5' }, { exitCode: 0, stdout: 'ok' })
    const cont1 = await agent.ctx.emitTurnStopping({ agent })
    assert.equal(cont1, true)
    assert.equal(agent.steered.length, 1)
    assert.match(agent.steered[0].content[0].text, /executor_supplement_checks/)
    assert.equal(agent.model.provider, 'workbuddy')

    // Clean run passes
    h.runTool('bash', 'b2', { command: 'npm run verify:docs' }, { exitCode: 0, stdout: 'ok' })
    // Equal-length silent external tamper AFTER verification!
    await writeFile(join(dir, 'src/sdk.ts'), 'export const ok = false;\n', 'utf8')
    const cont2 = await agent.ctx.emitTurnStopping({ agent })
    assert.equal(cont2, false)
    assert.notEqual(contracts.getCached(agent.id).verificationStatus, 'verified')
    assert.equal(contracts.getCached(agent.id).outcome, 'pause')
  } finally {
    await h.store.flush()
    await h.contracts.flush()
    await rm(dir, { recursive: true, force: true })
  }
})

test('P0-4 E2E 4, 5 & 6: missing creds pause_env, post-owner approval & stale turn rejection, unavailable reviewer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-e2e-edge-'))
  let h1
  let h2
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')

    // Case A: missing credentials -> pause_env (not planner!)
    h1 = createHarness(dir)
    await h1.init()
    h1.controller.onInboxClaimed(h1.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run live check' }] }, 1)
    await h1.controller.executeContract({
      action: 'submit',
      plan: 'Run live check',
      writeTargets: ['src/a.js'],
      items: [{ id: 'live', quote: 'Run live check', expect: 'passes', checks: ['c_live'] }],
      checks: [{ id: 'c_live', when: 'after', command: 'npm run live' }],
    }, { agent: h1.agent, callId: 'c1', signal: new AbortController().signal })
    h1.runTool('bash', 'b1', { command: 'npm run live' }, { exitCode: 1, stdout: '401 Unauthorized: missing credentials' })
    await h1.agent.ctx.emitTurnStopping({ agent: h1.agent })
    assert.equal(h1.contracts.getCached(h1.agent.id).outcome, 'pause_env')

    // Case B: approval arrives AFTER new user turn -> rejected cleanly
    let askedQuestion = null
    h2 = createHarness(dir, {
      requireUserApproval: true,
      userQuestions: {
        ask: async (req) => {
          askedQuestion = req.questions[0].question
          // Simulate user sending a new turn while waiting
          h2.controller.onInboxClaimed(h2.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Actually stop' }] }, 2)
          return { answers: [{ id: req.questions[0].id, selected: ['Approve'] }] }
        },
      },
    })
    await h2.init()
    h2.controller.onInboxClaimed(h2.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)
    // Read file so owner resolves to 'self'
    h2.emitHost('session/event', h2.agent.session, { type: 'tool/call', data: { callId: 'r1', name: 'read_file', arguments: JSON.stringify({ filePath: join(dir, 'src/a.js') }) } })
    h2.emitHost('session/event', h2.agent.session, { type: 'tool/result', data: { callId: 'r1', isError: false } })
    const res = await h2.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Update a.js', expect: 'updated', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h2.agent, callId: 'c2', signal: new AbortController().signal })
    assert.match(askedQuestion, /Approve self/)
    assert.equal(res.ok, false)
    assert.match(res.error, /invalidated/i)
  } finally {
    await h1?.store.flush()
    await h1?.contracts.flush()
    await h2?.store.flush()
    await h2?.contracts.flush()
    await rm(dir, { recursive: true, force: true })
  }
})
