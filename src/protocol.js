import { randomUUID } from 'node:crypto'
import { formatRoute } from './catalog.js'

function freezeDeep(obj) {
  if (!obj || typeof obj !== 'object') return obj
  Object.freeze(obj)
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Object.isFrozen(val)) {
      freezeDeep(val)
    }
  }
  return obj
}

export const HANDOFF_TOOL = 'orchestrator_handoff_to_executor'
export const HANDBACK_TOOL = 'orchestrator_handback_to_planner'
export const CONTRACT_TOOL_NAME = 'orchestrator_contract'

export const MUTATING_TOOLS = new Set([
  'edit',
  'write',
  'apply_patch',
  'str_replace_editor',
  'notebook_edit',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'patch_file',
  'multi_edit',
  'replace_file_content',
])

export const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'terminal',
])

const MUTATING_TOOL_NAME_RE = /^(?:write|edit|create|delete|remove|patch|replace|append|unlink|rename|move|copy|mkdir|rmdir)[_-](?:file|dir|directory|content|lines)|^(?:multi_edit|apply_patch|str_replace_editor|notebook_edit)$/i
const SHELL_TOOL_NAME_RE = /(?:^|[_-])(?:bash|sh|zsh|pwsh|powershell|shell|terminal|exec_command|run_command)(?:$|[_-])/i

export const REVIEW_BLOCKED_TOOLS = new Set([
  'compress',
  'todo_write',
])

/** Extract the first markdown heading from a plan, if present. */
export function firstHeading(plan) {
  for (const line of String(plan || '').split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (match) return match[1].trim()
  }
  return undefined
}

/** Strip single/double quoted string literals (keeping heredoc markers intact) for operator scanning. */
function stripQuotedLiterals(cmd) {
  let out = ''
  let i = 0
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === "'" ) {
      out += '""'
      i += 1
      while (i < cmd.length && cmd[i] !== "'") i += 1
      i += 1
      continue
    }
    if (ch === '"') {
      out += '""'
      i += 1
      while (i < cmd.length) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) { i += 2; continue }
        if (cmd[i] === '"') { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      out += cmd[i] + cmd[i + 1]
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

export function extractShellCommandInfo(toolArgs) {
  if (toolArgs === null || toolArgs === undefined || toolArgs === '') {
    return { command: '', unparseable: false }
  }
  const pickFromObj = (obj) => {
    for (const k of ['command', 'cmd', 'script', 'input', 'code']) {
      if (typeof obj[k] === 'string') return { command: obj[k], unparseable: false }
    }
    return { command: '', unparseable: Object.keys(obj).length > 0 }
  }
  if (typeof toolArgs === 'string') {
    const trimmed = toolArgs.trim()
    if (!trimmed) return { command: '', unparseable: false }
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') return pickFromObj(parsed)
      if (typeof parsed === 'string') return { command: parsed, unparseable: false }
      return { command: '', unparseable: true }
    } catch {
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) return { command: '', unparseable: true }
      return { command: toolArgs, unparseable: false }
    }
  }
  if (typeof toolArgs === 'object') {
    return pickFromObj(toolArgs)
  }
  return { command: '', unparseable: true }
}

export function extractShellCommand(toolArgs) {
  return extractShellCommandInfo(toolArgs).command
}

/**
 * Strip heredoc body lines (`<<DELIM ... DELIM`) so Python/data blocks inside
 * `python - <<'EOF'` are not misread as shell redirections or commands.
 * Caller still runs INTERPRETER_WRITE_RULES on the full raw command.
 */
function stripHeredocBodies(cmd) {
  if (!cmd.includes('<<')) return cmd
  const lines = cmd.split('\n')
  const out = []
  let activeDelim = null
  for (const line of lines) {
    if (activeDelim !== null) {
      if (line.trim() === activeDelim) {
        activeDelim = null
      }
      continue
    }
    out.push(line)
    const m = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(line)
    if (m) {
      activeDelim = m[1] || m[2] || m[3] || null
    }
  }
  return out.join('\n')
}

export function trimShellSpaces(str) {
  return String(str || '').replace(/^[ \t]+|[ \t]+$/g, '')
}

/** Detect top-level `;`, newline, `||`, or background `&` (excluding `&&` and `>&`/`&>` redirections) outside quotes. */
function hasNonExitPreservingChaining(command) {
  if (typeof command !== 'string' || !trimShellSpaces(command)) return false
  let quote = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== '\'') { escaped = true; continue }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue }
    if (ch === ';' || ch === '\n' || ch === '\r') return true
    if (ch === '|' && command[i + 1] === '|') return true
    if (ch === '&') {
      if (command[i + 1] === '&') { i += 1; continue }
      const prev = i > 0 ? command[i - 1] : ''
      const next = command[i + 1] || ''
      if (prev === '>' || next === '>') continue
      return true
    }
  }
  return false
}

/** Detect any top-level `cd`, `pushd`, or `popd` segment in a command. */
function hasDirectoryChangeSegment(command) {
  for (const seg of splitShellSegments(String(command || ''))) {
    const tokens = tokenizeShellSegment(seg)
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1
    const head = idx < tokens.length ? stripCommandWord(tokens[idx]).toLowerCase() : ''
    if (head === 'cd' || head === 'pushd' || head === 'popd') return true
  }
  return false
}

/** Split a shell string on top-level unquoted `&&`, preserving quotes and escapes. */
function splitTopLevelAnd(command) {
  const parts = []
  let cur = ''
  let quote = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== '\'') {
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
      quote = ch
      cur += ch
      continue
    }
    if (ch === '&' && command[i + 1] === '&') {
      parts.push(cur)
      cur = ''
      i += 1
      continue
    }
    cur += ch
  }
  if (cur) parts.push(cur)
  return parts
}

/**
 * Tokenize a single shell segment into raw words while preserving all quotes,
 * escapes, and whitespace inside quotes or escaped spaces.
 */
function tokenizeVerifyWords(segment) {
  const tokens = []
  let cur = ''
  let inToken = false
  let quote = null
  let escaped = false
  const s = String(segment || '')
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (escaped) {
      cur += ch
      escaped = false
      inToken = true
      continue
    }
    if (ch === '\\' && quote !== '\'') {
      cur += ch
      escaped = true
      inToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      cur += ch
      inToken = true
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      cur += ch
      inToken = true
      continue
    }
    if (ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f') {
      return null
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push(cur)
        cur = ''
        inToken = false
      }
      continue
    }
    cur += ch
    inToken = true
  }
  if (quote !== null || escaped) return null
  if (inToken) tokens.push(cur)
  return tokens
}

function isUnquotedFdRedirectToken(tok) {
  return /^(?:\d*>&\d+|2>\/dev\/null)$/.test(tok)
}

function isBenignEchoSegmentWords(words) {
  return (
    Array.isArray(words)
    && words.length === 2
    && words[0].toLowerCase() === 'echo'
    && /^(?:'[^']*'|"[^"]*"|[A-Za-z0-9_:=./-]+)$/.test(words[1])
  )
}

function normalizeVerifySegmentWords(segment) {
  const words = tokenizeVerifyWords(segment)
  if (!words) return null
  return words.filter((w) => !isUnquotedFdRedirectToken(w))
}

/**
 * Split a command on top-level `&&` into directory-aware subcommand specs,
 * tracking simple `cd <dir>` segments relative to `.`.
 * Marks `ambiguousDir: true` if a `cd` target uses shell expansion or `cd -`.
 */
export function extractVerifySubcommandSpecs(command) {
  if (typeof command !== 'string' || !trimShellSpaces(command)) return []
  const seen = new Set()
  const out = []
  let currentRelDir = '.'
  let ambiguousDir = false
  for (const p of splitTopLevelAnd(command)) {
    const words = normalizeVerifySegmentWords(p)
    if (!words) return []
    if (words.length === 0) continue
    if (words[0] === 'cd') {
      if (words.length !== 2) {
        ambiguousDir = true
        continue
      }
      const rawDir = String(words[1] || '').trim()
      if (!rawDir || rawDir === '-' || /[`$~]/.test(rawDir) || rawDir.includes('\n') || rawDir.includes('\r')) {
        ambiguousDir = true
        continue
      }
      if (rawDir.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rawDir)) {
        currentRelDir = rawDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
      } else {
        const parts = (currentRelDir === '.' ? [] : currentRelDir.split('/').filter(Boolean))
        for (const seg of rawDir.replace(/\\/g, '/').split('/')) {
          if (!seg || seg === '.') continue
          if (seg === '..') {
            if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
            else parts.push('..')
          } else {
            parts.push(seg)
          }
        }
        currentRelDir = parts.length > 0 ? parts.join('/') : '.'
      }
      continue
    }
    if (isBenignEchoSegmentWords(words)) continue
    const norm = words.join(' ')
    const relDir = ambiguousDir ? null : currentRelDir
    const key = `${relDir ?? '?'}::${norm}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push({ sub: norm, relDir, ambiguousDir })
    }
  }
  return out
}

/** Split a command on top-level `&&` into normalized subcommands (dropping `cd` and benign `echo` markers). */
export function extractVerifySubcommands(command) {
  if (typeof command !== 'string' || !trimShellSpaces(command)) return []
  const seen = new Set()
  const out = []
  for (const spec of extractVerifySubcommandSpecs(command)) {
    if (!seen.has(spec.sub)) {
      seen.add(spec.sub)
      out.push(spec.sub)
    }
  }
  return out
}

function normalizeVerifyText(cmd) {
  if (typeof cmd !== 'string' || !trimShellSpaces(cmd)) return ''
  const segWords = []
  for (const p of splitTopLevelAnd(cmd)) {
    const words = normalizeVerifySegmentWords(p)
    if (!words) return ''
    if (words.length > 0) segWords.push(words)
  }
  while (segWords.length > 1 && isBenignEchoSegmentWords(segWords[segWords.length - 1])) {
    segWords.pop()
  }
  return segWords.map((w) => w.join(' ')).join(' && ')
}

function getToolSafeExtraFlagSet(planTokens) {
  const cmd = planTokens.join(' ')
  if (/^(?:npx\s+)?vitest\s+run(?:\s|$)/.test(cmd)) {
    return new Set(['--no-watch', '--watch=false', '--color', '--no-color'])
  }
  if (/^(?:npx\s+)?jest(?:\s|$)/.test(cmd)) {
    return new Set(['--color', '--no-color'])
  }
  if (/^pytest(?:\s|$)/.test(cmd)) {
    return new Set(['--color=yes', '--color=no'])
  }
  return null
}

function isSafeEquivalentSubcommand(execSub, planSub) {
  const normPlan = normalizeVerifyText(planSub)
  const normExec = normalizeVerifyText(execSub)
  if (!normExec || !normPlan) return false
  const execTokens = tokenizeVerifyWords(normExec)
  const planTokens = tokenizeVerifyWords(normPlan)
  if (!execTokens || !planTokens || execTokens.length < planTokens.length) return false
  for (let i = 0; i < planTokens.length; i += 1) {
    if (execTokens[i] !== planTokens[i]) return false
  }
  if (execTokens.length === planTokens.length) return true
  const safeFlags = getToolSafeExtraFlagSet(planTokens)
  if (!safeFlags) return false
  const rest = execTokens.slice(planTokens.length)
  if (rest.includes('--')) return false
  return rest.length > 0 && rest.every((tok) => safeFlags.has(tok))
}

/**
 * Find the index of the first unquoted, unescaped top-level pipe (`|` or `|&`),
 * ignoring `||` and true unescaped/unquoted noclobber redirection (`>|`).
 */
function findFirstTopLevelPipe(command) {
  let quote = null
  let escaped = false
  let prevUnescapedGt = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      escaped = false
      prevUnescapedGt = false
      continue
    }
    if (ch === '\\' && quote !== '\'') {
      escaped = true
      prevUnescapedGt = false
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      prevUnescapedGt = false
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      prevUnescapedGt = false
      continue
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        i += 1
        prevUnescapedGt = false
        continue
      }
      if (prevUnescapedGt) {
        prevUnescapedGt = false
        continue
      }
      return i
    }
    prevUnescapedGt = ch === '>'
  }
  return -1
}

