import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { ObservationStore } from '../src/observation-store.js'
import { ContractStore } from '../src/contract-store.js'
import { HostQuotaStore } from '../src/quota-store.js'
import { OrchestratorController } from '../src/state-machine.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { handleOrchestratorCommand } from '../src/commands.js'
import { planIsolatedCheckCommand, ArtifactIsolationManager } from '../src/artifact-isolation.js'
import { checkDispatch, prepareCheckPlan } from '../src/check-plan.js'
import { validateContractVerifyCommand } from '../src/protocol.js'

const PLANNER = { provider: 'openai', model: 'gpt-planner', reasoningEffort: 'high' }
const EXECUTOR = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium' }
const REVIEWER = { provider: 'openai', model: 'gpt-reviewer', reasoningEffort: 'high' }

function makeLlm() {
  return {
    listProviders: () => [{ id: 'openai' }, { id: 'deepseek' }],
    listModels: async (p) => (p === 'openai'
      ? [
          { id: 'gpt-planner', name: 'GPT Planner', reasoningEfforts: [{ id: 'high' }] },
          { id: 'gpt-reviewer', name: 'GPT Reviewer', reasoningEfforts: [{ id: 'high' }] },
        ]
      : [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoningEfforts: [{ id: 'medium' }] }]),
  }
}

function makeLayeredAgent(id, cwd, rootToolNames = ['read', 'glob', 'grep', 'write', 'edit', 'bash', 'cua_run_code']) {
  const rootDefs = new Map(rootToolNames.map((name) => [name, { name, description: name, enabled: true }]))
  const localProviders = new Set()
  const activeDenies = []
  let guardFn = null
  const cancels = []
  let selected = { ...PLANNER }

  const makeToolsView = () => ({
    get(name, scope) {
      for (const p of [...localProviders].reverse()) {
        const d = p.get?.(name, scope)
        if (d) return d
      }
      if (activeDenies.some((set) => set.has(name))) return undefined
      return rootDefs.get(name)
    },
    getAll(scope) {
      const out = new Map()
      for (const [n, d] of rootDefs) {
        if (!activeDenies.some((set) => set.has(n))) out.set(n, d)
      }
      for (const p of localProviders) {
        for (const d of (p.getAll?.(scope) || [])) out.set(d.name, d)
      }
      return [...out.values()]
    },
    restrict({ deny = [] } = {}) {
      if (deny.includes('run_code')) throw new Error('Reserved tool: run_code')
      const set = new Set(deny)
      activeDenies.push(set)
      return () => {
        const idx = activeDenies.indexOf(set)
        if (idx >= 0) activeDenies.splice(idx, 1)
      }
    },
    include(provider) {
      localProviders.add(provider)
      return () => { localProviders.delete(provider) }
    },
    guard(fn) {
      guardFn = fn
      return () => { if (guardFn === fn) guardFn = null }
    },
  })

  const tools = makeToolsView()
  const agent = {
    id,
    cwd,
    status: 'idle',
    session: { id, header: { cwd } },
    model: {
      current: () => selected,
      select: (r) => { selected = { ...r } },
    },
    cancels,
    cancel(cause) { cancels.push(cause) },
    steer() { return true },
    followup() { return true },
    ctx: {
      on: () => () => {},
      tools,
    },
  }
  const hooks = []
  const ctx = {
    on(name, fn, opts) { hooks.push({ name, fn, opts }); return () => {} },
    effect(fn) { return fn() },
    agents: { list: () => [agent], get: (sid) => (sid === id ? agent : undefined) },
    tools,
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 10200 },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  }
  return { agent, ctx, hooks, tools, getGuard: () => guardFn, getSelected: () => selected }
}

