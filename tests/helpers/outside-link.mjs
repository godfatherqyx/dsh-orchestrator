import assert from 'node:assert/strict'
import { lstat, realpath, symlink } from 'node:fs/promises'
import { dirname } from 'node:path'

// Always try the real file link. A non-privileged Windows account may only
// create a directory junction; exercise the same external link boundary then.
export async function outsideLink(t, file, link) {
  let target = file
  try {
    await symlink(file, link, 'file')
  } catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM' || err.syscall !== 'symlink') throw err
    target = dirname(file)
    await symlink(target, link, 'junction')
    t.diagnostic('File symlink unavailable (EPERM); verified a real external directory junction instead.')
  }
  assert.ok((await lstat(link)).isSymbolicLink())
  assert.equal(await realpath(link), await realpath(target))
}
