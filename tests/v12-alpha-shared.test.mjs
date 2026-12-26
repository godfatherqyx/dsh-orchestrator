// Shared v1.2 Alpha accounting contract tests (19 golden cases + B7-extra negative control).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { compareStrategyCohorts, evaluateTaskCohort } from '../src/benchmark-accounting.js'

const raw = await readFile(new URL('./fixtures/benchmark-v12-golden.json', import.meta.url))
assert.equal(
  createHash('sha256').update(raw).digest('hex'),
  'fee859e24bee57c19f69d3d2ee205015400ccc1bb81d8f58650780cfac144bfa',
)
const { price, cases } = JSON.parse(raw)
assert.equal(cases.length, 19)

const usdToMicro = (x) => (x == null ? x : Math.round(x * 1e6))

function adaptRun(row) {
  const { events, ...fields } = row
  const children = new Map()
  const steps = []
  let sessionId
  for (const e of events) {
    const s = { ...e, id: e.eventId }
    if (e.parentSessionId == null) {
      steps.push(s)
      sessionId = e.sessionId
      continue
    }
    if (!children.has(e.sessionId)) children.set(e.sessionId, [])
    children.get(e.sessionId).push(s)
  }
  const stopped = row.state === 'unstarted_budget'
  return {
    ...fields,
    sessionId,
    steps,
    started: !stopped,
    ...(stopped ? { unstartedReason: 'budget_exhausted' } : {}),
    initialDirectPassed: row.initialExternalAccepted,
    usedReview: row.reviewed,
    hadFailureThenRetried: steps.some((s, i) => s.isAttempt && steps.slice(i + 1).some((t) => !t.isAttempt && s.turn === t.turn && s.step === t.step)),
    childSessions: Array.from(children, ([sid, childSteps]) => ({ sessionId: sid, steps: childSteps })),
  }
}

function runTrial(input, order) {
  const groups = order.map((strategy) => {
    const { rows, ...g } = input[strategy]
    return evaluateTaskCohort({
      ...g,
      strategy,
      preassignedTasks: g.tasks,
      budgetCapUsd: g.batchCapMicroUsd / 1e6,
      pricingOverrides: price,
      runs: rows.map(adaptRun),
    })
  })
  const { winner, reason } = compareStrategyCohorts(groups)
  const out = { descriptiveLeader: winner, reason }
  if (reason === 'mismatched_tasks') out.reason = 'incomparable'
  if (reason === 'unpriced_steps_present') {
    const labels = new Set(groups.flatMap((g) => g.unpricedModels))
    const n = groups.reduce((v, g) => v + g.missingUsageCount, 0)
    if (n > 0 && labels.size === 1 && labels.has('missing_usage')) out.reason = 'missing_usage'
    if (n === 0 && labels.size && !labels.has('missing_usage')) out.reason = 'unpriced'
  }
  for (const g of groups) {
    out[g.strategy] = {
      knownMicroUsd: usdToMicro(g.knownSpendFloorUsd),
      spendMicroUsd: usdToMicro(g.totalSpendUsd),
      costPerDeliveryMicroUsd: usdToMicro(g.costPerVerifiedDelivery),
      uniqueEvents: g.totalStepCount,
      acceptedDelivered: g.deliveredAcceptedCount,
      denominator: g.preassignedCount,
      rescued: g.rescuedCount,
      regressed: g.regressedCount,
      falsePass: g.falsePassCount,
      pending: g.pendingExternalCount,
      unstartedBudget: g.unstartedCount,
      withinBudget: g.withinBudget,
    }
  }
  return out
}

function pickSubset(obj, ref) {
  return Object.fromEntries(
    Object.entries(ref).map(([k, v]) => [k, v && typeof v === 'object' ? pickSubset(obj[k], v) : obj[k]]),
  )
}

for (const c of cases) {
  test(`golden ${c.id}: ${c.purpose}`, () => {
    const forward = runTrial(c.input, ['B', 'C'])
    const reverse = runTrial(c.input, ['C', 'B'])
    assert.deepEqual(forward, reverse, 'order-dependent result')
    assert.deepEqual(pickSubset(forward, c.expect), c.expect)
  })
}

test('golden B7-extra: retry without initial external failure proof does not count as rescued', () => {
  const input = structuredClone(cases.find((c) => c.id === 'B7').input)
  input.C.rows[0].initialExternalAccepted = null
  for (const order of [['B', 'C'], ['C', 'B']]) {
    assert.equal(runTrial(input, order).C.rescued, 0)
  }
})

