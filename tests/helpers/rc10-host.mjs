import { dirname, resolve } from 'node:path'
import { CONTRACT_TOOL } from '../../src/contract.js'
import { wireOrchestratorHost } from '../../src/host-wiring.js'
import { checkToolGuard } from '../../src/protocol.js'

export const target = resolve('/memory/notice.txt') // Lexical only; no file or adapter I/O.
const defineTool = def => ({ ...def, parameters: { type: 'object', additionalProperties: false, properties: def.parameters } })
const native = (name, ...keys) => defineTool({ name, description: name, host: 'bound',
  guidance: { order: `TOOL_${name.toUpperCase()}` },
  parameters: Object.fromEntries(keys.map(key => [key, { type: 'string', required: true }])) })

// A restriction narrows inherited definitions, never same-layer providers.
// Its allow list must be valid even when there is no Agent scope.
function layer(local, parent) {
  const providers = new Set()
  let inherited = () => true
  return {
    include(provider) { providers.add(provider); return () => providers.delete(provider) },
    getAll(scope) {
      const base = parent ? parent.getAll(scope).filter(d => inherited(d.name)) : []
      const defs = [...base, ...[...providers].flatMap(p => p.getAll(scope)), ...local]
      return [...new Map(defs.map(d => [d.name, d])).values()]
    },
    get(name, scope) {
      const override = local.findLast(d => d.name === name)
      if (override) return override
      for (const p of [...providers].reverse()) {
        const def = p.get ? p.get(name, scope) : p.getAll(scope).find(d => d.name === name)
        if (def) return def
      }
      if (inherited(name)) return parent?.get(name, scope)
    },
    restrict({ allow, deny }) {
      for (const list of [allow, deny]) {
        if (list === undefined) continue
        if (!Array.isArray(list) || list.some(name => typeof name !== 'string')) throw new TypeError('Expected tool names')
        if (list.includes('run_code')) throw new Error('Reserved tool: run_code')
      }
      const names = new Set(parent.getAll().map(d => d.name))
      for (const name of allow ?? []) if (!names.has(name)) throw new Error(`Not an inherited tool: ${name}`)
      const previous = inherited
      const allowed = allow === undefined ? null : new Set(allow), denied = new Set(deny)
      inherited = name => previous(name) && (!allowed || allowed.has(name)) && !denied.has(name)
      return () => { inherited = previous }
    },
  }
}

