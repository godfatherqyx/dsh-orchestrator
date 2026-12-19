import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  adviseContractArtifactIsolation,
  ArtifactIsolationManager,
  detectRequestedArtifacts,
  isArtifactPathRequested,
  planIsolatedCheckCommand,
  rewriteRunnerCommandForIsolation,
  snapshotWorkspaceArtifactEntries,
} from '../src/artifact-isolation.js'
import { ContractStore } from '../src/contract-store.js'
import { computeSafeInputDigests, digestsEqual } from '../src/evidence.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function createRc14Harness(dir, { sessionId = 'sess-rc14-1', sandboxMode = 'workspace-write', contractMode = 'on' } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  trackDirStores(dir, [store, telemetry, contracts])

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const hostListeners = new Map()
  const agentListeners = new Map()
  const controller = new OrchestratorController({ store, llm, contracts })

  let currentModel = { ...PLANNER }
  const agent = {
    id: sessionId,
    cwd: dir,
    status: 'idle',
    model: {
      current: () => currentModel,
      select: (sel) => { currentModel = { provider: sel.provider, model: sel.model } },
    },
    steered: [],
    steer(m) { this.steered.push(m) },
    followup() {},
    ctx: {
      on: (ev, fn) => {
        const l = agentListeners.get(ev) || []
        l.push(fn)
        agentListeners.set(ev, l)
        return () => {}
      },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of agentListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    sandboxPolicy: { resolve: () => ({ mode: sandboxMode }) },
    agents: { list: () => [agent], get: (id) => (id === sessionId ? agent : undefined) },
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => {
      const l = hostListeners.get(ev) || []
      l.push(fn)
      hostListeners.set(ev, l)
      return () => {}
    },
    effect: (fn) => { fn() },
  }

  let step = 0
  const emitHost = (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) fn(...args)
  }

  return {
    store,
    contracts,
    controller,
    agent,
    ctx,
    emitHost,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode,
        finalReview: 'smart',
        planner: PLANNER,
        executor: EXECUTOR,
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
      emitHost('agent/created', { agent })
    },
    claim(text, turn = 1) {
      controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
    },
    async submit(input) {
      return controller.executeContract({ action: 'submit', ...input }, {
        agent,
        callId: `sub-${++step}`,
        signal: new AbortController().signal,
      })
    },
    emitEdit(filePath) {
      const callId = `edit-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'edit', arguments: { file_path: filePath } } })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: false } })
    },
    emitBash(command, { exitCode = 0, stdout = 'ok', workdir = dir } = {}) {
      const callId = `bash-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command, workdir } } })
      const output = { exitCode, stdout, stderr: '', signal: null, timedOut: false, aborted: false }
      controller.onToolPostExecute({ agent, callId }, { output })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: exitCode !== 0, output } })
    },
    async stop() {
      return agent.ctx.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
    },
  }
}

test('RC14 #1: detectRequestedArtifacts distinguishes requested deliverables, unrequested mentions, and negations', () => {
  assert.deepEqual(
    detectRequestedArtifacts({ userText: 'Fix bug in src/a.js and make sure tests pass' }),
    { coverage: false, cache: false, coverageScope: 'none', cacheScope: 'none', exactCoveragePaths: new Set(), exactCoverageDirs: new Set(), exactCachePaths: new Set(), exactCacheDirs: new Set(), any: false },
  )
  assert.deepEqual(
    detectRequestedArtifacts({ userText: 'Fix src/a.js; do not generate coverage artifacts in workspace' }),
    { coverage: false, cache: false, coverageScope: 'none', cacheScope: 'none', exactCoveragePaths: new Set(), exactCoverageDirs: new Set(), exactCachePaths: new Set(), exactCacheDirs: new Set(), any: false },
  )
  assert.deepEqual(
    detectRequestedArtifacts({ userText: 'Fix src/a.js and generate coverage report in coverage/' }),
    { coverage: true, cache: false, coverageScope: 'dir', cacheScope: 'none', exactCoveragePaths: new Set(), exactCoverageDirs: new Set(['coverage']), exactCachePaths: new Set(), exactCacheDirs: new Set(), any: true },
  )
  assert.deepEqual(
    detectRequestedArtifacts({ userText: 'Fix src/a.js', writeTargets: ['src/a.js', 'coverage/lcov.info'] }),
    { coverage: true, cache: false, coverageScope: 'exact', cacheScope: 'none', exactCoveragePaths: new Set(['coverage/lcov.info']), exactCoverageDirs: new Set(), exactCachePaths: new Set(), exactCacheDirs: new Set(), any: true },
  )
  assert.equal(isArtifactPathRequested('coverage/index.html', { coverage: true, cache: false }, new Set()), true)
  assert.equal(isArtifactPathRequested('.pytest_cache/v/cache/nodeids', { coverage: true, cache: false }, new Set()), false)
})