for (const [field, mutate] of Object.entries({
  tasksOrder: (g) => { g.tasks = [...g.tasks].reverse() },
  deadlineS: (g) => { g.deadlineS += 1 },
  batchCapMicroUsd: (g) => { g.batchCapMicroUsd += 1 },
  judgeVersion: (g) => { g.judgeVersion = 'j2' },
  pricingVersion: (g) => { g.pricingVersion = 'p2' },
})) {
  test(`X5-derived: reject mismatched ${field}`, () => {
    const input = structuredClone(cases.find((c) => c.id === 'X5').input)
    mutate(input.C)
    for (const order of [['B', 'C'], ['C', 'B']]) {
      const res = runTrial(input, order)
      assert.equal(res.descriptiveLeader, null, `${field}: ${JSON.stringify(res)}`)
      assert.equal(res.reason, 'incomparable')
    }
  })
}

test('unobserved completion claim controls: all-unknown, known-false, mixed, and unstarted excluded from denominator', () => {
  const mkStep = (id) => ({
    id,
    sessionId: 'root',
    turn: 1,
    step: 1,
    provider: 'fixture',
    model: 'low',
    uncachedInput: 1000,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  })
  const baseOpts = { budgetCapUsd: 1, pricingOverrides: price }

  // 1. All unobserved
  const allUnknown = evaluateTaskCohort({
    ...baseOpts,
    strategy: 'B',
    preassignedTasks: ['t'],
    runs: [{ taskId: 't', started: true, delivered: true, externalAccepted: true, steps: [mkStep('e1')] }],
  })
  assert.equal(allUnknown.claimObservedCount, 0)
  assert.equal(allUnknown.unobservedClaimCount, 1)
  assert.equal(allUnknown.falsePassCount, 0)
  assert.equal(allUnknown.falsePassOrNull, null)
  assert.equal(allUnknown.rows[0].claimObserved, false)
  assert.equal(allUnknown.rows[0].internalVerified, null)

  // 2. Explicit false is observed
  const knownFalse = evaluateTaskCohort({
    ...baseOpts,
    strategy: 'B',
    preassignedTasks: ['t'],
    runs: [{ taskId: 't', started: true, delivered: false, externalAccepted: false, claimedDone: false, steps: [mkStep('e2')] }],
  })
  assert.equal(knownFalse.claimObservedCount, 1)
  assert.equal(knownFalse.unobservedClaimCount, 0)
  assert.equal(knownFalse.falsePassCount, 0)
  assert.equal(knownFalse.falsePassOrNull, 0)
  assert.equal(knownFalse.rows[0].claimObserved, true)
  assert.equal(knownFalse.rows[0].internalVerified, false)

  // 3. Mixed known + unknown => falsePassOrNull stays null
  const mixed = evaluateTaskCohort({
    ...baseOpts,
    strategy: 'B',
    preassignedTasks: ['t1', 't2'],
    runs: [
      { taskId: 't1', started: true, delivered: true, externalAccepted: false, claimedDone: true, steps: [mkStep('e3')] },
      { taskId: 't2', started: true, delivered: true, externalAccepted: true, steps: [mkStep('e4')] },
    ],
  })
  assert.equal(mixed.claimObservedCount, 1)
  assert.equal(mixed.unobservedClaimCount, 1)
  assert.equal(mixed.falsePassCount, 1)
  assert.equal(mixed.falsePassOrNull, null)

  // 4. Unstarted excluded from claim denominator
  const withUnstarted = evaluateTaskCohort({
    ...baseOpts,
    strategy: 'B',
    preassignedTasks: ['t1', 't2'],
    runs: [
      { taskId: 't1', started: true, delivered: true, externalAccepted: true, claimedDone: false, steps: [mkStep('e5')] },
      { taskId: 't2', started: false, unstartedReason: 'budget_exhausted' },
    ],
  })
  assert.equal(withUnstarted.claimObservedCount, 1)
  assert.equal(withUnstarted.unobservedClaimCount, 0)
  assert.equal(withUnstarted.unstartedCount, 1)
  assert.equal(withUnstarted.falsePassCount, 0)
  assert.equal(withUnstarted.falsePassOrNull, 0)
})
