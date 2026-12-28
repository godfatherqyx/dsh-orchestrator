import { formatRoute } from './catalog.js'
import { normalizeEffectiveCheckCwd } from './contract.js'

export const CONTRACT_APPROVAL_QUESTION_ID = 'orchestrator-plan-review'
export const CONTRACT_APPROVE_LABEL = 'Approve'
export const CONTRACT_KEEP_PLANNING_LABEL = 'Keep planning'

/**
 * Resolve the actual route that will execute a contract:
 * when `owner !== 'self'` and a 429 fallback executor is active on `rt`,
 * prefer `rt.activeExecutorRoute` so approval prompts and pinning always match reality.
 */
export function resolveActiveContractRoute(owner, effective, rt = null) {
  if (owner === 'self') return effective?.planner || null
  return rt?.activeExecutorRoute || effective?.executor || null
}

/**
 * Format a contract approval `detail` block showing:
 * - write targets,
 * - item -> check mapping,
 * - every check with explicit effective cwd and command (or late-bind status),
 * - standalone repo-wide regression `verifyCommand` when configured.
 */
export function formatContractApprovalDetail(contract, planText = '') {
  const targets = Array.isArray(contract?.writeTargets) && contract.writeTargets.length > 0
    ? contract.writeTargets.join(', ')
    : '(none)'
  const items = Array.isArray(contract?.items) ? contract.items : []
  const itemSummary = items.length > 0
    ? `\nItems: ${items.map((it) => `${it.id}->[${(Array.isArray(it.checks) ? it.checks : []).join(',')}]`).join(', ')}`
    : ''
  const checks = Array.isArray(contract?.checks) ? contract.checks : []
  const checkParts = checks.map((c) => {
    const cwdPart = `cwd: ${normalizeEffectiveCheckCwd(c.cwd)}`
    const cmdPart = c.command ? `: ${c.command}` : ' [late-bind pending]'
    return `${c.id}(${c.when}, ${cwdPart})${cmdPart}`
  })
  if (typeof contract?.verifyCommand === 'string' && contract.verifyCommand.trim()) {
    checkParts.push(`repo_regression(after, cwd: .): ${contract.verifyCommand.trim()}`)
  }
  return `Targets: ${targets}${itemSummary}\nChecks: ${checkParts.join(' | ')}${planText}`
}

/**
 * Build the approval question payload for `userQuestions.ask`.
 */
export function buildContractApprovalQuestion(contract, owner, route, planText = '', scopeOnly = false) {
  return {
    id: CONTRACT_APPROVAL_QUESTION_ID,
    header: 'Orchestrator Contract Approval',
    question: `Approve ${scopeOnly ? 'scope only for ' : ''}${owner} (${formatRoute(route)}) for ${contract.summary}?`,
    detail: formatContractApprovalDetail(contract, planText),
    options: [
      { label: CONTRACT_APPROVE_LABEL, description: scopeOnly ? 'Approve scope only; no shell permission.' : `Approve ${owner} execution.` },
      { label: CONTRACT_KEEP_PLANNING_LABEL, description: 'Stay in Planning and revise.' },
    ],
  }
}

/**
 * Clear any stale turn-level `contractApprovalInvalid` veto once a newer attempt
 * cleanly completes context validation and activates a contract or binding.
 */
export function clearApprovalInvalidForNewAttempt(rt) {
  if (!rt) return
  rt.contractApprovalInvalid = false
}

/**
 * Determine whether a contract resubmission can proceed past a prior rejected
 * `checkPlanGate` so revised/shrunk plans get re-sent for fresh approval rather
 * than deadlocking against the old gate while still keeping shell execution blocked.
 */
export function shouldAllowRevisedPlanSubmission(rt, { hasCandidateChecks = false } = {}) {
  return Boolean(rt?.checkPlanGate && hasCandidateChecks)
}
