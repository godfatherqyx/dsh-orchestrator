import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT_TOOL } from '../src/contract.js'
import { rc10Host, target } from './helpers/rc10-host.mjs'

const denied = e => e instanceof Error && !(e instanceof TypeError) && /^ORCHESTRATOR_/.test(e.code)
  && e.code !== 'ORCHESTRATOR_REQUEST_LIMIT'
const contract = tools => tools.find(t => t.name === CONTRACT_TOOL)
const cua = { name: 'cua_run_code', description: 'Desktop control', parameters: { type: 'object', properties: {} } }

function baseline(options) {
  options.toolHistory = { tools: structuredClone(options.tools), updates: [] }
}

function update(options, type, additions) {
  const messageId = 'registry-write'
  options.toolHistory.updates.push({ messageId, additions })
  options.messages.push({ role: 'developer', id: messageId, source: { kind: 'tool-registry' },
    content: [{ type, toolName: 'write' }] })
}

function withAddition(options) {
  baseline(options)
  const { tools } = options.toolHistory
  update(options, 'tool-addition', tools.splice(tools.findIndex(t => t.name === 'write'), 1))
}

test('P0: a legal call id cannot mask a later off-list name, but stale events do not trip the guard', async () => {
  const h = rc10Host()
  assert.equal((await h.step()).kind, 'enter')
  assert.equal((await h.step()).kind, 'enter')
  const args = { file_path: target }, callId = 'reused'
  h.event('tool/call', { step: 2, name: 'read', callId, arguments: JSON.stringify(args) })
  assert.equal(h.guard(h.execution('read', args, { callId })), undefined)
  const offList = { name: cua.name, callId, arguments: '{}' }
  h.event('tool/call', { ...offList, step: 1 })
  assert.deepEqual(h.cancels, [])
  h.event('tool/call', { ...offList, step: 2 })
  assert.equal(h.cancels.length, 1)
  assert.equal(h.cancels[0].kind, 'hook')
  assert.equal(h.signal.reason, h.cancels[0])
})

test('P1: an unmarked frozen twin cannot take the loop ticket or enter the quota gate', async () => {
  const h = rc10Host({ maxHostModelAttempts: 1 })
  let twinError
  const outcome = await h.step({ beforeStream(options) {
    try { h.stream({ ...options }) } catch (error) { twinError = error }
  } }).catch(error => error)
  assert.equal(h.streams.length, 2)
  const [twin, loop] = h.streams
  assert.deepEqual([twin.loop, loop.loop], [false, true])
  assert.ok(Object.isFrozen(twin.options) && Object.isFrozen(loop.options))
  assert.notEqual(twin.options, loop.options)
  assert.deepEqual(twin.options, loop.options)
  for (const key of ['signal', 'tools', 'messages']) assert.equal(twin.options[key], loop.options[key])
  assert.ok(denied(twinError), 'the auxiliary call itself must be refused synchronously')
  assert.equal(twin.forwarded, false)
  if (outcome instanceof Error) {
    assert.ok(denied(outcome))
    assert.deepEqual([h.cancels.length, loop.forwarded, h.admissions.length], [1, false, 0])
  } else {
    assert.deepEqual([outcome.kind, loop.forwarded, h.admissions.length], ['enter', true, 1])
    assert.equal(h.admissions[0], loop.options)
  }
})

test('P1: strict mode cannot trust a stream without the loop verifier', async () => {
  const h = rc10Host({ missing: 'isAgentLoopRequest' })
  const outcome = await h.step().catch(error => error)
  if (outcome instanceof Error) assert.ok(denied(outcome))
  else assert.deepEqual([outcome.kind, h.starts], ['reject', []])
  assert.ok(h.streams.every(trace => !trace.forwarded))
  assert.deepEqual(h.admissions, [])
})

test('P1 control: the loop verifier is not required outside strict mode', async () => {
  const h = rc10Host({ strict: false, missing: 'isAgentLoopRequest' })
  assert.equal((await h.step()).kind, 'enter')
  h.stream()
  assert.deepEqual(h.streams.map(s => s.loop), [true, false])
  assert.equal(h.admissions.length, 2)
})

for (const [scenario, project] of [['current tools only', undefined], ['coherent registry addition', withAddition]]) {
  test(`P1 control: ${scenario} reaches the provider on both initial attempt and retry`, async () => {
    const h = rc10Host()
    assert.equal((await h.step({ project })).kind, 'enter')
    await h.attempt({ project })
    assert.deepEqual(h.starts, [1])
    assert.equal(h.admissions.length, 2)
    assert.ok(h.streams.every(trace => trace.loop && trace.forwarded))
    assert.equal(h.admissions[0].toolHistory?.updates.length, project ? 1 : undefined)
    assert.deepEqual(h.admissions[1].toolHistory, h.admissions[0].toolHistory)
    assert.deepEqual(h.cancels, [])
  })
}

for (const [scenario, setup, corrupt] of [
  ['extra CUA in historical baseline', baseline, o => o.toolHistory.tools.push(cua)],
  ['extra CUA only in additions', withAddition, o => o.toolHistory.updates[0].additions.push(cua)],
  ['same-name contract schema drift', baseline, o => { contract(o.toolHistory.tools).parameters.properties.action.enum.pop() }],
  ['same-name addition schema drift', withAddition, o => { o.toolHistory.updates[0].additions[0].parameters.properties.content.type = 'number' }],
  ['removal inconsistent with current write', baseline, o => update(o, 'tool-removal', [])],
  ['runtime context drift', null, o => { o.messages.find(m => m.source?.kind === 'runtime-context').content[0].text = cua.name }],
  ['system drift', null, o => { o.messages.find(m => m.role === 'system').content[0].text = cua.name }],
]) {
  test(`P1 projection: ${scenario} after agent/request cannot reach next`, async () => {
    const h = rc10Host()
    await assert.rejects(h.step({ sections: [{ name: 'rules', text: 'Local work only.' }],
      contexts: [{ name: 'workspace', text: 'Create a notice.' }],
      project(options) { setup?.(options); corrupt(options) },
    }), denied)
    assert.deepEqual(h.starts, [1])
    assert.deepEqual(h.streams.map(s => [s.loop, s.forwarded]), [[true, false]])
    assert.deepEqual(h.admissions, [])
  })
}

test('P1 control: a same-turn role change redeclares the contract and resets the history baseline', async () => {
  let role = 'planner_plan'
  const h = rc10Host({ getContractToolRole: () => role })
  const definitions = []
  for (const [nextRole, action] of [['planner_plan', 'submit'], ['executor_bound', 'escalate']]) {
    role = nextRole
    assert.equal((await h.step({ project: baseline })).kind, 'enter')
    const options = h.admissions.at(-1), live = h.tools.get(CONTRACT_TOOL, h.agent)
    assert.ok(h.execution(CONTRACT_TOOL, { action }).toolStep.declares(live))
    assert.deepEqual(live.parameters.properties.action.enum, [action])
    assert.deepEqual(contract(options.tools).parameters, live.parameters)
    assert.deepEqual(options.toolHistory, { tools: options.tools, updates: [] })
    definitions.push(live)
  }
  assert.notEqual(definitions[0], definitions[1])
  assert.notDeepEqual(contract(h.admissions[0].tools).parameters, contract(h.admissions[1].tools).parameters)
  assert.deepEqual([h.starts, h.admissions.length, h.cancels], [[1, 2], 2, []])
})
