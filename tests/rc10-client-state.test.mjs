import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

// Only the store fragment. Decode wire objects in its realm for plain-object checks.
const source = await readFile(new URL('../client-src/03-store.js', import.meta.url), 'utf8')
const { createStore, normalizeTaskProgress, parse } = vm.runInNewContext(
  `${source}\n;({ createStore, normalizeTaskProgress, parse: JSON.parse })`,
  { callRpc: (rpc, method, args) => rpc(method, args) },
)
const wire = value => parse(JSON.stringify(value))
const session = (sessionId, fields = {}) => wire({ session: { sessionId, phase: 'planning' }, effective: { enabled: true }, ...fields })
const entry = (used, blocked = 0) => ({ code: blocked ? 'LIMIT_REJECTED' : 'ADMITTED', used, remaining: 2 - used, blocked })
const metered = (used = 2, blocked = 0) => ({
  hostLlmStreamAttempts: { enabled: true, limit: 2, used, remaining: 2 - used, blocked },
  hostLlmStreamEvents: Array.from({ length: used + blocked }, (_, i) => i < used ? entry(i + 1) : entry(used, i + 1 - used)).slice(-20),
})
const off = { hostLlmStreamAttempts: { enabled: false, limit: null, used: null, remaining: null, blocked: null }, hostLlmStreamEvents: [] }
const privateData = /hostLlmStream(?:Attempts|Events)|LIMIT_REJECTED|ADMITTED|sensitive-/

function fixture(t) {
  const calls = [], expected = [], replies = []
  let catalogs = 0, reads = 0, getCatalog = () => ({})
  const store = createStore(async (method, { sessionId }) => {
    if (method === 'getCatalog') { catalogs++; return getCatalog() }
    calls.push([method, sessionId])
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    return reply
  })
  t.after(() => {
    assert.deepEqual(calls, expected, 'no extra RPC, retry or model access')
    assert.ok(catalogs <= reads, 'at most one existing catalog request per refresh')
  })
  return {
    store,
    onCatalog(fn) { getCatalog = fn },
    read(id, reply, fresh = false, forceCatalog = false) {
      reads++
      expected.push(['getState', id])
      replies.push(reply)
      return store.refresh(id, forceCatalog, fresh)
    },
    telemetry(id, reply) {
      expected.push(['getTelemetry', id])
      replies.push(reply)
      return store.loadSessionTelemetry(id)
    },
    write(method, reply) {
      expected.push([method, 'A'])
      replies.push(reply)
      const args = method === 'updateSession' ? [{ enabled: true }] : method === 'stopWorker' ? ['worker'] : []
      return store[method]('A', ...args)
    },
  }
}

function hidden(state) {
  for (const obj of [state, ...Object.values(state.sessionSnapshots)]) {
    assert.ok(!('hostLlmStreamAttempts' in obj) && !('hostLlmStreamEvents' in obj))
  }
  assert.doesNotMatch(JSON.stringify(state), privateData)
}

function visible(store, fields, id = 'A') {
  const { sessionSnapshots, ...root } = store.getState()
  for (const [key, value] of Object.entries(fields)) {
    assert.ok(Object.hasOwn(sessionSnapshots[id], key), key)
    assert.deepEqual(structuredClone(sessionSnapshots[id][key]), value)
  }
  assert.doesNotMatch(JSON.stringify(root), privateData)
}

function ordinary(store, id) {
  const snap = store.getState().sessionSnapshots[id]
  assert.equal(snap.session.sessionId, id)
  assert.equal(snap.session.phase, 'planning')
  assert.equal(snap.effective.enabled, true)
}

test('RC10 store: only a session read exposes the pair; full is not rejected, disabled is not zero', async t => {
  const { store, read } = fixture(t)
  await read(undefined, wire({ global: {}, sessions: [], ...metered(1) }))
  hidden(store.getState())
  await read('A', session('A'))
  ordinary(store, 'A')
  hidden(store.getState())
  for (const fields of [off, metered(0), metered(1), metered(), metered(2, 1), metered(2, 23)]) {
    await read('A', session('A', fields))
    visible(store, fields)
  }
})

