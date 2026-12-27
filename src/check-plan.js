// Deliberately narrow: one local, foreground npm test running plain Jest.
// A plan is data, not a shell rewrite hook or a general-purpose sandbox.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, opendirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { detectRequestedArtifacts, externalTempDir, IsolationRootError, planIsolatedCheckCommand } from './artifact-isolation.js'
import { isContractExecutionModeSupported } from './contract.js'
import { validateContractVerifyCommand } from './protocol.js'

const hash = data => createHash('sha256').update(data).digest('hex')
const optionalStat = path => lstatSync(path, { throwIfNoEntry: false })
const otherConfigs = ['.npmrc', ...['js', 'cjs', 'mjs', 'json', 'ts', 'cts'].map(ext => `jest.config.${ext}`)]

function identity(path, privateOutput = false) {
  const st = lstatSync(path, { bigint: true })
  if (!st.isDirectory() || realpathSync(path) !== path) throw Error('directory identity unknown')
  if (privateOutput && process.getuid && ((st.mode & 0o777n) !== 0o700n || st.uid !== BigInt(process.getuid()))) throw new IsolationRootError()
  return `${st.dev}:${st.ino}`
}

function packageInput(cwd) {
  const file = join(cwd, 'package.json')
  const st = lstatSync(file)
  if (!st.isFile() || st.size > 256 * 1024) throw Error('unsupported package manifest')
  const bytes = readFileSync(file)
  return { pkg: JSON.parse(bytes.toString('utf8')), digest: hash(bytes) }
}

function checkRunner(pkg, cwd) {
  const { scripts, jest = {} } = pkg
  const tokens = scripts.test.trim().split(/[ \t]+/)
  if (tokens[0] !== 'jest' || !tokens.includes('--coverage') ||
      !tokens.slice(1).every(t => ['--runInBand', '--coverage'].includes(t)) ||
      scripts.pretest != null || scripts.posttest != null || pkg.workspaces != null ||
      otherConfigs.some(name => optionalStat(join(cwd, name))) ||
      Object.keys(jest).some(k => !['coverageThreshold', 'coverageReporters', 'testEnvironment'].includes(k)) ||
      (jest.testEnvironment && jest.testEnvironment !== 'node') ||
      (jest.coverageReporters && !jest.coverageReporters.every(r => ['text', 'text-summary', 'json', 'json-summary', 'lcov'].includes(r)))) {
    throw Error('unsupported Jest script, hook or configuration')
  }
}

function occupied(path) {
  const dir = opendirSync(path)
  try { return !!dir.readSync() } finally { dir.closeSync() }
}

// Join only the specified parts of a command constraint. A label may
// end in a colon or dash, but not a sentence break or intervening prose.
const adjacent = (...parts) => new RegExp(parts.map(part => part.source).join(/[ :,、–—()\[\]「」『』【】*-]*/.source))
// Read an English postmodifier the same way with or without a separator.
// "Exactly" can introduce the whole literal form ("exactly as given").
// Alone it needs a clause boundary: "exactly one report" is not a command limit.
const commandObject = /\b(?:npm test|command(?: line)?)\b/
const fixedForm = /(?:must (?:stay|remain|be) )?(?:exactly )?(?:verbatim|as[- ](?:is|written|given|provided))\b/
const singleModifier = /(?:must (?:stay|remain|be) )?(?:(?:exactly )?(?:unchanged|unmodified|unaltered)|exactly)\b/
const modifierEnd = /(?= *[.,!?;:。，！？；、)\]]| *$| (?:and|or|then|without|before|after|to|for|with|in|as|please)\b)/

