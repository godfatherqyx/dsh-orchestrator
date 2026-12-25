import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inspect } from 'node:util'
import vm from 'node:vm'
import { createSessionAccessCheck, wireOrchestratorHost } from '../src/host-wiring.js'
import { createOrchestratorRemote } from '../src/remote.js'

const sid = 'quota-session', code = 'ORCHESTRATOR_REQUEST_LIMIT'
const attempts = (used, blocked = 0) => ({ enabled: true, limit: 2, used, remaining: 2 - used, blocked })
const entry = (used, blocked = 0) => ({ code: blocked ? 'LIMIT_REJECTED' : 'ADMITTED', used, remaining: 2 - used, blocked })
const privateData = /sensitive-|hostLlmStream(?:Attempts|Events)|LIMIT_REJECTED|ADMITTED/

// No Agent or provider. Drive the real global waterfall and Cordis effect cleanup.
function host(maxHostModelAttempts) {
  const hooks = [], disposers = [], logs = [], sent = []
  const registration = () => () => {}
  const ctx = {
    on(name, fn, { global, prepend } = {}) {
      if (global && name === 'llm/stream') prepend ? hooks.unshift(fn) : hooks.push(fn)
      return () => { if (hooks.includes(fn)) hooks.splice(hooks.indexOf(fn), 1) }
    },
    effect(fn) { disposers.push(fn()) },
    agents: { list: () => [] }, tools: { guard: registration, include: registration },
    systemPrompt: { section: registration, getSectionOrder: () => 0 },
    logger: Object.fromEntries(['error', 'warn', 'info', 'debug'].map(k => [k, (...args) => logs.push(args)])),
  }
  const memory = { async flush() {} }
  const wired = wireOrchestratorHost({ ctx, maxHostModelAttempts, defineTool: d => d, controller: {}, store: memory, telemetry: memory })
  function stream(sessionId, fail = false) {
    const options = Object.freeze({ sessionId, provider: 'sensitive-provider', model: 'sensitive-model',
      messages: [{ role: 'user', content: 'sensitive-prompt' }] })
    return hooks.reduceRight((next, fn) => () => fn(options, next), () => {
      sent.push(sessionId)
      if (fail) throw new Error('sensitive-downstream')
      return (async function* () {})()
    })()
  }
  return { stream, sent, logs, dispose: () => disposers.reverse().forEach(fn => fn?.()),
    readHostLlmStreamAttempts: () => wired?.readHostLlmStreamAttempts?.(),
    readHostLlmStreamEvents: () => wired?.readHostLlmStreamEvents?.() }
}

test('P2: limit errors retain the stable code without counts or stream data in messages or logs', () => {
  const h = host(1)
  h.stream('sensitive-root')
  assert.throws(() => h.stream('sensitive-child'), e => {
    assert.equal(e.code, code)
    assert.doesNotMatch(e.message, /\d|sensitive-/)
    return true
  })
  assert.doesNotMatch(inspect(h.logs, { depth: null }), /\d|sensitive-/)
  assert.deepEqual(h.sent, ['sensitive-root'])
})

test('P2: only the last 20 sanitized admission and rejection events survive, isolated by binding', () => {
  const h = host(2), other = host(2), off = host()
  assert.throws(() => h.stream('sensitive-root', true), /sensitive-downstream/)
  h.stream('sensitive-root') // retry
  assert.throws(() => h.stream(), { code }) // auxiliary
  assert.deepEqual(h.sent, ['sensitive-root', 'sensitive-root'])
  const first = h.readHostLlmStreamEvents()
  assert.deepEqual(first, [entry(1), entry(2), entry(2, 1)])
  Reflect.set(first[0], 'used', 777)
  Reflect.set(first, 'length', 0)
  Reflect.set(h.readHostLlmStreamAttempts(), 'used', 777)
  assert.deepEqual(h.readHostLlmStreamEvents(), [entry(1), entry(2), entry(2, 1)])
  for (let i = 2; i <= 23; i++) assert.throws(() => h.stream('sensitive-child'), { code })
  assert.deepEqual(h.readHostLlmStreamEvents(), Array.from({ length: 20 }, (_, i) => entry(2, i + 4)))
  assert.deepEqual(h.readHostLlmStreamAttempts(), attempts(2, 23))
  assert.deepEqual(other.readHostLlmStreamEvents(), [])
  assert.deepEqual(other.readHostLlmStreamAttempts(), attempts(0))
  off.stream()
  assert.deepEqual(off.readHostLlmStreamEvents(), [])
  h.dispose()
  assert.equal(h.readHostLlmStreamAttempts(), undefined)
  assert.equal(h.readHostLlmStreamEvents(), undefined)
  other.stream()
  assert.deepEqual(other.readHostLlmStreamEvents(), [entry(1)])
})

