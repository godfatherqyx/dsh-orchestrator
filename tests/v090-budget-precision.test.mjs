import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { handleOrchestratorCommand } from '../src/commands.js'
import { ContractStore } from '../src/contract-store.js'
import { createSessionUsdReader, wireOrchestratorHost } from '../src/host-wiring.js'
import {
  calculateStepCostPico,
  calculateStepsCost,
  calculateStepsCostExact,
  parseUsdToPico,
  PRICING_RATE_MAX_DECIMALS,
  USD_BUDGET_MAX_DECIMALS,
} from '../src/pricing.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function makeUsage(uncachedInput = 0, cacheRead = 0, cacheWrite = 0, output = 0) {
  return {
    inputTokens: uncachedInput + cacheRead + cacheWrite,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  }
}

async function createBudgetHarness(dir, { sessionBudgetUsd = 0.8, pricingOverrides = null } = {}) {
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
  if (pricingOverrides) {
    for (const [key, val] of Object.entries(pricingOverrides)) {
      store.setPricingOverride(key, val)
    }
  }

  const getSessionUsd = createSessionUsdReader({ telemetry, store })
  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const controller = new OrchestratorController({ store, llm, contracts, getSessionUsd })

  const listeners = new Map()
  const agent = {
    id: 'sess-budget-1',
    status: 'idle',
    session: { id: 'sess-budget-1', header: { cwd: dir } },
    model: {
      provider: PLANNER.provider,
      model: PLANNER.model,
      current() { return { provider: this.provider, model: this.model } },
      select(sel) { this.provider = sel.provider; this.model = sel.model },
    },
    steer() {},
    followup() {},
    ctx: {
      tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      on: () => () => {},
    },
  }
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [agent], get: () => agent },
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }
  wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
  for (const fn of listeners.get('agent/created') || []) fn({ agent })
  controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)

  let stepSeq = 0
  const recordStep = (sessionObj, { provider, model, role = 'planner', type = 'assistant/message', uncachedInput = 0, cacheRead = 0, cacheWrite = 0, output = 0 }) => {
    stepSeq += 1
    const route = { provider, model }
    const usage = makeUsage(uncachedInput, cacheRead, cacheWrite, output)
    const data = type === 'assistant/attempt'
      ? { turn: 1, step: stepSeq, message: { source: route }, stream: [{ type: 'usage', usage }] }
      : { turn: 1, step: stepSeq, message: { source: route }, usage }
    telemetry.recordSessionEvent(sessionObj, { type, data }, role, route)
  }

  const submitContract = () => controller.executeContract({
    action: 'submit',
    summary: 'Update a.js',
    plan: '1. Edit a.js and verify',
    writeTargets: ['a.js'],
    items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['chk-1'] }],
    checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
  }, { agent })

  return { store, telemetry, contracts, controller, agent, getSessionUsd, recordStep, submitContract }
}

