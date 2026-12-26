// Offline task-level benchmark accounting & strategy cohort comparator.
// Zero paid LLM calls. Enforces the invariants from docs/strategy/PROJECT-GOALS.zh.md:
//   - 1 row = 1 pre-assigned task (denominator never shrinks when tasks go unstarted)
//   - parent + child worker + retry + review costs deduplicated by entry id/session
//   - internal `verified` / `exitCode: 0` NEVER substitutes for independent external acceptance
//   - unpriced steps withhold net cost-per-verified-delivery claims (known spend floor only)
//   - "direct_low_cost" (no orchestration needed) is a valid winning verdict

import { calculateStepsCost } from './pricing.js'

function stepDedupKey(sessionId, step, idx) {
  if (step?.id) return String(step.id)
  if (step?.ts != null && step?.turn != null && step?.step != null) {
    return `${sessionId}|${step.ts}|${step.turn}|${step.step}|${step.provider || ''}|${step.model || ''}|${step.isAttempt ? 1 : 0}`
  }
  return `${sessionId}|idx:${idx}`
}

/**
 * Classify a single pre-assigned task row strictly from independent external acceptance
 * and delivery status. Internal verification claims only distinguish `false_pass` from
 * `blocked_error_undelivered`.
 */
export function classifyTaskOutcome(run) {
  if (!run || run.started === false || run.unstartedReason === 'budget_exhausted') {
    return 'unstarted_budget_exhausted'
  }
  const delivered = Boolean(run.delivered)
  const externallyAccepted = run.externalAccepted === true
  const internalClaimedDone = Boolean(run.internalVerified || run.claimedDone)
  const initialDirectWouldPass = run.initialDirectPassed === true

  if (delivered && externallyAccepted) {
    if (run.usedReview || run.hadFailureThenRetried || run.escalated) {
      return 'rescued_and_delivered'
    }
    return 'correct_skip_review'
  }
  if (initialDirectWouldPass && !externallyAccepted) {
    return 'regressed_by_orchestration'
  }
  if (internalClaimedDone && !externallyAccepted) {
    return 'false_pass'
  }
  return 'blocked_error_undelivered'
}

/**
 * Roll up one strategy's runs against a fixed pre-assigned task list.
 */
