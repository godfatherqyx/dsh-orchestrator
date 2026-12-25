import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { scanArtifactTree } from './artifact-scan.js'

const execFileAsync = promisify(execFile)

export const COVERAGE_ARTIFACT_PATH_RE = /(?:^|\/)(?:coverage|\.nyc_output|htmlcov|\.coverage(?:\.[^/]+)?)(?:\/|$)/i
export const CACHE_ARTIFACT_PATH_RE = /(?:^|\/)(?:\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.hypothesis|\.eslintcache|\.vitest|\.jest)(?:\/|$)/i
export const TEST_ARTIFACT_PATH_RE = /(?:^|\/)(?:coverage|\.nyc_output|htmlcov|\.coverage(?:\.[^/]+)?|\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.hypothesis|\.eslintcache|\.vitest|\.jest)(?:\/|$)/i

const NEGATED_COVERAGE_RE = /\b(?:don't|do not|without|no|avoid|skip|never|remove|clean|don’t)\b[^.\n;]{0,40}\b(?:coverage|htmlcov|lcov|\.coverage)\b|(?:不要|勿|避免|跳过|清理|不生成|不保留|禁止)[^.\n;]{0,40}(?:coverage|htmlcov|lcov|\.coverage|覆盖率)/i
const POSITIVE_COVERAGE_RE = /\b(?:generate|write|output|save|keep|deliver|commit|include|produce|create|update|export)\b[^.\n;]{0,40}\b(?:coverage|htmlcov|lcov|\.coverage)\b|(?:生成|输出|保存|保留|交付|提交|导出)[^.\n;]{0,40}(?:coverage|htmlcov|lcov|\.coverage|覆盖率)|(?:coverage report|覆盖率报告)/i
const NEGATED_CACHE_RE = /\b(?:don't|do not|without|no|avoid|skip|never|remove|clean|don’t)\b[^.\n;]{0,40}\b(?:cache|\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.eslintcache)\b|(?:不要|勿|避免|跳过|清理|不生成|不保留|禁止)[^.\n;]{0,40}(?:cache|\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.eslintcache|缓存)/i
const POSITIVE_CACHE_RE = /\b(?:keep|deliver|commit|save|preserve)\b[^.\n;]{0,40}\b(?:cache|\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.eslintcache)\b|(?:保留|交付|提交|保存)[^.\n;]{0,40}(?:cache|\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.eslintcache|缓存)/i

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/
const HELP_OR_INFO_FLAG_RE = /(?:^|\s)(?:--help|-h|--version|-v|--showConfig|--listTests)(?=\s|$)/
const POSIX_SAFE_PATH_RE = /^[A-Za-z0-9._\/-]+$/
const COVERAGE_DIR_TARGET_RE = /(?:^|\/)(?:coverage|\.nyc_output|htmlcov)$/i
const CACHE_DIR_TARGET_RE = /(?:^|\/)(?:\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.hypothesis|\.eslintcache|\.vitest|\.jest)$/i
const EXACT_COVERAGE_FILE_RE = /(?:^|[^A-Za-z0-9._\/-])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)*(?:coverage|\.nyc_output|htmlcov)\/[A-Za-z0-9._\/-]+\.[A-Za-z0-9]{1,10})(?=$|[^A-Za-z0-9._\/-]|\.(?![A-Za-z0-9_-]))/gi
const EXACT_COVERAGE_DIR_RE = /(?:^|[^A-Za-z0-9._\/-])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)*(?:coverage|\.nyc_output|htmlcov))\/(?=$|[^A-Za-z0-9._\/-])/gi
const EXACT_CACHE_DIR_RE = /(?:^|[^A-Za-z0-9._\/-])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)*(?:\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.hypothesis|\.eslintcache|\.vitest|\.jest))\/(?=$|[^A-Za-z0-9._\/-])/gi
const EXCLUSIVE_SINGLE_COVERAGE_RE = /(?:\b(?:only|just|solely|single)\b[^.\n;]{0,40}\b(?:coverage|htmlcov|lcov|\.coverage)\b|(?:仅|只)(?:交付|保留|输出|保存|生成|提交)[^.\n;。；]{0,30}(?:这份|这一份|单个|单一|一个)?[^.\n;。；]{0,20}(?:覆盖率|coverage|htmlcov|lcov|\.coverage)|(?:这份|这一份)覆盖率报告)/i

function shellQuote(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`
}

function normalizeIsoPath(val, platform = process.platform) {
  const raw = String(val || '')
  return platform === 'win32' ? raw.replace(/\\/g, '/') : raw
}

function isWinQuotableIsoPath(val) {
  const norm = normalizeIsoPath(val, 'win32')
  return norm.length > 0 && !/[\x00-\x1f\x7f"`$%!]/.test(norm)
}

function quoteIsoPath(val, platform = process.platform) {
  if (platform === 'win32') {
    const norm = normalizeIsoPath(val, 'win32')
    if (!isWinQuotableIsoPath(norm)) {
      throw new Error('unsafe_isolation_path')
    }
    return `"${norm}"`
  }
  return shellQuote(val)
}

