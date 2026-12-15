import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, relative, resolve } from 'node:path'

import { extractVerifySubcommands } from './protocol.js'

export const EVIDENCE_STATUS = Object.freeze({
  MISSING: 'missing',
  PENDING: 'pending',
  UNKNOWN: 'unknown',
  FAILED: 'failed',
  PASSED: 'passed',
  STALE: 'stale',
})

const SECRET_FILE_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_rsa(?:\.pub)?$/i,
  /^id_ed25519(?:\.pub)?$/i,
  /secret/i,
  /credentials/i,
  /\.npmrc$/i,
  /\.netrc$/i,
]

export function isSensitivePath(relPath) {
  const name = basename(String(relPath || ''))
  if (!name) return false
  return SECRET_FILE_PATTERNS.some((re) => re.test(name))
}

/**
 * Safely compute SHA-256 content digests for a list of workspace-relative paths.
 * Rejects symlink escapes outside `workspaceRoot` and skips sensitive secret files.
 */
export async function computeSafeInputDigests(workspaceRoot, relPaths = []) {
  const digests = {}
  const skippedSecrets = []
  const unconfirmedReasons = []
  if (!workspaceRoot) {
    return { ok: false, digests, skippedSecrets, unconfirmedReasons: ['missing_workspace_root'] }
  }
  let realRoot
  try {
    realRoot = await realpath(workspaceRoot)
  } catch {
    return { ok: false, digests, skippedSecrets, unconfirmedReasons: ['workspace_root_unreadable'] }
  }

  for (const rawPath of relPaths) {
    const fp = String(rawPath || '').trim()
    if (!fp) continue
    if (isSensitivePath(fp)) {
      skippedSecrets.push(fp)
      continue
    }
    const abs = resolve(realRoot, fp)
    const rel = relative(realRoot, abs)
    if (!rel || rel.startsWith('..') || rel.includes('/../')) {
      unconfirmedReasons.push(`out_of_workspace:${fp}`)
      continue
    }
    try {
      const st = await lstat(abs)
      if (st.isSymbolicLink()) {
        const targetReal = await realpath(abs)
        const targetRel = relative(realRoot, targetReal)
        if (targetRel.startsWith('..')) {
          unconfirmedReasons.push(`symlink_escape:${fp}`)
          continue
        }
      }
      if (st.isDirectory()) continue
      const buf = await readFile(abs)
      digests[rel.replace(/\\/g, '/')] = createHash('sha256').update(buf).digest('hex')
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        digests[rel.replace(/\\/g, '/')] = 'ENOENT'
      } else {
        unconfirmedReasons.push(`unreadable:${fp}`)
      }
    }
  }
  return {
    ok: unconfirmedReasons.length === 0,
    digests,
    skippedSecrets,
    unconfirmedReasons,
  }
}

export function digestsEqual(a = {}, b = {}) {
  const keysA = Object.keys(a).sort()
  const keysB = Object.keys(b).sort()
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    if (keysA[i] !== keysB[i] || a[keysA[i]] !== b[keysB[i]]) return false
  }
  return true
}

/**
 * Inspect tool result / output text for empty test runs, skipped-all, or truncation.
 */