function inherit(obj, key) {
  Object.setPrototypeOf(obj, { [key]: obj[key] })
  delete obj[key]
}

for (const [label, corrupt] of [
  ['missing attempts', s => delete s.hostLlmStreamAttempts],
  ['missing events', s => delete s.hostLlmStreamEvents],
  ['inherited attempts', s => inherit(s, 'hostLlmStreamAttempts')],
  ['inherited events', s => inherit(s, 'hostLlmStreamEvents')],
  ['inherited counter', s => inherit(s.hostLlmStreamAttempts, 'used')],
  ['inherited event code', s => inherit(s.hostLlmStreamEvents[0], 'code')],
  ['boolean blocked', s => { s.hostLlmStreamAttempts.blocked = false }],
  ['conflicting remaining', s => { s.hostLlmStreamAttempts.remaining = 1 }],
  ['negative blocked', s => { s.hostLlmStreamAttempts.blocked = -1 }],
  ['rejection before exhaustion', s => Object.assign(s, wire(metered(1, 1)))],
  ['disabled with zero', s => Object.assign(s, wire(off), { hostLlmStreamAttempts: wire({ ...off.hostLlmStreamAttempts, used: 0 }) })],
  ['conflicting final event', s => { s.hostLlmStreamEvents[1] = wire(entry(2, 1)) }],
  ['unknown event code', s => { s.hostLlmStreamEvents[0].code = 'OTHER' }],
  ['sensitive event data', s => { s.hostLlmStreamEvents[0].prompt = 'sensitive-input' }],
  ['21 events', s => { Object.assign(s, wire(metered(2, 19))); s.hostLlmStreamEvents.unshift(wire(entry(1))) }],
]) {
  test(`RC10 store: ${label} drops both fields, not session details`, async t => {
    const { store, read } = fixture(t)
    await read('A', session('A', metered(1)))
    const reply = session('A', metered())
    corrupt(reply)
    await read('A', reply)
    hidden(store.getState())
    ordinary(store, 'A')
  })
}

const saved = { ok: true, outcome: 'saved_without_details', notice: 'Saved.' }
for (const [label, revoke, keep] of [
  ['non-owner B', h => h.read('B', session('B')), ['A', 'B']],
  ['global without owner fields', h => h.read(undefined, wire({ global: {}, sessions: [] })), ['A']],
  ['global failure', h => h.read(undefined, new Error('denied')), ['A']],
  ['non-owner A', h => h.read('A', session('A'), true), ['A']],
  ['wrong session', h => h.read('A', session('B', metered()), true), []],
  ['failed read', h => h.read('A', new Error('denied'), true), []],
  ['empty read', h => h.read('A', wire({ session: null, ...metered() }), true), []],
  ['saved_without_details', h => h.write('updateSession', wire(saved)), []],
  ['forbidden write', h => h.write('updateSession', wire({ ok: false, error: 'Forbidden: denied' })), []],
  ...['updateSession', 'resetSession', 'forceHandback', 'stopWorker', 'compactSession'].map(method =>
    [method, h => h.write(method, session('A', { ok: true, ...metered(1) })), ['A']]),
]) {
  test(`RC10 store: ${label} clears owner data and fences a late A reply until a new read`, async t => {
    const h = fixture(t), gate = Promise.withResolvers()
    await h.read('A', session('A', metered(1)))
    visible(h.store, metered(1))
    const late = h.read('A', gate.promise)
    await revoke(h)
    hidden(h.store.getState())
    for (const id of keep) ordinary(h.store, id)
    const emitted = []
    const stop = h.store.subscribe(state => emitted.push(structuredClone(state)))
    gate.resolve(session('A', metered(2, 1)))
    await late
    stop()
    emitted.forEach(hidden)
    hidden(h.store.getState())
    for (const id of keep) ordinary(h.store, id)
    await h.read('A', session('A', metered()))
    visible(h.store, metered())
  })
}

