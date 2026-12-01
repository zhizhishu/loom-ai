import test from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolute, join, resolve, sep } from 'node:path'
import {
  CURRENT_PACKAGE_GENERATION,
  cliBesideCore,
  hostBesideCore,
  coreGenerationFromName,
  debugCorePath,
  debugProgramPaths,
  packagedCorePath,
  stagedCorePath
} from './core-binary-paths.mjs'
import { PACKAGE_GENERATIONS } from './package-generation.mjs'
import { stagedSidecarPath } from './sidecar-targets.mjs'

// Static contract only: no Core build, no App bundle, no filesystem probe.
// Every assertion below is pure path arithmetic, because the helper must answer
// "where does this generation's Core belong" without claiming that it exists.

// Expected paths are built with the host's own `join`/`resolve`, so a Windows
// run asserts Windows paths, and a program's `.exe` suffix is still asserted by
// name instead of being derived from the helper's answer.
const repo = '/repo'
const debugProgram = name => resolve(repo, 'target', 'debug', name)
const stagedProgram = (targetKey, name) => resolve(repo, 'resources', 'bin', targetKey, name)

const normalized = value => String(value).replace(/[\\/]+/gu, '/')

test('an unnamed debug Core is the current generation core', () => {
  assert.equal(CURRENT_PACKAGE_GENERATION, 'loom')
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'darwin' }), debugProgram(PACKAGE_GENERATIONS.loom.core))
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'linux' }), debugProgram('loom-core'))
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'win32' }), debugProgram('loom-core.exe'))
  assert.ok(debugCorePath({ repositoryRoot: repo, platform: 'win32' }).endsWith('.exe'))
  assert.ok(!debugCorePath({ repositoryRoot: repo, platform: 'darwin' }).endsWith('.exe'))
  // Absolute, so a caller never resolves it against its own cwd.
  assert.ok(isAbsolute(debugCorePath({ repositoryRoot: 'relative/build', platform: 'linux' })))
})

test('an explicit pre-rename generation keeps the Rovai core spelling', () => {
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'darwin', generation: 'rovai' }), debugProgram('rovai-core'))
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'win32', generation: 'rovai' }), debugProgram('rovai-core.exe'))
  assert.ok(debugCorePath({ repositoryRoot: repo, platform: 'win32', generation: 'rovai' }).endsWith('.exe'))
  // A current-generation build is never implied by a pre-rename name and the
  // other way round: the two programs are distinct paths.
  assert.notEqual(
    debugCorePath({ repositoryRoot: repo, platform: 'linux', generation: 'loom' }),
    debugCorePath({ repositoryRoot: repo, platform: 'linux', generation: 'rovai' })
  )
})

test('a caller override wins over every generation default as an absolute path', () => {
  const custom = '/elsewhere/custom-core'
  assert.equal(debugCorePath({ repositoryRoot: repo, override: custom }), resolve(custom))
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'win32', generation: 'rovai', override: custom }), resolve(custom))
  // A relative override is resolved, so the answer is always absolute.
  assert.ok(isAbsolute(debugCorePath({ repositoryRoot: repo, override: 'relative/override-core' })))
  assert.ok(debugCorePath({ repositoryRoot: repo, override: 'relative/override-core' }).endsWith(`${sep}relative${sep}override-core`))
})

test('the debug lookup refuses an unknown generation instead of defaulting', () => {
  assert.throws(() => debugCorePath({ repositoryRoot: repo, generation: 'rupay' }), /unknown package generation/)
  assert.throws(() => debugCorePath({}), /repositoryRoot/)
  // Linux has no sidecar target, but it does have a plain debug Core.
  assert.equal(debugCorePath({ repositoryRoot: repo, platform: 'linux', arch: 'arm64' }), debugProgram('loom-core'))
})

test('the staged Core lives under resources/bin and takes its suffix from the target', () => {
  assert.equal(
    stagedCorePath({ repositoryRoot: repo, targetKey: 'macos-arm64' }),
    stagedProgram('macos-arm64', PACKAGE_GENERATIONS.loom.core)
  )
  // The suffix follows the target, not the host running this test.
  assert.equal(
    stagedCorePath({ repositoryRoot: repo, targetKey: 'windows-x64' }),
    stagedProgram('windows-x64', 'loom-core.exe')
  )
  assert.ok(stagedCorePath({ repositoryRoot: repo, targetKey: 'windows-x64' }).endsWith('.exe'))
  assert.ok(!stagedCorePath({ repositoryRoot: repo, targetKey: 'macos-arm64' }).endsWith('.exe'))
  assert.equal(
    stagedCorePath({ repositoryRoot: repo, targetKey: 'windows-x64', generation: 'rovai' }),
    stagedProgram('windows-x64', 'rovai-core.exe')
  )
  assert.equal(
    stagedCorePath({ repositoryRoot: repo, targetKey: 'macos-x64', generation: 'rovai' }),
    stagedProgram('macos-x64', 'rovai-core')
  )
  // One owner for the layout: the staged answer is the shared sidecar helper's.
  for (const generation of ['loom', 'rovai']) {
    for (const targetKey of ['macos-arm64', 'macos-x64', 'windows-x64']) {
      assert.equal(
        stagedCorePath({ repositoryRoot: repo, targetKey, generation }),
        stagedSidecarPath(repo, PACKAGE_GENERATIONS[generation].core, targetKey)
      )
    }
  }
})