function hasTopLevelPipe(command) {
  return findFirstTopLevelPipe(command) >= 0
}

function splitTopLevelPipeForDisplay(command) {
  const idx = findFirstTopLevelPipe(command)
  return idx > 0 ? command.slice(0, idx) : null
}

/**
 * Match an executed shell command against `verifyCommand` / `requiredSubcommands`.
 * Allows exit-code-preserving wrappers (`2>&1`, `2>/dev/null`, trailing `&& echo OK`),
 * strictly safe tool-specific non-narrowing runner flags,
 * flags any top-level pipe (`|`) as `pipedDisplay: true` (never exit-code-trusted),
 * and rejects non-exit-preserving chains (`;`, `||`, `&`), unapproved `cd`, narrowing flags, and extra subcommands.
 * Preserves all quotes, escapes, and literal whitespace inside arguments/env values.
 */
export function matchVerifyCommand(executedCmd, verifyCommand, requiredSubcommands = []) {
  const execStr = typeof executedCmd === 'string' ? trimShellSpaces(executedCmd) : ''
  const planStr = typeof verifyCommand === 'string' ? trimShellSpaces(verifyCommand) : ''
  if (!execStr || !planStr) return { matched: false, matchedSubs: [], pipedDisplay: false }

  const reqSubs = Array.isArray(requiredSubcommands) && requiredSubcommands.length > 0
    ? requiredSubcommands
    : extractVerifySubcommands(planStr)
  const reqSet = new Set(reqSubs)

  const checkDirect = (candidate) => {
    if (hasNonExitPreservingChaining(candidate) || hasTopLevelPipe(candidate)) return null
    const normExec = normalizeVerifyText(candidate)
    const normPlan = normalizeVerifyText(planStr)
    if (normExec && (normExec === normPlan || isSafeEquivalentSubcommand(normExec, normPlan))) {
      return reqSubs.length > 0 ? reqSubs.slice() : [planStr]
    }
    if (hasDirectoryChangeSegment(candidate)) return null
    if (reqSubs.length > 0) {
      const execSubs = extractVerifySubcommands(candidate)
      if (execSubs.length === 0) return null
      const matchedReqSubs = []
      for (const es of execSubs) {
        if (reqSet.has(es)) {
          matchedReqSubs.push(es)
          continue
        }
        const equiv = reqSubs.find((rs) => isSafeEquivalentSubcommand(es, rs))
        if (!equiv) return null
        matchedReqSubs.push(equiv)
      }
      return matchedReqSubs
    }
    return null
  }

  const direct = checkDirect(execStr)
  if (direct) {
    return { matched: true, matchedSubs: direct, pipedDisplay: false }
  }

  if (hasTopLevelPipe(execStr)) {
    const pipedLeft = splitTopLevelPipeForDisplay(execStr)
    if (pipedLeft) {
      const piped = checkDirect(pipedLeft)
      if (piped) {
        return { matched: true, matchedSubs: piped, pipedDisplay: true }
      }
    }
    if (hasTopLevelPipe(planStr) && !hasNonExitPreservingChaining(execStr) && !hasDirectoryChangeSegment(execStr)) {
      const normExec = normalizeVerifyText(execStr)
      const normPlan = normalizeVerifyText(planStr)
      if (normExec && normExec === normPlan) {
        return {
          matched: true,
          matchedSubs: reqSubs.length > 0 ? reqSubs.slice() : [planStr],
          pipedDisplay: true,
        }
      }
    }
  }

  return { matched: false, matchedSubs: [], pipedDisplay: false }
}

/**
 * Validate a contract check / verify command upfront across `checks`, `verify`, and `bind`
 * so declaration/binding accepts ONLY commands that `matchVerifyCommand` can match verbatim at runtime.
 */
export function validateContractVerifyCommand(command) {
  const cmd = typeof command === 'string' ? trimShellSpaces(command) : ''
  const hint = 'Use a single-line verifiable command (e.g. node -e "..." or python3 -c "...") without heredocs, top-level newlines, \';\', \'||\', \'&\', \'|\', or cd.'
  if (!cmd) {
    return { ok: false, reason: 'command must be non-empty', hint }
  }
  if (/[\r\n]/.test(cmd)) {
    return { ok: false, reason: 'multi-line/heredoc or non-exit-preserving chaining (\';\', \'||\', \'&\', newline) is not supported for contract checks', hint }
  }
  if (hasTopLevelPipe(cmd)) {
    return { ok: false, reason: 'top-level shell pipe (\'|\') obscures upstream exit code and is not allowed for contract checks', hint: 'Run each check directly without \'|\' so exit codes remain verifiable.' }
  }
  if (hasNonExitPreservingChaining(cmd)) {
    return { ok: false, reason: 'multi-line/heredoc or non-exit-preserving chaining (\';\', \'||\', \'&\', newline) is not supported for contract checks', hint }
  }
  if (hasDirectoryChangeSegment(cmd)) {
    return { ok: false, reason: 'directory-changing segment (cd/pushd/popd) is not allowed inside check commands (use cwd instead)', hint }
  }
  const subs = extractVerifySubcommands(cmd)
  if (subs.length === 0 || !matchVerifyCommand(cmd, cmd, subs).matched) {
    return { ok: false, reason: 'command syntax (e.g. unclosed quotes, trailing backslash, or non-verifiable wrapper) cannot be matched at runtime', hint }
  }
  return { ok: true, command: cmd }
}

const MUTATING_SHELL_RULES = [
  { label: 'file redirection (> / >>)', re: /(?:^|[^<])(?:>>?|&>|\|>|<>)(?!\s*&\d)/ },
  {
    label: 'file-mutating command',
    re: /(?:^|[;\n|&]{1,2})\s*(?:sudo\s+)?(?:tee|touch|mkdir|rm|rmdir|unlink|shred|mv|cp|chmod|chown|chgrp|ln|truncate|dd|install|patch|apply_patch|ed|ex|gzip|gunzip|bzip2|xz)\b/,
  },
  { label: 'in-place sed/perl/ruby/awk (-i / --in-place)', re: /(?:^|[;\n|&]{1,2})\s*(?:sed|perl|ruby)\b[^\n;|&]*(?:\s-[a-zA-Z]*i\b|\s--in-place(?:=|\b))|(?:^|[;\n|&]{1,2})\s*awk\b[^\n;|&]*\bi\s+inplace\b/i },
  {
    label: 'archive/remote/deploy command',
    re: /(?:^|[;\n|&]{1,2})\s*(?:(?:tar\b[^\n;|&]*(?:\s-[a-zA-Z]*[cxr]|\s--(?:create|extract)))|zip\b|unzip\b|scp\b|rsync\b|sftp\b|docker\s+(?:exec|cp|run|build|compose)\b)/,
  },
  {
    label: 'mutating curl/wget',
    re: /(?:^|[;\n|&]{1,2})\s*(?:curl\b[^\n;|&]*(?:\s-[a-zA-Z]*[oOdF]\b|\s--(?:output|remote-name|data|data-raw|data-binary|upload-file)\b|\s-X\s*(?:POST|PUT|PATCH|DELETE)\b)|wget\b(?![^\n;|&]*(?:--spider|-O\s*-)))/,
  },
  {
    label: 'mutating git/package command',
    re: /(?:^|[;\n|&]{1,2})\s*(?:git\s+(?:commit|push|checkout|switch|reset|clean|rebase|merge|cherry-pick|apply|am|add|rm|mv|pull|clone|restore|init|stash(?!\s+(?:list|show)\b)|branch\s+-[dDmM]|worktree\s+(?:add|remove|prune)|config\s+--(?:global|local|system))\b|(?:npm|pnpm|yarn)\s+(?:install|ci|i|add|remove|uninstall|publish|version|init)\b|pip3?\s+install\b|python3?\s+-m\s+pip\s+install\b)/,
  },
  {
    label: 'mutating find (-delete)',
    re: /(?:^|[;\n|&]{1,2})\s*(?:sudo\s+)?find\b[^\n;|&]*\s-(?:delete|fprint|fprintf|fls)\b/,
  },
]

const POWERSHELL_CMDLET_WRITE_RULES = [
  {
    label: 'PowerShell mutating cmdlet',
    re: /(?:^|[;\n|&]{1,2})\s*(?:Remove-Item|Set-Content|Add-Content|Out-File|Move-Item|Copy-Item|New-Item|Clear-Content|Rename-Item|Set-ItemProperty|Remove-ItemProperty|New-ItemProperty|Start-Process|Invoke-Expression)\b/i,
  },
  {
    label: 'PowerShell web download (-OutFile)',
    re: /(?:^|[;\n|&]{1,2})\s*(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n;|&]*\s-OutFile\b/i,
  },
]

const POWERSHELL_ALIAS_WRITE_RULE = {
  label: 'PowerShell mutating alias',
  re: /(?:^|[;\n|&]{1,2})\s*(?:ri|rd|del|erase|sc|ac|ni|mi|ci|clc|rni|iex|saps|start)\b/i,
}

