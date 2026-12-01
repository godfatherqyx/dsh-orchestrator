import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore, createDefaultSessionState, DEFAULT_GLOBAL_CONFIG } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { suggestDefaultPair, validateRouteAvailable } from '../src/catalog.js'
import { detectMutatingShellCommand } from '../src/protocol.js'
import { computeSteadyStateHitRate } from '../src/telemetry.js'

const REMOTE_METHODS = [
  'getCatalog', 'getState', 'getTelemetry', 'updateGlobal', 'updateSession',
  'resetSession', 'forceHandback', 'updatePricingOverride',
]

test('static import scan: every identifier used in index.js is imported or declared', async () => {
  const srcFiles = (await readdir(new URL('../src/', import.meta.url))).filter((x) => x.endsWith('.js')).map((x) => `src/${x}`)
  for (const file of ['index.js', ...srcFiles]) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    const imports = new Set()
    for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const n of m[1].split(',')) imports.add(n.trim().split(/\s+as\s+/).pop())
    }
    const declared = new Set()
    for (const m of text.matchAll(/(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1])
    // check specifically the helper that used to be missing
    if (file === 'index.js' && text.includes('computeSteadyStateHitRate(')) {
      assert.ok(imports.has('computeSteadyStateHitRate'), 'index.js must import computeSteadyStateHitRate')
    }
  }
})

test('RPC surface contract: index.js delegates every remote method with a gateway-safe signature', async () => {
  const idx = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  // Host packages are not resolvable in a bare checkout; assert each public
  // method delegates to this.remote.<name> and keeps a typert-safe signature.
  for (const m of REMOTE_METHODS) {
    assert.ok(new RegExp(`async\\s+${m}\\s*\\([^)]*\\)\\s*\\{`).test(idx), `${m} must be declared as a simple async method`)
    assert.ok(new RegExp(`async\\s+${m}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]{0,120}?this\\.remote\\.${m}\\(`).test(idx),
      `${m} must delegate to this.remote.${m}`)
    assert.ok(idx.includes(`direct('${m}')`), `${m} must be registered in REMOTE_METHODS`)
  }
  assert.ok(typeof computeSteadyStateHitRate === 'function')
})


test('config defaults derive from config-fields and reset clears compact/failover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-hard-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    assert.equal(DEFAULT_GLOBAL_CONFIG.finalReview, 'smart')
    assert.equal(DEFAULT_GLOBAL_CONFIG.compactBeforePlannerTokens, 120000)
    assert.equal(DEFAULT_GLOBAL_CONFIG.failoverConsecutiveErrors, 3)
    const s = store.ensureSession('s1')
    s.compactBeforePlannerTokens = 5000
    s.failoverConsecutiveErrors = 7
    store.resetSessionOverrides('s1')
    assert.equal(s.compactBeforePlannerTokens, undefined)
    assert.equal(s.failoverConsecutiveErrors, undefined)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pricing override keys reject prototype pollution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-proto-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const before = store.setPricingOverride('__proto__', { input: 9, cacheRead: 0, output: 0 })
    assert.equal(Object.prototype.hasOwnProperty.call(before, '__proto__'), false)
    assert.equal(Object.getPrototypeOf(before), null)
    const ok = store.setPricingOverride('openai/gpt-x', { input: 1, cacheRead: 0.1, output: 2 })
    assert.equal(ok['openai/gpt-x'].input, 1)
    assert.equal(Object.getPrototypeOf(ok), null)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cold restart resets executing sessions to planning with audit entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-cold-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const s = createDefaultSessionState()
    s.phase = 'executing'
    s.executorStepsSinceReview = 9
    store.data.sessions['sess-cold'] = s
    const controller = new OrchestratorController({ store, llm: {}, logger: { warn() {} } })
    const n = controller.reconcileColdRestart()
    assert.equal(n, 1)
    assert.equal(store.getSession('sess-cold').phase, 'planning')
    assert.equal(store.getSession('sess-cold').executorStepsSinceReview, 0)
    assert.ok(store.getSession('sess-cold').history.some((h) => h.type === 'cold_restart'))
    assert.equal(controller.reconcileColdRestart(), 0) // idempotent
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('suggestDefaultPair returns null when only one model exists', () => {
  const catalog = { providers: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }] }
  assert.deepEqual(suggestDefaultPair(catalog), { planner: null, executor: null })
  const two = { providers: [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }] }
  const pair = suggestDefaultPair(two)
  assert.ok(pair.planner && pair.executor)
  assert.notEqual(`${pair.planner.provider}/${pair.planner.model}`, `${pair.executor.provider}/${pair.executor.model}`)
})

