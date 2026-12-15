import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  analyzePlanCoverage,
  buildCleanSlateBrief,
  computePairTrackRecords,
  detectSuggestedVerifyCommand,
  detectTouchedTestFiles,
  evaluateContextCooling,
  evaluateSessionBudget,
  evaluateStallRisk,
  evaluateWorkerSplitAdvice,
  isTestFilePath,
} from '../src/policy.js'
import { csvEscape, exportTelemetryReport } from '../src/export.js'
import { TelemetryStore } from '../src/telemetry.js'
import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { calculateOrchestratorSavings, detectBillingMode, evaluatePairEconomics } from '../src/pricing.js'

test('policy: plan coverage, test integrity guard, cooling, stall, budget, split advice, brief & track records', async () => {
  assert.equal(isTestFilePath('src/app.js'), false)
  assert.equal(isTestFilePath('tests/app.test.mjs'), true)
  assert.equal(isTestFilePath('src/__tests__/foo.ts'), true)
  assert.equal(isTestFilePath('spec/bar.spec.js'), true)
  // Go, Python, Java, Kotlin, C#, Ruby conventions + negative false-positive checks
  assert.equal(isTestFilePath('pkg/auth/handler_test.go'), true)
  assert.equal(isTestFilePath('test_auth.py'), true)
  assert.equal(isTestFilePath('src/app/auth_test.py'), true)
  assert.equal(isTestFilePath('src/main/java/OrderServiceTest.java'), true)
  assert.equal(isTestFilePath('AuthTests.kt'), true)
  assert.equal(isTestFilePath('BillingTests.cs'), true)
  assert.equal(isTestFilePath('models/user_spec.rb'), true)
  assert.equal(isTestFilePath('models/user_test.rb'), true)
  assert.equal(isTestFilePath('src/attestation.js'), false)
  assert.equal(isTestFilePath('src/contest.py'), false)
  assert.equal(isTestFilePath('src/latest.go'), false)
  assert.equal(isTestFilePath('src/protest.java'), false)

  const cov = analyzePlanCoverage(
    ['src/a.js', 'src/b.js'],
    ['/repo/src/a.js', '/repo/tests/a.test.js', '/repo/src/extra.js'],
    '/repo',
  )
  assert.deepEqual(cov.coveredTargetFiles, ['src/a.js'])
  assert.deepEqual(cov.missedTargetFiles, ['src/b.js'])
  assert.deepEqual(cov.outOfBoundsFiles, ['tests/a.test.js', 'src/extra.js'])
  assert.equal(cov.coverageRate, 0.5)

  const tAudit = detectTouchedTestFiles(
    ['/repo/src/a.js', '/repo/tests/a.test.js', '/repo/tests/b.test.js'],
    ['src/a.js', 'tests/b.test.js'],
    '/repo',
  )
  assert.deepEqual(tAudit.declaredTestFiles, ['tests/b.test.js'])
  assert.deepEqual(tAudit.undeclaredTestFiles, ['tests/a.test.js'])

  const cooling = evaluateContextCooling({
    billedInput: 135000,
    lastPlannerStepTs: 1000,
    now: 1000 + 360000,
  })
  assert.equal(cooling.cooled, true)
  assert.equal(cooling.suggestSlim, true)
  assert.equal(cooling.idleSec, 360)

  const stall = evaluateStallRisk({
    reviewRoundsInTurn: 2,
    toolFailureCounts: new Map([['bash:npm test', 2]]),
  }, { handoffsInTurn: 3 })
  assert.equal(stall.stalled, true)
  assert.match(stall.reason, /2 rework/)

  const splitHint = evaluateWorkerSplitAdvice({
    targetFiles: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'],
    mode: 'isolated',
    maxParallelWorkers: 3,
  })
  assert.match(splitHint, /8 targetFiles/)

  const budgetWarn = evaluateSessionBudget({ actualUsd: 4.1, plannerSteps: 10, budgetUsd: 5, budgetPlannerSteps: 20 })
  assert.equal(budgetWarn.warning, true)
  assert.equal(budgetWarn.exceeded, false)
  const budgetOver = evaluateSessionBudget({ actualUsd: 5.5, plannerSteps: 22, budgetUsd: 5, budgetPlannerSteps: 20 })
  assert.equal(budgetOver.exceeded, true)

  const brief = buildCleanSlateBrief({
    sessionId: 'sess-brief-1',
    session: { activePlanSummary: 'Fix bug', activePlan: '- Edit src/a.js', verification: { command: 'npm test', status: 'failed' } },
    runtime: {
      workspaceRoot: '/repo',
      targetFiles: ['src/a.js', 'src/b.js'],
      modifiedFiles: new Set(['/repo/src/a.js', '/repo/tests/a.test.js']),
      isolatedWorkerModifiedFiles: new Set(),
      reviewRoundsInTurn: 2,
      lastExecutorError: { message: 'AssertionError' },
    },
    effective: {
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    },
    telemetrySummary: { stepCount: 14, cacheHitRate: 0.91 },
  })
  assert.match(brief, /Clean-Slate Handoff Brief/)
  assert.match(brief, /Missed Targets.*src\/b\.js/)
  assert.match(brief, /Touched Test Files.*tests\/a\.test\.js/)

  const tracks = computePairTrackRecords([
    {
      enabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      completedTurns: 4,
      firstPassTurns: 3,
      telemetry: { billedInputTokens: 100000, cacheReadTokens: 92000, byRole: { executor: { stepCount: 40, avgDurationMs: 2500 } } },
      savings: { savedUsd: 2.5 },
    },
    {
      enabled: true,
      planner: { provider: 'google', model: 'gemini-4-neon' },
      executor: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
      completedTurns: 1,
      firstPassTurns: 1,
      telemetry: { billedInputTokens: 20000, cacheReadTokens: 15000, byRole: { executor: { stepCount: 5, avgDurationMs: 1800 } } },
      savings: { savedUsd: 0.4 },
    },
  ])
  assert.equal(tracks.length, 2)
  assert.equal(tracks[0].sampleSufficient, true)
  assert.equal(tracks[0].firstPassRate, 0.75)
  assert.equal(tracks[1].sampleSufficient, false)

  // detectSuggestedVerifyCommand across repo types
  const root = await mkdtemp(join(tmpdir(), 'dsh-verify-detect-'))
  try {
    const nodeDir = join(root, 'node-pnpm')
    await mkdir(nodeDir, { recursive: true })
    await writeFile(join(nodeDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    await writeFile(join(nodeDir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    assert.deepEqual(detectSuggestedVerifyCommand(nodeDir), { command: 'pnpm test', source: 'package.json' })

    const pyDir = join(root, 'py-app')
    await mkdir(pyDir, { recursive: true })
    await writeFile(join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n')
    assert.deepEqual(detectSuggestedVerifyCommand(pyDir), { command: 'pytest', source: 'python' })

    const laravelDir = join(root, 'laravel-app')
    await mkdir(laravelDir, { recursive: true })
    await writeFile(join(laravelDir, 'composer.json'), '{}')
    await writeFile(join(laravelDir, 'artisan'), '')
    assert.deepEqual(detectSuggestedVerifyCommand(laravelDir), { command: 'php artisan test', source: 'composer' })

    const goDir = join(root, 'go-app')
    await mkdir(goDir, { recursive: true })
    await writeFile(join(goDir, 'go.mod'), 'module example.com/demo\n')
    assert.deepEqual(detectSuggestedVerifyCommand(goDir), { command: 'go test ./...', source: 'go.mod' })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('export: RFC 4180 CSV escaping and JSON/CSV telemetry reports', async () => {
  assert.equal(csvEscape('plain'), 'plain')
  assert.equal(csvEscape('a,b'), '"a,b"')
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""')

  const csvAll = exportTelemetryReport({
    format: 'csv',
    scope: 'all',
    sessions: [{
      sessionId: 's-1',
      updatedAt: 1700000000000,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      billingMode: 'api',
      completedTurns: 2,
      firstPassTurns: 2,
      costPerPassedTurn: 0.125,
      telemetry: { stepCount: 10, executorOffloadRate: 0.8, byRole: { executor: { stepCount: 8 } } },
      savings: { actualUsd: 0.25, plannerOnlyUsd: 1.5, switchTaxUsd: 0.05, orchestrationTaxUsd: 0.07, savedUsd: 1.25 },
    }],
  })
  assert.equal(csvAll.ok, true)
  assert.match(csvAll.content, /sessionId,updatedAt,planner,executor/)
  assert.match(csvAll.content, /s-1,.*openai\/gpt-6\.2-sol,workbuddy\/hy4flash-free,api,10,8/)

  const jsonSess = exportTelemetryReport({
    format: 'json',
    scope: 'session',
    sessionId: 's-1',
    sessionDetail: { sessionId: 's-1', billingMode: 'token-plan', steps: [{ ts: 1, turn: 1, step: 1, role: 'planner' }] },
  })
  assert.equal(jsonSess.ok, true)
  assert.equal(jsonSess.filename, 'dsh-orchestrator-s-1.json')
  const parsed = JSON.parse(jsonSess.content)
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(parsed.version, pkg.version)
  assert.equal(parsed.session.billingMode, 'token-plan')
})

test('WAL persistence: recovers un-flushed steps after crash, dedupes, ignores corrupt tail, and compacts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wal-'))
  try {
    const t1 = new TelemetryStore({ storageDir: dir })
    await t1.load()

    // Record two steps and wait only for WAL append queue without calling flush()
    t1.recordSessionEvent({ id: 'sess-wal-1' }, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { source: { provider: 'openai', model: 'gpt-5' } },
        usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200 },
      },
    }, 'planner')
    t1.recordSessionEvent({ id: 'sess-wal-1' }, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { source: { provider: 'deepseek', model: 'deepseek-chat' } },
        usage: { inputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 150 },
      },
    }, 'executor')
    // Clear debounce timer to simulate sudden process crash before telemetry.json snapshot
    if (t1._saveTimer) clearTimeout(t1._saveTimer)
    await t1._writeQueue

    // Append a truncated/corrupt tail line to WAL
    await appendFile(t1.walPath, '{"sid":"sess-wal-1","entry":\n', 'utf8')

    // Cold reload into fresh TelemetryStore
    const t2 = new TelemetryStore({ storageDir: dir })
    await t2.load()
    assert.equal(t2.getHealth().walReplayedCount, 2)
    const recovered = t2.getSessionTelemetry('sess-wal-1')
    assert.equal(recovered.steps.length, 2)
    assert.equal(recovered.steps[0].role, 'planner')
    assert.equal(recovered.steps[1].role, 'executor')

    // WAL should be removed after compaction during load()
    await assert.rejects(() => stat(t2.walPath), { code: 'ENOENT' })
    const rawJson = JSON.parse(await readFile(t2.filePath, 'utf8'))
    assert.equal(rawJson.sessions['sess-wal-1'].steps.length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('cold restart reconciles persisted activeWorkers & direct_exit auto-slims high context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-reconcile-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()

    const s1 = store.ensureSession('sess-alive')
    s1.enabled = true
    s1.activeWorkers = [{
      workerId: 'w-alive-1',
      name: 'w-alive-1',
      summary: 'Running worker',
      executor: 'workbuddy/hy4flash-free',
      targetFiles: ['src/a.js'],
      verifyCommand: 'npm test',
      startedAt: Date.now() - 5000,
    }]
    const s2 = store.ensureSession('sess-dead')
    s2.enabled = true
    s2.activeWorkers = [{
      workerId: 'w-dead-1',
      name: 'w-dead-1',
      summary: 'Lost worker',
      executor: 'workbuddy/hy4flash-free',
      targetFiles: ['src/b.js'],
      verifyCommand: '',
      startedAt: Date.now() - 10000,
    }]

    const mockSubagents = {
      getProvider: () => ({ name: 'spawn' }),
      getStatus: (id) => (id === 'w-alive-1' ? { status: 'running' } : null),
    }
    let compactedCalls = 0
    const mockCompaction = {
      compactNow: async () => {
        compactedCalls += 1
        return { shadowedTokenCount: 110000 }
      },
    }
    const llm = {
      listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
      listModels: async (prov) => prov === 'openai'
        ? [{ id: 'gpt-5', name: 'GPT-5' }]
        : [{ id: 'hy4flash-free', name: 'HY4 Flash Free' }],
    }

    const controller = new OrchestratorController({
      store,
      llm,
      getSubagents: () => mockSubagents,
      getCompaction: () => mockCompaction,
    })

    const count = controller.reconcileColdRestart()
    assert.equal(count, 2)
    const aliveList = controller.workers.listForParent('sess-alive')
    assert.equal(aliveList.length, 1)
    assert.equal(aliveList[0].status, 'running')
    assert.equal(aliveList[0].reattached, true)

    const deadList = controller.workers.listForParent('sess-dead')
    assert.equal(deadList.length, 1)
    assert.equal(deadList[0].status, 'interrupted_restart')

    // Test direct_exit auto pre-slim at >= 100K
    const agent = {
      id: 'sess-direct-exit',
      status: 'idle',
      model: { select() {} },
      steer() {},
      followup() {},
    }
    controller.onAgentCreated(agent)
    const remote = createOrchestratorRemote({
      store,
      telemetry,
      controller,
      llm,
      getAgents: () => [agent],
      getAgent: (id) => (id === 'sess-direct-exit' ? agent : undefined),
      syncAgentModelForPhase: (a) => controller.syncAgentModelForPhase(a),
    })
    await remote.updateSession('sess-direct-exit', {
      enabled: true,
      planner: { provider: 'openai', model: 'gpt-5' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      directExecutor: true,
    })
    controller._runtimeFor('sess-direct-exit').lastBilledInput = 130000
    const exitRes = await remote.updateSession('sess-direct-exit', { directExecutor: false })
    assert.equal(exitRes.ok, true)
    assert.equal(exitRes.preSwitchCompacted, true)
    assert.equal(compactedCalls, 1)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('pricing: detectBillingMode, orchestrationTaxUsd breakdown, and empirical evaluatePairEconomics', () => {
  assert.equal(detectBillingMode('workbuddy', 'hy4flash-free'), 'free')
  assert.equal(detectBillingMode('qwen-token-plan-cn', 'qwen4-max'), 'token-plan')
  assert.equal(detectBillingMode('openai', 'gpt-5'), 'api')
  assert.equal(detectBillingMode('openai', 'gpt-5', null, 'token-plan'), 'token-plan')

  const steps = [
    { ts: 1, turn: 1, step: 1, role: 'planner', provider: 'openai', model: 'gpt-5', uncachedInput: 10000, cacheRead: 0, cacheWrite: 0, billedInput: 10000, output: 300 },
    { ts: 2, turn: 1, step: 2, role: 'executor', provider: 'deepseek', model: 'deepseek-chat', uncachedInput: 10000, cacheRead: 0, cacheWrite: 0, billedInput: 10000, output: 500 },
    { ts: 3, turn: 1, step: 3, role: 'reviewer', provider: 'openai', model: 'gpt-5', uncachedInput: 1000, cacheRead: 9500, cacheWrite: 0, billedInput: 10500, output: 200 },
    { ts: 4, turn: 1, step: 4, role: 'executor', provider: 'deepseek', model: 'deepseek-chat', uncachedInput: 500, cacheRead: 10500, cacheWrite: 0, billedInput: 11000, output: 400 },
  ]
  const sav = calculateOrchestratorSavings(steps, { provider: 'openai', model: 'gpt-5' })
  assert.ok(typeof sav.orchestrationTaxUsd === 'number' && sav.orchestrationTaxUsd > 0)
  assert.ok(sav.orchestrationTaxBreakdown.reviewerUsd > 0)
  assert.ok(sav.orchestrationTaxBreakdown.reworkUsd > 0)
  assert.equal(
    Number((sav.orchestrationTaxBreakdown.switchTaxUsd + sav.orchestrationTaxBreakdown.reviewerUsd + sav.orchestrationTaxBreakdown.reworkUsd).toFixed(8)),
    Number(sav.orchestrationTaxUsd.toFixed(8)),
  )

  const eco = evaluatePairEconomics(
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'deepseek', model: 'deepseek-chat' },
    {},
    {},
    120000,
    { empirical: true, steadyHitRate: 0.92, avgOutputTokens: 800, firstPassRate: 0.5 },
  )
  assert.equal(eco.empirical, true)
  assert.equal(eco.steadyHitRateUsed, 0.92)
  assert.equal(eco.avgOutputTokensUsed, 800)
  assert.ok(eco.reworkAdjustedBreakEvenSteps >= eco.breakEvenSteps * 2)
})
