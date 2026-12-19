import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { IsolatedWorkerRegistry } from '../src/workers.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

function feedWorkerBash(reg, wid, callId, command, exitCode = 0) {
  reg.recordChildEvent(wid, {
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: { command } },
  })
  reg.recordToolOutcome(wid, callId, {
    exitCode,
    signal: null,
    timedOut: false,
    aborted: false,
    stdout: exitCode === 0 ? 'ok' : 'fail',
    stderr: '',
  })
  reg.recordChildEvent(wid, {
    type: 'tool/result',
    data: { callId, isError: exitCode !== 0, output: { exitCode } },
  })
}

test('RC10 #1: IsolatedWorkerRegistry preserves trailing/leading U+00A0 and U+3000 across register, markResumed, and tool/call (6 negative + positive controls)', () => {
  for (const ch of ['\u00A0', '\u3000']) {
    for (const stage of ['register', 'markResumed', 'exec_extra_char']) {
      const reg = new IsolatedWorkerRegistry()
      const wid = `w-${ch.codePointAt(0)}-${stage}`
      const planCmd = stage === 'exec_extra_char' ? 'node check.cjs alpha' : `node check.cjs alpha${ch}`
      const execCmd = stage === 'exec_extra_char' ? `node check.cjs alpha${ch}` : 'node check.cjs alpha'

      reg.register('p1', {
        workerId: wid,
        executor: 'workbuddy/hy4flash-free',
        verifyCommand: stage === 'markResumed' ? 'npm test' : planCmd,
      })
      if (stage === 'markResumed') {
        reg.markResumed(wid, { verifyCommand: planCmd })
      }
      feedWorkerBash(reg, wid, 'c-1', execCmd, 0)
      assert.notEqual(reg.getWorker(wid).verifyStatus, 'passed', `Expected mismatch rejected for ${stage} U+${ch.codePointAt(0).toString(16)}`)
      assert.equal(reg.getWorker(wid).verifyStatus, 'not-observed')
    }

    // Positive control: exact trailing char passes
    const regOk = new IsolatedWorkerRegistry()
    const widOk = `w-ok-${ch.codePointAt(0)}`
    const exactCmd = `node check.cjs alpha${ch}`
    regOk.register('p1', { workerId: widOk, executor: 'workbuddy/hy4flash-free', verifyCommand: exactCmd })
    feedWorkerBash(regOk, widOk, 'c-ok', exactCmd, 0)
    assert.equal(regOk.getWorker(widOk).verifyStatus, 'passed')

    // Negative control: middle U+00A0/U+3000 vs ASCII space
    const regMid = new IsolatedWorkerRegistry()
    const widMid = `w-mid-${ch.codePointAt(0)}`
    regMid.register('p1', { workerId: widMid, executor: 'workbuddy/hy4flash-free', verifyCommand: `node check.cjs alpha${ch}beta` })
    feedWorkerBash(regMid, widMid, 'c-mid', 'node check.cjs alpha beta', 0)
    assert.equal(regMid.getWorker(widMid).verifyStatus, 'not-observed')
  }
})

test('RC10 #2: upstream executeHandoff preserves trailing/leading U+00A0 and U+3000 in verifyCommand', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc10-ctrl-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    trackDirStores(dir, [store])
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      contractMode: 'off',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const llm = {
      listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
      listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
    }
    const ctrl = new OrchestratorController({ store, llm })
    const agent = {
      id: 's-rc10-ctrl',
      cwd: dir,
      model: { current: () => ({ provider: 'openai', model: 'gpt-6.2-sol' }), select: () => {} },
    }
    ctrl.onAgentCreated(agent)
    const cmdWithNbsp = 'node check.cjs alpha\u00A0'
    const res = await ctrl.executeHandoff({
      summary: 'Run check',
      plan: '1. Edit file\n2. Verify',
      targetFiles: ['a.js'],
      verifyCommand: cmdWithNbsp,
      mode: 'inline',
    }, { agent })
    assert.equal(res.handedOff, true)
    assert.equal(res.verifyCommand, cmdWithNbsp)
    assert.equal(ctrl._runtimeFor('s-rc10-ctrl').verifyEvidence.command, cmdWithNbsp)
  } finally {
    await cleanupTempDir(dir)
  }
})