function normalizeRelArtifactPath(rawPath) {
  return String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function isPathInDirSet(relPath, dirSet) {
  if (!dirSet || dirSet.size === 0) return false
  for (const dir of dirSet) {
    if (relPath === dir || relPath.startsWith(`${dir}/`)) return true
  }
  return false
}

function isSpecificArtifactFileTarget(rawTarget, pathRe, dirTargetRe) {
  const raw = String(rawTarget || '').trim().replace(/\\/g, '/')
  const norm = normalizeRelArtifactPath(raw)
  if (!norm || raw.endsWith('/')) return false
  if (!pathRe.test(norm)) return false
  return !dirTargetRe.test(norm)
}

function isExplicitArtifactDirTarget(rawTarget, pathRe, dirTargetRe) {
  const raw = String(rawTarget || '').trim().replace(/\\/g, '/')
  const norm = normalizeRelArtifactPath(raw)
  if (!norm || !pathRe.test(norm)) return false
  return raw.endsWith('/') || dirTargetRe.test(norm)
}

/**
 * Determine whether the user or contract explicitly requested coverage or cache
 * deliverables inside the workspace.
 */
export function detectRequestedArtifacts({ userText = '', summary = '', plan = '', writeTargets = [], items = [] } = {}) {
  const targets = Array.isArray(writeTargets) ? writeTargets : []
  const coverageTargets = targets.filter((t) => COVERAGE_ARTIFACT_PATH_RE.test(String(t || '').replace(/\\/g, '/')))
  const cacheTargets = targets.filter((t) => CACHE_ARTIFACT_PATH_RE.test(String(t || '').replace(/\\/g, '/')))
  const exactCoveragePaths = new Set()
  const exactCoverageDirs = new Set()
  const exactCachePaths = new Set()
  const exactCacheDirs = new Set()

  for (const t of coverageTargets) {
    const norm = normalizeRelArtifactPath(t)
    if (!norm) continue
    if (isSpecificArtifactFileTarget(t, COVERAGE_ARTIFACT_PATH_RE, COVERAGE_DIR_TARGET_RE)) {
      exactCoveragePaths.add(norm)
    } else if (isExplicitArtifactDirTarget(t, COVERAGE_ARTIFACT_PATH_RE, COVERAGE_DIR_TARGET_RE)) {
      exactCoverageDirs.add(norm)
    }
  }
  for (const t of cacheTargets) {
    const norm = normalizeRelArtifactPath(t)
    if (!norm) continue
    if (isSpecificArtifactFileTarget(t, CACHE_ARTIFACT_PATH_RE, CACHE_DIR_TARGET_RE)) {
      exactCachePaths.add(norm)
    } else if (isExplicitArtifactDirTarget(t, CACHE_ARTIFACT_PATH_RE, CACHE_DIR_TARGET_RE)) {
      exactCacheDirs.add(norm)
    }
  }

  const itemTexts = Array.isArray(items)
    ? items.map((it) => `${it?.quote || ''} ${it?.expect || ''}`).join('\n')
    : ''
  const combined = [userText, summary, plan, itemTexts].filter(Boolean).join('\n')
  const covNegated = Boolean(combined && NEGATED_COVERAGE_RE.test(combined))
  const cacheNegated = Boolean(combined && NEGATED_CACHE_RE.test(combined))

  if (combined && !covNegated) {
    EXACT_COVERAGE_FILE_RE.lastIndex = 0
    let m
    while ((m = EXACT_COVERAGE_FILE_RE.exec(combined)) !== null) {
      const prefixLen = m[0].length - m[1].length
      const beforeMatch = combined.slice(Math.max(0, m.index + prefixLen - 3), m.index + prefixLen)
      if (beforeMatch.endsWith('://')) continue
      const norm = normalizeRelArtifactPath(m[1])
      if (norm) exactCoveragePaths.add(norm)
    }
    EXACT_COVERAGE_DIR_RE.lastIndex = 0
    while ((m = EXACT_COVERAGE_DIR_RE.exec(combined)) !== null) {
      const prefixLen = m[0].length - m[1].length
      const beforeMatch = combined.slice(Math.max(0, m.index + prefixLen - 3), m.index + prefixLen)
      if (beforeMatch.endsWith('://')) continue
      const norm = normalizeRelArtifactPath(m[1])
      if (norm) exactCoverageDirs.add(norm)
    }
  }

  if (combined && !cacheNegated) {
    EXACT_CACHE_DIR_RE.lastIndex = 0
    let m
    while ((m = EXACT_CACHE_DIR_RE.exec(combined)) !== null) {
      const norm = normalizeRelArtifactPath(m[1])
      if (norm) exactCacheDirs.add(norm)
    }
  }

  let coverage = coverageTargets.length > 0 || exactCoveragePaths.size > 0 || exactCoverageDirs.size > 0
  let cache = cacheTargets.length > 0 || exactCachePaths.size > 0 || exactCacheDirs.size > 0

  if (!coverage && combined && POSITIVE_COVERAGE_RE.test(combined) && !covNegated) {
    coverage = true
  }
  if (!cache && combined && POSITIVE_CACHE_RE.test(combined) && !cacheNegated) {
    cache = true
  }

  let coverageScope = 'none'
  if (exactCoveragePaths.size > 0) {
    coverageScope = 'exact'
  } else if (exactCoverageDirs.size > 0) {
    coverageScope = 'dir'
  } else if (coverage) {
    coverageScope = (combined && EXCLUSIVE_SINGLE_COVERAGE_RE.test(combined)) ? 'ambiguous' : 'dir'
  }

  const cacheScope = exactCachePaths.size > 0 ? 'exact' : (cache ? 'dir' : 'none')

  return {
    coverage,
    cache,
    coverageScope,
    cacheScope,
    exactCoveragePaths,
    exactCoverageDirs,
    exactCachePaths,
    exactCacheDirs,
    any: coverage || cache,
  }
}

/**
 * Check whether a workspace-relative artifact path was explicitly requested as a deliverable.
 */
export function isArtifactPathRequested(relPath, requested = { coverage: false, cache: false }, targetNormSet = null) {
  const norm = normalizeRelArtifactPath(relPath)
  if (!norm) return false
  if (targetNormSet && targetNormSet.has(norm) && !COVERAGE_DIR_TARGET_RE.test(norm) && !CACHE_DIR_TARGET_RE.test(norm)) {
    return true
  }
  if (requested?.coverage) {
    if (requested.coverageScope === 'exact') {
      if (requested.exactCoveragePaths?.has(norm)) return true
    } else if (requested.coverageScope === 'ambiguous') {
      return false
    } else if (requested.exactCoverageDirs?.size > 0) {
      if (isPathInDirSet(norm, requested.exactCoverageDirs)) return true
    } else if (COVERAGE_ARTIFACT_PATH_RE.test(norm)) {
      return true
    }
  }
  if (requested?.cache) {
    if (requested.cacheScope === 'exact') {
      if (requested.exactCachePaths?.has(norm)) return true
    } else if (requested.exactCacheDirs?.size > 0) {
      if (isPathInDirSet(norm, requested.exactCacheDirs)) return true
    } else if (CACHE_ARTIFACT_PATH_RE.test(norm)) {
      return true
    }
  }
  return false
}

function hasUnsafeShellConstructsForRewrite(command) {
  if (!command || typeof command !== 'string' || /[\r\n]/.test(command)) return true
  let quote = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== '\'') { escaped = true; continue }
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === '\'' || ch === '"') { quote = ch; continue }
    if (ch === ';' || ch === '|') return true
    if (ch === '&') {
      if (command[i + 1] === '&') { i += 1; continue }
      if (i > 0 && command[i - 1] === '>') continue
      if (command[i + 1] === '>') { i += 1; continue }
      return true
    }
  }
  return quote !== null || escaped
}

function splitTopLevelAndSegments(command) {
  const segments = []
  let start = 0
  let quote = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== '\'') { escaped = true; continue }
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === '\'' || ch === '"') { quote = ch; continue }
    if (ch === '&' && command[i + 1] === '&') {
      segments.push(command.slice(start, i))
      i += 1
      start = i + 1
    }
  }
  segments.push(command.slice(start))
  return segments
}

