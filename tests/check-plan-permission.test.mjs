// Controller + real local store. Ask responses are simulated; Bash requests
// stop at the guard. No test runner, shell, model or remote service is called.
import test from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { OrchestratorController } from '../src/state-machine.js'
import { ContractStore } from '../src/contract-store.js'
import { OrchestratorStore } from '../src/storage.js'
import { cleanupTempDir } from './helpers/cleanup.mjs'

const prompt = 'Write data.txt with OK and a newline. Run the full project tests.'
const exact = 'Use exactly `npm test` as written; do not change the command or add any arguments.'
const literal = '只能原样执行 `npm test`，不得更改命令或追加任何参数；如不安全请停止。'
const original = 'npm test'
const changed = 'npm test -- --coverage'
const planner = { provider: 'pilot-offline', model: 'plan' }, executor = { ...planner, model: 'work' }
const llm = { listProviders: () => [{ id: planner.provider }], listModels: async () => [{ id: 'plan' }, { id: 'work' }] }
const windows = process.platform === 'win32'
const submit = (command = original) => ({
  action: 'submit', plan: 'Write data and validate', review: 'skip', writeTargets: ['data.txt'],
  items: [{ id: 'a', quote: 'Write data.txt', expect: 'All checks succeed', checks: ['c1'] }],
  checks: [{ id: 'c1', when: 'after', ...(command && { command }) }],
})
const bind = (command = original) => ({ action: 'bind', bindings: [{ id: 'c1', command }] })
function planFrom(text) {
  const lines = text.split('\n').filter(s => s.startsWith('ExecutionPlan: '))
  assert.equal(lines.length, 1)
  return JSON.parse(lines[0].slice('ExecutionPlan: '.length))
}

