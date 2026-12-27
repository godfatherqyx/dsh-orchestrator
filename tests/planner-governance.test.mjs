import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import {
  buildProtocolSection,
  checkToolGuard,
  detectMutatingShellCommand,
  matchVerifyCommand,
} from '../src/protocol.js'
import {
  classifyVerifyCommand,
  evaluateExecutionEfficiency,
  resolveExecutionMode,
} from '../src/policy.js'
import { evaluatePairEconomics } from '../src/pricing.js'
import { TelemetryStore } from '../src/telemetry.js'
import { createOrchestratorRemote } from '../src/remote.js'

function createMockLlm() {
  return {
    listProviders: () => [
      { id: 'anthropic', name: 'Anthropic' },
      { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan' },
      { id: 'workbuddy', name: 'WorkBuddy' },
    ],
    listModels: async () => [],
  }
}

function createMockAgent(id, cwd = '/workspace/app') {
  let current = { provider: 'qwen-token-plan-cn', model: 'qwen4-max' }
  const steered = []
  return {
    id,
    status: 'idle',
    session: { id, header: { cwd } },
    model: {
      current: () => current,
      select: (sel) => { current = { ...sel } },
    },
    steer: (msg) => steered.push(msg),
    followup: () => {},
    steered,
  }
}

test('Goal 1: resolveExecutionMode routes compact vs multi-file/large-plan/high-context accurately', () => {
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'auto', requestedMode: '', targetFilesCount: 2, planLength: 400 }),
    { mode: 'inline', reason: 'compact_scope' },
  )
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'auto', requestedMode: '', targetFilesCount: 5, planLength: 400 }),
    { mode: 'isolated', reason: 'multi_file_scope' },
  )
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'auto', requestedMode: '', targetFilesCount: 2, planLength: 2600 }),
    { mode: 'isolated', reason: 'large_plan_scope' },
  )
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'auto', requestedMode: '', lastBilledInput: 110000, autoIsolatedContextTokens: 100000 }),
    { mode: 'isolated', reason: 'high_context' },
  )
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'auto', requestedMode: 'inline', targetFilesCount: 10 }),
    { mode: 'inline', reason: 'planner_inline' },
  )
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'isolated', requestedMode: 'self' }),
    { mode: 'self', reason: 'planner_self' },
  )
})

test('Goal 2: mode "self" unlocks Planner edits for current turn only, suppresses planning nudge, and enforces bounds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-self-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      enforceReadOnlyInPlan: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const controller = new OrchestratorController({ store, llm: createMockLlm(), planNudgeAfterSteps: 2 })
    const agent = createMockAgent('sess-self')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    // Before self-execute: mutating edit and mutating bash are blocked
    assert.ok(controller.checkGuard({ agent, name: 'edit', arguments: {} }))
    assert.ok(controller.checkGuard({ agent, name: 'bash', arguments: { command: 'rm -rf tmp.txt' } }))

    // Rejects mode: "self" when > 5 targetFiles
    const tooBig = await controller.executeHandoff({
      mode: 'self',
      summary: 'Too broad',
      plan: '- Edit 6 files',
      targetFiles: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js'],
    }, { agent, callId: 's0', signal: new AbortController().signal })
    assert.equal(tooBig.handedOff, false)
    assert.match(tooBig.error, /<=5-file/)

    // Valid mode: "self" for aesthetic/UI polish
    const selfRes = await controller.executeHandoff({
      mode: 'self',
      summary: 'Refine homepage typography and palette',
      plan: '- Adjust CSS tokens and spacing directly',
      targetFiles: ['public/css/theme.css'],
    }, { agent, callId: 's1', signal: new AbortController().signal })
    assert.equal(selfRes.handedOff, true)
    assert.equal(selfRes.mode, 'self')
    assert.equal(agent.model.current().model, 'qwen4-max')
    assert.equal(store.getSession('sess-self').phase, 'planning')

    // Unlocked on Planner for this turn (compress still blocked)
    assert.equal(controller.checkGuard({ agent, name: 'edit', arguments: {} }), undefined)
    assert.equal(controller.checkGuard({ agent, name: 'bash', arguments: { command: 'cp a b' } }), undefined)
    assert.ok(controller.checkGuard({ agent, name: 'compress', arguments: {} }))

    // Planning nudges suppressed while self-executing
    for (let s = 1; s <= 4; s += 1) {
      const dec = await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(dec.messages.length, 0)
    }

    // Next user turn automatically restores Read-Only Guard
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    assert.ok(controller.checkGuard({ agent, name: 'edit', arguments: {} }))
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Goal 3a: classifyVerifyCommand separates prose criteria from shell commands and evaluateExecutionEfficiency flags thrashing', () => {
  assert.equal(classifyVerifyCommand('').kind, 'none')
  assert.equal(classifyVerifyCommand('npm test && npm run build').kind, 'executable')
  assert.equal(classifyVerifyCommand('ssh prod "php artisan route:list"').kind, 'executable')
  assert.equal(classifyVerifyCommand('Playwright 线上三视口断言全绿 + 对比度抽样通过 + 视觉复核').kind, 'criteria')

  const eff = evaluateExecutionEfficiency({
    steps: 32,
    toolCalls: 34,
    fileEditCounts: { 'index.html': 14 },
    toolErrors: 0,
  })
  assert.equal(eff.thrashing, true)
  assert.equal(eff.severity, 'critical')
  assert.equal(eff.hottestFile.path, 'index.html')
  assert.equal(eff.hottestFile.edits, 14)
  assert.ok(eff.signals.some((s) => s.includes('14×')))
  assert.ok(eff.signals.some((s) => s.includes('1-tool serial loop')))
})

