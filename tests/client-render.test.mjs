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

function loadClientFactory(timers = {}) {
  let captured = null
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    ...timers,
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
  let frame = null
  const React = {
    Fragment: 'Fragment',
    useState(init) {
      if (frame) {
        const { slots } = frame
        const i = frame.index++
        if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
        return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
      }
      const value = typeof init === 'function' ? init() : init
      // ControlPanel owns the `tab` state (useState('overview')). Force it so a
      // single render pass can exercise every tab's component tree.
      if (forcedTab && init === 'overview') return [forcedTab, setter]
      if (seededStoreState && value && typeof value === 'object' && value.loading === true && Array.isArray(value.sessions)) {
        return [seededStoreState, setter]
      }
      return [value, setter]
    },
    useEffect(fn) { frame?.effects?.push(fn) },
    useMemo(fn) { return fn() },
    useRef(init) { return { current: init } },
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.length <= 1 ? children[0] : children }
    },
  }
  const ReactDOM = { createPortal: (el) => el }
  const requireStub = (name) => (name === 'react' ? React : (name === 'react-dom' ? ReactDOM : {}))
  // Only the mounted element retains hooks. Children and the header stay independent.
  function renderWithHooks(el, slots, effects) {
    frame = { slots, effects, index: 0 }
    try { return el.type(el.props) } finally { frame = null }
  }
  return { factoryArgs: requireStub, renderWithHooks }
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
      switchTaxUsd: 2.5,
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
      switchCount: 1, switchHitRate: 0, switchUncachedTokens: 42000, switchTaxUsd: 2.5,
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
  if (tab === 'overview') {
    assert.match(joined, /reviewer\.offHint/)
    assert.match(joined, /fallbackExecutor/)
  }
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

