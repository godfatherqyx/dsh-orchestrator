import test from 'node:test'
import assert from 'node:assert/strict'
import { rc10Host, target } from './helpers/rc10-host.mjs'

const write = file_path => ({ file_path, content: 'notice' })
const outside = (h, signal) => assert.ok(h.check('write', write('other.txt'), signal)?.reason, 'real create-only guard must refuse')
const limit = { code: 'ORCHESTRATOR_REQUEST_LIMIT' }
const counted = (used, blocked = 0) => ({ enabled: true, limit: 2, used, remaining: 2 - used, blocked })

async function active(options) {
  const h = rc10Host(options)
  assert.equal((await h.step()).kind, 'enter')
  assert.deepEqual(h.starts, [1])
  assert.equal(h.admissions.length, 1)
  assert.equal(h.cancels.length, 0)
  return h
}

test('P0/P1 control: clean strict step reaches the model and permits in-scope tools', async () => {
  const h = await active()
  assert.deepEqual(h.admissions[0].tools.map(d => d.name).sort(), ['glob', 'grep', 'orchestrator_contract', 'read', 'write'])
  assert.equal(h.check('read', { file_path: target }), undefined)
  assert.equal(h.check('write', write(target)), undefined)
  assert.equal(h.signal.aborted, false)
})

test('P0: strict refusal synchronously cancels once before the guard returns', async () => {
  const h = await active()
  outside(h)
  assert.equal(h.cancels.length, 1)
  const [cause] = h.cancels
  assert.equal(cause.kind, 'hook')
  assert.match(cause.reason, /\S/)
  assert.equal(h.signal.reason, cause)
  outside(h)
  assert.equal(h.cancels.length, 1)
})

test('P0: queued in-scope tool with a still-live execution signal cannot run after refusal', async () => {
  const h = await active()
  const queued = new AbortController()
  outside(h, queued.signal)
  assert.equal(queued.signal.aborted, false)
  assert.ok(h.check('write', write(target), queued.signal)?.reason)
  assert.equal(h.cancels.length, 1)
})

test('P0: the next pre-step rejects before step/start or another admission', async () => {
  const h = await active()
  outside(h)
  const decision = await h.step()
  assert.deepEqual([decision.kind, h.starts, h.admissions.length], ['reject', [1], 1])
  assert.equal(h.cancels.length, 1)
})

test('P0/P2: a direct same-session waterfall cannot bypass the stop or spend quota', async () => {
  const h = await active({ maxHostModelAttempts: 2 })
  outside(h)
  for (const signal of [h.signal, new AbortController().signal]) {
    assert.throws(() => h.stream({ signal }), e => e instanceof Error && !(e instanceof TypeError) && e.code !== limit.code)
  }
  assert.equal(h.admissions.length, 1)
  assert.deepEqual(h.attempts(), counted(1))
})

test('P0 control: ordinary planning guard refuses a write without killing the turn', async () => {
  const h = await active({ strict: false, phase: 'planning' })
  assert.ok(h.check('write', write(target))?.reason)
  assert.equal((await h.step()).kind, 'enter')
  assert.deepEqual(h.starts, [1, 2])
  assert.equal(h.admissions.length, 2)
  assert.equal(h.cancels.length, 0)
  assert.equal(h.signal.aborted, false)
})

for (const [exposure, declared, live] of [
  ['same-layer CUA', true, true],
  ['stale CUA snapshot', true, false],
  ['late same-layer CUA', false, true],
  ['CUA system section only', false, false],
]) {
  test(`P1: ${exposure} blocks before the first step/start`, async () => {
    const h = rc10Host({ maxHostModelAttempts: 2 })
    if (declared) h.local.push(h.cua)
    const toolStep = h.snapshot()
    if (declared && !live) h.local.pop()
    if (!declared && live) h.local.push(h.cua)
    const sections = declared || live ? [] : [{ name: 'computer-use:dsh-cua', order: 100, text: 'Computer use instructions.' }]
    const decision = await h.step({ toolStep, sections })
    assert.deepEqual([decision.kind, h.starts.length, h.admissions.length], ['reject', 0, 0])
    assert.deepEqual(h.attempts(), counted(0))
  })
}

test('P2: omitted cap admits freely and exposes no measurements', () => {
  const h = rc10Host({ strict: false })
  for (let i = 0; i < 3; i++) h.stream()
  assert.equal(h.admissions.length, 3)
  assert.deepEqual(h.attempts(), { enabled: false, limit: null, used: null, remaining: null, blocked: null })
})

test('P2: reserve before re-entry, never refund failure, count only actual limit refusals', () => {
  const h = rc10Host({ strict: false, maxHostModelAttempts: 2 })
  const snapshots = [], failure = new Error('synthetic downstream failure')
  assert.throws(() => h.stream({}, () => {
    snapshots.push(h.attempts())
    h.stream({ sessionId: 'other' })
    snapshots.push(h.attempts())
    assert.throws(() => h.stream(), limit)
    throw failure
  }), e => e === failure)
  assert.throws(() => h.stream(), limit)
  assert.deepEqual(h.admissions.map(o => o.sessionId), [h.agent.id, 'other'])
  assert.deepEqual([...snapshots, h.attempts()], [counted(1), counted(2), counted(2, 2)])
})