export function assessCheckOutputHealth(result) {
  const out = (result?.value && typeof result.value === 'object')
    ? result.value
    : ((result?.output && typeof result.output === 'object') ? result.output : {})
  const errorCode = result?.error?.code || out.errorCode || out.code || null
  if (out.sandbox?.denied || out.sandboxDenied) {
    return { trusted: false, envBlocked: true, execCategory: 'sandbox_denied', exitCode: null, reason: 'sandbox_denied' }
  }
  if (out.envBlocked || out.execCategory === 'env_sandbox_unavailable' || out.execCategory === 'spawn_failed') {
    return {
      trusted: false,
      envBlocked: true,
      execCategory: out.execCategory || 'env_sandbox_unavailable',
      exitCode: null,
      reason: out.envBlockedReason || out.execCategory || 'env_blocked',
    }
  }
  if (out.policyBlocked || out.execCategory === 'policy_blocked' || errorCode === 'TOOL_GUARD_DENIED') {
    return { trusted: false, envBlocked: false, execCategory: 'policy_blocked', exitCode: null, reason: 'policy_blocked' }
  }
  if (out.background || out.async || out.kind === 'background' || out.kind === 'promoted' || (out.jobId && typeof out.exitCode !== 'number')) {
    return { trusted: false, envBlocked: false, execCategory: 'background_running', exitCode: null, reason: 'background_execution' }
  }
  if (out.timedOut) return { trusted: false, envBlocked: false, execCategory: 'timed_out', exitCode: null, reason: 'timed_out' }
  if (out.aborted || out.signal != null) return { trusted: false, envBlocked: false, execCategory: 'aborted_or_signaled', exitCode: null, reason: 'aborted_or_signaled' }
  if (out.missingOutput) return { trusted: false, envBlocked: false, execCategory: 'missing_output', exitCode: null, reason: 'missing_tool_output' }
  if (out.truncated || out.stdout?.truncated || out.stderr?.truncated) {
    return {
      trusted: false,
      envBlocked: false,
      execCategory: 'output_truncated',
      exitCode: typeof out.exitCode === 'number' ? out.exitCode : null,
      reason: 'output_truncated',
    }
  }
  if (result?.isError || out.isError) {
    const hasCode = typeof out.exitCode === 'number'
    return {
      trusted: false,
      envBlocked: false,
      execCategory: hasCode ? (out.exitCode === 0 ? 'exit_zero_error' : 'exit_nonzero') : 'outcome_unknown',
      exitCode: hasCode ? out.exitCode : null,
      reason: 'result_is_error',
    }
  }
  if (out.emptyTestSuite) return { trusted: false, envBlocked: false, execCategory: 'empty_test_suite', exitCode: null, reason: 'empty_test_suite' }
  if (out.allTestsSkipped) return { trusted: false, envBlocked: false, execCategory: 'all_tests_skipped', exitCode: null, reason: 'all_tests_skipped' }
  if (typeof out.exitCode !== 'number') return { trusted: false, envBlocked: false, execCategory: 'outcome_unknown', exitCode: null, reason: 'missing_exit_code' }

  const outStdout = typeof out.stdout === 'string' ? out.stdout : (typeof out.stdout?.text === 'string' ? out.stdout.text : '')
  const outStderr = typeof out.stderr === 'string' ? out.stderr : (typeof out.stderr?.text === 'string' ? out.stderr.text : '')
  const text = `${outStdout}\n${outStderr}\n${String(result?.stdout || result?.message?.content?.[0]?.text || '')}`
  if (/\b(?:0\s+tests?\s+run|no\s+tests?\s+ran|collected\s+0\s+items|0\s+passed\b.*\b0\s+failed\b)/i.test(text)) {
    return { trusted: false, envBlocked: false, execCategory: 'empty_test_suite', exitCode: null, reason: 'empty_test_suite' }
  }
  if (/^\s*0\s+passed\s*,\s*\d+\s+skipped/im.test(text)) {
    return { trusted: false, envBlocked: false, execCategory: 'all_tests_skipped', exitCode: null, reason: 'all_tests_skipped' }
  }
  return {
    trusted: out.exitCode === 0,
    envBlocked: false,
    execCategory: out.exitCode === 0 ? 'exit_zero' : 'exit_nonzero',
    exitCode: out.exitCode,
    reason: out.exitCode === 0 ? 'exit_zero_clean' : `exit_${out.exitCode}`,
  }
}

/**
 * Tracks per-check and per-item evidence for `contractMode: "on"`.
 * Pure in-memory state machine; caller persists snapshots to ContractStore.
 */
export class EvidenceTracker {
  constructor(contract = null) {
    this.checks = new Map()
    this.items = new Map()
    this.seenCalls = new Set()
    this.pendingCalls = new Map()
    this.baselineDigests = {}
    this.artifactDigests = new Map()
    this.userEditConflict = false
    this.regression = contract?.verifyCommand
      ? {
          id: '__repo_regression__',
          command: contract.verifyCommand,
          requiredSubcommands: extractVerifySubcommands(contract.verifyCommand),
          matchedSubcommands: [],
          status: EVIDENCE_STATUS.MISSING,
          workRev: 0,
        }
      : null
    if (contract) this.initFromContract(contract)
  }