test('Goal 3b: Inline anti-thrashing nudge, 45-step efficiency checkpoint, and prose verifyCommand criteria-only review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-inline-gov-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      reviewEverySteps: 0,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const controller = new OrchestratorController({
      store,
      llm: createMockLlm(),
      inlineMaxStepsBeforeReview: 20,
      executorNudgeAfterSteps: 30,
    })
    const agent = createMockAgent('sess-inline-gov')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    const hRes = await controller.executeHandoff({
      mode: 'inline',
      summary: 'Update template',
      plan: '- Update sections',
      targetFiles: ['docs/index.html'],
      verifyCommand: '所有页面视觉排版整齐且无横向溢出',
    }, { agent, callId: 'ih1', signal: new AbortController().signal })
    assert.equal(hRes.handedOff, true)
    assert.match(hRes.advisory, /prose acceptance criteria/i)
    assert.equal(controller._runtimeFor('sess-inline-gov').verifyEvidence.status, 'criteria-only')

    // Simulate 15 steps with 8 edits on the same file -> triggers thrash nudge
    let sawThrashNudge = false
    for (let s = 1; s <= 15; s += 1) {
      const dec = await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      if (dec.messages.some((m) => /was edited \d+× already/.test(m.content?.[0]?.text || ''))) {
        sawThrashNudge = true
      }
      controller.onSessionEvent(agent.session, {
        type: 'tool/call',
        data: { callId: `ed-${s}`, name: 'edit', arguments: JSON.stringify({ filePath: '/workspace/app/docs/index.html' }) },
      })
    }
    const dec16 = await controller.onPreStep({ agent, messages: [], step: 16, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    if (dec16.messages.some((m) => /was edited \d+× already/.test(m.content?.[0]?.text || ''))) {
      sawThrashNudge = true
    }
    assert.equal(sawThrashNudge, true)

    // Step 20 hits inlineMaxStepsBeforeReview -> triggers efficiency_checkpoint back to Planner
    for (let s = 17; s <= 20; s += 1) {
      await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    }
    controller.onSessionEvent(agent.session, { type: 'step/end', data: { step: 20 } })
    assert.equal(store.getSession('sess-inline-gov').phase, 'planning')
    assert.equal(agent.model.current().model, 'qwen4-max')

    const reviewDec = await controller.onPreStep({ agent, messages: [], step: 21, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(reviewDec.messages.length, 1)
    assert.match(reviewDec.messages[0].content[0].text, /Efficiency checkpoint/)
    assert.match(reviewDec.messages[0].content[0].text, /THRASHING WARNING/)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Goal 3c: Isolated Worker governance (pacing, wrap-up, hard step cap, nudge reset, anti-blind-trust review)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-worker-gov-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const sentMsgs = []
    const interrupted = []
    const subagents = {
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async () => ({ childId: 'w-gov-1', name: 'w-gov-1', result: new Promise(() => {}) }),
      sendMessage: async (_parent, wid, content, options) => {
        if (!options?.signal || typeof options.signal.throwIfAborted !== 'function') {
          throw new TypeError('sendMessage requires 4th arg { signal } with throwIfAborted()')
        }
        options.signal.throwIfAborted()
        sentMsgs.push({ wid, text: content?.[0]?.text || '' })
        return `m-${sentMsgs.length}`
      },
      interruptByUser: async (wid) => {
        interrupted.push(wid)
        return { accepted: true }
      },
    }

    const controller = new OrchestratorController({
      store,
      llm: createMockLlm(),
      getSubagents: () => subagents,
      planNudgeAfterSteps: 5,
      workerNudgeSteps: 4,
      workerWrapSteps: 7,
      workerMaxSteps: 9,
    })
    const agent = createMockAgent('sess-wgov')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    // Advance Planner 4 steps before handoff
    for (let s = 1; s <= 4; s += 1) {
      await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    }

    const hRes = await controller.executeHandoff({
      mode: 'isolated',
      summary: 'Refactor styles',
      plan: '- Update CSS and views',
      targetFiles: ['app.css', 'view.html'],
    }, { agent, callId: 'wh1', signal: new AbortController().signal })
    assert.equal(hRes.handedOff, true)
    assert.equal(hRes.mode, 'isolated')
    assert.equal(controller._runtimeFor('sess-wgov').planningStepsInPhase, 0)

    const childSession = { id: 'w-gov-1', header: { parentSessionId: 'sess-wgov', origin: 'subagent' } }
    for (let s = 1; s <= 9; s += 1) {
      controller.onChildSessionEvent(childSession, {
        type: 'tool/call',
        data: { callId: `wc-${s}`, name: 'edit', arguments: JSON.stringify({ filePath: '/workspace/app/app.css' }) },
      }, 'sess-wgov')
      controller.onChildSessionEvent(childSession, {
        type: 'assistant/message',
        data: { step: s },
      }, 'sess-wgov')
      if (s === 4 || s === 7) await Promise.resolve()
    }

    assert.ok(sentMsgs.some((m) => m.text.includes('worker pacing')))
    assert.ok(sentMsgs.some((m) => m.text.includes('worker wrap-up')))
    assert.deepEqual(interrupted, ['w-gov-1'])

    controller.onSubagentEnd({ childId: 'w-gov-1', stopReason: 'aborted' })
    assert.equal(controller._runtimeFor('sess-wgov').planningStepsInPhase, 0)

    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 1)
    const reviewText = agent.steered[0].content[0].text
    assert.match(reviewText, /UNTRUSTED self-report/)
    assert.match(reviewText, /Execution audit:/)
    assert.match(reviewText, /THRASHING WARNING/)
    assert.match(reviewText, /Unmodified targetFiles \(1\): view\.html/)

    // Next Planner step after final_review must NOT fire a contradictory [planning nudge]
    const postReviewDec = await controller.onPreStep({ agent, messages: [], step: 5, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(postReviewDec.messages.length, 0)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Protocol length stays strictly < 1800 chars even with long model IDs and dedicated reviewer', () => {
  const txt = buildProtocolSection({
    effective: {
      enabled: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'deepseek-v4.1-flash-1017' },
      reviewer: { provider: 'anthropic', model: 'claude-opus-4-6-thinking' },
      enforceReadOnlyInPlan: true,
      blockShellInPlan: true,
      reviewEverySteps: 10,
      finalReview: 'smart',
      failoverConsecutiveErrors: 3,
    },
  })
  assert.ok(txt.length < 1800, `Expected <1800 chars, got ${txt.length}`)
})

test('Capsule pairEconomics: handles free Executor with unpriced Planner, reports unpricedModels, deduplicates runtimeCosts race, and returns pairEconomics on updateSession/resetSession', async () => {
  // 1. Unpriced Planner + Free Executor -> optimal free-executor badge instead of hidden
  const freeEco = evaluatePairEconomics(
    { provider: 'workbuddy', model: 'unlisted-pro-model' },
    { provider: 'workbuddy', model: 'hy4flash-free' },
  )
  assert.equal(freeEco.matched, true)
  assert.equal(freeEco.isFreeExecutor, true)
  assert.equal(freeEco.tier, 'optimal')

  // 2. Unpriced paid pair -> matched: false with diagnostic unpricedModels
  const unpricedEco = evaluatePairEconomics(
    { provider: 'custom', model: 'mystery-planner' },
    { provider: 'custom', model: 'mystery-exec' },
  )
  assert.equal(unpricedEco.matched, false)
  assert.deepEqual(unpricedEco.unpricedModels, ['mystery-planner', 'mystery-exec'])

  // 3. Remote RPCs: parallel getCatalog + getState gets runtimeCosts, and updateSession/resetSession return fresh pairEconomics
  const dir = await mkdtemp(join(tmpdir(), 'dsh-eco-rpc-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()

    const mockLlm = {
      listProviders: () => [{ id: 'custom-host', name: 'Custom Host' }],
      listModels: async () => [
        { id: 'host-planner', cost: { input: 10, cacheRead: 1, output: 40 } },
        { id: 'host-exec', cost: { input: 0.5, cacheRead: 0.05, output: 2 } },
      ],
    }
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'custom-host', model: 'host-planner' },
      executor: { provider: 'custom-host', model: 'host-exec' },
      confirmPlannerCustom: true,
      confirmExecutorCustom: true,
    })

    const controller = new OrchestratorController({ store, llm: mockLlm })
    const remote = createOrchestratorRemote({ store, telemetry, controller, llm: mockLlm })

    // Simulate first capsule open: getCatalog & getState fired in parallel before cache is populated
    const [catRes, stRes] = await Promise.all([remote.getCatalog(false), remote.getState('sess-eco-1')])
    assert.equal(catRes.pairEconomics.matched, true)
    assert.equal(stRes.pairEconomics.matched, true)
    assert.equal(stRes.pairEconomics.tier, 'optimal')

    // Session override via updateSession returns fresh pairEconomics immediately
    const upRes = await remote.updateSession('sess-eco-1', {
      planner: { provider: 'custom-host', model: 'unpriced-local' },
      executor: { provider: 'custom-host', model: 'host-exec' },
      confirmPlannerCustom: true,
    })
    assert.equal(upRes.ok, true)
    assert.equal(upRes.pairEconomics.matched, false)
    assert.deepEqual(upRes.pairEconomics.unpricedModels, ['unpriced-local'])

    // resetSession restores global pairEconomics immediately
    const rstRes = await remote.resetSession('sess-eco-1')
    assert.equal(rstRes.ok, true)
    assert.equal(rstRes.pairEconomics.matched, true)
    assert.equal(rstRes.pairEconomics.tier, 'optimal')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Goal 2b: mode="self" runtime scope guardrail warns once when exceeding file/step envelope and resets cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-self-scope-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      enforceReadOnlyInPlan: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const controller = new OrchestratorController({
      store,
      llm: createMockLlm(),
      plannerSelfMaxFiles: 5,
      plannerSelfMaxSteps: 12,
    })
    const agent = createMockAgent('sess-self-scope')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    const hRes = await controller.executeHandoff({
      mode: 'self',
      summary: 'Small UI aesthetic tweak',
      plan: '- Refine 2 CSS files',
      targetFiles: ['src/a.css', 'src/b.css'],
    }, { agent, callId: 'hs1', signal: new AbortController().signal })
    assert.equal(hRes.handedOff, true)
    assert.equal(hRes.mode, 'self')

    // Stay within <=5 files and <=12 steps -> no warning
    for (let i = 1; i <= 5; i += 1) {
      controller.onSessionEvent(agent, {
        type: 'tool/call',
        data: { callId: `sc-${i}`, name: 'edit', arguments: JSON.stringify({ filePath: `/workspace/app/src/f${i}.css` }) },
      })
      const stepRes = await controller.onPreStep({ agent, messages: [], step: i, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(stepRes.messages.length, 0)
    }

    // 6th distinct file triggers scope notice once
    controller.onSessionEvent(agent, {
      type: 'tool/call',
      data: { callId: 'sc-6', name: 'edit', arguments: JSON.stringify({ filePath: '/workspace/app/src/f6.css' }) },
    })
    const warnRes = await controller.onPreStep({ agent, messages: [], step: 6, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(warnRes.messages.length, 1)
    assert.match(warnRes.messages[0].content[0].text, /\[orchestrator: self-execute scope notice\]/)
    assert.match(warnRes.messages[0].content[0].text, /6\/5 file\(s\)/)

    // Subsequent step in same self turn does not spam notice again
    const nextRes = await controller.onPreStep({ agent, messages: [], step: 7, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(nextRes.messages.length, 0)

    const sess = store.getSession('sess-self-scope')
    assert.ok(sess.history.some((h) => h.type === 'planner_self_scope_warn'))

    // Next user turn resets self-execute scope state cleanly
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    const rt = controller._runtimeFor('sess-self-scope')
    assert.equal(rt.plannerSelfExecuting, false)
    assert.equal(rt.plannerSelfSteps, 0)
    assert.equal(rt.plannerSelfModifiedFiles.size, 0)
    assert.equal(rt.plannerSelfScopeWarned, false)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.8.3 #1: resumeWorkerId resets waveSteps so resumed Worker gets a fresh wave budget and respects maxWorkerResumes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wave-reset-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    let interrupted = 0
    const subagents = {
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async () => ({ childId: 'w-wave-1', name: 'w-wave-1', result: new Promise(() => {}) }),
      sendMessage: async () => ({ messageId: 'm-ok' }),
      interruptByUser: async () => { interrupted += 1; return { accepted: true } },
    }
    const controller = new OrchestratorController({
      store,
      llm: createMockLlm(),
      getSubagents: () => subagents,
      workerNudgeSteps: 3,
      workerWrapSteps: 4,
      workerMaxSteps: 5,
      maxWorkerResumes: 2,
    })
    const agent = createMockAgent('sess-wave')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    const h1 = await controller.executeHandoff({
      mode: 'isolated',
      summary: 'Wave 1',
      plan: '- Do wave 1',
      targetFiles: ['src/a.js'],
    }, { agent, callId: 'hw1', signal: new AbortController().signal })
    assert.equal(h1.handedOff, true)

    const child = { id: 'w-wave-1', header: { parentSessionId: 'sess-wave', origin: 'subagent' } }
    for (let s = 1; s <= 5; s += 1) {
      controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: s } }, 'sess-wave')
    }
    assert.equal(interrupted, 1)
    controller.onSubagentEnd({ childId: 'w-wave-1', stopReason: 'aborted' })

    // Resume for Wave 2 -> step 1 (cumulative step 6) must NOT trigger hard cap immediately!
    const h2 = await controller.executeHandoff({
      mode: 'isolated',
      resumeWorkerId: 'w-wave-1',
      summary: 'Wave 2',
      plan: '- Finish tests',
    }, { agent, callId: 'hw2', signal: new AbortController().signal })
    assert.equal(h2.handedOff, true)
    controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: 6 } }, 'sess-wave')
    assert.equal(interrupted, 1)
    assert.equal(controller.workers.getWorker('w-wave-1').waveSteps, 1)
    assert.equal(controller.workers.getWorker('w-wave-1').steps, 6)

    // Hitting wave ceiling again triggers 2nd interrupt at waveSteps === 5
    for (let s = 7; s <= 10; s += 1) {
      controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: s } }, 'sess-wave')
    }
    assert.equal(interrupted, 2)
    controller.onSubagentEnd({ childId: 'w-wave-1', stopReason: 'aborted' })

    // Wave 3 (2nd resume) succeeds, then Wave 4 (3rd resume) is rejected by maxWorkerResumes: 2
    const h3 = await controller.executeHandoff({ mode: 'isolated', resumeWorkerId: 'w-wave-1', summary: 'Wave 3', plan: '- Last try' }, { agent, callId: 'hw3', signal: new AbortController().signal })
    assert.equal(h3.handedOff, true)
    controller.onSubagentEnd({ childId: 'w-wave-1', stopReason: 'completed' })

    const h4 = await controller.executeHandoff({ mode: 'isolated', resumeWorkerId: 'w-wave-1', summary: 'Wave 4', plan: '- Too many' }, { agent, callId: 'hw4', signal: new AbortController().signal })
    assert.equal(h4.handedOff, false)
    assert.match(h4.error, /max resume waves \(2\)/)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.8.3 #2 & #3: read-only shell guard fixes and final_review verifyCommand pass-through', () => {
  const allowCmds = [
    'for f in .github/workflows/*; do cat "$f"; done',
    "PYTHONPATH=src .venv/bin/python - <<'EOF'\nimport warnings\nimport click\nif 2 > 1:\n  print(click.__version__)\nEOF",
    'git -C . status --porcelain',
    'git -c core.pager=cat show HEAD:src/a.js',
    '/usr/bin/git --version 2>&1',
    'env -u SDKROOT -u DEVELOPER_DIR git status',
    'export PATH=/usr/bin:$PATH; git diff --stat',
    'unset PAGER; git status',
    'npx tsc --project tsconfig.dist.json --noEmit',
    'npx jest --silent',
    'npx eslint lib',
    'npx prettier --check lib',
    'uv lock --check',
    'command -v ruff',
    'command -V rm',
    'uv python list',
    'uv python find',
    'arch -arm64 git --version || exit 0',
  ]
  for (const cmd of allowCmds) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, false, `expected ALLOW: ${cmd}`)
  }

  const blockCmds = [
    'for f in *.log; do rm "$f"; done',
    "python3 - <<'EOF'\nopen('x.txt', 'w').write('hi')\nEOF",
    'git -C . commit -m x',
    'npx prettier --write lib',
    'npx eslint --fix lib',
    'npx del-cli dist',
    'uv pip install requests',
    'command rm x',
    'uv python install 3.12',
    "bash <<'EOF'\nrm -rf build\nEOF",
  ]
  for (const cmd of blockCmds) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, true, `expected BLOCK: ${cmd}`)
  }

  // final_review pass-through allows safe verification/build runners in verifyCommand,
  // but blocks package installers (`npm ci`) or in-place formatters (`--write`), and logs pass-throughs.
  const eff = { enabled: true, enforceReadOnlyInPlan: true, blockShellInPlan: false, executor: { provider: 'p', model: 'm' } }
  const logged = []
  const opts = {
    verifyCommand: 'npm run build && npx ava test/foo.ts',
    onVerifyPassThrough: (cmd) => logged.push(cmd),
  }
  assert.equal(checkToolGuard('bash', { phase: 'planning' }, eff, 'final_review', { command: 'npm run build && npx ava test/foo.ts 2>&1 | tail -5' }, null, opts), undefined)
  assert.equal(logged.length, 1)
  assert.ok(checkToolGuard('bash', { phase: 'planning' }, eff, 'final_review', { command: 'rm -rf dist' }, null, opts))
  assert.ok(checkToolGuard('bash', { phase: 'planning' }, eff, 'final_review', { command: 'npm ci && npm test' }, null, { verifyCommand: 'npm ci && npm test' }))
  assert.ok(checkToolGuard('bash', { phase: 'planning' }, eff, 'final_review', { command: 'npm test && npx prettier --write dist' }, null, { verifyCommand: 'npm test && npx prettier --write dist' }))
})

