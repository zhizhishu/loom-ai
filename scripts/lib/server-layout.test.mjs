import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const detector = fileURLToPath(new URL('../smoke-linux-server.py', import.meta.url))
const elf = Buffer.from('\x7fELFfixture')
const names = ['loom', 'loom-server', 'loom-host']
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'loom-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of names) writeFileSync(join(root, name), elf, { mode: 0o755 })
  return root
}
function detect(root, expected) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c',
    "import sys,runpy,pathlib;print(runpy.run_path(sys.argv[1])['detect_server_layout'](pathlib.Path(sys.argv[2]))[0])", detector, root], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (!expected) { assert.equal(result.status, 1); assert.match(result.stderr, /AssertionError/); return }
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), expected)
}
test('a complete native LOOM program set is the only accepted layout', t => {
  // An optional neighbouring Core is part of the declared layout, so it may be
  // present; the three shipped entry programs remain mandatory.
  const root = fixture(t); writeFileSync(join(root, 'loom-core'), elf, { mode: 0o755 })
  detect(root, 'loom')
})
test('refuse unexpected programs, mixed trees, altered, redirected and partial programs', t => {
  for (const prepare of [
    // Any extra executable is an unexpected program: no alias may ride along.
    root => writeFileSync(join(root, 'helper-server'), elf, { mode: 0o755 }),
    root => writeFileSync(join(root, 'loom-server.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }),
    // A program that is not a native image is refused before anything runs.
    root => writeFileSync(join(root, 'loom'), '#!/bin/sh\nexit 0\n'),
    root => rmSync(join(root, 'loom-host')),
    root => rmSync(join(root, 'loom-server')),
    root => { rmSync(join(root, 'loom')); mkdirSync(join(root, 'loom')) },
    root => writeFileSync(join(root, 'loom-host.staging'), elf, { mode: 0o755 }),
    ...(process.platform === 'win32' ? [] : [
      root => { rmSync(join(root, 'loom-server')); symlinkSync('missing', join(root, 'loom-server')) },
      root => { rmSync(join(root, 'loom-server')); symlinkSync('loom-host', join(root, 'loom-server')) },
      root => symlinkSync('loom', join(root, 'helper')),
      root => chmodSync(join(root, 'loom-host'), 0o644)
    ])
  ]) { const root = fixture(t); prepare(root); detect(root, null) }
})
