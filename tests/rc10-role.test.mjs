import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { CONTRACT_TOOL } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { buildPlanningNudge, HANDOFF_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { cleanupTempDir } from './helpers/cleanup.mjs'
import { rc10Host } from './helpers/rc10-host.mjs'

const sid = 'rc10-role', text = 'Create notice.txt'
const route = model => ({ provider: 'local', model })
const revision = r => [r.taskId, r.generation, r.contractRev, r.workRev]

async function fixture(t, { strict = true, executorNudgeAfterSteps } = {}) {
  const root = await realpath(tmpdir())
  const dir = await mkdtemp(join(root, 'rc10-role-'))
  const store = new OrchestratorStore({ storageDir: dir }), contracts = new ContractStore({ storageDir: dir })
  t.after(async () => {
    assert.equal(await realpath(dir), dir)
    assert.equal(dirname(dir), root)
    assert.match(basename(dir), /^rc10-role-[A-Za-z0-9]{6}$/)
    await cleanupTempDir(dir, [store, contracts])
  })
  const cwd = join(dir, 'workspace'), destination = join(cwd, 'notice.txt')
  await mkdir(cwd)
  await store.load()
  store.updateGlobal({ defaultEnabled: true, contractMode: strict ? 'on' : 'off', finalReview: 'always',
    planner: route('planner'), executor: route('executor'), fallbackExecutor: route('fallback'), reviewer: route('reviewer') })
  const controller = new OrchestratorController({ store, contracts, executorNudgeAfterSteps,
    llm: { listProviders: () => [{ id: 'local' }] } })
  const host = rc10Host({ strict, id: sid, destination, controller, store, contracts })
  host.agentEvent('agent/inbox/claimed', { message: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  return { host, controller, store, contracts, dir, destination }
}

function call(host, exec) {
  assert.ok(exec.toolStep.declares(exec.definition))
  const info = { step: host.starts.at(-1), callId: exec.callId, name: exec.name }
  host.event('tool/call', { ...info, arguments: JSON.stringify(exec.arguments) })
  return info
}

async function allowed(host, exec, body) {
  const info = call(host, exec)
  assert.equal(host.guard(exec), undefined)
  const result = await host.execute(exec, body)
  assert.notEqual(result?.isError, true)
  host.event('tool/result', { ...info, isError: false })
  return result
}

async function enter(host, number) {
  const decision = await host.step({ text })
  assert.equal(decision.kind, 'enter', `step ${number}: ${decision.reason}`)
  assert.equal(host.starts.at(-1), number)
  assert.equal(host.admissions.length, number)
}

async function submit({ host, controller, store, contracts, destination }) {
  await enter(host, 1)
  assert.equal(controller.getContractToolRole(host.agent), 'planner_plan')
  const submit = host.execution(CONTRACT_TOOL, { action: 'submit', plan: text, writeTargets: ['notice.txt'], review: 'required',
    items: [{ id: 'notice', quote: text, expect: text, verifyBy: 'reviewer', deliverAt: 'notice.txt' }] })
  const queued = host.execution('write', { file_path: destination, content: 'notice' })
  assert.equal(queued.toolStep, submit.toolStep)
  const result = await allowed(host, submit, live => controller.executeContract(live.arguments, live))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.owner, 'inline')
  assert.equal(contracts.getCached(sid).workStatus, 'running')
  assert.equal(store.getSession(sid).phase, 'executing')
  assert.equal(controller.getContractToolRole(host.agent), 'executor_bound')
  assert.equal(queued.toolStep.declares(host.tools.get(CONTRACT_TOOL, host.agent)), false)
  return queued
}

async function freshWrite(h) {
  const queued = await submit(h)
  await enter(h.host, 2)
  const fresh = h.host.execution('write', queued.arguments)
  assert.notEqual(fresh.toolStep, queued.toolStep)
  assert.equal(fresh.definition, queued.definition)
  assert.ok(fresh.toolStep.declares(h.host.tools.get(CONTRACT_TOOL, h.host.agent)))
  assert.deepEqual(h.host.admissions.map(o => o.model), ['planner', 'executor'])
  return fresh
}

// Simulate the post-approval path only. No approval service or file provider runs.
const writeProbe = (host, trace, during) => async live => {
  trace.push('body')
  const intent = await host.intent(live, async () => { trace.push('intent'); await during?.() })
  trace.push('grant')
  return intent
}

test('P0: a Planner batch cannot borrow Executor write authority from its own inline submit', async t => {
  const h = await fixture(t)
  const { host, controller, contracts } = h
  const queued = await submit(h)
  call(host, queued)
  const expected = revision(controller.runtime.get(sid).contract)
  const refusal = host.guard(queued), trace = []
  // Even a dispatch already in the queue must not reach the mock body.
  const result = await host.execute(queued, writeProbe(host, trace))
  assert.ok(refusal?.reason, 'the exact approved target is still a Planner-originated write')
  assert.deepEqual(trace, [])
  assert.equal(result.isError, true)
  assert.equal(host.cancels.length, 1)
  assert.equal(host.cancels[0].kind, 'hook')
  assert.equal(host.signal.reason, host.cancels[0])
  assert.equal((await host.step()).kind, 'reject')
  host.event('turn/end', { reason: { kind: 'aborted' } })
  await contracts.readCommitted(sid)
  await contracts.flush()
  const stopped = await new ContractStore({ storageDir: h.dir }).loadSession(sid)
  assert.deepEqual(revision(stopped), expected)
  assert.deepEqual([stopped.workStatus, stopped.outcome], ['paused', 'guard_violation'])
  assert.notEqual(stopped.verificationStatus, 'verified')
  assert.deepEqual([host.starts, host.admissions.length, host.cancels.length, host.continuations], [[1], 1, 1, []])
})

test('P0 control: a fresh Executor step may request exclusive creation of that same target', async t => {
  const h = await fixture(t), trace = []
  const exec = await freshWrite(h)
  call(h.host, exec)
  assert.equal(h.host.guard(exec), undefined)
  assert.deepEqual(await h.host.execute(exec, writeProbe(h.host, trace)), { kind: 'createIfAbsent' })
  assert.deepEqual(trace, ['body', 'intent', 'grant'])
  assert.deepEqual(h.host.cancels, [])
})

test('P0: loss of the Executor contract role during awaited write-intent revokes the grant', async t => {
  const h = await fixture(t), trace = []
  const exec = await freshWrite(h)
  call(h.host, exec)
  assert.equal(h.host.guard(exec), undefined)
  let role
  const probe = writeProbe(h.host, trace, async () => {
    await Promise.resolve()
    h.store.updateGlobal({ contractMode: 'off' }) // isolated policy drift; write definition and phase stay unchanged
    role = h.controller.getContractToolRole(h.host.agent)
    assert.equal(h.store.getSession(sid).phase, 'executing')
  })
  await assert.rejects(h.host.execute(exec, probe), e => e instanceof Error && !(e instanceof TypeError) && /create-only/i.test(e.message))
  assert.equal(role, null)
  assert.deepEqual(trace, ['body', 'intent'])
  assert.equal(h.host.cancels.length, 1)
})

const read = host => allowed(host, host.execution('read', { file_path: `input-${host.starts.length}.txt` }),
  () => ({ content: [{ type: 'text', text: 'synthetic input' }] }))
const notices = host => host.admissions.flatMap(o => o.messages).filter(m => m.source?.kind === 'dsh-orchestrator')
  .flatMap(m => m.content.map(c => c.text)).join('\n')

for (const strict of [true, false]) {
  test(`P1: fifth Planner request after four reads ${strict ? 'stays strict' : 'keeps the ordinary handoff nudge'}`, async t => {
    const { host } = await fixture(t, { strict })
    for (let step = 1; step <= 4; step++) {
      await enter(host, step)
      await read(host)
    }
    await enter(host, 5)
    assert.deepEqual(host.starts, [1, 2, 3, 4, 5])
    assert.equal(notices(host).includes(HANDOFF_TOOL), !strict)
    assert.deepEqual(host.cancels, [])
  })
}

test('P1: a pending post-answer nudge must not advertise legacy handoff to a strict Planner', async t => {
  const { host, controller } = await fixture(t)
  // A residual notice, not an unauthorized ask_user_question call in this strict step.
  controller.runtime.get(sid).pendingPlanningNudge = { kind: 'post_answer' }
  await enter(host, 1)
  assert.ok(!notices(host).includes(HANDOFF_TOOL))
})

test('P1: Executor pacing cannot inject legacy shell/edit instructions into a strict step', async t => {
  const h = await fixture(t, { executorNudgeAfterSteps: 2 })
  await submit(h)
  await enter(h.host, 2)
  await read(h.host)
  await enter(h.host, 3)
  assert.equal(h.controller.runtime.get(sid).executorStepsInTurn, 2)
  assert.doesNotMatch(notices(h.host), /read\/edit|chain(?:ed)? shell/i)
  assert.deepEqual(h.host.cancels, [])
})

test('P1: an external pre-step hook cannot smuggle the legacy nudge through the strict filter', async t => {
  const { host } = await fixture(t)
  const injected = buildPlanningNudge('post_answer')
  assert.ok(injected.content[0].text.includes(HANDOFF_TOOL))
  let reached = false
  host.agent.ctx.on('agent/pre-step', async (_, next) => {
    const decision = await next()
    reached = true
    return { ...decision, messages: [...decision.messages, injected] }
  })
  assert.equal((await host.step()).kind, 'reject')
  assert.equal(reached, true)
  assert.deepEqual([host.starts, host.admissions], [[], []])
})