export function evaluateTaskCohort({
  strategy = 'unknown',
  preassignedTasks = [],
  runs = [],
  budgetCapUsd = null,
  pricingOverrides = {},
  runtimeCosts = {},
} = {}) {
  const taskIds = Array.isArray(preassignedTasks)
    ? preassignedTasks.map((t) => (typeof t === 'string' ? t : t?.id)).filter(Boolean)
    : []
  const runByTask = new Map()
  for (const r of Array.isArray(runs) ? runs : []) {
    if (r?.taskId) runByTask.set(r.taskId, r)
  }

  const rows = []
  let totalKnownUsd = 0
  let totalPricedSteps = 0
  let totalSteps = 0
  let deliveredAcceptedCount = 0
  let rescuedCount = 0
  let regressedCount = 0
  let falsePassCount = 0
  let blockedUndeliveredCount = 0
  let unstartedCount = 0
  let totalHumanInterventions = 0
  let totalWaitMs = 0
  const unpricedModels = new Set()

  for (const taskId of taskIds) {
    const run = runByTask.get(taskId) || { taskId, started: false, unstartedReason: 'budget_exhausted' }
    const outcome = classifyTaskOutcome(run)

    // Deduplicate steps across parent session, child worker sessions, retries, and reviews.
    const seen = new Set()
    const uniqueSteps = []
    const stepGroups = []
    if (Array.isArray(run.steps)) stepGroups.push({ sid: run.sessionId || taskId, steps: run.steps })
    for (const child of Array.isArray(run.childSessions) ? run.childSessions : []) {
      if (Array.isArray(child?.steps)) {
        stepGroups.push({ sid: child.sessionId || `${taskId}:child`, steps: child.steps })
      }
    }
    for (const group of stepGroups) {
      for (let i = 0; i < group.steps.length; i += 1) {
        const st = group.steps[i]
        const dk = stepDedupKey(group.sid, st, i)
        if (seen.has(dk)) continue
        seen.add(dk)
        uniqueSteps.push(st)
      }
    }

    const cost = calculateStepsCost(uniqueSteps, pricingOverrides, runtimeCosts)
    const rowHasUnpriced = Array.isArray(cost.unpricedModels) && cost.unpricedModels.length > 0
    for (const m of cost.unpricedModels || []) unpricedModels.add(m)
    const rowPricedSteps = uniqueSteps.filter((st) => {
      const mk = st?.provider && st?.model ? `${st.provider}/${st.model}` : (st?.model || st?.provider || 'unknown')
      return !cost.unpricedModels?.includes(mk)
    }).length

    totalKnownUsd += cost.totalUsd
    totalPricedSteps += rowPricedSteps
    totalSteps += uniqueSteps.length
    totalHumanInterventions += Number(run.humanInterventions) || 0
    totalWaitMs += Number(run.waitMs) || 0

    if (outcome === 'correct_skip_review' || outcome === 'rescued_and_delivered') {
      deliveredAcceptedCount += 1
      if (outcome === 'rescued_and_delivered') rescuedCount += 1
    } else if (outcome === 'regressed_by_orchestration') {
      regressedCount += 1
    } else if (outcome === 'false_pass') {
      falsePassCount += 1
    } else if (outcome === 'unstarted_budget_exhausted') {
      unstartedCount += 1
    } else {
      blockedUndeliveredCount += 1
    }

    rows.push({
      taskId,
      outcome,
      delivered: outcome === 'correct_skip_review' || outcome === 'rescued_and_delivered',
      externalAccepted: run.externalAccepted === true,
      internalVerified: Boolean(run.internalVerified || run.claimedDone),
      knownSpendUsd: cost.totalUsd,
      hasUnpricedSteps: rowHasUnpriced,
      stepCount: uniqueSteps.length,
      pricedStepCount: rowPricedSteps,
      humanInterventions: Number(run.humanInterventions) || 0,
      waitMs: Number(run.waitMs) || 0,
    })
  }

  const preassignedCount = taskIds.length
  const hasUnpricedSteps = unpricedModels.size > 0
  const deliveryRate = preassignedCount > 0 ? deliveredAcceptedCount / preassignedCount : null
  const withinBudget = budgetCapUsd == null || (!hasUnpricedSteps && totalKnownUsd <= budgetCapUsd)

  return {
    strategy,
    preassignedCount,
    deliveredAcceptedCount,
    deliveryRate,
    rescuedCount,
    regressedCount,
    falsePassCount,
    blockedUndeliveredCount,
    unstartedCount,
    knownSpendFloorUsd: totalKnownUsd,
    totalSpendUsd: hasUnpricedSteps ? null : totalKnownUsd,
    costPerVerifiedDelivery: (!hasUnpricedSteps && deliveredAcceptedCount > 0)
      ? totalKnownUsd / deliveredAcceptedCount
      : null,
    hasUnpricedSteps,
    unpricedModels: [...unpricedModels].sort(),
    pricedStepCount: totalPricedSteps,
    totalStepCount: totalSteps,
    humanInterventions: totalHumanInterventions,
    totalWaitMs,
    withinBudget,
    rows,
  }
}

/**
 * Compare strategy cohorts under identical pre-assigned tasks & budget caps.
 * Explicitly permits `direct_low_cost` ("no orchestration needed") to win when
 * it delivers at least as many externally accepted tasks at lower or equal cost.
 */
export function compareStrategyCohorts(cohorts = []) {
  const list = Array.isArray(cohorts) ? cohorts : []
  if (list.length === 0) return { winner: null, reason: 'no_cohorts', ranking: [] }
  if (list.some((c) => c.hasUnpricedSteps)) {
    return {
      winner: null,
      reason: 'unpriced_steps_present',
      ranking: list.map((c) => ({
        strategy: c.strategy,
        deliveredAcceptedCount: c.deliveredAcceptedCount,
        deliveryRate: c.deliveryRate,
        knownSpendFloorUsd: c.knownSpendFloorUsd,
        hasUnpricedSteps: c.hasUnpricedSteps,
      })),
    }
  }
  const ranked = list.slice().sort((a, b) => {
    if (b.deliveredAcceptedCount !== a.deliveredAcceptedCount) return b.deliveredAcceptedCount - a.deliveredAcceptedCount
    if (a.falsePassCount !== b.falsePassCount) return a.falsePassCount - b.falsePassCount
    if (a.totalSpendUsd !== b.totalSpendUsd) return a.totalSpendUsd - b.totalSpendUsd
    if (a.humanInterventions !== b.humanInterventions) return a.humanInterventions - b.humanInterventions
    return a.totalWaitMs - b.totalWaitMs
  })
  const top = ranked[0]
  const reason = top.strategy === 'direct_low_cost'
    ? 'no_orchestration_needed'
    : 'higher_verified_delivery_or_lower_cost'
  return { winner: top.strategy, reason, ranking: ranked }
}
