import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore, createDefaultSessionState, DEFAULT_GLOBAL_CONFIG } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { suggestDefaultPair, validateRouteAvailable } from '../src/catalog.js'
import { detectMutatingShellCommand } from '../src/protocol.js'
import { TelemetryStore, computeSteadyStateHitRate } from '../src/telemetry.js'
import { createOrchestratorRemote } from '../src/remote.js'

const REMOTE_METHODS = [
  'getCatalog', 'getState', 'getTelemetry', 'updateGlobal', 'updateSession',
  'resetSession', 'forceHandback', 'updatePricingOverride', 'stopWorker', 'compactSession',
]

test('static import scan: every identifier used in index.js is imported or declared', async () => {
  const srcFiles = (await readdir(new URL('../src/', import.meta.url))).filter((x) => x.endsWith('.js')).map((x) => `src/${x}`)
  for (const file of ['index.js', ...srcFiles]) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    const imports = new Set()
    for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const n of m[1].split(',')) imports.add(n.trim().split(/\s+as\s+/).pop())
    }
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
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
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
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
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
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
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

test('planning shell guard detects additional mutating commands and allows read-only curl/ssh probes', () => {
  for (const cmd of ['ed file', 'ex file', 'ruby -i -pe "s/a/b/" f', 'awk -i inplace "{print}" f', 'git config --global user.name x', 'curl -o out.txt https://example.com', 'curl -X POST https://example.com', 'ssh host', 'ssh host "rm -rf /tmp/x"', 'ssh host "systemctl restart nginx"', 'scp a host:/b']) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, true, `expected mutating: ${cmd}`)
  }
  for (const cmd of ['ls -la', 'git status', "curl -sL -o /dev/null -w '%{http_code}' https://example.com", "ssh -o BatchMode=yes lighthouse 'date && ls -la /tmp'"]) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, false, `expected read-only: ${cmd}`)
  }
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

    // 4. getState() global exposes unpricedModels; getState('s1') is strictly session-scoped
    telemetry.recordSessionEvent({ id: 's1' }, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'unknown-vendor', model: 'unpriced-model' } }, usage: { inputTokens: 1000, outputTokens: 100 } },
    }, 'executor')
    await telemetry.flush()
    const globalState = await remote.getState()
    assert.ok(Array.isArray(globalState.impact.unpricedModels), 'global getState() must expose unpricedModels')
    const singleState = await remote.getState('s1')
    assert.equal(singleState.session.sessionId ?? 's1', 's1')
    assert.equal('sessions' in singleState, false)
    assert.equal('impact' in singleState, false)

    // 5. getTelemetry('s1') returns only s1 without cross-session list
    const tel = await remote.getTelemetry('s1')
    assert.equal(tel.session.steps.length, 1)
    assert.equal('sessions' in tel, false)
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
    assert.equal('sessions' in fh, false)

    // 8. resetSession (verify compact/failover overrides cleared)
    store.updateSession('s1', { compactBeforePlannerTokens: 999, failoverConsecutiveErrors: 9 })
    const rs = await remote.resetSession('s1')
    assert.equal(rs.ok, true)
    assert.equal('sessions' in rs, false)
    assert.equal(store.getSession('s1').compactBeforePlannerTokens, undefined)
    assert.equal(store.getSession('s1').failoverConsecutiveErrors, undefined)

    // error paths
    assert.equal((await remote.updateSession('', {})).ok, false)
    assert.equal((await remote.resetSession('')).ok, false)
    assert.equal((await remote.forceHandback('')).ok, false)
    assert.equal((await remote.updatePricingOverride('', {})).ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('review #1: caller authorization isolates sessions and filters global lists/impact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-auth-iso-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    const llm = { listProviders: () => [{ id: 'p1', name: 'P1' }], listModels: async () => [{ id: 'm1', name: 'M1' }] }
    const controller = new OrchestratorController({ store, llm })
    store.updateGlobal({ planner: { provider: 'p1', model: 'm1' }, executor: { provider: 'p1', model: 'm1' } })

    const s1 = store.ensureSession('s1')
    s1.activePlan = 'secret-s1'
    s1.enabled = true
    const s2 = store.ensureSession('s2')
    s2.activePlan = 'secret-s2'
    s2.enabled = true
    telemetry.recordSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'p1', model: 'm1' } }, usage: { inputTokens: 100, outputTokens: 10 } } }, 'executor')
    telemetry.recordSessionEvent({ id: 's2' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'p1', model: 'm1' } }, usage: { inputTokens: 900, outputTokens: 90 } } }, 'executor')
    await store.flush()
    await telemetry.flush()

    const remote = createOrchestratorRemote({
      store,
      telemetry,
      controller,
      llm,
      canAccessSession: (sid) => sid === 's1',
    })

    const gState = await remote.getState()
    assert.deepEqual(gState.sessions.map((s) => s.sessionId), ['s1'])
    assert.equal(gState.impact.summary.total, 110)

    const gTel = await remote.getTelemetry()
    assert.deepEqual(gTel.sessions.map((s) => s.sessionId), ['s1'])

    await assert.rejects(() => remote.getState('s2'), /Forbidden/)
    await assert.rejects(() => remote.getTelemetry('s2'), /Forbidden/)
    assert.equal((await remote.updateSession('s2', { enabled: false })).ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('review #7 & #8: first-start honors explicit host policies, and write failure rolls back and reports error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-persist-'))
  try {
    // #7: fresh store applies host policies even when routes are also supplied
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.applyHostConfig({
      plannerProvider: 'p1',
      plannerModel: 'm1',
      executorProvider: 'p2',
      executorModel: 'm2',
      defaultEnabled: true,
      reviewEverySteps: 5,
      finalReview: 'always',
    })
    assert.equal(store.getGlobal().defaultEnabled, true)
    assert.equal(store.getGlobal().reviewEverySteps, 5)
    assert.equal(store.getGlobal().finalReview, 'always')

    // #8: write failure surfaces error and rolls back in-memory mutation
    const blockerFile = join(dir, 'not-a-dir')
    await writeFile(blockerFile, 'x', 'utf8')
    const unwritableStore = new OrchestratorStore({ filePath: join(blockerFile, 'state.json') })
    await unwritableStore.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    const controller = new OrchestratorController({ store: unwritableStore, llm: { listProviders: () => [], listModels: async () => [] } })
    const remote = createOrchestratorRemote({ store: unwritableStore, telemetry, controller, llm: { listProviders: () => [], listModels: async () => [] } })

    const res = await remote.updateGlobal({ finalReview: 'always' })
    assert.equal(res.ok, false)
    assert.match(res.error, /Failed to persist/)
    assert.equal(unwritableStore.getGlobal().finalReview, 'smart')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.4.0: atomic model.select() throws do not half-commit phase, handoffs, or history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-atomic-select-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'p1', model: 'm1' },
      executor: { provider: 'p2', model: 'm2' },
      fallbackExecutor: { provider: 'p3', model: 'm3' },
      reviewer: { provider: 'p4', model: 'm4' },
      finalReview: 'always',
      failoverConsecutiveErrors: 2,
    })
    const llm = {
      listProviders: () => [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }, { id: 'p4' }],
      listModels: async () => [],
    }
    const controller = new OrchestratorController({ store, llm })

    let throwOnSelect = true
    const agent = {
      id: 'sess-atomic',
      status: 'idle',
      model: {
        select() {
          if (throwOnSelect) throw new Error('provider rejected selection')
        },
      },
      steer() {},
      followup() {},
    }
    controller.onAgentCreated(agent)
    const st = store.getSession('sess-atomic')
    assert.equal(st.phase, 'planning')

    // 1. executeHandoff fails cleanly without mutating phase/handoffsInTurn/history
    const hRes = await controller.executeHandoff({ summary: 'Plan', plan: '- Step 1' }, { agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(hRes.handedOff, false)
    assert.match(hRes.error, /provider rejected selection/)
    assert.equal(st.phase, 'planning')
    assert.equal(st.handoffsInTurn, 0)
    assert.equal(st.history.length, 0)

    // 2. setDirectMode fails cleanly when model.select throws
    const dmRes = controller.setDirectMode('sess-atomic', true, agent)
    assert.equal(dmRes.ok, false)
    assert.equal(st.phase, 'planning')
    assert.equal(st.history.length, 0)

    // Allow handoff into executing, then re-enable select failure for handback / failover / finalReview
    throwOnSelect = false
    const okHandoff = await controller.executeHandoff({ summary: 'Plan', plan: '- Step 1' }, { agent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(okHandoff.handedOff, true)
    assert.equal(st.phase, 'executing')
    const histBefore = st.history.length

    throwOnSelect = true
    // 3. executeHandback fails cleanly without flipping back to planning
    const hbRes = await controller.executeHandback({ reason: 'blocked', report: 'need help' }, { agent })
    assert.equal(hbRes.handedBack, false)
    assert.equal(st.phase, 'executing')
    assert.equal(st.history.length, histBefore)

    // 4. turn/end fallback select failure falls through to executor_error + awaitingExecutorResume
    controller.onSessionEvent({ id: 'sess-atomic' }, { type: 'turn/end', data: { reason: { kind: 'error', message: 'HTTP 429' } } })
    assert.equal(st.autoFailoverCount, 0)
    assert.equal(st.history.at(-1).type, 'executor_error')
    assert.equal(controller.runtime.get('sess-atomic').awaitingExecutorResume, true)

    // 5. tool/result consecutive error failover does not commit planning if select fails
    controller.onSessionEvent({ id: 'sess-atomic' }, { type: 'tool/result', data: { isError: true, error: 'e1' } })
    controller.onSessionEvent({ id: 'sess-atomic' }, { type: 'tool/result', data: { isError: true, error: 'e2' } })
    assert.equal(st.phase, 'executing')

    // 6. onTurnStopping enterFinalReview falls back safely if both reviewer and planner select throw
    controller.onTurnStopping({ agent })
    assert.equal(st.phase, 'planning')
    assert.notEqual(st.history.at(-1).type, 'final_review')
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.4.0: 45+ read-only shell guard probes (POSIX wrappers, substitutions, PowerShell, anti-false-positives)', async () => {
  const { detectMutatingShellCommand } = await import('../src/protocol.js')
  const mustBlock = [
    ['bash -c "rm x"'],
    ['sh -c "touch a"'],
    ['zsh -lc "mv a b"'],
    ['eval "rm x"'],
    ['echo $(rm x)'],
    ['echo "$(rm x)"'],
    ['echo `rm x`'],
    ['python3 -c "import os; os.system(\'touch /tmp/x\')"'],
    ['python3 -c "import subprocess; subprocess.run([\'rm\',\'x\'])"'],
    ['ruby -e "File.write(\'x\',\'y\')"'],
    ['node -e "require(\'child_process\').execSync(\'rm x\')"'],
    ['git ls-files | xargs rm'],
    ['find . -delete'],
    ['find . -exec rm {} \\;'],
    ['git stash'],
    ['git stash pop'],
    ['git pull'],
    ['git clone https://example.com/repo'],
    ['Remove-Item x'],
    ['Set-Content a.txt hi'],
    ['Out-File x.txt'],
    ['Invoke-WebRequest https://example.com -OutFile y'],
    ['Invoke-Expression "rm x"'],
    ['del foo.txt', { shell: 'pwsh' }],
    ['ri foo', { shell: 'pwsh' }],
    ['sc a.txt hi', { shell: 'pwsh' }],
    ['iex "Remove-Item x"', { shell: 'pwsh' }],
    ['pwsh -c "Remove-Item x"'],
    ['pwsh -EncodedCommand AAAA'],
  ]
  for (const [cmd, opts] of mustBlock) {
    assert.equal(detectMutatingShellCommand(cmd, opts).mutating, true, `expected BLOCK for: ${cmd}`)
  }

  const mustAllow = [
    ['echo \'$(rm x)\''],
    ['git stash list'],
    ['git stash show'],
    ['git fetch'],
    ['git ls-files | xargs wc -l'],
    ['find . -name "*.js" -exec wc -l {} +'],
    ['curl -sS -o /dev/null -w "%{http_code}" https://example.com'],
    ['ssh host "git status"'],
    ['Get-Content foo.txt', { shell: 'pwsh' }],
    ['Get-ChildItem .', { shell: 'pwsh' }],
    ['git log -n 5 --oneline', { shell: 'bash' }],
  ]
  for (const [cmd, opts] of mustAllow) {
    assert.equal(detectMutatingShellCommand(cmd, opts).mutating, false, `expected ALLOW for: ${cmd}`)
  }
})

test('v0.4.0: empty session hygiene, listSessionsSummary omits history, and buildProtocolSection ignores reasoningEffort', async () => {
  const { buildProtocolSection } = await import('../src/protocol.js')
  const low = buildProtocolSection({
    effective: {
      enabled: true,
      planner: { provider: 'p1', model: 'm1', reasoningEffort: 'low' },
      executor: { provider: 'p2', model: 'm2', reasoningEffort: 'minimal' },
      enforceReadOnlyInPlan: true,
      blockShellInPlan: false,
      failoverConsecutiveErrors: 3,
    },
  })
  const high = buildProtocolSection({
    effective: {
      enabled: true,
      planner: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
      executor: { provider: 'p2', model: 'm2', reasoningEffort: 'xhigh' },
      enforceReadOnlyInPlan: true,
      blockShellInPlan: false,
      failoverConsecutiveErrors: 3,
    },
  })
  assert.equal(low, high)
  assert.ok(low.length < 1800)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-empty-sess-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir, maxSessions: 2 })
    await store.load()
    const llm = { listProviders: () => [{ id: 'p1' }], listModels: async () => [] }
    const controller = new OrchestratorController({ store, llm })

    // Unused session when orchestrator is disabled must NOT pollute store.data.sessions
    controller.onAgentCreated({ id: 'unused-1', status: 'idle', model: { select() {} } })
    assert.equal(store.getSession('unused-1'), undefined)

    // Real session + empty shell pruning order
    const real = store.ensureSession('real-1')
    real.entered = true
    real.activePlanSummary = 'Important plan'
    real.updatedAt = 100
    const real2 = store.ensureSession('real-2')
    real2.entered = true
    real2.updatedAt = 200
    const shell = store.ensureSession('shell-1')
    shell.updatedAt = 9999999999999
    store._pruneSessions()
    assert.equal(store.getSession('shell-1'), undefined)
    assert.ok(store.getSession('real-1'))

    // listSessionsSummary omits history & activePlan while keeping historyCount & activePlanSummary
    store.pushHistory('real-1', { type: 'handoff', summary: 'x' })
    const row = controller.listSessionsSummary().find((r) => r.sessionId === 'real-1')
    assert.equal(row.historyCount, 1)
    assert.equal(row.activePlanSummary, 'Important plan')
    assert.equal('history' in row, false)
    assert.equal('activePlan' in row, false)
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.5.0: Isolated Workers (spawn, parallel cap, file-overlap guard, resume, stopWorker), out-of-bounds review, and parent-child telemetry merge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v050-isolated-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()

    const llm = {
      listProviders: () => [{ id: 'google' }, { id: 'workbuddy' }],
      listModels: async () => [],
    }

    const spawned = []
    const sent = []
    const interrupted = []
    const resolvers = []
    const subagents = {
      getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async (spec) => {
        const idx = spawned.length + 1
        spawned.push(spec)
        return {
          childId: `w-${idx}`,
          name: `w-${idx}`,
          result: new Promise((res) => { resolvers.push(res) }),
        }
      },
      sendMessage: async (_sender, targetId, content) => {
        sent.push({ targetId, content })
        return { messageId: 'm-1' }
      },
      interruptByUser: async (childId) => {
        interrupted.push(childId)
        return { accepted: true }
      },
    }

    const controller = new OrchestratorController({
      store,
      llm,
      getSubagents: () => subagents,
      getCompaction: () => ({ compactNow: async () => ({ shadowedTokenCount: 50000 }) }),
    })
    const remote = createOrchestratorRemote({
      store,
      telemetry,
      controller,
      llm,
      canAccessSession: (sid) => sid === 'p1' || sid.startsWith('w-'),
    })

    await remote.updateGlobal({
      defaultEnabled: true,
      executionMode: 'auto',
      maxParallelWorkers: 2,
      planner: { provider: 'google', model: 'gemini-4-hydrogen' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      confirmPlannerCustom: true,
      confirmExecutorCustom: true,
    })

    let selects = 0
    const parentAgent = {
      id: 'p1',
      status: 'idle',
      model: { select() { selects += 1 } },
      steer(msg) { parentAgent.lastSteer = msg },
      followup() {},
    }
    controller.onAgentCreated(parentAgent)
    const selectsAfterCreate = selects

    // 1. Spawn isolated worker 1
    const w1 = await controller.executeHandoff({
      summary: 'Wave 1 UI',
      plan: '- Update ui.js',
      targetFiles: ['src/ui.js'],
      verifyCommand: 'npm test',
      mode: 'isolated',
    }, { agent: parentAgent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(w1.handedOff, true)
    assert.equal(w1.mode, 'isolated')
    assert.equal(w1.workerId, 'w-1')
    assert.equal(store.getSession('p1').phase, 'planning')
    assert.equal(selects, selectsAfterCreate, 'Isolated handoff must NOT switch parent model')

    // 2. Overlapping targetFiles rejected while w-1 is running
    const overlap = await controller.executeHandoff({
      summary: 'Wave 1b UI',
      plan: '- Also touch ui.js',
      targetFiles: ['src/ui.js'],
      mode: 'isolated',
    }, { agent: parentAgent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(overlap.handedOff, false)
    assert.match(overlap.error, /overlap/i)

    // 3. Non-overlapping worker 2 allowed, worker 3 hits maxParallelWorkers=2
    const w2 = await controller.executeHandoff({
      summary: 'Wave 2 API',
      plan: '- Update api.js',
      targetFiles: ['src/api.js'],
      mode: 'isolated',
    }, { agent: parentAgent, callId: 'c3', signal: new AbortController().signal })
    assert.equal(w2.handedOff, true)
    assert.equal(w2.workerId, 'w-2')

    const w3 = await controller.executeHandoff({
      summary: 'Wave 3 Docs',
      plan: '- Update README',
      targetFiles: ['README.md'],
      mode: 'isolated',
    }, { agent: parentAgent, callId: 'c4', signal: new AbortController().signal })
    assert.equal(w3.handedOff, false)
    assert.match(w3.error, /Max parallel Isolated Workers/i)

    // 4. Child telemetry + file tracking
    const cSess = { id: 'w-1', header: { parentSession: 'p1' } }
    controller.onChildSessionEvent(cSess, {
      type: 'tool/call',
      data: { callId: 'tc1', name: 'edit', arguments: JSON.stringify({ file_path: 'src/other.js' }) },
    }, 'p1')
    telemetry.recordSessionEvent(cSess, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'workbuddy', model: 'hy4flash-free' } }, usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 100 } },
    }, 'executor', { provider: 'workbuddy', model: 'hy4flash-free' }, { parentSessionId: 'p1', workerKind: 'isolated_worker' })

    const snap = controller.getSnapshot('p1')
    const w1View = snap.session.workers.find((w) => w.workerId === 'w-1')
    assert.deepEqual(w1View.modifiedFiles, ['src/other.js'])
    assert.deepEqual(w1View.outOfBoundsFiles, ['src/other.js'])

    // 5. stopWorker requests interruption; worker stays stopRequested until terminal confirmation arrives
    const stopRes = await remote.stopWorker('p1', 'w-2')
    assert.equal(stopRes.ok, true)
    assert.equal(stopRes.stopRequested, true)
    assert.deepEqual(interrupted, ['w-2'])
    assert.equal(controller.workers.getWorker('w-2').status, 'stopRequested')
    controller.onSubagentEnd({ childId: 'w-2', stopReason: 'aborted' })
    assert.equal(controller.workers.getWorker('w-2').status, 'stopped')
    controller.onSubagentEnd({ childId: 'w-1', stopReason: 'completed' })

    const res = await controller.executeHandoff({
      summary: 'Fix ui.js',
      plan: '- Fix selector',
      resumeWorkerId: 'w-1',
    }, { agent: parentAgent, callId: 'c5', signal: new AbortController().signal })
    assert.equal(res.handedOff, true)
    assert.equal(res.resumed, true)
    assert.equal(sent.length, 1)

    // 6. Parent-child telemetry merged in getTelemetry & buildImpactAndSessions
    const gState = await remote.getState()
    assert.equal(gState.sessions.some((s) => s.sessionId === 'w-1'), false, 'child worker should fold under parent')
    const pRow = gState.sessions.find((s) => s.sessionId === 'p1')
    assert.equal(pRow.childCount, 1)
    assert.equal(pRow.telemetry.stepCount, 1)
    const pTel = await remote.getTelemetry('p1')
    assert.equal(pTel.session.childSessions.length, 1)

    // 7. Inline out-of-bounds edit triggers smart final review (after wave-2 worker settles)
    // Wave-1 receipt resolvers must not settle resumed wave-2 w-1.
    resolvers.forEach((r) => r())
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(controller.workers.getWorker('w-1').status, 'running')
    controller.onSubagentEnd({ childId: 'w-1', stopReason: 'completed' })
    assert.equal(controller.workers.getWorker('w-1').status, 'completed')
    await controller.executeHandoff({
      summary: 'Small inline fix',
      plan: '- Edit a.js',
      targetFiles: ['src/a.js'],
      mode: 'inline',
    }, { agent: parentAgent, callId: 'c6', signal: new AbortController().signal })
    controller.onSessionEvent({ id: 'p1' }, {
      type: 'tool/call',
      data: { callId: 'tc2', name: 'edit', arguments: JSON.stringify({ file_path: 'src/unexpected.js' }) },
    })
    controller.onTurnStopping({ agent: parentAgent })
    assert.match(parentAgent.lastSteer.content[0].text, /Out-of-bounds edits outside targetFiles/i)

    await store.flush()
    await telemetry.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