test('RC14 #2: ArtifactIsolationManager isolates Jest/Vitest/c8/nyc/pytest/eslint/package scripts & respects skip guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc14-iso-'))
  const mgr = new ArtifactIsolationManager()
  try {
    // Package.json with jest script
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'pkg-jest',
      scripts: {
        test: 'jest --coverage',
        chained: 'jest --coverage && tsc --noEmit',
        c8script: 'c8 node test.js',
      },
    }), 'utf8')

    // Remote and read-only guards precede the platform guard everywhere.
    assert.equal(mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm test', isRemoteHost: true }).reason, 'remote_exec_host')
    assert.equal(mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm test', sandboxMode: 'read-only' }).reason, 'sandbox_read_only')
    const requested = { coverage: true, cache: true }
    if (process.platform === 'win32') {
      for (const command of ['npx jest --coverage', 'pnpm exec vitest run --coverage', 'c8 node a.js', 'npx nyc node a.js',
        'python3 -m pytest --cov=app --cov-report=html', 'eslint src --cache', 'npm test', 'npm run chained', 'npm run c8script']) {
        const result = mgr.prepareBashIsolation({ sessionId: 's1', command, workdir: dir })
        assert.deepEqual(result, { isolated: false, reason: 'non_posix_platform', command })
      }
      assert.deepEqual(mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm test', requested }),
        { isolated: false, reason: 'non_posix_platform', command: 'npm test' })
      assert.equal(mgr.sessionRoots.size, 0)
      return
    }

    // 1. Direct runners
    const jestRes = mgr.prepareBashIsolation({ sessionId: 's1', command: 'npx jest --coverage', workdir: dir })
    assert.equal(jestRes.isolated, true)
    assert.match(jestRes.command, /--coverageDirectory=/)
    assert.match(jestRes.command, /--cacheDirectory=/)
    assert.match(jestRes.command, /PYTHONPYCACHEPREFIX=/)
    assert.match(jestRes.command, /COVERAGE_FILE=/)

    const vitestRes = mgr.prepareBashIsolation({ sessionId: 's1', command: 'pnpm exec vitest run --coverage', workdir: dir })
    assert.match(vitestRes.command, /--coverage\.reportsDirectory=/)

    const c8Res = mgr.prepareBashIsolation({ sessionId: 's1', command: 'c8 node a.js', workdir: dir })
    assert.match(c8Res.command, /c8 --reports-dir='[^']+' --temp-directory='[^']+' node a\.js/)

    const nycRes = mgr.prepareBashIsolation({ sessionId: 's1', command: 'npx nyc node a.js', workdir: dir })
    assert.match(nycRes.command, /nyc --report-dir='[^']+' --temp-dir='[^']+' node a\.js/)

    const pytestRes = mgr.prepareBashIsolation({ sessionId: 's1', command: 'python3 -m pytest --cov=app --cov-report=html', workdir: dir })
    assert.match(pytestRes.command, /--cov-report=html:'[^']+\/htmlcov'/)
    assert.match(pytestRes.command, /PYTEST_ADDOPTS/)

    const eslintRes = mgr.prepareBashIsolation({ sessionId: 's1', command: 'eslint src --cache', workdir: dir })
    assert.match(eslintRes.command, /--cache-location=/)

    // 2. Package manager script pointing to jest vs chained / c8
    const npmJest = mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm test', workdir: dir })
    assert.match(npmJest.command, /npm test -- --coverageDirectory=/)

    const npmChained = mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm run chained', workdir: dir })
    assert.equal(npmChained.unisolatableReason, 'chained_package_script:chained')
    assert.equal(npmChained.command.split('\n').at(-1), 'npm run chained')

    const npmC8 = mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm run c8script', workdir: dir })
    assert.equal(npmC8.unisolatableReason, 'indirect_c8_script:c8script')
    assert.equal(npmC8.command.split('\n').at(-1), 'npm run c8script')

    // 3. Compound && + --help + explicit override
    const rwHelp = rewriteRunnerCommandForIsolation('npx jest --help && npx jest --coverageDirectory=/tmp/mycov', {
      workdir: dir,
      isoRoot: mgr.getSessionRoot('s1'),
      requested: { coverage: false, cache: false },
    })
    assert.match(rwHelp.command, /^npx jest --help\s+&&\s+npx jest --coverageDirectory=\/tmp\/mycov --cacheDirectory=/)

    // 4. Explicit input to the guard is a unit assertion, not a Windows run.
    assert.equal(mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm test', platform: 'win32' }).reason, 'non_posix_platform')
    assert.equal(mgr.prepareBashIsolation({ sessionId: 's1', command: 'npm test', requested }).reason, 'artifacts_explicitly_requested')
  } finally {
    mgr.disposeAll()
    await cleanupTempDir(dir)
  }
})

