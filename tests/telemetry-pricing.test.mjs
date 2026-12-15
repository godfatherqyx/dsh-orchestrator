import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fetchModelCatalog } from '../src/catalog.js'
import {
  calculateOrchestratorSavings,
  calculateStepCost,
  calculateStepsCost,
  estimateSwitchColdCost,
  evaluatePairEconomics,
  getLongContextTierThreshold,
  resolveModelPricing,
} from '../src/pricing.js'
import { DEFAULT_MAX_STEPS_PER_SESSION, TelemetryStore, analyzeCacheTelemetry, computeSteadyStateHitRate, extractStepUsage, summarizeSteps } from '../src/telemetry.js'

test('catalog: enriches models via llm.resolveModelInfo() for thinking efforts, contextWindow, and modalities', async () => {
  const llm = {
    listProviders: () => [
      { id: 'openai', name: 'OpenAI' },
      { id: 'workbuddy', name: 'Workbuddy' },
    ],
    listModels: async (p) => {
      if (p === 'openai') return [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }]
      if (p === 'workbuddy') return [{ id: 'hy4std', name: 'Hy4' }, { id: 'hy4flash-free', name: 'Hy4 flash' }]
      return []
    },
    resolveModelInfo: async (p, m) => {
      if (p === 'openai' && m === 'gpt-6.2-sol') {
        return {
          provider: 'openai',
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2 Sol',
          context: { contextWindow: 1000000 },
          inputModalities: ['text', 'image'],
          reasoning: {
            efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
            defaultEffort: 'medium',
          },
        }
      }
      if (p === 'workbuddy' && m === 'hy4std') {
        return {
          provider: 'workbuddy',
          id: 'hy4std',
          name: 'Hy4',
          context: { contextWindow: 960000 },
          reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
        }
      }
      return null
    },
  }

  const catalog = await fetchModelCatalog(llm)
  const oai = catalog.providers.find((p) => p.id === 'openai').models[0]
  assert.equal(oai.contextWindow, 1000000)
  assert.deepEqual(oai.inputModalities, ['text', 'image'])
  assert.equal(oai.defaultEffort, 'medium')
  assert.deepEqual(oai.reasoningEfforts.map((e) => e.id), ['low', 'medium', 'high'])

  const hy4 = catalog.providers.find((p) => p.id === 'workbuddy').models.find((m) => m.id === 'hy4std')
  assert.equal(hy4.contextWindow, 960000)
  assert.deepEqual(hy4.reasoningEfforts.map((e) => e.id), ['high'])
})