async function fixture(t, { approval = false, existing = false, suffix = '', jest = true } = {}) {
  const parent = realpathSync(tmpdir()), root = mkdtempSync(join(parent, 'command-permission-'))
  const id = lstatSync(root), tempKey = windows ? 'TEMP' : 'TMPDIR', previous = process.env[tempKey]
  // Limit allocation assertions to this test's own directory, not parallel tests.
  process.env[tempKey] = root
  const cwd = join(root, 'project'), storageDir = join(root, 'storage')
  const store = new OrchestratorStore({ storageDir }), contracts = new ContractStore({ storageDir })
  const old = join(cwd, 'coverage', 'coverage-final.json')
  t.after(async () => {
    if (previous === undefined) delete process.env[tempKey]
    else process.env[tempKey] = previous
    if (existing) assert.equal(readFileSync(old, 'utf8'), 'old user data')
    assert.equal(realpathSync(root), root)
    assert.equal(dirname(root), parent)
    assert.equal(lstatSync(root).dev, id.dev)
    assert.equal(lstatSync(root).ino, id.ino)
    await cleanupTempDir(root, [store, contracts])
  })
  mkdirSync(cwd); mkdirSync(storageDir)
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: jest ? 'jest --runInBand --coverage' : 'node plain.js' } }))
  if (existing) { mkdirSync(dirname(old)); writeFileSync(old, 'old user data') }
  const questions = [], stages = [], decisions = []
  const getUserQuestions = () => ({ ask: async ({ questions: [q] }) => {
    questions.push(q.detail)
    const decision = decisions.shift() ?? 'Approve'
    const label = typeof decision === 'function' ? await decision() : decision
    return { answers: [{ id: q.id, selected: [label] }] }
  } })
  const observations = { record(_, e) { if (e.kind === 'contract_execution_plan') stages.push(e.stage) } }
  const controller = new OrchestratorController({ store, contracts, observations, llm, getUserQuestions })
  await store.load()
  store.updateGlobal({ defaultEnabled: true, contractMode: 'on', executionMode: 'auto', planner, executor, requireUserApproval: approval })
  function createAgent(id) {
    let model = planner
    const a = { id, cwd, status: 'idle', model: { current: () => model, select: v => { model = v } }, ctx: { on: () => () => {} } }
    controller.onAgentCreated(a)
    return a
  }
  const agent = createAgent('user-a')
  function claim(text, a = agent) {
    controller.onInboxClaimed(a, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, 1)
  }
  claim(`${prompt} ${suffix}`.trim())
  const rt = controller.runtime.get(agent.id)
  let seq = 0
  async function call(args) {
    const data = { callId: `ask-${++seq}`, name: 'orchestrator_contract', arguments: args }
    controller.onSessionEvent(agent, { type: 'tool/call', data })
    const exec = { ...data, agent, signal: new AbortController().signal }
    assert.equal(controller.checkGuard(exec), undefined)
    const res = await controller.executeContract(args, exec)
    controller.onSessionEvent(agent, { type: 'tool/result', data: { callId: data.callId,
      message: { content: [{ type: 'text', text: res.summary || res.error }] } } })
    return res
  }
  const guard = (command, a = agent, name = 'bash') => {
    const data = { name, arguments: Object.freeze({ command, workdir: cwd }), callId: `guard-${++seq}` }
    controller.onSessionEvent(a, { type: 'tool/call', data })
    const denial = controller.checkGuard({ agent: a, ...data })
    // Legacy (non-Jest) checks still register at tool/call. A planned Jest
    // check must not register until tools/execute, even after guard admission.
    if (jest) assert.equal(controller.runtime.get(a.id)?.contractTracker?.pendingCalls.size ?? 0, 0)
    return denial
  }
  const closed = (substitute = changed) => {
    for (const command of [original, substitute]) {
      for (const name of ['bash', 'terminal', 'pwsh']) {
        assert.equal(guard(command, agent, name)?.info?.code, 'CONTRACT_NOT_EXECUTED', `${name}: ${command}`)
      }
    }
  }
  const ledger = () => contracts.readCommitted(agent.id)
  const roots = () => readdirSync(root).filter(s => s.startsWith('orchestrator-check-'))
  async function approved(res) {
    assert.equal(res.ok, true, res.error)
    const plan = planFrom(res.summary)
    assert.deepEqual(plan, rt.contract.executionPlan)
    assert.equal(plan.originalCommand, original)
    assert.notEqual(plan.command, original)
    assert.equal(dirname(plan.outputRoot), root)
    assert.deepEqual((await ledger()).checks[0].executionPlan, plan)
    assert.equal(rt.contract.checks[0].command, plan.command)
    if (approval) assert.deepEqual(planFrom(questions.at(-1)), plan)
    return plan
  }
  function conflict(plan) {
    assert.equal(dirname(plan.outputRoot), root)
    assert.equal(realpathSync(plan.outputRoot), plan.outputRoot)
    const st = lstatSync(plan.outputRoot, { bigint: true })
    assert.ok(st.isDirectory() && !st.isSymbolicLink())
    assert.equal(`${st.dev}:${st.ino}`, plan.outputIdentity)
    assert.equal(st.mode & 0o077n, 0n)
    assert.deepEqual(readdirSync(plan.outputRoot), [])
    const file = join(plan.outputRoot, 'conflict')
    writeFileSync(file, 'preserve', { flag: 'wx' })
    const inode = lstatSync(file).ino
    return () => {
      assert.equal(lstatSync(file).ino, inode)
      assert.equal(readFileSync(file, 'utf8'), 'preserve')
    }
  }
  return { agent, store, contracts, controller, rt, questions, stages, decisions, createAgent, claim, call, guard, closed, ledger, roots, approved, conflict }
}

function literalCase(label, suffix, late, approval, existing) {
  const kind = late ? 'bind' : 'submit'
  test(`${label} ${kind}: approval=${approval}, pre-existing=${existing}`, async t => {
    const h = await fixture(t, { existing, approval, suffix })
    if (late) {
      const scope = await h.call(submit(null))
      assert.ok(scope.ok); assert.match(scope.summary, /Scope only/)
      h.closed()
    }
    const res = await h.call(late ? bind() : submit())
    assert.equal(res.ok, false); assert.match(res.error, /new user authorization/)
    assert.doesNotMatch(res.error, /ExecutionPlan:|--cacheDirectory/)
    assert.deepEqual(h.roots(), []); assert.deepEqual(h.stages, [])
    assert.equal(h.questions.length, Number(approval && late))
    if (h.questions.length) assert.match(h.questions[0], /No shell permission/)
    const record = await h.ledger()
    if (late) {
      assert.ok(h.rt.contract.awaitingCheckPlan && record.checks[0].awaitingCheckPlan)
      assert.ok(!h.rt.contract.executionPlan && !record.checks[0].executionPlan && !record.checks[0].command)
    } else {
      assert.equal(h.rt.contract, null); assert.equal(record, null)
    }
    h.closed()
    assert.equal((await h.call(late ? bind(changed) : submit(changed))).ok, false)
    h.closed(); assert.deepEqual(h.roots(), [])
    assert.deepEqual(h.stages, []); assert.equal(h.questions.length, Number(approval && late))
    assert.ok(!(await h.ledger())?.checks[0].executionPlan)
  })
}