function tokenizeQuotedWords(segment) {
  const tokens = []
  let quote = null
  let escaped = false
  let cur = ''
  let inTok = false
  let tokStart = -1
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (escaped) {
      if (!inTok) { tokStart = i - 1; inTok = true }
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== '\'') {
      if (!inTok) { tokStart = i; inTok = true }
      cur += ch
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      cur += ch
      continue
    }
    if (ch === '\'' || ch === '"') {
      if (!inTok) { tokStart = i; inTok = true }
      quote = ch
      cur += ch
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (inTok) {
        tokens.push({ raw: cur, unquoted: stripQuotes(cur), start: tokStart, end: i })
        cur = ''
        inTok = false
      }
      continue
    }
    if (!inTok) { tokStart = i; inTok = true }
    cur += ch
  }
  if (quote !== null || escaped) return null
  if (inTok) tokens.push({ raw: cur, unquoted: stripQuotes(cur), start: tokStart, end: segment.length })
  return tokens
}

function stripQuotes(tok) {
  if (tok.length >= 2 && ((tok.startsWith('\'') && tok.endsWith('\'')) || (tok.startsWith('"') && tok.endsWith('"')))) {
    return tok.slice(1, -1)
  }
  return tok
}

function findExecutableStart(tokens) {
  let idx = 0
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx].unquoted)) idx += 1
  return idx
}

function detectDirectRunner(tokens, idx) {
  if (idx >= tokens.length) return null
  const first = tokens[idx].unquoted
  const second = tokens[idx + 1]?.unquoted || ''
  const third = tokens[idx + 2]?.unquoted || ''

  const matchBin = (name) => first === name || first.endsWith(`/${name}`) || first.endsWith(`\\${name}`)

  if (matchBin('jest')) return { runner: 'jest', execIdx: idx }
  if (matchBin('vitest')) return { runner: 'vitest', execIdx: idx }
  if (matchBin('c8')) return { runner: 'c8', execIdx: idx }
  if (matchBin('nyc')) return { runner: 'nyc', execIdx: idx }
  if (matchBin('eslint')) return { runner: 'eslint', execIdx: idx }
  if (matchBin('pytest') || matchBin('py.test')) return { runner: 'pytest', execIdx: idx }

  if ((first === 'npx' || first === 'bunx' || first === 'yarn') && second) {
    if (second === 'jest' || second === 'vitest' || second === 'c8' || second === 'nyc' || second === 'eslint') {
      return { runner: second, execIdx: idx + 1 }
    }
  }
  if (first === 'pnpm' && second === 'exec' && third) {
    if (third === 'jest' || third === 'vitest' || third === 'c8' || third === 'nyc' || third === 'eslint') {
      return { runner: third, execIdx: idx + 2 }
    }
  }
  if ((matchBin('python') || matchBin('python3')) && second === '-m' && (third === 'pytest' || third === 'py.test')) {
    return { runner: 'pytest', execIdx: idx + 2 }
  }
  if ((first === 'uv' || first === 'poetry') && second === 'run' && (third === 'pytest' || third === 'py.test')) {
    return { runner: 'pytest', execIdx: idx + 2 }
  }

  if (first === 'npm' && (second === 'test' || second === 't')) {
    return { runner: 'npm-script', scriptName: 'test', pm: 'npm', execIdx: idx + 1 }
  }
  if (first === 'npm' && second === 'run' && third && !third.startsWith('-')) {
    return { runner: 'npm-script', scriptName: third, pm: 'npm', execIdx: idx + 2 }
  }
  if (first === 'pnpm' && second === 'test') {
    return { runner: 'npm-script', scriptName: 'test', pm: 'pnpm', execIdx: idx + 1 }
  }
  if (first === 'pnpm' && second === 'run' && third && !third.startsWith('-')) {
    return { runner: 'npm-script', scriptName: third, pm: 'pnpm', execIdx: idx + 2 }
  }
  if (first === 'yarn' && second === 'test') {
    return { runner: 'npm-script', scriptName: 'test', pm: 'yarn', execIdx: idx + 1 }
  }
  if (first === 'yarn' && second && !second.startsWith('-') && second !== 'exec') {
    return { runner: 'npm-script', scriptName: second, pm: 'yarn', execIdx: idx + 1 }
  }
  return null
}

function readPackageScript(workdir, scriptName) {
  if (!workdir || !scriptName) return null
  try {
    const pkgPath = join(workdir, 'package.json')
    if (!existsSync(pkgPath)) return null
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const body = raw?.scripts?.[scriptName]
    return typeof body === 'string' ? body.trim() : null
  } catch {
    return null
  }
}

function buildJestFlags(seg, isoRoot, requested, extraText = '', platform = process.platform) {
  const flags = []
  const hay = `${seg} ${extraText}`
  if (!requested.coverage && !/(?:^|\s)--coverage(?:Directory|-directory)(?:=|\s|$)/.test(hay)) {
    flags.push(`--coverageDirectory=${quoteIsoPath(join(isoRoot, 'coverage'), platform)}`)
  }
  if (!requested.cache && !/(?:^|\s)--cache(?:Directory|-directory)(?:=|\s|$)/.test(hay)) {
    flags.push(`--cacheDirectory=${quoteIsoPath(join(isoRoot, 'jest_cache'), platform)}`)
  }
  return flags
}

function buildVitestFlags(seg, isoRoot, requested, extraText = '', platform = process.platform) {
  const flags = []
  const hay = `${seg} ${extraText}`
  if (!requested.coverage && !/(?:^|\s)--coverage\.reportsDirectory(?:=|\s|$)/.test(hay)) {
    flags.push(`--coverage.reportsDirectory=${quoteIsoPath(join(isoRoot, 'coverage'), platform)}`)
  }
  return flags
}

