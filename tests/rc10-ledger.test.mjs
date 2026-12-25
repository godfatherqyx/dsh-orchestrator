import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { ContractStore } from '../src/contract-store.js'
import { CONTRACT_TOOL } from '../src/contract.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'
import { rc10Host } from './helpers/rc10-host.mjs'

const sid = 'rc10-ledger', turn = 1
const route = model => ({ provider: 'local', model })
const revision = r => [r.taskId, r.generation, r.contractRev, r.workRev]
const llm = { listProviders: () => [{ id: 'local' }] }
const user = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

async function fixture(t, mode = 'running') {
  const root = await realpath(tmpdir())
  const dir = await mkdtemp(join(root, 'rc10-ledger-'))
  const store = new OrchestratorStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  t.after(async () => {
    assert.equal(await realpath(dir), dir)
    assert.equal(dirname(dir), root)
    assert.match(basename(dir), /^rc10-ledger-[A-Za-z0-9]{6}$/)
    await cleanupTempDir(dir, [store, contracts])
  })
  const cwd = join(dir, 'workspace')
  await mkdir(cwd)
  await store.load()
  store.updateGlobal({ defaultEnabled: true, contractMode: 'on', finalReview: 'always',
    planner: route('planner'), executor: route('executor'), fallbackExecutor: route('fallback'), reviewer: route('reviewer') })
  const controller = new OrchestratorController({ store, contracts, llm })
  const destination = join(cwd, 'notice.txt')
  const host = rc10Host({ id: sid, destination, controller, store, contracts })
  const { agent, abort, signal, cancels, continuations, event } = host
  const end = kind => event('turn/end', { reason: { kind, ...(kind === 'error' ? { message: '429 synthetic' } : {}) } })
  const stop = () => host.agentEvent('agent/turn-stopping')
  const progress = () => controller.getTaskProgress(sid, id => id === sid)
  const cold = async () => {
    await contracts.readCommitted(sid)
    await contracts.flush()
    return new ContractStore({ storageDir: dir }).loadSession(sid)
  }
  const contract = async args => {
    const callId = args.action
    event('tool/call', { callId, name: CONTRACT_TOOL, arguments: JSON.stringify(args) })
    const res = await controller.executeContract(args, { agent, callId, signal })
    assert.equal(res.ok, true, res.error)
    return res
  }
  const text = mode === 'approved' ? 'Reply with a notice' : 'Create notice.txt'
  host.agentEvent('agent/inbox/claimed', { message: user(text) })
  if (mode !== 'empty') {
    const file = mode !== 'approved'
    const sub = await contract({ action: 'submit', plan: text, writeTargets: file ? ['notice.txt'] : [], review: 'required',
      items: [{ id: 'notice', quote: text, expect: text, verifyBy: 'reviewer', ...(file ? { deliverAt: 'notice.txt' } : {}) }] })
    assert.equal(sub.owner, 'inline')
    assert.equal(contracts.getCached(sid).workStatus, 'running')
    if (mode === 'pending') await contract({ action: 'escalate', reason: 'scope', summary: 'Needs a decision' })
    if (mode === 'approved') {
      assert.equal(await stop(), true)
      await contract({ action: 'review', verdict: 'approved' })
      continuations.length = 0 // The authorized review dispatch preceded the violation.
    }
  }

  const step = mode === 'empty' ? 1 : 2
  const decision = await host.step({ number: step, text })
  assert.equal(decision.kind, 'enter')
  assert.equal(host.admissions.length, 1)
  const callId = 'outside', args = { file_path: 'other.txt', content: 'never dispatched' }
  const replay = () => host.guard(host.execution('write', args, { callId }))
  function refuse() {
    // Real call-side tracking may advance workRev even when no write body runs.
    event('tool/call', { step, callId, name: 'write', arguments: JSON.stringify(args) })
    const active = controller.runtime.get(sid).contract
    const expected = active && revision(active)
    assert.ok(replay()?.reason)
    assert.equal(cancels.length, 1)
    assert.equal(cancels[0].kind, 'hook')
    assert.equal(signal.reason, cancels[0])
    return expected
  }
  return { dir, destination, controller, host, contracts, store, abort, cancels, continuations, event, refuse, replay, end, stop, progress, cold }
}

