import { CREATE_ONLY_TOOLS } from './create-only.js'

const violation = 'ORCHESTRATOR_GUARD_VIOLATION'
const stale = 'ORCHESTRATOR_INACTIVE_TURN'
const unsafe = 'ORCHESTRATOR_UNCONFIRMED_SURFACE'
const first = { global: true, prepend: true }

function confirmed(check) {
  try { return check() === true } catch { return false }
}

// One dedicated host. A turn owns a cancellation, but the dispatch lock outlives
// that turn, its Agent, and even a failed or reentrant cancel().
export function bindStrictTurn(ctx, controller, surface, isAgentLoopRequest) {
  const turns = new WeakMap()
  const snapshots = new WeakSet()
  const requests = new WeakSet()
  const seenStreams = new WeakSet()
  const signals = new WeakMap()
  const executions = new WeakMap()
  const dispatch = new AbortController()
  let request = null
  let stopped = false

  function revoke(candidate) {
    if (request?.owner === candidate) request = null
  }

  function live(agent) {
    const state = turns.get(agent)
    if (stopped || !state?.session || state.session !== agent.session || state.signal?.aborted) return null
    try { return ctx.agents.get(agent.id) === agent ? state : null } catch { return null }
  }

  ctx.on('session/event', (session, event) => {
    if (stopped || !session || !['turn/start', 'step/start', 'tool/call', 'step/end', 'turn/end'].includes(event?.type)) return
    let agent
    try { agent = ctx.agents.get(session.id) } catch { return }
    const state = turns.get(agent)
    const { turn, step, name, callId } = event.data ?? {}
    if (!state || agent.id !== session.id || agent.session !== session || !Number.isSafeInteger(turn)) return
    if (event.type === 'turn/start') {
      if (turn > state.turn) {
        revoke(state.candidate)
        turns.set(agent, { session, turn, lastStep: 0 })
      }
      return
    }
    if (state.session !== session || state.turn !== turn) return
    if (event.type === 'turn/end') {
      revoke(state.candidate)
      turns.set(agent, { turn })
      return
    }
    const candidate = state.candidate
    if (!candidate || candidate.step !== step || !Number.isSafeInteger(step)) return
    if (event.type === 'step/start' && candidate.phase === 'ready') {
      candidate.phase = 'open'
      state.lastStep = step
    } else if (event.type === 'step/end') {
      revoke(candidate)
      state.candidate = null
    } else if (event.type === 'tool/call' && candidate.phase === 'open') {
      // Native lookup may finish UNKNOWN_TOOL without invoking any guard.
      // Only the name is authoritative here; never parse or save arguments.
      if (typeof name !== 'string' || !name.trim() || typeof callId !== 'string' || !callId.trim()) return
      if (!CREATE_ONLY_TOOLS.includes(name)) stop(candidate)
    }
  })

  function validSignal(state, signal) {
    return signal instanceof AbortSignal && !signal.aborted && (!signals.has(signal) || signals.get(signal) === state)
  }

  // rc.4 passes the snapshot to assembly and execution, but not to pre-step
  // or agent/request. Only one fresh assembly can bridge that gap.
  function observeStep(context, raw) {
    const { agent, signal, toolStep } = context ?? {}
    const state = live(agent)
    if (!state || !validSignal(state, signal) || (state.signal && state.signal !== signal)
        || state.candidate?.phase === 'open') return null
    if (state.candidate || !toolStep || typeof toolStep !== 'object' || toolStep.agent !== agent || snapshots.has(toolStep)) {
      state.candidate = { phase: 'invalid' }
      return null
    }
    snapshots.add(toolStep)
    signals.set(signal, state)
    state.signal = signal
    const candidate = state.candidate = { agent, signal, toolStep, turn: state.turn, phase: 'assembling' }
    if (!confirmed(() => sameContext(candidate, context) && surface.capture(candidate, context, raw))) candidate.phase = 'invalid'
    return candidate
  }

  function sameContext(candidate, context) {
    return context.agent === candidate.agent && context.session === candidate.agent.session
      && (context.scope === undefined || context.scope === candidate.agent)
      && context.toolStep === candidate.toolStep && context.signal === candidate.signal
  }

  function finishAssembly(candidate, context, result, assembly) {
    if (candidate?.phase !== 'assembling' || live(candidate.agent)?.candidate !== candidate) return
    candidate.phase = confirmed(() => sameContext(candidate, context) && surface.assembled(candidate, context, result, assembly))
      ? 'assembled' : 'invalid'
  }

  // The exact same token is available during pre-step ('checking') and
  // each agent/request retry ('open'), never after step/end.
  function stepFor(payload, phase = 'open') {
    const candidate = live(payload?.agent)?.candidate
    return candidate?.phase === phase && candidate.signal === payload.signal
      && (payload.toolStep === undefined || payload.toolStep === candidate.toolStep)
      && candidate.turn === payload.turn && candidate.step === payload.step ? candidate : null
  }

  function attach(agent) {
    controller.bindStrictAgent?.(agent)
    turns.set(agent, { turn: 0 })
    const dispose = surface.attach(agent)
    return () => {
      revoke(turns.get(agent)?.candidate)
      turns.delete(agent)
      dispose()
    }
  }

  // A scoped listener alone would silently skip a child, an unregistered
  // Agent or a retired scope. Only a fully attached main Agent gets a turn.
  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, turn, step, signal } = payload
    const state = live(agent)
    const candidate = state?.candidate
    const reject = () => ({ kind: 'reject', reason: stopped ? violation : unsafe })
    if (typeof isAgentLoopRequest !== 'function' || candidate?.phase !== 'assembled' || state.turn !== turn || state.signal !== signal
        || !Number.isSafeInteger(step) || step <= state.lastStep) return reject()
    candidate.step = step
    candidate.phase = 'checking'
    const current = decision => {
      if (stepFor(payload, 'checking') !== candidate) return false
      if (confirmed(() => surface.preStep(candidate, payload, decision))) return true
      candidate.phase = 'invalid'
      return false
    }
    if (!current()) return reject()
    const decision = await controller.onPreStep(payload, async () => {
      if (!current()) return reject()
      const result = await next()
      return current(result) ? result : reject()
    })
    if (!current(decision)) return reject()
    candidate.phase = decision?.kind === 'enter' ? 'ready' : 'invalid'
    return decision
  }, first)

  // A wrapper may replace the signal. It cannot replace the execution's
  // Agent or the exact ToolStep that the loop opened for this batch.
  function ownerOf(exec) {
    const state = live(exec?.agent)
    const candidate = state?.candidate
    if (candidate?.phase !== 'open' || candidate.toolStep !== exec.toolStep || exec.toolStep.agent !== exec.agent
        || !validSignal(state, exec.signal) || (executions.has(exec) && executions.get(exec) !== candidate)) return null
    if (!candidate.admitted || !confirmed(() => surface.dispatch(candidate, exec))) {
      stop(candidate)
      return null
    }
    executions.set(exec, candidate)
    signals.set(exec.signal, state)
    return candidate
  }

  function stop(owner) {
    if (!owner || stepFor(owner) !== owner) return
    stopped = true
    request = null
    const { agent, turn, step } = owner
    turns.delete(agent)
    // Either abort can synchronously re-enter turn/end. The controller must
    // own the stop before either can compete for the ledger writer.
    try { Promise.resolve(controller.onGuardViolation?.(agent, { turn, step })).catch(() => {}) } catch { /* still cancel */ }
    try { dispatch.abort(violation) } catch { /* still cancel */ }
    try { Promise.resolve(agent.cancel({ kind: 'hook', reason: violation })).catch(() => {}) } catch { /* stay locked */ }
  }

  // Check at dispatch, not just when the scheduler prepared the call.
  ctx.on('tools/execute', async (exec, next) => {
    const owner = executions.get(exec)
    if (owner && ownerOf(exec) === owner) {
      // rc.4 fuses this wrapper signal with the caller signal just before the
      // body. Cover a downstream wrapper waiting in next() even if cancel fails.
      const original = exec.signal
      exec.signal = AbortSignal.any([original, dispatch.signal])
      try { return await next() } finally { exec.signal = original }
    }
    const code = stopped ? violation : stale
    return { isError: true, error: { message: code, info: { name: 'OrchestratorGuard', code } },
      content: [{ type: 'text', text: code }] }
  }, { global: true })

  function refuse(owner) {
    stop(owner)
    throw Object.assign(new Error(`${unsafe}: create-only request not authorized.`), { code: unsafe })
  }

  // Dedicated single-flight loop. Every retry goes through agent/request;
  // the stream itself carries neither the Agent nor turn/step numbers.
  ctx.on('agent/request', async (payload, next) => {
    const owner = stepFor(payload)
    if (!owner || request || requests.has(payload) || !confirmed(() => surface.request(owner, owner.route))) refuse(owner)
    requests.add(payload)
    owner.admitted = false
    const ticket = request = { owner }
    try {
      const config = await next()
      if (request !== ticket || stepFor(payload) !== owner || !confirmed(() => surface.request(owner, config))) refuse(owner)
      try { ticket.config = structuredClone(config) } catch { refuse(owner) }
      return config
    } catch (error) {
      if (request === ticket) request = null
      throw error
    }
  }, first)

  ctx.on('llm/stream', (options, next) => {
    if (stopped) throw Object.assign(new Error(`${violation}: create-only host stopped.`), { code: violation })
    // Only the exact marked envelope may claim a ticket. A frozen copy or a
    // replay must not consume a later attempt's grant or cancel its owner.
    if (!options || typeof options !== 'object' || seenStreams.has(options)
        || !confirmed(() => isAgentLoopRequest(options))) refuse()
    seenStreams.add(options)
    const ticket = request
    request = null // burn before downstream middleware, including quota, can re-enter
    const owner = ticket?.owner
    if (!ticket?.config || stepFor(owner) !== owner || !confirmed(() => surface.stream(owner, ticket.config, options))
        || stepFor(owner) !== owner) refuse(owner)
    const stream = next()
    owner.admitted = true
    return stream
  }, first)

  return { attach, observeStep, finishAssembly, stepFor, ownerOf, stop, get stopped() { return stopped } }
}
