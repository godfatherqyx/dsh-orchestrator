import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { OrchestratorController } from '../src/state-machine.js'
import { createOrchestratorRemote } from '../src/remote.js'

/**
 * Golden session replay regression test:
 * Synthetic/anonymized multi-phase workload combining:
 *   1. Initial planning + inline execution + rework turn
 *   2. Direct Executor mode + high-context return
 *   3. Planner switch across turns
 *   4. Long 105-step Isolated Worker wave
 * Ensures cost, orchestration tax, costPerPassedTurn, track records, and CSV export stay invariant.
 */
test('golden replay: multi-phase workload with rework, direct mode, planner switch, and 105-step worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-golden-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()

    const sid = 'session-golden-1'
    const workerId = 'worker-golden-1'
    const s = store.ensureSession(sid)
    s.enabled = true
    s.entered = true
    s.planner = { provider: 'openai', model: 'gpt-5' }
    s.executor = { provider: 'deepseek', model: 'deepseek-chat' }
    s.completedTurns = 3
    s.firstPassTurns = 2
    s.reworkTurns = 1
    s.totalHandoffs = 4

    let ts = 1796300000000
    const emit = (targetSession, event, role, route, meta = null) => {
      ts += 2000
      telemetry.recordSessionEvent(targetSession, event, role, route, meta)
    }

    // Turn 1: Planner -> Executor -> Reviewer -> Executor rework
    emit({ id: sid }, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'openai', model: 'gpt-5' } }, usage: { inputTokens: 20000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 } },
    }, 'planner', s.planner)
    for (let i = 2; i <= 5; i += 1) {
      emit({ id: sid }, {
        type: 'assistant/message',
        data: { turn: 1, step: i, message: { source: { provider: 'deepseek', model: 'deepseek-chat' } }, usage: { inputTokens: i === 2 ? 22000 : 1200, cacheReadTokens: i === 2 ? 0 : 22000, cacheWriteTokens: 0, outputTokens: 450 } },
      }, 'executor', s.executor)
    }
    emit({ id: sid }, {
      type: 'assistant/message',
      data: { turn: 1, step: 6, message: { source: { provider: 'openai', model: 'gpt-5' } }, usage: { inputTokens: 3000, cacheReadTokens: 24000, cacheWriteTokens: 0, outputTokens: 300 } },
    }, 'reviewer', s.planner)
    emit({ id: sid }, {
      type: 'assistant/message',
      data: { turn: 1, step: 7, message: { source: { provider: 'deepseek', model: 'deepseek-chat' } }, usage: { inputTokens: 1500, cacheReadTokens: 26000, cacheWriteTokens: 0, outputTokens: 400 } },
    }, 'executor', s.executor)

    // Turn 2: Direct single-mode steps (excluded from orchestrated counterfactual savings)
    for (let i = 1; i <= 3; i += 1) {
      emit({ id: sid }, {
        type: 'assistant/message',
        data: { turn: 2, step: i, message: { source: { provider: 'deepseek', model: 'deepseek-chat' } }, usage: { inputTokens: 800, cacheReadTokens: 28000, cacheWriteTokens: 0, outputTokens: 350 } },
      }, 'single', s.executor)
    }

    // Turn 3: Switch Planner to anthropic/claude-sonnet-4-5 + 105-step Isolated Worker
    const newPlanner = { provider: 'anthropic', model: 'claude-sonnet-4-5' }
    s.planner = newPlanner
    emit({ id: sid }, {
      type: 'assistant/message',
      data: { turn: 3, step: 1, message: { source: { provider: 'anthropic', model: 'claude-sonnet-4-5' } }, usage: { inputTokens: 30000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 600 } },
    }, 'planner', newPlanner)

    const workerSess = { id: workerId, header: { parentSession: sid, origin: 'subagent' } }
    for (let i = 1; i <= 105; i += 1) {
      const ctx = 15000 + i * 700
      emit(workerSess, {
        type: 'assistant/message',
        data: { turn: 1, step: i, message: { source: { provider: 'deepseek', model: 'deepseek-chat' } }, usage: { inputTokens: i === 1 ? ctx : 600, cacheReadTokens: i === 1 ? 0 : ctx - 600, cacheWriteTokens: 0, outputTokens: 350 } },
      }, 'executor', s.executor, { parentSessionId: sid, workerKind: 'isolated_worker' })
    }

    await store.flush()
    await telemetry.flush()

    const llm = { listProviders: () => [], listModels: async () => [] }
    const controller = new OrchestratorController({ store, llm })
    const remote = createOrchestratorRemote({ store, telemetry, controller, llm })

    const globalState = await remote.getState()
    const imp = globalState.impact
    assert.equal(imp.sessionCount, 1)
    assert.equal(imp.pricedSessionCount, 1)
    assert.equal(imp.billingMode, 'api')
    assert.ok(imp.savedUsd > 0, `expected positive savings, got ${imp.savedUsd}`)
    assert.ok(imp.orchestrationTaxUsd > 0, 'orchestrationTaxUsd must capture switch + reviewer + rework')
    assert.ok(imp.orchestrationTaxBreakdown.reworkUsd > 0)
    assert.ok(imp.costPerPassedTurn > 0)
    assert.equal(Number((imp.actualUsd / 3).toFixed(6)), Number(imp.costPerPassedTurn.toFixed(6)))
    assert.equal(imp.singleSteps, 3)
    assert.ok(imp.singleUsd > 0)
    assert.equal(imp.pairTrackRecords.length, 1)
    assert.equal(imp.pairTrackRecords[0].sampleSufficient, true)
    assert.equal(imp.pairTrackRecords[0].completedTurns, 3)

    const csv = await remote.exportReport('csv', sid)
    assert.equal(csv.ok, true)
    assert.match(csv.content, /ts,turn,step,role,provider,model,billingMode/)
    const rowCount = csv.content.trim().split('\n').length - 1
    assert.equal(rowCount, 116) // 7 + 3 + 1 + 105
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
