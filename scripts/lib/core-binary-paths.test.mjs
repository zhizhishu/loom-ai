import assert from 'node:assert/strict'
import test from 'node:test'
import { join, resolve } from 'node:path'

import {
  DEBUG_CORE_DIRECTORY,
  cliBesideCore,
  coreGenerationFromName,
  debugCorePath,
  debugProgramPaths,
  hostBesideCore,
  packagedCorePath,
  stagedCorePath
} from './core-binary-paths.mjs'
import { stagedSidecarPath } from './sidecar-targets.mjs'

const repo = resolve('/repo')
const normalized = value => value.replaceAll('\\', '/')

test('the debug Core is the LOOM program for this host', () => {
  assert.equal(normalized(debugCorePath({ repositoryRoot: repo, platform: 'darwin' })),
    normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom-core')))
  assert.equal(normalized(debugCorePath({ repositoryRoot: repo, platform: 'win32' })),
    normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom-core.exe')))
  assert.ok(debugCorePath({ repositoryRoot: repo, platform: 'win32' }).endsWith('.exe'))
  assert.throws(() => debugCorePath({}), /requires the repositoryRoot/)
  // An explicit override is a caller decision and wins over the default.
  const custom = '/opt/custom/core'
  assert.equal(normalized(debugCorePath({ repositoryRoot: repo, platform: 'win32', override: custom })),
    normalized(resolve(custom)))
})

test('an unknown or foreign generation name is refused instead of mapped', () => {
  for (const generation of ['legacy', 'other', 'Loom2']) {
    assert.throws(() => debugCorePath({ repositoryRoot: repo, generation }), /unknown package generation/)
    assert.throws(() => stagedCorePath({ repositoryRoot: repo, targetKey: 'windows-x64', generation }),
      /unknown package generation/)
  }
  // The one shipped name is accepted case-insensitively.
  assert.equal(normalized(debugCorePath({ repositoryRoot: repo, platform: 'linux', generation: 'LOOM' })),
    normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom-core')))
})

test('a staged Core follows the target key and its executable suffix', () => {
  assert.equal(normalized(stagedCorePath({ repositoryRoot: repo, targetKey: 'windows-x64' })),
    normalized(stagedSidecarPath(repo, 'loom-core', 'windows-x64')))
  assert.equal(normalized(stagedCorePath({ repositoryRoot: repo, targetKey: 'macos-arm64' })),
    normalized(stagedSidecarPath(repo, 'loom-core', 'macos-arm64')))
  assert.throws(() => stagedCorePath({}), /requires the repositoryRoot/)
  assert.throws(() => stagedCorePath({ repositoryRoot: repo, targetKey: 'linux-x64' }), /Unsupported LOOM sidecar target/)
  assert.throws(() => stagedCorePath({ repositoryRoot: repo, platform: 'linux', arch: 'x64' }), /Unsupported LOOM sidecar host/)
})

test('a packaged Core is resolved from the shipped LOOM App name only', () => {
  const macApp = join(resolve('/dist'), 'mac-arm64', 'LOOM.app')
  assert.equal(normalized(packagedCorePath({ appPath: macApp })),
    normalized(join(macApp, 'Contents', 'Resources', 'bin', 'loom-core')))
  assert.equal(normalized(packagedCorePath({ appPath: join(resolve('/dist'), 'win-unpacked', 'Loom.exe'), platform: 'win32' })),
    normalized(join(resolve('/dist'), 'win-unpacked', 'resources', 'bin', 'loom-core.exe')))
  assert.throws(() => packagedCorePath({}), /requires the App bundle/)
  // Another product's App name cannot be inferred onto this generation.
  assert.throws(() => packagedCorePath({ appPath: join(resolve('/dist'), 'mac-arm64', 'Other Suite.app') }),
    /cannot infer the package generation/)
  assert.throws(() => packagedCorePath({ appPath: 'C:/dist/x/Other-ai.exe', platform: 'win32' }),
    /cannot infer the package generation/)
  assert.throws(() => packagedCorePath({ appPath: macApp, platform: 'linux' }),
    /a packaged Core only exists for darwin or win32/)
})

test('only the shipped Core spelling has a generation', () => {
  assert.equal(coreGenerationFromName('loom-core'), 'loom')
  assert.equal(coreGenerationFromName('loom-core.exe'), 'loom')
  assert.equal(coreGenerationFromName('LOOM-CORE.EXE'), 'loom')
  assert.equal(coreGenerationFromName('Loom-Core.Exe'), 'loom')
  for (const name of ['other-core', 'core', '', 'loom-core.bak']) {
    assert.equal(coreGenerationFromName(name), null, name)
  }
})

test('the CLI and Host beside a Core keep its suffix and refuse foreign names', () => {
  const chosen = value => join(resolve('/dist'), value)
  assert.equal(normalized(cliBesideCore(chosen('loom-core.exe'))), normalized(chosen('loom.exe')))
  assert.equal(normalized(hostBesideCore(chosen('loom-core.exe'))), normalized(chosen('loom-host.exe')))
  assert.equal(normalized(cliBesideCore(chosen('loom-core'))), normalized(chosen('loom')))
  assert.equal(normalized(hostBesideCore(chosen('loom-core'))), normalized(chosen('loom-host')))
  // A Core of another name has no generation to follow and is refused.
  assert.throws(() => cliBesideCore(chosen('other-core.exe')), /cannot infer the package generation/)
  assert.throws(() => hostBesideCore(chosen('custom.exe')), /cannot infer the package generation/)
  assert.throws(() => cliBesideCore(''), /requires the path of the Core program/)
})

test('debug program paths name the Core and the builtin CLI of one generation', () => {
  const win = debugProgramPaths({ repositoryRoot: repo, platform: 'win32' })
  assert.equal(win.generation, 'loom')
  assert.equal(normalized(win.core), normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom-core.exe')))
  assert.equal(normalized(win.cli), normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom.exe')))
  const linux = debugProgramPaths({ repositoryRoot: repo, platform: 'linux' })
  assert.equal(normalized(linux.core), normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom-core')))
  assert.equal(normalized(linux.cli), normalized(join(repo, ...DEBUG_CORE_DIRECTORY, 'loom')))
  assert.throws(() => debugProgramPaths({ repositoryRoot: repo, generation: 'legacy' }),
    /unknown package generation/)
})
