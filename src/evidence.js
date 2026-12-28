import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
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

function canonicalizePath(p, base = '') {
  const abs = base ? resolve(base, p) : resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

/**
 * Inspect test-runner summary output across Node, pytest, Cargo (multi-suite),
 * Jest, Mocha, and Go. Silent commands with no runner summary return
 * `{ emptyTestSuite: false, allTestsSkipped: false }`.
 */
export function analyzeTestRunnerOutput(rawText) {
  const text = String(rawText || '')
  if (!text) return { emptyTestSuite: false, allTestsSkipped: false, totalPassed: null, totalSkipped: null, totalTodo: null }
  let sawSummary = false
  let sawEmptyMarker = false
  let sawNodeBlockEmptyTodo = false
  let sawNodeBlockEmptyOnly = false
  let sawNodeBlockTodoOnly = false
  let totalTests = null
  let totalPassed = 0
  let totalSkipped = 0
  let totalTodo = 0
  let totalFailed = 0

  // Node.js test runner summary (`# tests N` / `# pass N` / `# skipped N` / `# todo N`, or spec reporter `ℹ ...`)
  const nodeTestsMatches = [...text.matchAll(/^[#ℹ]\s+tests\s+(\d+)\s*$/gm)]
  const nodePassMatches = [...text.matchAll(/^[#ℹ]\s+pass\s+(\d+)\s*$/gm)]
  const nodeSkipMatches = [...text.matchAll(/^[#ℹ]\s+skipped\s+(\d+)\s*$/gm)]
  const nodeTodoMatches = [...text.matchAll(/^[#ℹ]\s+todo\s+(\d+)\s*$/gm)]
  const nodeFailMatches = [...text.matchAll(/^[#ℹ]\s+fail\s+(\d+)\s*$/gm)]
  if (nodeTestsMatches.length > 0 || nodePassMatches.length > 0 || nodeSkipMatches.length > 0 || nodeTodoMatches.length > 0) {
    sawSummary = true
    if (nodeTestsMatches.length > 0) {
      totalTests = nodeTestsMatches.reduce((sum, m) => sum + Number(m[1]), 0)
    }
    for (const m of nodePassMatches) totalPassed += Number(m[1])
    for (const m of nodeSkipMatches) totalSkipped += Number(m[1])
    for (const m of nodeTodoMatches) totalTodo += Number(m[1])
    for (const m of nodeFailMatches) totalFailed += Number(m[1])
    if (totalTests === 0) sawEmptyMarker = true
    // Detect any individual Node test runner summary block with 0 passed & >0 todo/skipped (e.g. `cmd1 && cmd2`).
    const blockCount = Math.min(nodeTestsMatches.length, nodePassMatches.length, nodeFailMatches.length)
    for (let bi = 0; bi < blockCount; bi += 1) {
      const bt = Number(nodeTestsMatches[bi][1])
      const bp = Number(nodePassMatches[bi][1])
      const bf = Number(nodeFailMatches[bi][1])
      const bsk = bi < nodeSkipMatches.length ? Number(nodeSkipMatches[bi][1]) : 0
      const btd = bi < nodeTodoMatches.length ? Number(nodeTodoMatches[bi][1]) : 0
      if (bt === 0 || (bp === 0 && bf === 0 && (bsk > 0 || btd > 0))) {
        sawEmptyMarker = true
        sawNodeBlockEmptyTodo = true
        if (bt === 0 || (bsk === 0 && btd === 0)) sawNodeBlockEmptyOnly = true
        else if (bsk === 0 && btd > 0) sawNodeBlockTodoOnly = true
        break
      }
    }
  }

  // Cargo test runner (aggregate ALL `test result:` blocks so empty doc-tests do not negate passing unit tests)
  const cargoMatches = [...text.matchAll(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored/gi)]
  if (cargoMatches.length > 0) {
    sawSummary = true
    for (const m of cargoMatches) {
      totalPassed += Number(m[1])
      totalFailed += Number(m[2])
      totalSkipped += Number(m[3])
    }
    if (totalPassed === 0 && totalSkipped === 0 && totalFailed === 0) sawEmptyMarker = true
  }

  // Jest summary (`Tests: [X skipped,] [Y todo,] [Z passed,] N total`)
  const jestMatches = [...text.matchAll(/^\s*Tests:\s*(.+)$/gm)]
  for (const m of jestMatches) {
    const line = m[1]
    sawSummary = true
    const p = /(\d+)\s+passed\b/i.exec(line)
    const sk = /(\d+)\s+skipped\b/i.exec(line)
    const td = /(\d+)\s+todo\b/i.exec(line)
    const fl = /(\d+)\s+failed\b/i.exec(line)
    const tot = /(\d+)\s+total\b/i.exec(line)
    if (p) totalPassed += Number(p[1])
    if (sk) totalSkipped += Number(sk[1])
    if (td) totalTodo += Number(td[1])
    if (fl) totalFailed += Number(fl[1])
    if (!p && !sk && !td && !fl && tot && Number(tot[1]) === 0) sawEmptyMarker = true
  }

  // Mocha summary (`N passing` / `M pending`)
  const mochaPass = [...text.matchAll(/^\s*(\d+)\s+passing\b/gm)]
  const mochaPend = [...text.matchAll(/^\s*(\d+)\s+pending\b/gm)]
  if (mochaPass.length > 0 || mochaPend.length > 0) {
    sawSummary = true
    for (const m of mochaPass) totalPassed += Number(m[1])
    for (const m of mochaPend) totalSkipped += Number(m[1])
    if (totalPassed === 0 && totalSkipped === 0) sawEmptyMarker = true
  }

  // pytest summary (`N passed`, `N skipped`, `collected 0 items`, `no tests ran`)
  const pytestPassed = [...text.matchAll(/\b(\d+)\s+passed\b/gi)]
  const pytestSkipped = [...text.matchAll(/\b(\d+)\s+skipped\b/gi)]
  // Avoid double-counting Cargo/Jest/Node lines when no pytest-style summary is present
  if (!sawSummary && (pytestPassed.length > 0 || pytestSkipped.length > 0)) {
    sawSummary = true
    for (const m of pytestPassed) totalPassed += Number(m[1])
    for (const m of pytestSkipped) totalSkipped += Number(m[1])
  }

  // Go test summary (`ok  pkg  0.01s` / `ok  pkg  (cached)` vs `?   pkg [no test files]`)
  // Require Go timing or `(cached)` marker so Node TAP lines like `ok 1 - v # SKIP` never match.
  const goOk = [...text.matchAll(/^ok\s+\S+\s+(?:[\d.]+m?s|\(cached\))/gm)]
  const goNoTests = [...text.matchAll(/\[no test files\]/gi)]
  if (goOk.length > 0 || goNoTests.length > 0) {
    sawSummary = true
    if (goOk.length > 0) totalPassed += goOk.length
    else sawEmptyMarker = true
  }

  if (/\b(?:0\s+tests?\s+run|no\s+tests?\s+ran|collected\s+0\s+items|0\s+passed\b.*\b0\s+failed\b)/i.test(text)) {
    sawEmptyMarker = true
  }

  if (sawSummary) {
    if (totalPassed === 0 && totalFailed === 0 && (totalSkipped > 0 || totalTodo > 0)) {
      return {
        emptyTestSuite: false,
        allTestsSkipped: true,
        allTestsTodo: totalSkipped === 0 && totalTodo > 0,
        totalPassed,
        totalSkipped,
        totalTodo,
      }
    }
    if (sawNodeBlockEmptyTodo) {
      return {
        emptyTestSuite: sawNodeBlockEmptyOnly,
        allTestsSkipped: !sawNodeBlockEmptyOnly,
        allTestsTodo: sawNodeBlockTodoOnly,
        totalPassed,
        totalSkipped,
        totalTodo,
      }
    }
    if (totalPassed === 0 && totalFailed === 0 && totalSkipped === 0 && totalTodo === 0 && (sawEmptyMarker || totalTests === 0)) {
      return { emptyTestSuite: true, allTestsSkipped: false, totalPassed: 0, totalSkipped: 0, totalTodo: 0 }
    }
    return { emptyTestSuite: false, allTestsSkipped: false, totalPassed, totalSkipped, totalTodo }
  }
  if (sawEmptyMarker) {
    return { emptyTestSuite: true, allTestsSkipped: false, totalPassed: 0, totalSkipped: 0, totalTodo: 0 }
  }
  return { emptyTestSuite: false, allTestsSkipped: false, totalPassed: null, totalSkipped: null, totalTodo: null }
}

/**
 * Produce a concise, honest scope note describing the relationship between
 * declared items, executed checks, and repo-wide regression.
 */
export function buildEvidenceScopeNote(contract, tracker) {
  if (!contract || !tracker) return ''
  const contractItems = Array.isArray(contract.items) ? contract.items : []
  const totalItems = tracker.items?.size || contractItems.length
  if (totalItems === 0) return ''
  const checks = [...(tracker.checks?.values?.() || [])]
  const totalChecks = checks.length
  const passedChecks = checks.filter((c) => c.status === EVIDENCE_STATUS.PASSED)
  const passedCount = passedChecks.length
  const reg = tracker.regression || null
  const itemPart = totalItems === 1 ? '1 declared item' : `${totalItems} declared items`

  // Detect true sharing from actual item->check references, never from passedCount === 1 alone.
  const referencedCheckIds = new Set()
  let allShareSinglePassedCheck = false
  if (totalItems > 1 && totalChecks === 1 && passedCount === 1) {
    const onlyId = passedChecks[0]?.id
    allShareSinglePassedCheck = contractItems.length === 0 || contractItems.every((it) => {
      const refs = Array.isArray(it?.checks) ? it.checks : []
      return refs.length === 1 && refs[0] === onlyId
    })
  }
  for (const it of contractItems) {
    for (const cid of (Array.isArray(it?.checks) ? it.checks : [])) referencedCheckIds.add(cid)
  }

  let checkPart
  if (totalItems === 1 && totalChecks === 1 && passedCount === 1) {
    checkPart = '1 declared item verified by 1 passed check'
  } else if (allShareSinglePassedCheck) {
    checkPart = `${itemPart} share 1 passed check`
  } else {
    const missing = Math.max(0, totalChecks - passedCount)
    checkPart = `${itemPart} across ${totalChecks} check(s) (${passedCount} passed${missing > 0 ? `, ${missing} pending/missing` : ''})`
  }
  const regPart = !reg
    ? 'no repo-wide regression configured'
    : (reg.status === EVIDENCE_STATUS.PASSED ? 'repo-wide regression passed' : `repo-wide regression ${reg.status || 'missing'}`)
  return `${checkPart}; requirement coverage not independently confirmed; ${regPart}.`
}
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
      unconfirmedReasons.push(`sensitive_untracked:${fp}`)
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
  // Prefer precomputed full-output runnerStats from onToolPostExecute so log preview
  // clipping (2,048 chars) never hides later multi-suite summaries (e.g. Cargo).
  const runnerStats = (out.runnerStats && typeof out.runnerStats === 'object')
    ? out.runnerStats
    : analyzeTestRunnerOutput(text)
  if (runnerStats.emptyTestSuite) {
    return { trusted: false, envBlocked: false, execCategory: 'empty_test_suite', exitCode: null, reason: 'empty_test_suite' }
  }
  if (runnerStats.allTestsSkipped) {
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

function revokeSubcommands(target, subs) {
  if (!Array.isArray(target.matchedSubcommands) || !Array.isArray(subs) || !subs.length) return
  const revoked = new Set(subs)
  target.matchedSubcommands = target.matchedSubcommands.filter((s) => !revoked.has(s))
  for (const s of revoked) {
    if (target.subcommandDigests) delete target.subcommandDigests[s]
    if (target.subcommandInputDigests) delete target.subcommandInputDigests[s]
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
    this.hasWriteTargets = false
    this.hadWorkspaceWrite = false
    this.observedWorkRev = 0
    this.regression = contract?.verifyCommand
      ? {
          id: '__repo_regression__',
          command: contract.verifyCommand,
          requiredSubcommands: extractVerifySubcommands(contract.verifyCommand),
          matchedSubcommands: [],
          subcommandDigests: {},
          subcommandInputDigests: {},
          status: EVIDENCE_STATUS.MISSING,
          workRev: 0,
          outputDigest: null,
          artifactDigest: null,
        }
      : null
    if (contract) this.initFromContract(contract)
  }

  initFromContract(contract) {
    this.checks.clear()
    this.items.clear()
    this.hasWriteTargets = Array.isArray(contract?.writeTargets) && contract.writeTargets.length > 0
    this.hadWorkspaceWrite = false
    this.observedWorkRev = Number(contract?.workRev) > 0 ? Number(contract.workRev) : 0
    for (const c of contract.checks || []) {
      this.checks.set(c.id, {
        id: c.id,
        when: c.when || 'after',
        command: c.command || null,
        requiredSubcommands: c.command ? extractVerifySubcommands(c.command) : [],
        matchedSubcommands: [],
        subcommandDigests: {},
        subcommandInputDigests: {},
        cwd: typeof c.cwd === 'string' && c.cwd.trim() ? c.cwd.trim() : '.',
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
      const verifyBy = it.verifyBy || (it.judgment ? 'human' : 'machine')
      this.items.set(it.id, {
        id: it.id,
        checks: [...(it.checks || [])],
        verifyBy,
        judgment: verifyBy === 'human',
        deliverAt: it.deliverAt || null,
        deliverAtSatisfied: !it.deliverAt,
      })
    }
    this.regression = contract.verifyCommand
      ? {
          id: '__repo_regression__',
          command: contract.verifyCommand,
          cwd: '.',
          requiredSubcommands: extractVerifySubcommands(contract.verifyCommand),
          matchedSubcommands: [],
          subcommandDigests: {},
          subcommandInputDigests: {},
          status: EVIDENCE_STATUS.MISSING,
          workRev: 0,
          execCategory: null,
          envBlocked: false,
          outputDigest: null,
          artifactDigest: null,
        }
      : null
  }

  recordCallStart({ sessionId, generation = 0, wave = 0, callId, checkId, workRev = 0 }) {
    if (!callId || !checkId) return false
    if (Number(workRev) > this.observedWorkRev) this.observedWorkRev = Number(workRev)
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

  recordCallResult({ sessionId, generation = 0, wave = 0, callId, checkId = null, result, pipedDisplay = false, currentWorkRev = 0, repairCode = null, artifactDigest = null, outputDigest = null, startInputDigests = null, inputDigests = null, cwd = null, callCwd = null, reportedCwd = null, explicitCallWorkdir = false, requireTrustedCwd = false, strictMode = false, workspaceRoot = '', matchedSubs = null }) {
    if (Number(currentWorkRev) > this.observedWorkRev) this.observedWorkRev = Number(currentWorkRev)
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

    const effectiveTargetCwd = typeof target.cwd === 'string' && target.cwd.trim() ? target.cwd.trim() : '.'
    const effectiveCallCwd = callCwd || null
    const effectiveReportedCwd = reportedCwd || null
    const cwdContradiction = Boolean(explicitCallWorkdir && effectiveCallCwd && effectiveReportedCwd
      && canonicalizePath(effectiveCallCwd, workspaceRoot || '.') !== canonicalizePath(effectiveReportedCwd, workspaceRoot || '.'))
    const resolvedCwd = cwdContradiction ? null : (effectiveReportedCwd || cwd || effectiveCallCwd || null)
    const shouldCheckCwd = Boolean(requireTrustedCwd || strictMode || workspaceRoot || resolvedCwd || cwdContradiction || (target.cwd && target.cwd !== '.'))
    if (shouldCheckCwd) {
      if (cwdContradiction) {
        if (target.status === EVIDENCE_STATUS.PASSED && target.workRev === currentWorkRev) {
          return { ignored: true, reason: 'cwd_mismatch_ignored_for_passed' }
        }
        target.status = EVIDENCE_STATUS.UNKNOWN
        target.reason = 'cwd_mismatch'
        return { ignored: false, checkId: pending.checkId, status: target.status, reason: 'cwd_mismatch' }
      }
      if (!resolvedCwd) {
        if (requireTrustedCwd || strictMode || target.cwd) {
          if (target.status === EVIDENCE_STATUS.PASSED && target.workRev === currentWorkRev) {
            return { ignored: true, reason: 'missing_cwd_ignored_for_passed' }
          }
          target.status = EVIDENCE_STATUS.UNKNOWN
          target.reason = 'missing_cwd'
          return { ignored: false, checkId: pending.checkId, status: target.status, reason: 'missing_cwd' }
        }
      } else {
        const expectedCwd = canonicalizePath(effectiveTargetCwd, workspaceRoot || '.')
        if (canonicalizePath(resolvedCwd, workspaceRoot || '.') !== expectedCwd) {
          if (target.status === EVIDENCE_STATUS.PASSED && target.workRev === currentWorkRev) {
            return { ignored: true, reason: 'cwd_mismatch_ignored_for_passed' }
          }
          target.status = EVIDENCE_STATUS.UNKNOWN
          target.reason = 'cwd_mismatch'
          return { ignored: false, checkId: pending.checkId, status: target.status, reason: 'cwd_mismatch' }
        }
      }
    }

    if (pending.workRev !== currentWorkRev && target.when !== 'before') {
      const hasNewerSettled = (
        (target.status === EVIDENCE_STATUS.PASSED || target.status === EVIDENCE_STATUS.FAILED)
        && target.workRev === currentWorkRev
      )
      const hasNewerPending = (
        target.status === EVIDENCE_STATUS.PENDING
        && [...this.pendingCalls.values()].some((p) => p.checkId === pending.checkId && p.workRev === currentWorkRev)
      )
      if (hasNewerSettled || hasNewerPending) {
        return {
          ignored: true,
          stale: true,
          reason: hasNewerSettled ? 'late_result_ignored_for_newer_rev' : 'late_result_ignored_for_active_newer_call',
          checkId: pending.checkId,
        }
      }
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
      if (target.requiredSubcommands?.length > 1) {
        // An attempted retry supersedes its prior contribution, not its siblings.
        // As on success, no subset supplied means the whole compound command.
        const affected = Array.isArray(matchedSubs) && matchedSubs.length ? matchedSubs : target.requiredSubcommands
        revokeSubcommands(target, affected)
        target.outputDigest = null
      }
      target.status = EVIDENCE_STATUS.UNKNOWN
      target.reason = 'tool_outcome_unknown'
      target.execCategory = 'outcome_unknown'
      target.envBlocked = false
      return { ignored: false, checkId: pending.checkId, status: target.status, execCategory: target.execCategory, envBlocked: false }
    }
    if (pipedDisplay) {
      revokeSubcommands(target, matchedSubs)
      target.status = EVIDENCE_STATUS.UNKNOWN
      target.reason = 'piped_display_obscured_exit'
      target.execCategory = 'piped_display'
      target.envBlocked = false
      return { ignored: false, checkId: pending.checkId, status: target.status, execCategory: target.execCategory, envBlocked: false }
    }

    if (startInputDigests && inputDigests && target.when !== 'before' && !digestsEqual(startInputDigests, inputDigests)) {
      revokeSubcommands(target, matchedSubs)
      this.userEditConflict = true
      target.status = EVIDENCE_STATUS.STALE
      target.reason = 'input_modified_during_check'
      return {
        ignored: false,
        checkId: pending.checkId,
        status: target.status,
        reason: target.reason,
        inputDrift: true,
      }
    }

    const health = assessCheckOutputHealth(result)
    if (!health.trusted) {
      revokeSubcommands(target, matchedSubs)
      if (health.reason === 'result_is_error' && health.exitCode === 0) {
        target.status = EVIDENCE_STATUS.UNKNOWN
      } else if (typeof health.exitCode === 'number' && health.exitCode !== 0) {
        target.status = EVIDENCE_STATUS.FAILED
        target.workRev = currentWorkRev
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
      if (!target.subcommandInputDigests || typeof target.subcommandInputDigests !== 'object') target.subcommandInputDigests = {}
      const incoming = Array.isArray(matchedSubs) && matchedSubs.length > 0 ? matchedSubs : reqSubs
      if (inputDigests && typeof inputDigests === 'object') {
        for (const [, prevDig] of Object.entries(target.subcommandInputDigests)) {
          if (prevDig && !digestsEqual(prevDig, inputDigests)) {
            target.matchedSubcommands = []
            target.subcommandDigests = {}
            target.subcommandInputDigests = {}
            this.userEditConflict = true
            target.status = EVIDENCE_STATUS.STALE
            target.reason = 'external_input_drift_between_subcommands'
            return {
              ignored: false,
              checkId: pending.checkId,
              status: target.status,
              reason: target.reason,
              inputDrift: true,
            }
          }
        }
      }
      for (const s of incoming) {
        if (!target.matchedSubcommands.includes(s)) target.matchedSubcommands.push(s)
        if (outputDigest) {
          target.subcommandDigests[s] = incoming.length === 1
            ? outputDigest
            : `combined:${incoming.join('&&')}:${outputDigest}`
        }
        if (inputDigests && typeof inputDigests === 'object') {
          target.subcommandInputDigests[s] = inputDigests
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
        target.workRev = currentWorkRev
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
        target.workRev = currentWorkRev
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
    this.hadWorkspaceWrite = true
    let invalidated = 0
    for (const c of this.checks.values()) {
      if (c.when === 'before') continue
      c.matchedSubcommands = []
      c.subcommandDigests = {}
      c.subcommandInputDigests = {}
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
      this.regression.subcommandDigests = {}
      this.regression.subcommandInputDigests = {}
      this.regression.outputDigest = null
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

  /**
   * Carry over verified evidence conservatively when Planner revises an active task.
   * Immutable `before` baselines are preserved when unchanged; `after` checks are only preserved
   * when targets, verified digests, item definitions, check definitions, and workRev all match.
   */
  carryOverOnRevision(prevTracker, {
    nextContract = null,
    targetsChanged = true,
    verifiedDigestsMatch = false,
    verifiedCheckIds = null,
    changedItemCheckIds = new Set(),
  } = {}) {
    if (!prevTracker) return { preservedChecks: [], invalidatedChecks: [] }
    for (const [k, v] of prevTracker.artifactDigests?.entries?.() || []) {
      this.artifactDigests.set(k, v)
    }
    this.userEditConflict = Boolean(prevTracker.userEditConflict)
    this.hadWorkspaceWrite = Boolean(prevTracker.hadWorkspaceWrite || (nextContract?.workRev || 0) > 0)
    this.observedWorkRev = Math.max(this.observedWorkRev, prevTracker.observedWorkRev || 0, nextContract?.workRev || 0)

    const sameCheckDef = (a, b) => (
      (a?.when || 'after') === (b?.when || 'after')
      && (a?.command || null) === (b?.command || null)
      && ((a?.cwd || '.') === (b?.cwd || '.'))
      && (a?.artifact || null) === (b?.artifact || null)
      && (a?.compareTo || null) === (b?.compareTo || null)
      && JSON.stringify(a?.assertions || []) === JSON.stringify(b?.assertions || [])
    )

    const preservedChecks = []
    const invalidatedChecks = []
    const currentWorkRev = nextContract?.workRev || 0

    // A stable compareTo ID does not mean its evidence survived the revision.
    // Resolve dependencies before copying anything, regardless of declaration order.
    const reusable = new Set()
    const dependents = new Map()
    for (const [cid, nextChk] of this.checks.entries()) {
      const prevChk = prevTracker.checks?.get?.(cid)
      if (prevChk?.status !== EVIDENCE_STATUS.PASSED || !sameCheckDef(prevChk, nextChk)) continue
      if (nextChk.when !== 'before') {
        const verified = verifiedCheckIds instanceof Set ? verifiedCheckIds.has(cid) : verifiedDigestsMatch
        if (targetsChanged || !verified || changedItemCheckIds.has(cid)) continue
        if (prevChk.workRev !== currentWorkRev && !(verifiedCheckIds instanceof Set && verifiedCheckIds.has(cid))) continue
      }
      const baseId = nextChk.compareTo
      if (!baseId) {
        reusable.add(cid)
      } else if (prevChk.outputDigest && prevChk.outputDigest === prevTracker.checks.get(baseId)?.outputDigest) {
        if (!dependents.has(baseId)) dependents.set(baseId, [])
        dependents.get(baseId).push(cid)
      }
    }
    // Set iteration visits newly added IDs too. Unrooted chains cannot certify themselves.
    for (const cid of reusable) {
      for (const dependent of dependents.get(cid) || []) reusable.add(dependent)
    }

    for (const [cid, nextChk] of this.checks.entries()) {
      const prevChk = prevTracker.checks?.get?.(cid)
      if (prevChk?.status !== EVIDENCE_STATUS.PASSED) continue
      if (reusable.has(cid)) {
        nextChk.status = EVIDENCE_STATUS.PASSED
        nextChk.workRev = nextChk.when === 'before' ? prevChk.workRev : currentWorkRev
        nextChk.reason = prevChk.reason || 'verified'
        nextChk.execCategory = prevChk.execCategory || 'exit_zero'
        nextChk.envBlocked = Boolean(prevChk.envBlocked)
        nextChk.outputDigest = prevChk.outputDigest || null
        nextChk.artifactDigest = prevChk.artifactDigest || null
        nextChk.matchedSubcommands = Array.isArray(prevChk.matchedSubcommands) ? [...prevChk.matchedSubcommands] : []
        nextChk.subcommandDigests = prevChk.subcommandDigests ? { ...prevChk.subcommandDigests } : {}
        nextChk.subcommandInputDigests = prevChk.subcommandInputDigests ? { ...prevChk.subcommandInputDigests } : {}
        preservedChecks.push(cid)
      } else {
        nextChk.status = EVIDENCE_STATUS.STALE
        nextChk.reason = 'contract_revised'
        invalidatedChecks.push(cid)
      }
    }

    let invalidatedRegression = false
    if (this.regression && prevTracker.regression?.status === EVIDENCE_STATUS.PASSED) {
      const regDigestMatches = verifiedCheckIds instanceof Set
        ? verifiedCheckIds.has('__repo_regression__')
        : verifiedDigestsMatch
      const sameReg = this.regression.command === prevTracker.regression.command
        && prevTracker.regression.workRev === currentWorkRev
        && !targetsChanged
        && regDigestMatches
      if (sameReg) {
        this.regression.status = EVIDENCE_STATUS.PASSED
        this.regression.workRev = prevTracker.regression.workRev
        this.regression.reason = prevTracker.regression.reason || 'verified'
        this.regression.execCategory = prevTracker.regression.execCategory || 'exit_zero'
        this.regression.outputDigest = prevTracker.regression.outputDigest || null
        this.regression.matchedSubcommands = Array.isArray(prevTracker.regression.matchedSubcommands)
          ? [...prevTracker.regression.matchedSubcommands]
          : []
        this.regression.subcommandInputDigests = prevTracker.regression.subcommandInputDigests
          ? { ...prevTracker.regression.subcommandInputDigests }
          : {}
      } else {
        this.regression.status = EVIDENCE_STATUS.STALE
        this.regression.reason = 'contract_revised'
        invalidatedRegression = true
      }
    }

    for (const [itId, nextIt] of this.items.entries()) {
      const prevIt = prevTracker.items?.get?.(itId)
      if (nextIt.deliverAt && prevIt?.deliverAt === nextIt.deliverAt && prevIt.deliverAtSatisfied) {
        nextIt.deliverAtSatisfied = true
      }
    }

    return { preservedChecks, invalidatedChecks, invalidatedRegression }
  }

  summarize({ latestReview = null, contractRev = null, workRev = null } = {}) {
    const reviewApprovedForRev = Boolean(
      latestReview
      && latestReview.verdict === 'approved'
      && typeof contractRev === 'number'
      && typeof workRev === 'number'
      && latestReview.contractRev === contractRev
      && latestReview.workRev === workRev,
    )
    const effectiveWorkRev = typeof workRev === 'number' ? workRev : this.observedWorkRev
    const isMutating = Boolean(this.hasWriteTargets || this.hadWorkspaceWrite || effectiveWorkRev > 0)
    const itemStates = []
    for (const it of this.items.values()) {
      const verifyBy = it.verifyBy || (it.judgment ? 'human' : 'machine')
      const statuses = it.checks.map((cid) => {
        const chk = this.checks.get(cid)
        if (!chk) return EVIDENCE_STATUS.MISSING
        if (
          (chk.when || 'after') !== 'before'
          && chk.status === EVIDENCE_STATUS.PASSED
          && typeof workRev === 'number'
          && chk.workRev !== workRev
        ) {
          return EVIDENCE_STATUS.STALE
        }
        return chk.status || EVIDENCE_STATUS.MISSING
      })
      let agg = EVIDENCE_STATUS.PASSED
      let missingPostEdit = false
      if (statuses.includes(EVIDENCE_STATUS.FAILED)) agg = EVIDENCE_STATUS.FAILED
      else if (statuses.includes(EVIDENCE_STATUS.STALE)) agg = EVIDENCE_STATUS.STALE
      else if (statuses.includes(EVIDENCE_STATUS.UNKNOWN)) agg = EVIDENCE_STATUS.UNKNOWN
      else if (statuses.includes(EVIDENCE_STATUS.PENDING)) agg = EVIDENCE_STATUS.PENDING
      else if (statuses.includes(EVIDENCE_STATUS.MISSING)) agg = EVIDENCE_STATUS.MISSING
      else if (!it.deliverAtSatisfied) agg = EVIDENCE_STATUS.MISSING
      else if (verifyBy === 'machine' && isMutating) {
        const hasAfterCheck = it.checks.some((cid) => (this.checks.get(cid)?.when || 'after') !== 'before')
        if (!hasAfterCheck) {
          agg = EVIDENCE_STATUS.MISSING
          missingPostEdit = true
        }
      }
      if (verifyBy === 'human') {
        itemStates.push({ id: it.id, verifyBy: 'human', status: agg === EVIDENCE_STATUS.PASSED ? 'judgment_pending' : agg })
        continue
      }
      if (verifyBy === 'reviewer') {
        if (agg !== EVIDENCE_STATUS.PASSED) {
          itemStates.push({ id: it.id, verifyBy: 'reviewer', status: agg })
        } else if (reviewApprovedForRev) {
          itemStates.push({ id: it.id, verifyBy: 'reviewer', status: EVIDENCE_STATUS.PASSED, verifiedBy: 'reviewer' })
        } else {
          itemStates.push({ id: it.id, verifyBy: 'reviewer', status: 'review_pending' })
        }
        continue
      }
      itemStates.push({
        id: it.id,
        verifyBy: 'machine',
        status: agg,
        ...(missingPostEdit ? { reason: 'missing_post_edit_evidence' } : {}),
      })
    }
    const verifiedCount = itemStates.filter((i) => i.status === EVIDENCE_STATUS.PASSED).length
    const reviewerPendingCount = itemStates.filter((i) => i.status === 'review_pending').length
    const humanPendingCount = itemStates.filter((i) => i.status === 'judgment_pending').length
    const envBlockedCheckIds = [...this.checks.values()].filter((c) => c.envBlocked).map((c) => c.id)
    return {
      totalItems: itemStates.length,
      verifiedCount,
      reviewerPendingCount,
      humanPendingCount,
      itemStates,
      regressionStatus: this.regression ? this.regression.status : 'none',
      regressionEnvBlocked: Boolean(this.regression?.envBlocked),
      envBlockedCheckIds,
      inFlightCount: this.pendingCalls.size,
      userEditConflict: this.userEditConflict,
    }
  }
}
