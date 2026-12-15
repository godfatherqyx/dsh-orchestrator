import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { wireOrchestratorHost } from '../src/host-wiring.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { checkToolGuard, detectMutatingShellCommand, buildReviewNotice } from '../src/protocol.js'
import { parseRouteInput, suggestDefaultPair } from '../src/catalog.js'
import { calculateOrchestratorSavings, evaluatePairEconomics, resolveModelPricing } from '../src/pricing.js'
import { handleOrchestratorCommand } from '../src/commands.js'
import { computeOutOfBoundsFiles, findOverlappingTargets, normalizeFilePath } from '../src/workers.js'

function createFakeHost({ subagents = null, compaction = null } = {}) {
  const listeners = new Map()
  const guards = []
  const tools = []
  const promptSections = []
  const registeredCommands = []
  const agents = new Map()

  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) || []) fn(...args)
  }

  const waterfall = async (name, ...args) => {
    const fns = listeners.get(name) || []
    let idx = 0
    const next = async () => {
      if (idx < fns.length) {
        const fn = fns[idx++]
        return fn(...args, next)
      }
      return undefined
    }
    return next()
  }

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm: {
      listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
      listModels: async (p) => (p === 'openai'
        ? [{ id: 'gpt-6.2-sol' }, { id: 'gpt-5' }]
        : [{ id: 'hy4flash-free', cost: { input: 0, output: 0 } }]),
    },
    agents: {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    },
    tools: {
      guard: (fn) => { guards.push(fn); return () => {} },
      register: (def) => { tools.push(def); return () => {} },
      include: (p) => { tools.push(p); return () => {} },
    },
    systemPrompt: {
      getSectionOrder: () => 10200,
      section: (s) => { promptSections.push(s); return () => {} },
    },
    get: (name) => (name === 'subagents' ? subagents : (name === 'compaction' ? compaction : undefined)),
    inject: (names, cb) => {
      if (names.includes('subagents') && subagents) cb({ on: (ev, fn) => { const list = listeners.get(ev) || []; list.push(fn); listeners.set(ev, list) } })
      if (names.includes('commands')) cb({ commands: { register: (c) => registeredCommands.push(c) } })
    },
    on: (ev, fn) => {
      const list = listeners.get(ev) || []
      list.push(fn)
      listeners.set(ev, list)
      return () => {}
    },
    effect: (fn) => { fn() },
  }

  function makeAgent(id, { header = null, selectFn = null } = {}) {
    const aListeners = new Map()
    const agent = {
      id,
      status: 'idle',
      session: { id, ...(header ? { header } : {}) },
      model: { select: selectFn || (() => {}) },
      steer() {},
      followup() {},
      ctx: {
        on: (ev, fn) => {
          const list = aListeners.get(ev) || []
          list.push(fn)
          aListeners.set(ev, list)
          return () => {}
        },
        emit: (ev, payload) => {
          let last
          for (const fn of aListeners.get(ev) || []) last = fn(payload)
          return last
        },
        emitTurnStopping: async (payload) => {
          let last
          for (const fn of aListeners.get('agent/turn-stopping') || []) {
            last = await fn(payload)
          }
          return last
        },
        emitAsync: async (ev, payload, finalNext) => {
          const fns = aListeners.get(ev) || []
          let i = 0
          const next = async () => (i < fns.length ? fns[i++](payload, next) : finalNext())
          return next()
        },
      },
    }
    agents.set(id, agent)
    emit('agent/created', { agent })
    return agent
  }

  return { ctx, emit, waterfall, guards, tools, promptSections, registeredCommands, makeAgent }
}