  initFromContract(contract) {
    this.checks.clear()
    this.items.clear()
    for (const c of contract.checks || []) {
      this.checks.set(c.id, {
        id: c.id,
        when: c.when || 'after',
        command: c.command || null,
        requiredSubcommands: c.command ? extractVerifySubcommands(c.command) : [],
        matchedSubcommands: [],
        subcommandDigests: {},
        cwd: c.cwd || null,
        artifact: c.artifact || null,
        compareTo: c.compareTo || null,
        assertions: Array.isArray(c.assertions) ? [...c.assertions] : [],
        status: EVIDENCE_STATUS.MISSING,
        workRev: 0,
        callKey: null,
        reason: null,
        execCategory: null,
        envBlocked: false,
        outputDigest: null,
        artifactDigest: null,
      })
    }
    for (const it of contract.items || []) {
      this.items.set(it.id, {
        id: it.id,
        checks: [...(it.checks || [])],
        judgment: Boolean(it.judgment),
        deliverAt: it.deliverAt || null,
        deliverAtSatisfied: !it.deliverAt,
      })
    }
    this.regression = contract.verifyCommand
      ? {
          id: '__repo_regression__',
          command: contract.verifyCommand,
          requiredSubcommands: extractVerifySubcommands(contract.verifyCommand),
          matchedSubcommands: [],
          status: EVIDENCE_STATUS.MISSING,
          workRev: 0,
          execCategory: null,
          envBlocked: false,
        }
      : null
  }

  recordCallStart({ sessionId, generation = 0, wave = 0, callId, checkId, workRev = 0 }) {
    if (!callId || !checkId) return false
    const callKey = `${sessionId}:${generation}:${wave}:${callId}:${checkId}`
    if (this.seenCalls.has(callKey)) return false
    this.pendingCalls.set(callKey, { checkId, workRev })
    if (checkId === '__repo_regression__' && this.regression) {
      if (this.regression.status !== EVIDENCE_STATUS.PASSED) {
        this.regression.status = EVIDENCE_STATUS.PENDING
      }
      return true
    }
    const rec = this.checks.get(checkId)
    if (rec && rec.status !== EVIDENCE_STATUS.PASSED) {
      rec.status = EVIDENCE_STATUS.PENDING
      rec.callKey = callKey
    }
    return true
  }

