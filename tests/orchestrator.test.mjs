import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore } from '../src/storage.js'
import { fetchModelCatalog, parseRouteInput, suggestDefaultPair, validateRouteAvailable } from '../src/catalog.js'
import { HANDBACK_TOOL, HANDOFF_TOOL, buildProtocolSection, buildReviewNotice, checkToolGuard, detectMutatingShellCommand } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { handleOrchestratorCommand } from '../src/commands.js'
import { extractStepUsage, summarizeSteps } from '../src/telemetry.js'

function createMockLlm() {
  const providers = [
    { id: 'openai', name: 'OpenAI' },
    { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan' },
    { id: 'google', name: 'Google' },
  ]
  const modelsByProvider = {
    openai: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] } },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
    ],
    'qwen-token-plan-cn': [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' },
      { id: 'qwen4-max', name: 'Qwen4 Max' },
    ],
    google: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ],
  }
  return {
    listProviders: () => providers,
    listModels: async (p) => modelsByProvider[p] || [],
  }
}

function createMockAgent(id = 'sess-1') {
  const selections = []
  const steered = []
  const followups = []
  let current = { provider: 'openai', model: 'gpt-6.2-sol' }
  return {
    id,
    status: 'idle',
    selections,
    steered,
    followups,
    model: {
      current: () => current,
      select: (sel) => {
        current = { ...sel }
        selections.push(current)
      },
    },
    steer: (msg) => steered.push(msg),
    followup: (msg) => followups.push(msg),
    session: { id },
  }
}