test('v0.8.5: P1/P2/P3 read-only shell guard closes prefix-wrapper, subcommand, and final_review bypasses', () => {
  const mustAllow = [
    "awk '{ if ($1 > 10) print $2 }' in.txt",
    "awk '{ print ($1 > 10) }' in.txt",
    "sed -n '1,20p' src/app.js",
    "sed 's/foo/bar/g' src/app.js",
    'sort -u names.txt',
    'uniq -c names.txt',
    'git remote -v',
    'git remote show origin',
    'gh pr list',
    'gh api repos/org/repo',
    'go test ./...',
    'go vet ./...',
    'go mod graph',
    'cargo check',
    'cargo test',
    'cargo clippy',
    'cargo fmt --check',
    'npm test',
    'npm run lint',
    'npm pkg get version',
    'npm pack --dry-run',
  ]
  for (const cmd of mustAllow) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, false, `expected ALLOW: ${cmd}`)
  }

  // Appendix A (14 bypasses + 2 controls) plus additional P1/P2 cases
  const mustBlock = [
    "CI=1 bash -c 'rm -rf dist'",
    "timeout 60 sh -c 'git checkout .'",
    "timeout -s KILL 60 sh -c 'rm x'",
    "cat list.txt | nohup xargs rm",
    "nice find . -name '*.orig' -exec rm {} +",
    "nice -n 10 bash -c 'rm x'",
    'time eval "mv a b"',
    'sort -o out.txt in.txt',
    'uniq in.txt out.txt',
    "yq -i '.a = 1' config.yaml",
    "awk '{ print > \"out.txt\" }' in.txt",
    "sed 'w out.txt' in.txt",
    'git remote add upstream https://example.com/x.git',
    'git remote set-url origin https://example.com/x.git',
    'gh pr merge 12',
    'gh api -X POST /repos/o/r',
    'gh api -f a=1 /repos/o/r',
    'go mod tidy',
    'go fmt ./...',
    'cargo fmt',
    'cargo clippy --fix',
    'npm exec -- prettier --write .',
    'npm pkg set version=2.0.0',
    'pnpm dlx prettier --write .',
    'yarn dlx rimraf dist',
    'cat list.txt | xargs rm',
    "bash -c 'rm -rf dist'",
  ]
  for (const cmd of mustBlock) {
    assert.equal(detectMutatingShellCommand(cmd).mutating, true, `expected BLOCK: ${cmd}`)
  }
})