export function rc10Host({ strict = true, phase = 'executing', maxHostModelAttempts, inherited = [], missing, getContractToolRole,
  registered = true, firstTurn = 1, id = 'rc10-root', destination = target, controller: real, store, contracts } = {}) {
  const hooks = [], cancels = [], starts = [], admissions = [], continuations = []
  const marked = new WeakSet(), streams = []
  const on = scope => (name, fn, { global, prepend } = {}) => {
    const hook = { scope, name, fn, global }
    if (prepend) hooks.unshift(hook)
    else hooks.push(hook)
    return () => { if (hooks.includes(hook)) hooks.splice(hooks.indexOf(hook), 1) }
  }
  const listeners = (scope, name) => hooks.filter(h => h.name === name && (h.global || h.scope === scope))
  const emit = (scope, name, ...args) => listeners(scope, name).map(h => h.fn(...args)).at(-1)
  function waterfall(scope, name, args, terminal) {
    const chain = listeners(scope, name)
    // In strict mode the first gate must refuse before next() can spend quota.
    const trace = name === 'llm/stream' && { options: args[0], loop: marked.has(args[0]), forwarded: false }
    if (trace) streams.push(trace)
    let i = 0
    const next = () => {
      if (trace && i === 1) trace.forwarded = true
      return i < chain.length ? chain[i++].fn(...args, next) : terminal()
    }
    return next() // llm/stream must remain synchronous, even on re-entry.
  }

  const local = [], cua = native('cua_run_code', 'description', 'code')
  const files = [native('read', 'file_path'), native('glob', 'pattern'), native('grep', 'pattern'), native('write', 'file_path', 'content')]
  const root = layer([...files, ...inherited.map(name => native(name))])
  let guard, agent, abort, current, turn = firstTurn - 1, seq = 0
  // Route only the actual Agent object. Its parent is the raw root, not this facade.
  const view = scope => agent && scope === agent ? agent.ctx.tools : root
  const tools = { ...root,
    get: (name, scope) => view(scope).get(name, scope),
    getAll: scope => view(scope).getAll(scope),
    guard(fn) { guard = fn; return () => {} },
  }
  const cwd = dirname(destination)
  const services = { fs: {}, workingDirectory: { get: () => cwd, host: () => undefined } }
  const ctx = { on: on('host'), effect: fn => fn(), tools, get: key => services[key],
    agents: { list: () => [], get: key => key === id ? agent : undefined },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 10200 } }
  const policy = { enabled: true, enforceReadOnlyInPlan: true }
  const controller = real ?? {
    contractRuntime: { disableCheckShell() {} }, runtime: new Map(), getContractToolRole,
    isSubagentSession: () => false, resolveParentSessionId: () => null, isToolAdmitted: name => name === CONTRACT_TOOL,
    onAgentCreated() {}, onAgentDisposed() {}, onSessionEvent() {}, onPreStep: (_, next) => next(), stabilizePromptAssembly: assembly => assembly,
    checkGuard: exec => checkToolGuard(exec.name, { phase }, policy, null, exec.arguments, null, { contractActive: true }),
  }
  ctx.on('llm/stream', (options, next) => { admissions.push(options); return next() }, { global: true })
  const wired = wireOrchestratorHost({ ctx, controller, defineTool, maxHostModelAttempts,
    isAgentLoopRequest: missing === 'isAgentLoopRequest' ? undefined : options => marked.has(options),
    contracts, store: store ?? { getEffective: () => policy, getSession: () => ({ phase }) }, telemetry: { recordSessionEvent() {} },
    ...(strict ? { createOnlyTarget: destination } : {}) })

  const event = (type, data = {}, session = agent.session) => emit('host', 'session/event', session, { type, data: { turn, ...data } })
  const agentEvent = (name, data) => emit(agent, name, { agent, turn, signal: abort.signal, ...data })
  function finishStep() {
    if (current) event('step/end', { step: current.step })
    current = null
  }
  function nextTurn(replace = false) {
    if (agent) {
      finishStep()
      event('turn/end', { reason: { kind: 'stop' } })
      if (replace) emit('host', 'agent/disposed', { agent })
    }
    abort = new AbortController()
    turn++
    if (!agent || replace) {
      let selected = { provider: 'local', model: 'probe' }
      agent = { id, session: { id, header: { cwd } },
        model: { select(r) { selected = r }, current: () => selected },
        steer: m => continuations.push(m), followup: m => continuations.push(m),
        cancel(cause) { cancels.push(cause); abort.abort(cause) } }
      agent.ctx = { on: on(agent), tools: layer(local, root) }
      if (missing === 'restrict') delete agent.ctx.tools.restrict
      if (missing === 'cancel') delete agent.cancel
      if (registered) emit('host', 'agent/created', { agent })
    }
    if (registered) event('turn/start')
  }
  nextTurn()

  function snapshot() {
    const defs = agent.ctx.tools.getAll(agent)
    return { agent, get declarations() { return defs.slice() },
      declares: def => defs.find(d => d.name === def.name) === def }
  }
  function execution(name, args, overrides = {}) {
    const callId = overrides.callId ?? `call-${++seq}`
    return { name, arguments: args, agent, definition: agent.ctx.tools.get(name, agent), toolStep: current?.toolStep,
      callId, rootCallId: callId, signal: abort.signal, ...overrides }
  }
  const check = (name, args, signal = abort.signal) => guard(execution(name, args, { signal }))
  function execute(exec, body) {
    const caller = exec.signal
    return waterfall('host', 'tools/execute', [exec], async () => {
      const wrapper = exec.signal
      exec.signal = AbortSignal.any([caller, wrapper])
      try { return await body(exec) } finally { exec.signal = wrapper }
    })
  }
  const intent = (exec, next) => waterfall('host', 'fs/write-intent', [{ targetKey: destination, displayPath: destination }, exec], next)
  const declarations = () => (current?.toolStep.declarations ?? []).map(({ name, description, parameters, deferLoading }) => ({
    name, description, parameters: structuredClone(parameters), ...(deferLoading === true ? { deferLoading } : {}),
  }))
  const emptyStream = () => (async function* () {})()
  function stream(overrides = {}, terminal = emptyStream) {
    const options = Object.freeze({ ...agent.model.current(), sessionId: id, signal: abort.signal,
      tools: overrides.tools ?? declarations(), messages: [], ...overrides })
    return waterfall('llm', 'llm/stream', [options], terminal)
  }
  async function attempt(input = {}) {
    const { changeTools, project, beforeStream } = typeof input === 'function' ? { changeTools: input } : input
    const { step, modelSelection, messages } = current
    const seed = Object.freeze(structuredClone(modelSelection))
    const config = await waterfall(agent, 'agent/request', [{ agent, turn, step, signal: abort.signal }], () => Promise.resolve(seed))
    if (['provider', 'model', 'reasoningEffort'].some(k => config[k] !== seed[k])) throw new Error('Unexpected route change')
    const draft = { ...config, sessionId: id, signal: abort.signal, messages: structuredClone(messages), tools: declarations() }
    changeTools?.(draft.tools)
    project?.(draft)
    const options = Object.freeze(draft)
    marked.add(options) // Only the loop owns the mark. An identical auxiliary stream never inherits it.
    beforeStream?.(options)
    for await (const _ of waterfall('llm', 'llm/stream', [options], emptyStream)) { /* no provider */ }
  }
  async function step({ toolStep, number = starts.length + 1, sections = [], contexts = [], variables = {}, text = 'Create notice.txt',
    afterAssembly, preStep, changeTools, project, beforeStream } = {}) {
    finishStep()
    toolStep ??= snapshot()
    const signal = abort.signal, modelSelection = agent.model.current()
    const context = { agent, session: agent.session, signal, toolStep, modelSelection }
    const assembly = { sections, contexts, variables }
    const prompt = await waterfall('host', 'system-prompt/assemble', [assembly, context], () => assembly)
    await afterAssembly?.()
    const part = s => ({ type: 'text', text: s.interpolate === false ? s.text
      : s.text.replace(/{{(\w+)}}/g, (match, key) => prompt.variables[key] ?? match) })
    const messages = [{ role: 'system', content: prompt.sections.map(part) },
      ...prompt.contexts.map(c => ({ role: 'user', source: { kind: 'runtime-context' }, content: [part(c)] })),
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }]
    const payload = { agent, turn, step: number, signal, messages, modelSelection }
    const decision = await waterfall(agent, 'agent/pre-step', [payload], async () => {
      await preStep?.()
      return { kind: 'enter', messages }
    })
    // Deliberately do not rescue an unsafe enter decision by checking signal.aborted here.
    if (decision.kind === 'enter') {
      current = { step: number, toolStep, modelSelection, messages: decision.messages }
      starts.push(number)
      event('step/start', { step: number })
      await attempt({ changeTools, project, beforeStream })
    }
    return decision
  }
  return { get agent() { return agent }, get abort() { return abort }, get signal() { return abort.signal },
    local, cua, tools, snapshot, check, step, stream, streams, starts, admissions, cancels, continuations,
    event, agentEvent, nextTurn, attempt, guard, execution, execute, intent,
    attempts: () => wired?.readHostLlmStreamAttempts?.() }
}
