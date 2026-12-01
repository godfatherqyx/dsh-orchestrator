import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

/**
 * Render-smoke test for the Web client. Earlier test suites only exercised pure
 * src/ modules, so a `ReferenceError` thrown while rendering a tab (e.g. an
 * undeclared `storeState` in ControlPanel) shipped undetected. This harness
 * loads client.js with a minimal React/hook stub and renders the `main` panel
 * for every tab, which is enough to execute each component's render body.
 */

const CLIENT = await readFile(new URL('../client.js', import.meta.url), 'utf8')

function loadClientFactory() {
  let captured = null
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController: class { constructor() { this.signal = {} } abort() {} },
    document: {
      hidden: false,
      createElement: () => ({ setAttribute() {}, textContent: '', remove() {} }),
      head: { appendChild() {} },
      body: {},
      addEventListener() {}, removeEventListener() {},
    },
    window: {
      innerWidth: 1280, innerHeight: 800,
      __ModuleLoader__: { load(cfg) { captured = cfg } },
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(CLIENT, sandbox, { filename: 'client.js' })
  assert.ok(captured && typeof captured.factory === 'function', 'client.js must register a module loader factory')
  return captured.factory
}

function makeReact(forcedTab, seededStoreState = null) {
  const setter = () => {}
  const React = {
    Fragment: 'Fragment',
    useState(init) {
      const value = typeof init === 'function' ? init() : init
      // ControlPanel owns the `tab` state (useState('overview')). Force it so a
      // single render pass can exercise every tab's component tree.
      if (forcedTab && init === 'overview') return [forcedTab, setter]
      if (seededStoreState && value && typeof value === 'object' && value.loading === true && Array.isArray(value.sessions)) {
        return [seededStoreState, setter]
      }
      return [value, setter]
    },
    useEffect() { return undefined },
    useMemo(fn) { return fn() },
    useRef(init) { return { current: init } },
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.length <= 1 ? children[0] : children }
    },
  }
  const ReactDOM = { createPortal: (el) => el }
  const requireStub = (name) => (name === 'react' ? React : (name === 'react-dom' ? ReactDOM : {}))
  return { factoryArgs: requireStub }
}

function renderElement(el, depth = 0, textOut = null) {
  if (el == null || depth > 40) return
  if (typeof el === 'string' || typeof el === 'number') { if (textOut) textOut.push(String(el)); return }
  if (typeof el !== 'object') return
  if (Array.isArray(el)) { for (const x of el) renderElement(x, depth + 1, textOut); return }
  if (typeof el.type === 'function') {
    const out = el.type({ ...el.props, children: el.children })
    renderElement(out, depth + 1, textOut)
    return
  }
  renderElement(el.children, depth + 1, textOut)
}

function makeState() {
  const session = {
    sessionId: 'sess-render-smoke',
    enabled: true,
    phase: 'executing',
    planner: { provider: 'openai', model: 'gpt-x' },
    executor: { provider: 'workbuddy', model: 'hy4flash' },
    reviewer: { provider: 'openai', model: 'gpt-rev' },
    finalReview: 'off',
    reviewEverySteps: 0,
    enforceReadOnlyInPlan: true,
    compactBeforePlannerTokens: 120000,
    failoverConsecutiveErrors: 3,
    executorStepsSinceReview: 2,
    totalHandoffs: 1,
    completedTurns: 1,
    firstPassTurns: 1,
    autoFailoverCount: 0,
    updatedAt: Date.now(),
    historyCount: 1,
    history: [{ ts: Date.now(), type: 'handoff', fromModel: 'a', toModel: 'b', summary: 'plan' }],
    activePlan: '- do the thing',
    activePlanSummary: 'do the thing',
    verification: { status: 'unconfirmed', command: 'npm test', callId: null, detail: null },
    telemetry: {
      stepCount: 3,
      byRole: { planner: { stepCount: 1 }, executor: { stepCount: 1 }, reviewer: { stepCount: 1 } },
      byRoleModel: {
        planner: { 'openai/gpt-x': { key: 'openai/gpt-x', stepCount: 1, uncachedInput: 1000, cacheRead: 9000, cacheWrite: 0, output: 300, total: 10300, cacheHitRate: 0.9, efforts: ['medium'] } },
        executor: { 'workbuddy/hy4flash': { key: 'workbuddy/hy4flash', stepCount: 1, uncachedInput: 500, cacheRead: 9500, cacheWrite: 0, output: 400, total: 10400, cacheHitRate: 0.95, efforts: [] } },
        reviewer: { 'openai/gpt-rev': { key: 'openai/gpt-rev', stepCount: 1, uncachedInput: 800, cacheRead: 4200, cacheWrite: 0, output: 200, total: 5200, cacheHitRate: 0.84, efforts: ['high'] } },
      },
      executorOffloadRate: 0.5,
      cacheHitRate: 0.9,
    },
    savings: {
      actualUsd: 0.2,
      savedUsd: 0.1,
      savedPct: 0.3,
      switchTaxUsd: 0.01,
      byRole: { planner: 0.1, executor: 0.05, reviewer: 0.05 },
      byRoleModel: {
        planner: { 'openai/gpt-x': { usd: 0.1 } },
        executor: { 'workbuddy/hy4flash': { usd: 0.05 } },
        reviewer: { 'openai/gpt-rev': { usd: 0.05 } },
      },
      unpricedModels: ['unknown-vendor/mystic-model'],
    },
  }
  return {
    loading: false,
    error: null,
    telemetryError: 'Telemetry: simulated failure',
    catalog: {
      providers: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-x', name: 'GPT X', reasoningEfforts: [{ id: 'high' }], contextWindow: 128000, inputModalities: ['text'] }] }],
      failures: [],
      suggestedPair: { planner: { provider: 'openai', model: 'gpt-x' }, executor: { provider: 'workbuddy', model: 'hy4flash' } },
      pricingOverrides: {}, officialPricing: {}, providerModelPricing: {},
    },
    global: { defaultEnabled: true, planner: session.planner, executor: session.executor, reviewer: session.reviewer, reviewEverySteps: 0, finalReview: 'off', compactBeforePlannerTokens: 120000, failoverConsecutiveErrors: 3, requireUserApproval: false, enforceReadOnlyInPlan: true, blockShellInPlan: false, maxHandoffsPerTurn: 20 },
    sessions: [session],
    impact: {
      sessionCount: 1, pricedSessionCount: 1,
      summary: session.telemetry,
      overallHitRate: 0.9, sameModelSteadyHitRate: 0.95, executorSteadyHitRate: 0.96,
      switchCount: 1, switchHitRate: 0, switchUncachedTokens: 42000, switchTaxUsd: 0.01,
      completedTurns: 1, firstPassTurns: 1, firstPassRate: 1, autoFailoverCount: 0,
      lowFirstPassWarning: false, stepOffloadRate: 0.5,
      actualUsd: 0.2, actualByRole: { planner: 0.1, executor: 0.05, reviewer: 0.05 },
      actualByRoleModel: session.savings.byRoleModel,
      plannerOnlyUsd: 0.3, savedUsd: 0.1, savedPct: 0.33,
      unpricedModels: ['unknown-vendor/mystic-model'],
    },
    sessionSnapshots: {},
    telemetryDetails: {},
    flash: null,
  }
}

