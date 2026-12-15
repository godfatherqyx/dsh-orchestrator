import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ContractStore } from '../src/contract-store.js'
import { handleOrchestratorCommand } from '../src/commands.js'
import { CONTRACT_TOOL_NAME, HANDOFF_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

test('P0-5 downgrade drill: switching contractMode on -> off stops new contract dispatches, keeps v4 state & v1 telemetry intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-downgrade-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      contractMode: 'on',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    const contracts = new ContractStore({ storageDir: dir })
    const llm = {
      listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
      listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
    }
    const controller = new OrchestratorController({ store, llm, contracts })
    const sid = 'sess-down-1'
    const agent = {
      id: sid,
      status: 'idle',
      session: { id: sid, header: { cwd: dir } },
      model: { provider: 'openai', model: 'gpt-6.2-sol', select(sel) { this.provider = sel.provider; this.model = sel.model } },
      steer() {},
      followup() {},
    }
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update README' }] }, 1)

    assert.equal(controller.isToolAdmitted(CONTRACT_TOOL_NAME, agent), true)
    assert.equal(controller.isToolAdmitted(HANDOFF_TOOL, agent), false)

    // Record an ordinary telemetry event and a partial contract ledger
    telemetry.recordSessionEvent(agent.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'openai', model: 'gpt-6.2-sol' } }, usage: { inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 } },
    }, 'planner', { provider: 'openai', model: 'gpt-6.2-sol' })
    await contracts.saveSession(sid, {
      taskId: 't-down',
      workStatus: 'paused',
      verificationStatus: 'partial',
      items: [{ id: 'doc', status: 'missing' }],
      checks: [{ id: 'c1', status: 'missing' }],
    })

    // Downgrade via slash command `/orchestrator contract off`
    const cmdRes = await handleOrchestratorCommand({ agent, rawInput: 'contract off', controller, store, llm, telemetry })
    assert.equal(cmdRes.kind, 'success')
    assert.match(cmdRes.text, /OFF/)

    // Immediately reverts admission back to legacy handoff; unverified contract stays partial (never passed)
    assert.equal(controller.isToolAdmitted(CONTRACT_TOOL_NAME, agent), false)
    assert.equal(controller.isToolAdmitted(HANDOFF_TOOL, agent), true)
    const snap = controller.getSnapshot(sid)
    assert.equal(snap.session.contract.verificationStatus, 'partial')

    await store.flush()
    await telemetry.flush()
    await contracts.flush()

    // Verify v4 state.json and v1 telemetry.json remain valid for v0.8.6 readers
    const stateJson = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    const telJson = JSON.parse(await readFile(join(dir, 'telemetry.json'), 'utf8'))
    assert.equal(stateJson.version, 4)
    assert.equal(telJson.version, 1)
    assert.equal(telJson.sessions[sid].steps.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