test('OrchestratorStore: atomic persist, reload, and session inheritance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-store-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir, maxSessions: 3 })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 4,
    })
    store.updateSession('s1', { executor: { provider: 'openai', model: 'gpt-6-luna' } })
    await store.flush()

    const reloaded = new OrchestratorStore({ storageDir: dir, maxSessions: 3 })
    await reloaded.load()
    const eff1 = reloaded.getEffective('s1')
    assert.equal(eff1.enabled, true)
    assert.equal(eff1.planner.model, 'gpt-6.2-sol')
    assert.equal(eff1.executor.model, 'gpt-6-luna')
    assert.equal(eff1.reviewEverySteps, 4)

    const eff2 = reloaded.getEffective('s2')
    assert.equal(eff2.executor.model, 'deepseek-v4.1-flash-1017')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('catalog: multi-vendor discovery, bare-model resolution, and suggestions', async () => {
  const llm = createMockLlm()
  const catalog = await fetchModelCatalog(llm)
  assert.equal(catalog.providers.length, 3)

  const bare = parseRouteInput('deepseek-v4.1-flash-1017', catalog)
  assert.equal(bare.ok, true)
  assert.deepEqual(bare.route, { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' })

  const explicit = parseRouteInput('openai/gpt-6.2-sol@high', catalog)
  assert.equal(explicit.ok, true)
  assert.deepEqual(explicit.route, { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' })

  const badEffort = parseRouteInput('openai/gpt-6.2-sol@ultra', catalog)
  assert.equal(badEffort.ok, false)

  const suggested = suggestDefaultPair(catalog)
  assert.ok(suggested.planner && suggested.executor)
  assert.notEqual(suggested.planner.model, suggested.executor.model)
  assert.equal(suggested.executor.model, 'deepseek-v4.1-flash-1017')

  assert.equal(validateRouteAvailable(llm, { provider: 'google', model: 'gemini-4-neon' }).ok, true)
  assert.equal(validateRouteAvailable(llm, { provider: 'missing', model: 'x' }).ok, false)
})

test('protocol & tool guard: enforces read-only in planning and allows edits in executing', () => {
  const effective = {
    enabled: true,
    planner: { provider: 'openai', model: 'gpt-6.2-sol' },
    executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
    reviewEverySteps: 6,
    finalReview: true,
    enforceReadOnlyInPlan: true,
    blockShellInPlan: false,
  }
  assert.ok(checkToolGuard('edit', { phase: 'planning' }, effective))
  assert.ok(checkToolGuard('write', { phase: 'planning' }, effective))
  assert.equal(checkToolGuard('read', { phase: 'planning' }, effective), undefined)
  assert.ok(checkToolGuard(HANDBACK_TOOL, { phase: 'planning' }, effective))

  assert.equal(checkToolGuard('edit', { phase: 'executing' }, effective), undefined)
  assert.ok(checkToolGuard(HANDOFF_TOOL, { phase: 'executing' }, effective))

  // Smart read-only bash guard in Planning: blocks mutating commands, allows inspection commands
  assert.equal(detectMutatingShellCommand('ls -la && grep -n "foo" app.js 2>/dev/null').mutating, false)
  assert.equal(detectMutatingShellCommand('python3 -c "import json; print(json.load(open(\'data.json\')))"').mutating, false)
  assert.equal(detectMutatingShellCommand('grep "a > b" src/a.js').mutating, false)
  assert.equal(detectMutatingShellCommand('cat > _audit/build.py <<\'EOF\'\nprint(1)\nEOF').mutating, true)
  assert.equal(detectMutatingShellCommand('python3 -c "open(\'x.txt\', \'w\').write(\'hi\')"').mutating, true)
  assert.equal(detectMutatingShellCommand('node -e "fs.writeFileSync(\'a\', \'b\')"').mutating, true)
  assert.equal(detectMutatingShellCommand('sed -i "" "s/a/b/" app.js').mutating, true)
  assert.equal(detectMutatingShellCommand('scp deploy.tar.gz lighthouse:/tmp/').mutating, true)
  assert.ok(checkToolGuard('bash', { phase: 'planning' }, effective, null, { command: 'cat > hack.py <<EOF' }))
  assert.equal(checkToolGuard('bash', { phase: 'planning' }, effective, null, { command: 'git status && sed -n "1,20p" app.js' }), undefined)
  assert.equal(checkToolGuard('bash', { phase: 'executing' }, effective, null, { command: 'cat > ok.py <<EOF' }), undefined)

  const planPrompt = buildProtocolSection({ phase: 'planning', effective })
  const execPrompt = buildProtocolSection({
    phase: 'executing',
    effective,
    activePlan: '# Big Plan\n1. Edit x.js',
    activePlanSummary: 'Edit x.js',
    reviewContext: { kind: 'scheduled_checkpoint', steps: 5 },
    executorStepsSinceReview: 5,
  })
  assert.match(planPrompt, /DSH Orchestrator/)
  assert.match(planPrompt, /gpt-6\.2-sol/)
  assert.match(planPrompt, /deepseek-v4\.1-flash-1017/)
  assert.match(planPrompt, /`provider: "qwen-token-plan-cn"`, `model: "deepseek-v4\.1-flash-1017"`/)
  assert.equal(planPrompt, execPrompt, 'System prompt must remain byte-identical across phases/steps to preserve KV cache')
  assert.ok(planPrompt.length < 1800, `Expected compact protocol (<1800 chars), got ${planPrompt.length}`)
})

test('state-machine: stabilizes {{model}}/{{provider}} variables and blocks compress/todo_write during final_review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-freeze-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'qwen-token-plan-cn', model: 'qwen3.8-flash' },
      finalReview: true,
    })
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const agent = createMockAgent('sess-freeze')
    controller.onAgentCreated(agent)

    // Planning phase blocks compress throughout Planning (before handoff)
    assert.ok(controller.checkGuard({ agent, name: 'compress' }))

    const a1 = controller.stabilizePromptAssembly({ sections: [], contexts: [], variables: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' } }, agent)
    await controller.executeHandoff({ summary: 'Plan', plan: '- Step 1' }, { agent, callId: 'c1', signal: new AbortController().signal })
    const a2 = controller.stabilizePromptAssembly({ sections: [], contexts: [], variables: { provider: 'qwen-token-plan-cn', model: 'qwen3.8-flash' } }, agent)
    assert.deepEqual(a1.variables, a2.variables)
    assert.equal(a1.variables.model, 'qwen4-max (Planner) / qwen3.8-flash (Executor)')
    // Executing phase allows compress
    assert.equal(controller.checkGuard({ agent, name: 'compress' }), undefined)

    // Final review triggers activeReviewKind = 'final_review', blocking compress & todo_write
    controller.onTurnStopping({ agent })
    assert.ok(controller.checkGuard({ agent, name: 'compress' }))
    assert.ok(controller.checkGuard({ agent, name: 'todo_write' }))
    assert.equal(controller.checkGuard({ agent, name: 'read' }), undefined)

    // Next user turn clears activeReviewKind (todo_write allowed again in planning; compress remains planning-blocked until handoff)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    assert.equal(controller.checkGuard({ agent, name: 'todo_write' }), undefined)
    assert.ok(controller.checkGuard({ agent, name: 'compress' }))

    // Executing phase allows compress and edit/write
    await controller.executeHandoff({ summary: 'Exec', plan: '- Run' }, { agent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(controller.checkGuard({ agent, name: 'compress' }), undefined)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('state-machine: tools are admitted stably from step 1 and scheduled checkpoint + turn-stopping clears pendingReview', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-stable-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 2,
      finalReview: false,
    })
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const agent = createMockAgent('sess-stable')
    controller.onAgentCreated(agent)
    // Both tools admitted stably in planning phase
    assert.equal(controller.isToolAdmitted(HANDOFF_TOOL, agent), true)
    assert.equal(controller.isToolAdmitted(HANDBACK_TOOL, agent), true)

    await controller.executeHandoff({ summary: 'Plan', plan: '# Plan\n1. Do' }, { agent, callId: 'c1', signal: new AbortController().signal })
    await controller.onPreStep({ agent, messages: [], step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    await controller.onPreStep({ agent, messages: [], step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    controller.onSessionEvent(agent.session, { type: 'step/end', data: { step: 3 } })
    assert.equal(controller.getSnapshot('sess-stable').session.hasPendingReview, true)

    // Turn stops right on the scheduled checkpoint step with finalReview=false -> pendingReview must clear cleanly
    controller.onTurnStopping({ agent })
    assert.equal(controller.getSnapshot('sess-stable').session.hasPendingReview, false)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('state-machine: full cycle (Planner -> Handoff -> Executor -> Checkpoint -> Handback -> Final Review)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-sm-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 2,
      finalReview: true,
      maxHandoffsPerTurn: 6,
    })

    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const agent = createMockAgent('sess-cycle')
    controller.onAgentCreated(agent)
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')

    // User prompt arrives -> Planner selected
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    assert.equal(store.getSession('sess-cycle').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')

    // Step 1 on Planner -> calls handoff tool
    const d1 = await controller.onPreStep({ agent, messages: [], step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d1.kind, 'enter')
    const handoffRes = await controller.executeHandoff({ summary: 'Write foo.txt', plan: '# Plan\n1. Write foo.txt' }, { agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(handoffRes.handedOff, true)
    assert.equal(store.getSession('sess-cycle').phase, 'executing')
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')

    // Executor step 1 (step=2) -> stays executing
    await controller.onPreStep({ agent, messages: [], step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(store.getSession('sess-cycle').executorStepsSinceReview, 1)
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')

    // Executor step 2 (step=3) -> hits reviewEverySteps=2, pre-selects Planner, then step/end flips phase
    await controller.onPreStep({ agent, messages: [], step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    controller.onSessionEvent(agent.session, { type: 'step/end', data: { step: 3 } })
    assert.equal(store.getSession('sess-cycle').phase, 'planning')

    // Next step (step=4) on Planner receives [plan review] notice
    const d4 = await controller.onPreStep({ agent, messages: [], step: 4, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d4.messages.length, 1)
    assert.match(d4.messages[0].content[0].text, /\[plan review\]/)

    // Planner hands off again -> Executor -> turn-stopping triggers final review steer
    await controller.executeHandoff({ summary: 'Continue', plan: '# Plan\n2. Finish' }, { agent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')
    controller.onTurnStopping({ agent })
    assert.equal(store.getSession('sess-cycle').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    assert.equal(agent.steered.length, 1)
    assert.match(agent.steered[0].content[0].text, /Do NOT call compress/i)

    // User interrupt mid-execution flips back to Planner
    await controller.executeHandoff({ summary: 'Fix', plan: '# Plan\n3. Fix' }, { agent, callId: 'c3', signal: new AbortController().signal })
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    assert.equal(store.getSession('sess-cycle').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('commands: /orchestrator pair, models, review, handback, reset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-cmd-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm })
    const agent = createMockAgent('sess-cmd')

    const pairRes = await handleOrchestratorCommand({
      agent,
      rawInput: 'pair google/gemini-4-neon deepseek-v4.1-flash-1017',
      controller,
      store,
      llm,
    })
    assert.equal(pairRes.kind, 'success')
    assert.match(pairRes.text, /google\/gemini-4-neon/)
    assert.match(pairRes.text, /qwen-token-plan-cn\/deepseek-v4\.1-flash-1017/)
    assert.equal(agent.model.current().model, 'gemini-4-neon')

    const modelsRes = await handleOrchestratorCommand({ agent, rawInput: 'models', controller, store, llm })
    assert.equal(modelsRes.kind, 'success')
    assert.match(modelsRes.text, /openai\/gpt-6\.2-sol/)

    const revRes = await handleOrchestratorCommand({ agent, rawInput: 'review 10', controller, store, llm })
    assert.equal(revRes.kind, 'success')
    assert.equal(store.getEffective('sess-cmd').reviewEverySteps, 10)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('storage v2->v3 migration & state-machine: scheduled reviews do not burn handoffsInTurn, planning nudges fire cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-v3-'))
  let store
  try {
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      version: 2,
      global: {
        defaultEnabled: true,
        planner: { provider: 'openai', model: 'gpt-6.2-sol' },
        executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
        reviewEverySteps: 12,
        finalReview: false,
        maxHandoffsPerTurn: 8,
      },
      sessions: {
        'bench-123-base': { phase: 'planning', updatedAt: 1 },
        'session-keep': { phase: 'planning', updatedAt: 2 },
      },
    }), 'utf8')

    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const g = store.getGlobal()
    assert.equal(g.reviewEverySteps, 0)
    assert.equal(g.maxHandoffsPerTurn, 20)
    assert.ok(store.getSession('session-keep'))

    store.updateGlobal({ reviewEverySteps: 1, maxHandoffsPerTurn: 2 })
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    assert.equal(controller.planNudgeAfterSteps, 5)
    const agent = createMockAgent('sess-nudge')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })

    // 5th planning step fires step_limit nudge (default=5); ask_user_question result fires post_answer nudge
    for (let s = 1; s <= 4; s++) {
      await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    }
    const d5 = await controller.onPreStep({ agent, messages: [], step: 5, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.match(d5.messages[0].content[0].text, /planning nudge/i)

    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'ask_user_question', callId: 'q1' } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { message: { toolCallId: 'q1' } } })
    const d6 = await controller.onPreStep({ agent, messages: [], step: 6, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.match(d6.messages[0].content[0].text, /User answered your question/)

    // Handoff 1 -> scheduled review (should NOT consume handoffsInTurn!) -> compress & todo_write blocked -> Handoff 2 allowed
    await controller.executeHandoff({ summary: 'One', plan: '- 1' }, { agent, callId: 'h1', signal: new AbortController().signal })
    await controller.onPreStep({ agent, messages: [], step: 7, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    controller.onSessionEvent(agent.session, { type: 'step/end', data: { step: 7 } })
    assert.equal(store.getSession('sess-nudge').handoffsInTurn, 1)

    const revStep = await controller.onPreStep({ agent, messages: [], step: 8, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.match(revStep.messages[0].content[0].text, /\[plan review\]/)
    assert.ok(controller.checkGuard({ agent, name: 'compress' }))
    assert.ok(controller.checkGuard({ agent, name: 'todo_write' }))

    const h2 = await controller.executeHandoff({ summary: 'Two', plan: '- 2' }, { agent, callId: 'h2', signal: new AbortController().signal })
    assert.equal(h2.handedOff, true)
    assert.equal(store.getSession('sess-nudge').handoffsInTurn, 2)

    // Executing phase compress injects one-shot [orchestrator: phase = executing] anchor on next step
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'compress', callId: 'cmp-1' } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { message: { toolCallId: 'cmp-1' } } })
    const afterCmp = await controller.onPreStep({ agent, messages: [], step: 9, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(afterCmp.messages.length, 1)
    assert.match(afterCmp.messages[0].content[0].text, /\[orchestrator: phase = executing\].*UNLOCKED/i)

    const stepAfterAnchor = await controller.onPreStep({ agent, messages: [], step: 10, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(stepAfterAnchor.messages.length, 0)

    // Executor pacing nudge fires every executorNudgeAfterSteps without switching models
    assert.equal(controller.executorNudgeAfterSteps, 30)
    store.updateGlobal({ reviewEverySteps: 0 })
    const paced = new OrchestratorController({ store, llm: createMockLlm(), executorNudgeAfterSteps: 3 })
    const agent2 = createMockAgent('sess-pace')
    paced.onAgentCreated(agent2)
    paced.onInboxClaimed(agent2, { source: { kind: 'user' } })
    await paced.executeHandoff({ summary: 'Pace', plan: '- Run' }, { agent: agent2, callId: 'p1', signal: new AbortController().signal })
    for (let s = 1; s <= 2; s++) {
      const d = await paced.onPreStep({ agent: agent2, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(d.messages.length, 0)
    }
    const p3 = await paced.onPreStep({ agent: agent2, messages: [], step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(p3.messages.length, 1)
    assert.match(p3.messages[0].content[0].text, /\[orchestrator: execution pacing\]/)
    assert.equal(store.getSession('sess-pace').phase, 'executing')
    assert.equal(agent2.model.current().model, 'deepseek-v4.1-flash-1017')
    const p4 = await paced.onPreStep({ agent: agent2, messages: [], step: 4, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(p4.messages.length, 0)
    paced.onInboxClaimed(agent2, { source: { kind: 'user' } })
    assert.equal(paced._runtimeFor('sess-pace').executorStepsInTurn, 0)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('smart finalReview & command: skips clean 1-handoff turns, triggers on tool errors or handbacks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-smart-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 0,
      finalReview: 'smart',
    })
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm })
    const agent = createMockAgent('sess-smart')
    controller.onAgentCreated(agent)

    // 1. Clean 1-handoff turn -> smart finalReview skips Planner re-entry
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ summary: 'Clean', plan: '- Do X' }, { agent, callId: 'c1', signal: new AbortController().signal })
    await controller.onPreStep({ agent, messages: [], step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 0)
    assert.equal(store.getSession('sess-smart').phase, 'planning')

    // 2. Turn with an Executor tool error -> smart finalReview triggers Planner review
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ summary: 'Err', plan: '- Do Y' }, { agent, callId: 'c2', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, message: { toolCallId: 't-err' } } })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 1)

    // 3. Command supports smart | always | off and legacy on/off
    const cmdSmart = await handleOrchestratorCommand({ agent, rawInput: 'final-review always', controller, store, llm })
    assert.equal(cmdSmart.kind, 'success')
    assert.equal(store.getEffective('sess-smart').finalReview, 'always')
    const cmdOff = await handleOrchestratorCommand({ agent, rawInput: 'final off', controller, store, llm })
    assert.equal(cmdOff.kind, 'success')
    assert.equal(store.getEffective('sess-smart').finalReview, 'off')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('pre-return compact & pacing: idle host compaction runs on Executor before Planner/FinalReview, no fake compress steer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-compact-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 0,
      finalReview: 'smart',
      compactBeforePlannerTokens: 120000,
    })
    const llm = createMockLlm()
    const compactCalls = []
    const compaction = {
      compactNow: async (ag) => {
        compactCalls.push({ model: ag.model.current().model })
        return { shadowedTokenCount: 95000 }
      },
    }
    const controller = new OrchestratorController({ store, llm, getCompaction: () => compaction })
    const agent = createMockAgent('sess-compact')
    controller.onAgentCreated(agent)

    // 1. Below threshold (80K) -> no idle compaction queued, switches straight to Planner
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ summary: 'Small', plan: '- Small task' }, { agent, callId: 'hc1', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'assistant/message', data: { usage: { inputTokens: 80000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 } } })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 0)
    assert.equal(store.getSession('sess-compact').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    assert.equal(compactCalls.length, 0)

    // 2. Above threshold (150K) -> keeps model on Executor, runs compactNow on idle, then switches to Planner
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ summary: 'Large', plan: '- Large task' }, { agent, callId: 'hc2', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'assistant/message', data: { usage: { inputTokens: 2000, cacheReadTokens: 148000, cacheWriteTokens: 0, outputTokens: 600 } } })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 0, 'must NOT steer fake compress tool prompt')
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017', 'must stay on cheap Executor for idle compaction')
    await controller.onAgentStatus(agent, 'idle')
    assert.equal(compactCalls.length, 1)
    assert.equal(compactCalls[0].model, 'deepseek-v4.1-flash-1017')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    assert.equal(store.getSession('sess-compact').history.some((h) => h.type === 'pre_return_compact' && /95K/.test(h.summary)), true)

    // 3. Above threshold + Final Review needed -> compacts on idle Executor, then wakes Final Review via followup
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ summary: 'Large review', plan: '- Risky', review: 'required' }, { agent, callId: 'hc3', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'assistant/message', data: { usage: { inputTokens: 160000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 } } })
    controller.onTurnStopping({ agent })
    await controller.onAgentStatus(agent, 'idle')
    assert.equal(compactCalls.length, 2)
    assert.equal(agent.followups.length, 1)
    assert.match(agent.followups[0].content[0].text, /\[final review\]|\[plan review\]/)

    // 4. /orchestrator compact 80k and off
    const cmd80 = await handleOrchestratorCommand({ agent, rawInput: 'compact 80k', controller, store, llm })
    assert.equal(cmd80.kind, 'success')
    assert.equal(store.getEffective('sess-compact').compactBeforePlannerTokens, 80000)
    const cmdOff = await handleOrchestratorCommand({ agent, rawInput: 'compact off', controller, store, llm })
    assert.equal(cmdOff.kind, 'success')
    assert.equal(store.getEffective('sess-compact').compactBeforePlannerTokens, 0)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('v0.3.0 fast-failover, first-pass accounting, structured handoff, and /orchestrator failover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-v03-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 0,
      finalReview: 'off',
      failoverConsecutiveErrors: 3,
    })
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm })
    const agent = createMockAgent('sess-failover')
    controller.onAgentCreated(agent)

    // 1. Clean 1-handoff turn -> completedTurns=1, firstPassTurns=1
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    const handoffRes = await controller.executeHandoff({
      summary: 'Structured task',
      plan: '- Step 1\n- Step 2',
      targetFiles: ['src/a.js', 'src/b.js'],
      verifyCommand: 'npm test',
      replanIf: ['tests fail twice'],
    }, { agent, callId: 'hf-s1', signal: new AbortController().signal })
    assert.equal(handoffRes.handedOff, true)
    assert.deepEqual(handoffRes.targetFiles, ['src/a.js', 'src/b.js'])
    assert.match(store.getSession('sess-failover').activePlan, /Target files:/)
    assert.match(store.getSession('sess-failover').activePlan, /Verify:\n`npm test`/)
    assert.match(store.getSession('sess-failover').activePlan, /Re-plan if:/)
    controller.onTurnStopping({ agent })
    assert.equal(store.getSession('sess-failover').completedTurns, 1)
    assert.equal(store.getSession('sess-failover').firstPassTurns, 1)

    // 2. 2 errors + 1 success resets consecutive counter (no failover); then 3 consecutive errors triggers auto-failover
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    await controller.executeHandoff({ summary: 'Failover test', plan: '- Run' }, { agent, callId: 'hf-s2', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'err1', message: { toolCallId: 'e1' } } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'err2', message: { toolCallId: 'e2' } } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: false, message: { toolCallId: 'ok1' } } })
    assert.equal(store.getSession('sess-failover').phase, 'executing')

    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'boom-1', message: { toolCallId: 'f1' } } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'boom-2', message: { toolCallId: 'f2' } } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'boom-3', message: { toolCallId: 'f3' } } })

    const st = store.getSession('sess-failover')
    assert.equal(st.phase, 'planning')
    assert.equal(st.autoFailoverCount, 1)
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    assert.equal(controller._runtimeFor('sess-failover').pendingReview?.kind, 'error_failover')

    controller.onTurnStopping({ agent })
    assert.equal(st.completedTurns, 2)
    assert.equal(st.firstPassTurns, 1)

    // 3. /orchestrator failover command
    const f4 = await handleOrchestratorCommand({ agent, rawInput: 'failover 4', controller, store, llm })
    assert.equal(f4.kind, 'success')
    assert.equal(store.getEffective('sess-failover').failoverConsecutiveErrors, 4)
    const fOff = await handleOrchestratorCommand({ agent, rawInput: 'failover off', controller, store, llm })
    assert.equal(fOff.kind, 'success')
    assert.equal(store.getEffective('sess-failover').failoverConsecutiveErrors, 0)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('tool admission stays stable across phases and after disabling (KV-cache prefix)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-tools-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 1,
    })
    const agent = createMockAgent('sess-tools')
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    controller.onAgentCreated(agent)

    // Before enable: tools are not admitted (session not entered).
    assert.equal(controller.isToolAdmitted(HANDOFF_TOOL, agent), false)
    assert.equal(controller.isToolAdmitted(HANDBACK_TOOL, agent), false)

    // Simulate an explicit user enable: entered = true and phase = planning.
    const state = store.ensureSession(agent.id)
    state.entered = true
    state.phase = 'planning'
    store.updateSession(agent.id, { enabled: true })

    const expectAdmitted = () => {
      assert.equal(controller.isToolAdmitted(HANDOFF_TOOL, agent), true)
      assert.equal(controller.isToolAdmitted(HANDBACK_TOOL, agent), true)
    }
    expectAdmitted() // planning

    await controller.executeHandoff(
      { summary: 'S', plan: '# S\n1. Do' },
      { agent, callId: 'c1', signal: new AbortController().signal },
    )
    expectAdmitted() // executing
    await controller.onPreStep({ agent, messages: [], step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    controller.onSessionEvent(agent.session, { type: 'step/end', data: { step: 2 } })
    expectAdmitted() // scheduled checkpoint -> planning
    // Checkpoint returns to planning; re-enter execution before testing handback.
    await controller.executeHandoff({ summary: 'S2', plan: '# S2\n1. Do' }, { agent, callId: 'c1b', signal: new AbortController().signal })
    expectAdmitted() // executing again
    await controller.executeHandback({ reason: 'r', report: 'b' }, { agent, callId: 'c2', signal: new AbortController().signal })
    expectAdmitted() // handback -> planning
    controller.onTurnStopping({ agent })
    expectAdmitted() // turn-stopping / final review
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })
    expectAdmitted() // user interrupt

    // Even if the session is later disabled, an entered session keeps the tool
    // set stable so assembly.tools does not mutate mid-session.
    store.updateSession(agent.id, { enabled: false })
    expectAdmitted()
    await store.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('approval gate fails closed when no answerer exists', async () => {
  let store
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-approval-'))
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      requireUserApproval: true,
    })
    const agent = createMockAgent('sess-approval')
    const controller = new OrchestratorController({ store, llm: createMockLlm(), getUserQuestions: () => undefined })
    controller.onAgentCreated(agent)
    await assert.rejects(
      () => controller.executeHandoff({ summary: 'S', plan: '# S\n1. Do' }, { agent, callId: 'c1', signal: new AbortController().signal }),
      /no user-question provider/i,
    )
    assert.equal(store.getSession(agent.id).phase, 'planning')
    assert.equal(agent.selections.length, 1) // only the initial planner sync, no handoff
  } finally {
    await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('approval gate cancel and explicit approve; recheck after await', async () => {
  let store
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-approval2-'))
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      requireUserApproval: true,
    })
    const agent = createMockAgent('sess-approval2')
    let mode = 'cancel'
    const controller = new OrchestratorController({
      store,
      llm: createMockLlm(),
      getUserQuestions: () => ({
        ask: async () => {
          if (mode === 'cancel') throw Object.assign(new Error('cancelled'), { code: 'ASK_CANCELLED' })
          return { answers: [{ id: 'orchestrator-plan-review', selected: ['Approve'] }] }
        },
      }),
    })
    controller.onAgentCreated(agent)
    const cancelled = await controller.executeHandoff({ summary: 'S', plan: '# S\n1. Do' }, { agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(cancelled.handedOff, false)
    assert.equal(store.getSession(agent.id).phase, 'planning')
    mode = 'approve'
    const ok = await controller.executeHandoff({ summary: 'S', plan: '# S\n1. Do' }, { agent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(ok.handedOff, true)
    assert.equal(store.getSession(agent.id).phase, 'executing')
  } finally {
    await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('verification evidence only from observed tool results, never model prose', async () => {
  let store
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-evidence-'))
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
    })
    const agent = createMockAgent('sess-evidence')
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    controller.onAgentCreated(agent)
    await controller.executeHandoff({ summary: 'S', plan: '# S\n1. Do', verifyCommand: 'npm test' }, { agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'not-observed')
    // Model prose is not observed by the session event stream.
    controller.onSessionEvent(agent.session, { type: 'assistant/message', data: { usage: { inputTokens: 10 }, message: { content: [{ type: 'text', text: 'npm test passed' }] } } })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'not-observed')
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'bash', callId: 'v1', args: { command: 'npm test' } } })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'observed-pending')
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'FAIL', message: { toolCallId: 'v1' } } })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'failed')
    const notice = buildReviewNotice('final_review', {
      executor: 'exec',
      planSummary: 'S',
      verification: controller._runtimeFor(agent.id).verifyEvidence,
    })
    const text = notice.content[0].text
    assert.match(text, /failed/)
    assert.doesNotMatch(text, /npm test/) // raw command is intentionally not injected into the prompt
  } finally {
    await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('dedicated reviewer phase: executing -> reviewing -> handoff fix -> reviewing -> planning + round cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-reviewer-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'always',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewer: { provider: 'openai', model: 'gpt-5.4-codex', reasoningEffort: 'high' },
    })

    const llm = {
      listProviders: () => [{ id: 'openai' }, { id: 'qwen-token-plan-cn' }],
      listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }, { id: 'gpt-5.4-codex' }] : [{ id: 'deepseek-v4.1-flash-1017' }]),
    }
    const agent = createMockAgent('sess-rev-1')
    const controller = new OrchestratorController({ store, llm, maxFinalReviewRounds: 2 })
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } })

    // 1. Planner hands off to Executor
    await controller.executeHandoff({ summary: 'Implement X', plan: '# X\n1. Edit a.js' }, { agent, callId: 'h1', signal: new AbortController().signal })
    assert.equal(store.getSession(agent.id).phase, 'executing')

    // 2. Executor finishes -> enters reviewing phase on dedicated Reviewer
    controller.onTurnStopping({ agent })
    const s1 = store.getSession(agent.id)
    assert.equal(s1.phase, 'reviewing')
    assert.equal(agent.selections.at(-1).model, 'gpt-5.4-codex')
    assert.equal(agent.selections.at(-1).reasoningEffort, 'high')
    assert.match(agent.steered.at(-1).content[0].text, /phase -> reviewing/)

    // Read-only guard applies in reviewing phase
    assert.ok(controller.checkGuard({ agent, name: 'edit', arguments: {} })?.reason.includes('Final Review'))
    assert.ok(controller.checkGuard({ agent, name: 'compress', arguments: {} })?.reason.includes('Final Review'))
    assert.equal(controller.checkGuard({ agent, name: 'bash', arguments: { command: 'git diff' } }), undefined)

    // 3. Option A: Reviewer finds a defect and hands off directly back to Executor
    await controller.executeHandoff({ summary: 'Fix edge case', plan: '- Handle null in a.js' }, { agent, callId: 'h2', signal: new AbortController().signal })
    assert.equal(store.getSession(agent.id).phase, 'executing')
    assert.equal(agent.selections.at(-1).model, 'deepseek-v4.1-flash-1017')

    // 4. Executor finishes fix -> round 2 reviewing
    controller.onTurnStopping({ agent })
    assert.equal(store.getSession(agent.id).phase, 'reviewing')
    assert.equal(agent.selections.at(-1).model, 'gpt-5.4-codex')

    // 5. Reviewer approves and stops without handoff -> returns to planning on Planner
    controller.onTurnStopping({ agent })
    assert.equal(store.getSession(agent.id).phase, 'planning')
    assert.equal(agent.selections.at(-1).model, 'gpt-6.2-sol')

    // 6. Verify round cap (maxFinalReviewRounds = 2): if Reviewer handed off twice, 3rd stop goes to planning directly
    await controller.executeHandoff({ summary: 'R1', plan: '- R1' }, { agent, callId: 'h3', signal: new AbortController().signal })
    controller.onTurnStopping({ agent }) // round 1
    assert.equal(store.getSession(agent.id).phase, 'reviewing')
    await controller.executeHandoff({ summary: 'R2', plan: '- R2' }, { agent, callId: 'h4', signal: new AbortController().signal })
    controller.onTurnStopping({ agent }) // round 2
    assert.equal(store.getSession(agent.id).phase, 'reviewing')
    await controller.executeHandoff({ summary: 'R3', plan: '- R3' }, { agent, callId: 'h5', signal: new AbortController().signal })
    controller.onTurnStopping({ agent }) // exceeds cap -> planning directly
    assert.equal(store.getSession(agent.id).phase, 'planning')
    assert.equal(agent.selections.at(-1).model, 'gpt-6.2-sol')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('reconcileColdRestart rolls back reviewing phase to planning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-cold-rev-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const s = store.ensureSession('sess-cold-rev')
    s.phase = 'reviewing'
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const count = controller.reconcileColdRestart()
    assert.equal(count, 1)
    assert.equal(store.getSession('sess-cold-rev').phase, 'planning')
    assert.equal(store.getSession('sess-cold-rev').history.at(-1).type, 'cold_restart')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('slash commands: /orchestrator reviewer and /orchestrator usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-cmd-rev-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const llm = createMockLlm()
    const agent = createMockAgent('sess-cmd-rev')
    const controller = new OrchestratorController({ store, llm })
    controller.onAgentCreated(agent)

    const setRes = await handleOrchestratorCommand({
      agent,
      rawInput: 'reviewer openai/gpt-6.2-sol high',
      controller,
      store,
      llm,
    })
    assert.equal(setRes.kind, 'success')
    assert.equal(store.getEffective(agent.id).reviewer.model, 'gpt-6.2-sol')
    assert.equal(store.getEffective(agent.id).reviewer.reasoningEffort, 'high')

    const clearRes = await handleOrchestratorCommand({
      agent,
      rawInput: 'reviewer planner',
      controller,
      store,
      llm,
    })
    assert.equal(clearRes.kind, 'success')
    assert.equal(store.getEffective(agent.id).reviewer, null)

    const mockTelemetry = {
      getSessionTelemetry: () => ({
        steps: [
          extractStepUsage({ role: 'planner', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium', usage: { inputTokens: 1000, cacheReadTokens: 8000, outputTokens: 500 } }),
          extractStepUsage({ role: 'executor', provider: 'google', model: 'gemini-3.5-flash', usage: { inputTokens: 2000, cacheReadTokens: 10000, outputTokens: 800 } }),
          extractStepUsage({ role: 'reviewer', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high', usage: { inputTokens: 1500, cacheReadTokens: 5000, outputTokens: 300 } }),
        ],
        summary: summarizeSteps([
          extractStepUsage({ role: 'planner', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium', usage: { inputTokens: 1000, cacheReadTokens: 8000, outputTokens: 500 } }),
          extractStepUsage({ role: 'executor', provider: 'google', model: 'gemini-3.5-flash', usage: { inputTokens: 2000, cacheReadTokens: 10000, outputTokens: 800 } }),
          extractStepUsage({ role: 'reviewer', provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high', usage: { inputTokens: 1500, cacheReadTokens: 5000, outputTokens: 300 } }),
        ]),
      }),
    }
    const usageRes = await handleOrchestratorCommand({
      agent,
      rawInput: 'usage',
      controller,
      store,
      llm,
      telemetry: mockTelemetry,
    })
    assert.equal(usageRes.kind, 'success')
    assert.match(usageRes.text, /\[Planner\]/)
    assert.match(usageRes.text, /\[Executor\]/)
    assert.match(usageRes.text, /\[Reviewer\]/)
    assert.match(usageRes.text, /openai\/gpt-6\.2-sol/)
    assert.match(usageRes.text, /google\/gemini-3\.5-flash/)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('review #2 & #3: JSON-string tool/call.arguments matches verifyCommand, and queued next-turn does not interrupt Executor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-json-claim-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'off',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
    })
    const agent = createMockAgent('sess-json-claim')
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    await controller.executeHandoff(
      { summary: 'Run tests', plan: '- Fix & test', verifyCommand: 'npm test' },
      { agent, callId: 'h1', signal: new AbortController().signal },
    )

    // Finding #2: DSH emits tool/call.arguments as a raw JSON string.
    controller.onSessionEvent(agent.session, {
      type: 'tool/call',
      data: { name: 'bash', callId: 'call-npm-1', arguments: JSON.stringify({ command: 'npm test' }) },
    })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'observed-pending')

    // Replaying failure result (both data.callId and message.toolCallId shapes)
    controller.onSessionEvent(agent.session, {
      type: 'tool/result',
      data: { isError: true, error: 'Test failed', callId: 'call-npm-1' },
    })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'failed')

    // Re-running verifyCommand after fix updates status back to observed-pending
    controller.onSessionEvent(agent.session, {
      type: 'tool/call',
      data: { name: 'bash', callId: 'call-npm-2', arguments: JSON.stringify({ command: 'npm test' }) },
    })
    assert.equal(controller._runtimeFor(agent.id).verifyEvidence.status, 'observed-pending')

    // Finding #3: Queuing next-turn input only fires agent/inbox/inserted, NOT agent/inbox/claimed.
    const idxSrc = await readFile(new URL('../index.js', import.meta.url), 'utf8')
    const wireSrc = await readFile(new URL('../src/host-wiring.js', import.meta.url), 'utf8')
    assert.match(idxSrc + '\n' + wireSrc, /agent\/inbox\/claimed/)
    assert.doesNotMatch(idxSrc + '\n' + wireSrc, /agent\/inbox\/inserted/)
    assert.equal(store.getSession(agent.id).phase, 'executing')
    assert.equal(store.getSession(agent.id).history.some((h) => h.type === 'user_interrupt'), false)

    // Only when the driver claims the queued message on the next turn does it switch to Planner
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    assert.equal(store.getSession(agent.id).phase, 'planning')
    assert.equal(store.getSession(agent.id).history.at(-1).type, 'user_interrupt')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('review #5: turn with Reviewer rework counts as 1 completed turn and 0 first-pass turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-rework-turn-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'always',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewer: { provider: 'openai', model: 'gpt-6-luna' },
    })
    const agent = createMockAgent('sess-rework-turn')
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    await controller.executeHandoff({ summary: 'S1', plan: '- Step 1' }, { agent, callId: 'h1', signal: new AbortController().signal })
    controller.onTurnStopping({ agent }) // enters reviewing (turn NOT finished yet)
    assert.equal(store.getSession(agent.id).phase, 'reviewing')
    assert.equal(store.getSession(agent.id).completedTurns, 0)

    // Reviewer requests rework
    await controller.executeHandoff({ summary: 'Fix bug', plan: '- Fix' }, { agent, callId: 'h2', signal: new AbortController().signal })
    controller.onTurnStopping({ agent }) // enters reviewing round 2
    assert.equal(store.getSession(agent.id).completedTurns, 0)

    // Reviewer approves -> turn truly finishes
    controller.onTurnStopping({ agent })
    const s = store.getSession(agent.id)
    assert.equal(s.phase, 'planning')
    assert.equal(s.completedTurns, 1)
    assert.equal(s.firstPassTurns, 0)

    // Next user turn: clean execution + Reviewer approves immediately -> completedTurns=2, firstPassTurns=1
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    await controller.executeHandoff({ summary: 'S2', plan: '- Clean' }, { agent, callId: 'h3', signal: new AbortController().signal })
    controller.onTurnStopping({ agent }) // enters reviewing
    controller.onTurnStopping({ agent }) // approves
    assert.equal(s.completedTurns, 2)
    assert.equal(s.firstPassTurns, 1)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('review #6: disabling orchestrator mid-execution stops error_failover and model switching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-disable-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      failoverConsecutiveErrors: 3,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
    })
    const agent = createMockAgent('sess-disable-mid')
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)
    await controller.executeHandoff({ summary: 'Exec', plan: '- Run' }, { agent, callId: 'h1', signal: new AbortController().signal })
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')

    const offRes = await handleOrchestratorCommand({ agent, rawInput: 'off', controller, store, llm: createMockLlm() })
    assert.equal(offRes.kind, 'success')
    assert.equal(store.getEffective(agent.id).enabled, false)
    assert.equal(store.getSession(agent.id).phase, 'planning')

    for (let i = 1; i <= 3; i += 1) {
      controller.onSessionEvent(agent.session, {
        type: 'tool/result',
        data: { isError: true, error: `err-${i}`, callId: `c-${i}` },
      })
    }
    assert.equal(store.getSession(agent.id).autoFailoverCount, 0)
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('direct executor mode: sticky & once, zero prompt/cache mutation, and clean exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-direct-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      finalReview: 'always',
    })
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm })
    const agent = createMockAgent('sess-direct')
    controller.onAgentCreated(agent)

    const baseAssembly = { variables: { provider: 'openai', model: 'gpt-6.2-sol' }, sections: [] }
    const asmBefore = controller.stabilizePromptAssembly(baseAssembly, agent)
    const secBefore = controller.getPromptSection({ agent })
    assert.ok(secBefore.length < 1800, `Expected <1800 chars, got ${secBefore.length}`)
    assert.match(secBefore, /Root-cause-unknown bugs/i)

    // Enter sticky direct mode via slash command
    const execRes = await handleOrchestratorCommand({ agent, rawInput: 'exec', controller, store, llm })
    assert.equal(execRes.kind, 'success')
    assert.equal(store.getSession('sess-direct').phase, 'direct')
    assert.equal(store.getSession('sess-direct').directOnce, false)
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')

    // Prompt prefix & tools remain byte-identical (KV cache preserved)
    assert.deepEqual(controller.stabilizePromptAssembly(baseAssembly, agent), asmBefore)
    assert.equal(controller.getPromptSection({ agent }), secBefore)
    assert.equal(controller.isToolAdmitted(HANDOFF_TOOL, agent), true)
    assert.equal(controller.isToolAdmitted(HANDBACK_TOOL, agent), true)
    assert.equal(controller.checkGuard({ agent, name: 'edit', arguments: {} }), undefined)

    // User turn in direct mode: no Planner switch, no notices injected, no finalReview on stop
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')
    const pre = await controller.onPreStep({ agent, messages: [{ role: 'user', content: 'hi' }], step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(pre.messages.length, 0)
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 0)
    assert.equal(store.getSession('sess-direct').phase, 'direct')
    assert.equal(store.getSession('sess-direct').completedTurns, 0)

    // Exit back to Orchestrated mode cleanly via `/orchestrator plan` (no [plan review] notice)
    const planRes = await handleOrchestratorCommand({ agent, rawInput: 'plan', controller, store, llm })
    assert.equal(planRes.kind, 'success')
    assert.equal(store.getSession('sess-direct').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')

    // One-shot `/orchestrator exec once`: runs 1 turn on Executor then auto-restores Planning
    const onceRes = await handleOrchestratorCommand({ agent, rawInput: 'exec once', controller, store, llm })
    assert.equal(onceRes.kind, 'success')
    assert.equal(store.getSession('sess-direct').phase, 'direct')
    assert.equal(store.getSession('sess-direct').directOnce, true)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    controller.onTurnStopping({ agent })
    assert.equal(store.getSession('sess-direct').phase, 'planning')
    assert.equal(store.getSession('sess-direct').directOnce, false)
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('direct executor escalation: manual handback & repeated failure loop auto-escalation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-direct-esc-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      failoverConsecutiveErrors: 3,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
    })
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm })
    const agent = createMockAgent('sess-direct-esc')
    controller.onAgentCreated(agent)

    // 1. Layer A: Executor calls handback in direct mode -> exits direct, returns to Planner, doesn't taint completedTurns
    controller.setDirectMode('sess-direct-esc', true, agent)
    const hb = await controller.executeHandback({
      reason: 'Cross-module refactor needed',
      report: 'Affects 5 files with API contract tradeoffs.',
    }, { agent })
    assert.equal(hb.handedBack, true)
    assert.equal(hb.fromDirect, true)
    assert.equal(store.getSession('sess-direct-esc').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    assert.equal(store.getSession('sess-direct-esc').completedTurns, 0)

    // 2. Layer B: Repeated failure loop (edit OK -> npm test FAIL × 3) catches loops even when consecutiveToolErrors resets
    controller.setDirectMode('sess-direct-esc', true, agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    for (let i = 1; i <= 3; i += 1) {
      controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'edit', callId: `e-${i}`, arguments: JSON.stringify({ file_path: 'src/a.js' }) } })
      controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: `e-${i}`, isError: false } })
      controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'bash', callId: `t-${i}`, arguments: JSON.stringify({ command: 'npm test' }) } })
      controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: `t-${i}`, isError: true, error: `Assertion failed #${i}` } })
    }
    assert.equal(store.getSession('sess-direct-esc').phase, 'planning')
    assert.equal(agent.model.current().model, 'gpt-6.2-sol')
    assert.equal(store.getSession('sess-direct-esc').autoFailoverCount, 1)
    const pre = await controller.onPreStep({ agent, messages: [], step: 7, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(pre.messages.length, 1)
    assert.match(pre.messages[0].content[0].text, /repeated failures/i)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('upgraded smart finalReview: triggers on unobserved verifyCommand, >=3 unverified edits, and review hint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-smart-v2-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      reviewEverySteps: 0,
      finalReview: 'smart',
    })
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm })
    const agent = createMockAgent('sess-smart-v2')
    controller.onAgentCreated(agent)

    // 1. Unobserved verifyCommand -> triggers final review
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)
    await controller.executeHandoff({ summary: 'Verify', plan: '- Do', verifyCommand: 'npm test' }, { agent, callId: 'h1', signal: new AbortController().signal })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 1)

    // 2. Observed passing verifyCommand -> skips final review
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    await controller.executeHandoff({ summary: 'Verify ok', plan: '- Do', verifyCommand: 'npm test' }, { agent, callId: 'h2', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'bash', callId: 'v1', arguments: JSON.stringify({ command: 'npm test' }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'v1', isError: false } })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 1) // no new steer

    // 3. No verifyCommand + 2 edits -> skips; 3 edits -> triggers
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 3)
    await controller.executeHandoff({ summary: 'Two edits', plan: '- Small' }, { agent, callId: 'h3', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'edit', callId: 'ed1', arguments: '{}' } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'write', callId: 'ed2', arguments: '{}' } })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 1)

    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 4)
    await controller.executeHandoff({ summary: 'Three edits', plan: '- Multi' }, { agent, callId: 'h4', signal: new AbortController().signal })
    for (let i = 1; i <= 3; i += 1) {
      controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'edit', callId: `m-${i}`, arguments: '{}' } })
    }
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 2)

    // 4. review: 'required' triggers even with 0 edits; review: 'skip' skips >=3 unverified writes
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 5)
    await controller.executeHandoff({ summary: 'Req', plan: '- Risky', review: 'required' }, { agent, callId: 'h5', signal: new AbortController().signal })
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 3)

    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 6)
    await controller.executeHandoff({ summary: 'Skip', plan: '- Mechanical', review: 'skip' }, { agent, callId: 'h6', signal: new AbortController().signal })
    for (let i = 1; i <= 4; i += 1) {
      controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'edit', callId: `s-${i}`, arguments: '{}' } })
    }
    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 3)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('real-usage fixes: fallbackExecutor 429 auto-resume, verifyCommand subcommands, direct dedup, nudge cap, refined firstPass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-orch-real-fixes-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1017' },
      fallbackExecutor: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      finalReview: 'smart',
    })
    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm, planNudgeAfterSteps: 5, maxPlanNudgesPerPhase: 2 })
    const agent = createMockAgent('sess-real-fixes')
    controller.onAgentCreated(agent)

    // 1. Planning nudges capped at 2
    let nudgeCount = 0
    for (let s = 1; s <= 15; s += 1) {
      const dec = await controller.onPreStep({ agent, messages: [], step: s, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      if (dec.messages.length > 0) nudgeCount += 1
    }
    assert.equal(nudgeCount, 2)

    // 2. verifyCommand subcommand coverage + refined firstPass (1 non-fatal tool error doesn't veto firstPass)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)
    await controller.executeHandoff({
      summary: 'Compound verify',
      plan: '- Run',
      verifyCommand: 'cd /tmp/app && python3 integrate.py && node --check dist/app.js && node test_labs.js',
    }, { agent, callId: 'hf-sub', signal: new AbortController().signal })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { isError: true, error: 'grep miss', callId: 'g1' } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'bash', callId: 'b1', arguments: JSON.stringify({ command: 'python3 integrate.py' }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b1', isError: false } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { name: 'bash', callId: 'b2', arguments: JSON.stringify({ command: 'node --check dist/app.js && node test_labs.js' }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b2', isError: false } })
    assert.equal(controller._runtimeFor('sess-real-fixes').verifyEvidence.status, 'unconfirmed')
    // Non-fatal tool error still triggers smart final review, and turn still counts as firstPass=1 once review concludes
    controller.onTurnStopping({ agent })
    controller.onTurnStopping({ agent })
    assert.equal(store.getSession('sess-real-fixes').firstPassTurns, 1)

    // 3. fallbackExecutor auto-switches on turn/end upstream error (e.g. 429) and resumes via followup
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 2)
    await controller.executeHandoff({ summary: '429 test', plan: '- Do work' }, { agent, callId: 'hf-429', signal: new AbortController().signal })
    assert.equal(agent.model.current().model, 'deepseek-v4.1-flash-1017')
    controller.onSessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '429 rate limited' } } } })
    assert.equal(agent.model.current().model, 'qwen4-max')
    assert.equal(agent.followups.length, 1)
    assert.match(agent.followups[0].content[0].text, /Fallback Executor/)
    assert.equal(store.getSession('sess-real-fixes').phase, 'executing')

    // 4. Manual executor swap mid-execution resumes cleanly on next user message without user_interrupt
    const swapCmd = await handleOrchestratorCommand({ agent, rawInput: 'executor openai/gpt-6-luna', controller, store, llm })
    assert.equal(swapCmd.kind, 'success')
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 3)
    assert.equal(store.getSession('sess-real-fixes').phase, 'executing')
    assert.equal(agent.model.current().model, 'gpt-6-luna')

    // 5. setDirectMode idempotency: repeated identical calls do not append duplicate direct_enter entries
    const beforeLen = store.getSession('sess-real-fixes').history.length
    controller.setDirectMode('sess-real-fixes', true, agent)
    controller.setDirectMode('sess-real-fixes', true, agent)
    const directEntries = store.getSession('sess-real-fixes').history.slice(beforeLen).filter((h) => h.type === 'direct_enter')
    assert.equal(directEntries.length, 1)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