test('RC10 store: global revocation clears every session before a stalled catalog resolves', async t => {
  const h = fixture(t), catalog = Promise.withResolvers()
  for (const id of ['A', 'B']) {
    await h.read(id, session(id, metered()))
    visible(h.store, metered(), id)
  }
  let requested = false
  h.onCatalog(() => { requested = true; return catalog.promise })
  const pending = h.read(undefined, wire({ global: {}, sessions: [] }))
  try {
    await new Promise(setImmediate) // Drain the resolved getState microtasks; no clock or catalog release.
    assert.equal(requested, true)
    hidden(h.store.getState())
    for (const id of ['A', 'B']) ordinary(h.store, id)
  } finally {
    catalog.resolve({})
    await pending
  }
  hidden(h.store.getState())
})

const denied = () => Object.assign(new Error('access withdrawn'), { code: 'remote-access/denied' })
async function authorize(h, used) {
  await h.read('A', session('A', metered(used)))
  visible(h.store, metered(used))
}

for (const [method, missing] of [['getState', true], ['getState'], ['getTelemetry'], ['getCatalog']]) {
  test(`RC10 store: superseded ${method} ${missing ? 'without owner fields' : 'denied'} revokes while its successor is pending`, async t => {
    const h = fixture(t), old = Promise.withResolvers(), next = Promise.withResolvers()
    await authorize(h, 1)
    const queue = [old.promise, next.promise]
    if (method === 'getCatalog') h.onCatalog(() => queue.shift())
    const start = fresh => {
      if (method === 'getTelemetry') return h.telemetry('B', queue.shift())
      if (method === 'getCatalog') return h.read('B', session('B', metered()), fresh, true)
      return h.read('B', queue.shift(), fresh)
    }
    const first = start(false), second = start(true)
    assert.equal(queue.length, 0, 'both requests issued before the first result')
    h.onCatalog(() => ({}))
    if (missing) old.resolve(session('B'))
    else old.reject(denied())
    try {
      await first
      await new Promise(setImmediate) // Session catalog requests settle independently of refresh().
      hidden(h.store.getState())
      ordinary(h.store, 'A')
    } finally {
      next.resolve(method === 'getCatalog' ? {} : session('B', method === 'getState' ? metered(2, 1) : {}))
      await second
      await new Promise(setImmediate)
    }
    hidden(h.store.getState())
    ordinary(h.store, 'A')
    if (method === 'getTelemetry') assert.equal(h.store.getState().telemetryDetails.B.sessionId, 'B')
    else ordinary(h.store, 'B')
    await authorize(h, 2)
  })
}

for (const lateMethod of ['getState', 'getCatalog']) {
  test(`RC10 store: late global ${lateMethod} denial still revokes after the sibling failed and A recovered`, async t => {
    const h = fixture(t), first = Promise.withResolvers(), late = Promise.withResolvers()
    const catalog = lateMethod === 'getCatalog' ? late : first
    const state = lateMethod === 'getState' ? late : first
    h.onCatalog(() => catalog.promise)
    const global = h.read(undefined, state.promise)
    h.onCatalog(() => ({}))
    first.reject(new Error('transport failure'))
    await global // The aggregate catch has already run; the other RPC is still in flight.
    try {
      await authorize(h, 1)
    } finally {
      late.reject(denied())
      await new Promise(setImmediate)
    }
    hidden(h.store.getState())
    ordinary(h.store, 'A')
    await authorize(h, 2)
  })
}

test('RC10 progress: guard_stopped is incomplete even at full count; unknown counts stay null', () => {
  const stopped = (verified, total, complete = false) => ({ v: 1, stage: 'guard_stopped', verified, total, complete })
  for (const progress of [stopped(0, 1), stopped(2, 2), stopped(null, null)]) {
    assert.deepEqual(structuredClone(normalizeTaskProgress(wire(progress))), { status: 'ok', progress })
  }
  for (const progress of [stopped(2, 2, true), stopped(null, null, true), stopped(null, 1), stopped(0, null), stopped(2, 1)]) {
    assert.equal(normalizeTaskProgress(wire(progress)).status, 'invalid')
  }
})