function rewriteSegmentForIsolation(seg, { workdir, isoRoot, requested, platform = process.platform }) {
  const trimmed = seg.trim()
  if (!trimmed || HELP_OR_INFO_FLAG_RE.test(trimmed)) {
    return { command: seg, cliIsolated: [], unisolatableReason: null }
  }
  const tokens = tokenizeQuotedWords(seg)
  if (!tokens || tokens.length === 0) {
    return { command: seg, cliIsolated: [], unisolatableReason: null }
  }
  const execStart = findExecutableStart(tokens)
  const detected = detectDirectRunner(tokens, execStart)
  if (!detected) {
    return { command: seg, cliIsolated: [], unisolatableReason: null }
  }

  const cliIsolated = []
  try {
    if (detected.runner === 'jest') {
      const flags = buildJestFlags(seg, isoRoot, requested, '', platform)
      if (flags.length > 0) {
        cliIsolated.push('jest')
        return { command: `${seg} ${flags.join(' ')}`, cliIsolated, unisolatableReason: null }
      }
      return { command: seg, cliIsolated, unisolatableReason: null }
    }

    if (detected.runner === 'vitest') {
      const flags = buildVitestFlags(seg, isoRoot, requested, '', platform)
      if (flags.length > 0) {
        cliIsolated.push('vitest')
        return { command: `${seg} ${flags.join(' ')}`, cliIsolated, unisolatableReason: null }
      }
      return { command: seg, cliIsolated, unisolatableReason: null }
    }

    if (detected.runner === 'c8') {
      if (!requested.coverage && !/(?:^|\s)(?:--reports-dir|--report-dir|-o|--temp-directory)(?:=|\s|$)/.test(seg)) {
        const tok = tokens[detected.execIdx]
        const insert = ` --reports-dir=${quoteIsoPath(join(isoRoot, 'coverage'), platform)} --temp-directory=${quoteIsoPath(join(isoRoot, 'c8_tmp'), platform)}`
        cliIsolated.push('c8')
        return { command: seg.slice(0, tok.end) + insert + seg.slice(tok.end), cliIsolated, unisolatableReason: null }
      }
      return { command: seg, cliIsolated, unisolatableReason: null }
    }

    if (detected.runner === 'nyc') {
      if (!requested.coverage && !/(?:^|\s)(?:--report-dir|--reportDir|--temp-dir|--tempDir|--temp-directory)(?:=|\s|$)/.test(seg)) {
        const tok = tokens[detected.execIdx]
        const insert = ` --report-dir=${quoteIsoPath(join(isoRoot, 'coverage'), platform)} --temp-dir=${quoteIsoPath(join(isoRoot, 'nyc_output'), platform)}`
        cliIsolated.push('nyc')
        return { command: seg.slice(0, tok.end) + insert + seg.slice(tok.end), cliIsolated, unisolatableReason: null }
      }
      return { command: seg, cliIsolated, unisolatableReason: null }
    }

    if (detected.runner === 'eslint') {
      if (!requested.cache && /(?:^|\s)--cache(?:\s|$)/.test(seg) && !/(?:^|\s)--cache-location(?:=|\s|$)/.test(seg)) {
        cliIsolated.push('eslint')
        return { command: `${seg} --cache-location=${quoteIsoPath(join(isoRoot, 'eslintcache'), platform)}`, cliIsolated, unisolatableReason: null }
      }
      return { command: seg, cliIsolated, unisolatableReason: null }
    }

    if (detected.runner === 'pytest') {
      if (!requested.coverage) {
        let rewritten = seg
        let changed = false
        const htmlDir = quoteIsoPath(join(isoRoot, 'htmlcov'), platform)
        if (/--cov-report=html(?=\s|$)/.test(rewritten)) {
          rewritten = rewritten.replace(/--cov-report=html(?=\s|$)/g, `--cov-report=html:${htmlDir}`)
          changed = true
        }
        if (/--cov-report\s+html(?=\s|$)/.test(rewritten)) {
          rewritten = rewritten.replace(/--cov-report\s+html(?=\s|$)/g, `--cov-report html:${htmlDir}`)
          changed = true
        }
        if (changed) cliIsolated.push('pytest-htmlcov')
        return { command: rewritten, cliIsolated, unisolatableReason: null }
      }
      return { command: seg, cliIsolated, unisolatableReason: null }
    }

    if (detected.runner === 'npm-script') {
      const scriptBody = readPackageScript(workdir, detected.scriptName)
      if (!scriptBody) {
        return { command: seg, cliIsolated, unisolatableReason: null }
      }
      if (hasUnsafeShellConstructsForRewrite(scriptBody) || splitTopLevelAndSegments(scriptBody).length > 1) {
        return { command: seg, cliIsolated, unisolatableReason: `chained_package_script:${detected.scriptName}` }
      }
      const scriptTokens = tokenizeQuotedWords(scriptBody)
      if (!scriptTokens || scriptTokens.length === 0) {
        return { command: seg, cliIsolated, unisolatableReason: null }
      }
      const innerDetected = detectDirectRunner(scriptTokens, findExecutableStart(scriptTokens))
      if (!innerDetected) {
        return { command: seg, cliIsolated, unisolatableReason: null }
      }
      if (innerDetected.runner === 'jest') {
        const flags = buildJestFlags(seg, isoRoot, requested, scriptBody, platform)
        if (flags.length > 0) {
          const hasDoubleDash = tokens.some((t) => t.unquoted === '--')
          const sep = (detected.pm === 'npm' && !hasDoubleDash) ? ' -- ' : ' '
          cliIsolated.push(`npm-script:jest`)
          return { command: `${seg}${sep}${flags.join(' ')}`, cliIsolated, unisolatableReason: null }
        }
      } else if (innerDetected.runner === 'vitest') {
        const flags = buildVitestFlags(seg, isoRoot, requested, scriptBody, platform)
        if (flags.length > 0) {
          const hasDoubleDash = tokens.some((t) => t.unquoted === '--')
          const sep = (detected.pm === 'npm' && !hasDoubleDash) ? ' -- ' : ' '
          cliIsolated.push(`npm-script:vitest`)
          return { command: `${seg}${sep}${flags.join(' ')}`, cliIsolated, unisolatableReason: null }
        }
      } else if (innerDetected.runner === 'c8' || innerDetected.runner === 'nyc') {
        return { command: seg, cliIsolated, unisolatableReason: `indirect_${innerDetected.runner}_script:${detected.scriptName}` }
      }
    }
  } catch (err) {
    if (err?.message === 'unsafe_isolation_path') {
      return { command: seg, cliIsolated: [], unisolatableReason: 'unsafe_isolation_path' }
    }
    throw err
  }

  return { command: seg, cliIsolated, unisolatableReason: null }
}

/**
 * Rewrite eligible runner CLI flags cleanly across single-line `&&` segments without
 * touching quotes, heredocs, or pipelines.
 */
export function rewriteRunnerCommandForIsolation(command, { workdir = '', isoRoot = '', requested = { coverage: false, cache: false }, platform = process.platform } = {}) {
  if (!command || typeof command !== 'string' || !isoRoot) {
    return { command, cliIsolated: [], unisolatableReason: null }
  }
  if (hasUnsafeShellConstructsForRewrite(command)) {
    return { command, cliIsolated: [], unisolatableReason: 'complex_shell_construct' }
  }
  const segments = splitTopLevelAndSegments(command)
  const outSegments = []
  const cliIsolated = []
  let unisolatableReason = null
  for (const seg of segments) {
    const res = rewriteSegmentForIsolation(seg, { workdir, isoRoot, requested, platform })
    outSegments.push(res.command)
    if (res.cliIsolated.length > 0) cliIsolated.push(...res.cliIsolated)
    if (!unisolatableReason && res.unisolatableReason) unisolatableReason = res.unisolatableReason
  }
  return { command: outSegments.join('&&'), cliIsolated, unisolatableReason }
}

