import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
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
import { isToolHiddenInReadOnlyPhase } from '../src/protocol.js'
import { evaluateContractEligibility, resolveContractOwner } from '../src/contract.js'
import { ArtifactIsolationManager } from '../src/artifact-isolation.js'

const PLANNER = { provider: 'openai', model: 'gpt-planner', reasoningEffort: 'high' }
const EXECUTOR = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium' }

function makeLlm() {
  return {
    listProviders: () => [{ id: 'openai' }, { id: 'deepseek' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-planner', name: 'GPT Planner', reasoningEfforts: [{ id: 'high' }] }]
      : [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoningEfforts: [{ id: 'medium' }] }]),
  }
}

function makeAgent(id, cwd) {
  const cancels = []
  const restrictCalls = []
  let selected = { ...PLANNER }
  const agent = {
    id,
    cwd,
    status: 'idle',
    session: { id, header: { cwd } },
    model: {
      current: () => selected,
      select: (r) => { selected = r },
    },
    cancels,
    restrictCalls,
    cancel(cause) { cancels.push(cause) },
    ctx: {
      on: () => () => {},
      tools: {
        restrict(spec) {
          restrictCalls.push({ action: 'restrict', spec })
          return () => restrictCalls.push({ action: 'dispose', spec })
        },
      },
    },
  }
  return agent
}