test('client.js registers and renders per-session right sidebar pane and header utility button', async (t) => {
  const factory = loadClientFactory({ setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {} })
  const state = makeState()
  const session = state.sessions[0]
  session.executor = { provider: 'workbuddy', model: 'hy4flash', reasoningEffort: 'high' }
  session.lastExecutorError = { ts: Date.now(), model: 'workbuddy/hy4flash', message: '429 rate limited' }
  session.lastBilledInput = 240000
  session.modifiedFiles = ['src/app.js']
  session.outOfBoundsFiles = ['src/app.js']
  session.missedTargetFiles = ['src/missing.js']
  session.touchedTestFiles = ['tests/app.test.mjs']
  session.undeclaredTestFiles = ['tests/app.test.mjs']
  session.suggestedVerifyCommand = { command: 'npm test', source: 'package.json' }
  session.stallRisk = { stalled: true, reason: '2 rework rounds in current turn' }
  session.budgetStatus = { hasBudget: true, budgetUsd: 5, actualUsd: 4.5, usdPct: 0.9, warning: true, exceeded: false, reason: 'USD budget at 90%' }
  session.contextHealth = {
    billedInput: 240000,
    plannerWarm: false,
    plannerAgeSec: 420,
    cooled: true,
    coolingIdleSec: 420,
    suggestSlimOnCooling: true,
    tierCliffTokens: 272000,
    approachingCliff: true,
    recommendSlim: true,
    canCompact: true,
    autoIsolatedActive: true,
  }
  state.impact.orchestrationTaxUsd = 2.7
  state.impact.costPerPassedTurn = 0.2
  state.impact.pairTrackRecords = [{
    pairKey: 'openai/gpt-x -> workbuddy/hy4flash',
    sessionCount: 2,
    completedTurns: 4,
    firstPassRate: 0.75,
    avgCacheHitRate: 0.91,
    avgExecutorStepMs: 2100,
    totalSavedUsd: 1.5,
    sampleSufficient: true,
  }]
  session.workers = [{
    workerId: 'w-1',
    summary: 'Wave 1 UI',
    executor: 'workbuddy/hy4flash',
    status: 'running',
    steps: 3,
    toolCalls: 4,
    modifiedFiles: ['src/app.js'],
    outOfBoundsFiles: ['src/app.js'],
    verifyStatus: 'not-observed',
  }]
  state.hostCapabilities = { compaction: false, subagents: true, spawnProvider: true }
  state.global.executor = session.executor
  state.sessionSnapshots[session.sessionId] = {
    effective: { ...state.global, enabled: true, executionMode: 'auto' },
    session,
  }
  state.telemetryDetails[session.sessionId] = {
    sessionId: session.sessionId,
    summary: session.telemetry,
    savings: { ...session.savings, plannerOnlyUsd: 0.3 },
    steps: session.telemetry.steps || [
      { turn: 1, step: 1, role: 'planner', provider: 'openai', model: 'gpt-x', billedInput: 1000, cacheRead: 900, cacheHitRate: 0.9, output: 100 },
    ],
  }
  const { factoryArgs, renderWithHooks } = makeReact()
  const mod = factory(factoryArgs)

  const tabDefs = []
  const rightRegs = []
  const opened = []
  const compacted = []
  const ctx = {
    effect: (fn) => (typeof fn === 'function' ? fn() : () => {}),
    locale: { register() {}, bind: () => (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) },
    slots: {
      inject(_name, fn) { fn() },
      register() { return () => {} },
    },
    layout: { selectPanel() {} },
    connection: {
      rpc: {
        call: async (_ns, method, { args }) => {
          if (method === 'orchestrator/getCatalog') return { ok: true, value: state.catalog }
          if (method === 'orchestrator/getState') {
            return { ok: true, value: { ...state.sessionSnapshots[args.sessionId], hostCapabilities: state.hostCapabilities } }
          }
          if (method === 'orchestrator/getTelemetry') {
            return { ok: true, value: { session: state.telemetryDetails[args.sessionId] } }
          }
          if (method === 'orchestrator/compactSession') {
            compacted.push(args.sessionId)
            return { ok: true, value: { ok: true, compacted: true, ...state.sessionSnapshots[args.sessionId] } }
          }
          if (method === 'orchestrator/updateSession') {
            return { ok: true, value: { ok: true, preSwitchCompacted: true, effective: session, session } }
          }
          if (method === 'orchestrator/generateBrief') {
            return { ok: true, value: { ok: true, brief: '# Clean-Slate Handoff Brief' } }
          }
          if (method === 'orchestrator/exportReport') {
            return { ok: true, value: { ok: true, filename: 'report.csv', mimeType: 'text/csv', content: 'a,b' } }
          }
          return { ok: true, value: {} }
        },
      },
    },
    get: () => undefined,
    inject(deps, fn) {
      if (!Array.isArray(deps) || !deps.includes('sidebarRight')) return
      fn({
        effect: (ef) => (typeof ef === 'function' ? ef() : () => {}),
        sidebarRight: {
          openTabIn: (sid, kind) => opened.push({ sid, kind }),
          openTab: (kind) => opened.push({ kind }),
        },
        sidebarRightTabs: {
          register: (def) => { tabDefs.push(def); return () => {} },
        },
        slots: {
          inject(_name, rfn) { rfn() },
          register(opts, Component) { rightRegs.push({ opts, Component }); return () => {} },
        },
      })
    },
  }

  assert.doesNotThrow(() => mod.apply(ctx))
  assert.equal(tabDefs.length, 1)
  assert.equal(tabDefs[0].id, 'dsh-orchestrator')
  assert.equal(tabDefs[0].kind, 'orchestrator')
  assert.equal(tabDefs[0].priority, 'extension')
  assert.ok(Array.isArray(tabDefs[0].guide) && tabDefs[0].guide.length === 1)
  assert.doesNotThrow(() => renderElement(tabDefs[0].guide[0].icon({ size: 22, className: 'x' }), 0, []))

  const paneReg = rightRegs.find((r) => r.opts.name === 'sidebar.right.pane.tab' && r.opts.key === 'dsh-orchestrator')
  const hdrReg = rightRegs.find((r) => r.opts.name === 'conversation.session.header.utilities' && r.opts.id === 'dsh-orchestrator')
  assert.ok(paneReg, 'sidebar.right.pane.tab must be registered')
  assert.ok(hdrReg, 'conversation.session.header.utilities must be registered')

  // Prime a real cached success; neither the first render nor the pending mount
  // refresh may expose controls from that older response.
  const pane = paneReg.Component({ sessionId: session.sessionId })
  const { store, sessionId } = pane.props
  await store.refresh(sessionId)
  const cached = store.getState().sessionFetchStates[sessionId]
  assert.equal(cached.status, 'ok')
  const slots = []
  const renderPane = (effects) => renderWithHooks(pane, slots, effects)
  const effects = []
  const beforeMount = []
  renderElement(renderPane(effects), 0, beforeMount)
  const controls = /mode\.direct|workers\.stop|slim\.btn|brief\.btn/
  assert.doesNotMatch(beforeMount.join(' '), controls)
  for (const effect of effects) {
    const cleanup = effect()
    if (cleanup) t.after(cleanup)
  }
  const mountSeq = store.getSessionRefreshSeq(sessionId)
  assert.ok(mountSeq > cached.seq)
  const pending = []
  renderElement(renderPane(), 0, pending)
  assert.doesNotMatch(pending.join(' '), controls)

  await new Promise(setImmediate) // Drain the in-memory state and telemetry RPCs.
  const fresh = store.getState().sessionFetchStates[sessionId]
  assert.equal(fresh.seq, mountSeq)
  assert.equal(fresh.status, 'ok')
  const paneText = []
  assert.doesNotThrow(() => renderElement(renderPane(), 0, paneText))
  const paneJoined = paneText.join(' ')
  assert.match(paneJoined, /mode\.direct/)
  assert.match(paneJoined, /sidepane\.execError/)
  assert.match(paneJoined, /sidepane\.switchTaxWarn/)
  assert.match(paneJoined, /workers\.title/)
  assert.match(paneJoined, /workers\.stop/)
  assert.match(paneJoined, /workers\.outOfBounds/)
  assert.match(paneJoined, /audit\.testIntegrity/)
  assert.match(paneJoined, /audit\.missedTargets/)
  assert.match(paneJoined, /budget\.warn/)
  assert.match(paneJoined, /brief\.btn/)
  assert.match(paneJoined, /impact\.disclaimer/)
  assert.match(paneJoined, /openai\/gpt-x/)
  assert.match(paneJoined, /sessions\.verifyEvidence/)
  assert.match(paneJoined, /sessions\.timelineTitle/)

  function findFirstButton(el) {
    if (!el || typeof el !== 'object') return null
    if (el.type === 'button') return el
    if (typeof el.type === 'function') return findFirstButton(el.type(el.props || {}))
    if (Array.isArray(el)) {
      for (const x of el) { const hit = findFirstButton(x); if (hit) return hit }
      return null
    }
    return findFirstButton(el.props?.children)
  }
  const hdrTree = hdrReg.Component({ sessionId: session.sessionId })
  assert.doesNotThrow(() => renderElement(hdrTree, 0, []))
  const btn = findFirstButton(hdrTree)
  assert.ok(btn && typeof btn.props.onClick === 'function')
  btn.props.onClick()
  assert.deepEqual(opened, [{ sid: session.sessionId, kind: 'orchestrator' }])

  // Verify SessionSidePane Slim History button invokes compactSession without ReferenceError: t is not defined
  function findButtonByText(el, needle) {
    if (!el || typeof el !== 'object') return null
    if (el.type === 'button') {
      const txt = []
      renderElement(el.children, 0, txt)
      if (txt.join(' ').includes(needle)) return el
    }
    if (typeof el.type === 'function') return findButtonByText(el.type({ ...(el.props || {}), children: el.children }), needle)
    if (Array.isArray(el)) {
      for (const x of el) { const hit = findButtonByText(x, needle); if (hit) return hit }
      return null
    }
    return findButtonByText(el.children, needle)
  }
  const slimBtn = findButtonByText(renderPane(), 'slim.btn')
  assert.ok(slimBtn && typeof slimBtn.props.onClick === 'function', 'SessionSidePane must render slim.btn when recommendSlim is true')
  await slimBtn.props.onClick()
  await new Promise(setImmediate)
  assert.deepEqual(compacted, [sessionId])
  assert.equal(store.getState().error, null)
  const briefBtn = findButtonByText(renderPane(), 'brief.btn')
  assert.ok(briefBtn && typeof briefBtn.props.onClick === 'function', 'SessionSidePane must render brief.btn')
  await briefBtn.props.onClick()
})