const INTERPRETER_WRITE_RULES = [
  {
    guard: /\bpython3?\b/,
    label: 'Python file/FS or subprocess write',
    re: /(?:\.write_text\s*\(|\.write_bytes\s*\(|\bopen\s*\([^)]*,\s*['"][^'"]*[wax+]|\bshutil\.(?:copy|move|rmtree)|\bos\.(?:remove|unlink|rename|replace|makedirs|mkdir|system|popen)\b|\bsubprocess\.(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)\s*\(|\.unlink\s*\()/,
  },
  {
    guard: /\bnode\b/,
    label: 'Node file/FS or child_process write',
    re: /(?:\b(?:writeFile|appendFile|createWriteStream|rm|unlink|mkdir|copyFile|rename)(?:Sync)?\s*\(|\bchild_process\b|\b(?:exec|execFile|spawn)(?:Sync)?\s*\()/,
  },
  {
    guard: /\bruby\b/,
    label: 'Ruby file/FS or system write',
    re: /(?:\b(?:File|IO)\.(?:write|binwrite|delete|unlink|rename|chmod|chown|truncate)\b|\b(?:File|IO)\.open\s*\([^)]*,\s*['"][^'"]*[wa+]|\bFileUtils\.|\b(?:system|exec)\s*\(|`[^`]+`)/,
  },
  {
    guard: /\bperl\b/,
    label: 'Perl file/FS or system write',
    re: /(?:\bopen\s*\([^)]*,\s*['"]\s*>>?|\bunlink\b|\brename\b|\b(?:system|exec)\s*\()/,
  },
]

const XARGS_VALUE_FLAGS = new Set(['-I', '-L', '-n', '-P', '-d', '-E', '-s', '-a', '-J', '-R', '--replace', '--max-args', '--max-procs', '--delimiter', '--arg-file'])

const SSH_ARG_FLAGS = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'])
const REMOTE_MUTATING_RE = /\b(?:systemctl\s+(?:restart|stop|start|reload|enable|disable|mask|unmask)|service\s+\S+\s+(?:restart|stop|start|reload)|killall?|pkill|reboot|shutdown|poweroff|halt|apt(?:-get)?\s+(?:install|remove|purge|upgrade)|yum\s+(?:install|remove)|dnf\s+(?:install|remove)|crontab\s+-[er]|useradd|userdel|usermod|passwd)\b/

function tokenizeShellSegment(seg) {
  const tokens = []
  let cur = ''
  let quote = null
  let escaped = false
  let hasToken = false
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i]
    if (escaped) {
      cur += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === '\\' && quote !== '\'') {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      hasToken = true
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur)
        cur = ''
        hasToken = false
      }
      continue
    }
    cur += ch
    hasToken = true
  }
  if (hasToken) tokens.push(cur)
  return tokens
}

/** Split raw command into top-level segments on `;`, `\n`, `|`, `&&`, `||` while respecting quotes. */
function splitShellSegments(rawCommand) {
  const segments = []
  let cur = ''
  let quote = null
  let escaped = false
  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i]
    if (escaped) { cur += ch; escaped = false; continue }
    if (ch === '\\' && quote !== '\'') { cur += ch; escaped = true; continue }
    if (quote) {
      if (ch === quote) quote = null
      cur += ch
      continue
    }
    if (ch === '\'' || ch === '"') { quote = ch; cur += ch; continue }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segments.push(cur)
      cur = ''
      continue
    }
    if (ch === '|' || (ch === '&' && rawCommand[i + 1] === '&')) {
      if (cur.trim()) segments.push(cur)
      cur = ''
      if ((ch === '|' && rawCommand[i + 1] === '|') || ch === '&') i += 1
      continue
    }
    cur += ch
  }
  if (cur.trim()) segments.push(cur)
  return segments
}

/** Extract `$(...)` and backtick command substitutions, ignoring single-quoted literals. */
function extractCommandSubstitutions(cmd) {
  const out = []
  let inDouble = false
  let i = 0
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === '\\' && i + 1 < cmd.length) { i += 2; continue }
    if (!inDouble && ch === '\'') {
      i += 1
      while (i < cmd.length && cmd[i] !== '\'') i += 1
      i += 1
      continue
    }
    if (ch === '"') { inDouble = !inDouble; i += 1; continue }
    if (ch === '$' && cmd[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let q = null
      while (j < cmd.length && depth > 0) {
        const c = cmd[j]
        if (c === '\\' && q !== '\'' && j + 1 < cmd.length) { j += 2; continue }
        if (q) { if (c === q) q = null; j += 1; continue }
        if (c === '\'' || c === '"') { q = c; j += 1; continue }
        if (c === '(') depth += 1
        else if (c === ')') depth -= 1
        j += 1
      }
      if (depth === 0) {
        const inner = cmd.slice(i + 2, j - 1).trim()
        if (inner) out.push(inner)
        i = j
        continue
      }
    }
    if (ch === '`') {
      let j = i + 1
      while (j < cmd.length && cmd[j] !== '`') {
        if (cmd[j] === '\\' && j + 1 < cmd.length) { j += 2; continue }
        j += 1
      }
      if (j < cmd.length) {
        const inner = cmd.slice(i + 1, j).trim()
        if (inner) out.push(inner)
        i = j + 1
        continue
      }
    }
    i += 1
  }
  return out
}

function extractSshRemoteCommand(rawCommand) {
  // Find ssh segment(s) in raw command, skipping leading wrappers, ssh options & target host.
  const segments = splitShellSegments(String(rawCommand || ''))
  const remotes = []
  for (const seg of segments) {
    const tokens = unwrapCommandTokens(tokenizeShellSegment(seg))
    if (tokens.length === 0) continue
    if (stripCommandWord(tokens[0]).toLowerCase() !== 'ssh') continue
    let idx = 1
    while (idx < tokens.length) {
      const tok = tokens[idx]
      if (tok === '--') { idx += 1; break }
      if (tok.startsWith('-')) {
        if (SSH_ARG_FLAGS.has(tok) && tok.length === 2) idx += 2
        else idx += 1
        continue
      }
      break
    }
    // tokens[idx] is destination host; remaining tokens form remote command
    if (idx >= tokens.length) {
      remotes.push('')
    } else {
      remotes.push(tokens.slice(idx + 1).join(' ').trim())
    }
  }
  return remotes
}

/** Unwrap shell wrappers (`bash -c`, `eval`, `xargs`, `find -exec`, `pwsh -c`) into inner commands. */
function extractWrappedShellCommands(rawCommand) {
  const out = []
  for (const seg of splitShellSegments(String(rawCommand || ''))) {
    const unwrapped = unwrapCommandTokens(tokenizeShellSegment(seg))
    if (unwrapped.length === 0) continue
    const head = stripCommandWord(unwrapped[0])
    const headLower = head.toLowerCase()

    if (head === 'bash' || head === 'sh' || head === 'zsh' || head === 'dash' || head === 'ksh') {
      for (let i = 1; i < unwrapped.length; i += 1) {
        const tok = unwrapped[i]
        if (tok === '--') break
        if (/^-[a-zA-Z]*c$/.test(tok) && i + 1 < unwrapped.length) {
          out.push({ cmd: unwrapped[i + 1], shell: 'bash' })
          break
        }
      }
      continue
    }

    if (head === 'eval') {
      let start = 1
      if (unwrapped[start] === '--') start += 1
      const inner = unwrapped.slice(start).join(' ').trim()
      if (inner) out.push({ cmd: inner, shell: null })
      continue
    }

    if (head === 'xargs') {
      let i = 1
      while (i < unwrapped.length) {
        const tok = unwrapped[i]
        if (tok === '--') { i += 1; break }
        if (tok.startsWith('-')) {
          if (XARGS_VALUE_FLAGS.has(tok)) i += 2
          else i += 1
          continue
        }
        break
      }
      const inner = unwrapped.slice(i).join(' ').trim()
      if (inner) out.push({ cmd: inner, shell: null })
      continue
    }

    if (head === 'find') {
      for (let i = 1; i < unwrapped.length; i += 1) {
        if (unwrapped[i] === '-exec' || unwrapped[i] === '-execdir' || unwrapped[i] === '-ok' || unwrapped[i] === '-okdir') {
          const collected = []
          for (let j = i + 1; j < unwrapped.length; j += 1) {
            if (unwrapped[j] === ';' || unwrapped[j] === '+') { i = j; break }
            if (unwrapped[j] !== '{}') collected.push(unwrapped[j])
          }
          const inner = collected.join(' ').trim()
          if (inner) out.push({ cmd: inner, shell: null })
        }
      }
      continue
    }

    if (headLower === 'pwsh' || headLower === 'powershell' || headLower === 'powershell.exe') {
      for (let i = 1; i < unwrapped.length; i += 1) {
        const low = unwrapped[i].toLowerCase()
        if (low === '-encodedcommand' || low === '-enc' || low === '-ec') {
          out.push({ encodedPwsh: true })
          break
        }
        if ((low === '-c' || low === '-command') && i + 1 < unwrapped.length) {
          const inner = unwrapped.slice(i + 1).join(' ').trim()
          if (inner) out.push({ cmd: inner, shell: 'pwsh' })
          break
        }
      }
    }
  }
  return out
}

const SHELL_FLOW_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'select', 'time', '!',
  '(', ')', '{', '}',
])

const TRANSPARENT_WRAPPERS = new Set(['sudo', 'command', 'nohup', 'nice', 'ionice', 'exec', 'builtin', 'time'])
const PIPE_TO_SHELL_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'powershell.exe', 'python', 'python3', 'node', 'ruby', 'perl'])

const READ_ONLY_SHELL_ALLOWLIST = new Set([
  'ls', 'll', 'la', 'dir', 'pwd', 'cd', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'fd',
  'find', 'stat', 'file', 'which', 'where', 'whereis', 'type', 'readlink', 'realpath', 'dirname', 'basename',
  'echo', 'printf', 'true', 'false', 'exit', 'return', 'test', '[', '[[', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'comm',
  'jq', 'yq', 'tree', 'du', 'df', 'env', 'printenv', 'export', 'unset', 'uname', 'whoami', 'id', 'date', 'ps', 'lsof', 'uptime',
  'arch', 'od', 'nl', 'seq',
  'sed', 'awk', 'git', 'gh', 'node', 'python', 'python3', 'ruby', 'perl', 'ssh', 'curl', 'wget', 'docker',
  'npm', 'pnpm', 'yarn', 'npx', 'tsc', 'eslint', 'prettier', 'vitest', 'jest', 'ava', 'tsd', 'mocha', 'pytest', 'uv', 'cargo', 'go',
  'pwsh', 'powershell', 'powershell.exe', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'xargs', 'eval',
  'get-childitem', 'get-content', 'get-item', 'get-location', 'select-object', 'select-string', 'where-object',
  'measure-object', 'format-list', 'format-table', 'test-path', 'resolve-path', 'gci', 'gc', 'gl', 'sls',
])

const ALWAYS_MUTATING_COMMANDS = new Set([
  'tee', 'touch', 'mkdir', 'rm', 'rmdir', 'unlink', 'shred', 'mv', 'cp', 'chmod', 'chown', 'chgrp', 'ln',
  'truncate', 'dd', 'install', 'patch', 'apply_patch', 'ed', 'ex', 'gzip', 'gunzip', 'bzip2', 'xz',
  'zip', 'unzip', 'scp', 'rsync', 'sftp', 'tar', 'mktemp',
])

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'describe', 'shortlog', 'grep',
  'cat-file', 'name-rev', 'for-each-ref', 'symbolic-ref', 'fetch', 'version', '--version', 'help',
])

function stripCommandWord(rawTok) {
  let s = String(rawTok || '').trim()
  while ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1)
  }
  s = s.replace(/^\\+/, '')
  const slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  if (slash >= 0) s = s.slice(slash + 1)
  return s
}

const ENV_ARG_FLAGS = new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string'])
const NICE_ARG_FLAGS = new Set(['-n', '--adjustment'])
const TIMEOUT_ARG_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal'])
const SUDO_ARG_FLAGS = new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '--user', '--group', '--chdir'])
const IONICE_ARG_FLAGS = new Set(['-c', '-n', '-p'])
const UNIQ_ARG_FLAGS = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'])
const GH_READ_ONLY_VERBS = new Set(['list', 'ls', 'view', 'status', 'diff', 'checks'])
const GH_RESOURCE_SUBCOMMANDS = new Set(['pr', 'issue', 'repo', 'release', 'run', 'workflow', 'gist', 'cache', 'label', 'project', 'ruleset', 'variable', 'secret'])
const GO_READ_ONLY_SUBCOMMANDS = new Set(['version', 'env', 'list', 'doc', 'vet', 'test', 'help'])
const CARGO_READ_ONLY_SUBCOMMANDS = new Set(['metadata', 'tree', 'pkgid', 'verify-project', 'version', 'help', 'test', 'check'])
const NPM_READ_ONLY_SUBCOMMANDS = new Set(['test', 't', 'ls', 'list', 'll', 'la', 'view', 'info', 'show', 'outdated', 'why', 'explain', 'root', 'prefix', 'bin', 'licenses', 'fund', 'query', 'search', 'help', 'version-check'])
const SAFE_VERIFY_SCRIPT_RE = /^(?:test|tests|lint|typecheck|type-check|types|check|verify|validate|coverage|cov|vet|inspect|status)(?:[:_-](?:unit|e2e|integration|smoke|types?|lint|check|ci|all|fast|watch|coverage|js|ts|py|api|web))?$/i
const SAFE_VERIFY_SCRIPT_EXCLUDE_RE = /(?:fix|write|format|fmt|clean|deploy|publish|migrate|reset|seed|gen|generate)/i
const GIT_GLOBAL_ARG_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'])
const NPX_READONLY_TOOLS = new Set(['tsc', 'jest', 'vitest', 'ava', 'tsd', 'mocha', 'tap', 'playwright', 'mypy', 'pyright', 'oxlint', 'eslint', 'prettier', 'ruff', 'biome'])