test('v1.1.0 P0 ordinary mode: stopTurnOnGuardViolation aborts active turn, blocks queued calls/steps, unlocks next user turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-stop-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: PLANNER,
      executor: EXECUTOR,
      enforceReadOnlyInPlan: true,
      stopTurnOnGuardViolation: true,
    })

    const controller = new OrchestratorController({ store, llm: makeLlm() })
    const agent = makeAgent('sess-v110-stop', dir)
    const hooks = []
    const ctx = {
      on(name, fn, opts) { hooks.push({ name, fn, opts }); return () => {} },
      effect(fn) { return fn() },
      agents: { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) },
      tools: { guard: () => () => {}, include: () => () => {}, getAll: () => [] },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 10200 },
      logger: { warn() {}, info() {}, error() {}, debug() {} },
    }
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    wireOrchestratorHost({ ctx, controller, store, telemetry, defineTool: (d) => d })

    // Turn 1 starts in planning (read-only)
    controller.onSessionEvent(agent.session, { type: 'turn/start', data: { turn: 1 } })
    const denial = controller.checkGuard({ agent, name: 'write', arguments: { file_path: 'a.txt', content: 'x' } })
    assert.ok(denial, 'write must be denied in planning')
    assert.equal(agent.cancels.length, 1)
    assert.deepEqual(agent.cancels[0], { kind: 'hook', reason: 'ORCHESTRATOR_GUARD_VIOLATION' })
    assert.equal(controller.isTurnGuardStopped(agent), true)

    // Subsequent tool call in the same turn is rejected at tools/execute without running next()
    const execHook = hooks.find((h) => h.name === 'tools/execute')
    let bodyRan = false
    const res = await execHook.fn({ agent, name: 'read', arguments: { file_path: 'a.txt' }, signal: new AbortController().signal }, async () => {
      bodyRan = true
      return { isError: false, content: [] }
    })
    assert.equal(bodyRan, false)
    assert.equal(res.isError, true)
    assert.equal(res.error?.info?.code, 'ORCHESTRATOR_GUARD_VIOLATION')

    // Subsequent pre-step in the same turn is rejected
    const preDecision = await controller.onPreStep({ agent, messages: [], step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.deepEqual(preDecision, { kind: 'reject', reason: 'ORCHESTRATOR_GUARD_VIOLATION' })

    // Next user turn unlocks automatically without host restart
    controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue safely' }] }, 2)
    assert.equal(controller.isTurnGuardStopped(agent), false)
    const nextPre = await controller.onPreStep({ agent, messages: [], step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(nextPre.kind, 'enter')
    assert.ok(store.getSession(agent.id).history.some((h) => h.type === 'guard_violation'))
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1.1.0 P1 ordinary mode: hideDisallowedToolsInPlan hides mutating/CUA/shell without restricting reserved run_code', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-hide-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: PLANNER,
      executor: EXECUTOR,
      enforceReadOnlyInPlan: true,
      blockShellInPlan: true,
      hideDisallowedToolsInPlan: true,
    })

    const controller = new OrchestratorController({ store, llm: makeLlm() })
    controller._getRootTools = () => ({
      getAll: () => [
        { name: 'read' }, { name: 'glob' }, { name: 'write' }, { name: 'edit' },
        { name: 'bash' }, { name: 'cua_run_code' }, { name: 'run_code' },
      ],
    })
    const agent = makeAgent('sess-v110-hide', dir)
    controller.onAgentCreated(agent)

    const lastRestrict = agent.restrictCalls.find((c) => c.action === 'restrict')
    assert.ok(lastRestrict, 'restrict() must be called in planning')
    assert.ok(lastRestrict.spec.deny.includes('write'))
    assert.ok(lastRestrict.spec.deny.includes('edit'))
    assert.ok(lastRestrict.spec.deny.includes('cua_run_code'))
    assert.ok(lastRestrict.spec.deny.includes('bash'))
    assert.equal(lastRestrict.spec.deny.includes('run_code'), false, 'reserved run_code must never be passed to tools.restrict')
    assert.equal(lastRestrict.spec.deny.includes('read'), false)
    assert.equal(lastRestrict.spec.deny.includes('glob'), false)

    // Prompt assembly also strips run_code & mutating/CUA/shell tools
    const assembled = controller.stabilizePromptAssembly({
      variables: {},
      tools: [{ name: 'read' }, { name: 'write' }, { name: 'cua_run_code' }, { name: 'run_code' }, { name: 'bash' }],
    }, agent)
    assert.deepEqual(assembled.tools.map((t) => t.name), ['read'])

    // Switching to executing disposes restriction
    store.ensureSession(agent.id).phase = 'executing'
    controller.syncPhaseToolVisibility(agent)
    assert.ok(agent.restrictCalls.some((c) => c.action === 'dispose'))

    // Helper boundary check: blockShellInPlan off keeps bash visible
    assert.equal(isToolHiddenInReadOnlyPhase('bash', 'planning', { enabled: true, enforceReadOnlyInPlan: true, hideDisallowedToolsInPlan: true, blockShellInPlan: false }), false)
    assert.equal(isToolHiddenInReadOnlyPhase('cua_run_code', 'planning', { enabled: true, enforceReadOnlyInPlan: true, hideDisallowedToolsInPlan: true, blockShellInPlan: false }), true)
    assert.equal(isToolHiddenInReadOnlyPhase('write', 'planning', { enabled: true, enforceReadOnlyInPlan: true, hideDisallowedToolsInPlan: true }, { plannerSelfExecuting: true }), false)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1.1.0 P2 persistHostQuota: persists counts across restarts and fails closed on corrupt ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-quota-'))
  try {
    const makeHost = (quotaPersistence, limit = 2) => {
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
        ctx, maxHostModelAttempts: limit, quotaPersistence,
        controller: {}, store: noop, telemetry: noop, defineTool: (d) => d,
      })
      const stream = () => hooks.reduceRight((next, fn) => () => fn(Object.freeze({ messages: [] }), next), () => 'ok')()
      return { wired, stream }
    }

    const q1 = new HostQuotaStore({ storageDir: dir })
    const init1 = await q1.load()
    const h1 = makeHost({ ...init1, onUpdate: (s) => void q1.scheduleSave(s), flush: () => q1.flush() }, 2)
    assert.equal(h1.stream(), 'ok')
    await q1.flush()

    // Reload from disk: used=1 must persist, only 1 attempt remaining
    const q2 = new HostQuotaStore({ storageDir: dir })
    const init2 = await q2.load()
    assert.equal(init2.used, 1)
    const h2 = makeHost({ ...init2, onUpdate: (s) => void q2.scheduleSave(s), flush: () => q2.flush() }, 2)
    assert.equal(h2.stream(), 'ok')
    assert.throws(() => h2.stream(), (err) => err.code === 'ORCHESTRATOR_REQUEST_LIMIT' && !/\d/.test(err.message))
    await q2.flush()
    assert.deepEqual(h2.wired.readHostLlmStreamAttempts(), { enabled: true, limit: 2, used: 2, remaining: 0, blocked: 1 })

    // Corrupt file must back up and fail closed (remaining=0)
    await writeFile(q2.filePath, '{corrupt-json', 'utf8')
    const q3 = new HostQuotaStore({ storageDir: dir })
    const init3 = await q3.load()
    assert.equal(init3.corrupt, true)
    const files = await readdir(dir)
    assert.ok(files.some((f) => f.startsWith('host-quota.json.corrupt-')))
    const h3 = makeHost(init3, 2)
    assert.throws(() => h3.stream(), { code: 'ORCHESTRATOR_REQUEST_LIMIT' })
    assert.equal(h3.wired.readHostLlmStreamAttempts().remaining, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1.1.0 unified 4-store health, inline contract eligibility, Windows isolation & CLI toggles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-all-'))
  let store
  let iso
  try {
    store = new OrchestratorStore({ storageDir: dir })
    const telemetry = new TelemetryStore({ storageDir: dir })
    const observations = new ObservationStore({ storageDir: dir })
    const contracts = new ContractStore({ storageDir: dir })
    const quotaStore = new HostQuotaStore({ storageDir: dir })
    await store.load()
    await telemetry.load()

    const llm = makeLlm()
    const controller = new OrchestratorController({ store, llm, observations, contracts })
    const remoteOwner = createOrchestratorRemote({
      store, telemetry, observations, contracts, quotaStore, controller, llm,
      isOwnerCaller: () => true,
    })
    const remoteUser = createOrchestratorRemote({
      store, telemetry, observations, contracts, quotaStore, controller, llm,
      isOwnerCaller: () => false,
    })

    const stateRes = await remoteOwner.getState()
    assert.ok(stateRes.storageHealth?.stores?.state)
    assert.ok(stateRes.storageHealth?.stores?.telemetry)
    assert.ok(stateRes.storageHealth?.stores?.observations)
    assert.ok(stateRes.storageHealth?.stores?.contracts)
    assert.ok(stateRes.storageHealth?.stores?.quota)
    assert.equal(stateRes.storageHealth.writeFailures, 0)

    const userState = await remoteUser.getState()
    assert.equal(userState.storageHealth?.healthy, true)
    assert.equal('stores' in userState.storageHealth, false)
    assert.equal('stateCorruptBackup' in userState.storageHealth, false)
    assert.equal('lastWriteError' in userState.storageHealth, false)

    // contractMode: 'on' now eligible in executionMode: 'inline' (always owner='inline')
    const eligInline = evaluateContractEligibility({
      effective: { enabled: true, planner: PLANNER, executor: EXECUTOR, contractMode: 'on', executionMode: 'inline' },
      state: { phase: 'planning' },
      rt: { lastBilledInput: 1000 },
    })
    assert.equal(eligInline.eligible, true)
    const ownerInline = resolveContractOwner({ writeTargets: ['src/a.js'], readFiles: new Set(['src/a.js']), executionMode: 'inline' })
    assert.equal(ownerInline.owner, 'inline')
    const eligIso = evaluateContractEligibility({
      effective: { enabled: true, planner: PLANNER, executor: EXECUTOR, contractMode: 'on', executionMode: 'isolated' },
      state: { phase: 'planning' },
      rt: { lastBilledInput: 1000 },
    })
    assert.equal(eligIso.eligible, false)

    // Windows pre-approval isolation planning & honest frozen-args runtime verification
    iso = new ArtifactIsolationManager()
    const winPwshPlan = iso.planCommandIsolation({
      sessionId: 's1', command: 'pytest -q', workspaceRoot: dir, platform: 'win32', shell: 'pwsh',
    })
    assert.equal(winPwshPlan.planned, true)
    assert.match(winPwshPlan.command, /-o "cache_dir=/)
    assert.match(winPwshPlan.command, /--basetemp=/)
    assert.doesNotMatch(winPwshPlan.command, /export PYTEST_ADDOPTS/)

    const winRawRuntime = iso.prepareBashIsolation({
      sessionId: 's1', command: 'pytest -q', workspaceRoot: dir, platform: 'win32', shell: 'pwsh',
    })
    assert.equal(winRawRuntime.isolated, false)
    assert.equal(winRawRuntime.reason, 'runtime_args_frozen_requires_preplanned_command')

    const winPlannedRuntime = iso.prepareBashIsolation({
      sessionId: 's1', command: winPwshPlan.command, workspaceRoot: dir, platform: 'win32', shell: 'pwsh',
    })
    assert.equal(winPlannedRuntime.isolated, true)
    assert.equal(winPlannedRuntime.command, winPwshPlan.command)

    // CLI toggles & owner-only quota status
    const agent = makeAgent('sess-cli-v110', dir)
    store.updateGlobal({ defaultEnabled: true, planner: PLANNER, executor: EXECUTOR })
    const g1 = await handleOrchestratorCommand({ agent, rawInput: 'guard-stop on', controller, store, llm, telemetry })
    assert.equal(g1.kind, 'success')
    const g2 = await handleOrchestratorCommand({ agent, rawInput: 'hide-plan-tools on', controller, store, llm, telemetry })
    assert.equal(g2.kind, 'success')
    const statusOwner = await handleOrchestratorCommand({
      agent, rawInput: 'status', controller, store, llm, telemetry,
      canAccessSession: () => true,
      ownerHostQuota: { enabled: true, limit: 10, used: 3, remaining: 7, blocked: 1 },
    })
    assert.match(statusOwner.text, /Stop turn on guard violation: on/)
    assert.match(statusOwner.text, /Hide disallowed tools in Plan\/Review: on/)
    assert.match(statusOwner.text, /Host stream quota \(owner\): 3\/10 used \(7 remaining, 1 blocked\)/)
  } finally {
    iso?.disposeAll()
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
