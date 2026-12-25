import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { handleOrchestratorCommand } from '../src/commands.js'
import { ContractStore } from '../src/contract-store.js'
import { createSessionUsdReader, wireOrchestratorHost } from '../src/host-wiring.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

async function createStage1Harness(dir, { sessionBudgetUsd = 0 } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  await store.load()
  await telemetry.load()

  store.updateGlobal({
    defaultEnabled: true,
    contractMode: 'on',
    executionMode: 'auto',
    planner: PLANNER,
    executor: EXECUTOR,
    sessionBudgetUsd,
  })

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const getSessionUsd = createSessionUsdReader({ telemetry, store })
  const controller = new OrchestratorController({ store, llm, contracts, getSessionUsd })

  const listeners = new Map()
  const aListeners = new Map()
  const agent = {
    id: 'sess-stage1-1',
    status: 'idle',
    session: { id: 'sess-stage1-1', header: { cwd: dir } },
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
      tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      on: (ev, fn) => { const l = aListeners.get(ev) || []; l.push(fn); aListeners.set(ev, l); return () => {} },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of aListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }

  const agentsById = new Map([[agent.id, agent]])
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: {
      list: () => [...agentsById.values()],
      get: (id) => agentsById.get(id),
    },
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }

  wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
  for (const fn of listeners.get('agent/created') || []) fn({ agent })
  controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Modify a.js' }] }, 1)

  const emitHost = (ev, ...args) => {
    for (const fn of listeners.get(ev) || []) fn(...args)
  }

  return { store, telemetry, contracts, controller, llm, agent, agentsById, emitHost }
}