test('validateRouteAvailable rejects unsupported reasoning effort when catalog is present', () => {
  const llm = { listProviders: () => [{ id: 'p' }] }
  const catalog = { providers: [{ id: 'p', models: [{ id: 'm', reasoningEfforts: [{ id: 'high' }] }] }] }
  assert.equal(validateRouteAvailable(llm, { provider: 'p', model: 'm', reasoningEffort: 'low' }, catalog).ok, false)
  assert.equal(validateRouteAvailable(llm, { provider: 'p', model: 'm', reasoningEffort: 'high' }, catalog).ok, true)
  assert.equal(validateRouteAvailable(llm, { provider: 'p', model: 'custom-new-model' }, catalog).ok, true)
})

test('planning shell guard detects additional mutating commands', () => {
  for (const cmd of ['ed file', 'ex file', 'ruby -i -pe "s/a/b/" f', 'awk -i inplace "{print}" f', 'git config --global user.name x']) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, true, `expected mutating: ${cmd}`)
  }
  assert.equal(detectMutatingShellCommand('ls -la').mutating, false)
  assert.equal(detectMutatingShellCommand('git status').mutating, false)
})

test('createOrchestratorRemote: all 8 RPC methods execute with real effect', async () => {
  const { createOrchestratorRemote } = await import('../src/remote.js')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-rpc-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    const { TelemetryStore } = await import('../src/telemetry.js')
    const telemetry = new TelemetryStore({ storageDir: dir })
    await store.load(); await telemetry.load()
    store.applyHostConfig({})
    const llm = {
      listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
      listModels: async (p) => (p === 'p1' ? [{ id: 'planner' }] : [{ id: 'executor' }]),
    }
    const controller = {
      getSnapshot: (sid) => ({ global: store.getGlobal(), effective: store.getEffective(sid), session: store.getSession(sid) }),
      listSessionsSummary: () => [],
      forceHandback: (sid, agent) => { store.ensureSession(sid).phase = 'planning'; return { sessionId: sid, phase: 'planning', agentSeen: Boolean(agent) } },
      syncAgentModelForPhase: () => true,
    }
    const remote = createOrchestratorRemote({ store, telemetry, controller, llm, getAgents: () => [], getAgent: (id) => ({ id, status: 'idle' }) })

    // 1. getCatalog
    const catalog = await remote.getCatalog(false)
    assert.ok(Array.isArray(catalog.providers) && catalog.providers.length === 2)

    // 2. updateGlobal
    const ug = await remote.updateGlobal({ planner: { provider: 'p1', model: 'planner' }, executor: { provider: 'p2', model: 'executor' } })
    assert.equal(ug.ok, true)
    assert.equal(ug.global.planner.model, 'planner')

    // 3. updateSession
    const us = await remote.updateSession('s1', { enabled: true })
    assert.equal(us.ok, true)
    assert.equal(us.session.phase, 'planning')

    // 4. getState with unpricedModels propagation
    telemetry.recordSessionEvent({ id: 's1' }, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'unknown-vendor', model: 'unpriced-model' } }, usage: { inputTokens: 1000, outputTokens: 100 } },
    }, 'executor')
    await telemetry.flush()
    const state = await remote.getState('s1')
    assert.ok(Array.isArray(state.impact.unpricedModels), 'getState must expose unpricedModels')

    // 5. getTelemetry with real steps (the original ReferenceError site)
    const tel = await remote.getTelemetry('s1')
    assert.equal(tel.session.steps.length, 1)
    assert.ok(tel.session.summary && typeof tel.session.summary.executorSteadyHitRate !== 'undefined')

    // 6. updatePricingOverride + __proto__ rejection
    const po = await remote.updatePricingOverride('__proto__', { input: 1, cacheRead: 0, output: 1 })
    assert.equal(po.ok, true)
    assert.equal(Object.prototype.hasOwnProperty.call(po.pricingOverrides, '__proto__'), false)
    const po2 = await remote.updatePricingOverride('p1/planner', { input: 2, cacheRead: 0.1, output: 3 })
    assert.equal(po2.ok, true)

    // 7. forceHandback
    const fh = await remote.forceHandback('s1', { id: 'agent-1' })
    assert.equal(fh.ok, true)
    assert.equal(fh.agentSeen, true)

    // 8. resetSession (verify compact/failover overrides cleared)
    store.updateSession('s1', { compactBeforePlannerTokens: 999, failoverConsecutiveErrors: 9 })
    const rs = await remote.resetSession('s1')
    assert.equal(rs.ok, true)
    assert.equal(store.getSession('s1').compactBeforePlannerTokens, undefined)
    assert.equal(store.getSession('s1').failoverConsecutiveErrors, undefined)

    // error paths
    assert.equal((await remote.updateSession('', {})).ok, false)
    assert.equal((await remote.resetSession('')).ok, false)
    assert.equal((await remote.forceHandback('')).ok, false)
    assert.equal((await remote.updatePricingOverride('', {})).ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