for (const executionMode of ['auto', 'inline']) {
  test(`v1.1.1 P1 #1 & #2 (${executionMode}): rejected literal npm test plan blocks shell AND stops turn when stopTurnOnGuardViolation is on`, async () => {
    const dir = await mkdtemp(join(tmpdir(), `dsh-v111-gate-${executionMode}-`))
    let store
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        name: 'demo',
        scripts: { test: 'jest --coverage' },
      }), 'utf8')
      store = new OrchestratorStore({ storageDir: dir })
      const telemetry = new TelemetryStore({ storageDir: dir })
      const contracts = new ContractStore({ storageDir: dir })
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        executionMode,
        stopTurnOnGuardViolation: true,
        planner: PLANNER,
        executor: EXECUTOR,
      })

      const controller = new OrchestratorController({ store, llm: makeLlm(), contracts })
      const { agent, ctx, hooks, getGuard } = makeLayeredAgent(`sess-gate-${executionMode}`, dir)
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })

      controller.onSessionEvent(agent.session, { type: 'turn/start', data: { turn: 1 } })
      controller.onInboxClaimed(agent, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Run npm test verbatim without adding any extra flags.' }],
      }, 1)

      const submit = await controller.executeContract({
        action: 'submit',
        plan: 'Run tests',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'npm test', expect: 'passes', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      }, { agent, callId: 'sub-1', signal: new AbortController().signal })
      assert.equal(submit.ok, false)

      // Subsequent direct bash('npm test') MUST be denied by checkPlanGate AND trigger turn guard stop!
      const denial = getGuard()({ agent, name: 'bash', arguments: { command: 'npm test' } })
      assert.ok(denial, `bash('npm test') must be blocked in ${executionMode} mode`)
      assert.equal(denial.info?.code, 'CONTRACT_NOT_EXECUTED')
      assert.equal(agent.cancels.length, 1)
      assert.deepEqual(agent.cancels[0], { kind: 'hook', reason: 'ORCHESTRATOR_GUARD_VIOLATION' })

      // Next step in the same turn is rejected
      const nextStep = await controller.onPreStep({ agent, messages: [], step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.deepEqual(nextStep, { kind: 'reject', reason: 'ORCHESTRATOR_GUARD_VIOLATION' })

      // Queued tool execution in the same turn is blocked
      const execHook = hooks.find((h) => h.name === 'tools/execute')
      let ran = false
      const blockedExec = await execHook.fn({ agent, name: 'read', arguments: { file_path: 'package.json' }, signal: new AbortController().signal }, async () => {
        ran = true
        return { isError: false, content: [] }
      })
      assert.equal(ran, false)
      assert.equal(blockedExec.error?.info?.code, 'ORCHESTRATOR_GUARD_VIOLATION')

      // Next user turn unlocks cleanly
      controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Next turn' }] }, 2)
      assert.equal(controller.isTurnGuardStopped(agent), false)
    } finally {
      if (store) await store.flush()
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('v1.1.1 P1 #3: real Planner -> Executor -> Reviewer -> Planner and self/handback transitions keep visible tools & models in sync without manual calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v111-tools-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    const telemetry = new TelemetryStore({ storageDir: dir })
    await store.load()
    await telemetry.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'always',
      enforceReadOnlyInPlan: true,
      blockShellInPlan: true,
      hideDisallowedToolsInPlan: true,
      planner: PLANNER,
      executor: EXECUTOR,
      reviewer: REVIEWER,
    })

    const controller = new OrchestratorController({ store, llm: makeLlm() })
    const { agent, ctx, tools, getSelected } = makeLayeredAgent('sess-tools-lifecycle', dir)
    wireOrchestratorHost({ ctx, controller, store, telemetry, defineTool: (d) => d })

    const names = () => tools.getAll(agent).map((t) => t.name)

    // 1. Planning: mutating/CUA/shell/handback hidden
    assert.equal(getSelected().model, PLANNER.model)
    for (const hidden of ['write', 'edit', 'bash', 'cua_run_code', 'orchestrator_handback_to_planner']) {
      assert.equal(names().includes(hidden), false, `${hidden} must be hidden in planning`)
    }
    assert.equal(names().includes('read'), true)

    // 2. Real inline handoff -> Executor MUST immediately see write/edit/bash/handback
    const ho = await controller.executeHandoff({ plan: '- Edit file', summary: 'edit', mode: 'inline' }, { agent, signal: new AbortController().signal })
    assert.equal(ho.handedOff, true)
    assert.equal(store.getSession(agent.id).phase, 'executing')
    assert.equal(getSelected().model, EXECUTOR.model)
    for (const vis of ['write', 'edit', 'bash', 'orchestrator_handback_to_planner']) {
      assert.equal(names().includes(vis), true, `${vis} must be visible in executing`)
    }

    // 3. Dedicated Final Review via onTurnStopping -> Reviewer must have mutating/CUA/shell hidden again
    controller.onTurnStopping({ agent, turn: 1 })
    assert.equal(store.getSession(agent.id).phase, 'reviewing')
    assert.equal(getSelected().model, REVIEWER.model)
    for (const hidden of ['write', 'edit', 'bash', 'cua_run_code']) {
      assert.equal(names().includes(hidden), false, `${hidden} must be hidden in reviewing`)
    }

    // 4. Reviewer finishes -> back to Planning (still hidden)
    controller.onTurnStopping({ agent, turn: 1 })
    assert.equal(store.getSession(agent.id).phase, 'planning')
    assert.equal(getSelected().model, PLANNER.model)
    assert.equal(names().includes('write'), false)

    // 5. Planner self-execute unlocks write/edit (while keeping bash hidden if blockShellInPlan is true)
    const selfHo = await controller.executeHandoff({ plan: 'quick tweak', summary: 'tweak', mode: 'self', targetFiles: ['a.txt'] }, { agent, signal: new AbortController().signal })
    assert.equal(selfHo.handedOff, true)
    assert.equal(names().includes('write'), true)
    assert.equal(names().includes('edit'), true)
    assert.equal(names().includes('bash'), false)

    // 6. Contract submit (inline with shell check) works even while bash is hidden in planning!
    store.updateSession(agent.id, { contractMode: 'on', executionMode: 'inline' })
    store.getSession(agent.id).phase = 'planning'
    controller.runtime.get(agent.id).plannerSelfExecuting = false
    const cSub = await controller.executeContract({
      action: 'submit',
      plan: 'run node check',
      writeTargets: ['a.txt'],
      items: [{ id: 'c1', quote: 'ok', expect: 'passes', checks: ['k1'] }],
      checks: [{ id: 'k1', when: 'after', command: 'node -e "process.exit(0)"' }],
    }, { agent, callId: 'cs-1', signal: new AbortController().signal })
    assert.equal(cSub.ok, true, `inline contract with shell check must probe past temporary hide restriction (got: ${cSub.error})`)
    assert.equal(cSub.owner, 'inline')
    assert.equal(names().includes('write'), true)
    assert.equal(names().includes('bash'), true)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1.1.1 P1 #4: corrupt host-quota.json remains locked across 3 cold restarts & saveSync failure fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v111-quota-'))
  try {
    const quotaPath = join(dir, 'host-quota.json')
    await writeFile(quotaPath, '{not-valid-json', 'utf8')

    const boot = async (limit, persistenceOverride = null) => {
      const qs = new HostQuotaStore({ storageDir: dir })
      const init = await qs.load()
      const hooks = []
      const ctx = {
        on(name, fn, { global, prepend } = {}) {
          if (global && name === 'llm/stream') prepend ? hooks.unshift(fn) : hooks.push(fn)
          return () => {}
        },
        effect(fn) { return fn() },
        agents: { list: () => [] },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        logger: { warn() {}, info() {}, error() {}, debug() {} },
      }
      const noop = { async flush() {} }
      const wired = wireOrchestratorHost({
        ctx, maxHostModelAttempts: limit,
        quotaPersistence: persistenceOverride || { ...init, onUpdate: (s) => qs.saveSync(s), flush: () => qs.flush() },
        controller: {}, store: noop, telemetry: noop, defineTool: (d) => d,
      })
      const stream = () => hooks.reduceRight((next, fn) => () => fn(Object.freeze({ messages: [] }), next), () => 'ok')()
      return { qs, init, wired, stream }
    }

    // Restart 1: corrupt detected -> locked & sentinel persisted
    const r1 = await boot(2)
    assert.equal(r1.init.corrupt, true)
    const sentinel = JSON.parse(await readFile(quotaPath, 'utf8'))
    assert.equal(sentinel.corruptLocked, true)
    assert.throws(() => r1.stream(), { code: 'ORCHESTRATOR_REQUEST_LIMIT' })

    // Restart 2 (0 requests attempted before restart): MUST stay locked
    const r2 = await boot(2)
    assert.equal(r2.init.corrupt, true)
    assert.equal(r2.wired.readHostLlmStreamAttempts().remaining, 0)

    // Restart 3 (even raising limit to 10): MUST stay locked until explicit resetCorruptLock()
    const r3 = await boot(10)
    assert.equal(r3.init.corrupt, true)
    assert.throws(() => r3.stream(), { code: 'ORCHESTRATOR_REQUEST_LIMIT' })

    // Explicit admin reset restores clean ledger
    await r3.qs.resetCorruptLock()
    const r4 = await boot(2)
    assert.equal(r4.init.corrupt, false)
    assert.equal(r4.stream(), 'ok')

    // Synchronous write failure before dispatch rolls back and blocks upstream stream
    let downstreamCalled = false
    const hooksFail = []
    const ctxFail = {
      on(name, fn, { global, prepend } = {}) {
        if (global && name === 'llm/stream') prepend ? hooksFail.unshift(fn) : hooksFail.push(fn)
        return () => {}
      },
      effect(fn) { return fn() },
      agents: { list: () => [] },
      tools: { guard: () => () => {}, include: () => () => {} },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      logger: { warn() {}, info() {}, error() {}, debug() {} },
    }
    const noop = { async flush() {} }
    wireOrchestratorHost({
      ctx: ctxFail, maxHostModelAttempts: 2,
      quotaPersistence: { corrupt: false, used: 0, blocked: 0, events: [], onUpdate() { throw new Error('ENOSPC') } },
      controller: {}, store: noop, telemetry: noop, defineTool: (d) => d,
    })
    assert.throws(
      () => hooksFail.reduceRight((next, fn) => () => fn(Object.freeze({ messages: [] }), next), () => { downstreamCalled = true; return 'ok' })(),
      (err) => err.code === 'ORCHESTRATOR_REQUEST_LIMIT' && !/\d/.test(err.message),
    )
    assert.equal(downstreamCalled, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1.1.1 P1 #5: Windows spaces & Chinese paths plan valid single-line commands and runtime honestly checks frozen args', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v111-win-'))
  let iso
  let planObj
  try {
    const winIso = 'C:\\Users\\张三 Test\\AppData\\Local\\Temp\\dsh-iso'
    const pytestPlan = planIsolatedCheckCommand('pytest -q', {
      workdir: dir, isoRoot: winIso, platform: 'win32', shell: 'pwsh',
    })
    assert.equal(pytestPlan.planned, true)
    assert.equal(pytestPlan.kind, 'isolated_pytest_cli_win32')
    assert.match(pytestPlan.command, /张三 Test/)
    assert.equal(validateContractVerifyCommand(pytestPlan.command).ok, true)

    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'win-jest', scripts: { test: 'jest --coverage' } }), 'utf8')
    const jestPlan = planIsolatedCheckCommand('npm test', {
      workdir: dir, isoRoot: winIso, platform: 'win32', shell: 'pwsh',
    })
    assert.equal(jestPlan.planned, true)
    assert.match(jestPlan.command, /--coverageDirectory="C:\/Users\/张三 Test/)
    assert.equal(validateContractVerifyCommand(jestPlan.command).ok, true)

    // checkDispatch verifies approved shell matches
    planObj = prepareCheckPlan({
      taskId: 't1', generation: 1, contractRev: 1, owner: 'inline',
      writeTargets: ['src/a.js'],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, {
      userText: 'run tests', workspaceRoot: dir, owner: 'inline', sessionId: 's1', configGen: 0,
      requireUserApproval: false, platform: 'win32', shell: 'pwsh',
    })
    assert.equal(planObj.shell, 'pwsh')
    const rtStub = {
      contract: { taskId: 't1', generation: 1, contractRev: 1, owner: 'inline', checks: [{ id: 'c1', command: planObj.command }] },
      configGen: 0, workspaceRoot: dir,
    }
    const effStub = { contractMode: 'on', executionMode: 'inline', requireUserApproval: false }
    assert.equal(checkDispatch(planObj, { callId: '1', name: 'bash', agent: { id: 's1', cwd: dir }, arguments: Object.freeze({ command: planObj.command }) }, rtStub, effStub), 'unsupported_dispatch')

    // Frozen raw command is honestly reported as NOT isolated
    iso = new ArtifactIsolationManager()
    const frozenRaw = Object.freeze({ command: 'pytest -q' })
    const rawCheck = iso.prepareBashIsolation({ sessionId: 's1', command: frozenRaw.command, workspaceRoot: dir, platform: 'win32', shell: 'pwsh' })
    assert.equal(rawCheck.isolated, false)
    assert.equal(rawCheck.reason, 'runtime_args_frozen_requires_preplanned_command')
  } finally {
    iso?.disposeAll()
    if (planObj?.outputRoot) await rm(planObj.outputRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('v1.1.1 P2 #1, #2, #3: mode change invalidates approval, Worker reconcile uses listForParent, and non-owner storageHealth hides paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v111-p2-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    const telemetry = new TelemetryStore({ storageDir: dir })
    const observations = new ObservationStore({ storageDir: dir })
    const contracts = new ContractStore({ storageDir: dir })
    await store.load()
    await telemetry.load()
    store.updateGlobal({
      defaultEnabled: true,
      contractMode: 'on',
      executionMode: 'auto',
      requireUserApproval: true,
      planner: PLANNER,
      executor: EXECUTOR,
    })

    const llm = makeLlm()
    const controller = new OrchestratorController({
      store, llm, observations, contracts,
      getUserQuestions: () => ({
        async ask() {
          // Mutate auto -> inline via CLI mid-approval!
          await handleOrchestratorCommand({
            agent, rawInput: 'mode inline', controller, store, llm, telemetry,
            canAccessSession: () => true,
          })
          return { answers: [{ id: 'orchestrator-plan-review', selected: ['Approve'] }] }
        },
      }),
    })
    const { agent } = makeLayeredAgent('sess-p2-approval', dir)
    controller.onAgentCreated(agent)
    const submitRes = await controller.executeContract({
      action: 'submit',
      plan: 'small tweak',
      writeTargets: ['a.txt'],
      items: [{ id: 'i1', quote: 'ok', expect: 'done', verifyBy: 'reviewer', deliverAt: 'a.txt' }],
    }, { agent, callId: 'sub-p2', signal: new AbortController().signal })
    assert.equal(submitRes.ok, false)
    assert.match(submitRes.error, /invalidated/i)

    // P2 #2: inspectReconcile returns real Isolated Worker modified & OOB files via listForParent
    const w = controller.workers.register(agent.id, {
      workerId: 'w-1',
      summary: 'worker task',
      targetFiles: ['a.txt'],
      workspaceRoot: dir,
    })
    w.modifiedFiles.add('a.txt')
    w.modifiedFiles.add('extra.txt')
    w.turnModifiedFiles.add('a.txt')
    w.turnModifiedFiles.add('extra.txt')
    const rec = await controller.inspectContractReconcile(agent.id, { agent })
    assert.equal(rec.sideEffects.isolatedWorkers.length, 1)
    assert.deepEqual(rec.sideEffects.isolatedWorkers[0].modifiedFiles, ['a.txt', 'extra.txt'])
    assert.deepEqual(rec.sideEffects.isolatedWorkers[0].outOfBoundsFiles, ['extra.txt'])
    assert.ok(rec.sideEffects.modifiedFiles.includes('extra.txt'))

    // P2 #3: non-owner storageHealth strips host paths, raw errors, and stores
    store.corruptBackupPath = join(dir, 'state.json.corrupt-123')
    store.writeFailures = 1
    store.lastWriteError = `EACCES: open ${dir}/state.json`
    const remoteUser = createOrchestratorRemote({
      store, telemetry, observations, contracts, controller, llm,
      isOwnerCaller: () => false,
    })
    const userState = await remoteUser.getState(agent.id)
    assert.equal(userState.storageHealth.healthy, false)
    assert.equal(userState.storageHealth.stateCorruptDetected, true)
    assert.equal(userState.storageHealth.hasWriteError, true)
    assert.equal('stateCorruptBackup' in userState.storageHealth, false)
    assert.equal('lastWriteError' in userState.storageHealth, false)
    assert.equal('stores' in userState.storageHealth, false)
    assert.doesNotMatch(JSON.stringify(userState.storageHealth), /corrupt-123|EACCES/)

    const remoteOwner = createOrchestratorRemote({
      store, telemetry, observations, contracts, controller, llm,
      isOwnerCaller: () => true,
    })
    const ownerState = await remoteOwner.getState(agent.id)
    assert.equal(ownerState.storageHealth.stateCorruptBackup, join(dir, 'state.json.corrupt-123'))
    assert.ok(ownerState.storageHealth.stores?.state)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true })
  }
})