// Isolate just the actual gateway adapter: no Service init or external imports.
const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')
function gateway({ readers, wait } = {}) {
  const methods = [...source.matchAll(/\bdirect\(['"](\w+)['"]\)/g)].map(([, method]) => ({ method }))
  assert.equal(methods.length, 12)
  const body = source.match(/^function bindRequests\([\s\S]*?^}/m)?.[0]
  assert.ok(body, 'expected the local bindRequests adapter')
  const bindRequests = vm.runInNewContext(`(${body})`, { AbortSignal, createSessionAccessCheck, createOrchestratorRemote,
    REMOTE_METHODS: 'rpc', OrchestratorService: { prototype: { rpc: { methods } } } })
  const calls = [], reads = []
  const llm = {
    listProviders() { calls.push('providers'); return [{ id: 'local' }] },
    async listModels() { calls.push('models'); await wait; return [] },
    stream() { calls.push('unexpected stream') },
  }
  const ok = () => ({ ok: true })
  const store = { data: { global: {}, sessions: {} }, getGlobal: () => ({}), getEffective: () => ({}),
    getPricingOverrides: () => ({}), getSession: () => ({}), async flush() {}, updateGlobal: () => ({}),
    updateSession() {}, resetSessionOverrides() {}, setPricingOverride: () => ({}) }
  const controller = { listSessionsSummary: () => [], getSnapshot: id => id ? { session: { id }, effective: {} } : { global: {} },
    forceHandback: ok, compactSessionNow: ok, stopWorker: ok, generateCleanSlateBrief: ok }
  const telemetry = { data: { sessions: {} }, getSessionTelemetry: sessionId => ({ sessionId, steps: [], summary: {} }) }
  const ports = readers === null ? {} : {
    readHostLlmStreamAttempts() { reads.push('attempts'); return readers ? readers.readHostLlmStreamAttempts() : attempts(1) },
    readHostLlmStreamEvents() { reads.push('events'); return readers ? readers.readHostLlmStreamEvents() : [entry(1)] },
  }
  const api = bindRequests({ store, controller, telemetry, llm, ...ports })
  return { api, reads, calls }
}

function caller(method = 'getState', principal = { kind: 'owner' }) {
  const abort = new AbortController(), requestAbort = new AbortController()
  const invocation = { service: 'orchestrator', request: { namespace: 'orchestrator', method },
    signal: requestAbort.signal, peer: { principal, signal: abort.signal } }
  return { invocation, abort, requestAbort, remoteAccess: { allows: req => req.kind === 'session' && req.id === sid } }
}
function hidden(result) {
  assert.ok(result && typeof result === 'object')
  assert.ok(!('hostLlmStreamAttempts' in result) && !('hostLlmStreamEvents' in result))
  assert.doesNotMatch(JSON.stringify(result), privateData)
}
function visible(result, count = attempts(1), recent = [entry(1)]) {
  const { hostLlmStreamAttempts, hostLlmStreamEvents, ...rest } = result
  assert.deepEqual(structuredClone(hostLlmStreamAttempts), count)
  assert.deepEqual(structuredClone(hostLlmStreamEvents), recent)
  hidden(rest)
}

test('P2 RPC: owner session and global state use lazy live readers, no extra cold/hot catalog or stream calls', async () => {
  let live
  const { api, calls } = gateway({ readers: {
    readHostLlmStreamAttempts: () => live?.readHostLlmStreamAttempts(),
    readHostLlmStreamEvents: () => live?.readHostLlmStreamEvents(),
  } })
  hidden(await api.getState(caller(), sid)) // not initialized
  assert.deepEqual(calls, ['providers', 'models'])
  live = host(2)
  live.stream('sensitive-root')
  visible(await api.getState(caller(), sid))
  live.stream()
  assert.throws(() => live.stream(), { code })
  visible(await api.getState(caller()), attempts(2, 1), [entry(1), entry(2), entry(2, 1)])
  live.dispose()
  hidden(await api.getState(caller()))
  assert.deepEqual(calls, ['providers', 'models'])
  assert.deepEqual(live.sent, ['sensitive-root', undefined])
})

test('P2 RPC: absent readers omit both fields; a ready unmetered binding instead exposes explicit unknowns', async () => {
  const absent = gateway({ readers: null })
  hidden(await absent.api.getState(caller(), sid))
  hidden(await absent.api.getState(caller()))
  const off = gateway({ readers: host() })
  visible(await off.api.getState(caller()), { enabled: false, limit: null, used: null, remaining: null, blocked: null }, [])
})

test('P2 RPC: session grants, spoofed arguments, inherited owner and already aborted peers never authorize reads', async () => {
  const { api, reads, calls } = gateway()
  const aborted = caller()
  aborted.abort.abort()
  const spoof = caller('getState', { kind: 'guest' })
  const forged = { principal: { kind: 'owner' }, peer: caller().invocation.peer, owner: true }
  spoof.invocation.request.args = [sid, forged]
  for (const ctx of [spoof, caller('getState', Object.create({ kind: 'owner' }))]) {
    for (const id of [sid, undefined]) hidden(await api.getState(ctx, id, forged))
  }
  for (const id of [sid, undefined]) {
    await Promise.resolve().then(() => api.getState(aborted, id)).then(hidden, e => assert.match(e.message, /Forbidden/))
  }
  await assert.rejects(async () => api.getState(caller('getCatalog'), sid), /Forbidden/)
  await assert.rejects(async () => api.getState({}, sid, forged), /Forbidden/)
  await assert.rejects(async () => api.getState(caller(), 'not-granted'), /Forbidden/)
  assert.deepEqual(reads, [])
  visible(await api.getState(caller(), sid))
  assert.deepEqual(calls, ['providers', 'models'])
})

// Peer lifetime and individual invocation lifetime are independent in rc.4.
const fakeSignal = () => ({ aborted: false, addEventListener() {}, removeEventListener() {} })
for (const [label, change, duringWait] of [
  ['missing peer signal', c => { delete c.invocation.peer.signal }],
  ['missing invocation signal', c => { delete c.invocation.signal }],
  ['fake peer signal', c => { c.invocation.peer.signal = fakeSignal() }],
  ['fake invocation signal', c => { c.invocation.signal = fakeSignal() }],
  ['one shared signal', c => { c.invocation.signal = c.invocation.peer.signal }],
  ['already aborted peer', c => c.abort.abort()],
  ['already aborted invocation', c => c.requestAbort.abort()],
  ['invocation abort', c => c.requestAbort.abort(), true],
  ['invocation signal replacement', c => { c.invocation.signal = new AbortController().signal }, true],
  ['peer signal replacement', c => { c.invocation.peer.signal = new AbortController().signal }, true],
  ['request replacement', c => { c.invocation.request = { ...c.invocation.request } }, true],
]) {
  test(`P2 RPC: ${label} ${duringWait ? 'during catalog await' : 'at entry'} prevents both owner reads`, async () => {
    const gate = Promise.withResolvers()
    const { api, calls, reads } = gateway({ wait: gate.promise })
    const pending = [sid, undefined].map(async id => {
      const ctx = caller()
      if (!duringWait) change(ctx)
      const reply = api.getState(ctx, id)
      if (duringWait) change(ctx)
      return reply
    })
    if (duringWait) assert.deepEqual(calls, ['providers', 'models'])
    gate.resolve()
    for (const r of await Promise.allSettled(pending)) {
      if (r.status === 'fulfilled') hidden(r.value)
      else assert.match(r.reason.message, /Forbidden/)
    }
    assert.deepEqual(reads, [])
    visible(await api.getState(caller(), sid))
    assert.deepEqual(calls, ['providers', 'models'])
  })
}

for (const id of [sid, undefined]) {
  test(`P2 RPC: ${id ? 'session' : 'global'} owner identity must survive catalog await, concurrent callers stay isolated`, async () => {
    const gate = Promise.withResolvers()
    const { api, calls, reads } = gateway({ wait: gate.promise })
    const valid = api.getState(caller(), id)
    const changes = [
      c => { c.invocation = { ...c.invocation } },
      c => { c.invocation.peer = { ...c.invocation.peer } },
      c => { c.invocation.peer.principal = { kind: 'owner' } },
      c => { c.invocation.peer.principal.kind = 'guest' },
      c => c.abort.abort(),
      c => { c.invocation.peer.principal.kind = 'owner' }, // promoted after entry
    ]
    if (id) changes.unshift(c => { c.remoteAccess.allows = () => false })
    const pending = changes.map((change, i) => {
      const ctx = caller('getState', { kind: i === changes.length - 1 ? 'guest' : 'owner' })
      const result = api.getState(ctx, id)
      change(ctx)
      return result
    })
    gate.resolve()
    const results = await Promise.allSettled(pending)
    for (const r of results) {
      if (r.status === 'fulfilled') hidden(r.value)
      else assert.match(r.reason.message, /Forbidden/)
    }
    if (id) assert.equal(results[0].status, 'rejected')
    visible(await valid)
    assert.deepEqual(reads.sort(), ['attempts', 'events'])
    assert.deepEqual(calls, ['providers', 'models'])
  })
}

test('P2 RPC: owner mutations, catalog, brief, telemetry and reports never read or serialize host counters', async () => {
  const { api, reads } = gateway()
  for (const [method, ...args] of [
    ['getCatalog'], ['updateGlobal', {}], ['updateSession', sid, {}], ['resetSession', sid], ['forceHandback', sid],
    ['getTelemetry', sid], ['updatePricingOverride', 'local/probe', {}], ['stopWorker', sid, 'worker'],
    ['compactSession', sid], ['generateBrief', sid], ['exportReport', 'json', sid], ['exportReport', 'json'], ['exportReport', 'csv'],
  ]) {
    const result = await api[method](caller(method), ...args)
    hidden(result)
    if (!method.startsWith('get')) assert.equal(result.ok, true, method)
  }
  assert.deepEqual(reads, [])
})