test('the staged Core defaults to the host sidecar target and refuses a Linux sidecar', () => {
  const host = stagedCorePath({ repositoryRoot: repo, platform: 'darwin', arch: 'arm64' })
  assert.ok(host.includes(`${sep}macos-arm64${sep}`))
  assert.ok(host.endsWith(`${sep}loom-core`))
  assert.ok(stagedCorePath({ repositoryRoot: repo, platform: 'win32', arch: 'x64' }).endsWith(`windows-x64${sep}loom-core.exe`))
  assert.throws(() => stagedCorePath({ repositoryRoot: repo, targetKey: 'linux-x64' }), /Unsupported Rovai sidecar target/)
  assert.throws(() => stagedCorePath({ repositoryRoot: repo, platform: 'linux', arch: 'x64' }), /Unsupported Rovai sidecar host/)
  assert.throws(() => stagedCorePath({ repositoryRoot: repo, generation: 'rupay' }), /unknown package generation/)
})

test('a packaged macOS Core is read from the App that is actually driven', () => {
  const currentApp = join('/dist', 'mac-arm64', 'LOOM.app')
  const baselineApp = join('/dist', 'mac-arm64', 'Rovai AI.app')
  const legacyApp = join('/dist', 'legacy', 'Rovai AI.app')
  const bundledCore = (appPath, name) => join(appPath, 'Contents', 'Resources', 'bin', name)
  assert.equal(
    packagedCorePath({ appPath: currentApp }),
    bundledCore(currentApp, PACKAGE_GENERATIONS.loom.core)
  )
  assert.equal(
    packagedCorePath({ appPath: baselineApp }),
    bundledCore(baselineApp, PACKAGE_GENERATIONS.rovai.core)
  )
  // A baseline App can still be driven after the rename, but only by its own name.
  assert.equal(
    packagedCorePath({ appPath: legacyApp, generation: 'rovai' }),
    bundledCore(legacyApp, 'rovai-core')
  )
})

test('a packaged Windows Core sits beside the App image and keeps the .exe suffix', () => {
  assert.equal(
    normalized(packagedCorePath({ appPath: 'C:/dist/win-unpacked/Loom.exe' })),
    `C:/dist/win-unpacked/resources/bin/${PACKAGE_GENERATIONS.loom.core}.exe`
  )
  assert.equal(
    normalized(packagedCorePath({ appPath: 'C:/dist/legacy/Rovai-ai.exe', platform: 'win32' })),
    'C:/dist/legacy/resources/bin/rovai-core.exe'
  )
  assert.equal(
    normalized(packagedCorePath({ appPath: 'C:/dist/legacy/Rovai-ai.exe', generation: 'rovai', platform: 'win32' })),
    'C:/dist/legacy/resources/bin/rovai-core.exe'
  )
  // A loose image is the only Windows input: a stray legacy Core override is not
  // an API and cannot pull the answer into another generation's tree.
  assert.equal(
    normalized(packagedCorePath({
      appPath: 'C:/dist/win-unpacked/Loom.exe',
      windowsCorePath: 'C:/dist/legacy/Rovai-ai.exe'
    })),
    `C:/dist/win-unpacked/resources/bin/${PACKAGE_GENERATIONS.loom.core}.exe`
  )
})

test('a packaged lookup refuses an unknown App and a contradictory generation', () => {
  // An App that is neither shipped spelling must never be silently read as the
  // current generation.
  assert.throws(() => packagedCorePath({ appPath: '/dist/mac-arm64/Some App.app' }), /cannot infer the package generation/)
  assert.throws(() => packagedCorePath({ appPath: 'C:/dist/win-unpacked/Some.exe', platform: 'win32' }), /cannot infer the package generation/)
  assert.throws(
    () => packagedCorePath({ appPath: '/dist/mac-arm64/Rovai AI.app', generation: 'loom' }),
    /contradicts/
  )
  assert.throws(
    () => packagedCorePath({ appPath: 'C:/dist/win-unpacked/Loom.exe', generation: 'rovai' }),
    /contradicts/
  )
  assert.throws(() => packagedCorePath({ appPath: 'C:/dist/win-unpacked/Loom.exe', platform: 'linux' }), /darwin or win32/)
  assert.throws(() => packagedCorePath({}), /packagedCorePath requires the App bundle or App image path/)
})

