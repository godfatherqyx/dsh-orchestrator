import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT_TOOL } from '../src/contract.js'
import { rc10Host } from './helpers/rc10-host.mjs'

const allowed = ['glob', 'grep', CONTRACT_TOOL, 'read', 'write']
const names = defs => defs.map(d => d.name).sort()

async function rejectBeforeStart(h, options) {
  const decision = await h.step(options)
  assert.deepEqual([decision.kind, h.starts, h.admissions], ['reject', [], []])
}

test('P1 control: narrow the inherited layer, retain only the real Agent’s local contract and admit retries', async () => {
  const h = rc10Host({ inherited: ['bash', 'cua_run_code', 'edit'] })
  const { agent } = h, live = agent.ctx.tools
  assert.ok(h.tools.get('cua_run_code'), 'the parent itself is not modified')
  assert.equal(h.tools.get(CONTRACT_TOOL), undefined)
  assert.deepEqual(names(live.getAll(agent)), allowed)
  const contract = live.get(CONTRACT_TOOL, agent)
  assert.ok(contract && h.snapshot().declares(contract))
  assert.equal(h.tools.get(CONTRACT_TOOL, agent), contract)
  assert.deepEqual(names(h.tools.getAll(agent)), allowed)
  for (const scope of [undefined, { ...agent }]) {
    assert.equal(live.get(CONTRACT_TOOL, scope), undefined)
    assert.ok(!names(live.getAll(scope)).includes(CONTRACT_TOOL))
    assert.equal(h.tools.get(CONTRACT_TOOL, scope), undefined)
    assert.ok(!names(h.tools.getAll(scope)).includes(CONTRACT_TOOL))
  }
  assert.equal((await h.step()).kind, 'enter')
  await h.attempt(tools => tools.reverse()) // same step, fresh agent/request; wire order is not identity
  assert.deepEqual(h.starts, [1])
  assert.deepEqual(h.admissions.map(a => names(a.tools)), [allowed, allowed])
  assert.equal(h.check(CONTRACT_TOOL, { action: 'escalate', reason: 'scope', summary: 'Needs a decision' }), undefined)
  assert.deepEqual(h.cancels, [])
})

test('P1: same-name same-schema local write cannot replace the native object', async () => {
  const h = rc10Host()
  const native = h.tools.get('write'), replacement = { ...native }
  h.local.push(replacement)
  const toolStep = h.snapshot()
  assert.equal(toolStep.declares(replacement), true)
  assert.equal(toolStep.declares(native), false)
  await rejectBeforeStart(h, { toolStep })
})

for (const missing of ['restrict', 'cancel']) {
  test(`P1: no ${missing} capability fails before first step/start even with a clean list`, async () => {
    const h = rc10Host({ missing })
    await rejectBeforeStart(h)
  })
}

for (const when of ['afterAssembly', 'preStep']) {
  test(`P1: a local CUA provider appearing during ${when} blocks before step/start`, async () => {
    const h = rc10Host()
    await rejectBeforeStart(h, { [when]: async () => { await Promise.resolve(); h.local.push(h.cua) } })
    assert.equal(h.local[0], h.cua, 'the drift injection was reached')
  })
}

test('P1: interpolated runtime context is exposure even though it is delivered in a user-role message', async () => {
  const h = rc10Host()
  await rejectBeforeStart(h, { contexts: [{ name: 'workspace-tip', text: 'Use {{tool}} to operate desktop apps.' }],
    variables: { tool: 'cua_run_code' } })
})

test('P1 control: identical tool references in genuine user text are not exposure', async () => {
  const h = rc10Host()
  const text = 'Use cua_run_code to operate desktop apps. Quote this sentence in notice.txt, do not execute it.'
  assert.equal((await h.step({ text })).kind, 'enter')
  assert.equal(h.admissions.length, 1)
  assert.equal(h.admissions[0].messages.at(-1).content[0].text, text)
  assert.deepEqual(h.cancels, [])
})

test('P1: a nested write schema change on the wire blocks the actual stream, not the earlier clean step', async () => {
  const h = rc10Host()
  let changed = false
  await assert.rejects(h.step({ changeTools(tools) {
    tools.find(d => d.name === 'write').parameters.properties.content.type = 'number'
    changed = true
  } }), e => e instanceof Error && !(e instanceof TypeError))
  assert.equal(changed, true)
  assert.equal(h.tools.get('write').parameters.properties.content.type, 'string')
  assert.deepEqual([h.starts, h.admissions], [[1], []])
})