test('telemetry & savings: steady-state S2+ cache hit and counterfactual Planner-only vs Actual ROI', async () => {
  assert.equal(DEFAULT_MAX_STEPS_PER_SESSION, 1000)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-tel-'))
  let store
  try {
    store = new TelemetryStore({ storageDir: dir })
    await store.load()

    const s1 = { id: 'sess-roi' }
    store.recordSessionEvent(s1, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { source: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' } },
        usage: { inputTokens: 40000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2000 },
      },
    }, 'planner')
    store.recordSessionEvent(s1, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { source: { provider: 'qwen-token-plan-cn', model: 'qwen3.8-flash' } },
        usage: { inputTokens: 42000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1000 },
      },
    }, 'executor')
    store.recordSessionEvent(s1, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 3,
        message: { source: { provider: 'qwen-token-plan-cn', model: 'qwen3.8-flash' } },
        usage: { inputTokens: 1000, cacheReadTokens: 42000, cacheWriteTokens: 0, outputTokens: 1000 },
      },
    }, 'executor')
    await store.flush()

    const reloaded = new TelemetryStore({ storageDir: dir })
    await reloaded.load()
    const tel = reloaded.getSessionTelemetry('sess-roi')
    assert.equal(tel.steps.length, 3)

    const steady = computeSteadyStateHitRate(tel.steps, 'executor')
    assert.ok(Math.abs(steady - (42000 / 43000)) < 1e-9)

    const cache = analyzeCacheTelemetry(tel.steps)
    assert.equal(cache.switchCount, 1)
    assert.equal(cache.switchHitRate, 0)
    assert.equal(cache.switchUncachedTokens, 42000)
    assert.ok(Math.abs(cache.sameModelSteadyHitRate - (42000 / 43000)) < 1e-9)

    const savings = calculateOrchestratorSavings(tel.steps, { provider: 'qwen-token-plan-cn', model: 'qwen4-max' })
    assert.ok(savings.plannerOnlyUsd > savings.actualUsd)
    assert.ok(savings.savedUsd > 0)
    assert.ok(savings.savedPct > 0)
    assert.ok(savings.switchTaxUsd > 0)
    assert.equal(savings.steadyHitEstimated, false)

    // No same-model consecutive steps -> falls back to 0.90 steadyHit and marks steadyHitEstimated = true
    const noSteady = calculateOrchestratorSavings([tel.steps[0], tel.steps[1]], { provider: 'qwen-token-plan-cn', model: 'qwen4-max' })
    assert.equal(noSteady.steadyHitEstimated, true)
    assert.equal(noSteady.steadyHitAssumed, 0.90)

    // Reasoning effort change counts as switch; missing source falls back to role and avoids polluting steady
    const edgeAnalysis = analyzeCacheTelemetry([
      { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high', role: 'planner', uncachedInput: 10000, cacheRead: 0, cacheWrite: 0, output: 100 },
      { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'low', role: 'planner', uncachedInput: 5000, cacheRead: 5000, cacheWrite: 0, output: 100 },
      { provider: '', model: '', role: 'executor', uncachedInput: 8000, cacheRead: 2000, cacheWrite: 0, output: 100 },
      { provider: '', model: '', role: 'executor', uncachedInput: 1000, cacheRead: 9000, cacheWrite: 0, output: 100 },
    ])
    assert.equal(edgeAnalysis.switchCount, 2)
    assert.equal(edgeAnalysis.sameModelSteadyHitRate, null)

    // recordSessionEvent fills missing source & reasoningEffort from routeHint
    const rec = store.recordSessionEvent(
      { id: 'sess-fallback' },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: {} }, usage: { inputTokens: 1000, outputTokens: 50 } } },
      'executor',
      { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
    )
    assert.equal(rec.provider, 'openai')
    assert.equal(rec.model, 'gpt-6.2-sol')
    assert.equal(rec.reasoningEffort, 'medium')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('pricing: GPT-6.3 Astra on Codex uses long-context rates only above 272K input tokens', () => {
  const price = resolveModelPricing('openai-codex', 'gpt-6.3-astra')
  assert.equal(price.matched, true)
  assert.equal(price.source, 'OpenAI Official')
  assert.deepEqual([price.input, price.cacheRead, price.cacheWrite, price.output], [8, 0.4, 10, 40])
  assert.equal(getLongContextTierThreshold('openai', 'gpt-6.3-astra'), 272000)

  const step = { uncachedInput: 100000, cacheRead: 160000, cacheWrite: 12000, output: 1000 }
  assert.equal(calculateStepCost(step, price), 1.024)
  assert.equal(calculateStepCost({ ...step, uncachedInput: 100001 }, price), 2.028016)
})