test('the builtin CLI debug companion comes from the same name table', () => {
  const current = debugProgramPaths({ repositoryRoot: repo, platform: 'linux' })
  assert.equal(current.generation, 'loom')
  assert.equal(current.core, debugProgram('loom-core'))
  assert.equal(current.cli, debugProgram(PACKAGE_GENERATIONS.loom.cli))
  const baseline = debugProgramPaths({ repositoryRoot: repo, platform: 'win32', generation: 'rovai' })
  assert.equal(baseline.core, debugProgram('rovai-core.exe'))
  assert.equal(baseline.cli, debugProgram('rovai.exe'))
  // The Windows suffix is asserted by name, never derived from the answer.
  assert.ok(baseline.core.endsWith('.exe') && baseline.cli.endsWith('.exe'))
  // The Core spelling of both surfaces stays in the single name table.
  for (const generation of ['loom', 'rovai']) {
    assert.ok(debugProgramPaths({ repositoryRoot: repo, generation }).core.includes(PACKAGE_GENERATIONS[generation].core))
  }
})

test('the builtin CLI beside a selected Core is that Core generation CLI', () => {
  const chosen = name => resolve('/build', name)
  // Both generations, with and without the Windows suffix the file itself carries.
  assert.equal(coreGenerationFromName('loom-core'), 'loom')
  assert.equal(coreGenerationFromName('loom-core.exe'), 'loom')
  assert.equal(coreGenerationFromName('rovai-core'), 'rovai')
  assert.equal(coreGenerationFromName('rovai-core.exe'), 'rovai')
  assert.equal(coreGenerationFromName('ROVAI-CORE.EXE'), 'rovai')
  assert.equal(coreGenerationFromName('LOOM-CORE.EXE'), 'loom')
  assert.equal(coreGenerationFromName('Rovai-Core.Exe'), 'rovai')
  assert.equal(coreGenerationFromName('LOOM-CORE'), null)
  assert.equal(cliBesideCore(chosen('ROVAI-CORE.EXE')), chosen('rovai.exe'))
  assert.equal(hostBesideCore(chosen('ROVAI-CORE.EXE')), chosen('rovai-host.exe'))
  assert.equal(cliBesideCore(chosen('loom-core')), chosen(PACKAGE_GENERATIONS.loom.cli))
  assert.equal(cliBesideCore(chosen('loom-core.exe')), chosen('loom.exe'))
  assert.equal(cliBesideCore(chosen('rovai-core')), chosen(PACKAGE_GENERATIONS.rovai.cli))
  assert.equal(cliBesideCore(chosen('rovai-core.exe')), chosen('rovai.exe'))
  // A current Core never yields the pre-rename CLI and the other way round.
  assert.notEqual(cliBesideCore(chosen('loom-core.exe')), cliBesideCore(chosen('rovai-core.exe')))
  // A file name that is neither shipped spelling is not a generation.
  assert.equal(coreGenerationFromName('custom-core'), null)
  assert.equal(coreGenerationFromName(''), null)
  assert.equal(
    cliBesideCore(chosen('custom-core')),
    chosen(PACKAGE_GENERATIONS[CURRENT_PACKAGE_GENERATION].cli)
  )
  // An explicit generation wins, and an unknown one is refused.
  assert.equal(cliBesideCore(chosen('custom-core.exe'), { generation: 'rovai' }), chosen('rovai.exe'))
  assert.throws(() => cliBesideCore(chosen('loom-core.exe'), { generation: 'rupay' }), /unknown package generation/)
  assert.throws(() => cliBesideCore(''), /cliBesideCore requires the path of the Core program/)
})

test('the adjacent Host follows the selected Core generation and suffix', () => {
  const chosen = name => resolve('/build', name)
  for (const generation of ['loom', 'rovai']) {
    for (const suffix of ['', '.exe']) {
      assert.equal(hostBesideCore(chosen(`${generation}-core${suffix}`)), chosen(`${generation}-host${suffix}`))
    }
  }
  assert.notEqual(hostBesideCore(chosen('loom-core.exe')), hostBesideCore(chosen('rovai-core.exe')))
  assert.equal(hostBesideCore(chosen('custom-core')), chosen('loom-host'))
  assert.equal(hostBesideCore(chosen('custom.exe'), { generation: 'rovai' }), chosen('rovai-host.exe'))
  assert.throws(() => hostBesideCore(chosen('custom.exe'), { generation: 'other' }), /unknown package generation/)
  assert.throws(() => hostBesideCore(''), /hostBesideCore requires the path of the Core program/)
})