/**
 * Snapshot existing workspace artifact entries without following symlinks or
 * mutating any files.
 */
export async function snapshotWorkspaceArtifactEntries(dir, maxDepth = 3) {
  const entries = new Set()
  if (!dir || !existsSync(dir)) return entries
  if (existsSync(join(dir, '.git'))) {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['status', '--porcelain', '--untracked-files=all'],
        { cwd: dir, timeout: 1500, maxBuffer: 512 * 1024 },
      )
      for (const line of String(stdout || '').split(/\r?\n/)) {
        if (!line || line.length < 4) continue
        const rel = line.slice(3).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/')
        if (rel && TEST_ARTIFACT_PATH_RE.test(rel)) entries.add(rel)
      }
      return entries
    } catch {
      // fall back to filesystem walk
    }
  }
  const walk = async (curDir, relPrefix, depth) => {
    if (depth > maxDepth) return
    let list
    try {
      list = await readdir(curDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of list) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue
      if (ent.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      if (TEST_ARTIFACT_PATH_RE.test(rel)) entries.add(rel)
      if (ent.isDirectory()) {
        await walk(join(curDir, ent.name), rel, depth + 1)
      }
    }
  }
  await walk(dir, '', 0)
  return entries
}

/**
 * Symlink-safe filesystem walk computing SHA-256 digests for all regular files
 * matching `TEST_ARTIFACT_PATH_RE` (including git-ignored directories).
 */
export function scanFilesystemArtifactDigests(dir, options) {
  return scanArtifactTree(dir, TEST_ARTIFACT_PATH_RE, typeof options === 'number' ? { maxDepth: options } : options)
}

// A missing entry proves absence only when that part of the tree was enumerated.
function absent(scan, path) {
  if (scan.kinds.has(path)) return false
  if (scan.gaps.has('')) return false
  for (let prefix = path; prefix; prefix = prefix.substring(0, prefix.lastIndexOf('/'))) {
    if (scan.gaps.has(prefix)) return false
  }
  return true
}

/** Adjudicate project outputs separately from process exit. No file content in receipts. */
export function evaluateRequestedDeliverables({ requested = {}, baseline, current, plan = null } = {}) {
  const failures = new Set(), unknown = new Set(), fresh = new Set()
  const receipt = () => {
    const state = failures.size ? 'violated' : unknown.size ? 'unknown' : 'satisfied'
    const reasons = [...failures, ...unknown]
    if (!reasons.length) reasons.push(requested.any ? 'requested_deliverables_verified' : 'no_unrequested_artifacts')
    return { state, reason: reasons[0], reasons, baselineComplete: !!baseline?.complete,
      currentComplete: !!current?.complete, changedFiles: fresh.size }
  }
  for (const scan of [baseline, current]) {
    if (!scan?.complete) unknown.add('artifact_scan_incomplete')
    for (const reason of scan?.gaps?.values() || []) unknown.add(reason)
  }
  if (!baseline?.kinds || !current?.kinds) {
    unknown.add('artifact_scan_unavailable')
    return receipt()
  }
  const paths = [...(requested.exactCoveragePaths || []), ...(requested.exactCachePaths || [])]
  const targets = [...paths, ...(requested.exactCoverageDirs || []), ...(requested.exactCacheDirs || [])]
  for (const [path, kind] of current.kinds) {
    const before = baseline.kinds.get(path)
    const oldValues = kind === 'link' ? baseline.links : baseline.digests
    const values = kind === 'link' ? current.links : current.digests
    const changed = before ? before !== kind || (oldValues.has(path) && values.has(path) &&
      oldValues.get(path) !== values.get(path)) : absent(baseline, path)
    if (!changed) continue
    if (kind === 'link') failures.add('unexpected_artifact_link')
    if (kind === 'file' && current.digests.has(path)) fresh.add(path)
    if (!before && kind === 'directory' && targets.some(target => target.startsWith(`${path}/`))) continue
    if (!isArtifactPathRequested(path, requested)) failures.add('untracked_test_artifacts')
  }
  for (const path of baseline.kinds.keys()) {
    if (absent(current, path) && !isArtifactPathRequested(path, requested)) failures.add('untracked_test_artifacts')
  }
  if (requested.coverageScope === 'ambiguous') unknown.add('ambiguous_requested_deliverable')
  for (const path of paths) {
    const kind = current.kinds.get(path)
    if (kind && kind !== 'file') failures.add('expected_regular_file')
    else if (absent(current, path)) failures.add('missing_requested_deliverable')
    else if (current.digests.has(path) && baseline.digests.get(path) === current.digests.get(path)) failures.add('stale_requested_deliverable')
    if (requested.exactCoveragePaths?.has(path) && /\.json$/i.test(path)) {
      const status = current.reports.get(path)
      if (status && status !== 'valid') failures.add(status)
      if (!status && kind === 'file') unknown.add('unconfirmed_coverage_data')
    }
  }
  // A broad Jest grant preserves the configured reporter family. Do not let a
  // lone JSON receipt stand in for a requested LCOV/HTML run.
  if (plan?.coverageScope === 'dir') {
    const reporters = plan.reporters ?? ['json', 'lcov']
    const required = []
    if (reporters.includes('json')) required.push('coverage/coverage-final.json')
    if (reporters.includes('json-summary')) required.push('coverage/coverage-summary.json')
    if (reporters.includes('lcov')) required.push('coverage/lcov.info', 'coverage/lcov-report/index.html')
    for (const path of required) {
      if (absent(current, path)) failures.add('missing_requested_deliverable')
      if (current.kinds.has(path) && current.kinds.get(path) !== 'file') failures.add('expected_regular_file')
      if (current.digests.has(path) && baseline.digests.get(path) === current.digests.get(path)) failures.add('stale_requested_deliverable')
      if (current.reports.has(path) && current.reports.get(path) !== 'valid') failures.add(current.reports.get(path))
    }
  }
  function requireTree(dir, pattern, coverage) {
    const kind = dir && current.kinds.get(dir)
    if (kind && kind !== 'directory') return failures.add('expected_directory')
    if (dir && absent(current, dir)) return failures.add('missing_requested_deliverable')
    const files = [...fresh].filter(path => dir ? path.startsWith(`${dir}/`) : pattern.test(path))
    if (files.some(path => !coverage || current.reports.get(path) === 'valid')) return
    const invalid = files.map(path => current.reports.get(path)).find(Boolean)
    if (coverage && invalid) return failures.add(invalid)
    if ([baseline, current].some(scan => [...scan.gaps.keys()].some(gap => !dir || !gap || gap === dir ||
      dir.startsWith(`${gap}/`) || gap.startsWith(`${dir}/`)))) return
    failures.add('missing_requested_deliverable')
  }
  if (requested.coverageScope === 'dir') {
    for (const dir of requested.exactCoverageDirs?.size ? requested.exactCoverageDirs : [null]) requireTree(dir, COVERAGE_ARTIFACT_PATH_RE, true)
  }
  if (requested.cacheScope === 'dir') {
    for (const dir of requested.exactCacheDirs?.size ? requested.exactCacheDirs : [null]) requireTree(dir, CACHE_ARTIFACT_PATH_RE, false)
  }
  return receipt()
}