test('client.js renders all four tabs with populated state without throwing', () => {
  const factory = loadClientFactory()
  for (const tab of ['overview', 'impact', 'sessions', 'models']) {
    const state = makeState()
    const { factoryArgs } = makeReact(tab, state)
    const mod = factory(factoryArgs)
    const registrations = []
    const ctx = {
      effect: () => () => {},
      locale: { register() {}, bind: () => (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) },
      slots: {
        inject(_name, fn) { fn() },
        register(opts, Component) { registrations.push({ opts, Component }) },
      },
      layout: { selectPanel() {} },
      connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
      get: () => undefined,
    }
    assert.doesNotThrow(() => mod.apply(ctx), `apply() must not throw for tab ${tab}`)
    const main = registrations.find((r) => r.opts.name === 'main')
    assert.ok(main && typeof main.Component === 'function', 'main panel component must be registered')
    const text = []
    assert.doesNotThrow(() => renderElement(main.Component(), 0, text), `rendering tab "${tab}" must not throw`)
    const joined = text.join(' ')
    if (tab === 'overview') assert.match(joined, /reviewer\.offHint/)
    if (tab === 'impact') {
      assert.match(joined, /impact\.unpricedWarn/)
      assert.match(joined, /impact\.disclaimer/)
      assert.match(joined, /openai\/gpt-x/)
      assert.match(joined, /openai\/gpt-rev/)
    }
    if (tab === 'sessions') {
      assert.match(joined, /sessions\.telemetryError/)
      assert.match(joined, /sessions\.verifyEvidence/)
      assert.match(joined, /mode\.direct/)
      assert.match(joined, /sess-render-smoke/)
      assert.match(joined, /workbuddy\/hy4flash/)
    }
    if (tab === 'models') assert.match(joined, /GPT X/)
  }
})

test('DebouncedNumberInput ignores empty draft and unchanged blur', () => {
  assert.match(CLIENT, /if\s*\(draft\.trim\(\)\s*===\s*''\)\s*return/)
  assert.match(CLIENT, /if\s*\(Number\.isFinite\(n\)\s*&&\s*n\s*!==\s*Number\(value\)\)/)
})

test('client.js has no undeclared cross-component identifier (storeState)', () => {
  // The v0.3.1 regression: ControlPanel referenced `storeState`, which only
  // existed inside SessionsTab. Keep this explicit guard alongside the render test.
  assert.ok(!/\bstoreState\b/.test(CLIENT), 'client.js must not use the removed storeState variable')
  assert.ok(/\bsnap\.telemetryError\b/.test(CLIENT), 'ControlPanel must read telemetryError from its own snap')
})

test('client inject contract: factory services and manifest packages are both declared', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const manifestInject = pkg.dsh?.client?.inject || []
  assert.ok(manifestInject.includes('@deepseek-ai/dsh-client-locale'), 'locale client package must be declared')
  assert.ok(manifestInject.includes('@deepseek-ai/dsh-client-ui-layout'), 'layout client package must be declared')
  const m = /inject:\s*\[([^\]]+)\]/.exec(CLIENT)
  assert.ok(m, 'client factory must declare its service inject')
  const services = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
  for (const service of ['slots', 'locale', 'layout', 'connection']) {
    assert.ok(services.includes(service), `factory inject must include ${service}`)
  }
  // The two layers are intentionally different; keep an explicit comment.
  assert.ok(/different layer than[\s\S]*?dsh\.client\.inject/.test(CLIENT),
    'client.js must explain why factory inject and package.json inject differ')
})
