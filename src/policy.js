/**
 * Pure, host-independent orchestration policy helpers for DSH-Orchestrator.
 *
 * Kept free of Cordis / DSH runtime dependencies so rules, audits, and
 * recommendations are deterministic, unit-testable, and portable across hosts.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeFilePath, pathsMatchOrNest } from './workers.js'

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[a-z0-9]+$/i

/** Return true if a file path looks like a unit/integration/e2e test file. */
export function isTestFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false
  const norm = normalizeFilePath(filePath)
  return Boolean(norm && TEST_FILE_RE.test(norm))
}

/**
 * Compare declared `targetFiles` against actual `modifiedFiles`, reporting
 * covered targets, missed targets, out-of-bounds edits, and coverage rate.
 */
export function analyzePlanCoverage(targetFiles = [], modifiedFiles = [], workspaceRoot = '') {
  const targets = [...new Set((Array.isArray(targetFiles) ? targetFiles : []).map((f) => normalizeFilePath(f, workspaceRoot)).filter(Boolean))]
  const modified = [...new Set((Array.isArray(modifiedFiles) ? modifiedFiles : []).map((f) => normalizeFilePath(f, workspaceRoot)).filter(Boolean))]

  if (targets.length === 0) {
    return {
      coveredTargetFiles: [],
      missedTargetFiles: [],
      outOfBoundsFiles: [],
      coverageRate: null,
    }
  }

  const coveredTargetFiles = []
  const missedTargetFiles = []
  for (const t of targets) {
    if (modified.some((m) => pathsMatchOrNest(m, t))) {
      coveredTargetFiles.push(t)
    } else {
      missedTargetFiles.push(t)
    }
  }

  const outOfBoundsFiles = []
  for (const m of modified) {
    if (!targets.some((t) => pathsMatchOrNest(m, t))) {
      outOfBoundsFiles.push(m)
    }
  }

  return {
    coveredTargetFiles,
    missedTargetFiles,
    outOfBoundsFiles,
    coverageRate: targets.length > 0 ? coveredTargetFiles.length / targets.length : null,
  }
}

/**
 * Identify modified test files and separate those declared in `targetFiles`
 * from undeclared test modifications ("Test Integrity Guard").
 */
export function detectTouchedTestFiles(modifiedFiles = [], targetFiles = [], workspaceRoot = '') {
  const modified = [...new Set((Array.isArray(modifiedFiles) ? modifiedFiles : []).map((f) => normalizeFilePath(f, workspaceRoot)).filter(Boolean))]
  const targets = [...new Set((Array.isArray(targetFiles) ? targetFiles : []).map((f) => normalizeFilePath(f, workspaceRoot)).filter(Boolean))]

  const touchedTestFiles = modified.filter((m) => isTestFilePath(m))
  const declaredTestFiles = []
  const undeclaredTestFiles = []
  for (const tf of touchedTestFiles) {
    if (targets.some((t) => pathsMatchOrNest(tf, t))) {
      declaredTestFiles.push(tf)
    } else {
      undeclaredTestFiles.push(tf)
    }
  }

  return {
    touchedTestFiles,
    declaredTestFiles,
    undeclaredTestFiles,
  }
}

/**
 * Synchronously inspect `workspaceRoot` for common project manifests and
 * return a suggested verification command `{ command, source }` or `null`.
 */