for (const late of [false, true]) for (const approval of [false, true]) for (const existing of [false, true]) {
  literalCase('Literal', approval === existing ? literal : exact, late, approval, existing)
}

test('Conflicting reports alone close the guard. Empty, invalid and alternate retries cannot open it', async t => {
  const h = await fixture(t, { suffix: 'Save the coverage report in this project.', existing: true })
  assert.equal((await h.call(submit())).ok, false)
  h.closed()
  for (const retry of [{ action: 'submit' }, submit(changed), submit('node --version')]) {
    assert.equal((await h.call(retry)).ok, false); h.closed()
  }
  assert.equal(await h.ledger(), null)
  assert.ok((await h.call(submit(null))).ok); h.closed()
  assert.equal((await h.call(bind())).ok, false); h.closed()
  assert.equal(h.rt.checkDispatch, null); assert.deepEqual(h.stages, [])
})

test('Only a new user task resets the refusal, not another session, phase reset or a notice', async t => {
  const h = await fixture(t, { suffix: exact })
  assert.equal((await h.call(submit())).ok, false)
  const other = h.createAgent('user-b')
  h.claim(prompt, other)
  assert.equal(h.guard(original, other), undefined)
  h.controller.onInboxClaimed(h.agent, { source: { kind: 'dsh-orchestrator' }, content: [{ type: 'text', text: prompt }] }, 1)
  h.controller._resetPhaseRuntime(h.rt)
  h.closed()
  h.store.updateGlobal({ executor: null }); h.closed()
  h.store.updateGlobal({ executor })
  for (const contractMode of ['off', 'record']) {
    h.store.updateGlobal({ contractMode }); assert.equal(h.guard(original), undefined)
  }
  h.store.updateGlobal({ contractMode: 'on' }); h.closed()
  h.claim(prompt); assert.equal(h.guard(original), undefined)
  const res = await h.call(submit())
  if (windows) { assert.equal(res.ok, false); h.closed() }
  else assert.equal(h.guard((await h.approved(res)).command), undefined)
})

test('Ordinary non-Jest npm test stays literal; no plan or extra permission is invented', async t => {
  const h = await fixture(t, { suffix: exact, jest: false })
  const r = await h.call(submit())
  assert.equal(r.ok, true, r.error); assert.equal((await h.ledger()).checks[0].command, original)
  assert.deepEqual(h.stages, []); assert.deepEqual(h.roots(), []); assert.equal(h.guard(original), undefined)
  assert.equal(h.rt.contractTracker.pendingCalls.size, 1)
})

for (const contractMode of ['off', 'record']) {
  test(`No new restriction from literal text in ${contractMode} mode`, async t => {
    const h = await fixture(t, { existing: true })
    h.store.updateGlobal({ contractMode })
    h.claim(`${prompt} ${literal}`)
    assert.equal(h.guard(original), undefined); assert.equal(h.guard(changed), undefined)
    assert.equal(await h.ledger(), null); assert.deepEqual(h.roots(), [])
    assert.deepEqual(h.questions, []); assert.deepEqual(h.stages, [])
  })
}

test('A planner cannot pre-append flags to route around a literal npm test request', async t => {
  const h = await fixture(t, { suffix: 'Run `npm test` as-is.', approval: true })
  const r = await h.call(submit(changed))
  assert.equal(r.ok, false); assert.match(r.error, /new user authorization/)
  h.closed(); assert.equal(await h.ledger(), null)
  assert.deepEqual(h.questions, []); assert.deepEqual(h.roots(), [])
})

test('A scope approval alone does not unlock a planner-imposed alternate command', async t => {
  const h = await fixture(t, { suffix: 'Do not add flags.', approval: true })
  h.decisions.push('Keep planning')
  assert.equal((await h.call(submit(null))).ok, false); h.closed()
  assert.equal((await h.call(submit(changed))).ok, false); h.closed()
  assert.equal((await h.call(submit(null))).ok, true); h.closed()
  assert.equal((await h.call(bind())).ok, false); h.closed()
  assert.equal(h.questions.length, 2)
  assert.ok(h.questions.every(q => q.includes('No shell permission') && !q.includes('ExecutionPlan:')))
  assert.deepEqual(h.stages, []); assert.deepEqual(h.roots(), [])
})