const JEST_EXACT_REPORTERS = Object.freeze({
  'coverage/coverage-final.json': ['json', 'text'],
  'coverage/coverage-summary.json': ['json-summary', 'text'],
  'coverage/lcov.info': ['lcovonly', 'text'],
  'coverage/clover.xml': ['clover', 'text'],
})

/**
 * Plan a transparent, single-line isolated check command BEFORE contract approval/binding
 * (never used to mutate read-only `exec.arguments` at runtime).
 */
export function planIsolatedCheckCommand(command, {
  workdir = '',
  isoRoot = '',
  getIsoRoot = null,
  requested = { coverage: false, cache: false, coverageScope: 'none', exactCoveragePaths: new Set() },
  platform = process.platform,
  shell = 'bash',
} = {}) {
  if (!command || typeof command !== 'string' || (!isoRoot && !getIsoRoot)) {
    return { planned: false, command, runner: null, kind: null, reason: 'missing_input' }
  }
  if (hasUnsafeShellConstructsForRewrite(command)) {
    return { planned: false, command, runner: null, kind: null, reason: 'complex_shell_construct' }
  }
  const segments = splitTopLevelAndSegments(command)
  if (segments.length !== 1) {
    return { planned: false, command, runner: null, kind: null, reason: 'multi_segment_command' }
  }
  const seg = segments[0]
  if (HELP_OR_INFO_FLAG_RE.test(seg.trim())) {
    return { planned: false, command, runner: null, kind: null, reason: 'info_flag' }
  }
  const tokens = tokenizeQuotedWords(seg)
  if (!tokens || tokens.length === 0) {
    return { planned: false, command, runner: null, kind: null, reason: 'unparseable_command' }
  }
  const detected = detectDirectRunner(tokens, findExecutableStart(tokens))
  if (!detected) {
    return { planned: false, command, runner: null, kind: null, reason: 'unrecognized_runner' }
  }

  let effectiveRunner = detected.runner
  let scriptBody = ''
  if (detected.runner === 'npm-script') {
    scriptBody = readPackageScript(workdir, detected.scriptName) || ''
    if (!scriptBody) {
      return { planned: false, command, runner: 'npm-script', kind: null, reason: 'missing_package_script' }
    }
    if (hasUnsafeShellConstructsForRewrite(scriptBody) || splitTopLevelAndSegments(scriptBody).length > 1) {
      return { planned: false, command, runner: 'npm-script', kind: null, reason: `chained_package_script:${detected.scriptName}` }
    }
    const scriptTokens = tokenizeQuotedWords(scriptBody)
    if (!scriptTokens || scriptTokens.length === 0) {
      return { planned: false, command, runner: 'npm-script', kind: null, reason: 'unparseable_package_script' }
    }
    const inner = detectDirectRunner(scriptTokens, findExecutableStart(scriptTokens))
    if (!inner) {
      return { planned: false, command, runner: 'npm-script', kind: null, reason: 'unrecognized_package_script' }
    }
    effectiveRunner = inner.runner
  }

  // Only recognized checks need a session directory. Never emit a placeholder path.
  if (!isoRoot) isoRoot = getIsoRoot()
  if (!isoRoot) return { planned: false, command, runner: null, kind: null, reason: 'missing_input' }

  // 1. Exact single-file Jest deliverable (e.g. scoped coverage/coverage-final.json)
  if (requested?.coverage && requested?.coverageScope === 'exact' && requested?.exactCoveragePaths?.size === 1) {
    const targetPath = [...requested.exactCoveragePaths][0]
    const reporters = JEST_EXACT_REPORTERS[targetPath]
    if (effectiveRunner === 'jest' && reporters) {
      const hay = `${seg} ${scriptBody}`
      const flags = []
      if (!/(?:^|\s)--coverageReporters(?:=|\s|$)/.test(hay)) {
        for (const r of reporters) flags.push(`--coverageReporters=${r}`)
      }
      if (!requested.cache && !/(?:^|\s)--cache(?:Directory|-directory)(?:=|\s|$)/.test(hay)) {
        try {
          flags.push(`--cacheDirectory=${quoteIsoPath(join(isoRoot, 'jest_cache'), platform)}`)
        } catch {
          return { planned: false, command, runner: effectiveRunner, kind: null, reason: 'unsafe_isolation_path' }
        }
      }
      if (flags.length > 0) {
        const hasDoubleDash = tokens.some((t) => t.unquoted === '--')
        const sep = (detected.runner === 'npm-script' && detected.pm === 'npm' && !hasDoubleDash) ? ' -- ' : ' '
        return {
          planned: true,
          command: `${seg}${sep}${flags.join(' ')}`,
          runner: detected.runner === 'npm-script' ? 'npm-script:jest' : 'jest',
          kind: 'scoped_exact_reporters',
          reporters: [...reporters],
          preservesThreshold: true,
          reason: null,
        }
      }
    }
    return { planned: false, command, runner: effectiveRunner, kind: null, reason: 'no_exact_reporter_plan' }
  }

  // 2. Pytest cache/coverage isolation
  if (effectiveRunner === 'pytest') {
    if (platform === 'win32') {
      const rw = rewriteRunnerCommandForIsolation(seg, { workdir, isoRoot, requested, platform })
      if (rw.unisolatableReason === 'unsafe_isolation_path') {
        return { planned: false, command, runner: 'pytest', kind: null, reason: 'unsafe_isolation_path' }
      }
      const normRoot = normalizeIsoPath(isoRoot, 'win32')
      if (!isWinQuotableIsoPath(normRoot)) {
        return { planned: false, command, runner: 'pytest', kind: null, reason: 'unsafe_isolation_path' }
      }
      const flags = []
      if (!requested?.cache) {
        if (!seg.includes('cache_dir')) flags.push(`-o "cache_dir=${normRoot}/pytest_cache"`)
        if (!/--basetemp(?:=|\s|$)/.test(seg)) flags.push(`--basetemp="${normRoot}/pytest_tmp"`)
      }
      const nextCmd = flags.length > 0 ? `${rw.command} ${flags.join(' ')}` : rw.command
      if (nextCmd !== command) {
        return {
          planned: true,
          command: nextCmd,
          runner: 'pytest',
          kind: 'isolated_pytest_cli_win32',
          platform: 'win32',
          shell,
          preservesThreshold: true,
          reason: null,
        }
      }
      return { planned: false, command, runner: 'pytest', kind: null, reason: 'already_isolated' }
    }
    const envPrefixes = []
    const cliFlags = []
    const pytestCache = join(isoRoot, 'pytest_cache')
    const pytestTmp = join(isoRoot, 'pytest_tmp')
    if (!requested?.cache) {
      if (!seg.includes('PYTHONPYCACHEPREFIX=')) {
        envPrefixes.push(`PYTHONPYCACHEPREFIX=${shellQuote(join(isoRoot, 'pycache'))}`)
      }
      if (!seg.includes('cache_dir')) {
        cliFlags.push(`-o ${shellQuote(`cache_dir=${pytestCache}`)}`)
      }
      if (!/--basetemp(?:=|\s|$)/.test(seg)) {
        cliFlags.push(`--basetemp=${shellQuote(pytestTmp)}`)
      }
    }
    const rw = rewriteRunnerCommandForIsolation(seg, { workdir, isoRoot, requested, platform })
    if (!requested?.coverage && !seg.includes('COVERAGE_FILE=') && /(?:^|\s)--cov(?:=|\s|$)/.test(`${seg} ${scriptBody}`)) {
      envPrefixes.push(`COVERAGE_FILE=${shellQuote(join(isoRoot, 'coverage', '.coverage'))}`)
    }
    const body = cliFlags.length > 0 ? `${rw.command} ${cliFlags.join(' ')}` : rw.command
    const nextCmd = envPrefixes.length > 0 ? `${envPrefixes.join(' ')} ${body}` : body
    if (nextCmd !== command) {
      return {
        planned: true,
        command: nextCmd,
        runner: 'pytest',
        kind: 'isolated_pytest_env',
        preservesThreshold: true,
        reason: null,
      }
    }
    return { planned: false, command, runner: 'pytest', kind: null, reason: 'already_isolated' }
  }

  // 3. Jest / Vitest / c8 / nyc / eslint CLI flags
  const rw = rewriteRunnerCommandForIsolation(seg, { workdir, isoRoot, requested, platform })
  if (rw.command !== seg && rw.cliIsolated.length > 0) {
    return {
      planned: true,
      command: rw.command,
      runner: rw.cliIsolated[0],
      kind: 'isolated_runner_flags',
      preservesThreshold: true,
      reason: null,
    }
  }
  return {
    planned: false,
    command,
    runner: effectiveRunner,
    kind: null,
    reason: rw.unisolatableReason || 'no_isolation_needed',
  }
}