test('v0.8.3 #4: matchVerifyCommand handles 2>&1, echo markers, and | tail while rejecting extra mutating commands', async () => {
  assert.deepEqual(matchVerifyCommand('pytest -q tests 2>&1', 'pytest -q tests'), { matched: true, matchedSubs: ['pytest -q tests'], pipedDisplay: false })
  assert.deepEqual(matchVerifyCommand('pytest -q tests && echo ALL_PASS', 'pytest -q tests'), { matched: true, matchedSubs: ['pytest -q tests'], pipedDisplay: false })
  assert.deepEqual(matchVerifyCommand('pytest -q tests 2>&1 | tail -5', 'pytest -q tests'), { matched: true, matchedSubs: ['pytest -q tests'], pipedDisplay: true })
  assert.equal(matchVerifyCommand('npm test && rm -rf x', 'npm test').matched, false)

  // Integration: Inline run with `2>&1 | tail -5` marks unconfirmed (not not-observed) -> skips smart final review
  const dir = await mkdtemp(join(tmpdir(), 'dsh-verify-pipe-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const agent = createMockAgent('sess-vpipe')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    await controller.executeHandoff({
      mode: 'inline',
      summary: 'Fix short help',
      plan: '- Edit utils.py',
      targetFiles: ['src/utils.py'],
      verifyCommand: 'pytest -q tests',
    }, { agent, callId: 'hv1', signal: new AbortController().signal })

    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ filePath: '/workspace/app/src/utils.py' }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'pytest -q tests 2>&1 | tail -5' }) } })
    controller.onToolPostExecute({ agent, callId: 'b1' }, { output: { exitCode: 0, timedOut: false, aborted: false, signal: null }, isError: false })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b1', isError: false } })

    assert.equal(controller._runtimeFor('sess-vpipe').verifyEvidence.status, 'unconfirmed')
    assert.equal(Boolean(controller.onTurnStopping({ agent })), false)
    assert.equal(agent.steered.length, 0)
    assert.equal(store.getSession('sess-vpipe').firstPassTurns, 1)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.8.3 #5 & #6: high-context upgrades inline hint, escalating planning nudges, shell-write tracking & deleted temp OOB filter', async () => {
  // 1. >=100K overrides requestedMode: 'inline' under policyMode: 'auto'
  assert.deepEqual(
    resolveExecutionMode({ policyMode: 'auto', requestedMode: 'inline', lastBilledInput: 120000, autoIsolatedContextTokens: 100000 }),
    { mode: 'isolated', reason: 'high_context' },
  )

  const dir = await mkdtemp(join(tmpdir(), 'dsh-v083-combo-'))
  let store
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n')
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const subagents = {
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async () => ({ childId: 'w-sh-1', name: 'w-sh-1', result: new Promise(() => {}) }),
      sendMessage: async () => ({ messageId: 'm1' }),
    }
    const controller = new OrchestratorController({ store, llm: createMockLlm(), getSubagents: () => subagents })
    assert.equal(controller.maxPlanNudgesPerPhase, 5)

    const agent = createMockAgent('sess-combo', dir)
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    // 2. Escalating planning nudges fire at 5, 10, 15 (URGENT)
    const nudges = []
    for (let s = 1; s <= 15; s += 1) {
      const dec = await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      if (dec.messages.length > 0) nudges.push({ step: s, text: dec.messages[0].content[0].text })
    }
    assert.equal(nudges.length, 3)
    assert.match(nudges[2].text, /URGENT/)

    // 3. Deleted temp OOB file inside existing workspaceRoot is filtered out
    const filtered = controller._filterExistingOutOfBounds(['src/a.js', '.tmp-check/deleted.mjs'], dir)
    assert.deepEqual(filtered, ['src/a.js'])

    // 4. Isolated Worker doing shell-scripted edits does not falsely report missedTargetFiles
    await controller.executeHandoff({
      mode: 'isolated',
      summary: 'Bulk update',
      plan: '- Update via script',
      targetFiles: ['src/a.js', 'src/b.js'],
      verifyCommand: 'npm test',
    }, { agent, callId: 'hs1', signal: new AbortController().signal })
    const child = { id: 'w-sh-1', header: { parentSessionId: 'sess-combo', origin: 'subagent' } }
    controller.onChildSessionEvent(child, { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'python3 -c "open(\'src/a.js\',\'w\').write(\'x\')"' }) } }, 'sess-combo')
    controller.onChildSessionEvent(child, { type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } }, 'sess-combo')
    controller.onToolPostExecute({ agent: { id: 'w-sh-1' }, callId: 'c2' }, { output: { exitCode: 0, timedOut: false, aborted: false, signal: null }, isError: false })
    controller.onChildSessionEvent(child, { type: 'tool/result', data: { callId: 'c2', isError: false } }, 'sess-combo')
    controller.onSubagentEnd({ childId: 'w-sh-1', stopReason: 'completed' })

    const sess = store.getSession('sess-combo')
    assert.ok(sess.history.some((h) => h.type === 'isolated_complete' && h.summary.includes('shell-scripted edits')))
    controller.onTurnStopping({ agent })
    if (agent.steered.length > 0) {
      assert.doesNotMatch(agent.steered[0].content[0].text, /Unmodified targetFiles/)
    }
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.8.6: checkToolGuard blocks wait_agent in inline executing and during active isolated workers', () => {
  const effective = {
    enabled: true,
    planner: { provider: 'openai-codex', model: 'gpt-6.2-sol' },
    executor: { provider: 'openai-codex', model: 'gpt-6-luna' },
    enforceReadOnlyInPlan: true,
    blockShellInPlan: false,
    failoverConsecutiveErrors: 3,
  }

  // Inline executing without subagent -> wait_agent blocked; with subagent -> allowed
  const execBlocked = checkToolGuard('wait_agent', { phase: 'executing' }, effective, null, { timeout_ms: 3600000 }, null, { hasActiveSubagent: false })
  assert.ok(execBlocked)
  assert.match(execBlocked.reason, /inline Execution phase/i)

  assert.equal(
    checkToolGuard('wait_agent', { phase: 'executing' }, effective, null, { timeout_ms: 10000 }, null, { hasActiveSubagent: true }),
    undefined,
  )

  // Planning with active managed isolated worker -> wait_agent blocked; without -> allowed; with unmanaged -> allowed
  const planBlocked = checkToolGuard('wait_agent', { phase: 'planning' }, effective, null, { timeout_ms: 10000 }, null, { activeWorkerCount: 1, hasUnmanagedSubagent: false })
  assert.ok(planBlocked)
  assert.match(planBlocked.reason, /isolated Worker/i)

  assert.equal(
    checkToolGuard('wait_agent', { phase: 'planning' }, effective, null, { timeout_ms: 10000 }, null, { activeWorkerCount: 0, hasUnmanagedSubagent: false }),
    undefined,
  )
  assert.equal(
    checkToolGuard('wait_agent', { phase: 'planning' }, effective, null, { timeout_ms: 10000 }, null, { activeWorkerCount: 1, hasUnmanagedSubagent: true }),
    undefined,
  )
})