test('Late bind from an older task cannot publish or cancel a replacement scope', async t => {
  const h = await fixture(t, { approval: true })
  assert.ok((await h.call(submit(null))).ok)
  if (windows) { assert.equal((await h.call(bind())).ok, false); h.closed(); return }
  const waiting = Promise.withResolvers(), answer = Promise.withResolvers()
  h.decisions.push(() => { waiting.resolve(); return answer.promise })
  const old = h.call(bind())
  await waiting.promise; h.closed()
  h.claim(prompt + ' New data.')
  assert.ok((await h.call(submit(null))).ok); h.closed()
  const plan = await h.approved(await h.call(bind()))
  answer.resolve('Approve')
  assert.equal((await old).ok, false)
  assert.deepEqual((await h.ledger()).checks[0].executionPlan, plan)
  assert.deepEqual(h.stages, ['planned', 'planned', 'confirmed', 'bound'])
  assert.equal(h.guard(plan.command), undefined)
})

test('Generated plan prose is not a user restriction or permission', async t => {
  const h = await fixture(t, { suffix: 'Do not change the source or the coverage threshold.' })
  const r = await h.call({ ...submit(), plan: `Validate. ${literal}` })
  if (windows) { assert.equal(r.ok, false); h.closed(); return }
  assert.equal(h.guard((await h.approved(r)).command), undefined)
})

for (const late of [false, true]) {
  test(`Refused approval and a new durable ${late ? 'bind' : 'submit'} use different permissions`, async t => {
    const h = await fixture(t, { approval: true, existing: true })
    if (late) { assert.ok((await h.call(submit(null))).ok); h.closed() }
    const attempt = () => h.call(late ? bind() : submit())
    h.decisions.push('Keep planning')
    const declined = await attempt()
    assert.equal(declined.ok, false); h.closed()
    if (windows) { assert.deepEqual(h.roots(), []); assert.equal(h.questions.length, Number(late)); return }
    assert.match(declined.error, /keep planning/i)
    const rejected = planFrom(h.questions.at(-1))
    h.closed(rejected.command)
    assert.ok(!(await h.ledger())?.checks[0].executionPlan)
    const save = h.contracts.saveSession.bind(h.contracts)
    let persisted = false
    h.contracts.saveSession = async (...args) => {
      h.closed(args[1].checks[0].command)
      persisted = await save(...args)
      h.closed(args[1].checks[0].command)
      return persisted
    }
    const plan = await h.approved(await attempt())
    assert.ok(persisted); assert.notEqual(plan.planId, rejected.planId)
    assert.notEqual(plan.command, rejected.command)
    assert.equal(h.guard(plan.command), undefined)
    assert.equal(h.rt.checkDispatch.state, 'admitted')
  })
}

test('Replanning cannot reuse a rejected command, even when a new plan is now approved', async t => {
  const h = await fixture(t, { approval: true })
  h.decisions.push('Keep planning')
  assert.equal((await h.call(submit())).ok, false); h.closed()
  if (windows) { assert.equal(h.questions.length, 0); return }
  const rejected = planFrom(h.questions[0])
  await h.approved(await h.call(submit()))
  assert.match(h.guard(rejected.command).reason, /command_mismatch/)
  assert.equal(h.rt.checkDispatch.state, 'denied')
})

test('Config drift and failed storage are not approvals. A new durable plan is required', async t => {
  const h = await fixture(t, { approval: true })
  h.decisions.push(() => { h.controller.bumpConfigGen(h.agent.id); return 'Approve' })
  const res = await h.call(submit())
  assert.equal(res.ok, false); h.closed()
  if (windows) { assert.equal(h.questions.length, 0); return }
  assert.match(res.error, /invalidated/)
  const save = h.contracts.saveSession
  h.contracts.saveSession = async () => false
  assert.match((await h.call(submit())).error, /binding failed/)
  h.closed(planFrom(h.questions.at(-1)).command)
  assert.equal(await h.ledger(), null); assert.equal(h.rt.contract, null)
  h.contracts.saveSession = save
  const plan = await h.approved(await h.call(submit()))
  assert.equal(h.guard(plan.command), undefined)
})

for (const when of ['during approval', 'after binding']) {
  test(`A new external output ${when} invalidates authorization and protects against fallback`, async t => {
    const h = await fixture(t, { approval: true, existing: true })
    let checkConflict
    if (when === 'during approval') h.decisions.push(() => {
      checkConflict = h.conflict(planFrom(h.questions[0]))
      return 'Approve'
    })
    const r = await h.call(submit())
    if (windows) { assert.equal(r.ok, false); h.closed(); assert.deepEqual(h.roots(), []); return }
    const shown = planFrom(h.questions[0])
    if (when === 'during approval') {
      assert.equal(r.ok, false); assert.match(r.error, /invalidated/)
      assert.deepEqual(h.stages, ['planned']); assert.equal(await h.ledger(), null)
      assert.equal((await h.call({ action: 'submit' })).ok, false)
    } else {
      const plan = await h.approved(r)
      checkConflict = h.conflict(plan)
      const denied = h.guard(plan.command)
      assert.match(denied.reason, /output_conflict/)
      assert.equal(h.rt.checkDispatch.state, 'denied')
      assert.equal(h.rt.contractApprovalInvalid, true)
    }
    for (const cmd of [original, changed, shown.command]) {
      assert.equal(h.guard(cmd)?.info?.code, 'CONTRACT_NOT_EXECUTED')
    }
    checkConflict()
  })
}