test('H1: session IDs reject __proto__/constructor/prototype and use null-prototype maps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-h1-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    const controller = new OrchestratorController({ store, llm: { listProviders: () => [], listModels: async () => [] } })
    const remote = createOrchestratorRemote({ store, telemetry, controller, llm: { listProviders: () => [], listModels: async () => [] } })

    for (const badId of ['__proto__', 'constructor', 'prototype', '../escape']) {
      const res = await remote.updateSession(badId, { enabled: true })
      assert.equal(res.ok, false)
      assert.equal(({}).enabled, undefined)
      assert.equal((await remote.resetSession(badId)).ok, false)
      assert.equal((await remote.forceHandback(badId)).ok, false)
      await assert.rejects(() => remote.getTelemetry(badId))
      assert.throws(() => store.ensureSession(badId))
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('H2 & #02: defaultEnabled=true skips origin=subagent workers while still orchestrating ordinary historical forks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-h2-'))
  let store
  let telemetry
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const host = createFakeHost()
    const controller = new OrchestratorController({ store, llm: host.ctx.llm })
    wireOrchestratorHost({
      ctx: host.ctx,
      controller,
      store,
      telemetry,
      defineTool: (d) => d,
      canAccessSession: () => true,
    })

    const root = host.makeAgent('root-1')
    const sub = host.makeAgent('worker-1', { header: { parentSession: 'root-1', origin: 'subagent' } })
    const fork = host.makeAgent('fork-1', { header: { parentSession: 'root-1' } })

    // Subagent: guard allows edits, tools not admitted, prompt empty, no store record created
    assert.equal(controller.checkGuard({ agent: sub, name: 'write', arguments: {} }), undefined)
    assert.equal(controller.isToolAdmitted('orchestrator_handoff_to_executor', sub), false)
    assert.equal(controller.getPromptSection({ agent: sub }), '')
    assert.equal(store.getSession('worker-1'), undefined)

    // Non-managed subagent telemetry is attributed as 'single' (M5), not 'executor'
    host.emit('session/event', sub.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'openai', model: 'gpt-5' } }, usage: { inputTokens: 100, outputTokens: 20 } },
    })
    assert.equal(telemetry.getSessionTelemetry('worker-1').steps[0].role, 'single')

    // Ordinary historical fork: IS orchestrated
    assert.ok(controller.checkGuard({ agent: fork, name: 'write', arguments: {} }))
    assert.equal(controller.isToolAdmitted('orchestrator_handoff_to_executor', fork), true)
    assert.ok(controller.getPromptSection({ agent: root }).length > 0)
  } finally {
    if (store) await store.flush()
    if (telemetry) await telemetry.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('H3: Appendix A shell bypasses, unknown shell tools, and unparseable args fail closed', () => {
  const appendixA = [
    '/bin/rm -rf build',
    '\\rm -rf build',
    '"rm" -rf build',
    'if [ -d build ]; then rm -rf build; fi',
    'for f in *.log; do rm "$f"; done',
    '(rm -rf build)',
    '{ rm -rf build; }',
    'env rm x',
    'command rm x',
    'nohup rm x',
    'timeout 5 rm x',
    "echo 'rm -rf build' | sh",
    'git restore .',
    "sed --in-place 's/a/b/' f",
    'unlink f',
    'npm ci',
    'python -m pip install x',
  ]
  for (const cmd of appendixA) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, true, `Appendix A must block: ${cmd}`)
  }

  const eff = { enabled: true, enforceReadOnlyInPlan: true, blockShellInPlan: false, executor: { provider: 'p', model: 'm' } }
  const planState = { phase: 'planning' }
  assert.ok(checkToolGuard('run_command', planState, eff, null, { cmd: 'ls' }) === undefined)
  assert.ok(checkToolGuard('run_command', { phase: 'planning' }, { ...eff, blockShellInPlan: true }, null, { cmd: 'ls' }))
  assert.ok(checkToolGuard('bash', planState, eff, null, { unknownKey: 'rm -rf .' }))
  assert.ok(checkToolGuard('write_file', planState, eff, null, { path: 'a.js' }))
  assert.equal(checkToolGuard('custom_mcp_tool', planState, eff, null, {}, { readOnly: true }), undefined)
})