test('budget precision #1: exact $0.10 + $0.70 = $0.8000 blocks at cap=0.8 & 0.7999, allows at 0.8001', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bp-1-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createBudgetHarness(dir, { sessionBudgetUsd: 0.8 })
    const sid = h.agent.id

    h.recordStep(h.agent.session, { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'planner', uncachedInput: 12500 })
    h.recordStep(h.agent.session, { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'planner', uncachedInput: 87500 })

    const exact = h.getSessionUsd.readExact(sid)
    assert.equal(exact.ok, true)
    assert.equal(exact.usdPico, 800_000_000_000n)
    assert.equal(h.getSessionUsd(sid), 0.8)

    // Exact cap = 0.8 -> must block with 0 handoffs, Planner preserved, no ledger written
    const blockedAtExact = await h.submitContract()
    assert.equal(blockedAtExact.ok, false)
    assert.match(blockedAtExact.error, /USD budget cap reached/i)
    assert.equal(h.agent.model.current().model, PLANNER.model)
    assert.equal(h.store.getSession(sid).phase, 'planning')
    assert.equal(h.store.getSession(sid).totalHandoffs, 0)
    assert.equal(await h.contracts.readCommitted(sid), null)

    // Cap = 0.7999 -> also blocked
    h.store.updateGlobal({ sessionBudgetUsd: 0.7999 })
    const blockedBelow = await h.submitContract()
    assert.equal(blockedBelow.ok, false)
    assert.equal(h.store.getSession(sid).totalHandoffs, 0)
    assert.equal(await h.contracts.readCommitted(sid), null)

    // Cap = 0.8001 -> allowed, switches to Executor, 1 handoff, ledger persisted
    h.store.updateGlobal({ sessionBudgetUsd: 0.8001 })
    const allowedAbove = await h.submitContract()
    assert.equal(allowedAbove.ok, true)
    assert.equal(h.agent.model.current().model, EXECUTOR.model)
    assert.equal(h.store.getSession(sid).phase, 'executing')
    assert.equal(h.store.getSession(sid).totalHandoffs, 1)
    assert.ok(await h.contracts.readCommitted(sid))
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('budget precision #2: sub-cent near-boundaries prove no +epsilon false block at $0.999999999999 or miss at $0.799999999999', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bp-2-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    // 0.000001 USD / 1M tokens = 1 picodollar (1e-12 USD) per token
    const rate = { input: 0.000001, cacheRead: 0, cacheWrite: 0, output: 0 }
    h = await createBudgetHarness(dir, {
      sessionBudgetUsd: 1.0,
      pricingOverrides: { 'openai/gpt-6.2-sol': rate },
    })
    const sid = h.agent.id

    // $0.999999999999 against cap $1.0 -> strictly below by 1e-12, MUST be allowed (no +epsilon false block)
    h.recordStep(h.agent.session, { provider: 'openai', model: 'gpt-6.2-sol', role: 'planner', uncachedInput: 999_999_999_999 })
    assert.equal(h.getSessionUsd.readExact(sid).usdPico, 999_999_999_999n)
    const allowedJustBelowOne = await h.submitContract()
    assert.equal(allowedJustBelowOne.ok, true)

    // Add 1 token -> exact $1.000000000000 -> MUST block
    h.controller.forceHandback(sid, h.agent)
    h.recordStep(h.agent.session, { provider: 'openai', model: 'gpt-6.2-sol', role: 'planner', uncachedInput: 1 })
    assert.equal(h.getSessionUsd.readExact(sid).usdPico, 1_000_000_000_000n)
    const blockedAtOne = await h.submitContract()
    assert.equal(blockedAtOne.ok, false)
    assert.match(blockedAtOne.error, /USD budget cap reached/i)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('budget precision #3: $10,000 max cap (> 2^53 - 1 picodollars) compares without Number integer overflow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bp-3-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const rate = { input: 0.000001, cacheRead: 0, cacheWrite: 0, output: 1 }
    h = await createBudgetHarness(dir, {
      sessionBudgetUsd: 10000,
      pricingOverrides: { 'openai/gpt-6.2-sol': rate },
    })
    const sid = h.agent.id

    // 9999.999999 USD via output (9_999_999_999 tokens * $1/1M) + 999_999 tokens * $1e-12 = $9999.999999999999
    h.recordStep(h.agent.session, { provider: 'openai', model: 'gpt-6.2-sol', role: 'planner', uncachedInput: 999_999, output: 9_999_999_999 })
    assert.equal(h.getSessionUsd.readExact(sid).usdPico, 9_999_999_999_999_999n)
    const allowedBelowMax = await h.submitContract()
    assert.equal(allowedBelowMax.ok, true)

    // Add 1 picodollar -> exact $10,000.000000000000 -> MUST block
    h.controller.forceHandback(sid, h.agent)
    h.recordStep(h.agent.session, { provider: 'openai', model: 'gpt-6.2-sol', role: 'planner', uncachedInput: 1 })
    assert.equal(h.getSessionUsd.readExact(sid).usdPico, 10_000_000_000_000_000n)
    const blockedAtMax = await h.submitContract()
    assert.equal(blockedAtMax.ok, false)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('budget precision #4: order invariance, 272K tiering, 10,000-step long sequence, and role/model sum consistency', () => {
  assert.equal(PRICING_RATE_MAX_DECIMALS, 6)
  assert.equal(USD_BUDGET_MAX_DECIMALS, 12)

  const mixedSteps = [
    { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'planner', uncachedInput: 100000, cacheRead: 160000, cacheWrite: 12000, output: 1000 }, // 272,000 -> std tier ($1.024)
    { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'executor', uncachedInput: 100001, cacheRead: 160000, cacheWrite: 12000, output: 1000 }, // 272,001 -> long tier ($2.028016)
    { provider: 'openai', model: 'gpt-6.2-sol', role: 'reviewer', uncachedInput: 12500, cacheRead: 35000, cacheWrite: 2500, output: 750 },
    { provider: 'workbuddy', model: 'hy4flash-free', role: 'executor', uncachedInput: 50000, cacheRead: 10000, cacheWrite: 0, output: 2000 },
  ]
  const forward = calculateStepsCostExact(mixedSteps)
  const reversed = calculateStepsCostExact([...mixedSteps].reverse())
  assert.equal(forward.exact, true)
  assert.equal(reversed.exact, true)
  assert.equal(forward.totalUsdPico, reversed.totalUsdPico)
  assert.equal(forward.dto.totalUsd, reversed.dto.totalUsd)
  assert.equal(forward.byRolePico.planner + forward.byRolePico.executor + forward.byRolePico.reviewer + forward.byRolePico.single, forward.totalUsdPico)
  assert.doesNotThrow(() => JSON.stringify(calculateStepsCost(mixedSteps)))

  // Long sequence: 10,000 x 10 uncached input tokens of gpt-6.3-astra ($8/1M) = exact $0.8
  const longSeq = Array.from({ length: 10000 }, (_, idx) => ({
    provider: 'openai-codex',
    model: 'gpt-6.3-astra',
    role: idx % 2 === 0 ? 'planner' : 'executor',
    uncachedInput: 10,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  }))
  const longExact = calculateStepsCostExact(longSeq)
  const longDto = calculateStepsCost(longSeq)
  assert.equal(longExact.exact, true)
  assert.equal(longExact.totalUsdPico, 800_000_000_000n)
  assert.equal(longDto.totalUsd, 0.8)
  assert.equal(longDto.byRole.planner, 0.4)
  assert.equal(longDto.byRole.executor, 0.4)
  assert.equal(longDto.byModel['openai-codex/gpt-6.3-astra'].usd, 0.8)
  assert.doesNotThrow(() => JSON.stringify(longDto))
})

test('budget precision #5: child session workers and failed assistant/attempt steps count toward sessionBudgetUsd', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bp-5-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createBudgetHarness(dir, { sessionBudgetUsd: 0.8 })
    const sid = h.agent.id

    // Parent step: 12,500 uncached ($0.10)
    h.recordStep(h.agent.session, { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'planner', uncachedInput: 12500 })
    // Failed attempt on parent: 50,000 uncached ($0.40)
    h.recordStep(h.agent.session, { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'executor', type: 'assistant/attempt', uncachedInput: 50000 })
    // Child worker linked to parent: 37,500 uncached ($0.30)
    const childId = 'worker-child-1'
    h.telemetry.recordSessionEvent(
      { id: childId, header: { cwd: dir } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'openai-codex', model: 'gpt-6.3-astra' } }, usage: makeUsage(37500, 0, 0, 0) } },
      'executor',
      { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      { parentSessionId: sid, workerKind: 'subagent' },
    )

    // $0.10 + $0.40 + $0.30 = $0.80 -> exact block
    assert.equal(h.getSessionUsd.readExact(sid).usdPico, 800_000_000_000n)
    const blocked = await h.submitContract()
    assert.equal(blocked.ok, false)
    assert.equal(h.store.getSession(sid).totalHandoffs, 0)

    h.store.updateGlobal({ sessionBudgetUsd: 0.8001 })
    const allowed = await h.submitContract()
    assert.equal(allowed.ok, true)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('budget precision #6: unpriced models, invalid overrides, unsupported precision, and non-finite inputs fail closed', async () => {
  // Parser boundaries
  assert.equal(parseUsdToPico(0.8), 800_000_000_000n)
  assert.equal(parseUsdToPico('0.000000000001'), 1n)
  assert.equal(parseUsdToPico('0.0000000000001'), null) // 13 decimals rejected
  assert.equal(parseUsdToPico(Number.NaN), null)
  assert.equal(parseUsdToPico(Infinity), null)
  assert.equal(parseUsdToPico(-0.1), null)

  // >6 decimals in pricing rate rejected fail-closed
  const tooFineRate = calculateStepCostPico(
    { uncachedInput: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
    { matched: true, input: 0.1234567, cacheRead: 0, cacheWrite: 0.1234567, output: 0 },
  )
  assert.equal(tooFineRate.ok, false)
  assert.equal(tooFineRate.error, 'unsupported_rate_precision_or_value')

  // Non-integer token count rejected fail-closed
  const fracTokens = calculateStepCostPico(
    { uncachedInput: 10.5, cacheRead: 0, cacheWrite: 0, output: 0 },
    { matched: true, input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
  )
  assert.equal(fracTokens.ok, false)
  assert.equal(fracTokens.error, 'invalid_token_count')

  const dir = await mkdtemp(join(tmpdir(), 'dsh-bp-6-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createBudgetHarness(dir, { sessionBudgetUsd: 10 })
    const sid = h.agent.id

    // Unpriced model fails closed
    h.recordStep(h.agent.session, { provider: 'unknown-vendor', model: 'unpriced-model-x', role: 'planner', uncachedInput: 100 })
    assert.equal(h.getSessionUsd(sid), null)
    const blockedUnpriced = await h.submitContract()
    assert.equal(blockedUnpriced.ok, false)

    // Invalid override (even if official model exists) fails closed instead of falling back
    const invalidOvCost = calculateStepsCostExact(
      [{ provider: 'openai', model: 'gpt-6.2-sol', role: 'planner', uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 0 }],
      { 'openai/gpt-6.2-sol': { input: Number.NaN, cacheRead: 0, output: 10 } },
    )
    assert.equal(invalidOvCost.exact, false)
    assert.equal(invalidOvCost.totalUsdPico, null)
    assert.doesNotThrow(() => JSON.stringify(invalidOvCost.dto))

    // Unsupported cap precision (>12 decimals) or NaN cap fails closed
    h.store.updateGlobal({ sessionBudgetUsd: 0.1234567890123 })
    const blockedBadCap = await h.submitContract()
    assert.equal(blockedBadCap.ok, false)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('budget precision #7: getTelemetry, getState, and /orchestrator usage JSON round-trip cleanly without BigInt leakage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bp-7-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createBudgetHarness(dir, { sessionBudgetUsd: 0.8 })
    const sid = h.agent.id
    h.recordStep(h.agent.session, { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'planner', uncachedInput: 12500 })
    h.recordStep(h.agent.session, { provider: 'openai-codex', model: 'gpt-6.3-astra', role: 'executor', uncachedInput: 50000 })
    h.telemetry.recordSessionEvent(
      { id: 'worker-json-1', header: { cwd: dir } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'openai-codex', model: 'gpt-6.3-astra' } }, usage: makeUsage(37500, 0, 0, 0) } },
      'executor',
      { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      { parentSessionId: sid, workerKind: 'subagent' },
    )

    const llm = {
      listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
      listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
    }
    const remote = createOrchestratorRemote({
      store: h.store,
      telemetry: h.telemetry,
      controller: h.controller,
      llm,
      getAgents: () => [h.agent],
      getAgent: (id) => (id === sid ? h.agent : undefined),
    })

    const tel = await remote.getTelemetry(sid)
    const telJson = JSON.stringify(tel)
    const telParsed = JSON.parse(telJson)
    assert.equal(telParsed.session.cost.totalUsd, 0.8)
    assert.equal(telParsed.session.cost.totalUsdPico, undefined)
    assert.equal(telParsed.session.cost.byRolePico, undefined)

    const st = await remote.getState(sid)
    const stParsed = JSON.parse(JSON.stringify(st))
    assert.equal(stParsed.session.phase, 'planning')
    assert.equal(stParsed.session.budgetStatus.actualUsd, 0.8)

    const overview = await remote.getState()
    const overviewParsed = JSON.parse(JSON.stringify(overview))
    assert.ok(Array.isArray(overviewParsed.sessions))
    assert.ok(overviewParsed.sessions.some((s) => s.sessionId === sid))

    const report = await remote.exportReport('json', sid)
    const reportParsed = JSON.parse(JSON.stringify(report))
    assert.ok(reportParsed)

    const usageCmd = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: 'usage',
      controller: h.controller,
      store: h.store,
      llm,
      telemetry: h.telemetry,
    })
    assert.equal(usageCmd.kind, 'success')
    assert.match(usageCmd.text, /\$0\.800/)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('budget precision #8: parseNonNegativeDecimalToScaledBigInt rejects oversized inputs and extreme exponents before repeat/padEnd', () => {
  assert.equal(parseUsdToPico('1e10000000'), null)
  assert.equal(parseUsdToPico('1e-10000000'), null)
  assert.equal(parseUsdToPico('1e33'), null)
  assert.equal(parseUsdToPico('1e-33'), null)
  assert.equal(parseUsdToPico('1'.repeat(100)), null)
  assert.equal(parseUsdToPico(`1.${'0'.repeat(100)}`), null)
  assert.equal(parseUsdToPico('1'.repeat(25)), null)
  assert.equal(parseUsdToPico('0.000000000001000000000000'), 1n)
})
