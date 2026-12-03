/**
 * Per-file JavaScript syntax check (`node --check <file>`), because `node --check a.js b.js`
 * only checks the first positional argument.
 */
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

function listJsFiles(dir, extRe) {
  const full = join(ROOT, dir)
  return readdirSync(full)
    .filter((f) => extRe.test(f))
    .sort()
    .map((f) => `${dir}/${f}`)
}

const files = [
  'index.js',
  'client.js',
  ...listJsFiles('src', /\.js$/),
  ...listJsFiles('scripts', /\.mjs$/),
  ...listJsFiles('tests', /\.mjs$/),
]

for (const rel of files) {
  const res = spawnSync(process.execPath, ['--check', join(ROOT, rel)], { encoding: 'utf8' })
  if (res.status !== 0) {
    console.error(`Syntax check failed for ${rel}:`)
    if (res.stderr) console.error(res.stderr)
    process.exit(res.status || 1)
  }
}

console.log(`check-syntax: OK (${files.length} files)`)
