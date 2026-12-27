import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareStrategyCohorts, evaluateTaskCohort } from '../src/benchmark-accounting.js'

const RATES = {
  'local/cheap': { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
  'local/frontier': { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
}
const step = (id, model, tokens, role = 'executor') => ({
  id,
  ts: 1,
  turn: 1,
  step: 1,
  provider: 'local',
  model,
  role,
  uncachedInput: tokens,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
})

test('benchmark accounting: 1 row per pre-assigned task, dedup parent+child+retry, all 7 synthetic outcomes', () => {
  const preassignedTasks = ['t1-clean', 't2-rescue', 't3-blocked', 't4-false-pass', 't5-unstarted', 't6-regressed', 't7-unpriced']
  const cohort = evaluateTaskCohort({
    strategy: 'orchestrated_off',
    preassignedTasks,
    budgetCapUsd: 10,
    pricingOverrides: RATES,
    runs: [
      {
        taskId: 't1-clean',
        delivered: true,
        externalAccepted: true,
        internalVerified: true,
        steps: [step('s1', 'cheap', 100000)],
      },
      {
        taskId: 't2-rescue',
        sessionId: 'parent-2',
        delivered: true,
        externalAccepted: true,
        internalVerified: true,
        initialDirectPassed: false,
        hadFailureThenRetried: true,
        steps: [
          step('s2-parent', 'frontier', 10000, 'planner'),
          step('s2-dup', 'cheap', 50000),
          // Identical replay within the owning session deduplicates cleanly.
          step('s2-dup', 'cheap', 50000),
        ],
        childSessions: [
          {
            sessionId: 'w1',
            parentSessionId: 'parent-2',
            steps: [step('s2-child', 'cheap', 100000)],
          },
        ],
      },
      {
        taskId: 't3-blocked',
        delivered: false,
        externalAccepted: false,
        internalVerified: false,
        steps: [step('s3', 'cheap', 100000)],
      },
      {
        taskId: 't4-false-pass',
        delivered: true,
        externalAccepted: false,
        internalVerified: true,
        steps: [step('s4', 'cheap', 100000)],
      },
      {
        taskId: 't5-unstarted',
        started: false,
        unstartedReason: 'budget_exhausted',
      },
      {
        taskId: 't6-regressed',
        delivered: true,
        externalAccepted: false,
        initialDirectPassed: true,
        steps: [step('s6', 'frontier', 10000, 'planner')],
      },
      {
        taskId: 't7-unpriced',
        delivered: false,
        externalAccepted: false,
        steps: [step('s7', 'unknown-model', 50000)],
      },
    ],
  })

  // Denominator retains all 7 pre-assigned tasks (including unstarted budget-exhausted t5).
  assert.equal(cohort.preassignedCount, 7)
  assert.equal(cohort.deliveredAcceptedCount, 2)
  assert.equal(cohort.rescuedCount, 1)
  assert.equal(cohort.blockedUndeliveredCount, 2)
  assert.equal(cohort.falsePassCount, 1)
  assert.equal(cohort.regressedCount, 1)
  assert.equal(cohort.unstartedCount, 1)
  // Unpriced step withholds totalSpendUsd and costPerVerifiedDelivery while exposing known spend floor.
  assert.equal(cohort.hasUnpricedSteps, true)
  assert.equal(cohort.totalSpendUsd, null)
  assert.equal(cohort.costPerVerifiedDelivery, null)
  assert.deepEqual(cohort.unpricedModels, ['local/unknown-model'])
  // Deduplicated known spend: 0.1 + (0.1 + 0.05 + 0.1) + 0.1 + 0.1 + 0.1 = 0.65
  assert.ok(Math.abs(cohort.knownSpendFloorUsd - 0.65) < 1e-9, `got ${cohort.knownSpendFloorUsd}`)
  assert.equal(cohort.pricedStepCount, 7)
  assert.equal(cohort.totalStepCount, 8)
})

test('benchmark accounting: direct_low_cost can explicitly win ("no orchestration needed")', () => {
  const tasks = ['a', 'b', 'c']
  const direct = evaluateTaskCohort({
    strategy: 'direct_low_cost',
    preassignedTasks: tasks,
    pricingOverrides: RATES,
    runs: tasks.map((id) => ({ taskId: id, delivered: true, externalAccepted: true, claimedDone: true, steps: [step(`d-${id}`, 'cheap', 100000)] })),
  })
  const orch = evaluateTaskCohort({
    strategy: 'orchestrated_off',
    preassignedTasks: tasks,
    pricingOverrides: RATES,
    runs: tasks.map((id) => ({
      taskId: id,
      delivered: true,
      externalAccepted: true,
      claimedDone: true,
      usedReview: true,
      steps: [step(`p-${id}`, 'frontier', 50000, 'planner'), step(`e-${id}`, 'cheap', 100000)],
    })),
  })
  const cmp = compareStrategyCohorts([orch, direct])
  assert.equal(cmp.winner, 'direct_low_cost')
  assert.equal(cmp.reason, 'no_orchestration_needed')
})

test('benchmark accounting: comparison withholds winner when any cohort has unpriced steps', () => {
  const tasks = ['a']
  const direct = evaluateTaskCohort({
    strategy: 'direct_low_cost',
    preassignedTasks: tasks,
    pricingOverrides: RATES,
    runs: [{ taskId: 'a', delivered: true, externalAccepted: true, steps: [step('x', 'no-price', 1000)] }],
  })
  const cmp = compareStrategyCohorts([direct])
  assert.equal(cmp.winner, null)
  assert.equal(cmp.reason, 'unpriced_steps_present')
})