/** Unwrap leading flow keywords, groupings, env vars, and transparent command wrappers (`sudo`, `env`, `command`, `nohup`, `timeout`). */
function unwrapCommandTokens(rawTokens) {
  const tokens = rawTokens.slice()
  let idx = 0
  while (idx < tokens.length) {
    const raw = tokens[idx]
    const bare = stripCommandWord(raw)
    if (bare === 'for' || bare === 'select') {
      // Loop header (`for f in ...`); loop body after `; do` is checked in its own segment.
      return []
    }
    if (!bare || SHELL_FLOW_KEYWORDS.has(bare)) {
      idx += 1
      continue
    }
    if (bare.startsWith('(') || bare.startsWith('{')) {
      tokens[idx] = bare.slice(1)
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      idx += 1
      continue
    }
    const low = bare.toLowerCase()
    if (low === 'env') {
      idx += 1
      while (idx < tokens.length) {
        const t = tokens[idx]
        if (t === '--') { idx += 1; break }
        if (ENV_ARG_FLAGS.has(t)) { idx += 2; continue }
        if (t.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx += 1; continue }
        break
      }
      continue
    }
    if (low === 'timeout') {
      idx += 1
      while (idx < tokens.length) {
        const t = tokens[idx]
        if (t === '--') { idx += 1; break }
        if (TIMEOUT_ARG_FLAGS.has(t)) { idx += 2; continue }
        if (t.startsWith('-')) { idx += 1; continue }
        break
      }
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx])) idx += 1
      continue
    }
    if (low === 'command') {
      idx += 1
      let lookupOnly = false
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '--') { idx += 1; break }
        if (/^-[a-zA-Z]*[vV][a-zA-Z]*$/.test(tokens[idx])) lookupOnly = true
        idx += 1
      }
      if (lookupOnly) return []
      continue
    }
    if (TRANSPARENT_WRAPPERS.has(low)) {
      idx += 1
      const argFlags = low === 'sudo' ? SUDO_ARG_FLAGS
        : (low === 'nice' ? NICE_ARG_FLAGS : (low === 'ionice' ? IONICE_ARG_FLAGS : null))
      while (idx < tokens.length && tokens[idx].startsWith('-') && low !== 'time') {
        const t = tokens[idx]
        if (t === '--') { idx += 1; break }
        if (argFlags && argFlags.has(t)) { idx += 2; continue }
        idx += 1
      }
      continue
    }
    break
  }
  return tokens.slice(idx)
}

function checkSegmentMutating(segTokens, { shell = null } = {}) {
  const unwrapped = unwrapCommandTokens(segTokens)
  if (unwrapped.length === 0) return { mutating: false }
  const cmdWord = stripCommandWord(unwrapped[0])
  const cmdLow = cmdWord.toLowerCase()
  const rest = unwrapped.slice(1).filter((t) => !/^\d*(?:>>?\/dev\/null|>&\d+)$/.test(t))

  if (ALWAYS_MUTATING_COMMANDS.has(cmdLow)) {
    return { mutating: true, pattern: `file-mutating command (${cmdLow})` }
  }
  if (shell === 'pwsh' && /^(?:ri|rd|del|erase|sc|ac|ni|mi|ci|clc|rni|iex|saps|start)$/i.test(cmdLow)) {
    return { mutating: true, pattern: `PowerShell mutating alias (${cmdWord})` }
  }
  if (/^(?:remove-item|set-content|add-content|out-file|move-item|copy-item|new-item|clear-content|rename-item|set-itemproperty|remove-itemproperty|new-itemproperty|start-process|invoke-expression)$/i.test(cmdLow)) {
    return { mutating: true, pattern: `PowerShell mutating cmdlet (${cmdWord})` }
  }
  if ((cmdLow === 'sed' || cmdLow === 'perl' || cmdLow === 'ruby') && rest.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--in-place' || t.startsWith('--in-place='))) {
    return { mutating: true, pattern: `in-place ${cmdLow} edit` }
  }
  if (cmdLow === 'yq' && rest.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--inplace' || t.startsWith('--inplace='))) {
    return { mutating: true, pattern: 'in-place yq edit' }
  }
  if (cmdLow === 'sort' && rest.some((t) => /^-[a-zA-Z]*o$/.test(t) || t === '--output' || t.startsWith('--output='))) {
    return { mutating: true, pattern: 'mutating sort -o output' }
  }
  if (cmdLow === 'uniq') {
    const positionals = []
    let afterEnd = false
    for (let i = 0; i < rest.length; i += 1) {
      const t = rest[i]
      if (!afterEnd && t === '--') { afterEnd = true; continue }
      if (!afterEnd && t.startsWith('-')) {
        if (UNIQ_ARG_FLAGS.has(t)) i += 1
        continue
      }
      positionals.push(t)
    }
    if (positionals.length >= 2 && positionals[1] !== '-') {
      return { mutating: true, pattern: 'mutating uniq output file' }
    }
  }
  if (cmdLow === 'sed') {
    const scripts = []
    let hasExprFlag = false
    for (let i = 0; i < rest.length; i += 1) {
      const t = rest[i]
      if (t === '-e' || t === '--expression') {
        hasExprFlag = true
        if (i + 1 < rest.length) { scripts.push(rest[i + 1]); i += 1 }
      } else if (t.startsWith('--expression=')) {
        hasExprFlag = true
        scripts.push(t.slice('--expression='.length))
      } else if (t === '-f' || t === '--file') {
        hasExprFlag = true
        i += 1
      } else if (!hasExprFlag && !t.startsWith('-')) {
        scripts.push(t)
        break
      }
    }
    for (const sc of scripts) {
      if (/(?:^|[;:\n])\s*(?:\d+(?:,\s*(?:\d+|\$))?\s*)?w\s+\S/.test(sc)
        || /s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*w\s+\S/.test(sc)
        || /(?:^|[;:\n])\s*(?:\d+(?:,\s*(?:\d+|\$))?\s*)?e(?:\s+\S|$)/.test(sc)) {
        return { mutating: true, pattern: 'mutating sed write/exec' }
      }
    }
  }
  if (cmdLow === 'awk' || cmdLow === 'gawk' || cmdLow === 'mawk' || cmdLow === 'nawk') {
    const scripts = []
    let hasSourceFlag = false
    for (let i = 0; i < rest.length; i += 1) {
      const t = rest[i]
      if (t === '-e' || t === '--source') {
        hasSourceFlag = true
        if (i + 1 < rest.length) { scripts.push(rest[i + 1]); i += 1 }
      } else if (t.startsWith('--source=')) {
        hasSourceFlag = true
        scripts.push(t.slice('--source='.length))
      } else if (t === '-F' || t === '-v' || t === '-f' || t === '--file' || t === '--field-separator' || t === '--assign') {
        if (t === '-f' || t === '--file') hasSourceFlag = true
        i += 1
      } else if (!hasSourceFlag && !t.startsWith('-')) {
        scripts.push(t)
        break
      }
    }
    for (const sc of scripts) {
      if (/(?:\bprint(?:f)?\b[^;}\n()]*>>?\s*(?:["'][^"']+["']|[A-Za-z_./$])|\bprint(?:f)?\b[^;}\n]*\|\s*["']|\bsystem\s*\()/.test(sc)) {
        return { mutating: true, pattern: 'mutating awk output/system' }
      }
    }
  }
  if (cmdLow === 'git') {
    let subIdx = -1
    for (let i = 0; i < rest.length; i += 1) {
      const t = rest[i]
      if (t === '--version' || t === '--help') return { mutating: false }
      if (GIT_GLOBAL_ARG_FLAGS.has(t)) { i += 1; continue }
      if (t.startsWith('-')) continue
      subIdx = i
      break
    }
    const sub = subIdx >= 0 ? rest[subIdx].toLowerCase() : ''
    if (!sub) return { mutating: false }
    const subRest = rest.slice(subIdx + 1)
    if (sub === 'stash') {
      const stashSub = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (stashSub !== 'list' && stashSub !== 'show') return { mutating: true, pattern: 'mutating git stash' }
    } else if (sub === 'branch') {
      if (subRest.some((t) => /^-[dDmM]$/.test(t) || t === '--delete' || t === '--move' || t === '--copy')) {
        return { mutating: true, pattern: 'mutating git branch' }
      }
    } else if (sub === 'tag') {
      if (!subRest.some((t) => t === '-l' || t === '--list' || t === '-v' || t === '--verify')) {
        return { mutating: true, pattern: 'mutating git tag' }
      }
    } else if (sub === 'config') {
      if (!subRest.some((t) => t === '--get' || t === '--get-all' || t === '--list' || t === '-l')) {
        return { mutating: true, pattern: 'mutating git config' }
      }
    } else if (sub === 'remote') {
      const remoteSub = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (remoteSub && remoteSub !== 'show' && remoteSub !== 'get-url') {
        return { mutating: true, pattern: `mutating git remote ${remoteSub}` }
      }
    } else if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
      return { mutating: true, pattern: `mutating git ${sub}` }
    }
  }
  if (cmdLow === 'gh') {
    if (rest.length === 0 || rest.some((t) => t === '--version' || t === '--help' || t === '-h')) {
      return { mutating: false }
    }
    const sub = rest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
    const subIdx = rest.findIndex((t) => !t.startsWith('-'))
    const subRest = subIdx >= 0 ? rest.slice(subIdx + 1) : []
    if (!sub || sub === 'status' || sub === 'search' || sub === 'help') {
      return { mutating: false }
    }
    if (sub === 'auth') {
      const authSub = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (authSub === 'status') return { mutating: false }
      return { mutating: true, pattern: `mutating gh auth ${authSub}`.trim() }
    }
    if (sub === 'api') {
      for (let i = 0; i < subRest.length; i += 1) {
        const t = subRest[i]
        if (t === '-f' || t === '-F' || t === '--field' || t === '--raw-field' || t === '--input'
          || t.startsWith('--field=') || t.startsWith('--raw-field=') || t.startsWith('--input=')) {
          return { mutating: true, pattern: 'mutating gh api' }
        }
        if (t === '-X' || t === '--method') {
          const m = (subRest[i + 1] || '').toUpperCase()
          if (m && m !== 'GET' && m !== 'HEAD') return { mutating: true, pattern: `mutating gh api -X ${m}` }
          i += 1
        } else if (/^-X(?!GET$|HEAD$).+/i.test(t) || (/^--method=/i.test(t) && !/^--method=(?:GET|HEAD)$/i.test(t))) {
          return { mutating: true, pattern: 'mutating gh api' }
        }
      }
      return { mutating: false }
    }
    if (GH_RESOURCE_SUBCOMMANDS.has(sub)) {
      const verb = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (GH_READ_ONLY_VERBS.has(verb)) return { mutating: false }
      return { mutating: true, pattern: `mutating gh ${sub} ${verb}`.trim() }
    }
    return { mutating: true, pattern: `mutating gh ${sub}` }
  }
  if (cmdLow === 'go') {
    if (rest.length === 0 || rest.some((t) => t === '--version' || t === '--help' || t === '-h')) {
      return { mutating: false }
    }
    const subIdx = rest.findIndex((t) => !t.startsWith('-'))
    const sub = subIdx >= 0 ? rest[subIdx].toLowerCase() : ''
    const subRest = subIdx >= 0 ? rest.slice(subIdx + 1) : []
    if (!sub || GO_READ_ONLY_SUBCOMMANDS.has(sub)) return { mutating: false }
    if (sub === 'mod') {
      const modSub = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (modSub === 'graph' || modSub === 'why' || modSub === 'verify') return { mutating: false }
      return { mutating: true, pattern: `mutating go mod ${modSub}`.trim() }
    }
    return { mutating: true, pattern: `mutating go ${sub}` }
  }
  if (cmdLow === 'cargo') {
    if (rest.length === 0 || rest.some((t) => t === '--version' || t === '-V' || t === '--help' || t === '-h')) {
      return { mutating: false }
    }
    const subIdx = rest.findIndex((t) => !t.startsWith('-') && !t.startsWith('+'))
    const sub = subIdx >= 0 ? rest[subIdx].toLowerCase() : ''
    const subRest = subIdx >= 0 ? rest.slice(subIdx + 1) : []
    if (!sub || CARGO_READ_ONLY_SUBCOMMANDS.has(sub)) return { mutating: false }
    if (sub === 'clippy') {
      if (subRest.some((t) => t === '--fix' || t === '--allow-dirty' || t === '--allow-staged')) {
        return { mutating: true, pattern: 'mutating cargo clippy' }
      }
      return { mutating: false }
    }
    if (sub === 'fmt') {
      if (subRest.includes('--check')) return { mutating: false }
      return { mutating: true, pattern: 'mutating cargo fmt' }
    }
    return { mutating: true, pattern: `mutating cargo ${sub}` }
  }
  if (cmdLow === 'npx') {
    let toolIdx = -1
    for (let i = 0; i < rest.length; i += 1) {
      const t = rest[i]
      if (t === '-p' || t === '--package' || t === '-c' || t === '--call') { i += 1; continue }
      if (t.startsWith('-')) continue
      toolIdx = i
      break
    }
    const npxTool = toolIdx >= 0 ? stripCommandWord(rest[toolIdx]).toLowerCase() : ''
    if (!npxTool || !NPX_READONLY_TOOLS.has(npxTool)) {
      return { mutating: true, pattern: `non-read-only command (npx ${npxTool || ''})`.trim() }
    }
    const toolArgs = rest.slice(toolIdx + 1)
    if (npxTool === 'prettier') {
      const isCheck = toolArgs.some((t) => t === '--check' || t === '-c' || t === '--list-different' || t === '-l')
      const isWrite = toolArgs.some((t) => t === '--write' || t === '-w')
      if (!isCheck || isWrite) return { mutating: true, pattern: 'mutating npx prettier' }
    } else if (npxTool === 'eslint' && toolArgs.some((t) => t === '--fix')) {
      return { mutating: true, pattern: 'mutating npx eslint --fix' }
    } else if (npxTool === 'ruff') {
      const ruffSub = toolArgs.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if ((ruffSub && ruffSub !== 'check') || toolArgs.some((t) => t === '--fix')) {
        return { mutating: true, pattern: 'mutating npx ruff' }
      }
    } else if (npxTool === 'biome') {
      const biomeSub = toolArgs.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if ((biomeSub !== 'check' && biomeSub !== 'lint') || toolArgs.some((t) => t === '--write' || t === '--apply')) {
        return { mutating: true, pattern: 'mutating npx biome' }
      }
    }
  }
  if (cmdLow === 'uv') {
    const uvSubs = rest.filter((t) => !t.startsWith('-')).map((t) => t.toLowerCase())
    const uvSub = uvSubs[0] || ''
    if (!uvSub || rest.some((t) => t === '--version' || t === '-V' || t === '--help')) {
      return { mutating: false }
    }
    if (uvSub === 'version' || uvSub === 'tree') {
      return { mutating: false }
    }
    if (uvSub === 'lock' && rest.includes('--check')) {
      return { mutating: false }
    }
    if (uvSub === 'pip' && /^(?:list|show|freeze|check)$/.test(uvSubs[1] || '')) {
      return { mutating: false }
    }
    if (uvSub === 'python' && /^(?:list|find|dir)$/.test(uvSubs[1] || '')) {
      return { mutating: false }
    }
    return { mutating: true, pattern: `mutating uv ${uvSub}` }
  }
  if (cmdLow === 'npm' || cmdLow === 'pnpm' || cmdLow === 'yarn') {
    if (rest.length === 0 || rest.some((t) => t === '--version' || t === '-v' || t === '--help' || t === '-h')) {
      return { mutating: false }
    }
    const subIdx = rest.findIndex((t) => !t.startsWith('-'))
    const sub = subIdx >= 0 ? rest[subIdx].toLowerCase() : ''
    const subRest = subIdx >= 0 ? rest.slice(subIdx + 1) : []
    if (!sub || NPM_READ_ONLY_SUBCOMMANDS.has(sub)) return { mutating: false }
    if (sub === 'audit') {
      if (subRest.some((t) => t.toLowerCase() === 'fix')) return { mutating: true, pattern: `mutating ${cmdLow} audit fix` }
      return { mutating: false }
    }
    if (sub === 'config') {
      const csub = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (csub === 'get' || csub === 'list' || csub === 'ls') return { mutating: false }
      return { mutating: true, pattern: `mutating ${cmdLow} config ${csub}`.trim() }
    }
    if (sub === 'pkg') {
      const psub = subRest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (psub === 'get') return { mutating: false }
      return { mutating: true, pattern: `mutating ${cmdLow} pkg ${psub}`.trim() }
    }
    if (sub === 'pack') {
      if (subRest.includes('--dry-run')) return { mutating: false }
      return { mutating: true, pattern: `mutating ${cmdLow} pack` }
    }
    if (sub === 'run' || sub === 'run-script') {
      const script = subRest.find((t) => !t.startsWith('-')) || ''
      if (script && SAFE_VERIFY_SCRIPT_RE.test(script) && !SAFE_VERIFY_SCRIPT_EXCLUDE_RE.test(script)) {
        return { mutating: false }
      }
      return { mutating: true, pattern: `mutating ${cmdLow} ${sub} ${script}`.trim() }
    }
    return { mutating: true, pattern: `mutating ${cmdLow} ${sub}` }
  }
  if (cmdLow === 'pip' || cmdLow === 'pip3' || ((cmdLow === 'python' || cmdLow === 'python3') && rest.includes('-m') && rest.includes('pip'))) {
    if (rest.some((t) => /^(?:install|uninstall|download)$/.test(t.toLowerCase()))) {
      return { mutating: true, pattern: 'mutating pip command' }
    }
  }
  if (cmdLow === 'find') {
    if (rest.some((t) => /^-(?:delete|fprint|fprintf|fls)$/.test(t))) {
      return { mutating: true, pattern: 'mutating find' }
    }
  }
  if (cmdLow === 'docker') {
    const sub = rest[0]?.toLowerCase() || ''
    if (/^(?:exec|cp|run|build|compose|rm|rmi|push|pull|start|stop|kill)$/.test(sub)) {
      return { mutating: true, pattern: `mutating docker ${sub}` }
    }
  }
  if (!READ_ONLY_SHELL_ALLOWLIST.has(cmdLow)) {
    return { mutating: true, pattern: `non-read-only command (${cmdWord})` }
  }
  return { mutating: false }
}