  recordCallResult({ sessionId, generation = 0, wave = 0, callId, checkId = null, result, pipedDisplay = false, currentWorkRev = 0, repairCode = null, artifactDigest = null, outputDigest = null, cwd = null, workspaceRoot = '', matchedSubs = null }) {
    const callKey = `${sessionId}:${generation}:${wave}:${callId}:${checkId || ''}`
    if (this.seenCalls.has(callKey)) return { ignored: true, reason: 'duplicate_call' }
    const pending = this.pendingCalls.get(callKey)
    if (!pending) return { ignored: true, reason: 'untracked_call' }
    this.pendingCalls.delete(callKey)
    this.seenCalls.add(callKey)

    const target = pending.checkId === '__repo_regression__' ? this.regression : this.checks.get(pending.checkId)
    if (!target) return { ignored: true, reason: 'unknown_check' }

    // Immutable `before` baseline: once passed, never overwrite with later runs.
    if (target.when === 'before' && target.status === EVIDENCE_STATUS.PASSED) {
      return { ignored: true, reason: 'immutable_before_baseline' }
    }

    if (target.cwd) {
      if (!cwd) {
        if (target.status === EVIDENCE_STATUS.PASSED && target.workRev === currentWorkRev) {
          return { ignored: true, reason: 'missing_cwd_ignored_for_passed' }
        }
        target.status = EVIDENCE_STATUS.UNKNOWN
        target.reason = 'missing_cwd'
        return { ignored: false, checkId: pending.checkId, status: target.status, reason: 'missing_cwd' }
      }
      const expectedCwd = resolve(workspaceRoot || '.', target.cwd)
      if (resolve(cwd) !== expectedCwd) {
        if (target.status === EVIDENCE_STATUS.PASSED && target.workRev === currentWorkRev) {
          return { ignored: true, reason: 'cwd_mismatch_ignored_for_passed' }
        }
        target.status = EVIDENCE_STATUS.UNKNOWN
        target.reason = 'cwd_mismatch'
        return { ignored: false, checkId: pending.checkId, status: target.status, reason: 'cwd_mismatch' }
      }
    }

    if (pending.workRev !== currentWorkRev && target.when !== 'before') {
      target.status = EVIDENCE_STATUS.STALE
      target.reason = 'late_result_from_older_work_rev'
      return { ignored: false, stale: true, checkId: pending.checkId }
    }
    if (repairCode === 'TOOL_NOT_STARTED') {
      target.status = EVIDENCE_STATUS.MISSING
      target.reason = 'tool_not_started'
      target.execCategory = 'tool_not_started'
      target.envBlocked = false
      return { ignored: false, checkId: pending.checkId, status: target.status, execCategory: target.execCategory, envBlocked: false }
    }
    if (repairCode === 'TOOL_OUTCOME_UNKNOWN') {
      target.status = EVIDENCE_STATUS.UNKNOWN
      target.reason = 'tool_outcome_unknown'
      target.execCategory = 'outcome_unknown'
      target.envBlocked = false
      return { ignored: false, checkId: pending.checkId, status: target.status, execCategory: target.execCategory, envBlocked: false }
    }
    if (pipedDisplay) {
      target.status = EVIDENCE_STATUS.UNKNOWN
      target.reason = 'piped_display_obscured_exit'
      target.execCategory = 'piped_display'
      target.envBlocked = false
      return { ignored: false, checkId: pending.checkId, status: target.status, execCategory: target.execCategory, envBlocked: false }
    }

    const health = assessCheckOutputHealth(result)
    if (!health.trusted) {
      if (Array.isArray(target.matchedSubcommands) && Array.isArray(matchedSubs) && matchedSubs.length > 0) {
        const failedSet = new Set(matchedSubs)
        target.matchedSubcommands = target.matchedSubcommands.filter((s) => !failedSet.has(s))
        if (target.subcommandDigests) {
          for (const s of failedSet) delete target.subcommandDigests[s]
        }
      }
      if (health.reason === 'result_is_error' && health.exitCode === 0) {
        target.status = EVIDENCE_STATUS.UNKNOWN
      } else if (typeof health.exitCode === 'number' && health.exitCode !== 0) {
        target.status = EVIDENCE_STATUS.FAILED
      } else {
        target.status = EVIDENCE_STATUS.UNKNOWN
      }
      target.reason = health.reason
      target.execCategory = health.execCategory || null
      target.envBlocked = Boolean(health.envBlocked)
      return {
        ignored: false,
        checkId: pending.checkId,
        status: target.status,
        reason: health.reason,
        execCategory: target.execCategory,
        envBlocked: target.envBlocked,
      }
    }

    const reqSubs = Array.isArray(target.requiredSubcommands) ? target.requiredSubcommands : []
    let effectiveDigest = outputDigest || null
    if (reqSubs.length > 0) {
      if (!Array.isArray(target.matchedSubcommands)) target.matchedSubcommands = []
      if (!target.subcommandDigests || typeof target.subcommandDigests !== 'object') target.subcommandDigests = {}
      const incoming = Array.isArray(matchedSubs) && matchedSubs.length > 0 ? matchedSubs : reqSubs
      for (const s of incoming) {
        if (!target.matchedSubcommands.includes(s)) target.matchedSubcommands.push(s)
        if (outputDigest) {
          target.subcommandDigests[s] = incoming.length === 1
            ? outputDigest
            : `combined:${incoming.join('&&')}:${outputDigest}`
        }
      }
      const allCovered = reqSubs.every((s) => target.matchedSubcommands.includes(s))
      if (!allCovered) {
        target.status = EVIDENCE_STATUS.MISSING
        target.reason = 'partial_subcommands_only'
        return { ignored: false, checkId: pending.checkId, status: target.status, reason: 'partial_subcommands_only' }
      }
      effectiveDigest = reqSubs.every((s) => Boolean(target.subcommandDigests[s]))
        ? (reqSubs.length === 1
          ? target.subcommandDigests[reqSubs[0]]
          : createHash('sha256').update(JSON.stringify(reqSubs.map((s) => [s, target.subcommandDigests[s]]))).digest('hex'))
        : null
    }

    if (target.compareTo) {
      const base = this.checks.get(target.compareTo)
      if (!base || base.status !== EVIDENCE_STATUS.PASSED) {
        target.status = EVIDENCE_STATUS.UNKNOWN
        target.reason = 'missing_before_baseline'
        return { ignored: false, checkId: pending.checkId, status: target.status }
      }
      if (!base.outputDigest || !effectiveDigest) {
        target.status = EVIDENCE_STATUS.UNKNOWN
        target.reason = 'missing_comparison_digest'
        return { ignored: false, checkId: pending.checkId, status: target.status }
      }
      if (base.outputDigest !== effectiveDigest) {
        target.status = EVIDENCE_STATUS.FAILED
        target.reason = 'compare_to_output_mismatch'
        return { ignored: false, checkId: pending.checkId, status: target.status }
      }
    }

    if (target.artifact) {
      if (!artifactDigest) {
        target.status = EVIDENCE_STATUS.UNKNOWN
        target.reason = 'missing_artifact_digest'
        return { ignored: false, checkId: pending.checkId, status: target.status }
      }
      const expectedArt = this.artifactDigests.get(target.artifact)
      if (expectedArt && expectedArt !== artifactDigest) {
        target.status = EVIDENCE_STATUS.FAILED
        target.reason = 'artifact_digest_mismatch'
        return { ignored: false, checkId: pending.checkId, status: target.status }
      }
      target.artifactDigest = artifactDigest
    }

    target.status = EVIDENCE_STATUS.PASSED
    target.workRev = currentWorkRev
    target.reason = 'verified'
    target.execCategory = 'exit_zero'
    target.envBlocked = false
    if (effectiveDigest) target.outputDigest = effectiveDigest
    return { ignored: false, checkId: pending.checkId, status: target.status, execCategory: target.execCategory, envBlocked: false }
  }

