/**
 * Doc-vs-code consistency guard.
 *
 * Enforces:
 *   1. Every policy & host key in src/config-fields.js appears in docs/CONFIG.md,
 *      index.js derives static Config via buildSchemasteryShape, and the 20,000
 *      compact floor is documented.
 *   2. Required docs exist and are included in package.json `files`.
 *   3. All 12 REMOTE_METHODS exist in index.js and core slash subcommands
 *      (`mode`, `stop-worker`, `usage`, `handback`, `reset`) are documented.
 *   4. README.md / README_en.md / DETAIL.md / CHANGELOG.md / export.js stay in sync
 *      with package.json version, handoff modes (`self`), and CONTRIBUTING.md workflow.
 *   5. locale/*.json expose valid meta + detail paths.
 *
 * Usage: node scripts/check-docs.mjs (non-zero exit on mismatch).
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const errors = []

// 1. config keys documented and index.js derives schema from config-fields.js
const configFields = read('src/config-fields.js')
const configDoc = read('docs/CONFIG.md')
const indexJs = read('index.js')
const keyMatches = [...configFields.matchAll(/key:\s*'([a-zA-Z][\w]*)'/g)].map((m) => m[1])
for (const key of new Set(keyMatches)) {
  if (!configDoc.includes(`\`${key}\``)) errors.push(`docs/CONFIG.md is missing policy key \`${key}\``)
}
if (!/buildSchemasteryShape\s*\(/.test(indexJs)) {
  errors.push('index.js static Config must derive from buildSchemasteryShape() in src/config-fields.js')
}
if (!configDoc.includes('20,000') && !configDoc.includes('20000')) {
  errors.push('docs/CONFIG.md must document the 20,000 minimum non-zero floor for compactBeforePlannerTokens')
}

// 1b. required contributor docs exist and are packaged
const pkg = JSON.parse(read('package.json'))
for (const doc of ['CONTRIBUTING.md', 'CHANGELOG.md', 'docs/CONFIG.md', 'docs/LIMITATIONS.md', 'docs/DETAIL.md']) {
  if (!existsSync(join(ROOT, doc))) errors.push(`missing required doc: ${doc}`)
  const pkgFiles = pkg.files || []
  const top = doc.split('/')[0]
  if (!pkgFiles.some((f) => f === top || f === doc || (f.endsWith('/*') && doc.startsWith(f.slice(0, -1))) || (f.endsWith('/*.md') && doc.startsWith(f.slice(0, -4)) && doc.endsWith('.md')))) {
    errors.push(`package.json files must include ${doc}`)
  }
}

// 1c. RPC methods & slash commands documented
const rpcMatches = [...indexJs.matchAll(/direct\('([a-zA-Z0-9_]+)'\)/g)].map((m) => m[1])
if (rpcMatches.length !== 12) {
  errors.push(`expected 12 REMOTE_METHODS in index.js, found ${rpcMatches.length}`)
}
const detailDoc = read('docs/DETAIL.md')
for (const sub of ['mode', 'stop-worker', 'usage', 'handback', 'reset', 'slim', 'brief', 'export', 'budget']) {
  for (const [label, text] of [['README.md', read('README.md')], ['README_en.md', read('README_en.md')], ['docs/DETAIL.md', detailDoc]]) {
    if (!text.includes(sub)) errors.push(`${label} is missing slash subcommand \`${sub}\``)
  }
}

// 2. stale key name, version & handoff mode sync
for (const readme of ['README.md', 'README_en.md']) {
  if (!existsSync(join(ROOT, readme))) continue
  const text = read(readme)
  if (text.includes('requireUserApprovalBeforeHandoff')) {
    errors.push(`${readme} still mentions stale key requireUserApprovalBeforeHandoff`)
  }
  if (!text.includes(`Version-${pkg.version}`)) {
    errors.push(`${readme} version badge is out of sync with package.json (expected Version-${pkg.version})`)
  }
  if (!text.includes(`alt="Version ${pkg.version}"`)) {
    errors.push(`${readme} version badge alt text is out of sync with package.json (expected alt="Version ${pkg.version}")`)
  }
  if (!text.includes(`\`v${pkg.version}\``)) {
    errors.push(`${readme} compatibility matrix is missing \`v${pkg.version}\``)
  }
}

if (!detailDoc.includes(`(v${pkg.version})`)) {
  errors.push(`docs/DETAIL.md heading must match package.json version (expected (v${pkg.version}))`)
}
const changelogDoc = read('CHANGELOG.md')
if (!changelogDoc.includes(`## ${pkg.version}`)) {
  errors.push(`CHANGELOG.md is missing entry for ## ${pkg.version}`)
}

const hostWiringJs = read('src/host-wiring.js')
const modeEnumMatch = hostWiringJs.match(/mode:\s*\{[^}]*enum:\s*\[([^\]]+)\]/)
if (modeEnumMatch) {
  const modes = [...modeEnumMatch[1].matchAll(/'([a-z-]+)'/g)].map((m) => m[1])
  const limitationsDoc = read('docs/LIMITATIONS.md')
  for (const m of modes) {
    for (const [label, text] of [['README.md', read('README.md')], ['README_en.md', read('README_en.md')], ['docs/LIMITATIONS.md', limitationsDoc]]) {
      if (!text.includes(m)) errors.push(`${label} is missing handoff mode \`${m}\``)
    }
  }
}

const contribDoc = read('CONTRIBUTING.md')
if (/9\s+typert\s+methods/i.test(contribDoc) || !contribDoc.includes('12 typert methods') || !contribDoc.includes('client-src')) {
  errors.push('CONTRIBUTING.md must document 12 typert methods and the client-src/ build workflow')
}

const exportJs = read('src/export.js')
if (/version:\s*'0\.8\.\d+'/.test(exportJs)) {
  errors.push('src/export.js must read version from package.json dynamically instead of hardcoding')
}

// 2b. current-version engines.dsh & peerDependencies sync (scoped; do NOT scan historical matrix rows)
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const extractSection = (text, headingRe) => {
  const m = headingRe.exec(text)
  if (!m) return ''
  const rest = text.slice(m.index + m[0].length)
  const next = rest.search(/^##\s+/m)
  return next === -1 ? rest : rest.slice(0, next)
}

const currentDshRange = pkg?.engines?.dsh || ''
const currentNodeRange = pkg?.engines?.node || ''
const readmeZh = read('README.md')
const readmeEn = read('README_en.md')
const limitationsDoc = read('docs/LIMITATIONS.md')

const zhCompatLine = readmeZh.match(/^- 兼容性：.*$/m)?.[0] || ''
if (!zhCompatLine || (currentDshRange && !zhCompatLine.includes(currentDshRange)) || (currentNodeRange && !zhCompatLine.includes(currentNodeRange)) || zhCompatLine.includes('<0.3.0-0')) {
  errors.push(`README.md compatibility line must declare current engines (${currentDshRange}, ${currentNodeRange}) without <0.3.0-0`)
}
const zhMatrixRow = readmeZh.match(new RegExp(`^\\|\\s*\`v${escapeRegex(pkg.version)}\`.*$`, 'm'))?.[0] || ''
if (!zhMatrixRow || (currentDshRange && !zhMatrixRow.includes(currentDshRange)) || (currentNodeRange && !zhMatrixRow.includes(currentNodeRange)) || zhMatrixRow.includes('<0.3.0-0')) {
  errors.push(`README.md v${pkg.version} matrix row must declare current engines (${currentDshRange}, ${currentNodeRange}) without <0.3.0-0`)
}

const enCompatLine = readmeEn.match(/^- Compatibility:.*$/m)?.[0] || ''
if (!enCompatLine || (currentDshRange && !enCompatLine.includes(currentDshRange)) || (currentNodeRange && !enCompatLine.includes(currentNodeRange)) || enCompatLine.includes('<0.3.0-0')) {
  errors.push(`README_en.md Compatibility line must declare current engines (${currentDshRange}, ${currentNodeRange}) without <0.3.0-0`)
}
const enMatrixRow = readmeEn.match(new RegExp(`^\\|\\s*\`v${escapeRegex(pkg.version)}\`.*$`, 'm'))?.[0] || ''
if (!enMatrixRow || (currentDshRange && !enMatrixRow.includes(currentDshRange)) || (currentNodeRange && !enMatrixRow.includes(currentNodeRange)) || enMatrixRow.includes('<0.3.0-0')) {
  errors.push(`README_en.md v${pkg.version} matrix row must declare current engines (${currentDshRange}, ${currentNodeRange}) without <0.3.0-0`)
}

const devSetupSection = extractSection(contribDoc, /^## Development setup$/m)
if (!devSetupSection || (currentDshRange && !devSetupSection.includes(currentDshRange)) || (currentNodeRange && !devSetupSection.includes(currentNodeRange)) || devSetupSection.includes('<0.3.0-0')) {
  errors.push(`CONTRIBUTING.md Development setup section must declare current engines (${currentDshRange}, ${currentNodeRange}) without <0.3.0-0`)
}

const limCompatSection = extractSection(limitationsDoc, /^## Compatibility$/m)
const limEnginesLine = limCompatSection.match(/^- Requires DSH .*declared in `engines`.*$/m)?.[0] || ''
if (!limEnginesLine || (currentDshRange && !limEnginesLine.includes(currentDshRange)) || (currentNodeRange && !limEnginesLine.includes(currentNodeRange)) || limEnginesLine.includes('<0.3.0-0')) {
  errors.push(`docs/LIMITATIONS.md Compatibility engines line must declare current engines (${currentDshRange}, ${currentNodeRange}) without <0.3.0-0`)
}
if (!limCompatSection || limCompatSection.includes('<0.3.0-0') || limCompatSection.includes('~4.1.0')) {
  errors.push('docs/LIMITATIONS.md Compatibility section must not contain stale <0.3.0-0 or ~4.1.0')
}
for (const peerKey of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/schemastery']) {
  const peerRange = pkg?.peerDependencies?.[peerKey]
  if (peerRange && !limCompatSection.includes(`\`${peerKey}\` (\`${peerRange}\`)`)) {
    errors.push(`docs/LIMITATIONS.md Compatibility section must bind exact peer dependency \`${peerKey}\` (\`${peerRange}\`)`)
  }
}

// 2c. negative controls on config/benchmark/completedTurns/contract docs
if (configDoc.includes('Every key can be overridden per session from the composer pill')) {
  errors.push('docs/CONFIG.md must not claim every key can be overridden from the composer pill')
}
if (readmeZh.includes('运行于 DSH `<0.3.0-0`')) {
  errors.push('README.md v0.8.6 boundary must refer to engines.dsh declaration, not "运行于 DSH `<0.3.0-0>`"')
}
if (readmeEn.includes('run on DSH `<0.3.0-0>`')) {
  errors.push('README_en.md v0.8.6 boundary must refer to engines.dsh declaration, not "run on DSH `<0.3.0-0>`"')
}
const staleCompletedTurnsRe = /completedTurns[\s\S]{0,160}(?:verified[、,\s]+paused|verified,\s*paused,\s*or\s*partial)/i
for (const [label, text] of [
  ['README.md', readmeZh],
  ['README_en.md', readmeEn],
  ['docs/DETAIL.md', detailDoc],
  ['src/remote.js', read('src/remote.js')],
  ['src/export.js', exportJs],
]) {
  if (staleCompletedTurnsRe.test(text)) {
    errors.push(`${label} still contains inaccurate completedTurns paused/partial wording`)
  }
}
for (const [label, text] of [['README.md', readmeZh], ['README_en.md', readmeEn], ['docs/DETAIL.md', detailDoc], ['docs/CONFIG.md', configDoc]]) {
  if (text.includes('orchestrator_handoff_to_planner')) {
    errors.push(`${label} contains stale typo orchestrator_handoff_to_planner`)
  }
  for (const kw of ['contractMode', 'reconcile', 'orchestrator_contract', 'abandoned_unverified']) {
    if (!text.includes(kw)) errors.push(`${label} must document ${kw}`)
  }
}

// 3. locale meta & ui
for (const locale of ['en', 'zh']) {
  const file = `locale/${locale}.json`
  if (!existsSync(join(ROOT, file))) { errors.push(`missing ${file}`); continue }
  let parsedLocale
  try { parsedLocale = JSON.parse(read(file)) } catch { errors.push(`${file} is not valid JSON`); continue }
  const meta = parsedLocale?.meta
  if (!meta || typeof meta.title !== 'string' || typeof meta.description !== 'string' || typeof meta.detail !== 'string') {
    errors.push(`${file} must expose meta.title / meta.description / meta.detail`)
    continue
  }
  if (!parsedLocale?.ui || typeof parsedLocale.ui !== 'object') {
    errors.push(`${file} must expose ui object`)
  }
  if (!existsSync(join(ROOT, meta.detail))) errors.push(`${file} meta.detail points to missing file: ${meta.detail}`)
}

// 4. project goals governance anchor
const goalsDoc = 'docs/strategy/PROJECT-GOALS.zh.md'
if (!existsSync(join(ROOT, goalsDoc))) {
  errors.push(`missing project goals doc: ${goalsDoc}`)
}
for (const doc of ['CONTRIBUTING.md', '.github/PULL_REQUEST_TEMPLATE.md', '.github/ISSUE_TEMPLATE/feature_request.yml', 'README.md']) {
  if (!existsSync(join(ROOT, doc)) || !read(doc).includes('PROJECT-GOALS.zh.md')) {
    errors.push(`${doc} must reference ${goalsDoc}`)
  }
}

if (errors.length > 0) {
  console.error('check-docs failed:')
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`check-docs: OK (${new Set(keyMatches).size} config keys, ${rpcMatches.length} RPCs, 2 locales)`)