test('v0.8.6: controller blocks wait_agent polling & self/inline preemption while isolated Worker runs, and renders clear handoff guidance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v086-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      enforceReadOnlyInPlan: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    let settleWorker
    const workerPromise = new Promise((resolve) => { settleWorker = resolve })
    const subagents = {
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async () => ({ childId: 'w-86-1', name: 'w-86-1', result: workerPromise }),
      sendMessage: async () => ({ messageId: 'm-86-1' }),
    }
    const controller = new OrchestratorController({ store, llm: createMockLlm(), getSubagents: () => subagents })
    const agent = createMockAgent('sess-v086', dir)
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    // 1. Spawn isolated worker -> blocks wait_agent, self, and inline while active
    const isoRes = await controller.executeHandoff({
      mode: 'isolated',
      summary: 'Implement feature',
      plan: '- Update src/a.js',
      targetFiles: ['src/a.js'],
    }, { agent, callId: 'h1', signal: new AbortController().signal })
    assert.equal(isoRes.handedOff, true)
    assert.equal(isoRes.mode, 'isolated')

    const waitBlock = controller.checkGuard({ agent, name: 'wait_agent', arguments: { timeout_ms: 10000 } })
    assert.ok(waitBlock)
    assert.match(waitBlock.reason, /isolated Worker/i)

    const selfBlocked = await controller.executeHandoff({
      mode: 'self',
      summary: 'Premature self edit',
      plan: '- Touch src/a.js',
      targetFiles: ['src/a.js'],
    }, { agent, callId: 'h2', signal: new AbortController().signal })
    assert.equal(selfBlocked.handedOff, false)
    assert.match(selfBlocked.error, /isolated Worker is still running/)

    const inlineBlocked = await controller.executeHandoff({
      mode: 'inline',
      summary: 'Premature inline',
      plan: '- Touch src/b.js',
      targetFiles: ['src/b.js'],
    }, { agent, callId: 'h3', signal: new AbortController().signal })
    assert.equal(inlineBlocked.handedOff, false)
    assert.match(inlineBlocked.error, /isolated Worker is still running/)

    // Settle worker -> mode: "self" succeeds
    settleWorker({ stopReason: 'completed' })
    await Promise.resolve()
    await Promise.resolve()

    const selfOk = await controller.executeHandoff({
      mode: 'self',
      summary: 'Small cleanup after worker finished',
      plan: '- Clean comment',
      targetFiles: ['src/a.js'],
    }, { agent, callId: 'h4', signal: new AbortController().signal })
    assert.equal(selfOk.handedOff, true)
    assert.equal(selfOk.mode, 'self')

    // 2. Inline mode blocks wait_agent until spawn_agent is invoked
    const agentInline = createMockAgent('sess-v086-inline', dir)
    controller.onAgentCreated(agentInline)
    controller.onInboxClaimed(agentInline, { source: { kind: 'user' } }, 1)

    const inlineOk = await controller.executeHandoff({
      mode: 'inline',
      summary: 'Fix parser',
      plan: '- Fix lib/command.js',
      targetFiles: ['lib/command.js'],
    }, { agent: agentInline, callId: 'hi1', signal: new AbortController().signal })
    assert.equal(inlineOk.handedOff, true)
    assert.equal(inlineOk.mode, 'inline')

    const inlineWaitBlock = controller.checkGuard({ agent: agentInline, name: 'wait_agent', arguments: { timeout_ms: 3600000 } })
    assert.ok(inlineWaitBlock)
    assert.match(inlineWaitBlock.reason, /YOU are now the Executor/)

    assert.equal(controller.checkGuard({ agent: agentInline, name: 'spawn_agent', arguments: {} }), undefined)
    assert.equal(controller.checkGuard({ agent: agentInline, name: 'wait_agent', arguments: { timeout_ms: 10000 } }), undefined)

    // 3. Render output wording checks
    const { buildToolDefinitions } = await import('../src/host-wiring.js')
    const { handoffToolDef } = buildToolDefinitions({ controller })
    const inlineTxt = handoffToolDef.output.render({}, inlineOk)[0].text
    assert.match(inlineTxt, /YOU are now the Executor/)
    assert.match(inlineTxt, /do NOT call wait_agent/)
    const isoTxt = handoffToolDef.output.render({}, isoRes)[0].text
    assert.match(isoTxt, /END YOUR TURN immediately/)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('executeHandoff: mode "self" validates planner route instead of unregistered executor (and still unlocks writes)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-self-route-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      enforceReadOnlyInPlan: true,
      requireUserApproval: false,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    let registeredProviders = [{ id: 'openai', name: 'OpenAI' }]
    let askedQuestions = []
    const llm = {
      listProviders: () => registeredProviders,
      listModels: async () => [],
    }
    const controller = new OrchestratorController({
      store,
      llm,
      getUserQuestions: () => ({
        async ask({ questions }) {
          askedQuestions.push(questions[0])
          return { answers: [{ id: questions[0].id, selected: [questions[0].options[0].label] }] }
        },
      }),
    })
    const agent = createMockAgent('sess-self-route-1', dir)
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    // Non-self handoff still rejects unregistered executor with actionable hint
    await assert.rejects(
      () => controller.executeHandoff({
        mode: 'inline',
        plan: '- Commit changes',
        targetFiles: ['a.js'],
      }, { agent, callId: 'hs1', signal: new AbortController().signal }),
      /Cannot hand off to Executor.*\/orchestrator executor.*mode: "self"/,
    )

    // mode: "self" succeeds even when executor is unregistered, and unlocks mutating git commands
    const selfRes = await controller.executeHandoff({
      mode: 'self',
      plan: '- Commit changes',
      targetFiles: ['a.js'],
    }, { agent, callId: 'hs2', signal: new AbortController().signal })
    assert.equal(selfRes.handedOff, true)
    assert.equal(selfRes.mode, 'self')
    assert.equal(selfRes.executor, 'openai/gpt-6.2-sol')
    assert.equal(controller.checkGuard({ agent, name: 'bash', arguments: { command: 'git commit -m "test"' } }), undefined)

    // With requireUserApproval: true, mode: "self" prompts with Planner's route and succeeds
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    store.updateGlobal({ requireUserApproval: true })
    const approvedSelf = await controller.executeHandoff({
      mode: 'self',
      plan: '- Small fix',
      targetFiles: ['a.js'],
    }, { agent, callId: 'hs3', signal: new AbortController().signal })
    assert.equal(approvedSelf.handedOff, true)
    assert.equal(askedQuestions.length, 1)
    assert.match(askedQuestions[0].question, /openai\/gpt-6\.2-sol/)

    // When Planner itself is unregistered, mode: "self" rejects with Planner error
    registeredProviders = []
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 3)
    await assert.rejects(
      () => controller.executeHandoff({
        mode: 'self',
        plan: '- Small fix',
      }, { agent, callId: 'hs4', signal: new AbortController().signal }),
      /Cannot execute on Planner \(mode: "self"\)/,
    )
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
