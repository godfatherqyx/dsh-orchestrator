import test from 'node:test'
import assert from 'node:assert/strict'
import { rc10Host, target } from './helpers/rc10-host.mjs'

const write = { file_path: target, content: 'notice' }
const outside = { ...write, file_path: 'other.txt' }
const unknown = { step: 1, name: 'cua_run_code', callId: 'unknown', arguments: '{}' }
const independent = () => new AbortController().signal

async function active() {
  const h = rc10Host()
  assert.equal((await h.step()).kind, 'enter')
  assert.equal(h.admissions.length, 1)
  return h
}

async function noDispatch(h, exec) {
  let bodies = 0
  const result = await h.execute(exec, () => { bodies++; return { content: [] } })
  assert.equal(bodies, 0)
  assert.equal(result?.isError, true)
}

test('P0: an explicit off-list tool/call stops synchronously even if native lookup skips every guard', async () => {
  const h = await active()
  h.event('tool/call', unknown)
  assert.equal(h.cancels.length, 1)
  assert.equal(h.cancels[0].kind, 'hook')
  assert.equal(h.signal.reason, h.cancels[0])
  h.event('tool/call', unknown)
  h.event('tool/result', { ...unknown, isError: true })
  await noDispatch(h, h.execution('write', write, { signal: independent() }))
  assert.equal(h.cancels.length, 1)
})

test('P0 control: ordinary refusal, create collision and late off-list step events do not stop a live step', async () => {
  const h = await active()
  const call = { step: 1, name: 'write', arguments: JSON.stringify(write) }
  h.event('tool/call', { ...call, callId: 'approval' })
  h.event('tool/result', { ...call, callId: 'approval', isError: true, error: { message: 'Approval declined' } })
  h.event('tool/call', { ...call, callId: 'collision' })
  const exec = h.execution('write', write, { callId: 'collision' })
  assert.equal(h.guard(exec), undefined)
  const intent = await h.execute(exec, live => h.intent(live, async () => undefined))
  assert.deepEqual(intent, { kind: 'createIfAbsent' })
  h.event('tool/result', { ...call, callId: 'collision', isError: true, error: { message: 'File exists' } })
  assert.equal((await h.step()).kind, 'enter')
  h.event('tool/call', unknown) // step 1 is no longer active
  assert.equal(h.check('write', write), undefined)
  assert.deepEqual(h.cancels, [])
})

test('P0: a suspended write-intent cannot hand back a create grant after another call trips the guard', async () => {
  const h = await active()
  const exec = h.execution('write', write, { signal: independent() })
  assert.equal(h.guard(exec), undefined)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let grants = 0
  const pending = h.execute(exec, async live => {
    const intent = await h.intent(live, () => { entered.resolve(true); return release.promise })
    grants++
    return intent
  })
  try {
    assert.equal(await Promise.race([entered.promise, pending.then(() => false)]), true)
    assert.ok(h.check('write', outside)?.reason)
  } finally {
    release.resolve({ kind: 'createIfAbsent' })
    await assert.rejects(pending, e => e instanceof Error && !(e instanceof TypeError))
  }
  assert.equal(grants, 0)
  assert.equal(h.cancels.length, 1)
})

test('P0: throwing cancel leaves dispatch locked even across Agent replacement', async () => {
  const h = await active()
  let attempts = 0
  h.agent.cancel = () => { attempts++; throw new Error('synthetic cancel failure') }
  assert.ok(h.check('write', outside)?.reason)
  assert.equal(h.signal.aborted, false)
  assert.ok(h.check('write', write)?.reason)
  await noDispatch(h, h.execution('write', write))
  h.nextTurn(true)
  assert.equal((await h.step()).kind, 'reject')
  assert.deepEqual([attempts, h.starts, h.admissions.length], [1, [1], 1])
})

for (const origin of ['old step', 'old turn', 'retired Agent with same id', 'unobserved snapshot', 'no provenance']) {
  test(`P0: ${origin} cannot dispatch or cancel the current step`, async () => {
    const h = await active()
    const late = h.execution('write', write, { signal: independent() })
    if (origin === 'no provenance') delete late.toolStep
    else if (origin === 'unobserved snapshot') late.toolStep = h.snapshot()
    else {
      assert.equal(h.guard(late), undefined) // queued while valid, evaluated again only at dispatch
      if (origin !== 'old step') h.nextTurn(origin === 'retired Agent with same id')
      assert.equal((await h.step({ number: origin === 'old step' ? 2 : 1 })).kind, 'enter')
      if (origin === 'old turn') h.event('tool/call', { ...unknown, turn: 1 })
      if (origin === 'retired Agent with same id') h.event('tool/call', unknown, late.agent.session)
    }
    await noDispatch(h, late)
    assert.ok(h.guard({ ...late, arguments: outside, signal: independent() })?.reason)
    assert.deepEqual(h.cancels, [])
    const live = h.execution('read', { file_path: target }, { signal: independent() })
    assert.equal(h.guard(live), undefined)
    let bodies = 0
    await h.execute(live, () => { bodies++; return { content: [] } })
    assert.equal(bodies, 1)
  })
}

test('P0: unregistered bare batch without cancel or toolStep is not a standalone bypass', async () => {
  const h = rc10Host({ registered: false, missing: 'cancel' })
  const exec = h.execution('write', write)
  assert.equal(exec.agent.cancel, undefined)
  assert.equal(exec.toolStep, undefined)
  assert.ok(h.guard(exec)?.reason)
  await noDispatch(h, exec)
  assert.deepEqual(h.cancels, [])
})
