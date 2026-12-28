/**
 * Single source of truth for DSH-Orchestrator policy fields.
 *
 * Derived by:
 *   - index.js  -> static Config (schemastery) shape via buildSchemasteryShape()
 *   - storage.js -> DEFAULT_GLOBAL_CONFIG, normalization, session overrides, reset
 *   - scripts/check-docs.mjs -> docs/CONFIG.md completeness assertion
 *
 * Keep this file leaf-only (no imports) so every consumer can derive from it
 * without creating a module cycle. Every field described here must be listed in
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

/** Normalize billingMode ('auto' | 'api' | 'token-plan' | 'free'). */
export function normalizeBillingMode(value, fallback = 'auto') {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'auto' || v === 'api' || v === 'token-plan' || v === 'free') return v
  }
  return fallback
}

/** Normalize contractMode ('off' | 'record' | 'on'). */
export function normalizeContractMode(value, fallback = 'off') {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'off' || v === 'record' || v === 'on') return v
  }
  return fallback
}

/**
 * Policy fields persisted in global config and overridable per session.
 * `kind` drives normalization in storage.js; `min`/`max`/`minNonZero`/`enum` drive schema, storage, and docs checks.
 */
export const POLICY_FIELDS = Object.freeze([
  { key: 'defaultEnabled', kind: 'boolean', defaultValue: false, sessionOverridable: false, doc: 'Enable orchestration by default in new sessions.' },
  { key: 'executionMode', kind: 'executionMode', enum: ['auto', 'inline', 'isolated'], defaultValue: 'auto', sessionOverridable: true, doc: 'Execution mode: auto (Planner picks inline or isolated), inline (same session), or isolated (clean spawn subagent worker).' },
  { key: 'maxParallelWorkers', kind: 'int', defaultValue: 3, min: 1, max: 5, sessionOverridable: true, doc: 'Maximum concurrent Isolated Workers per session (1–5).' },
  { key: 'reviewEverySteps', kind: 'int', defaultValue: 0, min: 0, max: 100, sessionOverridable: true, doc: 'Periodic Planner checkpoint every N Executor steps; 0 = event-driven.' },
  { key: 'finalReview', kind: 'finalReview', enum: ['smart', 'always', 'off'], defaultValue: 'smart', sessionOverridable: true, doc: 'Final Planner review: smart / always / off (legacy booleans accepted).' },
  { key: 'requireUserApproval', kind: 'boolean', defaultValue: false, sessionOverridable: true, doc: 'Ask for user approval before handing off to Executor.' },
  { key: 'enforceReadOnlyInPlan', kind: 'boolean', defaultValue: true, sessionOverridable: true, doc: 'Block mutating file tools and shell writes during Planning.' },
  { key: 'blockShellInPlan', kind: 'boolean', defaultValue: false, sessionOverridable: true, doc: 'Block all shell tools during Planning, including read-only ones.' },
  { key: 'stopTurnOnGuardViolation', kind: 'boolean', defaultValue: false, sessionOverridable: true, doc: 'Abort the active turn immediately when a phase or contract guard blocks a disallowed tool call (unlocks on next user turn).' },
  { key: 'hideDisallowedToolsInPlan', kind: 'boolean', defaultValue: false, sessionOverridable: true, doc: 'Hide mutating file tools, CUA tools, and (when blockShellInPlan is true) shell tools from the visible tool catalog during read-only Planning and Final Review.' },
  { key: 'maxHandoffsPerTurn', kind: 'int', defaultValue: 20, min: 1, max: 50, sessionOverridable: true, doc: 'Circuit breaker: max Planner→Executor handoffs per turn.' },
  { key: 'compactBeforePlannerTokens', kind: 'compact', defaultValue: 120000, min: 0, minNonZero: 20000, max: 500000, sessionOverridable: true, doc: 'Pre-return compact threshold on Executor before returning to Planner; 0 = off, non-zero values clamp to 20,000–500,000.' },
  { key: 'failoverConsecutiveErrors', kind: 'int', defaultValue: 3, min: 0, max: 10, sessionOverridable: true, doc: 'Auto-handback after N consecutive Executor tool errors; 0 = off.' },
  { key: 'billingMode', kind: 'billingMode', enum: ['auto', 'api', 'token-plan', 'free'], defaultValue: 'auto', sessionOverridable: true, doc: 'Billing perspective for cost panels: auto (detect free/token-plan), api, token-plan, or free.' },
  { key: 'sessionBudgetUsd', kind: 'number', defaultValue: 0, min: 0, max: 10000, sessionOverridable: true, doc: 'Soft per-session USD budget cap (0 = off; warns at 80%, alerts at 100%).' },
  { key: 'sessionBudgetPlannerSteps', kind: 'int', defaultValue: 0, min: 0, max: 5000, sessionOverridable: true, doc: 'Soft per-session Planner step budget cap for subscription/quota users (0 = off).' },
  { key: 'contractMode', kind: 'contractMode', enum: ['off', 'record', 'on'], defaultValue: 'off', sessionOverridable: true, doc: 'Contract & evidence verification mode: off (default), record (zero-behavior-change attribution logging), or on (opt-in contract-driven single-handoff verification).' },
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
  { key: 'maxHostModelAttempts', kind: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, doc: 'Dedicated host only: shared llm/stream attempt cap per plugin lifetime, including retries and auxiliary calls. Omit for no cap.' },
  { key: 'persistHostQuota', kind: 'boolean', defaultValue: false, doc: 'Persist maxHostModelAttempts usage across restarts in storageDir/host-quota.json.' },
  { key: 'strictAdmissionGate', kind: 'boolean', defaultValue: false, doc: 'Dedicated host only: fail closed and lock the controlled session if quota, audit, receipt, or pre-dispatch persistence fails or on cold restart with unresolved records.' },
  { key: 'controlledSessionId', kind: 'string', optional: true, doc: 'Dedicated host only: optional session ID bound to strictAdmissionGate cold-start lock and pre-dispatch admission persistence.' },
  { key: 'createOnlyTarget', kind: 'string', optional: true, doc: 'Dedicated single-task native host only: canonical local absolute path for exclusive creation. Omit to keep ordinary tool policy.' },
  { key: 'storageDir', kind: 'string', doc: 'Override the JSON storage directory (defaults to $DSH_HOME/storages/dsh-orchestrator).' },
])