  /**
   * Invalidate `after` checks when a tracked source input or unknown write occurs.
   * `before` checks bind immutable pre-edit baseline and are NOT invalidated by normal edits.
   */
  invalidateAfterChecks(reason = 'workspace_write') {
    let invalidated = 0
    for (const c of this.checks.values()) {
      if (c.when === 'before') continue
      c.matchedSubcommands = []
      c.subcommandDigests = {}
      c.outputDigest = null
      c.envBlocked = false
      if (c.status === EVIDENCE_STATUS.PASSED || c.status === EVIDENCE_STATUS.PENDING) {
        c.status = EVIDENCE_STATUS.STALE
        c.reason = reason
        invalidated += 1
      }
    }
    if (this.regression) {
      this.regression.matchedSubcommands = []
      this.regression.envBlocked = false
      if (this.regression.status === EVIDENCE_STATUS.PASSED || this.regression.status === EVIDENCE_STATUS.PENDING) {
        this.regression.status = EVIDENCE_STATUS.STALE
        this.regression.reason = reason
        invalidated += 1
      }
    }
    return invalidated
  }

  hasPendingBeforeChecks() {
    for (const c of this.checks.values()) {
      if (c.when === 'before' && c.status !== EVIDENCE_STATUS.PASSED) return true
    }
    return false
  }

  summarize() {
    const itemStates = []
    for (const it of this.items.values()) {
      const statuses = it.checks.map((cid) => this.checks.get(cid)?.status || EVIDENCE_STATUS.MISSING)
      let agg = EVIDENCE_STATUS.PASSED
      if (statuses.includes(EVIDENCE_STATUS.FAILED)) agg = EVIDENCE_STATUS.FAILED
      else if (statuses.includes(EVIDENCE_STATUS.STALE)) agg = EVIDENCE_STATUS.STALE
      else if (statuses.includes(EVIDENCE_STATUS.UNKNOWN)) agg = EVIDENCE_STATUS.UNKNOWN
      else if (statuses.includes(EVIDENCE_STATUS.PENDING)) agg = EVIDENCE_STATUS.PENDING
      else if (statuses.includes(EVIDENCE_STATUS.MISSING)) agg = EVIDENCE_STATUS.MISSING
      else if (!it.deliverAtSatisfied) agg = EVIDENCE_STATUS.MISSING
      if (it.judgment) {
        itemStates.push({ id: it.id, status: agg === EVIDENCE_STATUS.PASSED ? 'judgment_pending' : agg })
        continue
      }
      itemStates.push({ id: it.id, status: agg })
    }
    const verifiedCount = itemStates.filter((i) => i.status === EVIDENCE_STATUS.PASSED).length
    const envBlockedCheckIds = [...this.checks.values()].filter((c) => c.envBlocked).map((c) => c.id)
    return {
      totalItems: itemStates.length,
      verifiedCount,
      itemStates,
      regressionStatus: this.regression ? this.regression.status : 'none',
      regressionEnvBlocked: Boolean(this.regression?.envBlocked),
      envBlockedCheckIds,
      inFlightCount: this.pendingCalls.size,
      userEditConflict: this.userEditConflict,
    }
  }
}