/**
 * Detect whether a shell/PowerShell command performs file writes, in-place edits, or remote deploys
 * so Planning/Review read-only guard closes common wrapper, control-flow, and allow-list bypasses.
 */
export function detectMutatingShellCommand(command, { shell = null, _depth = 0 } = {}) {
  if (typeof command !== 'string' || !command.trim()) return { mutating: false }
  if (_depth > 4) return { mutating: true, pattern: 'deeply nested shell evaluation' }

  const shellSurface = stripHeredocBodies(command)
  const useFullForSegments = shellSurface !== command && /(?:^|[;\n|&])\s*(?:sh|bash|zsh|dash|ksh|pwsh|powershell(?:\.exe)?)\b/i.test(shellSurface)
  const scanTarget = useFullForSegments ? command : shellSurface

  const stripped = stripQuotedLiterals(scanTarget)
    .replace(/(?:\d*>>?\s*\/dev\/null|\d+>&\d+)/g, ' ')
    .replace(/(\s-[a-zA-Z]*)o\s+\/dev\/null\b/g, '$1 ')
    .replace(/\s--output(?:=|\s+)\/dev\/null\b/g, ' ')
  for (const rule of MUTATING_SHELL_RULES) {
    if (rule.re.test(stripped)) {
      return { mutating: true, pattern: rule.label }
    }
  }

  for (const rule of POWERSHELL_CMDLET_WRITE_RULES) {
    if (rule.re.test(stripped)) {
      return { mutating: true, pattern: rule.label }
    }
  }
  if (shell === 'pwsh' && POWERSHELL_ALIAS_WRITE_RULE.re.test(stripped)) {
    return { mutating: true, pattern: POWERSHELL_ALIAS_WRITE_RULE.label }
  }

  for (const inner of extractCommandSubstitutions(command)) {
    const sub = detectMutatingShellCommand(inner, { shell, _depth: _depth + 1 })
    if (sub.mutating) {
      return { mutating: true, pattern: `command substitution (${sub.pattern})` }
    }
  }

  for (const wrapped of extractWrappedShellCommands(command)) {
    if (wrapped.encodedPwsh) {
      return { mutating: true, pattern: 'encoded PowerShell command' }
    }
    const sub = detectMutatingShellCommand(wrapped.cmd, { shell: wrapped.shell ?? shell, _depth: _depth + 1 })
    if (sub.mutating) {
      return { mutating: true, pattern: `wrapped command (${sub.pattern})` }
    }
  }

  // Check pipe-to-shell (e.g. `echo ... | sh`) and segment-level read-only allow-list.
  const rawSegments = splitShellSegments(scanTarget)
  for (let i = 0; i < rawSegments.length; i += 1) {
    const segTokens = tokenizeShellSegment(rawSegments[i])
    const unwrapped = unwrapCommandTokens(segTokens)
    if (unwrapped.length === 0) continue
    const cmdLow = stripCommandWord(unwrapped[0]).toLowerCase()
    if (i > 0 && PIPE_TO_SHELL_EXECUTABLES.has(cmdLow)) {
      const prevIdx = scanTarget.indexOf(rawSegments[i])
      const between = prevIdx > 0 ? scanTarget.slice(0, prevIdx).trimEnd() : ''
      if (between.endsWith('|') && !between.endsWith('||')) {
        return { mutating: true, pattern: `pipe to interpreter (${cmdLow})` }
      }
    }
    const segCheck = checkSegmentMutating(segTokens, { shell })
    if (segCheck.mutating) return segCheck
  }

  if (/(?:^|[;\n|&]{1,2})\s*(?:sudo\s+)?ssh\b/.test(stripped)) {
    const remoteCmds = extractSshRemoteCommand(command)
    for (const remoteCmd of remoteCmds) {
      if (!remoteCmd) {
        return { mutating: true, pattern: 'interactive ssh command' }
      }
      if (REMOTE_MUTATING_RE.test(remoteCmd) || detectMutatingShellCommand(remoteCmd, { _depth: _depth + 1 }).mutating) {
        return { mutating: true, pattern: 'mutating remote ssh command' }
      }
    }
  }

  for (const rule of INTERPRETER_WRITE_RULES) {
    if (rule.guard.test(command) && rule.re.test(command)) {
      return { mutating: true, pattern: rule.label }
    }
  }

  return { mutating: false }
}

const SAFE_VERIFY_RUNNERS = new Set([
  'tsc', 'mypy', 'pyright', 'pytest', 'vitest', 'jest', 'ava', 'tsd', 'mocha', 'tap',
  'playwright', 'eslint', 'prettier', 'ruff', 'biome', 'oxlint',
])

/**
 * Validate whether a Planner-declared verifyCommand is safe to pass through during Final Review
 * (test/lint/typecheck/build-check runners only; never package installers, file writers, or redirections).
 */
export function isSafeFinalVerifyCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false
  const stripped = stripQuotedLiterals(command)
    .replace(/(?:\d*>>?\s*\/dev\/null|\d+>&\d+)/g, ' ')
  if (/(?:^|[^<])(?:>>?|&>|\|>|<>)(?!\s*&\d)/.test(stripped)) return false
  if (extractCommandSubstitutions(command).length > 0) return false
  if (extractWrappedShellCommands(command).length > 0) return false
  if (/\s--(?:write|fix|apply|in-place)\b|\s-[a-zA-Z]*[iw]\b/.test(command)) return false

  const segments = splitShellSegments(command)
  if (segments.length === 0) return false
  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg)
    const unwrapped = unwrapCommandTokens(tokens)
    if (unwrapped.length === 0) continue
    const head = stripCommandWord(unwrapped[0]).toLowerCase()
    const rest = unwrapped.slice(1).filter((t) => !/^\d*(?:>>?\/dev\/null|>&\d+)$/.test(t))
    if (ALWAYS_MUTATING_COMMANDS.has(head)) return false
    if (!checkSegmentMutating(tokens).mutating) continue

    if (head === 'npm' || head === 'pnpm' || head === 'yarn') {
      const sub = rest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (sub === 'test' || sub === 't') continue
      if (sub === 'run' || sub === 'run-script') {
        const subIdx = rest.findIndex((t) => !t.startsWith('-'))
        const script = rest.slice(subIdx + 1).find((t) => !t.startsWith('-')) || ''
        if (script && /^(?:test|tests|lint|typecheck|type-check|types|check|verify|validate|build|compile|dist|coverage|cov|vet)(?:[:_-][a-z0-9_-]+)?$/i.test(script)
          && !SAFE_VERIFY_SCRIPT_EXCLUDE_RE.test(script)) {
          continue
        }
      }
      return false
    }
    if (head === 'npx') {
      const tool = rest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (tool && NPX_READONLY_TOOLS.has(tool)) continue
      return false
    }
    if (SAFE_VERIFY_RUNNERS.has(head)) {
      if (head === 'tsc' && rest.some((t) => t === '--watch' || t === '-w')) return false
      continue
    }
    if (head === 'python' || head === 'python3') {
      const mIdx = rest.indexOf('-m')
      const mod = mIdx >= 0 ? (rest[mIdx + 1] || '').toLowerCase() : ''
      if (mod === 'pytest' || mod === 'unittest' || mod === 'mypy' || mod === 'pyright') continue
      return false
    }
    if (head === 'node' && rest.includes('--test')) continue
    if (head === 'make') {
      const target = rest.find((t) => !t.startsWith('-'))?.toLowerCase() || ''
      if (/^(?:test|check|lint|build|typecheck)$/.test(target)) continue
      return false
    }
    return false
  }
  return true
}