test('pricing: model-bound official rates, free promos, long-context tiers, and overrides', () => {
  const sol = resolveModelPricing('openai', 'gpt-6.2-sol')
  assert.equal(sol.matched, true)
  assert.equal(sol.input, 2.0)
  assert.equal(sol.cacheRead, 0.1)
  assert.equal(sol.output, 10.0)

  const wbFree = resolveModelPricing('workbuddy', 'hy4flash-free')
  assert.equal(wbFree.isFree, true)
  assert.equal(wbFree.input, 0)

  const normalCost = calculateStepCost({ uncachedInput: 100000, cacheRead: 100000, cacheWrite: 0, output: 10000 }, sol)
  assert.ok(Math.abs(normalCost - 0.31) < 1e-9)

  const overridden = calculateStepsCost([
    { provider: 'openai', model: 'gpt-6.2-sol', role: 'planner', uncachedInput: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
    { provider: 'unknown-vendor', model: 'mystic-model', role: 'executor', uncachedInput: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
  ], { 'openai/gpt-6.2-sol': { input: 5.0, cacheRead: 0.5, cacheWrite: 5.0, output: 20.0 } })
  assert.ok(Math.abs(overridden.totalUsd - 5.0) < 1e-9)
  assert.deepEqual(overridden.unpricedModels, ['unknown-vendor/mystic-model'])

  // Pair economics: free, >=8x optimal, 3..8x moderate, <3x weak, same-model effort tier
  const ecoFree = evaluatePairEconomics({ provider: 'openai', model: 'gpt-6.2-sol' }, { provider: 'workbuddy', model: 'hy4flash-free' })
  assert.equal(ecoFree.matched, true)
  assert.equal(ecoFree.tier, 'optimal')
  assert.ok(ecoFree.breakEvenSteps >= 1 && ecoFree.breakEvenSteps <= 2)
  assert.ok(ecoFree.coldReturnBreakEvenSteps > ecoFree.breakEvenSteps)

  const ecoMod = evaluatePairEconomics({ provider: 'anthropic', model: 'claude-opus-4-6' }, { provider: 'qwen-token-plan-cn', model: 'qwen3-coder-plus' })
  assert.equal(ecoMod.tier, 'moderate')
  assert.ok(ecoMod.blendedRatio >= 3 && ecoMod.blendedRatio < 8)

  const ecoOpt = evaluatePairEconomics({ provider: 'anthropic', model: 'claude-opus-4-6' }, { provider: 'qwen-token-plan-cn', model: 'qwen3.8-flash' })
  assert.equal(ecoOpt.tier, 'optimal')
  assert.ok(ecoOpt.blendedRatio >= 8)

  const ecoWeak = evaluatePairEconomics({ provider: 'openai', model: 'gpt-5.3' }, { provider: 'qwen-token-plan-cn', model: 'qwen3-max' })
  assert.equal(ecoWeak.tier, 'weak')
  assert.ok(ecoWeak.blendedRatio < 3)

  const ecoEffort = evaluatePairEconomics(
    { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'low' },
  )
  assert.equal(ecoEffort.mode, 'effort-tier')
  assert.equal(ecoEffort.tier, 'optimal')
})

test('package & RPC contract: index.js REMOTE_METHODS matches client.js and package.json uses dsh-orchestrator', async () => {
  const idx = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

  assert.equal(pkg.name, 'dsh-orchestrator')
  assert.equal(pkg.private, undefined)
  assert.match(patch, /name:\s*dsh-orchestrator/)
  assert.match(client, /id:\s*'dsh-orchestrator'/)
  assert.ok(client.includes('switchUncachedTokens'), 'client.js must display switchUncachedTokens')

  const expected = [
    'getCatalog',
    'getState',
    'updateGlobal',
    'updateSession',
    'resetSession',
    'forceHandback',
    'getTelemetry',
    'updatePricingOverride',
    'stopWorker',
    'compactSession',
  ]
  for (const m of expected) {
    assert.ok(idx.includes(`direct('${m}')`), `Missing direct('${m}') in index.js REMOTE_METHODS`)
    assert.ok(client.includes(`'${m}'`), `Missing '${m}' RPC call in client.js`)
    const sigMatch = idx.match(new RegExp(`async\\s+${m}\\(([^)]*)\\)`))
    assert.ok(sigMatch, `Missing method definition async ${m}(...) in index.js`)
    const rawParams = sigMatch[1].trim()
    if (rawParams) {
      const params = rawParams.split(',').map((p) => p.trim())
      assert.equal(new Set(params).size, params.length, `Duplicate params in ${m}`)
      for (const p of params) {
        assert.match(p, /^[A-Za-z_$][\w$]*$/, `Typert forbids default/destructuring/rest param "${p}" in ${m}`)
      }
    }
  }
})

test('byRoleModel merges efforts per role/model, includes reviewer, and aggregates cost', () => {
  const steps = [
    extractStepUsage({ turn: 1, step: 1, role: 'planner', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium', usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 400 } }),
    extractStepUsage({ turn: 1, step: 2, role: 'planner', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high', usage: { inputTokens: 500, cacheReadTokens: 9500, outputTokens: 300 } }),
    extractStepUsage({ turn: 1, step: 3, role: 'planner', provider: 'anthropic', model: 'claude-opus-4-6', usage: { inputTokens: 2000, cacheReadTokens: 8000, outputTokens: 600 } }),
    extractStepUsage({ turn: 1, step: 4, role: 'executor', provider: 'google', model: 'gemini-3.5-flash', usage: { inputTokens: 3000, cacheReadTokens: 27000, outputTokens: 1200 } }),
    extractStepUsage({ turn: 1, step: 5, role: 'reviewer', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high', usage: { inputTokens: 1500, cacheReadTokens: 8500, outputTokens: 350 } }),
  ]

  const summary = summarizeSteps(steps)
  assert.equal(summary.byRole.reviewer.stepCount, 1)
  assert.equal(summary.byRoleModel.planner['openai/gpt-6.2-sol'].stepCount, 2)
  assert.deepEqual(summary.byRoleModel.planner['openai/gpt-6.2-sol'].efforts, ['high', 'medium'])
  assert.equal(summary.byRoleModel.planner['anthropic/claude-opus-4-6'].stepCount, 1)
  assert.equal(summary.byRoleModel.executor['google/gemini-3.5-flash'].stepCount, 1)
  assert.equal(summary.byRoleModel.reviewer['openai/gpt-6.2-sol'].stepCount, 1)

  const cost = calculateStepsCost(steps)
  assert.ok(cost.byRole.reviewer > 0)
  assert.ok(cost.byRoleModel.planner['openai/gpt-6.2-sol'].usd > 0)
  assert.ok(cost.byRoleModel.reviewer['openai/gpt-6.2-sol'].usd > 0)
  assert.equal(
    Number((cost.byRole.planner + cost.byRole.executor + cost.byRole.reviewer + cost.byRole.single).toFixed(8)),
    Number(cost.totalUsd.toFixed(8)),
  )
})

test('review #4: expensive dedicated Reviewer does not invert counterfactual plannerOnlyUsd savings', () => {
  const overrides = {
    'cheap/planner': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 2 },
    'free/executor': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    'expensive/reviewer': { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 20 },
  }
  const steps = [
    extractStepUsage({ turn: 1, step: 1, role: 'planner', provider: 'cheap', model: 'planner', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    extractStepUsage({ turn: 1, step: 2, role: 'planner', provider: 'cheap', model: 'planner', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    extractStepUsage({ turn: 1, step: 3, role: 'executor', provider: 'free', model: 'executor', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    extractStepUsage({ turn: 1, step: 4, role: 'reviewer', provider: 'expensive', model: 'reviewer', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
  ]
  const sv = calculateOrchestratorSavings(steps, { provider: 'cheap', model: 'planner' }, overrides)
  assert.equal(Number(sv.actualUsd.toFixed(2)), 12.00)
  assert.equal(Number(sv.plannerOnlyUsd.toFixed(2)), 4.00)
  assert.equal(Number(sv.savedUsd.toFixed(2)), -8.00)
})

test('Option A: Direct/single steps are excluded from counterfactual savings & offload rate, reported as singleUsd', () => {
  const overrides = {
    'cheap/planner': { input: 10, cacheRead: 1, cacheWrite: 10, output: 20 },
    'fast/executor': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 },
  }
  const steps = [
    extractStepUsage({ turn: 1, step: 1, role: 'planner', provider: 'cheap', model: 'planner', durationMs: 2000, usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    extractStepUsage({ turn: 1, step: 2, role: 'executor', provider: 'fast', model: 'executor', durationMs: 500, usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    // Direct mode follow-up recorded as 'single' using executor model: must not inflate savedUsd or executorOffloadRate
    extractStepUsage({ turn: 2, step: 1, role: 'single', provider: 'fast', model: 'executor', durationMs: 400, usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
  ]
  const sum = summarizeSteps(steps)
  assert.equal(sum.byRole.single.stepCount, 1)
  assert.equal(sum.byRole.planner.avgDurationMs, 2000)
  assert.equal(sum.executorOffloadRate, 0.5)

  const sv = calculateOrchestratorSavings(steps, { provider: 'cheap', model: 'planner' }, overrides)
  assert.equal(Number(sv.actualUsd.toFixed(2)), 11.00)
  assert.equal(Number(sv.singleUsd.toFixed(2)), 1.00)
  // Step 2 (switch) is re-priced using 90% fallback steady cache hit: 0.9*1 + 0.1*10 = $1.90 -> total $11.90
  assert.equal(Number(sv.plannerOnlyUsd.toFixed(2)), 11.90)
  assert.equal(Number(sv.savedUsd.toFixed(2)), 0.90)
  assert.ok(sv.byRoleModel.single['fast/executor'])
})

test('v0.7.0: per-segment active Planner baseline & tier-cliff / cold-switch helpers', () => {
  assert.equal(getLongContextTierThreshold('openai', 'gpt-6.2-sol'), 272000)
  assert.equal(getLongContextTierThreshold('deepseek', 'deepseek-flash'), null)

  const sw = estimateSwitchColdCost(
    { provider: 'openai', model: 'gpt-6.2-sol' },
    { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
    200000,
  )
  assert.ok(sw && sw.coldPrefillUsd > sw.afterSlimUsd)
  assert.ok(sw.stayWarmStepUsd != null && sw.stayWarmStepUsd < sw.coldPrefillUsd)

  const overrides = {
    'expensive/planner': { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 20 },
    'cheap/planner': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 2 },
    'free/executor': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  }
  const steps = [
    extractStepUsage({ ts: 1000, turn: 1, step: 1, role: 'planner', provider: 'expensive', model: 'planner', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    extractStepUsage({ ts: 2000, turn: 1, step: 2, role: 'executor', provider: 'free', model: 'executor', usage: { inputTokens: 0, cacheReadTokens: 1_000_000, outputTokens: 0 } }),
    extractStepUsage({ ts: 3000, turn: 2, step: 1, role: 'planner', provider: 'cheap', model: 'planner', usage: { inputTokens: 500_000, outputTokens: 0 } }),
  ]
  const sv = calculateOrchestratorSavings(steps, { provider: 'cheap', model: 'planner' }, overrides)
  assert.ok(sv.savedUsd > 0, `expected positive savedUsd, got ${sv.savedUsd}`)
})

test('v0.8.4: counterfactual plannerOnlyUsd caps verbose Executor output at 1.5x Planner avg and normalizes Executor cache hit', () => {
  const overrides = {
    'concise/planner': { input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0 },
    'verbose/executor': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  }
  const steps = [
    extractStepUsage({ ts: 1000, turn: 1, step: 1, role: 'planner', provider: 'concise', model: 'planner', usage: { inputTokens: 5_000, cacheReadTokens: 95_000, outputTokens: 200 } }),
    extractStepUsage({ ts: 2000, turn: 1, step: 2, role: 'planner', provider: 'concise', model: 'planner', usage: { inputTokens: 5_000, cacheReadTokens: 95_000, outputTokens: 200 } }),
    extractStepUsage({ ts: 3000, turn: 1, step: 3, role: 'planner', provider: 'concise', model: 'planner', usage: { inputTokens: 5_000, cacheReadTokens: 95_000, outputTokens: 200 } }),
    // Verbose + lower-cache-hit Executor step (same route steady hit is 95%, step hit is 50%, output is 1000 vs Planner avg 200)
    extractStepUsage({ ts: 4000, turn: 1, step: 4, role: 'executor', provider: 'verbose', model: 'executor', usage: { inputTokens: 50_000, cacheReadTokens: 50_000, outputTokens: 1_000 } }),
    extractStepUsage({ ts: 5000, turn: 1, step: 5, role: 'executor', provider: 'verbose', model: 'executor', usage: { inputTokens: 50_000, cacheReadTokens: 50_000, outputTokens: 1_000 } }),
  ]
  const sv = calculateOrchestratorSavings(steps, { provider: 'concise', model: 'planner' }, overrides)
  // Planner 3 steps: 3 * (5000*2 + 95000*0.1 + 200*10)/1e6 = 3 * 0.0215 = $0.0645
  // Executor 2 steps (calibrated: 95% Planner steady hit + 300 output cap = 1.5 * 200):
  //   each step = (5000*2 + 95000*0.1 + 300*10)/1e6 = $0.0225 -> 2 * 0.0225 = $0.045
  // Total calibrated plannerOnlyUsd = $0.1095 (uncalibrated would be $0.0645 + 2*0.115 = $0.2945)
  assert.equal(Number(sv.plannerOnlyUsd.toFixed(4)), 0.1095)
})
