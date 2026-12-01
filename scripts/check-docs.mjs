/**
 * Doc-vs-code consistency guard (ported from B/C practice, kept minimal).
 *
 * Enforces:
 *   1. Every policy key in src/config-fields.js appears in docs/CONFIG.md.
 *   2. README.md / README_en.md do not contain the stale config key name.
 *   3. locale/*.json expose meta.title / meta.description / meta.detail and the
 *      named detail file exists.
 *
 * Usage: node scripts/check-docs.mjs (non-zero exit on mismatch).
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const errors = []

// 1. config keys documented and declared in index.js static Config
const configFields = read('src/config-fields.js')
const configDoc = read('docs/CONFIG.md')
const indexJs = read('index.js')
const keyMatches = [...configFields.matchAll(/key:\s*'([a-zA-Z][\w]*)'/g)].map((m) => m[1])
for (const key of new Set(keyMatches)) {
  if (!configDoc.includes(`\`${key}\``)) errors.push(`docs/CONFIG.md is missing policy key \`${key}\``)
  if (!new RegExp(`\\b${key}\\s*:`).test(indexJs)) errors.push(`index.js static Config is missing config key ${key}`)
}

// 1b. required contributor docs exist and are packaged
const pkg = JSON.parse(read('package.json'))
for (const doc of ['CONTRIBUTING.md', 'CHANGELOG.md', 'docs/CONFIG.md', 'docs/LIMITATIONS.md', 'docs/DETAIL.md']) {
  if (!existsSync(join(ROOT, doc))) errors.push(`missing required doc: ${doc}`)
  const pkgFiles = pkg.files || []
  const top = doc.split('/')[0]
  if (!pkgFiles.some((f) => f === top || f === doc || (f.endsWith('/*') && doc.startsWith(f.slice(0, -1))))) {
    errors.push(`package.json files must include ${doc}`)
  }
}

// 2. stale key name
for (const readme of ['README.md', 'README_en.md']) {
  if (existsSync(join(ROOT, readme)) && read(readme).includes('requireUserApprovalBeforeHandoff')) {
    errors.push(`${readme} still mentions stale key requireUserApprovalBeforeHandoff`)
  }
}

// 3. locale meta
for (const locale of ['en', 'zh']) {
  const file = `locale/${locale}.json`
  if (!existsSync(join(ROOT, file))) { errors.push(`missing ${file}`); continue }
  let meta
  try { meta = JSON.parse(read(file)).meta } catch { errors.push(`${file} is not valid JSON`); continue }
  if (!meta || typeof meta.title !== 'string' || typeof meta.description !== 'string' || typeof meta.detail !== 'string') {
    errors.push(`${file} must expose meta.title / meta.description / meta.detail`)
    continue
  }
  if (!existsSync(join(ROOT, meta.detail))) errors.push(`${file} meta.detail points to missing file: ${meta.detail}`)
}

if (errors.length > 0) {
  console.error('check-docs failed:')
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`check-docs: OK (${new Set(keyMatches).size} config keys, 2 locales)`)