/**
 * Compact protocol section for `contractMode: "on"` (< 1,600 chars to protect first-step KV/token budget).
 * Planner submits facts & grounded requirements via `orchestrator_contract`; controller assigns owner.
 */
export function buildContractProtocolSection({ effective }) {
  if (!effective?.enabled || !effective.planner || !effective.executor) return ''
  const routeModelLabel = (r) => (r ? `${r.provider}/${r.model}` : 'unconfigured')
  const plannerLabel = routeModelLabel(effective.planner)
  const executorLabel = routeModelLabel(effective.executor)
  const reviewerLabel = effective.reviewer ? routeModelLabel(effective.reviewer) : null
  const lines = [
    '## DSH Orchestrator Contract',
    `Use only current-role actions of \`${CONTRACT_TOOL_NAME}\`. The host binds IDs and assigns \`self\` or \`inline\`.`,
    '',
    `### Planning (Planner: ${plannerLabel})`,
    `- Submit \`{ action: "submit", plan, targets, verify, replanIf? }\` (or \`writeTargets, items, checks\`); 1-line check cmds (no heredocs/';'/'||'/'&').`,
    '- Plan isolated output/cache flags or exact `--coverageReporters` upfront when unrequested/single-file (keep thresholds).',
    '- `items` (max 8): ground `quote`. Without `verifyBy`, EVERY item MUST set either non-empty `checks: [id]` or `judgment: true`.',
    '- `verifyBy`: "machine" needs checks; "reviewer" may omit checks, never set `judgment: true`; "human" means user decision.',
    ...(effective.enforceReadOnlyInPlan ? ['- No edits or mutating shell in Planning.'] : []),
    '',
    `### Execution (inline: ${executorLabel}; self: Planner)`,
    '- Never self-review. Deliver the result and stop. The host handles any handback. For text-only replies needing no reads, writes or checks, give just the text; no tools.',
    '- Edit only `writeTargets` as needed. `bind` only missing check commands. Run checks verbatim (no `| tail`/`| head`); isolate unrequested artifacts.',
    '- Only for a blocker, `replanIf` or before an out-of-bounds edit: `{ action: "escalate", reason, summary, proposedTargets?, options? }`.',
    '',
    '### Final review (read-only)',
    `- Only the assigned Planner${reviewerLabel ? ` or Reviewer (${reviewerLabel})` : ''} may record a verdict via \`review\`, and only after the host requests \`final_review\` and enables that action.`,
  ]
  return lines.join('\n')
}

/**
 * Build the static system-prompt section governing the two-phase Orchestrator protocol.
 *
 * CRITICAL FOR KV CACHE PRESERVATION:
 * Must stay 100% static per session configuration (`effective` only) and compact (<1,800 chars).
 */
export function buildProtocolSection({ effective }) {
  if (!effective?.enabled || !effective.planner || !effective.executor) return ''

  const routeModelLabel = (r) => (r ? `${r.provider}/${r.model}` : 'unconfigured')
  const plannerLabel = routeModelLabel(effective.planner)
  const executorLabel = routeModelLabel(effective.executor)
  const reviewerLabel = effective.reviewer ? routeModelLabel(effective.reviewer) : null
  const execProv = effective.executor.provider
  const execModel = effective.executor.model

  const lines = [
    `## DSH Orchestrator (${plannerLabel} ↔ ${executorLabel}${reviewerLabel ? ` → ${reviewerLabel}` : ''})`,
    `Start in **Planning** (${plannerLabel}); use \`${HANDOFF_TOOL}\` / \`${HANDBACK_TOOL}\`.`,
    '',
    '### Planning (Tech Lead, NOT Typist)',
    `- **Own vs Delegate**: \`${HANDOFF_TOOL}({ mode: "self", summary, plan })\` for UI taste, copy, exploratory design, or <=5-file tweaks; delegate engineering/test/deploy.`,
    '- **Mode**: `inline` <=4 files/<=15 steps; `isolated` >=5 files, >15 steps, high context, or parallel waves (<=6 files/<=30 steps/Worker).',
    effective.enforceReadOnlyInPlan
      ? '- **Guard**: Edits/mutating `bash`/`compress` blocked (`mode: "self"` unlocks this turn). Diagnose root-cause-unknown bugs read-only first.'
      : '- Hand off clear scope in 2–5 steps; diagnose root-cause-unknown bugs read-only first.',
    effective.blockShellInPlan
      ? '- Shell tools blocked in Planning.'
      : '',
    `- Subagents: \`provider: "${execProv}"\`, \`model: "${execModel}"\`. Shell cmd in \`verifyCommand\` (prose in \`plan\`).`,
    '',
    `### Execution (${executorLabel})`,
    '- Batch parallel `read`/`grep`/`edit` & `&&`; prefer block edits; skip `--coverage`/unrequested test artifacts.',
    `- **Verify pass: reply directly — NEVER call \`${HANDBACK_TOOL}\`.**`,
    effective.failoverConsecutiveErrors > 0
      ? `- Call \`${HANDBACK_TOOL}\` if blocked / \`Re-plan if:\` hits (${effective.failoverConsecutiveErrors}-err failover). Direct: escalate on 2× fail or >3–4 files.`
      : `- Call \`${HANDBACK_TOOL}\` ONLY if blocked, 2× fail, or \`Re-plan if:\` hits. Direct: escalate on 2× fail or >3–4 files.`,
    '',
    '### Review (`[plan review]`)',
    '- **Verify diff/outputs** (not Worker prose alone); reply concisely or fix via `mode: "self"` / scoped handoff.',
    reviewerLabel
      ? `- **Reviewer** (${reviewerLabel}): check diff/verify; approve or call \`${HANDOFF_TOOL}\` for bugs.`
      : '',
  ].filter((l) => l !== '')

  if (effective.reviewEverySteps > 0) {
    lines.push(`- Checkpoint: every ${effective.reviewEverySteps} steps.`)
  } else {
    lines.push('- Mode: event-driven.')
  }
  if (effective.finalReview === 'always' || effective.finalReview === true) {
    lines.push(`- Final review: always${reviewerLabel ? ` (${reviewerLabel})` : ''}.`)
  } else if (effective.finalReview === 'smart') {
    lines.push(`- Final review: smart (errors, thrash, missed/unverified edits, or \`review: "required"\`${reviewerLabel ? `; ${reviewerLabel}` : ''}).`)
  }

  return lines.join('\n')
}

/** Build a lightweight Planning nudge notice injected at tail when Planning drags or user answers a question. */
export function buildPlanningNudge(kind, info = {}) {
  const planner = info.planner || 'Planner'
  const executor = info.executor || 'Executor'
  let text = ''
  let summary = ''

  if (kind === 'post_answer') {
    summary = 'User answered question; hand off to Executor soon'
    text = `[orchestrator: planning nudge] User answered your question. Call ${HANDOFF_TOOL} within 1–2 steps so ${executor} executes; do NOT compress, do serial small reads, or mutate files in Planning.`
  } else {
    const steps = info.steps ?? 0
    if (steps >= 15) {
      summary = `URGENT planning nudge after ${steps} steps`
      text = `[orchestrator: planning nudge — URGENT] ${steps} frontier Planning steps spent without edits. Stop serial exploration immediately and call ${HANDOFF_TOOL} on your VERY NEXT STEP with a concise Wave-1 plan so ${executor} executes (for mode: "self", pass only a 1–3 line scope note).`
    } else {
      summary = `Planning nudge after ${steps} steps`
      text = `[orchestrator: planning nudge] ${steps} Planning steps reached on ${planner}. Batch parallel reads, keep your plan compact (architecture & edit points, never full code dumps), and call ${HANDOFF_TOOL} now so ${executor} executes.`
    }
  }

  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary,
    },
  })
}

/** Build a runtime scope guardrail notice when Planner self-execute exceeds its compact envelope. */
export function buildPlannerSelfScopeNotice({ steps = 0, maxSteps = 12, modifiedFilesCount = 0, maxFiles = 5, modifiedFiles = [] } = {}) {
  const fileList = Array.isArray(modifiedFiles) && modifiedFiles.length > 0
    ? ` (${modifiedFiles.slice(0, 6).join(', ')}${modifiedFiles.length > 6 ? `, +${modifiedFiles.length - 6} more` : ''})`
    : ''
  const text = `[orchestrator: self-execute scope notice] Planner self-execute has reached ${modifiedFilesCount}/${maxFiles} file(s)${fileList} and ${steps}/${maxSteps} step(s). Wrap up now if nearly done, or delegate remaining multi-file/bulk work via ${HANDOFF_TOOL}({ mode: "inline" | "isolated", ... }) so the cheaper Executor handles it.`
  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary: `Planner self-execute scope notice (${modifiedFilesCount} files, ${steps} steps)`,
    },
  })
}

/** Build a lightweight Execution phase anchor injected on the next step after Executor runs `compress`. */
export function buildExecutionAnchor({ executor, planSummary } = {}) {
  const execLabel = executor || 'executor'
  const planPart = planSummary ? ` (${planSummary})` : ''
  const text = `[orchestrator: phase = executing] You remain in Execution phase on ${execLabel}${planPart}. File tools (edit/write) are UNLOCKED — continue executing in parallel batches and conclude directly on verification pass.`
  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary: 'Post-compress execution phase anchor',
    },
  })
}

/** Build a zero-switch pacing nudge when Executor runs many steps in a single turn. */
export function buildExecutionNudge({ steps = 0, executor, planSummary, thrashFile = '', thrashEdits = 0 } = {}) {
  const execLabel = executor || 'executor'
  const planPart = planSummary ? ` (${planSummary})` : ''
  const thrashPart = thrashFile && thrashEdits >= 8
    ? ` File "${thrashFile}" was edited ${thrashEdits}× already — switch to a whole-block edit or single script immediately.`
    : ''
  const text = steps >= 60
    ? `[orchestrator: execution pacing] ${steps} steps reached on ${execLabel}${planPart}.${thrashPart} Stop single-tool-per-step micro-loops immediately: batch remaining independent reads/edits in parallel within 1–2 turns, run final verification in ONE chained shell command (&&), and conclude directly.`
    : `[orchestrator: execution pacing] ${steps} steps reached on ${execLabel}${planPart}.${thrashPart} Combine multiple independent read/edit/grep calls into a single assistant turn and chain shell checks with && instead of 1-tool-per-step loops; stop minor micro-polishing and conclude once verified.`
  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary: `Execution pacing nudge after ${steps} steps`,
    },
  })
}

/** Build a one-shot pre-return compact steer (legacy helper kept for compatibility). */
export function buildPreReturnCompactNotice({ tokens = 0, executor, planner, targetLabel } = {}) {
  const kTokens = Math.round((tokens || 0) / 1000)
  const target = targetLabel || planner || 'planner'
  const text = `[orchestrator: pre-return compact] Context reached ~${kTokens}K tokens on ${executor || 'executor'}. Before returning to ${target}, call \`compress\` ONCE to compact completed history (preserving changed files, key decisions, and final verification results), then give a brief 1–2 line closing confirmation.`
  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary: `Pre-return compact (~${kTokens}K) before ${target}`,
    },
  })
}

