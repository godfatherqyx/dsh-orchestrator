import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { classifyRoute } from '../src/catalog.js'
import { handleOrchestratorCommand } from '../src/commands.js'

function llm(providers = [{ id: 'p' }], models = [{ id: 'known', reasoningEfforts: [{ id: 'high' }] }]) {
  return { listProviders: () => providers, listModels: async () => models }
}
function agent(id = 's') {
  let current = { provider: 'p', model: 'known' }
  return { id, status: 'idle', selections: [], model: { current: () => current, select: (x) => { current = x } }, steer() {}, session: { id } }
}

test('NO_PROVIDER approval error does not report cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' }, requireUserApproval: true })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm(), getUserQuestions: () => ({ ask: async () => { throw Object.assign(new Error('x'), { code: 'NO_PROVIDER' }) } }) })
    c.onAgentCreated(a)
    await assert.rejects(() => c.executeHandoff({ plan: '# x' }, { agent: a }), /no answerer is attached/i)
    assert.equal(store.getSession(a.id).phase, 'planning')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('route changed during approval aborts handoff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' }, requireUserApproval: true })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm(), getUserQuestions: () => ({ ask: async () => {
      store.updateGlobal({ executor: { provider: 'p', model: 'changed' } })
      return { answers: [{ id: 'orchestrator-plan-review', selected: ['Approve'] }] }
    } }) })
    c.onAgentCreated(a)
    await assert.rejects(() => c.executeHandoff({ plan: '# x' }, { agent: a }), /Routes or handoff budget changed/i)
    assert.equal(store.getSession(a.id).phase, 'planning')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('verification exact match only, unknown result stays unconfirmed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' } })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm() }); c.onAgentCreated(a)
    await c.executeHandoff({ plan: '# x', verifyCommand: 'npm test' }, { agent: a })
    c.onSessionEvent(a.session, { type: 'tool/call', data: { name: 'bash', callId: 'bad', args: { command: 'npm test && rm -rf x' } } })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'not-observed')
    c.onSessionEvent(a.session, { type: 'tool/call', data: { name: 'bash', callId: 'v1', args: { command: 'npm test' } } })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'observed-pending')
    c.onSessionEvent(a.session, { type: 'tool/result', data: { message: { toolCallId: 'v1' } } })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'unconfirmed')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('classifyRoute treats empty catalog provider as unverified', () => {
  assert.equal(classifyRoute(llm([{ id: 'p' }], []), { provider: 'p', model: 'any' }, { providers: [{ id: 'p', models: [] }] }).status, 'unverified')
})

test('CLI --custom is a flag, not reasoning effort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' } })
    const a = agent()
    const res = await handleOrchestratorCommand({ agent: a, rawInput: 'planner p/dynamic --custom', controller: new OrchestratorController({ store, llm: llm() }), store, llm: llm() })
    assert.equal(res.kind, 'success')
    assert.equal(store.getSession(a.id).planner.model, 'dynamic')
    assert.equal(store.getSession(a.id).planner.reasoningEffort, undefined)
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('remote uses fresh catalog for route writes after cache expires', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    let calls = 0
    const live = { listProviders: () => [{ id: 'p' }], listModels: async () => { calls += 1; return [{ id: 'new-known' }] } }
    const remote = createOrchestratorRemote({ store, telemetry: { listSessionSummaries: () => [], data: { sessions: {} } }, controller: { getSnapshot: () => ({}), listSessionsSummary: () => [] }, llm: live })
    const ok = await remote.updateGlobal({ planner: { provider: 'p', model: 'new-known' } })
    assert.equal(ok.ok, true)
    assert.ok(calls >= 1, 'route writes must consult a catalog even without a prior UI read')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('a new user turn while awaiting approval invalidates the approval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' }, requireUserApproval: true })
    const a = agent()
    let controller
    controller = new OrchestratorController({ store, llm: llm(), getUserQuestions: () => ({ ask: async () => {
      // Simulate the user sending a new message while the question is open.
      controller.onInboxClaimed(a, { source: { kind: 'user' } })
      return { answers: [{ id: 'orchestrator-plan-review', selected: ['Approve'] }] }
    } }) })
    controller.onAgentCreated(a)
    await assert.rejects(() => controller.executeHandoff({ plan: '# x' }, { agent: a }), /new user turn arrived/i)
    assert.equal(store.getSession(a.id).phase, 'planning')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('already-configured routes are not offered for overwrite by the suggestion', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(/suggestedPair\?\.planner && !eff\.planner && !eff\.executor/.test(src),
    'composer suggestion must only render when both routes are unset')
})

