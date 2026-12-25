import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import { CONTRACT_TOOL } from './contract.js'

export const NATIVE_FILE_TOOLS = Object.freeze(['read', 'glob', 'grep', 'write'])
export const CREATE_ONLY_TOOLS = Object.freeze([...NATIVE_FILE_TOOLS, CONTRACT_TOOL])
const writeKeys = new Set(['file_path', 'content', 'sandbox_permissions', 'justification'])
const reason = 'Create-only host: only local reads, contract actions and exclusive write to the configured target are permitted.'

// Lexical checks only. The native resolver supplies physical identity; the
// native provider, not a racy existence check here, owns exclusive creation.
function canonical(path) {
  return typeof path === 'string' && path.isWellFormed() && path === path.trim()
    && !/[\x00-\x1f\x7f]/.test(path) && isAbsolute(path) && resolve(path) === path
    && (sep === '/' ? !path.includes('\\') : /^[a-z]:\\[^:]*$/i.test(path))
}

// One trusted native composition, not a sandbox for arbitrary host plugins.
// Never ask for or issue a grant here: dsh-tool-fs resolves the standing mode
// and owns the one-shot request. An equal or narrower mode would NOT prompt.
function acceptsWrite(ctx, exec, confined) {
  const { definition, arguments: args, agent } = exec
  const fields = definition.parameters?.properties
  if (definition.host !== 'bound' || definition.guidance?.order !== 'TOOL_WRITE'
      || fields?.file_path?.type !== 'string' || fields.content?.type !== 'string'
      || typeof args.content !== 'string' || Object.keys(args).some(key => !writeKeys.has(key))) return false
  const request = 'sandbox_permissions' in args || 'justification' in args
  const fs = ctx.get('fs')
  if (!fs) return false
  if (!confined) return !request && fs.sandboxMode === undefined && !fields.sandbox_permissions && !ctx.get('sandboxPolicy')
  if (fs.sandboxMode === undefined || ctx.get('sandboxPolicy')?.resolve({ session: agent.session })?.mode !== 'read-only'
      || typeof ctx.get('approval')?.request !== 'function' || fields.sandbox_permissions?.type !== 'string'
      || !Array.isArray(fields.sandbox_permissions.enum) || !fields.sandbox_permissions.enum.includes('workspace-write')
      || fields.justification?.type !== 'string') return false
  // An ordinary call still receives the native read-only denial and retry hint.
  if (!request) return true
  return args.sandbox_permissions === 'workspace-write' && typeof args.justification === 'string' && !!args.justification.trim()
}

export function bindCreateOnly(ctx, controller, target, strict) {
  if (!canonical(target) || !basename(target) || basename(target).trim() !== basename(target)) {
    throw new TypeError('createOnlyTarget must be a canonical local absolute file path')
  }
  controller.contractRuntime.disableCheckShell()
  const pending = new WeakMap()
  let confined = ctx.get('fs')?.sandboxMode !== undefined || !!ctx.get('sandboxPolicy')

  function localCall(exec) {
    const { agent, name, definition, arguments: args } = exec
    if (!CREATE_ONLY_TOOLS.includes(name) || !definition || definition.name !== name || definition.origin !== undefined
        || definition.resolveHost !== undefined || exec.host !== undefined || exec.parent !== undefined
        || !exec.callId || exec.rootCallId !== exec.callId || exec.signal?.aborted || !args || typeof args !== 'object' || Array.isArray(args)
        || !agent?.id || agent.session?.id !== agent.id || controller.isSubagentSession(agent)
        || ctx.agents.get(agent.id) !== agent || ctx.tools.get(name, agent) !== definition) return null
    const directory = ctx.get('workingDirectory')
    if (!directory || directory.host(agent.session) !== undefined) return null
    const cwd = directory.get(agent.session)
    if (!canonical(cwd)) return null
    if (name !== 'write') return 'sandbox_permissions' in args || 'justification' in args ? null : cwd
    if (args.file_path !== target && !(args.file_path === basename(target) && cwd === dirname(target))) return null
    // Once a sandbox is present, loss of a service must never opt us out.
    confined ||= ctx.get('fs')?.sandboxMode !== undefined || !!ctx.get('sandboxPolicy') || !!definition.parameters?.properties?.sandbox_permissions
    return acceptsWrite(ctx, exec, confined) ? cwd : null
  }

  // Observation policy is a terminal listener. Wrap it, propagating any veto
  // and refusing a replaceIfVersion even if that file happens to disappear.
  function deny(owner) {
    strict.stop(owner)
    throw new Error(reason)
  }
  const first = { global: true, prepend: true }
  const denyMutation = (_file, exec) => deny(strict.ownerOf(exec))
  ctx.on('fs/edit-intent', denyMutation, first)
  ctx.on('fs/delete-intent', denyMutation, first)
  ctx.on('fs/write-intent', async (file, exec, next) => {
    const call = pending.get(exec)
    pending.delete(exec)
    if (!call) deny(strict.ownerOf(exec))
    const current = () => strict.ownerOf(exec) === call.owner
    const check = () => {
      if (!current()) throw new Error(reason)
      try {
        if (exec.name === 'write' && call.args === exec.arguments
            && call.agent === exec.agent && call.definition === exec.definition && file?.targetKey === target
            && file.displayPath === target && localCall(exec) === call.cwd && controller.checkGuard(exec) === undefined
            && current()) return
      } catch { /* unable to revalidate */ }
      deny(current() ? call.owner : null)
    }
    check()
    // Only the intent policy is inside this boundary. Native approval precedes
    // it and a provider's exclusive-create collision happens after it returns.
    let intent
    try { intent = await next() } catch (error) {
      if (current()) strict.stop(call.owner)
      throw error
    }
    if (intent !== undefined && intent?.kind !== 'createIfAbsent') deny(current() ? call.owner : null)
    check()
    return { kind: 'createIfAbsent' }
  }, first)
  ctx.on('tools/result', exec => { pending.delete(exec) }, { global: true })

  // This synchronous guard runs after the pipeline's pre-execute approval.
  // Correlate the actual execution object, not a model-supplied path or id.
  return exec => {
    const owner = strict.ownerOf(exec)
    if (!owner) return { reason }
    let cwd, refusal
    try {
      cwd = localCall(exec)
      if (cwd) refusal = controller.checkGuard(exec)
    } catch { cwd = null }
    if (strict.ownerOf(exec) !== owner) return refusal ?? { reason }
    if (!cwd || refusal !== undefined) {
      strict.stop(owner)
      return refusal ?? { reason }
    }
    if (exec.name === 'write') pending.set(exec, { owner, cwd, agent: exec.agent, args: exec.arguments, definition: exec.definition })
  }
}