/** Build a wakeup notice when primary Executor fails with an upstream API error and Fallback Executor takes over. */
export function buildExecutorFallbackNotice({ from = 'Executor', to = 'Fallback Executor', error = 'upstream error', planSummary = '' } = {}) {
  const planPart = planSummary ? ` for "${planSummary}"` : ''
  const text = `[orchestrator: executor fallback] Primary Executor (${from}) failed with an upstream error (${error}). Switched to Fallback Executor (${to})${planPart}. Continue carrying out the active plan from where execution stopped and conclude directly once verified.`
  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary: `Executor fallback (${from} -> ${to})`,
    },
  })
}

function sanitizeUntrustedSnippet(raw, maxLen = 400) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().replace(/\[orchestrator:/gi, '[quoted-orchestrator:')
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed
}

/** Build a durable [plan review] notice message injected when control returns to Planner. */
export function buildReviewNotice(kind, info = {}) {
  let text = ''
  let summary = ''
  const safePlanSummary = info.planSummary ? sanitizeUntrustedSnippet(info.planSummary, 220) : ''
  const safeDetail = info.detail ? sanitizeUntrustedSnippet(info.detail, 400) : ''
  const verification = info.verification
  const workerVerifications = Array.isArray(info.workerVerifications) ? info.workerVerifications : []
  const workerVerifyLine = workerVerifications.length > 0 && !(verification && verification.command)
    ? `\nWorker verification results: ${workerVerifications.map((w) => {
        const label = w.name || String(w.workerId || '').slice(0, 12) || 'worker'
        const status = w.verifyStatus || 'not-requested'
        const cmdPart = w.verifyCommand ? ` (${sanitizeUntrustedSnippet(w.verifyCommand, 120)})` : ''
        return `${label}: ${status}${cmdPart}`
      }).join('; ')}.`
    : ''
  const verificationLine = workerVerifyLine
    || (verification && verification.command
      ? `\nVerify command evidence: ${verification.status}. Treat only an explicit trusted pass result as success; absence of an error is not proof of success.`
      : (verification && verification.status === 'criteria-only'
        ? '\nVerify command evidence: criteria-only (no executable shell command ran; independently verify acceptance criteria on actual artifacts).'
        : (verification && verification.status === 'not-requested' ? '\nVerify command evidence: not requested.' : '')))
  const eff = info.efficiency
  const auditLine = eff && eff.steps > 0
    ? `\nExecution audit: ${eff.steps} step(s), ${eff.avgToolsPerStep} tools/step${eff.hottestFile && eff.hottestFile.edits >= 5 ? `, hottest file ${eff.hottestFile.path} (${eff.hottestFile.edits}× edits)` : ''}${eff.thrashing ? ` — THRASHING WARNING: ${eff.signals.join('; ')}` : ''}.`
    : ''
  const modifiedList = Array.isArray(info.modifiedFiles) && info.modifiedFiles.length > 0
    ? `\nModified files (${info.modifiedFiles.length}): ${info.modifiedFiles.slice(0, 12).join(', ')}${info.modifiedFiles.length > 12 ? ', ...' : ''}`
    : ''
  const oobList = Array.isArray(info.outOfBoundsFiles) && info.outOfBoundsFiles.length > 0
    ? `\nOut-of-bounds edits outside targetFiles (${info.outOfBoundsFiles.length}): ${info.outOfBoundsFiles.slice(0, 8).join(', ')} — inspect carefully.`
    : ''
  const missedList = Array.isArray(info.missedTargetFiles) && info.missedTargetFiles.length > 0
    ? `\nUnmodified targetFiles (${info.missedTargetFiles.length}): ${info.missedTargetFiles.slice(0, 8).join(', ')} — verify whether intentionally skipped or missed.`
    : ''
  const testAlertList = Array.isArray(info.touchedTestFiles) && info.touchedTestFiles.length > 0
    ? `\nTEST INTEGRITY ALERT — modified test files (${info.touchedTestFiles.length}): ${info.touchedTestFiles.slice(0, 8).join(', ')} — inspect diff carefully to ensure assertions were not weakened, skipped, or bypassed.`
    : ''

  const admitted = Array.isArray(info.admittedTools) ? info.admittedTools : null
  const useContractTool = admitted ? admitted.includes(CONTRACT_TOOL_NAME) : false
  const useHandoffTool = admitted ? admitted.includes(HANDOFF_TOOL) : !useContractTool
  const dispatchHint = useContractTool
    ? `call \`${CONTRACT_TOOL_NAME}({ action: "submit", ... })\``
    : (useHandoffTool ? `call ${HANDOFF_TOOL}` : 'answer directly')

  if (kind === 'scheduled_checkpoint') {
    const steps = info.steps ?? 0
    const planLabel = safePlanSummary ? ` (<<<${safePlanSummary}>>>)` : ''
    summary = `Scheduled plan review after ${steps} executor step(s)`
    text = `[orchestrator: phase -> planning] [plan review] Checkpoint after ${steps} executor step(s)${planLabel}. Inspect observed outputs in the conversation. Do not call compress/todo_write or re-run passing tests. Reply in 2-4 lines if complete, or ${dispatchHint} for remaining work only.${auditLine}${verificationLine}`
  } else if (kind === 'efficiency_checkpoint') {
    const steps = info.steps ?? 0
    const planLabel = safePlanSummary ? ` (<<<${safePlanSummary}>>>)` : ''
    summary = `Efficiency checkpoint after ${steps} executor step(s)`
    const remainingHint = useContractTool
      ? `\`${CONTRACT_TOOL_NAME}({ action: "submit", ... })\``
      : `\`${HANDOFF_TOOL}({ mode: "self", ... })\``
    text = `[orchestrator: phase -> planning] [plan review] Efficiency checkpoint triggered after ${steps} executor step(s)${planLabel}. Inspect actual workspace changes (\`git diff --stat\` / key files) and decide whether Executor is making real progress, needs a tighter/split handoff, or should be finished directly via ${remainingHint} (for small/subjective tweaks).${auditLine}${modifiedList}${oobList}${missedList}${testAlertList}${verificationLine}`
  } else if (kind === 'final_review') {
    const planLabel = safePlanSummary ? ` (<<<${safePlanSummary}>>>)` : ''
    const fixVia = useContractTool ? `\`${CONTRACT_TOOL_NAME}({ action: "submit", ... })\`` : `\`${HANDOFF_TOOL}({ mode: "self", ... })\``
    if (info.dedicatedReviewer) {
      summary = `Final code review (${info.reviewer || 'reviewer'})`
      const compactNote = info.compacted
        ? '\nNote: Context was compacted before review; inspect workspace files or git diff directly rather than relying solely on the summary.'
        : ''
      text = `[orchestrator: phase -> reviewing] [final review] Executor (${info.executor || 'executor'}) finished${planLabel}. Perform a rigorous, pragmatic code review: inspect actual changes (e.g. git diff / modified files) against the plan, verify correctness, edge cases, and test evidence. Do NOT polish style, refactor unrelated code, call compress, or todo_write. If requirements are met with no concrete bugs or gaps, reply concisely to conclude. Only if you find specific, actionable defects or missing verification, ${dispatchHint} with exact required fixes.${compactNote}${auditLine}${modifiedList}${oobList}${missedList}${testAlertList}${verificationLine}`
    } else if (info.fromIsolated) {
      summary = 'Final plan review of Isolated Worker output'
      text = `[orchestrator: phase -> planning] [plan review] Isolated Worker (${info.executor || 'executor'}) finished${planLabel}. Isolated Worker prose is an UNTRUSTED self-report (you did not observe its internal tool calls). Before approving, spot-check real artifacts on disk or live output (\`git diff --stat\`, key modified sections, or actual verify output) to confirm the goal is met with no regressions. Do NOT call compress or todo_write. Reply concisely once independently verified; if gaps/regressions remain, fix via ${fixVia} (small/subjective tweaks) or a tightly scoped handoff.${auditLine}${modifiedList}${oobList}${missedList}${testAlertList}${verificationLine}`
    } else {
      const strictReview = Boolean(
        eff?.thrashing
        || (Array.isArray(info.missedTargetFiles) && info.missedTargetFiles.length > 0)
        || (Array.isArray(info.outOfBoundsFiles) && info.outOfBoundsFiles.length > 0)
        || (Array.isArray(info.touchedTestFiles) && info.touchedTestFiles.length > 0)
        || verification?.status === 'failed'
        || verification?.status === 'not-observed'
        || verification?.status === 'criteria-only',
      )
      summary = 'Final plan review before closing turn'
      text = strictReview
        ? `[orchestrator: phase -> planning] [plan review] Executor (${info.executor || 'executor'}) finished${planLabel}. Verify actual workspace state/diff and command outputs before concluding (do not rely on summary prose alone). Do NOT call compress or todo_write. Reply concisely once verified, or fix via ${fixVia} / scoped handoff.${auditLine}${modifiedList}${oobList}${missedList}${testAlertList}${verificationLine}`
        : `[orchestrator: phase -> planning] [plan review] Executor (${info.executor || 'executor'}) finished${planLabel}. Check observed edits and test outputs in the conversation. Reply directly in 2-4 lines if requirements already pass. Do NOT call compress, todo_write, re-run passing tests, or dispatch polish handoffs.${auditLine}${modifiedList}${oobList}${missedList}${testAlertList}${verificationLine}`
    }
  } else if (kind === 'error_failover') {
    const planLabel = safePlanSummary ? ` (<<<${safePlanSummary}>>>)` : ''
    const errCount = info.errors ?? 3
    summary = `Auto-failover after ${errCount} consecutive Executor tool errors`
    text = `[orchestrator: phase -> planning] [plan review] Auto-failover triggered after ${errCount} consecutive tool errors on ${info.executor || 'executor'}${planLabel}.${safeDetail ? ` Untrusted tool output: <<<${safeDetail}>>>.` : ''} Diagnose the root cause and either revise the plan and ${dispatchHint}, or explain the blocker directly.`
  } else if (kind === 'direct_failover') {
    const errCount = info.errors ?? 3
    if (info.trigger === 'repeated_failure_loop') {
      summary = `Auto-escalated from Direct Executor after repeated failures on ${info.signature || 'tool'} (${errCount} failures)`
      text = `[orchestrator: phase -> planning] [plan review] Auto-escalated from Direct Executor (${info.executor || 'executor'}) after repeated failures on \`${info.signature || 'tool'}\` (${errCount} failures).${safeDetail ? ` Untrusted tool output: <<<${safeDetail}>>>.` : ''} Diagnose the root cause, decide the fix plan, and ${dispatchHint} or explain the blocker directly.`
    } else {
      summary = `Auto-escalated from Direct Executor after ${errCount} consecutive tool errors`
      text = `[orchestrator: phase -> planning] [plan review] Auto-escalated from Direct Executor (${info.executor || 'executor'}) after ${errCount} consecutive tool errors.${safeDetail ? ` Untrusted tool output: <<<${safeDetail}>>>.` : ''} Diagnose the root cause, decide the fix plan, and ${dispatchHint} or explain the blocker directly.`
    }
  } else if (kind === 'user_interrupt') {
    summary = 'User input interrupted execution; returned to Planner'
    const snap = info.interruptSnapshot && typeof info.interruptSnapshot === 'object' ? info.interruptSnapshot : null
    const snapLines = []
    if (snap?.contract) {
      snapLines.push(`Interrupted contract: taskId=${snap.contract.taskId} contractRev=${snap.contract.contractRev} workRev=${snap.contract.workRev} owner=${snap.contract.owner}`)
    }
    if (Array.isArray(snap?.modifiedFiles) && snap.modifiedFiles.length > 0) {
      snapLines.push(`Modified files (${snap.modifiedFiles.length}): ${snap.modifiedFiles.slice(0, 12).join(', ')}`)
    }
    if (Array.isArray(snap?.checks) && snap.checks.length > 0) {
      snapLines.push(`Check status: ${snap.checks.map((c) => `${c.id}:${c.status}${c.reason ? `(${c.reason})` : ''}`).join(', ')}`)
    } else if (snap?.verification?.status) {
      snapLines.push(`Previous verification: ${snap.verification.status}`)
    }
    if (snap?.pendingActionId) snapLines.push(`Pending action: ${snap.pendingActionId}`)
    if (snap?.inFlightCalls > 0) snapLines.push(`In-flight calls at interrupt: ${snap.inFlightCalls}`)
    if (snap?.newUserInput) snapLines.push(`New user constraint: <<<${sanitizeUntrustedSnippet(snap.newUserInput, 220)}>>>`)
    if (snapLines.length > 0) {
      snapLines.push('Prior verification does NOT automatically validate the new user requirement. Write tools remain locked in Planning.')
    }
    const snapText = snapLines.length > 0 ? `\n${snapLines.join('\n')}` : ''
    text = `[orchestrator: phase -> planning] [plan review] New user input arrived during Execution. Re-evaluate and either answer directly or ${dispatchHint} with a concise updated plan.${snapText}`
  } else if (kind === 'error_task_switch') {
    summary = 'Previous task paused after upstream error; new user request'
    const snap = info.interruptSnapshot && typeof info.interruptSnapshot === 'object' ? info.interruptSnapshot : null
    const snapLines = []
    if (snap?.contract) {
      snapLines.push(`Paused contract: taskId=${snap.contract.taskId} contractRev=${snap.contract.contractRev} workRev=${snap.contract.workRev} owner=${snap.contract.owner}`)
    }
    if (Array.isArray(snap?.modifiedFiles) && snap.modifiedFiles.length > 0) {
      snapLines.push(`Previous modified files (${snap.modifiedFiles.length}): ${snap.modifiedFiles.slice(0, 12).join(', ')}`)
    }
    if (snap?.pendingActionId) snapLines.push(`Previous pending action: ${snap.pendingActionId}`)
    if (snap?.newUserInput) snapLines.push(`New user request: <<<${sanitizeUntrustedSnippet(snap.newUserInput, 220)}>>>`)
    const snapText = snapLines.length > 0 ? `\n${snapLines.join('\n')}` : ''
    text = `[orchestrator: phase -> planning] [plan review] [orchestrator: previous task paused after upstream error — new user request] The previous task was paused after an upstream model error without replaying any writes. Do NOT inherit or settle the previous task's plan/evidence. Handle the new user request cleanly (answer directly or ${dispatchHint} with a fresh plan).${snapText}`
  } else {
    summary = 'Returned to Planner for review'
    text = `[orchestrator: phase -> planning] [plan review] Control returned to Planner (${safeDetail || 'manual handback'}). Review progress and decide the next step.`
  }

  return freezeDeep({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-orchestrator',
      form: 'notice',
      summary,
    },
  })
}

