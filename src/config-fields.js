/**
 * Single source of truth for DSH-Orchestrator policy fields.
 *
 * Derived by:
 *   - index.js  -> static Config (schemastery) shape
 *   - storage.js -> DEFAULT_GLOBAL_CONFIG, normalization, session overrides, reset
 *   - scripts/check-docs.mjs -> docs/CONFIG.md completeness assertion
 *
 * Keep this file leaf-only (no imports) so every consumer can derive from it
 * without creating a module cycle. A field described here must be listed in
 * docs/CONFIG.md; the CI doc guard enforces that.
 */

/** Normalize legacy booleans and strings into the canonical final-review policy. */
export function normalizeFinalReview(value, fallback = 'smart') {
  if (value === true) return 'always'
  if (value === false) return 'off'
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'smart' || v === 'auto') return 'smart'
    if (v === 'always' || v === 'on' || v === 'true') return 'always'
    if (v === 'off' || v === 'never' || v === 'false') return 'off'
  }
  return fallback
}

/** Normalize executionMode ('auto' | 'inline' | 'isolated'). */
export function normalizeExecutionMode(value, fallback = 'auto') {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'auto' || v === 'inline' || v === 'isolated') return v
  }
  return fallback
}

/**
 * Policy fields persisted in global config and overridable per session.
 * `kind` drives normalization in storage.js; `min`/`max` drive both schema and UI.
 */
export const POLICY_FIELDS = Object.freeze([
  { key: 'defaultEnabled', kind: 'boolean', defaultValue: false, sessionOverridable: false, doc: 'Enable orchestration by default in new sessions.' },
  { key: 'executionMode', kind: 'executionMode', defaultValue: 'auto', sessionOverridable: true, doc: 'Execution mode: auto (Planner picks inline or isolated), inline (same session), or isolated (clean spawn subagent worker).' },
  { key: 'maxParallelWorkers', kind: 'int', defaultValue: 3, min: 1, max: 5, sessionOverridable: true, doc: 'Maximum concurrent Isolated Workers per session (1–5).' },
  { key: 'reviewEverySteps', kind: 'int', defaultValue: 0, min: 0, max: 100, sessionOverridable: true, doc: 'Periodic Planner checkpoint every N Executor steps; 0 = event-driven.' },
  { key: 'finalReview', kind: 'finalReview', defaultValue: 'smart', sessionOverridable: true, doc: 'Final Planner review: smart / always / off (legacy booleans accepted).' },
  { key: 'requireUserApproval', kind: 'boolean', defaultValue: false, sessionOverridable: true, doc: 'Ask for user approval before handing off to Executor.' },
  { key: 'enforceReadOnlyInPlan', kind: 'boolean', defaultValue: true, sessionOverridable: true, doc: 'Block mutating file tools and shell writes during Planning.' },
  { key: 'blockShellInPlan', kind: 'boolean', defaultValue: false, sessionOverridable: true, doc: 'Block all shell tools during Planning, including read-only ones.' },
  { key: 'maxHandoffsPerTurn', kind: 'int', defaultValue: 20, min: 1, max: 50, sessionOverridable: true, doc: 'Circuit breaker: max Planner→Executor handoffs per turn.' },
  { key: 'compactBeforePlannerTokens', kind: 'compact', defaultValue: 120000, min: 0, max: 500000, sessionOverridable: true, doc: 'Pre-return compact threshold on Executor before returning to Planner; 0 = off.' },
  { key: 'failoverConsecutiveErrors', kind: 'int', defaultValue: 3, min: 0, max: 10, sessionOverridable: true, doc: 'Auto-handback after N consecutive Executor tool errors; 0 = off.' },
])

/** Host-only fields: they live in schemastery config but are not persisted policies. */
export const HOST_FIELDS = Object.freeze([
  { key: 'plannerProvider', kind: 'string', doc: 'Host-config fallback Planner provider.' },
  { key: 'plannerModel', kind: 'string', doc: 'Host-config fallback Planner model.' },
  { key: 'plannerReasoningEffort', kind: 'string', doc: 'Host-config fallback Planner reasoning effort.' },
  { key: 'executorProvider', kind: 'string', doc: 'Host-config fallback Executor provider.' },
  { key: 'executorModel', kind: 'string', doc: 'Host-config fallback Executor model.' },
  { key: 'executorReasoningEffort', kind: 'string', doc: 'Host-config fallback Executor reasoning effort.' },
  { key: 'fallbackExecutorProvider', kind: 'string', doc: 'Host-config optional secondary Executor provider on 429/upstream error.' },
  { key: 'fallbackExecutorModel', kind: 'string', doc: 'Host-config optional secondary Executor model on 429/upstream error.' },
  { key: 'fallbackExecutorReasoningEffort', kind: 'string', doc: 'Host-config optional secondary Executor reasoning effort.' },
  { key: 'reviewerProvider', kind: 'string', doc: 'Host-config fallback Reviewer provider.' },
  { key: 'reviewerModel', kind: 'string', doc: 'Host-config fallback Reviewer model.' },
  { key: 'reviewerReasoningEffort', kind: 'string', doc: 'Host-config fallback Reviewer reasoning effort.' },
  { key: 'overridePersisted', kind: 'boolean', defaultValue: false, doc: 'Let host config override persisted global settings.' },
  { key: 'storageDir', kind: 'string', doc: 'Override the JSON storage directory (defaults to $DSH_HOME/storages/dsh-orchestrator).' },
])

export const POLICY_KEYS = Object.freeze(POLICY_FIELDS.map((f) => f.key))
export const SESSION_OVERRIDABLE_KEYS = Object.freeze(POLICY_FIELDS.filter((f) => f.sessionOverridable).map((f) => f.key))

/** Default global policy object derived from POLICY_FIELDS. */
export function defaultGlobalConfig() {
  const out = { planner: null, executor: null, fallbackExecutor: null, reviewer: null }
  for (const field of POLICY_FIELDS) out[field.key] = field.defaultValue
  return Object.freeze(out)
}

/** Keys that must be deleted by resetSessionOverrides. */
export { POLICY_FIELDS as RESET_SESSION_KEYS }
