import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONTRACT_TOOL } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { decide } from '../src/decision.js'
import { ObservationStore } from '../src/observation-store.js'
import { HANDBACK_TOOL, HANDOFF_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

async function createP0Harness(dir, {
  contractMode = 'on',
  contractLongCheckPauseMaxMs = 600000,
  plannerAvailable = true,
  withObservations = false,
} = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  const observations = withObservations ? new ObservationStore({ storageDir: dir }) : null
  await store.load()

  store.updateGlobal({
    defaultEnabled: true,
    contractMode,
    executionMode: 'auto',
    planner: PLANNER,
    executor: EXECUTOR,
    finalReview: 'off',
  })

  const llm = {
    listProviders: () => (plannerAvailable ? [{ id: 'openai' }, { id: 'workbuddy' }] : [{ id: 'workbuddy' }]),
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }

  const controller = new OrchestratorController({
    store,
    llm,
    contracts,
    observations,
    contractLongCheckPauseMaxMs,
  })

  const aListeners = new Map()
  const steered = []
  const followups = []
  let curModel = { ...PLANNER }
  const agent = {
    id: 'sess-p0-correctness',
    cwd: dir,
    session: { id: 'sess-p0-correctness', header: { cwd: dir } },
    model: {
      current: () => curModel,
      select: (sel) => { curModel = sel },
    },
    steer: (msg) => steered.push(msg),
    followup: (msg) => followups.push(msg),
    ctx: {
      tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      on(ev, fn) {
        if (!aListeners.has(ev)) aListeners.set(ev, [])
        aListeners.get(ev).push(fn)
        return () => {}
      },
      async emitPreStep(payload) {
        let decision = { kind: 'proceed', messages: [] }
        for (const fn of (aListeners.get('agent/pre-step') || [])) {
          decision = await fn(payload, async () => decision)
        }
        return decision
      },
      async emitTurnStopping(payload) {
        let cont = false
        for (const fn of (aListeners.get('agent/turn-stopping') || [])) {
          const r = await fn(payload)
          if (r === true) cont = true
        }
        return cont
      },
    },
  }

  controller.onAgentCreated(agent)
  for (const fn of [
    ['agent/inbox/claimed', (p) => controller.onInboxClaimed(p.agent, p.message, p.turn)],
    ['agent/pre-step', (p, next) => controller.onPreStep(p, next)],
    ['agent/turn-stopping', (p) => controller.onTurnStopping(p)],
  ]) {
    if (!aListeners.has(fn[0])) aListeners.set(fn[0], [])
    aListeners.get(fn[0]).push(fn[1])
  }

  const emitRead = (callId, toolName, argsObj, { isError = false, repairCode = null, structured = null } = {}) => {
    controller.onSessionEvent(agent.session, {
      type: 'tool/call',
      data: { callId, name: toolName, arguments: JSON.stringify(argsObj) },
    })
    if (structured) {
      controller.onToolResult({ agent, callId }, structured)
    }
    controller.onSessionEvent(agent.session, {
      type: 'tool/result',
      data: {
        callId,
        isError,
        ...(repairCode ? { error: { code: repairCode } } : {}),
      },
    })
  }

  const emitCheckBash = (callId, command, resultPayload, { repairCode = null } = {}) => {
    controller.onSessionEvent(agent.session, {
      type: 'tool/call',
      data: { callId, name: 'bash', arguments: JSON.stringify({ command }) },
    })
    if (resultPayload !== null) {
      controller.onToolResult({ agent, callId }, resultPayload)
    }
    controller.onSessionEvent(agent.session, {
      type: 'tool/result',
      data: {
        callId,
        isError: Boolean(resultPayload?.isError),
        ...(repairCode ? { error: { code: repairCode } } : {}),
        ...(resultPayload?.error ? { error: resultPayload.error } : {}),
      },
    })
  }

  return {
    store,
    contracts,
    observations,
    controller,
    agent,
    steered,
    followups,
    getModel: () => curModel,
    emitRead,
    emitCheckBash,
    flush: async () => {
      await store.flush()
      await contracts.flush()
      await observations?.flush?.()
    },
  }
}

test('P0-1 Read Evidence: file_path & filePath equivalent after success; unreturned/failed/partial/stale/post-write excluded; ownerDecision.reasonCodes logged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p0-1-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const submitArgs = {
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node -e "process.exit(0)"' }],
    }

    // 1. Equivalent successful reads (`file_path` vs `filePath`) -> identical `self` routing & reasonCodes
    for (const key of ['file_path', 'filePath']) {
      const h = await createP0Harness(dir, { withObservations: true })
      h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)
      h.emitRead(`r-${key}`, key === 'file_path' ? 'read' : 'read_file', { [key]: join(dir, 'a.js') })
      const sub = await h.controller.executeContract(submitArgs, { agent: h.agent })
      assert.equal(sub.ok, true)
      assert.equal(sub.owner, 'self', `expected self for ${key}`)
      const rt = h.controller._runtimeFor(h.agent.id)
      assert.deepEqual(rt.lastOwnerDecision?.reasonCodes, ['grounded_local_1_to_2_targets'])
      const obs = await h.observations.readSession(h.agent.id)
      assert.ok(obs.observations.some((o) => o.kind === 'contract_owner_decision' && o.owner === 'self' && o.reasonCodes.includes('grounded_local_1_to_2_targets')))
      await h.flush()
    }

    // 2. Unreturned, failed, TOOL_NOT_STARTED, partial read, and stale prior-turn read MUST NOT count -> inline
    const hBad = await createP0Harness(dir, { withObservations: true })
    hBad.controller.onInboxClaimed(hBad.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)
    // Partial read
    hBad.emitRead('r-part', 'read', { file_path: join(dir, 'a.js'), offset: 1, limit: 5 })
    // Failed read
    hBad.emitRead('r-fail', 'read', { file_path: join(dir, 'a.js') }, { isError: true })
    // TOOL_NOT_STARTED read
    hBad.emitRead('r-notstarted', 'read', { file_path: join(dir, 'a.js') }, { repairCode: 'TOOL_NOT_STARTED' })
    // Unreturned read (tool/call without tool/result)
    hBad.controller.onSessionEvent(hBad.agent.session, {
      type: 'tool/call',
      data: { callId: 'r-pending', name: 'read', arguments: JSON.stringify({ file_path: join(dir, 'a.js') }) },
    })

    const subInline = await hBad.controller.executeContract(submitArgs, { agent: hBad.agent })
    assert.equal(subInline.ok, true)
    assert.equal(subInline.owner, 'inline')
    const rtBad = hBad.controller._runtimeFor(hBad.agent.id)
    assert.deepEqual(rtBad.lastOwnerDecision?.reasonCodes, ['target_not_read_or_grounded'])

    // Late read result arriving AFTER submit cannot rewrite earlier ownerDecision
    hBad.controller.onSessionEvent(hBad.agent.session, { type: 'tool/result', data: { callId: 'r-pending', isError: false } })
    assert.deepEqual(rtBad.lastOwnerDecision?.reasonCodes, ['target_not_read_or_grounded'])
    assert.equal(subInline.owner, 'inline')

    // 3. New turn resets previous turn reads; modified file invalidates read evidence
    hBad.controller.onInboxClaimed(hBad.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 2)
    hBad.emitRead('r-ok-2', 'read', { file_path: join(dir, 'a.js') })
    assert.equal(hBad.controller._runtimeFor(hBad.agent.id).readFilesInTurn.has('a.js'), true)
    hBad.controller.onInboxClaimed(hBad.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 3)
    assert.equal(hBad.controller._runtimeFor(hBad.agent.id).readFilesInTurn.has('a.js'), false)

    await hBad.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('P0-2 Anti-Spin 6/12: logical-step aggregation, replay dedupe, progress filters, long-check pause+timeout, and pre-step adjudication/pause', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p0-2-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = await createP0Harness(dir, { contractLongCheckPauseMaxMs: 30, withObservations: true })
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix a.js' }] }, 1)

    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      writeTargets: ['a.js'],
      replanIf: ['Need guidance'],
      items: [{ id: 'it-1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(sub.owner, 'inline')

    // Helper: run one logical step with repeated unchanged read (or parallel reads)
    const runSpinStep = async (stepNum, { parallel = false, bindIdem = false, sameRewrite = false, repeatFail = false } = {}) => {
      const pre = await h.agent.ctx.emitPreStep({ agent: h.agent, messages: [], step: stepNum, signal: new AbortController().signal })
      if (pre.kind === 'reject') return pre
      if (bindIdem) {
        await h.controller.executeContract({ action: 'bind', taskId: sub.taskId, contractRev: sub.contractRev, bindings: [{ id: 'c1', command: 'npm test' }] }, { agent: h.agent })
      } else if (sameRewrite) {
        h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: `w-${stepNum}`, name: 'edit_file', arguments: JSON.stringify({ path: 'a.js' }) } })
        h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: `w-${stepNum}`, isError: false } })
      } else if (repeatFail) {
        h.emitCheckBash(`cf-${stepNum}`, 'npm test', { output: { exitCode: 1, stdout: 'same failure', stderr: '' }, isError: true })
      } else {
        h.emitRead(`er-${stepNum}-a`, 'read', { file_path: join(dir, 'a.js') })
        if (parallel) {
          h.emitRead(`er-${stepNum}-b`, 'read', { file_path: join(dir, 'a.js') })
        }
      }
      h.controller.onSessionEvent(h.agent.session, { type: 'step/end', data: { step: stepNum } })
      return pre
    }

    // Step 1: initial read of a.js IS progress (0); Step 2..7: 6 no-progress steps (including parallel reads, idempotent bind, identical rewrite, repeated fail!)
    await runSpinStep(1)
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 0)
    await runSpinStep(2, { parallel: true })
    // Duplicate step/end replay for step 2 must NOT double-count
    h.controller.onSessionEvent(h.agent.session, { type: 'step/end', data: { step: 2 } })
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 1)

    await runSpinStep(3, { bindIdem: true })
    await runSpinStep(4, { sameRewrite: true })
    await runSpinStep(5, { repeatFail: true }) // 1st failure on workRev -> counts as new signal (resets to 0!)
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 0)

    // Now run 6 consecutive no-progress steps (steps 6..11 -> count 1..6)
    for (let s = 6; s <= 10; s += 1) {
      const pre = await runSpinStep(s, { repeatFail: s === 10 }) // repeated identical fail does NOT reset!
      assert.equal(pre.messages.some((m) => String(m.content?.[0]?.text || '').includes('anti-spin')), false)
    }
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 5)
    await runSpinStep(11) // 5 -> 6 triggers nudge!
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 6)

    // Pre-step 12 injects single anti-spin nudge while staying on Executor
    const pre12 = await runSpinStep(12)
    assert.equal(pre12.messages.filter((m) => String(m.content?.[0]?.text || '').includes('anti-spin')).length, 1)
    assert.equal(h.getModel().model, EXECUTOR.model)

    // Active long check pauses spin count until timeout
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: 'long-1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    h.controller.onSessionEvent(h.agent.session, { type: 'step/end', data: { step: 13 } })
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 7) // step 12 counted 6->7; step 13 paused at 7

    await new Promise((r) => setTimeout(r, 45))
    h.controller.onSessionEvent(h.agent.session, { type: 'step/end', data: { step: 14 } })
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 8) // pause timed out -> resumed counting

    // Finish long check as same failure, then advance to 12 -> switches to Planner & injects adjudicate notice
    h.controller.onToolResult({ agent: h.agent, callId: 'long-1' }, { output: { exitCode: 1, stdout: 'same failure', stderr: '' }, isError: true })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: 'long-1', isError: true } })
    for (let s = 15; s <= 18; s += 1) {
      await runSpinStep(s)
    }
    assert.equal(h.controller._runtimeFor(h.agent.id).contractStepsWithoutProgress, 12)
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')
    assert.equal(h.getModel().model, PLANNER.model)

    const preAdj = await h.agent.ctx.emitPreStep({ agent: h.agent, messages: [], step: 19, signal: new AbortController().signal })
    assert.equal(preAdj.kind, 'proceed')
    assert.ok(preAdj.messages.some((m) => String(m.content?.[0]?.text || '').includes('contract adjudicate')))

    // Second 12-step spin when adjudicate quota is exhausted pauses & rejects next step
    const sub2 = await h.controller.executeContract({
      action: 'submit',
      taskId: sub.taskId,
      plan: 'Retry a.js',
      writeTargets: ['a.js'],
      replanIf: ['Need guidance'],
      items: [{ id: 'it-1', quote: 'Fix a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(sub2.ok, true)
    let rejected = null
    for (let s = 20; s <= 35; s += 1) {
      const pre = await runSpinStep(s)
      if (pre.kind === 'reject') {
        rejected = pre
        break
      }
    }
    assert.ok(rejected, 'expected pre-step rejection after second 12-step spin')
    assert.equal(rejected.kind, 'reject')
    assert.equal(rejected.reason, 'contract_spin_paused')
    const ledger = await h.contracts.readCommitted(h.agent.id)
    assert.equal(ledger.workStatus, 'paused')
    assert.ok(ledger.riskIds.includes('spin_escalated'))

    // Aborted pre-step after spin pause must not dispatch extra adjudicate/nudge notices
    const ac = new AbortController()
    ac.abort()
    h.controller._runtimeFor(h.agent.id).contractPendingSpinAdjudicate = { steps: 12, taskId: sub.taskId, generation: 1 }
    const abortedPre = await h.agent.ctx.emitPreStep({ agent: h.agent, messages: [], step: 36, signal: ac.signal })
    assert.equal(abortedPre.kind, 'proceed')
    assert.equal(abortedPre.messages.length, 0)

    await h.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('P0-3 User Interrupt & Host Cancel: read-only snapshot preserved, admitted tools consistent, non-stop prose not misclassified, explicit cancel 0 extra calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p0-3-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = await createP0Harness(dir)
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)

    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      replanIf: ['If uncertain'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(sub.owner, 'inline')

    // Executor modifies a.js and fails c1
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: 'e1', name: 'edit_file', arguments: JSON.stringify({ path: 'a.js' }) } })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: 'e1', isError: false } })
    h.emitCheckBash('b1', 'npm test', { output: { exitCode: 1, stdout: 'fail' }, isError: true })

    // User interrupts with "不要停止，继续执行" (contains 停止 but is NOT an OS cancel!)
    const sid = h.agent.id
    const running = h.contracts.getCached(sid)
    const handoffsAtInterrupt = h.store.getSession(sid).totalHandoffs
    const steersAtInterrupt = h.steered.length
    const followupsAtInterrupt = h.followups.length
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: '不要停止，继续执行并顺便检查边界' }] }, 2)
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')
    // Read-only guard remains active in planning
    const guardRes = h.controller.checkGuard({ name: 'edit_file', agent: h.agent, args: { path: 'a.js' } })
    assert.ok(guardRes?.reason, 'Planning read-only guard must stay active after interrupt')

    const pre = await h.agent.ctx.emitPreStep({ agent: h.agent, messages: [], step: 1, signal: new AbortController().signal })
    const noticeText = String(pre.messages.at(-1)?.content?.[0]?.text || '')
    assert.match(noticeText, /Modified files \(1\): a\.js/)
    assert.match(noticeText, /c1:failed/)
    assert.match(noticeText, /不要停止，继续执行/)
    assert.match(noticeText, /orchestrator_contract/)
    assert.doesNotMatch(noticeText, /orchestrator_handoff_to_executor/)
    assert.equal(h.controller.isToolAdmitted(CONTRACT_TOOL, h.agent), true)
    assert.equal(h.controller.isToolAdmitted(HANDOFF_TOOL, h.agent), false)
    assert.equal(h.controller.isToolAdmitted(HANDBACK_TOOL, h.agent), true)

    // This pre-step only yields to microtasks. Submit snapshots the old cache before
    // the interrupt's async file write can finish, then reads behind it in the queue.
    assert.equal(h.contracts.getCached(sid), running)
    assert.equal(running.workStatus, 'running')
    const continuation = {
      action: 'submit',
      plan: 'Continue a.js',
      writeTargets: ['a.js'],
      replanIf: ['If uncertain'],
      items: [{ id: 'it-1', quote: '不要停止，继续执行', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }
    const stale = await h.controller.executeContract(continuation, { agent: h.agent })
    assert.equal(stale.ok, false)
    assert.equal(stale.error, 'Contract ledger changed during submission; no execution authorized.')
    assert.equal(h.store.getSession(sid).phase, 'planning')
    assert.equal(h.store.getSession(sid).totalHandoffs, handoffsAtInterrupt)
    assert.equal(h.getModel().model, PLANNER.model)
    assert.equal(h.steered.length, steersAtInterrupt)
    assert.equal(h.followups.length, followupsAtInterrupt)
    const rt = h.controller._runtimeFor(sid)
    assert.equal(rt.contract, null)
    assert.equal(rt.contractTracker, null)
    assert.equal(rt.contractPendingAction, null)
    assert.equal(rt.contractPendingActionId, null)

    // Verify the original task on disk before the Planner proposes the requested boundary checks.
    const interrupted = await new ContractStore({ storageDir: dir }).loadSession(sid)
    assert.equal(interrupted.taskId, sub.taskId)
    assert.equal(interrupted.workStatus, 'paused')
    assert.equal(interrupted.outcome, 'user_interrupt')
    assert.deepEqual(interrupted.riskIds, ['user_interrupt'])
    assert.equal(interrupted.pendingActionId, null)
    const resumed = await h.controller.executeContract({
      ...continuation,
      plan: 'Continue a.js and check boundary cases',
    }, { agent: h.agent })
    assert.equal(resumed.ok, true, resumed.error)
    assert.equal(resumed.owner, 'inline')
    assert.equal(h.store.getSession(sid).phase, 'executing')

    // Explicit host cancel (`turn/end` `aborted`) fires 0 steer/followup calls and persists paused/cancelled
    const steerBefore = h.steered.length
    const followupBefore = h.followups.length
    h.controller.onSessionEvent(h.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    assert.equal(h.steered.length, steerBefore)
    assert.equal(h.followups.length, followupBefore)
    assert.equal(h.store.getSession(h.agent.id).phase, 'planning')
    await h.flush()
    const ledger = await h.contracts.readCommitted(h.agent.id)
    assert.equal(ledger.taskId, resumed.taskId)
    assert.equal(ledger.workStatus, 'paused')
    assert.ok(ledger.riskIds.includes('cancelled'))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('P0-4 Strict Boolean judgment: rejects non-boolean strings/numbers, false without checks, and prevents judgment:true from masking failed checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p0-4-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = await createP0Harness(dir)
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)

    for (const badVal of ['review', 'false', 1]) {
      const res = await h.controller.executeContract({
        action: 'submit',
        plan: 'Update a.js',
        writeTargets: ['a.js'],
        items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', judgment: badVal }],
        checks: [],
      }, { agent: h.agent })
      assert.equal(res.ok, false)
      assert.match(res.error, /items\[0\]\.judgment/)
      assert.match(res.error, /must be a boolean/i)
    }

    const resFalseNoChecks = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', judgment: false }],
      checks: [],
    }, { agent: h.agent })
    assert.equal(resFalseNoChecks.ok, false)
    assert.match(resFalseNoChecks.error, /needs at least one check id or judgment: true/)

    // judgment: true + checks: ['c1'] -> failed check surfaces as failed (not masked), passing check keeps judgment_pending
    const subBoth = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      replanIf: ['Need input'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['c1'], judgment: true }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(subBoth.ok, true)
    h.emitCheckBash('b1', 'npm test', { output: { exitCode: 1, stdout: 'fail' }, isError: true })
    assert.equal(h.controller._runtimeFor(h.agent.id).contractTracker.summarize().itemStates[0].status, 'failed')
    h.emitCheckBash('b2', 'npm test', { output: { exitCode: 0, stdout: 'ok' }, isError: false })
    assert.equal(h.controller._runtimeFor(h.agent.id).contractTracker.summarize().itemStates[0].status, 'judgment_pending')
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), false)
    const ledger = await h.contracts.readCommitted(h.agent.id)
    assert.equal(ledger.outcome, 'settle_partial')

    await h.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('P0-5 Verification Env Block: sandbox startup failure triggers pause_env(env_blocked) without supplement retry; distinct from exit_nonzero/policy/timeout/bg/missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p0-5-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = await createP0Harness(dir, { withObservations: true })
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Verify a.js' }] }, 1)

    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Verify a.js',
      writeTargets: ['a.js'],
      replanIf: ['If blocked'],
      items: [{ id: 'it-1', quote: 'Verify a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(sub.ok, true)

    // Host reports sandbox backend failure without process exitCode -> env_blocked -> pause_env (0 steers!)
    h.emitCheckBash('b-env', 'npm test', {
      isError: true,
      error: { code: 'SANDBOX_UNAVAILABLE', message: 'Error: sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host' },
      content: [{ type: 'text', text: 'sandbox-exec: sandbox_apply: Operation not permitted' }],
    })
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), false)
    assert.equal(h.steered.length, 0)
    await h.flush()
    const ledger = await h.contracts.readCommitted(h.agent.id)
    assert.equal(ledger.outcome, 'pause_env')
    assert.equal(ledger.verificationStatus, 'unverified')
    assert.ok(ledger.riskIds.includes('env_blocked'))

    // Contrast categories: normal non-zero exit (even mentioning "sandbox" in stdout!) MUST be exit_nonzero, NOT env_blocked
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Verify a.js' }] }, 2)
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Verify a.js',
      writeTargets: ['a.js'],
      replanIf: ['If blocked'],
      items: [{ id: 'it-1', quote: 'Verify a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    h.emitCheckBash('b-nz', 'npm test', {
      isError: true,
      output: { exitCode: 1, stdout: 'sandbox integration test failed at assertion 3', stderr: '' },
    })
    const chk = h.controller._runtimeFor(h.agent.id).contractTracker.checks.get('c1')
    assert.equal(chk.status, 'failed')
    assert.equal(chk.envBlocked, false)
    assert.equal(chk.execCategory, 'exit_nonzero')

    assert.equal(decide({ envBlocked: true, checks: [{ id: 'c1', command: 'npm test', status: 'unknown', envBlocked: true }] }).action, 'pause_env')
    assert.equal(decide({ checks: [{ id: 'c1', command: 'npm test', status: 'unknown', execCategory: 'timed_out', envBlocked: false }] }).action, 'executor_supplement_checks')

    await h.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