// In Chinese an unseparated suffix can continue immediately into the next
// word. After a label, do not mistake a restriction on another object for it.
function predicate(object, condition) {
  const plain = object.source + ' *' + condition.source
  const punctuated = adjacent(object, condition).source + /(?= *[.,!?;:。，！？；、]| *$)/.source
  return new RegExp(`${plain}|${punctuated}`)
}
const forbid = /(?:不(?:得|可|要|许|能|允许)?|禁止|严禁|勿)/
const append = /(?:再|额外|另外|自行|擅自)? *(?:添加|附加|追加|增加|加上?|传入|带上?|附带)/
const args = /(?:任何|额外|新的?|的|其他|其它|\s){0,5}(?:命令行)?(?:参数|选项|标志|flags?|args?)/

// Match command/argument constraints in the original request, not a generic
// "only" or "unchanged" about a report, source file or coverage threshold.
const literalCommandRules = [
  adjacent(/\b(?:exactly|only run|run only|only use|use only|verbatim)\b/, /(?:the command[ :]+)?npm test\b/),
  adjacent(commandObject, fixedForm),
  new RegExp(adjacent(commandObject, singleModifier).source + modifierEnd.source),
  adjacent(commandObject, /(?:must not|cannot|can't) be (?:changed|altered|modified|rewritten)\b/),
  adjacent(/\b(?:(?:do not|don't|never|must not|cannot|can't) (?:change|alter|modify|edit|rewrite|replace|adjust)|without (?:changing|modifying|altering)|no changes? to)\b/,
    /(?:the |this |my |any )?(?:original )?(?:test |shell )?(?:command|cmd|npm test|flags|arguments)\b/),
  adjacent(/\b(?:(?:do not|don't|never|must not|cannot|can't) (?:add|append|pass|supply|include|use)|no|without (?:adding|passing|appending)|without)\b/,
    /(?:any )?(?:extra |additional |added |new |more )?(?:command[- ]line )?(?:arguments?|args?|flags?|options?|parameters?)\b/),
  adjacent(/(?:原样|原封不动|逐字)地? *(?:执行|运行|使用)?/, /(?:(?:原|测试|这条)?命令|npm test\b)/),
  adjacent(/(?:仅|只(?:能|许|可)?) *(?:执行|运行|使用)/, /npm test\b/),
  predicate(/(?:npm test|命令|指令)/, /(?:必须|要|需)?(?:(?:保持|按)?(?:原样|不变|原封不动)|不(?:得|许|能|可|要)(?:改|修改|更改|变更))/),
  adjacent(forbid, /(?:再|擅自|自行|随意)?(?:改[动写变]?|更改|修改|替换|调整|变更)/,
    /(?:原始?|这条|该|测试|执行|运行|的|\s){0,5}(?:命令|指令|npm test|参数)/),
  adjacent(forbid, append, args),
  adjacent(forbid, /给/, /npm test/, append, args),
  adjacent(forbid, /在/, /(?:npm test|(?:原|测试)?命令)/, /(?:之?后|后面)/, append, args),
]

export function requiresLiteralCommand(userText, originalCommand = '') {
  const text = String(userText || '').normalize('NFKC').toLowerCase()
    .replace(/[‘’]/g, "'").replace(/[`"“”]|(?<!\w)'|'(?!\w)/g, '').replace(/\s+/g, ' ')
  if (literalCommandRules.some(rule => rule.test(text))) return true
  const cmd = String(originalCommand || '').normalize('NFKC').trim().toLowerCase()
  if (cmd && cmd !== 'npm test') {
    const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(?:verbatim|exactly|as[- ](?:is|written|given|provided)|原样|原封不动|逐字)[^.,;。，；\\n]{0,16}${escaped}|${escaped}[^.,;。，；\\n]{0,16}(?:verbatim|exactly|as[- ](?:is|written|given|provided)|unchanged|unmodified|原样|原封不动|逐字|不变)`).test(text)) {
      return true
    }
  }
  return false
}

export class CommandChangeDenied extends Error {
  constructor() {
    super('Safe testing requires changing the command. Request new user authorization; do not run the original command or a substitute.')
  }
}

// In a covered Jest project a blank single check allows scope review, not a
// shell dispatch. Do not infer its command. Bind must re-open the manifest.
export function needsCheckBinding(contract, workspaceRoot) {
  const [check] = contract.checks
  if (!workspaceRoot || contract.checks.length !== 1 || check.command || check.when !== 'after' || contract.verifyCommand) return false
  if (!optionalStat(join(workspaceRoot, 'package.json'))) return false
  const script = packageInput(workspaceRoot).pkg.scripts?.test || ''
  return /\bjest\b/.test(script) && /(?:^|\s)--coverage\b/.test(script)
}

export function prepareCheckPlan(contract, { userText, workspaceRoot, owner, sessionId, configGen, requireUserApproval, onControlled, platform = process.platform, shell = 'bash' }) {
  const [check] = contract.checks
  if (!workspaceRoot || contract.checks.length !== 1 || contract.verifyCommand || check.when !== 'after' || !check.command) return null
  // Pre-appended npm flags must not turn a literal request into an unplanned
  // check. Leave unrelated and explicitly supplied advanced checks alone.
  if (!/^npm[ \t]+test(?:[ \t]|$)/.test(check.command)) return null
  const literal = requiresLiteralCommand(userText)
  if (!literal && !/^npm[ \t]+test$/.test(check.command)) return null
  const cwd = realpathSync(workspaceRoot)
  if (!optionalStat(join(cwd, 'package.json'))) return null
  const { pkg, digest } = packageInput(cwd)
  if (!/\bjest\b/.test(pkg.scripts?.test || '')) return null
  const oldRoot = join(cwd, 'coverage')
  const existing = optionalStat(oldRoot)
  if (!existing && !/(?:^|\s)--coverage\b/.test(pkg.scripts.test)) return null
  onControlled?.()
  // Every supported plan redirects at least the Jest cache. Even an otherwise
  // safe output scope cannot make that a verbatim invocation.
  if (literal) throw new CommandChangeDenied()
  const oldDir = existing ? identity(oldRoot) : null
  checkRunner(pkg, cwd)
  const requested = detectRequestedArtifacts({ userText })
  const scope = requested.coverageScope
  const [target] = requested.exactCoveragePaths
  const inProject = requested.coverage
  const hasFiles = !!oldDir && occupied(oldRoot)
  // A suggested write target cannot widen the user's project-output scope.
  if ((check.cwd && resolve(cwd, check.cwd) !== cwd) || check.artifact ||
      requested.cache || scope === 'ambiguous' || (inProject && hasFiles) ||
      (scope === 'exact' && (requested.exactCoveragePaths.size !== 1 || !/^coverage\/coverage-(?:final|summary)\.json$/.test(target))) ||
      [...requested.exactCoverageDirs].some(d => d !== 'coverage') ||
      contract.writeTargets.some(raw => {
        const t = raw.replace(/^\.\//, '')
        return t === 'package.json' || (/^coverage(?:\/|$)/i.test(t) &&
          !(scope === 'exact' ? t === target : scope === 'dir' && /^coverage\/?$/.test(t)))
      })) {
    throw Error('incompatible check scope')
  }
  // No shared session output tree: a later conflict is never ours to delete.
  let outputRoot, outputIdentity
  try {
    outputRoot = mkdtempSync(join(externalTempDir(tmpdir(), [cwd]), 'orchestrator-check-'))
    outputIdentity = identity(outputRoot, true)
  } catch (err) { throw new IsolationRootError(err) }
  const result = planIsolatedCheckCommand(check.command, { workdir: cwd, isoRoot: outputRoot, requested, platform, shell })
  if (!result.planned || !result.preservesThreshold || !validateContractVerifyCommand(result.command).ok) {
    throw Error('no validated full-test plan')
  }
  const reporters = result.reporters ?? pkg.jest?.coverageReporters ?? null
  return Object.freeze({
    planId: randomUUID(), taskId: contract.taskId, generation: contract.generation, contractRev: contract.contractRev,
    owner, checkId: check.id, originalCommand: check.command, command: result.command, cwd, outputRoot,
    coverageDirectory: inProject ? oldRoot : join(outputRoot, 'coverage'), cacheDirectory: join(outputRoot, 'jest_cache'),
    coverageScope: scope, reportTarget: target ?? null, reporters: reporters && Object.freeze([...reporters]),
    script: pkg.scripts.test, coverageThreshold: pkg.jest?.coverageThreshold == null ? null : JSON.stringify(pkg.jest.coverageThreshold),
    tests: scope === 'exact' ? 'Full suite with coverage; restrict file reporters only, preserve thresholds.'
      : 'Full suite with coverage; preserve reporters and thresholds (null = none configured).',
    risk: inProject ? `Write only ${target || 'configured reports under coverage/'}; stop on collision. Cache stays outside the project.`
      : hasFiles ? 'Pre-existing workspace coverage files: original command may overwrite them. Preserve all.'
        : 'No project reports authorized. Keep coverage and cache outside the project.',
    approval: requireUserApproval ? 'user' : 'policy', packageSHA256: digest,
    sessionId, configGen, workspaceIdentity: identity(cwd), outputIdentity, oldDir,
    ...(shell && shell !== 'bash' ? { shell } : {}),
  })
}

export function checkPlanDrift(plan, agent, workspaceRoot, workdir, workingDirectory = null) {
  try {
    if (workingDirectory && agent?.session) {
      if (typeof workingDirectory.host === 'function' && workingDirectory.host(agent.session) !== undefined) {
        return 'remote_host'
      }
      if (typeof workingDirectory.get === 'function') {
        const liveCwd = workingDirectory.get(agent.session)
        if (typeof liveCwd === 'string' && liveCwd.trim() && realpathSync(liveCwd) !== plan.cwd) {
          return 'cwd_changed'
        }
      }
    }
    const cwd = agent?.session?.header?.cwd || agent?.cwd || workspaceRoot
    if (agent?.id !== plan.sessionId || realpathSync(cwd) !== plan.cwd || realpathSync(workspaceRoot) !== plan.cwd ||
        identity(plan.cwd) !== plan.workspaceIdentity || (workdir != null && workdir !== '.' && workdir !== plan.cwd)) return 'cwd_changed'
    const input = packageInput(plan.cwd)
    if (input.digest !== plan.packageSHA256) return 'config_changed'
    checkRunner(input.pkg, plan.cwd)
    const root = join(plan.cwd, 'coverage')
    const now = optionalStat(root) ? identity(root) : null
    if (now !== plan.oldDir || identity(plan.outputRoot, true) !== plan.outputIdentity || occupied(plan.outputRoot) ||
        (plan.coverageScope !== 'none' && now && occupied(root))) return 'output_conflict'
    return null
  } catch {
    return 'plan_unconfirmed'
  }
}

export function checkDispatch(plan, exec, rt, effective) {
  const args = exec.arguments
  const c = rt.contract
  if (rt.contractApprovalInvalid || rt.contractWriteLocked || rt.checkDispatch?.callId || !exec.callId ||
      c.taskId !== plan.taskId || c.generation !== plan.generation || c.contractRev !== plan.contractRev ||
      c.owner !== plan.owner || c.checks[0]?.id !== plan.checkId || c.checks[0]?.command !== plan.command ||
      effective.contractMode !== 'on' || !isContractExecutionModeSupported(effective.executionMode) || (rt.configGen || 0) !== plan.configGen ||
      Boolean(effective.requireUserApproval) !== (plan.approval === 'user')) return 'plan_invalid'
  if (exec.host != null || exec.parent != null || exec.name !== (plan.shell || 'bash') || args?.run_in_background ||
      args?.sandbox_permissions || args?.cwd != null || args?.workingDirectory != null) return 'unsupported_dispatch'
  if (args?.command !== plan.command) return 'command_mismatch'
  return checkPlanDrift(plan, exec.agent, rt.workspaceRoot, args.workdir)
}