test('stage1 #1: _freezeContractNotice includes unique UUID id & summary, and survives consumed notice -> restart -> reconcile', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-s1-1-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createStage1Harness(dir)
    const sid = h.agent.id

    const sub = await h.controller.executeContract({
      action: 'submit',
      summary: 'Modify a.js',
      plan: '1. Edit a.js and run after check',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Modify a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h.agent })
    assert.equal(sub.ok, true)

    // Missing after check -> supplement steer notice
    const cont1 = await h.agent.ctx.emitTurnStopping({ agent: h.agent })
    assert.equal(cont1, true)
    assert.equal(h.agent.steered.length, 1)

    const notice = h.agent.steered[0]
    assert.equal(typeof notice.id, 'string')
    assert.match(notice.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'dsh-orchestrator')
    assert.equal(notice.source.form, 'notice')
    assert.ok(notice.source.summary.length > 0)
    assert.equal(Object.isFrozen(notice), true)
    assert.notEqual(h.controller._freezeContractNotice('x').id, notice.id)

    await h.store.flush()
    await h.contracts.flush()

    // Simulate host restart and enter contract reconcile
    const store2 = new OrchestratorStore({ storageDir: dir })
    const contracts2 = new ContractStore({ storageDir: dir })
    const telemetry2 = new TelemetryStore({ storageDir: dir })
    await store2.load()
    await telemetry2.load()
    const ctrl2 = new OrchestratorController({ store: store2, llm: h.llm, contracts: contracts2 })
    ctrl2.reconcileColdRestart()

    const agent2 = { ...h.agent, status: 'idle' }
    const preview = await handleOrchestratorCommand({
      agent: agent2,
      rawInput: 'contract reconcile',
      controller: ctrl2,
      store: store2,
      llm: h.llm,
      telemetry: telemetry2,
    })
    assert.equal(preview.kind, 'success')
    assert.match(preview.text, /pendingActionId|--abandon/i)

    const pending = await contracts2.readCommitted(sid)
    const abandon = await handleOrchestratorCommand({
      agent: agent2,
      rawInput: `contract reconcile --abandon --task "${pending.taskId}" --gen ${pending.generation} --action "${pending.pendingActionId}"`,
      controller: ctrl2,
      store: store2,
      llm: h.llm,
      telemetry: telemetry2,
    })
    assert.equal(abandon.kind, 'success')
    await store2.flush()
    await telemetry2.flush()
    await contracts2.flush()
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('stage1 #2: unmanaged child failed attempt captures agent route, while truly routeless usage exposes unknown in unpricedModels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-s1-2-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createStage1Harness(dir, { sessionBudgetUsd: 0.2 })
    const sid = h.agent.id

    // Case 2a: unmanaged in-process subagent created with model, fails with assistant/attempt (no message.source)
    const childId = 'sub-unmanaged-1'
    const childAgent = {
      id: childId,
      session: { id: childId, header: { cwd: dir, origin: 'subagent', parentSession: sid } },
      model: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      ctx: { on: () => () => {} },
    }
    h.agentsById.set(childId, childAgent)
    h.emitHost('agent/created', { agent: childAgent })
    h.emitHost('session/event', childAgent.session, {
      type: 'assistant/attempt',
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'usage', usage: { inputTokens: 12500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }],
      },
    })

    const remote = createOrchestratorRemote({
      store: h.store,
      telemetry: h.telemetry,
      controller: h.controller,
      llm: h.llm,
      getAgents: () => [h.agent],
      getAgent: (id) => (id === sid ? h.agent : undefined),
    })

    const tel1 = await remote.getTelemetry(sid)
    assert.equal(tel1.session.cost.totalUsd, 0.1)
    assert.deepEqual(tel1.session.cost.unpricedModels, [])
    assert.equal(tel1.session.childSessions.length, 1)
    assert.equal(tel1.session.childSessions[0].costUsd, 0.1)

    // Case 2b: truly routeless failed child attempt with positive usage -> must expose 'unknown' in unpricedModels & fail closed
    const childNoRouteId = 'sub-unmanaged-noroute'
    h.emitHost('session/event', { id: childNoRouteId, header: { cwd: dir, origin: 'subagent', parentSession: sid } }, {
      type: 'assistant/attempt',
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'usage', usage: { inputTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }],
      },
    })

    const tel2 = await remote.getTelemetry(sid)
    assert.ok(tel2.session.cost.unpricedModels.includes('unknown'))
    const norouteChild = tel2.session.childSessions.find((c) => c.sessionId === childNoRouteId)
    assert.ok(norouteChild)
    assert.equal(norouteChild.costUsd, 0)
    assert.deepEqual(norouteChild.unpricedModels, ['unknown'])

    const blockedSubmit = await h.controller.executeContract({
      action: 'submit',
      summary: 'Modify a.js',
      plan: '1. Edit a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Modify a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h.agent })
    assert.equal(blockedSubmit.ok, false)
    assert.match(blockedSubmit.error, /USD budget cap reached or model pricing unknown/i)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('stage1 #3: cold restart converges non-pending running contract to paused while preserving pendingActionId ledgers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-s1-3-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createStage1Harness(dir)
    const sid = h.agent.id

    const sub = await h.controller.executeContract({
      action: 'submit',
      summary: 'Modify a.js',
      plan: '1. Edit a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Modify a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h.agent })
    assert.equal(sub.ok, true)

    const beforeRestart = await h.contracts.readCommitted(sid)
    assert.equal(beforeRestart.workStatus, 'running')
    assert.equal(beforeRestart.pendingActionId, null)
    await h.store.flush()
    await h.contracts.flush()

    // Simulate host cold restart
    const store2 = new OrchestratorStore({ storageDir: dir })
    const contracts2 = new ContractStore({ storageDir: dir })
    await store2.load()
    const ctrl2 = new OrchestratorController({ store: store2, llm: h.llm, contracts: contracts2 })
    const count1 = ctrl2.reconcileColdRestart()
    assert.ok(count1 >= 1)

    assert.equal(store2.getSession(sid).phase, 'planning')
    const afterDisk = await new ContractStore({ storageDir: dir }).loadSession(sid)
    assert.equal(afterDisk.workStatus, 'paused')
    assert.equal(afterDisk.verificationStatus, 'unverified')
    assert.equal(afterDisk.outcome, 'interrupted_restart')
    assert.ok(afterDisk.riskIds.includes('interrupted_restart'))
    assert.equal(afterDisk.pendingActionId, null)
    assert.equal(ctrl2.getSnapshot(sid).session.contract.workStatus, 'paused')

    // Idempotent second call
    assert.equal(ctrl2.reconcileColdRestart(), 0)
    await store2.flush()
    await contracts2.flush()
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