test('RC14 #3: symlink safety, pre-existing file hash preservation, requested deliverable, and child worker inheritance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc14-safe-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-rc14-outside-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'coverage'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    await writeFile(join(dir, 'coverage/existing.html'), 'user-owned-coverage', 'utf8')
    const existingHash = sha256(await readFile(join(dir, 'coverage/existing.html')))

    await writeFile(join(outsideDir, 'secret.txt'), 'outside', 'utf8')
    await symlink(outsideDir, join(dir, 'coverage/sym-outside'), process.platform === 'win32' ? 'junction' : 'dir')

    // snapshotWorkspaceArtifactEntries must NOT follow symlink
    const snap = await snapshotWorkspaceArtifactEntries(dir)
    assert.equal(snap.has('coverage/existing.html'), true)
    assert.equal(snap.has('coverage/sym-outside/secret.txt'), false)

    // Contract mode with explicitly requested coverage report allows verified!
    const h = createRc14Harness(dir, { sessionId: 's-rc14-req', contractMode: 'on' })
    await h.init()
    h.claim('Fix src/a.js and generate coverage report in coverage/')
    const sub = await h.submit({
      plan: 'Fix src/a.js and generate coverage report',
      summary: 'Fix src/a.js with coverage report',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'generate coverage report', expect: 'tests and coverage pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node test.js' }],
    })
    assert.equal(sub.ok, true)
    h.emitEdit(join(dir, 'src/a.js'))
    await writeFile(join(dir, 'coverage/new-report.html'), 'generated-report', 'utf8')
    await writeFile(join(dir, 'coverage/summary.json'), '{"lines":{"total":2,"covered":1,"pct":50}}\n', 'utf8')
    h.emitBash('node test.js', { exitCode: 0 })
    await h.stop()
    const disk = await h.contracts.readCommitted('s-rc14-req')
    assert.equal(disk.verificationStatus, 'verified')
    assert.equal(sha256(await readFile(join(dir, 'coverage/existing.html'))), existingHash)
    assert.equal(existsSync(join(outsideDir, 'secret.txt')), true)

    // Child worker inherits parent's isolation context
    h.controller.workers.register('s-rc14-req', {
      workerId: 'child-w-1',
      executor: 'workbuddy/hy4flash-free',
      verifyCommand: 'npx jest',
    })
    const childIso = h.controller.prepareBashExecutionIsolation({
      name: 'bash',
      agent: { id: 'child-w-1' },
      arguments: { command: 'npx jest', workdir: dir },
    }, h.ctx)
    if (process.platform === 'win32') {
      assert.equal(childIso.isolated, false)
      assert.equal(childIso.reason, 'non_posix_platform')
      assert.equal(childIso.command, 'npx jest')
    } else {
      assert.equal(childIso.isolated, true)
    }
    assert.equal(childIso.requested.coverage, true)
  } finally {
    await cleanupTempDir(dir)
    await cleanupTempDir(outsideDir)
  }
})

