import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { installPreRenameProgramAliases } from './server-compat-programs.mjs'

const detector = fileURLToPath(new URL('../smoke-linux-server.py', import.meta.url))
const elf = Buffer.from('\x7fELFfixture')
const names = ['loom', 'loom-server', 'loom-host']
function fixture(t, gen = 'loom') {
  const root = mkdtempSync(join(tmpdir(), 'loom-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of names) writeFileSync(join(root, name.replace('loom', gen)), elf, { mode: 0o755 })
  return root
}
function detect(root, expected) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c',
    "import sys,runpy,pathlib;print(runpy.run_path(sys.argv[1])['detect_server_layout'](pathlib.Path(sys.argv[2]))[0])", detector, root], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (!expected) { assert.equal(result.status, 1); assert.match(result.stderr, /AssertionError/); return }
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), expected)
}
const aliases = root => installPreRenameProgramAliases(root, { platform: 'linux', executableSuffix: '' })
test('native generations and exact aliases from the Unix producer', t => {
  detect(fixture(t, 'rovai'), 'rovai')
  const root = fixture(t); detect(root, 'loom'); aliases(root); detect(root, 'loom')
})
test('refuse altered, mixed, redirected and partial programs', t => {
  for (const alter of [
    root => appendFileSync(join(root, 'rovai'), '\n'),
    root => writeFileSync(join(root, 'rovai-host'), elf),
    root => writeFileSync(join(root, 'rovai-core'), elf, { mode: 0o755 }),
    root => rmSync(join(root, 'rovai-server')),
    root => rmSync(join(root, 'loom')),
    root => writeFileSync(join(root, 'loom-host'), '#!/bin/sh\nexit 0\n'),
    root => { rmSync(join(root, 'rovai')); mkdirSync(join(root, 'rovai')) },
    ...(process.platform === 'win32' ? [] : [
      root => { rmSync(join(root, 'rovai-server')); symlinkSync('missing', join(root, 'rovai-server')) },
      root => { rmSync(join(root, 'loom-server')); symlinkSync('loom-host', join(root, 'loom-server')) },
      root => chmodSync(join(root, 'rovai-host'), 0o644)
    ])
  ]) { const root = fixture(t); aliases(root); alter(root); detect(root, null) }
})