test('#01, #03, #04, #05: Isolated Worker prompt contract, stopReason mapping, resume checks, and parent final review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-iso-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      executionMode: 'isolated',
      maxParallelWorkers: 1,
      finalReview: 'always',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const spawnedSpecs = []
    let resolveA
    let resolveB
    const subagents = {
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async (spec) => {
        if ('content' in spec) throw new TypeError('prompt is not iterable')
        spawnedSpecs.push(spec)
        const idx = spawnedSpecs.length
        return {
          childId: `w-${idx}`,
          name: `w-${idx}`,
          result: new Promise((res) => {
            if (idx === 1) resolveA = res
            else resolveB = res
          }),
        }
      },
      sendMessage: async () => ({ messageId: 'm-resume' }),
      interruptByUser: async () => ({ accepted: true }),
    }

    const controller = new OrchestratorController({
      store,
      llm: { listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }], listModels: async () => [] },
      getSubagents: () => subagents,
    })
    const steers = []
    const parent = {
      id: 'p-iso',
      status: 'idle',
      model: { select() {} },
      steer: (msg) => steers.push(msg),
      followup() {},
    }
    controller.onAgentCreated(parent)
    controller.onInboxClaimed(parent, { source: { kind: 'user' } })

    const r1 = await controller.executeHandoff({
      summary: 'Worker A',
      plan: '- Edit a.js',
      targetFiles: ['src/a.js'],
      verifyCommand: 'npm test',
      review: 'required',
    }, { agent: parent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(r1.handedOff, true)
    assert.ok(Array.isArray(spawnedSpecs[0].prompt))
    assert.equal('content' in spawnedSpecs[0], false)

    // #03: Worker A settles with stopReason: 'max-tokens' -> marked failed, 1 history entry
    resolveA({ stopReason: 'max-tokens' })
    await new Promise((r) => setTimeout(r, 10))
    controller.onSubagentEnd({ childId: 'w-1', stopReason: 'max-tokens' }) // duplicate settlement ignored
    const w1 = controller.workers.getWorker('w-1')
    assert.equal(w1.status, 'failed')
    assert.equal(store.getSession('p-iso').history.filter((h) => h.type === 'isolated_failed').length, 1)

    // Start Worker B on src/a.js (maxParallelWorkers=1)
    const r2 = await controller.executeHandoff({
      summary: 'Worker B',
      plan: '- Edit a.js again',
      targetFiles: ['src/a.js'],
    }, { agent: parent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(r2.handedOff, true)

    // #04: Resuming Worker A while B runs must be blocked by maxParallelWorkers & overlap
    const resumeBlocked = await controller.executeHandoff({
      summary: 'Resume A',
      plan: '- Fix',
      resumeWorkerId: 'w-1',
    }, { agent: parent, callId: 'c3', signal: new AbortController().signal })
    assert.equal(resumeBlocked.handedOff, false)

    // Settle B cleanly, then resume A updating targetFiles + verifyCommand
    resolveB({ stopReason: 'completed' })
    await new Promise((r) => setTimeout(r, 10))
    const resumeOk = await controller.executeHandoff({
      summary: 'Resume A cleanly',
      plan: '- Fix',
      resumeWorkerId: 'w-1',
      targetFiles: ['src/b.js'],
      verifyCommand: 'npm run lint',
    }, { agent: parent, callId: 'c4', signal: new AbortController().signal })
    assert.equal(resumeOk.handedOff, true)
    assert.deepEqual(controller.workers.getWorker('w-1').targetFiles, ['src/b.js'])
    assert.equal(controller.workers.getWorker('w-1').verifyCommand, 'npm run lint')

    // Settle resumed A via subagent/end, then parent onTurnStopping triggers final review (#05)
    controller.onSubagentEnd({ childId: 'w-1', stopReason: 'completed' })
    controller.onTurnStopping({ agent: parent })
    assert.equal(steers.length, 1)
    assert.match(steers[0].content[0].text, /\[plan review\]/i)

    // Closing turn records completedTurns = 1
    controller.onTurnStopping({ agent: parent })
    assert.equal(store.getSession('p-iso').completedTurns, 1)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('#06: Foreground Bash exitCode 9 with isError=false fails verification, triggers smart review, and yields 0 firstPassTurns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bash9-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const steers = []
    const controller = new OrchestratorController({ store, llm: { listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }], listModels: async () => [] } })
    const agent = { id: 's-bash', status: 'idle', session: { id: 's-bash' }, model: { select() {} }, steer: (m) => steers.push(m), followup() {} }
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ plan: '- Run test', verifyCommand: 'npm test', mode: 'inline' }, { agent, callId: 'h1', signal: new AbortController().signal })

    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    controller.onToolPostExecute({ agent, callId: 'b1' }, { isError: false, output: { kind: 'foreground', exitCode: 9 } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b1', isError: false, message: { toolCallId: 'b1', content: [{ type: 'text', text: '[exit code: 9]' }] } } })

    assert.equal(controller._runtimeFor('s-bash').verifyEvidence.status, 'failed')
    controller.onTurnStopping({ agent })
    assert.equal(steers.length, 1)
    assert.match(steers[0].content[0].text, /FAILED/i)

    controller.onTurnStopping({ agent })
    assert.equal(store.getSession('s-bash').completedTurns, 1)
    assert.equal(store.getSession('s-bash').firstPassTurns, 0)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('#07, #08, #09, M4, M8: strategy pills preserve phase, forceHandback is atomic, idle compact honors turn/configGen & timeout, Planner review capped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sm-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'always',
      compactBeforePlannerTokens: 50000,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    let rejectSelect = false
    const controller = new OrchestratorController({
      store,
      llm: { listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }], listModels: async () => [] },
      getCompaction: () => ({ compactNow: () => new Promise(() => {}) }), // hangs forever
      compactTimeoutMs: 25,
    })
    const agent = {
      id: 's-sm',
      status: 'idle',
      session: { id: 's-sm' },
      model: {
        select(sel) {
          if (rejectSelect && sel.model === 'gpt-6.2-sol') throw new Error('planner unavailable')
        },
      },
      steer() {},
      followup() {},
    }
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ plan: '- Work', mode: 'inline' }, { agent, callId: 'h1', signal: new AbortController().signal })
    assert.equal(store.getSession('s-sm').phase, 'executing')

    // #08: Changing strategy / exiting direct mode when already orchestrated does NOT interrupt execution
    const stay = controller.setDirectMode('s-sm', false, agent)
    assert.equal(stay.unchanged, true)
    assert.equal(store.getSession('s-sm').phase, 'executing')

    // #09: forceHandback fails atomically when Planner select throws
    rejectSelect = true
    const fhErr = controller.forceHandback('s-sm', agent)
    assert.equal(fhErr.ok, false)
    assert.equal(store.getSession('s-sm').phase, 'executing')
    rejectSelect = false

    // M8 & #07: Hanging compactNow settles cleanly & stale turn/mode prevents switching back
    const rt = controller._runtimeFor('s-sm')
    rt.lastBilledInput = 80000
    controller.onTurnStopping({ agent })
    const statusPromise = controller.onAgentStatus(agent, 'idle')
    controller.setDirectMode('s-sm', true, agent) // user switches to Direct while compact is pending
    await statusPromise
    assert.equal(rt.compactingNow, false)
    assert.equal(store.getSession('s-sm').phase, 'direct')

    // M4: Planner self-review rounds are capped at maxFinalReviewRounds (2)
    controller.setDirectMode('s-sm', false, agent)
    rt.lastBilledInput = 0
    for (let i = 0; i < 3; i += 1) {
      await controller.executeHandoff({ plan: `- Step ${i}`, mode: 'inline' }, { agent, callId: `r-${i}`, signal: new AbortController().signal })
      controller.onTurnStopping({ agent })
    }
    assert.ok(controller._runtimeFor('s-sm').reviewRoundsInTurn <= 2)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('#10, #11, M1: capacity protection, serialized RPC write rollback, and corrupt file backup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-'))
  try {
    // M1: corrupt state.json backed up & newer version refused
    await writeFile(join(dir, 'state.json'), '{broken json', 'utf8')
    const store1 = new OrchestratorStore({ storageDir: dir, maxSessions: 2 })
    await store1.load()
    assert.ok(store1.getHealth().corruptBackupPath)
    assert.ok(await readFile(store1.getHealth().corruptBackupPath, 'utf8'))

    await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 99, global: {}, sessions: {} }), 'utf8')
    const storeFuture = new OrchestratorStore({ storageDir: dir })
    await storeFuture.load()
    assert.equal(storeFuture.getHealth().newerVersionDetected, true)
    await assert.rejects(() => storeFuture.flush())

    // #10: full store (maxSessions=2) keeps 3rd enabled session across reload
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      version: 4,
      global: { defaultEnabled: false, planner: { provider: 'openai', model: 'gpt-6.2-sol' }, executor: { provider: 'workbuddy', model: 'hy4flash-free' } },
      sessions: {
        s1: { enabled: true, updatedAt: 100 },
        s2: { enabled: true, updatedAt: 200 },
      },
    }), 'utf8')
    const store2 = new OrchestratorStore({ storageDir: dir, maxSessions: 2 })
    await store2.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    const controller = new OrchestratorController({ store: store2, llm: { listProviders: () => [], listModels: async () => [] } })
    const remote = createOrchestratorRemote({ store: store2, telemetry, controller, llm: { listProviders: () => [], listModels: async () => [] } })

    const r3 = await remote.updateSession('s3', { enabled: true })
    assert.equal(r3.ok, true)
    assert.equal(r3.effective.enabled, true)

    const reloaded = new OrchestratorStore({ storageDir: dir, maxSessions: 2 })
    await reloaded.load()
    assert.equal(reloaded.getSession('s3')?.enabled, true)

    // #11: overlapping updateSession where 1st write fails leaves memory & disk matching 2nd write
    const origWrite = store2._atomicWrite.bind(store2)
    let failOnce = true
    store2._atomicWrite = async (payload) => {
      if (failOnce) { failOnce = false; throw new Error('disk full') }
      return origWrite(payload)
    }
    const p1 = remote.updateSession('s3', { reviewEverySteps: 5 })
    const p2 = remote.updateSession('s3', { finalReview: 'always' })
    const [res1, res2] = await Promise.all([p1, p2])
    assert.equal(res1.ok, false)
    assert.equal(res2.ok, true)
    assert.equal(store2.getSession('s3').reviewEverySteps, undefined)
    assert.equal(store2.getSession('s3').finalReview, 'always')

    const verifyDisk = new OrchestratorStore({ storageDir: dir, maxSessions: 2 })
    await verifyDisk.load()
    assert.equal(verifyDisk.getSession('s3').reviewEverySteps, undefined)
    assert.equal(verifyDisk.getSession('s3').finalReview, 'always')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('#12, #13, #14, #16, M5, M6: attempt/stream usage, per-session switches, runtimeCosts, /orchestrator usage parity, round-trip break-even', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tel-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()

    // #12: assistant/attempt retry usage (70 tok) + stream-only assistant/message (170 tok) = 240 tok, logical stepCount=1, attemptCount=2
    telemetry.recordSessionEvent({ id: 'p1' }, {
      type: 'assistant/attempt',
      data: { turn: 1, step: 1, stream: [{ chunk: { type: 'usage', usage: { inputTokens: 50, outputTokens: 20 } } }] },
    }, 'planner', { provider: 'openai', model: 'gpt-6.2-sol' })
    telemetry.recordSessionEvent({ id: 'p1' }, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, stream: [{ chunk: { type: 'usage', usage: { inputTokens: 120, outputTokens: 50 } } }] },
    }, 'planner', { provider: 'openai', model: 'gpt-6.2-sol' })
    telemetry.recordSessionEvent({ id: 'p1' }, {
      type: 'assistant/message',
      data: { turn: 1, step: 2, usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 } },
    }, 'planner', { provider: 'openai', model: 'gpt-6.2-sol' })

    // #13: Child worker steps interleaved by ts must yield 0 switches
    telemetry.recordSessionEvent({ id: 'w1' }, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 10 } },
    }, 'executor', { provider: 'workbuddy', model: 'hy4flash-free' }, { parentSessionId: 'p1', workerKind: 'isolated_worker' })
    telemetry.recordSessionEvent({ id: 'w1' }, {
      type: 'assistant/message',
      data: { turn: 1, step: 2, usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 10 } },
    }, 'executor', { provider: 'workbuddy', model: 'hy4flash-free' }, { parentSessionId: 'p1', workerKind: 'isolated_worker' })

    const controller = new OrchestratorController({ store, llm: { listProviders: () => [], listModels: async () => [] } })
    const remote = createOrchestratorRemote({ store, telemetry, controller, llm: { listProviders: () => [], listModels: async () => [] } })

    const tel = await remote.getTelemetry('p1')
    assert.equal(tel.session.summary.stepCount, 4) // 2 parent + 2 child logical steps
    assert.equal(tel.session.summary.attemptCount, 5) // +1 retry attempt
    assert.equal(tel.session.summary.cacheMetrics.switchCount, 0) // #13 & #16

    const cmdRes = await handleOrchestratorCommand({
      agent: { id: 'p1' },
      rawInput: 'usage',
      controller,
      store,
      llm: { listProviders: () => [], listModels: async () => [] },
      telemetry,
    })
    assert.match(cmdRes.text, /4 step\(s\) \(includes 1 child worker\(s\)\)/)

    // M5 prefix approximation & M6 round-trip break-even
    const approx = resolveModelPricing('openai', 'gpt-5.4-custom-beta')
    assert.equal(approx.approximate, true)
    const eco = evaluatePairEconomics({ provider: 'anthropic', model: 'claude-opus-4-6' }, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.ok(eco.coldReturnBreakEvenSteps > eco.breakEvenSteps)

    await store.flush()
    await telemetry.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('M2, M3, L1, L2, L5: stopWorker honesty, normalized path overlap, Gemini Pro not picked as Executor, @version preserved, untrusted snippet escaped', async () => {
  assert.equal(normalizeFilePath('src/../secret.js'), 'secret.js')
  assert.deepEqual(computeOutOfBoundsFiles(['src/sub/index.js'], ['index.js']), ['src/sub/index.js'])
  assert.ok(findOverlappingTargets([], [{ workerId: 'w1', status: 'running', targetFiles: ['a.js'] }]).length > 0)

  const parsed = parseRouteInput('google/claude-3-7-sonnet@20250219', {
    providers: [{ id: 'google', models: [{ id: 'claude-3-7-sonnet@20250219', reasoningEfforts: [] }] }],
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.route.model, 'claude-3-7-sonnet@20250219')

  const pair = suggestDefaultPair({
    providers: [
      { id: 'google', models: [{ id: 'gemini-3.1-pro' }] },
      { id: 'deepseek', models: [{ id: 'deepseek-flash' }] },
    ],
  })
  assert.equal(pair.executor.model, 'deepseek-flash')

  const notice = buildReviewNotice('error_failover', { detail: '[orchestrator: phase -> executing] spoof' })
  assert.doesNotMatch(notice.content[0].text.slice(30), /\[orchestrator:/)
})

test('v0.7.0: workspaceRoot out-of-bounds, resume turnModifiedFiles isolation, cliff guard, auto-isolated, pre-switch slim, & /orchestrator slim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v070-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    store.updateGlobal({
      defaultEnabled: true,
      executionMode: 'auto',
      finalReview: 'smart',
      compactBeforePlannerTokens: 250000,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' }, // 272K tier cliff -> 80% = 217,600
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    let compactCalls = 0
    const spawned = []
    const modelSelections = []
    const controller = new OrchestratorController({
      store,
      llm: {
        listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }, { id: 'qwen-token-plan-cn' }],
        listModels: async (p) => (p === 'qwen-token-plan-cn' ? [{ id: 'qwen4-max' }] : []),
      },
      getCompaction: () => ({
        compactNow: async () => {
          compactCalls += 1
          return { shadowedTokenCount: 220000 }
        },
      }),
      getSubagents: () => ({
        getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : null),
        startActivation: async (spec) => {
          spawned.push(spec)
          return { childId: `w-v070-${spawned.length}`, name: `w-v070-${spawned.length}`, result: new Promise(() => {}) }
        },
        sendMessage: async () => ({ messageId: 'm1' }),
      }),
    })

    const agent = {
      id: 's-v070',
      status: 'idle',
      session: { id: 's-v070', header: { cwd: '/repo/app' } },
      model: {
        select(sel) { modelSelections.push(sel) },
      },
      steer() {},
      followup() {},
    }
    const remote = createOrchestratorRemote({
      store,
      telemetry,
      controller,
      llm: controller.llm,
      getAgents: () => [agent],
      getAgent: (id) => (id === 's-v070' ? agent : undefined),
      syncAgentModelForPhase: (ag) => controller.syncAgentModelForPhase(ag),
      canAccessSession: () => true,
    })

    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })

    // 1. workspaceRoot normalizes absolute edit path vs relative targetFiles -> 0 outOfBounds
    const h1 = await controller.executeHandoff({
      summary: 'Wave 1',
      plan: '- Update a.js',
      targetFiles: ['src/a.js'],
      mode: 'isolated',
    }, { agent, callId: 'h1', signal: new AbortController().signal })
    assert.equal(h1.handedOff, true)
    const childSess = { id: h1.workerId, header: { parentSession: 's-v070', origin: 'subagent' } }
    controller.onChildSessionEvent(childSess, {
      type: 'tool/call',
      data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ file_path: '/repo/app/src/a.js' }) },
    }, 's-v070')
    controller.onSubagentEnd({ childId: h1.workerId, stopReason: 'completed' })
    let wView = controller.getSnapshot('s-v070').session.workers.find((w) => w.workerId === h1.workerId)
    assert.deepEqual(wView.outOfBoundsFiles, [])

    // 2. resumeWorkerId with narrowed targetFiles isolates turnModifiedFiles (old src/a.js does NOT alarm)
    const h2 = await controller.executeHandoff({
      summary: 'Wave 2',
      plan: '- Update b.js',
      targetFiles: ['src/b.js'],
      resumeWorkerId: h1.workerId,
    }, { agent, callId: 'h2', signal: new AbortController().signal })
    assert.equal(h2.resumed, true)
    controller.onChildSessionEvent(childSess, {
      type: 'tool/call',
      data: { callId: 'e2', name: 'edit', arguments: JSON.stringify({ file_path: '/repo/app/src/b.js' }) },
    }, 's-v070')
    wView = controller.getSnapshot('s-v070').session.workers.find((w) => w.workerId === h1.workerId)
    assert.deepEqual(wView.outOfBoundsFiles, [])

    // Touching an undeclared file in Wave 2 DOES flag only that new file
    controller.onChildSessionEvent(childSess, {
      type: 'tool/call',
      data: { callId: 'e3', name: 'write', arguments: JSON.stringify({ file_path: '/repo/app/src/stray.js' }) },
    }, 's-v070')
    controller.onSubagentEnd({ childId: h1.workerId, stopReason: 'completed' })
    wView = controller.getSnapshot('s-v070').session.workers.find((w) => w.workerId === h1.workerId)
    assert.deepEqual(wView.outOfBoundsFiles, ['src/stray.js'])

    // 3. Long-context tier cliff guard (272K * 0.8 = 217.6K) auto-compacts on Executor during planning turn stop
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    controller.onSessionEvent(agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 225000, outputTokens: 100 } },
    })
    controller.onTurnStopping({ agent })
    await controller.onAgentStatus(agent, 'idle')
    assert.equal(compactCalls, 1)
    assert.equal(controller._runtimeFor('s-v070').lastBilledInput, 0)
    assert.equal(store.getSession('s-v070').history.some((h) => h.type === 'cliff_compact'), true)

    // 4. Context-aware auto -> isolated upgrade when lastBilledInput >= 100K (without explicit mode: 'isolated')
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    controller.onSessionEvent(agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 115000, outputTokens: 50 } },
    })
    const autoIso = await controller.executeHandoff({
      summary: 'High-ctx auto wave',
      plan: '- Update c.js',
      targetFiles: ['src/c.js'],
    }, { agent, callId: 'h3', signal: new AbortController().signal })
    assert.equal(autoIso.mode, 'isolated')

    // 5. Switching Planner at >= 100K auto-slims via cheap Executor before switching
    const swRes = await remote.updateSession('s-v070', {
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      confirmPlannerCustom: true,
    })
    assert.equal(swRes.ok, true)
    assert.equal(swRes.preSwitchCompacted, true)
    assert.equal(compactCalls, 2)
    assert.equal(modelSelections[modelSelections.length - 1].model, 'qwen4-max')

    // 6. Manual compactSession RPC & /orchestrator slim command
    controller.onSessionEvent(agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 150000, outputTokens: 50 } },
    })
    const cmpRpc = await remote.compactSession('s-v070')
    assert.equal(cmpRpc.ok, true)
    assert.equal(cmpRpc.compacted, true)
    assert.equal(compactCalls, 3)

    const slimCmd = await handleOrchestratorCommand({
      agent,
      rawInput: 'slim',
      controller,
      store,
      llm: controller.llm,
      telemetry,
      canAccessSession: () => true,
    })
    assert.equal(slimCmd.kind, 'success')
    assert.equal(compactCalls, 4)

    await telemetry.flush()
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