function checkViolation(record, expected) {
  assert.deepEqual(revision(record), expected)
  assert.equal(record.workStatus, 'paused')
  assert.equal(record.outcome, 'guard_violation')
  assert.notEqual(record.verificationStatus, 'verified')
  assert.equal(record.riskIds.filter(id => id === 'guard_violation').length, 1)
}

for (const reason of ['aborted', 'error']) {
  test(`P0 ledger: synchronous refusal wins over immediate turn/end ${reason} and late callbacks`, async t => {
    const h = await fixture(t)
    const expected = h.refuse()
    h.end(reason) // No await: cancel and fallback must see the stop before the ledger commit.
    assert.deepEqual(h.continuations, [])
    const first = await h.cold()
    checkViolation(first, expected)
    assert.ok(h.replay()?.reason)
    h.event('tool/result', { callId: 'outside', name: 'write', isError: true })
    h.end('aborted')
    h.end('error')
    assert.notEqual(await h.stop(), true)
    assert.deepEqual(await h.cold(), first)
    assert.deepEqual(h.continuations, [])
    assert.equal(h.cancels.length, 1)
    assert.deepEqual(h.progress(), { v: 1, stage: 'guard_stopped', verified: 0, total: 1, complete: false })
  })
}

test('P0 ledger: guard stop preserves the real unresolved escalation and its spent quota', async t => {
  const h = await fixture(t, 'pending')
  const before = await h.cold()
  assert.ok(before.pendingActionId)
  const expected = h.refuse()
  h.end('aborted')
  const after = await h.cold()
  assert.equal(after.pendingActionId, before.pendingActionId)
  assert.deepEqual(after.remainingActions, before.remainingActions)
  assert.deepEqual(after.settledActionIds, before.settledActionIds)
  checkViolation(after, expected)
  assert.equal(h.progress().stage, 'guard_stopped')
})

test('P0 ledger: a verified settlement already writing cannot overwrite a guard stop', async t => {
  const h = await fixture(t, 'approved')
  const atomic = h.contracts._atomicWrite.bind(h.contracts)
  let expected
  h.contracts._atomicWrite = async (file, json) => {
    if (!expected && JSON.parse(json).workStatus === 'done') expected = h.refuse()
    return atomic(file, json)
  }
  assert.equal(await h.stop(), false)
  assert.ok(expected, 'exercise an actual in-flight done commit')
  checkViolation(await h.cold(), expected)
  assert.deepEqual(h.continuations, [])
  assert.equal(h.progress().stage, 'guard_stopped')
  assert.equal(h.progress().complete, false)
})

test('P0 ledger: before submission the turn stops without inventing a contract', async t => {
  const h = await fixture(t, 'empty')
  assert.equal(h.refuse(), null)
  h.end('aborted')
  assert.equal(await h.cold(), null)
  assert.deepEqual(h.continuations, [])
  assert.notEqual(h.progress()?.complete, true)
})

test('P0 ledger: failed atomic write remains stopped and reports the uncommitted result', async t => {
  const h = await fixture(t)
  const before = await h.cold()
  const failed = t.mock.method(h.contracts, '_atomicWrite', async () => { throw new Error('synthetic ledger failure') })
  h.refuse()
  h.end('error')
  assert.deepEqual(await h.cold(), before)
  assert.ok(failed.mock.callCount() > 0)
  assert.deepEqual(h.continuations, [])
  assert.deepEqual(h.progress(), { v: 1, stage: 'guard_stopped', verified: null, total: null, complete: false })
  assert.ok(h.store.getSession(sid).history.some(e => e.type === 'guard_violation' && e.reason === 'persist_failed'))
})

test('P0 control: ordinary user abort retains cancellation semantics', async t => {
  const h = await fixture(t)
  h.abort.abort({ kind: 'user' })
  h.end('aborted')
  const record = await h.cold()
  assert.deepEqual([record.workStatus, record.outcome], ['paused', 'pause'])
  assert.ok(record.riskIds.includes('cancelled'))
  assert.ok(!record.riskIds.includes('guard_violation'))
  assert.notEqual(h.progress()?.stage, 'guard_stopped')
  assert.deepEqual([h.cancels, h.continuations], [[], []])
})

test('P0 control: an executor error without a violation really can schedule fallback', async t => {
  const h = await fixture(t)
  h.end('error')
  assert.equal(h.continuations.length, 1)
  assert.equal(h.cancels.length, 0)
})