test('RC15 #4: word-boundary negation (Node:), exact artifact target scope, and disposeSession dev/ino ownership check', async () => {
  // 1. "Node: Save the coverage report in the project." must NOT be negated by "no" in "Node:"
  const nodeReq = detectRequestedArtifacts({ userText: 'Node: Save the coverage report in the project.' })
  assert.equal(nodeReq.coverage, true)
  assert.equal(nodeReq.coverageScope, 'dir')

  // 2. Exact artifact target scope: only coverage/summary.json allowed, NOT 10 extra files in coverage/
  const exactReq = detectRequestedArtifacts({
    userText: 'Fix src/app.js and save coverage/summary.json',
    writeTargets: ['src/app.js', 'coverage/summary.json'],
  })
  assert.equal(exactReq.coverage, true)
  assert.equal(exactReq.coverageScope, 'exact')
  const exactSet = new Set(['src/app.js', 'coverage/summary.json'])
  assert.equal(isArtifactPathRequested('coverage/summary.json', exactReq, exactSet), true)
  assert.equal(isArtifactPathRequested('coverage/extra-1.html', exactReq, exactSet), false)

  // 2b. Exact path mentioned only in prompt text (not writeTargets)
  const promptExact = detectRequestedArtifacts({ userText: 'Fix src/app.js and keep coverage/coverage-summary.json' })
  assert.equal(promptExact.coverageScope, 'exact')
  assert.equal(isArtifactPathRequested('coverage/coverage-summary.json', promptExact, new Set()), true)
  assert.equal(isArtifactPathRequested('coverage/extra-2.html', promptExact, new Set()), false)

  // 2c. Git-ignored coverage/ in a git repo must be skipped by snapshotWorkspaceArtifactEntries
  const gitRepo = await mkdtemp(join(tmpdir(), 'dsh-rc15-git-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: gitRepo })
    await writeFile(join(gitRepo, '.gitignore'), 'coverage/\n', 'utf8')
    await mkdir(join(gitRepo, 'coverage'), { recursive: true })
    await writeFile(join(gitRepo, 'coverage/ignored.html'), 'cov', 'utf8')
    const gitSnap = await snapshotWorkspaceArtifactEntries(gitRepo)
    assert.equal(gitSnap.has('coverage/ignored.html'), false)
  } finally {
    await cleanupTempDir(gitRepo)
  }

  // 3. disposeSession must NOT delete a directory whose inode/identity changed (e.g. swapped to another session's dir)
  const base = await mkdtemp(join(tmpdir(), 'dsh-rc15-own-'))
  const mgr = new ArtifactIsolationManager({ baseDir: base })
  try {
    const rootA = mgr.getSessionRoot('sess-a')
    const rootB = mgr.getSessionRoot('sess-b')
    const movedA = `${rootA}-moved`
    await rename(rootA, movedA)
    await symlink(rootB, rootA, process.platform === 'win32' ? 'junction' : 'dir')
    mgr.disposeSession('sess-a')
    // Do not follow or remove the replacement, its target, or the displaced root.
    assert.equal(existsSync(rootA), true)
    assert.equal(existsSync(movedA), true)
    assert.equal(existsSync(rootB), true)
  } finally {
    mgr.disposeAll()
    await cleanupTempDir(base)
  }
})

test('RC16 #5: tools/execute never mutates read-only exec.arguments and mkdtempSync creates exclusive session roots', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-rc16-excl-'))
  const mgr = new ArtifactIsolationManager({ baseDir: base })
  try {
    const longPrefix = 'same-long-session-prefix-0123456789abcdefghijklmnopqrstuvwxyz'
    const r1 = mgr.getSessionRoot(`${longPrefix}-A`)
    const r2 = mgr.getSessionRoot(`${longPrefix}-B`)
    assert.notEqual(r1, r2)
    mgr.disposeSession(`${longPrefix}-A`)
    assert.equal(existsSync(r1), false)
    assert.equal(existsSync(r2), true)
  } finally {
    mgr.disposeAll()
    await cleanupTempDir(base)
  }

  // tools/execute must NEVER mutate exec.arguments (even on frozen/setter-guarded exec)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc16-ro-'))
  try {
    const h = createRc14Harness(dir, { sessionId: 's-rc16-ro', contractMode: 'off' })
    await h.init()
    h.claim('Fix src/app.js')
    const frozenArgs = Object.freeze({ command: 'npx jest --coverage', workdir: dir })
    const exec = {
      name: 'bash',
      callId: 'c-ro-1',
      agent: h.agent,
      deferContext() {},
    }
    Object.defineProperty(exec, 'arguments', {
      enumerable: true,
      configurable: false,
      get() { return frozenArgs },
      set() { throw new Error('tools/execute must NOT mutate exec.arguments!') },
    })
    // Trigger registered tools/execute listener directly
    const listeners = []
    const origOn = h.ctx.on
    assert.ok(typeof origOn === 'function')
    // Re-wire on a minimal ctx that captures tools/execute
    let teHandler = null
    wireOrchestratorHost({
      ctx: {
        ...h.ctx,
        on: (ev, fn) => {
          if (ev === 'tools/execute') teHandler = fn
          return () => {}
        },
        tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
        systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
        effect: (fn) => { fn() },
      },
      controller: h.controller,
      store: h.store,
      telemetry: new TelemetryStore({ storageDir: dir }),
      contracts: h.contracts,
      defineTool: (d) => d,
    })
    assert.ok(typeof teHandler === 'function')
    let nextCalled = false
    await teHandler(exec, async () => { nextCalled = true; return { exitCode: 0 } })
    assert.equal(nextCalled, true)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('RC16 #6: all 7 single-JSON deliverable scenarios (normal & gitignored, extra 10 files, text-only 0 files, stale unchanged hash)', async () => {
  const cases = [
    { name: '1_exact_normal', gitignore: false, textOnly: false, preExisting: false, writeTarget: true, extra10: false, expectVerified: true },
    { name: '2_exact_gitignored', gitignore: true, textOnly: false, preExisting: false, writeTarget: true, extra10: false, expectVerified: true },
    { name: '3_extra10_normal', gitignore: false, textOnly: false, preExisting: false, writeTarget: true, extra10: true, expectVerified: false, expectRisk: 'untracked_test_artifacts' },
    { name: '4_extra10_gitignored', gitignore: true, textOnly: false, preExisting: false, writeTarget: true, extra10: true, expectVerified: false, expectRisk: 'untracked_test_artifacts' },
    { name: '5_text_only_missing_normal', gitignore: false, textOnly: true, preExisting: false, writeTarget: false, extra10: false, expectVerified: false, expectRisk: 'missing_requested_deliverable' },
    { name: '6_text_only_missing_gitignored', gitignore: true, textOnly: true, preExisting: false, writeTarget: false, extra10: false, expectVerified: false, expectRisk: 'missing_requested_deliverable' },
    { name: '7_preexisting_unchanged_stale', gitignore: false, textOnly: false, preExisting: true, writeTarget: false, extra10: false, expectVerified: false, expectRisk: 'stale_requested_deliverable' },
  ]

  for (const tc of cases) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc16-7-${tc.name}-`))
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir })
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/app.js'), 'export const x = 1\n', 'utf8')
      if (tc.gitignore) {
        await writeFile(join(dir, '.gitignore'), 'coverage/\n', 'utf8')
      }
      let preHash = null
      if (tc.preExisting) {
        await mkdir(join(dir, 'coverage'), { recursive: true })
        await writeFile(join(dir, 'coverage/summary.json'), '{"old":true}\n', 'utf8')
        preHash = sha256(await readFile(join(dir, 'coverage/summary.json')))
      }

      const sid = `s-${tc.name}`
      const h = createRc14Harness(dir, { sessionId: sid, contractMode: 'on' })
      await h.init()
      h.claim('Fix src/app.js and deliver coverage/summary.json')

      const sub = await h.submit({
        plan: 'Fix src/app.js and deliver coverage/summary.json',
        summary: 'Deliver coverage/summary.json',
        writeTargets: tc.textOnly ? ['src/app.js'] : ['src/app.js', 'coverage/summary.json'],
        items: [{ id: 'i1', quote: 'deliver coverage/summary.json', expect: 'summary.json generated', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'node run-jest.mjs', owner: 'executor' }],
      })
      assert.equal(sub.ok, true, tc.name)

      h.emitEdit(join(dir, 'src/app.js'))
      if (tc.writeTarget) {
        await mkdir(join(dir, 'coverage'), { recursive: true })
        await writeFile(join(dir, 'coverage/summary.json'), '{"lines":{"total":2,"covered":1,"pct":50}}\n', 'utf8')
      }
      if (tc.extra10) {
        await mkdir(join(dir, 'coverage'), { recursive: true })
        for (let k = 1; k <= 10; k += 1) {
          await writeFile(join(dir, `coverage/extra-${k}.html`), `extra-${k}`, 'utf8')
        }
      }

      h.emitBash('node run-jest.mjs', { exitCode: 0, workdir: dir })
      await h.stop()

      const disk = await h.contracts.readCommitted(sid)
      if (tc.expectVerified) {
        assert.equal(disk.verificationStatus, 'verified', `Expected verified for ${tc.name}`)
      } else {
        assert.equal(disk.workStatus, 'paused', `Expected paused for ${tc.name}`)
        assert.ok(disk.riskIds.includes(tc.expectRisk), `Expected risk ${tc.expectRisk} for ${tc.name}, got ${JSON.stringify(disk.riskIds)}`)
      }
      if (tc.preExisting) {
        assert.equal(sha256(await readFile(join(dir, 'coverage/summary.json'))), preHash)
      }
    } finally {
      await cleanupTempDir(dir)
    }
  }
})

test('RC17 #7: PM-01 CJK punctuation & ambiguity fail-closed, PM-02 dir boundary & digest parity, ignored-on, off/record zero-notice, and pre-exec isolation planning', async () => {
  // 1. PM-01: CJK punctuation without spaces must still extract exact file path & fail closed on ambiguous exclusive phrasing
  const pm01Req = detectRequestedArtifacts({ userText: 'Write data.txt. 仅交付这份覆盖率报告：coverage/summary.json。' })
  assert.equal(pm01Req.coverage, true)
  assert.equal(pm01Req.coverageScope, 'exact')
  assert.equal(pm01Req.exactCoveragePaths.has('coverage/summary.json'), true)
  assert.equal(isArtifactPathRequested('coverage/other.json', pm01Req, new Set(['data.txt'])), false)
  assert.equal(isArtifactPathRequested('coverage/summary.json', pm01Req, new Set(['data.txt'])), true)

  const ambiguousReq = detectRequestedArtifacts({ userText: '仅交付这份覆盖率报告，不要其他文件。' })
  assert.equal(ambiguousReq.coverage, true)
  assert.equal(ambiguousReq.coverageScope, 'ambiguous')
  assert.equal(isArtifactPathRequested('coverage/other.json', ambiguousReq, new Set(['data.txt'])), false)

  // 2. PM-02: 2x2 matrix (missing vs pre-existing empty root coverage/) x (other/coverage/other.json vs coverage/other.json)
  // Also verify syncReadDigests matches computeSafeInputDigests identically and NEVER triggers user_edit_conflict
  for (const emptyRoot of [false, true]) {
    for (const correctLoc of [false, true]) {
      const dir = await mkdtemp(join(tmpdir(), `dsh-rc17-pm02-${emptyRoot}-${correctLoc}-`))
      try {
        execFileSync('git', ['init', '-q'], { cwd: dir })
        await writeFile(join(dir, 'data.txt'), 'init\n', 'utf8')
        if (emptyRoot) {
          await mkdir(join(dir, 'coverage'), { recursive: true })
        }
        const sid = `s-pm02-${emptyRoot}-${correctLoc}`
        const h = createRc14Harness(dir, { sessionId: sid, contractMode: 'on' })
        await h.init()
        h.claim('Write data.txt with OK. 把覆盖率报告保存到 coverage/ 目录。')
        const sub = await h.submit({
          plan: 'Write data.txt and save coverage to coverage/',
          summary: 'Save coverage/',
          writeTargets: ['data.txt', 'coverage/'],
          items: [{ id: 'i1', quote: 'Write data.txt', expect: 'OK and coverage/', checks: ['c1'] }],
          checks: [{ id: 'c1', when: 'after', command: 'node run.cjs' }],
        })
        assert.equal(sub.ok, true)

        await writeFile(join(dir, 'data.txt'), 'OK\n', 'utf8')
        h.emitEdit(join(dir, 'data.txt'))
        const outRel = correctLoc ? 'coverage/other.json' : 'other/coverage/other.json'
        await mkdir(join(dir, correctLoc ? 'coverage' : 'other/coverage'), { recursive: true })
        await writeFile(join(dir, outRel), '{"lines":{"total":1,"covered":1,"pct":100}}\n', 'utf8')
        h.emitBash('node run.cjs', { exitCode: 0, workdir: dir })

        // Verify sync vs async digest parity before stop()
        const syncDig = h.controller.contractRuntime.syncReadDigests(dir, ['data.txt', 'coverage/'])
        const asyncDig = await computeSafeInputDigests(dir, ['data.txt', 'coverage/'])
        assert.equal(asyncDig.ok, true)
        assert.equal(digestsEqual(syncDig, asyncDig.digests), true, `sync/async digest mismatch for emptyRoot=${emptyRoot}`)

        await h.stop()
        const disk = await h.contracts.readCommitted(sid)
        assert.equal(disk.riskIds.includes('user_edit_conflict'), false, `unexpected user_edit_conflict: ${JSON.stringify(disk.riskIds)}`)
        if (correctLoc) {
          assert.equal(disk.verificationStatus, 'verified')
          assert.equal(disk.workStatus, 'done')
        } else {
          assert.equal(disk.workStatus, 'paused')
          assert.ok(disk.riskIds.includes('missing_requested_deliverable'))
        }
      } finally {
        await cleanupTempDir(dir)
      }
    }
  }

  // 3. ignored-on: .gitignore has coverage/, no coverage requested -> must block with untracked_test_artifacts
  const dirIgn = await mkdtemp(join(tmpdir(), 'dsh-rc17-ign-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dirIgn })
    await writeFile(join(dirIgn, '.gitignore'), 'coverage/\n', 'utf8')
    await writeFile(join(dirIgn, 'data.txt'), 'init\n', 'utf8')
    const hIgn = createRc14Harness(dirIgn, { sessionId: 's-rc17-ign', contractMode: 'on' })
    await hIgn.init()
    hIgn.claim('Write data.txt with OK and run tests.')
    await hIgn.submit({
      plan: 'Write data.txt',
      summary: 'Write data.txt',
      writeTargets: ['data.txt'],
      items: [{ id: 'i1', quote: 'Write data.txt', expect: 'OK', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    await writeFile(join(dirIgn, 'data.txt'), 'OK\n', 'utf8')
    hIgn.emitEdit(join(dirIgn, 'data.txt'))
    await mkdir(join(dirIgn, 'coverage'), { recursive: true })
    await writeFile(join(dirIgn, 'coverage/new.txt'), 'ok', 'utf8')
    hIgn.emitBash('npm test', { exitCode: 0, workdir: dirIgn })
    await hIgn.stop()
    const diskIgn = await hIgn.contracts.readCommitted('s-rc17-ign')
    assert.equal(diskIgn.workStatus, 'paused')
    assert.ok(diskIgn.riskIds.includes('untracked_test_artifacts'))
    assert.equal(existsSync(join(dirIgn, 'coverage/new.txt')), true)
  } finally {
    await cleanupTempDir(dirIgn)
  }

  // 4. off / record modes must short-circuit tools/execute with zero scans & zero deferContext notices
  for (const mode of ['off', 'record']) {
    const dirMode = await mkdtemp(join(tmpdir(), `dsh-rc17-${mode}-`))
    try {
      const hMode = createRc14Harness(dirMode, { sessionId: `s-rc17-${mode}`, contractMode: mode })
      await hMode.init()
      hMode.claim('Run tests')
      const iso = hMode.controller.prepareBashExecutionIsolation({
        name: 'bash',
        agent: hMode.agent,
        arguments: { command: 'npm test', workdir: dirMode },
      }, hMode.ctx)
      assert.equal(iso.isolated, false)
      assert.equal(iso.reason, 'contract_mode_inactive')
      assert.equal(iso.workspaceRoot, '')
    } finally {
      await cleanupTempDir(dirMode)
    }
  }

  // 5. Pre-approval/pre-binding isolation planning (Jest, scoped Jest, pytest, pre-existing overwrite warning)
  const dirPlan = await mkdtemp(join(tmpdir(), 'dsh-rc17-plan-'))
  try {
    await writeFile(join(dirPlan, 'package.json'), JSON.stringify({
      name: 'fixture',
      scripts: { test: 'jest --runInBand --coverage' },
    }), 'utf8')
    const isoRoot = '/tmp/iso-root-test'
    const jestPlan = planIsolatedCheckCommand('npm test', {
      workdir: dirPlan,
      isoRoot,
      requested: { coverage: false, cache: false, coverageScope: 'none', exactCoveragePaths: new Set() },
    })
    assert.equal(jestPlan.planned, true)
    assert.match(jestPlan.command, /^npm test -- --coverageDirectory=.* --cacheDirectory=/)

    const scopedPlan = planIsolatedCheckCommand('npm test', {
      workdir: dirPlan,
      isoRoot,
      requested: { coverage: true, cache: false, coverageScope: 'exact', exactCoveragePaths: new Set(['coverage/coverage-final.json']) },
    })
    assert.equal(scopedPlan.planned, true)
    assert.match(scopedPlan.command, /^npm test -- --coverageReporters=json --coverageReporters=text --cacheDirectory=/)

    const pytestCommand = '.venv/bin/python -m pytest -q'
    const pytestPlan = planIsolatedCheckCommand(pytestCommand, {
      workdir: dirPlan,
      isoRoot,
      requested: { coverage: false, cache: false, coverageScope: 'none', exactCoveragePaths: new Set() },
    })
    assert.equal(pytestPlan.planned, true)
    assert.equal(pytestPlan.runner, 'pytest')
    assert.equal(pytestPlan.kind, 'isolated_pytest_env')
    const prefix = `PYTHONPYCACHEPREFIX='${join(isoRoot, 'pycache')}'`
    if (process.platform === 'win32') {
      // Backslashes are not safe in PYTEST_ADDOPTS. A partial suggestion
      // is not evidence that the runtime can isolate this POSIX command.
      assert.equal(pytestPlan.command, `${prefix} ${pytestCommand}`)
      const manager = new ArtifactIsolationManager({ baseDir: dirPlan })
      assert.deepEqual(manager.prepareBashIsolation({ sessionId: 'pytest', command: pytestCommand, workdir: dirPlan }),
        { isolated: false, reason: 'non_posix_platform', command: pytestCommand })
      assert.equal(manager.sessionRoots.size, 0)
    } else {
      assert.equal(pytestPlan.command, `PYTEST_ADDOPTS='-o cache_dir=${isoRoot}/pytest_cache' ${prefix} ${pytestCommand}`)
    }

    const adv = adviseContractArtifactIsolation({
      checks: [{ id: 'c1', command: 'npm test' }],
      workdir: dirPlan,
      getIsoRoot: () => isoRoot,
      requested: { coverage: false, cache: false, coverageScope: 'none', exactCoveragePaths: new Set(), any: false },
      baselineDigests: new Map([['coverage/coverage-final.json', 'abc123']]),
    })
    assert.equal(adv.suggestions.length, 1)
    assert.equal(adv.suggestions[0].preexistingOverwriteRisk, true)
    assert.match(adv.advisoryText, /Pre-existing workspace coverage files detected/)
  } finally {
    await cleanupTempDir(dirPlan)
  }
})
