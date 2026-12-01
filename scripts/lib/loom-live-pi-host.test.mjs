import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { resolveLivePiCandidateSiblings } from './loom-live-pi-host.mjs'

// These files exercise name selection and evidence hashes, not Windows execution.
async function fixture(t, names) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-live-pi-siblings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = name => join(dir, name)
  for (const name of names) {
    await mkdir(dirname(path(name)), { recursive: true })
    await writeFile(path(name), name)
  }
  return path
}

for (const generation of ['loom', 'rovai']) {
  test(`live Pi uses and hashes the adjacent ${generation} executables`, async t => {
    const core = `${generation}-core.exe`, cli = `${generation}.exe`, host = `${generation}-host.exe`
    const path = await fixture(t, [core, cli, host])
    const actual = await resolveLivePiCandidateSiblings({ coreBinaryPath: path(core) })
    for (const [binary, name] of [[actual.helper, cli], [actual.host, host]]) {
      assert.deepEqual(binary, { path: path(name), sizeBytes: Buffer.byteLength(name),
        sha256: createHash('sha256').update(name).digest('hex') })
    }
  })
}

test('a stale legacy helper does not satisfy a current Core', async t => {
  const path = await fixture(t, ['loom-core.exe', 'rovai.exe', 'loom-host.exe'])
  await assert.rejects(() => resolveLivePiCandidateSiblings({ coreBinaryPath: path('loom-core.exe') }),
    { code: 'BLOCKED_BUILTIN_HELPER_MISSING', searched: [path('loom.exe')] })
})

test('overriding the Host does not move the CLI away from its Core', async t => {
  const path = await fixture(t, ['loom-core.exe', 'loom.exe', 'loom-host.exe', 'other/host.exe', 'other/loom.exe'])
  const { helper, host } = await resolveLivePiCandidateSiblings({
    coreBinaryPath: path('loom-core.exe'), hostBinaryPath: path('other/host.exe')
  })
  assert.equal(host.path, path('other/host.exe'))
  assert.equal(helper.path, path('loom.exe'))
})