export const POLICY_KEYS = Object.freeze(POLICY_FIELDS.map((f) => f.key))
export const SESSION_OVERRIDABLE_KEYS = Object.freeze(POLICY_FIELDS.filter((f) => f.sessionOverridable).map((f) => f.key))
export const POLICY_FIELD_MAP = Object.freeze(Object.fromEntries(POLICY_FIELDS.map((f) => [f.key, f])))

/** Normalize a single policy field value according to its field definition. */
export function normalizePolicyValue(field, value, fallback = field?.defaultValue) {
  if (!field) return value
  if (field.kind === 'boolean') {
    return typeof value === 'boolean' ? value : fallback
  }
  if (field.kind === 'int') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    const n = Math.trunc(value)
    if (typeof field.min === 'number' && n < field.min) return field.min
    if (typeof field.max === 'number' && n > field.max) return field.max
    return n
  }
  if (field.kind === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    let n = value
    if (typeof field.min === 'number' && n < field.min) n = field.min
    if (typeof field.max === 'number' && n > field.max) n = field.max
    return Math.round(n * 10000) / 10000
  }
  if (field.kind === 'compact') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    const n = Math.trunc(value)
    if (n <= 0) return 0
    const floor = typeof field.minNonZero === 'number' ? field.minNonZero : 20000
    const ceil = typeof field.max === 'number' ? field.max : 500000
    if (n < floor) return floor
    if (n > ceil) return ceil
    return n
  }
  if (field.kind === 'executionMode') {
    return normalizeExecutionMode(value, fallback)
  }
  if (field.kind === 'billingMode') {
    return normalizeBillingMode(value, fallback)
  }
  if (field.kind === 'finalReview') {
    return normalizeFinalReview(value, fallback)
  }
  if (field.kind === 'contractMode') {
    return normalizeContractMode(value, fallback)
  }
  return value
}

/** Build a schemastery Config object shape directly from POLICY_FIELDS and HOST_FIELDS. */
export function buildSchemasteryShape(Schema) {
  const shape = {}
  for (const field of HOST_FIELDS) {
    if (field.kind === 'boolean') {
      shape[field.key] = Schema.boolean().default(Boolean(field.defaultValue)).description(field.doc)
    } else if (field.kind === 'int') {
      shape[field.key] = Schema.number().min(field.min).max(field.max).step(1).description(field.doc)
    } else {
      const text = Schema.string()
      shape[field.key] = (field.optional ? text : text.default('')).description(field.doc)
    }
  }
  for (const field of POLICY_FIELDS) {
    if (field.kind === 'boolean') {
      shape[field.key] = Schema.boolean().default(Boolean(field.defaultValue)).description(field.doc)
    } else if (field.kind === 'int' || field.kind === 'number' || field.kind === 'compact') {
      let s = Schema.number().default(field.defaultValue)
      if (typeof field.min === 'number') s = s.min(field.min)
      if (typeof field.max === 'number') s = s.max(field.max)
      shape[field.key] = s.description(field.doc)
    } else if (Array.isArray(field.enum)) {
      shape[field.key] = Schema.union(field.enum).default(field.defaultValue).description(field.doc)
    } else {
      shape[field.key] = Schema.string().default(String(field.defaultValue ?? '')).description(field.doc)
    }
  }
  return shape
}

/** Default global policy object derived from POLICY_FIELDS. */
export function defaultGlobalConfig() {
  const out = { planner: null, executor: null, fallbackExecutor: null, reviewer: null }
  for (const field of POLICY_FIELDS) out[field.key] = field.defaultValue
  return Object.freeze(out)
}

/** Keys that must be deleted by resetSessionOverrides. */
export { POLICY_FIELDS as RESET_SESSION_KEYS }