export function detectSuggestedVerifyCommand(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return null
  const root = workspaceRoot.trim()
  try {
    if (!existsSync(root)) return null

    const pkgPath = join(root, 'package.json')
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {}
      const pm = existsSync(join(root, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : (existsSync(join(root, 'yarn.lock'))
          ? 'yarn'
          : (existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb')) ? 'bun' : 'npm'))
      const runScript = (name) => (pm === 'npm' ? (name === 'test' ? 'npm test' : `npm run ${name}`) : `${pm} ${name}`)

      const testScript = typeof scripts.test === 'string' ? scripts.test.trim() : ''
      if (testScript && !/Error:\s*no test specified/i.test(testScript)) {
        return { command: runScript('test'), source: 'package.json' }
      }
      for (const candidate of ['check', 'typecheck', 'lint', 'build']) {
        if (typeof scripts[candidate] === 'string' && scripts[candidate].trim()) {
          return { command: runScript(candidate), source: 'package.json' }
        }
      }
    }

    if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'pytest.ini'))) {
      return { command: 'pytest', source: 'python' }
    }

    if (existsSync(join(root, 'composer.json'))) {
      const hasArtisan = existsSync(join(root, 'artisan'))
      return { command: hasArtisan ? 'php artisan test' : 'vendor/bin/phpunit', source: 'composer' }
    }

    if (existsSync(join(root, 'go.mod'))) {
      return { command: 'go test ./...', source: 'go.mod' }
    }

    if (existsSync(join(root, 'Cargo.toml'))) {
      return { command: 'cargo test', source: 'Cargo.toml' }
    }

    const makefilePath = join(root, 'Makefile')
    if (existsSync(makefilePath)) {
      const mk = readFileSync(makefilePath, 'utf8')
      if (/^test\s*:/m.test(mk)) {
        return { command: 'make test', source: 'Makefile' }
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Evaluate whether KV-cache on the active Planner has likely cooled down
 * beyond the cache TTL on a large context.
 */
export function evaluateContextCooling({
  billedInput = 0,
  lastPlannerStepTs = 0,
  now = Date.now(),
  thresholdTokens = 100000,
  ttlMs = 300000,
} = {}) {
  const ts = Number(lastPlannerStepTs) || 0
  const idleSec = ts > 0 ? Math.max(0, Math.round((now - ts) / 1000)) : null
  const cooled = Boolean(ts > 0 && (now - ts) >= ttlMs)
  const suggestSlim = Boolean(cooled && (Number(billedInput) || 0) >= thresholdTokens)
  return { cooled, idleSec, suggestSlim }
}

/**
 * Evaluate whether a turn is stuck in a rework / repeated-error loop
 * ("Context Poisoning / Stall Breaker").
 */
export function evaluateStallRisk(rt = null, state = null) {
  const reworkRounds = Number(rt?.reviewRoundsInTurn) || 0
  const handoffs = Number(state?.handoffsInTurn) || 0
  const toolErrors = Number(rt?.toolErrorsInTurn) || 0
  const consecErrors = Number(rt?.consecutiveToolErrors) || 0

  let repeatedSignature = null
  let repeatedMax = 0
  const maps = [rt?.directErrorCounts, rt?.toolFailureCounts]
  for (const m of maps) {
    if (m && typeof m.entries === 'function') {
      for (const [sig, cnt] of m.entries()) {
        if ((Number(cnt) || 0) > repeatedMax) {
          repeatedMax = Number(cnt) || 0
          repeatedSignature = sig
        }
      }
    }
  }

  let stalled = false
  let reason = ''
  if (reworkRounds >= 2) {
    stalled = true
    reason = `${reworkRounds} rework rounds in current turn`
  } else if (repeatedMax >= 2) {
    stalled = true
    reason = `Repeated failure on ${repeatedSignature || 'tool'} (${repeatedMax}×)`
  } else if (handoffs >= 4 && toolErrors >= 2) {
    stalled = true
    reason = `${handoffs} handoffs with ${toolErrors} tool errors in current turn`
  } else if (consecErrors >= 3) {
    stalled = true
    reason = `${consecErrors} consecutive tool errors`
  }

  return {
    stalled,
    reason,
    reworkRounds,
    repeatedSignature,
  }
}

/**
 * Advise Planner when a large batch of targetFiles is stuffed into one
 * isolated Worker while parallel workers are allowed.
 */
export function evaluateWorkerSplitAdvice({ targetFiles = [], mode = 'auto', maxParallelWorkers = 3 } = {}) {
  if (mode !== 'isolated') return ''
  if ((Number(maxParallelWorkers) || 1) <= 1) return ''
  const files = Array.isArray(targetFiles) ? targetFiles.filter(Boolean) : []
  if (files.length < 8) return ''
  return `Tip: ${files.length} targetFiles were queued into a single Isolated Worker. For faster execution under ~80K context, consider splitting independent directories/modules into 2–${Math.min(3, maxParallelWorkers)} orthogonal parallel Workers.`
}

/**
 * Evaluate soft per-session USD and Planner-step budgets.
 */
export function evaluateSessionBudget({
  actualUsd = 0,
  plannerSteps = 0,
  budgetUsd = 0,
  budgetPlannerSteps = 0,
} = {}) {
  const capUsd = Number(budgetUsd) > 0 ? Number(budgetUsd) : 0
  const capSteps = Number(budgetPlannerSteps) > 0 ? Math.trunc(Number(budgetPlannerSteps)) : 0
  const spentUsd = Math.max(0, Number(actualUsd) || 0)
  const spentSteps = Math.max(0, Math.trunc(Number(plannerSteps) || 0))

  const hasBudget = capUsd > 0 || capSteps > 0
  const usdPct = capUsd > 0 ? spentUsd / capUsd : null
  const stepsPct = capSteps > 0 ? spentSteps / capSteps : null

  const reasons = []
  let warning = false
  let exceeded = false
  if (usdPct !== null) {
    if (usdPct >= 1) {
      exceeded = true
      reasons.push(`USD budget exceeded (\$${spentUsd.toFixed(2)} / \$${capUsd.toFixed(2)})`)
    } else if (usdPct >= 0.8) {
      warning = true
      reasons.push(`USD budget at ${Math.round(usdPct * 100)}% (\$${spentUsd.toFixed(2)} / \$${capUsd.toFixed(2)})`)
    }
  }
  if (stepsPct !== null) {
    if (stepsPct >= 1) {
      exceeded = true
      reasons.push(`Planner step budget exceeded (${spentSteps} / ${capSteps})`)
    } else if (stepsPct >= 0.8) {
      warning = true
      reasons.push(`Planner step budget at ${Math.round(stepsPct * 100)}% (${spentSteps} / ${capSteps})`)
    }
  }

  return {
    hasBudget,
    budgetUsd: capUsd,
    budgetPlannerSteps: capSteps,
    actualUsd: spentUsd,
    plannerSteps: spentSteps,
    usdPct,
    stepsPct,
    warning,
    exceeded,
    reason: reasons.join('; '),
  }
}

function fmtRouteLabel(r) {
  if (!r || !r.model) return '(unset)'
  const base = r.provider ? `${r.provider}/${r.model}` : r.model
  return r.reasoningEffort ? `${base} (${r.reasoningEffort})` : base
}

/**
 * Deterministically build a concise, de-noised Markdown handoff brief so the
 * user can start a fresh session cleanly without carrying context poisoning.
 */
export function buildCleanSlateBrief({ sessionId = '', session = null, runtime = null, effective = null, telemetrySummary = null } = {}) {
  const lines = ['# Clean-Slate Handoff Brief']
  const plannerStr = fmtRouteLabel(effective?.planner || session?.planner)
  const executorStr = fmtRouteLabel(effective?.executor || session?.executor)
  lines.push(`- **Source Session**: \`${sessionId || session?.sessionId || 'unknown'}\``)
  lines.push(`- **Routes**: Planner \`${plannerStr}\` -> Executor \`${executorStr}\``)
  if (runtime?.workspaceRoot) lines.push(`- **Workspace**: \`${runtime.workspaceRoot}\``)

  const planSummary = session?.activePlanSummary || ''
  const activePlan = typeof session?.activePlan === 'string' ? session.activePlan.trim() : ''
  if (planSummary || activePlan) {
    lines.push('')
    lines.push('## Current Goal & Plan')
    if (planSummary) lines.push(`Summary: ${planSummary}`)
    if (activePlan) {
      const capped = activePlan.length > 900 ? `${activePlan.slice(0, 900)}\n...` : activePlan
      lines.push(capped)
    }
  }

  const modFiles = [...new Set([
    ...(runtime?.modifiedFiles ? [...runtime.modifiedFiles] : (session?.modifiedFiles || [])),
    ...(runtime?.isolatedWorkerModifiedFiles ? [...runtime.isolatedWorkerModifiedFiles] : []),
  ])]
  const tgtFiles = runtime?.targetFiles?.length ? runtime.targetFiles : (runtime?.isolatedWorkerTargetFiles || [])
  const coverage = analyzePlanCoverage(tgtFiles, modFiles, runtime?.workspaceRoot || '')
  const testAudit = detectTouchedTestFiles(modFiles, tgtFiles, runtime?.workspaceRoot || '')

  lines.push('')
  lines.push('## Files & Coverage')
  lines.push(modFiles.length > 0 ? `- **Modified (${modFiles.length})**: ${modFiles.slice(0, 20).map((f) => `\`${f}\``).join(', ')}` : '- **Modified**: none observed yet')
  if (coverage.coveredTargetFiles.length > 0) {
    lines.push(`- **Covered Targets**: ${coverage.coveredTargetFiles.slice(0, 12).map((f) => `\`${f}\``).join(', ')}`)
  }
  if (coverage.missedTargetFiles.length > 0) {
    lines.push(`- **Missed Targets**: ${coverage.missedTargetFiles.slice(0, 12).map((f) => `\`${f}\``).join(', ')}`)
  }
  if (coverage.outOfBoundsFiles.length > 0) {
    lines.push(`- **Out-of-Bounds Edits**: ${coverage.outOfBoundsFiles.slice(0, 12).map((f) => `\`${f}\``).join(', ')}`)
  }
  if (testAudit.touchedTestFiles.length > 0) {
    lines.push(`- **Touched Test Files**: ${testAudit.touchedTestFiles.slice(0, 12).map((f) => `\`${f}\``).join(', ')}`)
  }

  const verify = runtime?.verifyEvidence || session?.verification
  const stall = evaluateStallRisk(runtime, session)
  const lastErr = runtime?.lastExecutorError || session?.lastExecutorError
  lines.push('')
  lines.push('## Verification & Blockers')
  if (verify?.command) {
    lines.push(`- **Verify Command**: \`${verify.command}\` (status: ${verify.status || 'unknown'})`)
  } else {
    lines.push('- **Verify Command**: not run / not specified')
  }
  if (stall.stalled) {
    lines.push(`- **Stall Signal**: ${stall.reason}`)
  }
  if (lastErr) {
    lines.push(`- **Last Error**: ${String(lastErr).slice(0, 300)}`)
  }
  if (telemetrySummary?.stepCount > 0) {
    lines.push(`- **Prior Telemetry**: ${telemetrySummary.stepCount} step(s), ${Math.round((telemetrySummary.cacheHitRate || 0) * 100)}% cache hit`)
  }

  lines.push('')
  lines.push('## Next Step in Fresh Session')
  lines.push('Start from verified workspace state on disk (`git status` / `git diff`). Confirm root cause before editing and run the verification command after changes.')
  return lines.join('\n')
}

function pairRouteStr(r) {
  if (!r || !r.model) return ''
  return r.provider ? `${r.provider}/${r.model}` : r.model
}

/**
 * Aggregate empirical track records per `Planner -> Executor` pair across
 * orchestrated sessions (`completedTurns >= 3` marks `sampleSufficient = true`).
 */
export function computePairTrackRecords(sessions = []) {
  const buckets = new Map()
  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    if (!s || !s.planner || !s.executor) continue
    const tel = s.telemetry
    const isOrch = Boolean(s.enabled || (s.totalHandoffs || 0) > 0 || (tel && (tel.byRole?.executor?.stepCount || 0) > 0))
    if (!isOrch) continue

    const pKey = pairRouteStr(s.planner)
    const eKey = pairRouteStr(s.executor)
    if (!pKey || !eKey) continue
    const key = `${pKey} -> ${eKey}`
    if (!buckets.has(key)) {
      buckets.set(key, {
        pairKey: key,
        planner: { provider: s.planner.provider || '', model: s.planner.model },
        executor: { provider: s.executor.provider || '', model: s.executor.model },
        sessionCount: 0,
        completedTurns: 0,
        firstPassTurns: 0,
        reworkTurns: 0,
        totalBilled: 0,
        totalCacheRead: 0,
        execSteps: 0,
        execDurSumMs: 0,
        workerCount: 0,
        workerStepsSum: 0,
        totalSavedUsd: 0,
      })
    }
    const b = buckets.get(key)
    b.sessionCount += 1
    const ct = Number(s.completedTurns) || 0
    const fp = Number(s.firstPassTurns) || 0
    b.completedTurns += ct
    b.firstPassTurns += fp
    b.reworkTurns += Math.max(0, ct - fp)
    if (tel) {
      b.totalBilled += Number(tel.billedInputTokens) || 0
      b.totalCacheRead += Number(tel.cacheReadTokens) || 0
      const es = Number(tel.byRole?.executor?.stepCount) || 0
      const ems = Number(tel.byRole?.executor?.avgDurationMs) || 0
      b.execSteps += es
      b.execDurSumMs += es * ems
    }
    if ((s.childCount || 0) > 0) {
      b.workerCount += s.childCount
      b.workerStepsSum += Number(s.childSteps) || 0
    }
    if (typeof s.savings?.savedUsd === 'number') {
      b.totalSavedUsd += s.savings.savedUsd
    }
  }

  const out = []
  for (const b of buckets.values()) {
    out.push({
      pairKey: b.pairKey,
      planner: b.planner,
      executor: b.executor,
      sessionCount: b.sessionCount,
      completedTurns: b.completedTurns,
      firstPassTurns: b.firstPassTurns,
      firstPassRate: b.completedTurns > 0 ? b.firstPassTurns / b.completedTurns : null,
      reworkTurns: b.reworkTurns,
      avgCacheHitRate: b.totalBilled > 0 ? b.totalCacheRead / b.totalBilled : null,
      avgExecutorStepMs: b.execSteps > 0 ? Math.round(b.execDurSumMs / b.execSteps) : 0,
      totalExecutorSteps: b.execSteps,
      avgWorkerSteps: b.workerCount > 0 ? Math.round(b.workerStepsSum / b.workerCount) : null,
      totalSavedUsd: b.totalSavedUsd,
      sampleSufficient: b.completedTurns >= 3,
    })
  }

  out.sort((a, b) => {
    if (a.sampleSufficient !== b.sampleSufficient) return a.sampleSufficient ? -1 : 1
    const aRate = a.firstPassRate ?? -1
    const bRate = b.firstPassRate ?? -1
    if (aRate !== bRate) return bRate - aRate
    return b.completedTurns - a.completedTurns
  })
  return out
}