test('P0 ledger: dispatch abort re-enters turn/end before the pending body returns', async t => {
  const h = await fixture(t)
  const caller = new AbortController()
  const exec = h.host.execution('read', { file_path: h.destination }, { signal: caller.signal })
  assert.equal(h.host.guard(exec), undefined)
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  const ends = []
  const pending = h.host.execute(exec, ({ signal }) => {
    signal.addEventListener('abort', () => { ends.push('aborted'); h.end('aborted') }, { once: true })
    ready.resolve(true)
    return release.promise
  })
  let expected
  try {
    assert.equal(await Promise.race([ready.promise, pending.then(() => false)]), true)
    expected = h.refuse()
    assert.deepEqual(ends, ['aborted'], 'the fused signal must synchronously reach the pending body')
    assert.equal(caller.signal.aborted, false)
  } finally {
    release.resolve({ content: [] })
    await pending
  }
  checkViolation(await h.cold(), expected)
  assert.equal(h.progress().stage, 'guard_stopped')
  assert.deepEqual(h.continuations, [])
})

test('P0 ledger: cold reconciliation recognizes only the stopped task, not the first new user', async t => {
  const h = await fixture(t)
  const expected = h.refuse()
  h.end('aborted')
  checkViolation(await h.cold(), expected)
  await h.store.flush()
  const store = new OrchestratorStore({ storageDir: h.dir }), contracts = new ContractStore({ storageDir: h.dir })
  trackDirStores(h.dir, [store, contracts])
  await store.load()
  const controller = new OrchestratorController({ store, contracts, llm })
  controller.reconcileColdRestart()
  const progress = () => controller.getTaskProgress(sid, id => id === sid)
  checkViolation(contracts.getCached(sid), expected)
  assert.deepEqual(progress(), { v: 1, stage: 'guard_stopped', verified: null, total: null, complete: false })
  const fresh = rc10Host({ id: sid, firstTurn: turn + 1, destination: h.destination, store, contracts, controller })
  assert.equal(progress().stage, 'guard_stopped')
  fresh.agentEvent('agent/inbox/claimed', { message: user('Explain a different topic') })
  assert.notEqual(progress()?.stage, 'guard_stopped')
  assert.notEqual(progress()?.complete, true)
})

test('P0 ledger: stop inside beginAction preserves the debit and only manual abandonment clears it', async t => {
  const h = await fixture(t)
  const before = await h.cold(), actionId = 'in-flight-escalation'
  const atomic = h.contracts._atomicWrite.bind(h.contracts)
  let expected
  h.contracts._atomicWrite = async (file, json) => {
    if (!expected && JSON.parse(json).pendingActionId === actionId) expected = h.refuse()
    return atomic(file, json)
  }
  const begun = await h.contracts.beginAction(sid, actionId, 'escalate')
  assert.equal(begun.ok, true, begun.error)
  assert.ok(expected, 'the new pending row must already own the writer when the guard fires')
  h.end('aborted')
  const stopped = await h.cold()
  checkViolation(stopped, expected)
  assert.equal(stopped.pendingActionId, actionId)
  assert.deepEqual(stopped.remainingActions, { ...before.remainingActions, escalate: before.remainingActions.escalate - 1 })
  assert.deepEqual(stopped.settledActionIds, before.settledActionIds)
  const identity = { taskId: stopped.taskId, generation: stopped.generation }
  const settled = await h.contracts.settleAction(sid, actionId, {}, identity)
  assert.deepEqual([settled.ok, settled.error], [false, 'guard_violation'])
  assert.equal(await h.contracts.saveSession(sid, before), false)
  assert.deepEqual(await h.cold(), stopped)
  const result = await h.controller.reconcileContractPendingAction(sid, { mode: 'abandon', actionId, ...identity })
  assert.equal(result.ok, true, result.error)
  const after = await h.cold()
  assert.deepEqual([after.pendingActionId, after.workStatus, after.verificationStatus], [null, 'abandoned', 'unverified'])
  assert.equal(after.reconciledActions.at(-1).actionId, actionId)
  assert.deepEqual(after.remainingActions, stopped.remainingActions)
  assert.deepEqual(h.continuations, [])
})