/**
 * Inspect contract checks / verifyCommand before execution and emit actionable
 * pre-approval/pre-binding isolation guidance (plus pre-existing file overwrite warnings).
 */
export function adviseContractArtifactIsolation({
  checks = [],
  verifyCommand = null,
  workdir = '',
  getIsoRoot = null,
  requested = { coverage: false, cache: false, coverageScope: 'none', exactCoveragePaths: new Set(), any: false },
  baselineDigests = new Map(),
  platform = process.platform,
  shell = 'bash',
} = {}) {
  if (requested?.coverage && requested?.cache && requested?.coverageScope !== 'exact') {
    return { suggestions: [], advisoryText: '' }
  }
  const candidates = []
  for (const c of Array.isArray(checks) ? checks : []) {
    if (c?.command) candidates.push({ checkId: c.id, command: c.command })
  }
  if (verifyCommand) {
    candidates.push({ checkId: '__repo_regression__', command: verifyCommand })
  }
  if (candidates.length === 0) return { suggestions: [], advisoryText: '' }

  let cachedIsoRoot = null
  const resolveIsoRoot = () => {
    if (!cachedIsoRoot && typeof getIsoRoot === 'function') cachedIsoRoot = getIsoRoot()
    return cachedIsoRoot || ''
  }

  const hasBaselineCoverage = [...(baselineDigests?.keys?.() || [])].some((k) => COVERAGE_ARTIFACT_PATH_RE.test(k))
  const suggestions = []
  for (const item of candidates) {
    const plan = planIsolatedCheckCommand(item.command, { workdir, getIsoRoot: resolveIsoRoot, requested, platform, shell })
    if (plan.planned) {
      suggestions.push({
        checkId: item.checkId,
        originalCommand: item.command,
        plannedCommand: plan.command,
        runner: plan.runner,
        kind: plan.kind,
        preexistingOverwriteRisk: hasBaselineCoverage && !requested?.coverage,
      })
    }
  }
  if (suggestions.length === 0) return { suggestions: [], advisoryText: '' }
  const first = suggestions[0]
  const overwriteNote = first.preexistingOverwriteRisk
    ? ' Pre-existing workspace coverage files detected (use isolated output flags to avoid overwriting).'
    : ''
  const advisoryText = ` | Isolation plan (${first.checkId}): use \`${first.plannedCommand}\` to isolate unrequested/extra artifacts while preserving thresholds.${overwriteNote}`
  return { suggestions, advisoryText }
}

// Only expose a bounded cause, never a host-provided filename or error message.
export class IsolationRootError extends Error {
  constructor(err) {
    const reason = ['EACCES', 'EPERM', 'ERR_ACCESS_DENIED', 'ENOSPC', 'EROFS', 'ENOENT', 'ENOTDIR'].includes(err?.code)
      ? err.code : 'unsafe or unconfirmed directory'
    super(`Check paused: external temporary isolation directory unavailable (${reason}). Not executed; do not run the original command. Re-plan with a safe directory.`)
    this.code = 'ISOLATION_ROOT_UNAVAILABLE'
  }
}

export function externalTempDir(path, workspaces, child = '') {
  if (!isAbsolute(path) || !lstatSync(path).isDirectory()) throw new IsolationRootError()
  const parent = realpathSync(path)
  for (const workspace of new Set(workspaces.filter(Boolean))) {
    const rel = relative(realpathSync(workspace), join(parent, child))
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) throw new IsolationRootError()
  }
  return parent
}

function privateDirectory(path, expected) {
  const st = lstatSync(path, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(path) !== path ||
      typeof st.dev !== 'bigint' || typeof st.ino !== 'bigint' || st.dev < 0n || st.ino <= 0n ||
      (process.getuid && (st.uid !== BigInt(process.getuid()) || (st.mode & 0o777n) !== 0o700n)) ||
      (expected && (st.dev !== expected.dev || st.ino !== expected.ino))) throw new IsolationRootError()
  return st
}

