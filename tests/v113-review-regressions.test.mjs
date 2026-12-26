import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { OrchestratorStore } from '../src/storage.js'
import { ContractStore } from '../src/contract-store.js'
import { OrchestratorController } from '../src/state-machine.js'
import { assessCheckOutputHealth, EVIDENCE_STATUS, EvidenceTracker } from '../src/evidence.js'
import { handleOrchestratorCommand } from '../src/commands.js'

const PLANNER = { provider: 'local', model: 'planner' }
const EXECUTOR = { provider: 'local', model: 'executor' }
const LLM = { listProviders: () => [{ id: 'local' }], listModels: () => ['planner', 'executor', 'other', 'backup'].map((id) => ({ id })) }
const BASE_CONFIG = { defaultEnabled: true, executionMode: 'inline', contractMode: 'on', planner: PLANNER, executor: EXECUTOR }

function localNodeTest(cwd, name) {
  const { NODE_OPTIONS, NODE_TEST_CONTEXT, SIGNAL_113, ...env } = process.env
  const r = spawnSync(process.execPath, ['--test', name], { cwd, encoding: 'utf8', timeout: 15000, env })
  if (r.error) throw r.error
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr }
}

async function withFixture(prefix, run, { shell = 'bash', config = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const storageDir = join(root, 'db')
  const cwd = join(root, 'project')
  await mkdir(cwd, { recursive: true })
  const store = new OrchestratorStore({ storageDir })
  const contracts = new ContractStore({ storageDir })
  await store.load()
  store.updateGlobal({ ...BASE_CONFIG, ...config })
  const ctrl = new OrchestratorController({ store, contracts, llm: LLM })
  ctrl.artifactIsolation.getSessionRoot = () => join(root, 'outside')
  let model = PLANNER
  const agent = {
    id: prefix,
    status: 'idle',
    session: { id: prefix, header: { cwd } },
    ctx: { tools: { get: (n) => (n === shell ? { name: n } : undefined) } },
    model: { current: () => model, select: (x) => { model = x } },
    steer: () => true,
    followup: () => true,
  }
  ctrl.onAgentCreated(agent)
  const event = (type, data) => ctrl.onSessionEvent(agent.session, { type, data })
  const user = (text, turn = 1) => {
    event('turn/start', { turn })
    ctrl.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
  }
  const submit = (args, callId = 'sub-1') => ctrl.executeContract(args, { agent, callId, signal: new AbortController().signal })
  const tool = async (name, callId, args, act) => {
    const exec = { agent, callId, name, arguments: Object.freeze(args) }
    event('tool/call', { callId, name, arguments: JSON.stringify(args) })
    const denied = ctrl.checkGuard(exec)
    if (denied) return { blocked: true, reason: denied.reason }
    const output = await act()
    ctrl.onToolPostExecute(exec, { output, isError: output.exitCode !== 0 })
    ctrl.onToolResult(exec, { output, isError: output.exitCode !== 0 })
    event('tool/result', { callId, isError: output.exitCode !== 0 })
    return { blocked: false, output }
  }
  const finish = async (turn = 1) => {
    await ctrl.onTurnStopping({ agent, turn })
    await contracts.flush()
    return {
      ledger: contracts.getCached(prefix),
      progress: ctrl.getTaskProgress(prefix, () => true),
      rt: ctrl.runtime.get(prefix),
    }
  }
  try {
    await run({ root, storageDir, cwd, store, contracts, ctrl, agent, event, user, submit, tool, finish })
  } finally {
    await Promise.all([store.flush(), contracts.flush()])
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
}

// ---------------------------------------------------------------------------
// Wave 1 (P1-1, P1-2, F-07, F-03): Evidence trustworthiness
// ---------------------------------------------------------------------------

for (const kind of ['valid', 'skipped', 'sub-default', 'sub-regression', 'sub-regression-root-ran']) {
  test(`handoff-evidence: ${kind}`, async () => {
    await withFixture(`handoff-${kind}`, async ({ cwd, user, submit, tool, finish }) => {
      const sub = kind.startsWith('sub-')
      const dir = sub ? join(cwd, 'api') : cwd
      const name = 'scope.test.cjs'
      const command = `node --test ${name}`
      const source = (value, skip) =>
        `require('node:test')('value', { skip: ${skip} }, () => ` +
        `require('node:assert/strict').equal(${value}, 2))`
      await writeFile(join(cwd, name), source(sub && kind !== 'sub-regression-root-ran' ? 3 : 2, kind === 'skipped'))
      if (sub) {
        await mkdir(dir)
        await writeFile(join(dir, name), source(2, false))
      }
      user('核对结果，仓库根目录也必须回归。')
      const repo = kind === 'sub-regression' || kind === 'sub-regression-root-ran'
      const r = await submit({
        action: 'submit',
        plan: '核对结果',
        writeTargets: [],
        items: [{ id: 'i', quote: '核对结果', expect: '通过', checks: ['c'] }],
        checks: [{ id: 'c', when: 'after', command, ...(repo ? { cwd: 'api' } : {}) }],
        ...(repo ? { verifyCommand: command } : {}),
      })
      assert.equal(r.ok, true, r.error)
      const rootResult = localNodeTest(cwd, name)
      assert.equal(rootResult.exitCode, sub && kind !== 'sub-regression-root-ran' ? 1 : 0)
      if (kind === 'skipped') assert.match(rootResult.stdout, /# skipped 1/)
      const run = await tool('bash', 'b1', { command, workdir: dir }, () => ({
        ...localNodeTest(dir, name), cwd: dir,
      }))
      assert.equal(run.blocked, false, run.reason)
      assert.equal(run.output.exitCode, 0)
      if (kind === 'sub-regression-root-ran') {
        const rootRun = await tool('bash', 'b2', { command, workdir: cwd }, () => ({
          ...localNodeTest(cwd, name), cwd,
        }))
        assert.equal(rootRun.blocked, false, rootRun.reason)
        assert.equal(rootRun.output.exitCode, 0)
      }
      const { ledger, progress } = await finish()
      assert.ok(ledger && progress)
      const expectPass = kind === 'valid' || kind === 'sub-regression-root-ran'
      assert.equal(ledger.verificationStatus === 'verified', expectPass)
      assert.equal(progress.complete, expectPass)
    })
  })
}

test('P1-1 T03/T04: mid-flight edit before test exit and post-receipt edit invalidate verification', async () => {
  for (const timing of ['during', 'after']) {
    await withFixture(`t03-${timing}`, async ({ cwd, user, submit, tool, finish }) => {
      const file = join(cwd, 'format.cjs')
      const testFile = 'compat.test.cjs'
      const command = `node --test ${testFile}`
      await writeFile(file, 'module.exports = 0')
      await writeFile(join(cwd, testFile), `const test=require('node:test'),a=require('node:assert/strict'),v=require('./format.cjs')
test('compat',async()=>{if(process.env.SIGNAL_113==='yes'){
  console.log('INPUT_LOADED_113');const until=Date.now()+5000
  while(require('node:fs').readFileSync('./format.cjs','utf8')!=='module.exports = 2'){
    if(Date.now()>until) throw Error('parent did not edit'); await new Promise(r=>setTimeout(r,5))
  }
} a.equal(v,1)})`)
      user('修复 format.cjs 使它导出数字 1，运行测试。')
      const sub = await submit({
        action: 'submit',
        plan: '修复导出值并运行测试',
        writeTargets: ['format.cjs'],
        items: [{ id: 'one', quote: '导出数字 1', expect: '导出 1', checks: ['ci'] }],
        checks: [{ id: 'ci', when: 'after', command }],
      })
      assert.equal(sub.ok, true, sub.error)
      const edit = await tool('edit', 'e1', { file_path: file, old_string: 'module.exports = 0', new_string: 'module.exports = 1' }, async () => {
        await writeFile(file, 'module.exports = 1')
        return { exitCode: 0 }
      })
      assert.equal(edit.blocked, false)
      const run = await tool('bash', 'b1', { command, workdir: cwd }, () => {
        if (timing !== 'during') return { ...localNodeTest(cwd, testFile), cwd }
        const { NODE_OPTIONS, NODE_TEST_CONTEXT, ...env } = process.env
        return new Promise((ok, no) => {
          const child = spawn(process.execPath, ['--test', '--test-reporter=tap', testFile], { cwd, env: { ...env, SIGNAL_113: 'yes' }, timeout: 10000 })
          let stdout = '', stderr = '', sent = false
          child.stdout.on('data', (s) => {
            stdout += s
            if (!sent && stdout.includes('INPUT_LOADED_113')) {
              sent = true
              writeFile(file, 'module.exports = 2').catch(no)
            }
          })
          child.stderr.on('data', (s) => { stderr += s })
          child.on('error', no)
          child.on('close', (exitCode) => (sent && exitCode === 0 ? ok({ exitCode, stdout, stderr, cwd }) : no(new Error(stdout + stderr))))
        })
      })
      assert.equal(run.output.exitCode, 0)
      if (timing === 'after') await writeFile(file, 'module.exports = 2')
      const { ledger, progress, rt } = await finish()
      assert.notEqual(ledger.verificationStatus, 'verified', `timing=${timing} must not verify stale code`)
      assert.notEqual(progress.complete, true)
      assert.equal(Boolean(rt?.contractTracker?.userEditConflict) || (ledger.riskIds || []).includes('user_edit_conflict') || (ledger.riskIds || []).includes('external_file_modified'), true)
      assert.equal(localNodeTest(cwd, testFile).exitCode, 1)
    })
  }
})

test('P1-1 T08/T09: inline non-contract edit after passing verify revokes pass, triggers smart review, and does not count first-pass', async () => {
  await withFixture('t08-inline', async ({ cwd, store, ctrl, agent, event, user, tool }) => {
    store.updateGlobal({ contractMode: 'off', finalReview: 'smart', executionMode: 'auto' })
    const file = join(cwd, 'a.js')
    await writeFile(file, 'export const v = 1\n')
    user('fix a.js')
    const h = await controllerHandoff(ctrl, agent, {
      mode: 'inline',
      summary: 'fix a.js',
      plan: '- edit a.js',
      targetFiles: ['a.js'],
      verifyCommand: 'node --test a.test.cjs',
    })
    assert.equal(h.handedOff, true)
    await tool('bash', 'b1', { command: 'node --test a.test.cjs', workdir: cwd }, () => ({ exitCode: 0, stdout: '# pass 1\n# fail 0\n', cwd }))
    assert.equal(ctrl.runtime.get('t08-inline').verifyEvidence.status, 'passed')

    // Mutate after passing verify
    const steered = []
    const origSteer = agent.steer
    agent.steer = (m) => { steered.push(m); return origSteer(m) }
    await tool('edit', 'e1', { file_path: file, old_string: '1', new_string: '2' }, () => ({ exitCode: 0 }))
    assert.equal(ctrl.runtime.get('t08-inline').verifyEvidence.status, 'stale')
    const evalRes = ctrl._evaluateSmartFinalReview(store.getEffective('t08-inline'), store.getSession('t08-inline'), ctrl.runtime.get('t08-inline'))
    assert.equal(evalRes.shouldReview, true)
    assert.ok(evalRes.reasons.includes('verify_stale'))
    await ctrl.onTurnStopping({ agent, turn: 1 })
    assert.equal(steered.length, 1, 'smart review must steer after post-pass edit')
    assert.equal(store.getSession('t08-inline').firstPassTurns || 0, 0)
  })
})

async function controllerHandoff(ctrl, agent, args) {
  return ctrl.executeHandoff(args, { agent, callId: 'h-1', signal: new AbortController().signal })
}

test('P1-1 F-08: sensitive-named writeTarget stays unread AND fails closed as input_unconfirmed', async () => {
  await withFixture('f08-secret', async ({ cwd, user, submit, tool, finish }) => {
    const file = join(cwd, 'secret-store.js')
    await writeFile(file, 'module.exports = { v: 1 }\n')
    user('update secret-store.js')
    const sub = await submit({
      action: 'submit',
      plan: 'update secret-store.js',
      writeTargets: ['secret-store.js'],
      items: [{ id: 'i1', quote: 'update', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node -e "process.exit(0)"' }],
    })
    assert.equal(sub.ok, true, sub.error)
    await tool('edit', 'e1', { file_path: file, old_string: '1', new_string: '2' }, async () => {
      await writeFile(file, 'module.exports = { v: 2 }\n')
      return { exitCode: 0 }
    })
    await tool('bash', 'b1', { command: 'node -e "process.exit(0)"', workdir: cwd }, () => ({ exitCode: 0, stdout: '', cwd }))
    await writeFile(file, 'module.exports = { v: 3 }\n')
    const { ledger, progress } = await finish()
    assert.notEqual(ledger.verificationStatus, 'verified')
    assert.notEqual(progress.complete, true)
  })
})

test('P1-2: unified test-runner output matrix (Node, pytest, Go, Cargo multi-suite, Jest, Mocha, silent exit 0, non-zero passed)', () => {
  const cases = [
    ['node skipped', { exitCode: 0, stdout: '# tests 1\n# suites 0\n# pass 0\n# fail 0\n# skipped 1\n' }, false, 'all_tests_skipped'],
    ['node passed', { exitCode: 0, stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n' }, true, 'exit_zero_clean'],
    ['pytest skipped', { exitCode: 0, stdout: '0 passed, 2 skipped in 0.12s' }, false, 'all_tests_skipped'],
    ['pytest empty', { exitCode: 0, stdout: 'collected 0 items\nno tests ran in 0.01s' }, false, 'empty_test_suite'],
    ['pytest mixed', { exitCode: 0, stdout: '2 passed, 1 skipped in 0.25s' }, true, 'exit_zero_clean'],
    ['go empty', { exitCode: 0, stdout: '?   example.com/pkg [no test files]\n' }, false, 'empty_test_suite'],
    ['go mixed', { exitCode: 0, stdout: '?   example.com/a [no test files]\nok  example.com/b 0.01s\n' }, true, 'exit_zero_clean'],
    ['cargo multi-suite valid', { exitCode: 0, stdout: 'running 2 tests\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n\nDoc-tests foo\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n' }, true, 'exit_zero_clean'],
    ['cargo all empty', { exitCode: 0, stdout: 'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n' }, false, 'empty_test_suite'],
    ['cargo all ignored', { exitCode: 0, stdout: 'running 2 tests\ntest result: ok. 0 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out\n' }, false, 'all_tests_skipped'],
    ['jest skipped', { exitCode: 0, stdout: 'Tests:       2 skipped, 2 total\n' }, false, 'all_tests_skipped'],
    ['jest passed', { exitCode: 0, stdout: 'Tests:       1 skipped, 2 passed, 3 total\n' }, true, 'exit_zero_clean'],
    ['mocha pending', { exitCode: 0, stdout: '  0 passing (3ms)\n  2 pending\n' }, false, 'all_tests_skipped'],
    ['mocha passed', { exitCode: 0, stdout: '  2 passing (5ms)\n  1 pending\n' }, true, 'exit_zero_clean'],
    ['silent exit 0', { exitCode: 0, stdout: '' }, true, 'exit_zero_clean'],
    ['nonzero with passed text', { exitCode: 1, stdout: '2 passed, 1 failed\n' }, false, 'exit_1'],
  ]
  for (const [label, output, expectedTrusted, expectedReason] of cases) {
    const res = assessCheckOutputHealth({ output })
    assert.equal(res.trusted, expectedTrusted, `${label}: trusted mismatch (${JSON.stringify(res)})`)
    assert.equal(res.reason, expectedReason, `${label}: reason mismatch (${JSON.stringify(res)})`)
  }
})

test('P2 F-07: assertion stdout "expected 200, got 401" followed by passing check does not pause as missing creds', async () => {
  await withFixture('f07-assert-401', async ({ cwd, user, submit, tool, finish }) => {
    const file = join(cwd, 'app.js')
    await writeFile(file, 'module.exports = 401\n')
    user('fix status code to 200')
    const sub = await submit({
      action: 'submit',
      plan: 'fix status',
      writeTargets: ['app.js'],
      items: [{ id: 'i1', quote: 'fix status', expect: '200', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node --test status.test.cjs' }],
    })
    assert.equal(sub.ok, true, sub.error)
    await tool('bash', 'b1', { command: 'node --test status.test.cjs', workdir: cwd }, () => ({
      exitCode: 1,
      stdout: 'AssertionError: expected 200, got 401\n',
      cwd,
    }))
    await tool('edit', 'e1', { file_path: file, old_string: '401', new_string: '200' }, async () => {
      await writeFile(file, 'module.exports = 200\n')
      return { exitCode: 0 }
    })
    await tool('bash', 'b2', { command: 'node --test status.test.cjs', workdir: cwd }, () => ({
      exitCode: 0,
      stdout: '# pass 1\n# fail 0\n',
      cwd,
    }))
    const { ledger, progress, rt } = await finish()
    assert.equal(rt.contractMissingCreds, false)
    assert.equal(ledger.verificationStatus, 'verified')
    assert.equal(progress.complete, true)
  })
})

test('P2 F-03: 3 shared items keep 5-key taskProgress and status reports honest verification scope', async () => {
  await withFixture('f03-scope', async ({ cwd, store, ctrl, agent, user, submit, tool, finish }) => {
    user('导出 CSV：保留中文列名，空值留空，JSON 不变')
    const sub = await submit({
      action: 'submit',
      plan: '导出 CSV',
      writeTargets: [],
      criteria: ['保留中文列名', '空值留空', 'JSON 不变'],
      verify: ['node --test csv.test.cjs'],
    })
    assert.equal(sub.ok, true, sub.error)
    await tool('bash', 'b1', { command: 'node --test csv.test.cjs', workdir: cwd }, () => ({
      exitCode: 0, stdout: '# pass 1\n# fail 0\n', cwd,
    }))
    const { progress } = await finish()
    assert.deepEqual(Object.keys(progress).sort(), ['complete', 'stage', 'total', 'v', 'verified'])
    assert.equal(progress.verified, 3)
    assert.equal(progress.total, 3)
    const status = await handleOrchestratorCommand({
      agent, rawInput: 'status', controller: ctrl, store, llm: LLM, canAccessSession: () => true,
    })
    assert.match(status.text, /Verification scope: 3 declared items share 1 passed check; requirement coverage not independently confirmed; no repo-wide regression configured\./)
  })
})
