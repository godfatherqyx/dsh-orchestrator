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
    if (run.initialDirectPassed === true) {
      return 'correct_skip_review'
    }
    if (run.usedReview || run.hadFailureThenRetried || run.escalated) {
      return 'rescued_and_delivered'
    }
    return 'correct_skip_review'
  }
  if (run.externalAccepted === null || run.externalAccepted === undefined) {
    return 'pending_external_verification'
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
  const runsByTask = new Map()
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r?.taskId) continue
    if (!runsByTask.has(r.taskId)) runsByTask.set(r.taskId, [])
    runsByTask.get(r.taskId).push(r)
  }

  const rows = []
  let totalKnownUsd = 0
  let totalPricedSteps = 0
  let totalSteps = 0
  let deliveredAcceptedCount = 0
  let rescuedCount = 0
  let regressedCount = 0
  let falsePassCount = 0
  let pendingExternalCount = 0
  let blockedUndeliveredCount = 0
  let unstartedCount = 0
  let missingUsageCount = 0
  let totalHumanInterventions = 0
  let totalWaitMs = 0
  const unpricedModels = new Set()

  for (const taskId of taskIds) {
    const taskRuns = runsByTask.get(taskId) || [{ taskId, started: false, unstartedReason: 'budget_exhausted' }]
    const sortedRuns = taskRuns.slice().sort((a, b) => (Number(a.attempt) || 0) - (Number(b.attempt) || 0))
    const finalRun = sortedRuns[sortedRuns.length - 1]
    const outcome = classifyTaskOutcome(finalRun)

    // Deduplicate and merge steps across ALL attempts, parent session, child worker sessions, retries, and reviews.
    const seen = new Set()
    const uniqueSteps = []
    const stepGroups = []
    for (const r of sortedRuns) {
      if (Array.isArray(r.steps)) stepGroups.push({ sid: r.sessionId || `${taskId}:a${r.attempt || 0}`, steps: r.steps })
      for (const child of Array.isArray(r.childSessions) ? r.childSessions : []) {
        if (Array.isArray(child?.steps)) {
          stepGroups.push({ sid: child.sessionId || `${taskId}:child`, steps: child.steps })
        }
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

    const started = sortedRuns.some((r) => r && r.started !== false && r.unstartedReason !== 'budget_exhausted')
    const missingUsage = started && uniqueSteps.length === 0
    if (missingUsage) missingUsageCount += 1

    const cost = calculateStepsCost(uniqueSteps, pricingOverrides, runtimeCosts)
    const rowHasUnpriced = missingUsage || (Array.isArray(cost.unpricedModels) && cost.unpricedModels.length > 0)
    for (const m of cost.unpricedModels || []) unpricedModels.add(m)
    if (missingUsage) unpricedModels.add('missing_usage')
    const rowPricedSteps = uniqueSteps.filter((st) => {
      const mk = st?.provider && st?.model ? `${st.provider}/${st.model}` : (st?.model || st?.provider || 'unknown')
      return !cost.unpricedModels?.includes(mk)
    }).length

    totalKnownUsd += cost.totalUsd
    totalPricedSteps += rowPricedSteps
    totalSteps += uniqueSteps.length
    totalHumanInterventions += sortedRuns.reduce((acc, r) => acc + (Number(r.humanInterventions) || 0), 0)
    totalWaitMs += sortedRuns.reduce((acc, r) => acc + (Number(r.waitMs) || 0), 0)

    if (outcome === 'correct_skip_review' || outcome === 'rescued_and_delivered') {
      deliveredAcceptedCount += 1
      if (outcome === 'rescued_and_delivered') rescuedCount += 1
    } else if (outcome === 'pending_external_verification') {
      pendingExternalCount += 1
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
      externalAccepted: finalRun.externalAccepted === true,
      internalVerified: Boolean(finalRun.internalVerified || finalRun.claimedDone),
      knownSpendUsd: cost.totalUsd,
      hasUnpricedSteps: rowHasUnpriced,
      stepCount: uniqueSteps.length,
      pricedStepCount: rowPricedSteps,
      humanInterventions: sortedRuns.reduce((acc, r) => acc + (Number(r.humanInterventions) || 0), 0),
      waitMs: sortedRuns.reduce((acc, r) => acc + (Number(r.waitMs) || 0), 0),
    })
  }

  const preassignedCount = taskIds.length
  const hasUnpricedSteps = unpricedModels.size > 0 || missingUsageCount > 0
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
    pendingExternalCount,
    blockedUndeliveredCount,
    unstartedCount,
    missingUsageCount,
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
  const summaryRows = (items) => items.map((c) => ({
    strategy: c.strategy,
    deliveredAcceptedCount: c.deliveredAcceptedCount,
    deliveryRate: c.deliveryRate,
    knownSpendFloorUsd: c.knownSpendFloorUsd,
    hasUnpricedSteps: c.hasUnpricedSteps,
    withinBudget: c.withinBudget,
  }))
  const taskSetKey = (c) => (Array.isArray(c.rows) ? c.rows.map((r) => r.taskId).sort().join('\0') : '')
  const refKey = taskSetKey(list[0])
  if (list.some((c) => taskSetKey(c) !== refKey)) {
    return { winner: null, reason: 'mismatched_tasks', ranking: summaryRows(list) }
  }
  if (list.some((c) => c.hasUnpricedSteps || c.missingUsageCount > 0)) {
    return { winner: null, reason: 'unpriced_steps_present', ranking: summaryRows(list) }
  }
  if (list.some((c) => c.withinBudget === false)) {
    return { winner: null, reason: 'over_budget', ranking: summaryRows(list) }
  }
  const cmp = (a, b) => {
    if (b.deliveredAcceptedCount !== a.deliveredAcceptedCount) return b.deliveredAcceptedCount - a.deliveredAcceptedCount
    if (a.falsePassCount !== b.falsePassCount) return a.falsePassCount - b.falsePassCount
    if (a.totalSpendUsd !== b.totalSpendUsd) return a.totalSpendUsd - b.totalSpendUsd
    if (a.humanInterventions !== b.humanInterventions) return a.humanInterventions - b.humanInterventions
    return a.totalWaitMs - b.totalWaitMs
  }
  const ranked = list.slice().sort(cmp)
  if (ranked.length >= 2 && cmp(ranked[0], ranked[1]) === 0) {
    return { winner: null, reason: 'tie', ranking: ranked }
  }
  const top = ranked[0]
  const reason = top.strategy === 'direct_low_cost'
    ? 'no_orchestration_needed'
    : 'higher_verified_delivery_or_lower_cost'
  return { winner: top.strategy, reason, ranking: ranked }
}