function isMutatingTool(toolName, toolMeta = null) {
  if (toolMeta && toolMeta.destructive === true) return true
  if (toolMeta && toolMeta.readOnly === true) return false
  return MUTATING_TOOLS.has(toolName) || MUTATING_TOOL_NAME_RE.test(String(toolName || ''))
}

const CUA_OR_CODE_TOOL_RE = /^(?:cua(?:_|$)|computer[_-]?use|run_code$)/i

function isShellTool(toolName) {
  return SHELL_TOOLS.has(toolName) || SHELL_TOOL_NAME_RE.test(String(toolName || ''))
}

/**
 * Determine whether a tool should be hidden from the visible tool catalog and prompt
 * assembly in ordinary read-only Planning / Final Review phases.
 * Never hides read-only inspection tools, HANDOFF_TOOL, or CONTRACT_TOOL_NAME.
 */
export function isToolHiddenInReadOnlyPhase(toolName, phase, effective, { plannerSelfExecuting = false } = {}) {
  if (!effective?.enabled || !effective?.hideDisallowedToolsInPlan || !effective?.enforceReadOnlyInPlan) {
    return false
  }
  const name = String(toolName || '').trim()
  if (!name || name === HANDOFF_TOOL || name === CONTRACT_TOOL_NAME) return false
  if (phase === 'planning' && plannerSelfExecuting) {
    return Boolean(effective.blockShellInPlan) && isShellTool(name)
  }
  const inReadOnlyPhase = phase === 'planning' || phase === 'reviewing'
  if (!inReadOnlyPhase) return false
  if (name === HANDBACK_TOOL) return true
  if (MUTATING_TOOLS.has(name) || MUTATING_TOOL_NAME_RE.test(name)) return true
  if (REVIEW_BLOCKED_TOOLS.has(name)) return true
  if (CUA_OR_CODE_TOOL_RE.test(name)) return true
  if (Boolean(effective.blockShellInPlan) && isShellTool(name)) return true
  return false
}

/** Check tool guard policy for the current Orchestrator phase. */
export function checkToolGuard(toolName, sessionState, effective, activeReviewKind = null, toolArgs = null, toolMeta = null, options = null) {
  if (toolName === CONTRACT_TOOL_NAME && (!effective?.enabled || !options?.contractActive)) {
    return {
      reason: `Tool "${CONTRACT_TOOL_NAME}" is only available when contractMode is "on" on an eligible active session.`,
    }
  }
  if (!effective?.enabled) return undefined
  if (sessionState.phase === 'direct') return undefined

  const isPlanning = sessionState.phase === 'planning'
  const isReviewing = sessionState.phase === 'reviewing'
  const plannerSelfExecuting = Boolean(isPlanning && options?.plannerSelfExecuting === true)
  if (isPlanning || isReviewing) {
    const contractHint = options?.contractActive ? 'Follow the current contract role. Use only its authorized actions.' : ''
    if (isPlanning && toolName === 'compress') {
      return {
        reason: contractHint
          ? `Tool "compress" is blocked during Planning phase. ${contractHint}`
          : `Tool "compress" is blocked during Planning phase because it wastes high-tier Planner latency/tokens and breaks KV cache right before handoff. Call ${HANDOFF_TOOL} directly and leave context compression to the Executor (${formatRoute(effective.executor)}).`,
      }
    }
    if (isPlanning && toolName === 'wait_agent' && Number(options?.activeWorkerCount || 0) > 0 && !options?.hasUnmanagedSubagent) {
      return {
        reason: 'Tool "wait_agent" is blocked while Orchestrator isolated Worker(s) are running — DSH delivers completion notices automatically when you end your turn. Stop calling tools and end your turn now with a brief status line so you do not burn frontier polling steps.',
      }
    }
    if ((isReviewing || activeReviewKind === 'final_review' || activeReviewKind === 'scheduled_checkpoint' || activeReviewKind === 'efficiency_checkpoint') && REVIEW_BLOCKED_TOOLS.has(toolName)) {
      return {
        reason: `Tool "${toolName}" is blocked during ${isReviewing ? 'Final Review' : 'Plan Review'} to preserve KV cache and latency. ${contractHint || 'Verify the Executor outputs already in the conversation and reply directly or hand off remaining work.'}`,
      }
    }
    if (toolName === HANDBACK_TOOL) {
      return {
        reason: contractHint
          ? `Legacy "${HANDBACK_TOOL}" is disabled while contractMode is active. ${contractHint}`
          : isReviewing
            ? `${HANDBACK_TOOL} is only available during Execution phase. During Final Review, conclude directly if clean or call ${HANDOFF_TOOL} for fixes.`
            : `${HANDBACK_TOOL} is only available during Execution phase. You are currently in Planning phase; call ${HANDOFF_TOOL} to hand off to the Executor.`,
      }
    }
    if (effective.blockShellInPlan && isShellTool(toolName)) {
      return {
        reason: `Shell tool "${toolName}" is blocked during ${isReviewing ? 'Final Review' : 'Planning phase'} by orchestrator policy.`,
      }
    }
    if (options?.contractActive && toolName === HANDOFF_TOOL) {
      return {
        reason: `Legacy "${HANDOFF_TOOL}" is disabled while contractMode is active. Use "${CONTRACT_TOOL_NAME}" instead.`,
      }
    }
    if (plannerSelfExecuting) {
      if (options?.contractWriteLocked && (isMutatingTool(toolName, toolMeta) || (isShellTool(toolName) && detectMutatingShellCommand(extractShellCommand(toolArgs) || '', { shell: toolName }).mutating))) {
        return {
          reason: 'Writes are locked while contract escalation/freeze is in progress. Await Planner revision or conclude.',
        }
      }
      if (options?.contractBeforeChecksPending && (isMutatingTool(toolName, toolMeta) || (isShellTool(toolName) && detectMutatingShellCommand(extractShellCommand(toolArgs) || '', { shell: toolName }).mutating))) {
        return {
          reason: 'Mutating tools are blocked until required `before` baseline check(s) pass.',
        }
      }
      return undefined
    }
    if (effective.enforceReadOnlyInPlan && isMutatingTool(toolName, toolMeta)) {
      return {
        reason: `Tool "${toolName}" is blocked during ${isReviewing ? 'Final Review' : 'Planning phase'} (read-only mode). ${contractHint || `Call ${HANDOFF_TOOL} so the Executor (${formatRoute(effective.executor)}) applies edits (or use mode: "self" for subjective/tiny <=5-file tweaks).`}`,
      }
    }
    if (effective.enforceReadOnlyInPlan && isShellTool(toolName)) {
      const { command: cmd, unparseable } = extractShellCommandInfo(toolArgs)
      if (unparseable || (!cmd.trim() && toolArgs && typeof toolArgs === 'object' && Object.keys(toolArgs).length > 0)) {
        return {
          reason: `Shell command blocked during ${isReviewing ? 'Final Review' : 'Planning phase'} (unrecognized shell argument shape).`,
        }
      }
      const det = detectMutatingShellCommand(cmd, { shell: toolName === 'pwsh' ? 'pwsh' : toolName })
      if (det.mutating) {
        const allowFinalVerify = Boolean(
          (isReviewing || activeReviewKind === 'final_review')
          && options?.verifyCommand
          && matchVerifyCommand(cmd, options.verifyCommand, extractVerifySubcommands(options.verifyCommand)).matched
          && isSafeFinalVerifyCommand(cmd),
        )
        if (allowFinalVerify) {
          if (typeof options?.onVerifyPassThrough === 'function') {
            options.onVerifyPassThrough(cmd, det.pattern || '')
          }
          return undefined
        }
        return {
          reason: `Shell command blocked during ${isReviewing ? 'Final Review' : 'Planning phase'} (read-only mode: ${det.pattern}). ${contractHint || `Call ${HANDOFF_TOOL} so the Executor (${formatRoute(effective.executor)}) carries it out.`}`,
        }
      }
    }
  } else if (sessionState.phase === 'executing') {
    const contractHint = options?.contractExecutionActive
      ? 'Deliver the result and stop. Use escalate only for a blocker, replan trigger or before out-of-bounds edits.'
      : ''
    if (toolName === HANDBACK_TOOL && options?.contractExecutionActive) {
      return {
        reason: `Legacy "${HANDBACK_TOOL}" is disabled while an active contract governs execution. ${contractHint}`,
      }
    }
    if (toolName === HANDOFF_TOOL) {
      return {
        reason: `Already in Execution phase. ${contractHint || `Carry out the plan, or call ${HANDBACK_TOOL} if re-planning is required.`}`,
      }
    }
    if (options?.contractWriteLocked && (isMutatingTool(toolName, toolMeta) || (isShellTool(toolName) && detectMutatingShellCommand(extractShellCommand(toolArgs) || '', { shell: toolName }).mutating))) {
      return {
        reason: 'Writes are locked while contract escalation/freeze is in progress. Await Planner revision or conclude.',
      }
    }
    if (options?.contractBeforeChecksPending && !options?.contractBeforeCheckAllowed && (isMutatingTool(toolName, toolMeta) || (isShellTool(toolName) && detectMutatingShellCommand(extractShellCommand(toolArgs) || '', { shell: toolName }).mutating))) {
      return {
        reason: 'Mutating tools are blocked until required `before` baseline check(s) pass.',
      }
    }
    if (toolName === 'wait_agent' && !options?.hasActiveSubagent) {
      return {
        reason: `Tool "wait_agent" is blocked in inline Execution phase because no background Worker is running. ${contractHint || `YOU are now the Executor (${formatRoute(effective.executor)}) in this session — start editing and verifying directly (or call ${HANDBACK_TOOL} if blocked).`}`,
      }
    }
  }

  return undefined
}
