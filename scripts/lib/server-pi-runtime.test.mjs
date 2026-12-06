// Server Pi runtime gate. `pi-bundle.json` records the Rust target names
// (`linux`/`x86_64`, `macos`/`aarch64`) that package-embedded-pi.mjs and Core
// verify against, while a build target speaks Node's spelling (`linux`/`x64`,
// `darwin`/`arm64`). Every fixture is a complete, hash-verified bundle built by
// the packager's own `bundleManifest`, so a rejection here can only come from the
// native-platform gate and never from the verifier.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { EMBEDDED_PI_ENTRY, EMBEDDED_PI_PACKAGE, bundleManifest } from '../package-embedded-pi.mjs'
import { serverPiRuntime } from './server-canvas-runtime.mjs'

const PI_NODE = 'node/node'
const PI_ENTRY = `node_modules/${EMBEDDED_PI_PACKAGE}/${EMBEDDED_PI_ENTRY}`

/** A complete Pi bundle exactly as `scripts/package-embedded-pi.mjs` stages it. */
function stagePiBundle({ platform, arch, closureComplete = true }) {
  const root = mkdtempSync(join(tmpdir(), 'loom-server-pi-'))
  const launcher = platform === 'windows' ? 'pi.exe' : 'pi'
  const files = [launcher, PI_NODE, PI_ENTRY].map((portable) => {
    const absolute = join(root, ...portable.split('/'))
    const contents = `fixture ${portable} for ${platform}-${arch}\n`
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, contents)
    return { path: portable, sha256: createHash('sha256').update(contents).digest('hex'), bytes: Buffer.byteLength(contents) }
  })
  const manifest = bundleManifest({
    files,
    platform,
    arch,
    nodeVersion: 'v22.19.0',
    launcher,
    node: PI_NODE,
    entry: PI_ENTRY,
    closureComplete
  })
  writeFileSync(join(root, 'pi-bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return root
}

const CASES = [
  { label: 'linux x64', target: { platform: 'linux', arch: 'x64' }, manifest: { platform: 'linux', arch: 'x86_64' }, accepted: true },
  { label: 'darwin arm64', target: { platform: 'darwin', arch: 'arm64' }, manifest: { platform: 'macos', arch: 'aarch64' }, accepted: true },
  { label: 'win32 x64', target: { platform: 'win32', arch: 'x64' }, manifest: { platform: 'windows', arch: 'x86_64' }, accepted: true },
  // Wrong architecture, same platform: only the arch may trigger the rejection.
  { label: 'linux x64 given a linux aarch64 bundle', target: { platform: 'linux', arch: 'x64' }, manifest: { platform: 'linux', arch: 'aarch64' }, accepted: false, message: /bundle linux-aarch64, server target linux-x86_64/ },
  { label: 'darwin arm64 given a macos x86_64 bundle', target: { platform: 'darwin', arch: 'arm64' }, manifest: { platform: 'macos', arch: 'x86_64' }, accepted: false, message: /bundle macos-x86_64, server target macos-aarch64/ },
  { label: 'linux x64 given a windows bundle', target: { platform: 'linux', arch: 'x64' }, manifest: { platform: 'windows', arch: 'x86_64' }, accepted: false },
  { label: 'win32 x64 given a linux bundle', target: { platform: 'win32', arch: 'x64' }, manifest: { platform: 'linux', arch: 'x86_64' }, accepted: false },
  { label: 'linux x64 with an incomplete closure', target: { platform: 'linux', arch: 'x64' }, manifest: { platform: 'linux', arch: 'x86_64' }, closureComplete: false, accepted: false }
]

test('server Pi runtime accepts only the matching native bundle', async () => {
  for (const entry of CASES) {
    const root = stagePiBundle({ ...entry.manifest, closureComplete: entry.closureComplete ?? true })
    try {
      const runtime = serverPiRuntime(import.meta.dirname, entry.target, root)
      if (entry.accepted) assert.equal(await runtime, resolve(root), entry.label)
      else await assert.rejects(runtime, entry.message ?? /complete native-platform closure/, entry.label)
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
})