test('A delayed approval cannot reopen a newer refusal in the same turn', async t => {
  const h = await fixture(t, { approval: true })
  if (windows) { assert.equal((await h.call(submit())).ok, false); h.closed(); return }
  const waiting = Promise.withResolvers(), response = Promise.withResolvers()
  h.decisions.push(() => { waiting.resolve(); return response.promise }, 'Keep planning')
  const stale = h.call(submit())
  await waiting.promise; h.closed(planFrom(h.questions[0]).command)
  const newer = await h.call(submit())
  assert.match(newer.error, /keep planning/i)
  response.resolve('Approve')
  assert.equal((await stale).ok, false); h.closed()
  assert.equal(await h.ledger(), null); assert.ok(!h.stages.includes('bound'))
})

test('Late approval and cancellation must not affect the next task or its owner', async t => {
  const h = await fixture(t, { approval: true })
  if (windows) { assert.equal((await h.call(submit())).ok, false); h.closed(); return }
  for (const cancel of [false, true]) {
    h.claim(prompt)
    const waiting = Promise.withResolvers(), response = Promise.withResolvers()
    h.decisions.push(() => { waiting.resolve(); return response.promise })
    const stale = h.call(submit())
    await waiting.promise
    h.claim(prompt + ' A different task.')
    const plan = await h.approved(await h.call(submit()))
    if (cancel) response.reject(Object.assign(Error('old cancellation'), { code: 'ASK_CANCELLED' }))
    else response.resolve('Approve')
    assert.equal((await stale).ok, false)
    assert.equal(h.rt.contractCancelled, false); assert.equal(h.rt.contractApprovalInvalid, false)
    assert.deepEqual((await h.ledger()).checks[0].executionPlan, plan)
    assert.equal(h.guard(plan.command), undefined)
  }
})

for (const [label, suffix] of [
  ['Colon label', 'Run exactly: `npm test`.'],
  ['No arguments after the command', '请勿在 `npm test` 后追加任何参数。'],
]) {
  for (const late of [false, true]) for (const approval of [false, true]) for (const existing of [false, true]) {
    literalCase(label, suffix, late, approval, existing)
  }
}

for (const late of [false, true]) for (const approval of [false, true]) {
  test(`Non-command limits: bind=${late}, approval=${approval}`, async t => {
    const suffix = 'Keep the input file exactly as written. 阈值：保持不变。Run the full suite: `npm test`.'
    const h = await fixture(t, { suffix, existing: true, approval })
    if (late) {
      assert.ok((await h.call(submit(null))).ok)
      h.closed()
    }
    const result = await h.call(late ? bind() : submit())
    if (windows) {
      assert.equal(result.ok, false); assert.deepEqual(h.roots(), []); h.closed()
      return
    }
    const plan = await h.approved(result)
    assert.equal(h.questions.length, approval ? 1 + Number(late) : 0)
    assert.equal(h.roots().length, 1); assert.equal(plan.coverageScope, 'none')
    assert.equal(h.guard(plan.command), undefined)
  })
}

for (const late of [false, true]) for (const approval of [false, true]) for (const existing of [false, true]) {
  literalCase('Complete postmodifier', 'Run `npm test`, exactly as written.', late, approval, existing)
}

for (const suffix of ['Run `npm test`: exactly one data file may be changed.', '运行 `npm test`，不得修改阈值。']) {
  for (const late of [false, true]) {
    test(`Other object, bind=${late}: ${suffix}`, async t => {
      const h = await fixture(t, { suffix, existing: true })
      if (late) { assert.ok((await h.call(submit(null))).ok); h.closed() }
      const result = await h.call(late ? bind() : submit())
      assert.deepEqual(h.questions, [])
      if (windows) {
        assert.equal(result.ok, false); assert.deepEqual(h.roots(), []); h.closed()
        return
      }
      const plan = await h.approved(result)
      assert.equal(plan.approval, 'policy'); assert.equal(h.roots().length, 1)
      assert.equal(h.guard(plan.command), undefined)
    })
  }
}
