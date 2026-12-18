import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectRequestedArtifacts, evaluateRequestedDeliverables, scanFilesystemArtifactDigests as scan } from '../src/artifact-isolation.js'
import { decide } from '../src/decision.js'
import { outsideLink } from './helpers/outside-link.mjs'

const valid = JSON.stringify({ lines: { total: 2, covered: 1, pct: 50 } })
const exact = 'coverage/metrics.json'
const dir = 'coverage/'
const root = () => mkdtemp(join(tmpdir(), 'artifact-proof-'))
async function put(base, name, text) {
  const path = join(base, name)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, text)
}
function verdict(baseline, current, target, state, reason) {
  const requested = detectRequestedArtifacts({ writeTargets: target ? [target] : [] })
  const v = evaluateRequestedDeliverables({ requested, baseline, current })
  assert.equal(v.state, state, JSON.stringify(v))
  assert.ok(v.reasons.includes(reason), JSON.stringify(v))
  const decision = decide({ artifactVerdict: v, checks: [{ status: 'passed' }], itemStates: [{ status: 'verified' }] })
  if (state !== 'satisfied') assert.equal(decision.action, 'freeze_and_escalate')
}

test('Exact: fresh line coverage vs syntax failure, placeholder, inconsistent totals and stale data', async () => {
  const base = await root(), before = await scan(base)
  for (const [text, reason] of [['not-json', 'invalid_coverage_json'], ['{"new":true}', 'invalid_coverage_data'],
    ['{"lines":{"total":1,"covered":4,"pct":100}}', 'invalid_coverage_data']]) {
    await put(base, exact, text)
    verdict(before, await scan(base), exact, 'violated', reason)
  }
  await put(base, exact, valid)
  const after = await scan(base)
  verdict(before, after, exact, 'satisfied', 'requested_deliverables_verified')
  verdict(after, await scan(base), exact, 'violated', 'stale_requested_deliverable')
})

test('A file cannot stand in for a requested directory; support absent and empty roots', async () => {
  const base = await root(), before = await scan(base)
  await put(base, 'coverage', valid)
  verdict(before, await scan(base), dir, 'violated', 'expected_directory')
  const real = await root(), absent = await scan(real)
  await mkdir(join(real, dir))
  const empty = await scan(real)
  verdict(absent, empty, dir, 'violated', 'missing_requested_deliverable')
  await put(real, 'coverage/nested/summary.json', valid)
  for (const baseline of [absent, empty]) verdict(baseline, await scan(real), dir, 'satisfied', 'requested_deliverables_verified')
})

test('Ignored deep artifacts are observed; deep ordinary source alone stays deliverable', async () => {
  for (const depth of [7, 8, 17]) {
    const base = await root(), prefix = 'module/'.repeat(depth)
    await put(base, '.gitignore', 'coverage/\n')
    const before = await scan(base)
    await put(base, prefix + 'index.js', 'export default 1')
    verdict(before, await scan(base), null, 'satisfied', 'no_unrequested_artifacts')
    await put(base, prefix + 'coverage/result.txt', 'generated')
    verdict(before, await scan(base), null, 'violated', 'untracked_test_artifacts')
  }
})

test('Incomplete baseline cannot invent changes; known violations beat unrelated gaps', async () => {
  const base = await root(), before = await scan(base)
  await put(base, 'component/coverage/result.txt', 'not authorized')
  const partial = await scan(base, 1)
  verdict(before, partial, null, 'violated', 'untracked_test_artifacts') // newly observed directory
  verdict(partial, await scan(base), null, 'unknown', 'depth_limit')
  verdict(before, await scan(base, { maxEntries: 0 }), null, 'unknown', 'entry_limit')
  await put(base, 'coverage/wrong.json', valid)
  verdict(before, await scan(base, 1), null, 'violated', 'untracked_test_artifacts')
})

test('Known invalid JSON takes priority over a separate scan gap; unreadable bytes are not proof', async () => {
  const base = await root(), before = await scan(base)
  await put(base, exact, valid)
  verdict(before, await scan(base, { maxBytes: 1 }), exact, 'unknown', 'byte_limit')
  await put(base, 'coverage/nested/extra', 'partial')
  await put(base, exact, 'broken')
  verdict(before, await scan(base, 1), exact, 'violated', 'invalid_coverage_json')
  verdict(before, await scan(base, 1), dir, 'violated', 'invalid_coverage_json')
})

test('Missing in a clipped subtree is unknown; absence outside that subtree is known', async () => {
  const base = await root(), before = await scan(base)
  await put(base, 'module/coverage/result.json', valid)
  const clipped = await scan(base, { maxDepth: 0 })
  verdict(before, clipped, 'module/coverage/result.json', 'unknown', 'depth_limit')
  verdict(before, clipped, exact, 'violated', 'missing_requested_deliverable')
})

test('Never dereference a symlink offered as a measured report', async t => {
  const base = await root(), other = await root(), before = await scan(base)
  await put(other, 'private.json', valid)
  await mkdir(join(base, dir))
  await outsideLink(t, join(other, 'private.json'), join(base, exact))
  const after = await scan(base)
  assert.equal(after.kinds.get(exact), 'link')
  assert.equal(after.links.has(exact), true)
  assert.equal(after.kinds.has(`${exact}/private.json`), false)
  assert.equal(after.bytes, 0)
  assert.equal(after.digests.has(exact), false)
  verdict(before, after, exact, 'violated', 'expected_regular_file')
})