test('session summary exposes verification so the Sessions panel can render it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' } })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm() }); c.onAgentCreated(a)
    await c.executeHandoff({ plan: '# x', verifyCommand: 'npm test' }, { agent: a })
    const row = c.listSessionsSummary().find((r) => r.sessionId === a.id)
    assert.ok(row.verification, 'summary rows must carry verification')
    assert.equal(row.verification.status, 'not-observed')
    assert.equal(row.verification.command, 'npm test')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('host repair results count as unconfirmed, not failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' } })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm() }); c.onAgentCreated(a)
    await c.executeHandoff({ plan: '# x', verifyCommand: 'npm test' }, { agent: a })
    c.onSessionEvent(a.session, { type: 'tool/call', data: { name: 'bash', callId: 'v9', args: { command: 'npm test' } } })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'observed-pending')
    // dsh-session synthesises this when the outcome was never observed.
    c.onSessionEvent(a.session, {
      type: 'tool/result',
      data: { isError: true, error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' }, message: { toolCallId: 'v9' } },
    })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'unconfirmed')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('a new user turn clears the previous attempt evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'p', model: 'known' }, executor: { provider: 'p', model: 'known' } })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm() }); c.onAgentCreated(a)
    await c.executeHandoff({ plan: '# x', verifyCommand: 'npm test' }, { agent: a })
    c.onSessionEvent(a.session, { type: 'tool/call', data: { name: 'bash', callId: 'v2', args: { command: 'npm test' } } })
    c.onSessionEvent(a.session, { type: 'tool/result', data: { isError: true, error: 'boom', message: { toolCallId: 'v2' } } })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'failed')
    c.onInboxClaimed(a, { source: { kind: 'user' } })
    assert.equal(c._runtimeFor(a.id).verifyEvidence.status, 'not-requested')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('unverified provider requires explicit --custom in the CLI', async () => {
  const { fetchModelCatalog } = await import('../src/catalog.js')
  const broken = {
    listProviders: () => [{ id: 'ok' }, { id: 'broken' }],
    listModels: async (id) => {
      if (id === 'broken') throw new Error('listing failed')
      return [{ id: 'known' }]
    },
  }
  const catalog = await fetchModelCatalog(broken)
  assert.ok(catalog.failures.some((f) => f.id === 'broken'))
  // Classification itself keeps the honest status...
  assert.equal(classifyRoute(broken, { provider: 'broken', model: 'whatever' }, catalog).status, 'unverified')

  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({ defaultEnabled: true, planner: { provider: 'ok', model: 'known' }, executor: { provider: 'ok', model: 'known' } })
    const a = agent()
    const controller = new OrchestratorController({ store, llm: broken })

    // ...but a write without explicit consent is refused.
    const denied = await handleOrchestratorCommand({ agent: a, rawInput: 'executor broken/x', controller, store, llm: broken })
    assert.equal(denied.kind, 'error')
    assert.match(denied.text, /unverified/i)
    assert.match(denied.text, /--custom/)
    // Refused before any write: no session override may exist.
    assert.equal(store.getSession(a.id)?.executor, undefined)

    // With --custom it is accepted and labelled.
    const allowed = await handleOrchestratorCommand({ agent: a, rawInput: 'executor broken/x --custom', controller, store, llm: broken })
    assert.equal(allowed.kind, 'success')
    assert.match(allowed.text, /unverified/)
    assert.equal(store.getSession(a.id).executor.provider, 'broken')
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('host repair results do not increment error failover streak or taint first-pass rate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'p', model: 'known' },
      executor: { provider: 'p', model: 'known' },
      finalReview: 'off',
      failoverConsecutiveErrors: 3,
    })
    const a = agent()
    const c = new OrchestratorController({ store, llm: llm() }); c.onAgentCreated(a)
    c.onInboxClaimed(a, { source: { kind: 'user' } })
    await c.executeHandoff({ plan: '# x', verifyCommand: 'npm test' }, { agent: a })
    for (let i = 1; i <= 3; i += 1) {
      c.onSessionEvent(a.session, {
        type: 'tool/result',
        data: { isError: true, error: { code: i === 2 ? 'TOOL_NOT_STARTED' : 'TOOL_OUTCOME_UNKNOWN' }, message: { toolCallId: `rep-${i}` } },
      })
    }
    const s = store.getSession(a.id)
    assert.equal(s.phase, 'executing')
    assert.equal(s.autoFailoverCount, 0)
    c.onTurnStopping({ agent: a })
    assert.equal(s.completedTurns, 1)
    assert.equal(s.firstPassTurns, 1)
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('getCatalog routeStatus reflects saved global routes and custom route allows effort update', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-correct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir }); await store.load()
    const live = { listProviders: () => [{ id: 'p' }], listModels: async () => [{ id: 'known' }] }
    const remote = createOrchestratorRemote({
      store,
      telemetry: { listSessionSummaries: () => [], data: { sessions: {} } },
      controller: { getSnapshot: () => ({}), listSessionsSummary: () => [] },
      llm: live,
    })
    const initCat = await remote.getCatalog(false)
    assert.deepEqual(initCat.routeStatus, { planner: 'unconfigured', executor: 'unconfigured', fallbackExecutor: 'unconfigured', reviewer: 'unconfigured' })

    const setRes = await remote.updateGlobal({
      planner: { provider: 'p', model: 'my-custom', reasoningEffort: 'low' },
      confirmPlannerCustom: true,
      executor: { provider: 'p', model: 'known' },
    })
    assert.equal(setRes.ok, true)

    const afterCat = await remote.getCatalog(false)
    assert.deepEqual(afterCat.routeStatus, { planner: 'custom', executor: 'known', fallbackExecutor: 'unconfigured', reviewer: 'unconfigured' })

    // Updating only reasoningEffort on an already-stored custom route succeeds without re-confirming
    const effortRes = await remote.updateGlobal({
      planner: { provider: 'p', model: 'my-custom', reasoningEffort: 'high' },
    })
    assert.equal(effortRes.ok, true)
    assert.equal(effortRes.global.planner.reasoningEffort, 'high')

    store.updateSession('s-rev-reset', { reviewer: { provider: 'p', model: 'known' } })
    assert.equal(store.getEffective('s-rev-reset').reviewer.model, 'known')
    store.resetSessionOverrides('s-rev-reset')
    assert.equal(store.getEffective('s-rev-reset').reviewer, null)
  } finally { if (store) await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})