// Keep the configured path inert until a local check actually needs it.
export class ArtifactIsolationManager {
  constructor({ baseDir = null } = {}) {
    this.baseDir = baseDir ? resolve(baseDir) : null
    this.baseIdentity = null
    this.sessionRoots = new Map()
  }

  getSessionRoot(sessionId, workspaceRoot = '', workdir = '') {
    try {
      const raw = this.baseDir || join(tmpdir(), 'dsh-orchestrator-artifacts')
      const base = join(externalTempDir(dirname(raw), [workspaceRoot, workdir], basename(raw)), basename(raw))
      if (!this.baseIdentity) {
        try { mkdirSync(base, { mode: 0o700 }) } catch (err) { if (err.code !== 'EEXIST') throw err }
        this.baseIdentity = privateDirectory(base)
        this.baseDir = base
      } else {
        if (base !== this.baseDir) throw new IsolationRootError()
        privateDirectory(base, this.baseIdentity)
      }
      return this.#allocateSessionRoot(sessionId)
    } catch (err) {
      throw new IsolationRootError(err)
    }
  }

  #allocateSessionRoot(sessionId) {
    const key = String(sessionId || 'default')
    const existing = this.sessionRoots.get(key)
    if (existing) {
      if (dirname(existing.root) !== this.baseDir || existing.root !== existing.realRoot) throw new IsolationRootError()
      privateDirectory(existing.root, existing)
      return existing.root
    }
    const safeSlug = key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'session'
    const root = mkdtempSync(join(this.baseDir, `${safeSlug}-`))
    const st = privateDirectory(root)
    for (const sub of ['coverage', 'pycache', 'pytest_cache', 'pytest_tmp', 'mypy_cache', 'ruff_cache', 'hypothesis', 'jest_cache', 'c8_tmp', 'nyc_output', 'htmlcov', 'eslintcache']) {
      mkdirSync(join(root, sub), { mode: 0o700 })
    }
    privateDirectory(this.baseDir, this.baseIdentity)
    privateDirectory(root, st)
    this.sessionRoots.set(key, { root, realRoot: root, dev: st.dev, ino: st.ino })
    return root
  }

  // An asynchronous advisory scan can separate preparation from dispatch.
  // Validate the same allocation; never recreate or adopt one here.
  confirmSessionRoot(sessionId, root) {
    const rec = this.sessionRoots.get(String(sessionId || 'default'))
    if (!rec || rec.root !== root || rec.realRoot !== root || !this.baseIdentity || dirname(root) !== this.baseDir) throw new IsolationRootError()
    try {
      privateDirectory(this.baseDir, this.baseIdentity)
      privateDirectory(root, rec)
    } catch (err) { throw new IsolationRootError(err) }
  }

  disposeSession(sessionId) {
    const key = String(sessionId || '')
    const record = this.sessionRoots.get(key)
    this.sessionRoots.delete(key)
    if (!record || !record.root) return
    try {
      if (!this.baseIdentity) return
      privateDirectory(this.baseDir, this.baseIdentity)
      const st = lstatSync(record.root, { bigint: true })
      if (st.isSymbolicLink() || !st.isDirectory()) return
      if (st.dev !== record.dev || st.ino !== record.ino) return
      const real = realpathSync(record.root)
      if (real !== record.realRoot) return
      if (real !== this.baseDir && dirname(real) === this.baseDir) {
        rmSync(real, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
      }
    } catch {
      // preserve if ownership cannot be verified or already removed
    }
  }

  disposeAll() {
    for (const key of [...this.sessionRoots.keys()]) {
      this.disposeSession(key)
    }
  }

  /** Plan an isolated command BEFORE contract approval/binding. */
  planCommandIsolation({
    sessionId,
    command,
    workdir = '',
    workspaceRoot = '',
    requested = { coverage: false, cache: false },
    platform = process.platform,
    shell = 'bash',
  } = {}) {
    if (!command || typeof command !== 'string') {
      return { planned: false, command, runner: null, kind: null, reason: 'empty_command' }
    }
    const isoRoot = this.getSessionRoot(sessionId, workspaceRoot, workdir)
    return planIsolatedCheckCommand(command, {
      workdir: workdir || workspaceRoot || '',
      isoRoot,
      requested: requested || { coverage: false, cache: false },
      platform,
      shell,
    })
  }

  /**
   * Runtime verification for `tools/execute`, where DSH deep-freezes `exec.arguments`.
   * Never fabricates a rewritten command as if it were executed; only reports
   * `isolated: true` when the incoming command is already pre-isolated.
   */
  prepareBashIsolation({
    sessionId,
    command,
    workdir = '',
    workspaceRoot = '',
    requested = { coverage: false, cache: false },
    sandboxMode = null,
    isRemoteHost = false,
    platform = process.platform,
    shell = 'bash',
  } = {}) {
    if (!command || typeof command !== 'string') {
      return { isolated: false, reason: 'empty_command', command }
    }
    if (isRemoteHost) {
      return { isolated: false, reason: 'remote_exec_host', command }
    }
    if (sandboxMode === 'read-only') {
      return { isolated: false, reason: 'sandbox_read_only', command }
    }
    if (requested?.coverage && requested?.cache) {
      return { isolated: false, reason: 'artifacts_explicitly_requested', command }
    }

    const check = splitTopLevelAndSegments(command).some(segment => {
      const words = tokenizeQuotedWords(segment)
      const runner = words && detectDirectRunner(words, findExecutableStart(words))
      return runner && !/^(?:--help|-h|--version|--showConfig|--listTests)$/.test(words[runner.execIdx + 1]?.unquoted)
    })
    if (!check) return { isolated: false, reason: 'no_isolation_needed', command }
    const isoRoot = this.getSessionRoot(sessionId, workspaceRoot, workdir)
    const effectiveWorkdir = workdir || workspaceRoot || ''
    const planned = planIsolatedCheckCommand(command, {
      workdir: effectiveWorkdir,
      isoRoot,
      requested: requested || { coverage: false, cache: false },
      platform,
      shell,
    })
    if (!planned.planned && (planned.reason === 'already_isolated' || planned.reason === 'no_isolation_needed')) {
      return {
        isolated: true,
        mode: 'preplanned_command_verified',
        platform,
        shell,
        isoRoot,
        command,
        envIsolated: [],
        cliIsolated: [],
        unisolatableReason: null,
      }
    }
    return {
      isolated: false,
      reason: 'runtime_args_frozen_requires_preplanned_command',
      platform,
      shell,
      isoRoot,
      command,
      suggestedCommand: planned.planned ? planned.command : null,
      envIsolated: [],
      cliIsolated: [],
      unisolatableReason: planned.planned ? null : planned.reason,
    }
  }
}
