// Embedded Pi packager tests. The staged bundle uses the real Node runtime
// (process.execPath) and a fixture Pi entry, so the version probe and the
// documented `get_state` RPC round-trip are exercised without any model call
// and without touching the user's installed Pi or its credentials.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { after, before, describe, test } from 'node:test'

import {
  EMBEDDED_PI_PACKAGE,
  EMBEDDED_PI_VERSION,
  assertNoUserStatePath,
  assertPortableRelativePath,
  assertSupportedNode,
  bundleManifest,
  commitStagedPi,
  copyDependencyClosure,
  hostArch,
  hostPlatform,
  npmPlatformTarget,
  packagePlatformMismatch,
  stageEmbeddedPi,
  verifyBundledPi
} from '../package-embedded-pi.mjs'

// The fixture never calls process.exit(): stdout to a pipe is asynchronous, so
// an explicit exit could truncate the response the verifier is waiting for.
const FIXTURE_CLI = String.raw`
const fs = require('node:fs')
const readline = require('node:readline')
const REQUEST_LOG = __REQUEST_LOG__
if (process.argv.includes('--version')) {
  process.stdout.write('${EMBEDDED_PI_VERSION}\n')
} else {
  const lines = readline.createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    fs.appendFileSync(REQUEST_LOG, line + '\n')
    const request = JSON.parse(line)
    if (request.type !== 'get_state') {
      process.stdout.write(JSON.stringify({ type: 'response', id: request.id, success: false, command: request.type, error: 'unsupported fixture command' }) + '\n')
      return
    }
    process.stdout.write(JSON.stringify({ type: 'response', id: request.id, success: true, command: 'get_state', data: {} }) + '\n')
  })
}
`

// A store seed npm would not have installed on this host: the packager must drop
// it and record the skip in pi-bundle.json.
const FOREIGN_OS = npmPlatformTarget().os === 'linux' ? 'darwin' : 'linux'

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** Minimal installed package: a manifest plus one runtime file. */
function writePackage(directory, manifest) {
  writeJson(join(directory, 'package.json'), { version: '1.0.0', main: 'index.js', ...manifest })
  writeFileSync(join(directory, 'index.js'), 'module.exports = {}\n')
}

/** Every file below `directory` as posix-style relative paths. */
function listFiles(directory, prefix = '') {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...listFiles(join(directory, entry.name), relative))
    else files.push(relative)
  }
  return files
}

/**
 * Installed-looking Pi package tree: allowlisted `files`, one resolved
 * dependency, one missing optional dependency, and non-runtime directories that
 * must not be packaged.
 */
function makeFixtureSource(root, { requestLog, withDependency = true, bin = 'dist/bundle/cli.js' } = {}) {
  const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
  writeJson(join(packageRoot, 'package.json'), {
    name: EMBEDDED_PI_PACKAGE,
    version: EMBEDDED_PI_VERSION,
    license: 'MIT',
    bin: { pi: bin },
    files: ['dist', 'package.json', 'npm-shrinkwrap.json', '!dist/client'],
    dependencies: withDependency
      ? { '@earendil-works/pi-ai': '1.8.0', alpha: '2.0.0', leaf: '1.0.0' }
      : { '@earendil-works/missing': '1.8.0' },
    optionalDependencies: { '@mariozechner/clipboard': '0.3.9' }
  })
  writeJson(join(packageRoot, 'npm-shrinkwrap.json'), { name: EMBEDDED_PI_PACKAGE, lockfileVersion: 3, packages: {} })
  mkdirSync(join(packageRoot, 'dist/bundle'), { recursive: true })
  writeFileSync(
    join(packageRoot, 'dist/bundle/cli.js'),
    FIXTURE_CLI.replace('__REQUEST_LOG__', JSON.stringify(requestLog))
  )
  writeFileSync(join(packageRoot, 'dist/cli.js'), '// bundled entry\n')
  mkdirSync(join(packageRoot, 'dist/client'), { recursive: true })
  writeFileSync(join(packageRoot, 'dist/client/private.js'), '// excluded by files negation\n')
  writeFileSync(join(packageRoot, 'LICENSE'), 'MIT fixture license\n')
  // Non-runtime material that must never reach the bundle.
  writeJson(join(packageRoot, 'test/fixtures/auth.json'), { fixture: true })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true })
  writeFileSync(join(packageRoot, 'dist/leaf-consumer.js'), "module.exports = require('leaf')\n")
  mkdirSync(join(packageRoot, 'docs'), { recursive: true })
  writeFileSync(join(packageRoot, 'docs/guide.md'), '# guide\n')
  if (!withDependency) return packageRoot
  const dependencyRoot = join(root, 'node_modules', '@earendil-works/pi-ai')
  writeJson(join(dependencyRoot, 'package.json'), {
    name: '@earendil-works/pi-ai',
    version: '1.8.0',
    license: 'MIT',
    main: 'dist/index.js'
  })
  mkdirSync(join(dependencyRoot, 'dist'), { recursive: true })
  writeFileSync(join(dependencyRoot, 'dist/index.js'), 'module.exports = {}\n')
  writeFileSync(join(dependencyRoot, 'dist/native.wasm'), 'wasm-bytes\n')
  writeFileSync(join(dependencyRoot, 'LICENSE'), 'MIT fixture license\n')

  // Two installs of one name, exactly as npm produces them: a hoisted sibling
  // for the Pi package and a nested copy for `alpha`.
  const hoistedLeaf = join(packageRoot, 'node_modules/leaf')
  writeJson(join(hoistedLeaf, 'package.json'), { name: 'leaf', version: '1.0.0', main: 'index.js' })
  writeFileSync(join(hoistedLeaf, 'index.js'), "module.exports = { version: '1.0.0' }\n")
  const alpha = join(packageRoot, 'node_modules/alpha')
  writeJson(join(alpha, 'package.json'), {
    name: 'alpha',
    version: '2.0.0',
    main: 'index.js',
    dependencies: { leaf: '2.0.0', beta: '1.0.0' }
  })
  writeFileSync(join(alpha, 'index.js'), "module.exports = require('leaf')\n")
  const nestedLeaf = join(alpha, 'node_modules/leaf')
  writeJson(join(nestedLeaf, 'package.json'), { name: 'leaf', version: '2.0.0', main: 'index.js' })
  writeFileSync(join(nestedLeaf, 'index.js'), "module.exports = { version: '2.0.0' }\n")
  // Cycle: beta depends back on alpha.
  const beta = join(packageRoot, 'node_modules/beta')
  writeJson(join(beta, 'package.json'), {
    name: 'beta',
    version: '1.0.0',
    main: 'index.js',
    dependencies: { alpha: '2.0.0' }
  })
  writeFileSync(join(beta, 'index.js'), "module.exports = { name: 'beta' }\n")
  // Physically installed, but declared for another OS: npm would never have
  // installed it here, so the packager must drop it and report the skip.
  const foreignSeed = join(packageRoot, 'node_modules/@platform/foreign-seed')
  writeJson(join(foreignSeed, 'package.json'), {
    name: '@platform/foreign-seed',
    version: '1.0.0',
    main: 'index.js',
    os: [FOREIGN_OS]
  })
  writeFileSync(join(foreignSeed, 'index.js'), 'module.exports = { foreign: true }\n')
  return packageRoot
}

function workspace() {
  return mkdtempSync(join(tmpdir(), 'loom-embedded-pi-test-'))
}

test('verified Pi staging retries only bounded Windows sharing violations without replacing a destination', async () => {
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  const transient = Object.assign(new Error('scanner still holds an executable'), { code: 'EPERM' })
  const waits = []
  let calls = 0
  await commitStagedPi('staging', 'destination', {
    platform: 'win32', inspect: missing, wait: async ms => { waits.push(ms) },
    rename: () => { calls += 1; if (calls < 3) throw transient }
  })
  assert.equal(calls, 3)
  assert.deepEqual(waits, [50, 100])

  for (const [platform, code, expectedCalls] of [['linux', 'EPERM', 1], ['win32', 'ENOSPC', 1], ['win32', 'EPERM', 8]]) {
    calls = 0
    const error = Object.assign(new Error(code), { code })
    await assert.rejects(commitStagedPi('staging', 'destination', {
      platform, inspect: missing, wait: async () => {}, rename: () => { calls += 1; throw error }
    }), candidate => candidate === error)
    assert.equal(calls, expectedCalls)
  }

  calls = 0
  let exists = false
  await assert.rejects(commitStagedPi('staging', 'destination', {
    platform: 'win32', inspect: () => { if (!exists) missing() },
    wait: async () => { exists = true }, rename: () => { calls += 1; throw transient }
  }), /destination appeared/)
  assert.equal(calls, 1, 'a destination appearing during backoff must not be overwritten')
})

/**
 * Windows has no runnable shell launcher, so the fixture suite opts into the
 * diagnostic `.cmd` shim. Production staging never receives this flag: the
 * dedicated policy test asserts that it throws without a built launcher.
 */
function platformStagingOptions() {
  return hostPlatform() === 'windows' ? { allowCommandShim: true } : {}
}

function expectedLauncher() {
  return hostPlatform() === 'windows'
    ? { name: 'pi.cmd', kind: 'npm-shim' }
    : { name: 'pi', kind: 'shell' }
}

test('manifest digests are reproducible and independent of input order', () => {
  const launcher = hostPlatform() === 'windows' ? 'pi.exe' : 'pi'
  const files = [
    { path: 'node/node', sha256: 'a'.repeat(64), bytes: 3 },
    { path: launcher, sha256: 'b'.repeat(64), bytes: 5 },
    { path: 'node_modules/x/dist/cli.js', sha256: 'c'.repeat(64), bytes: 7 }
  ]
  const first = bundleManifest({
    files,
    platform: hostPlatform(),
    arch: hostArch(),
    nodeVersion: 'v22.19.0',
    launcher,
    node: 'node/node',
    entry: 'node_modules/x/dist/cli.js'
  })
  const second = bundleManifest({
    files: [...files].reverse(),
    platform: hostPlatform(),
    arch: hostArch(),
    nodeVersion: 'v22.19.0',
    launcher,
    node: 'node/node',
    entry: 'node_modules/x/dist/cli.js'
  })
  assert.equal(first.treeSha256, second.treeSha256)
  assert.match(first.treeSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(first.files.map((file) => file.path), [...files.map((file) => file.path)].sort())
  assert.equal(first.closureComplete, true)
  assert.deepEqual(first.skippedPlatformPackages, [])
  assert.deepEqual(
    bundleManifest({
      files,
      platform: hostPlatform(),
      arch: hostArch(),
      nodeVersion: 'v22.19.0',
      launcher,
      node: 'node/node',
      entry: 'node_modules/x/dist/cli.js',
      skippedPlatformPackages: ['@platform/b', '@platform/a']
    }).skippedPlatformPackages,
    ['@platform/a', '@platform/b'],
    'excluded native packages are recorded in sorted order'
  )
  assert.throws(() => bundleManifest({
    files,
    platform: hostPlatform(),
    arch: hostArch(),
    nodeVersion: 'v22.19.0',
    launcher,
    node: 'node/node',
    entry: 'node_modules/x/dist/cli.js',
    piVersion: '1.7.9'
  }), /pinned to 1\.8\.0/)
})

test('manifest paths reject absolute, parent, backslash and drive forms', () => {
  for (const unsafe of ['/etc/passwd', '../escape', 'a/../b', 'a\\b', 'C:/x', '', 'node//x']) {
    assert.throws(() => assertPortableRelativePath(unsafe), /portable path/, unsafe)
  }
  assert.equal(assertPortableRelativePath('node_modules/@scope/pkg/dist/cli.js'), 'node_modules/@scope/pkg/dist/cli.js')
  const manifest = {
    files: [{ path: '../escape', sha256: 'd'.repeat(64), bytes: 1 }],
    platform: 'linux',
    arch: 'x86_64',
    nodeVersion: 'v22.19.0',
    launcher: 'pi',
    node: 'node/node',
    entry: 'node_modules/x/cli.js'
  }
  assert.throws(() => bundleManifest(manifest), /unsafe segment/)
})

test('user Pi state is rejected only at real config locations', () => {
  for (const state of ['auth.json', 'models.json', 'settings.json', 'sessions/x.jsonl', '.pi/agent/auth.json']) {
    assert.throws(() => assertNoUserStatePath(state), /refusing to package Pi user state/, state)
  }
  for (const state of [
    'node_modules/@earendil-works/pi-coding-agent/auth.json',
    'node_modules/@earendil-works/pi-coding-agent/sessions/x.jsonl'
  ]) {
    assert.throws(() => assertNoUserStatePath(state), /refusing to package Pi user state/, state)
  }
  // Dependency assets keep their legitimate names.
  assert.equal(assertNoUserStatePath('node_modules/x/dist/models.js'), 'node_modules/x/dist/models.js')
  assert.equal(assertNoUserStatePath('node_modules/x/dist/agent/auth.json'), 'node_modules/x/dist/agent/auth.json')
})

test('standalone Node must meet the pinned Pi engine floor', () => {
  assert.equal(assertSupportedNode('v22.19.0'), 'v22.19.0')
  assert.equal(assertSupportedNode('v24.1.0'), 'v24.1.0')
  assert.throws(() => assertSupportedNode('v22.18.9'), /below the required 22\.19\.0/)
  assert.throws(() => assertSupportedNode('v20.19.1'), /below the required 22\.19\.0/)
  assert.throws(() => assertSupportedNode('node development'), /unparsable version/)
})

test('shim launcher shapes stay diagnostic and platform-bound', () => {
  const staged = (...paths) => paths.map((path) => ({ path, sha256: 'd'.repeat(64), bytes: 1 }))
  const base = {
    files: staged('pi', 'node/node', 'node_modules/x/cli.js'),
    platform: 'linux',
    arch: 'x86_64',
    nodeVersion: 'v24.1.0',
    node: 'node/node',
    entry: 'node_modules/x/cli.js'
  }
  assert.throws(
    () => bundleManifest({ ...base, launcher: 'pi.cmd', launchKind: 'npm-shim' }),
    /only meaningful on Windows/
  )
  assert.throws(
    () => bundleManifest({ ...base, launcher: 'pi', launchKind: 'shell', platform: 'windows' }),
    /not accepted on Windows/
  )
  assert.throws(
    () => bundleManifest({ ...base, launcher: 'pi.exe', launchKind: 'native' }),
    /must be named pi/
  )
  assert.equal(bundleManifest({ ...base, launcher: 'pi', launchKind: 'shell' }).launchKind, 'shell')
  assert.equal(
    bundleManifest({ ...base, platform: 'macos', arch: 'aarch64', launcher: 'pi', launchKind: 'native' }).launcher,
    'pi'
  )
})

test('manifest must hash launcher, node and entry', () => {
  const hashed = (paths) => paths.map((path) => ({ path, sha256: 'e'.repeat(64), bytes: 2 }))
  const common = {
    platform: 'linux',
    arch: 'x86_64',
    nodeVersion: 'v24.1.0',
    launcher: 'pi',
    node: 'node/node',
    entry: 'node_modules/x/cli.js',
    launchKind: 'shell'
  }
  const complete = bundleManifest({
    ...common,
    files: hashed(['pi', 'node/node', 'node_modules/x/cli.js'])
  })
  assert.equal(complete.files.length, 3)
  for (const missing of ['pi', 'node/node', 'node_modules/x/cli.js']) {
    assert.throws(
      () => bundleManifest({
        ...common,
        files: hashed(['pi', 'node/node', 'node_modules/x/cli.js'].filter((path) => path !== missing))
      }),
      /does not hash its (launcher|node|entry)/,
      `manifest without ${missing} must be rejected`
    )
  }
})

test('windows staging refuses to fake a runnable launcher', async (t) => {
  if (hostPlatform() !== 'windows') {
    t.skip('Windows-only launcher policy; other platforms use the shell launcher')
    return
  }
  const root = workspace()
  try {
    const source = makeFixtureSource(join(root, 'install'), { requestLog: join(root, 'requests.log') })
    await assert.rejects(
      stageEmbeddedPi({
        source,
        destination: join(root, 'bundle'),
        nodeExecutable: process.execPath,
        launchCheck: false
      }),
      /requires --launcher-built/
    )
    assert.equal(existsSync(join(root, 'bundle')), false)
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.staging-')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('required dependency missing fails hard while optional dependency is reported', async () => {
  const root = workspace()
  try {
    const source = makeFixtureSource(join(root, 'broken'), { requestLog: join(root, 'broken.log'), withDependency: false })
    const destination = join(root, 'broken-bundle')
    await assert.rejects(
      stageEmbeddedPi({
        source,
        destination,
        nodeExecutable: process.execPath,
        ...platformStagingOptions(),
        launchCheck: false
      }),
      /required Pi dependency is not installed: @earendil-works\/missing/
    )
    assert.equal(existsSync(destination), false)
    assert.deepEqual(
      readdirSync(root).filter((name) => name.includes('.staging-')),
      []
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('platform filtering normalises both target spellings without changing the manifest contract', () => {
  // Canonical (manifest/Core) and Node spellings both reach the same npm target.
  assert.deepEqual(npmPlatformTarget({ platform: 'macos', arch: 'aarch64' }), { os: 'darwin', cpu: 'arm64', libc: null })
  assert.deepEqual(npmPlatformTarget({ platform: 'darwin', arch: 'arm64' }), { os: 'darwin', cpu: 'arm64', libc: null })
  assert.deepEqual(npmPlatformTarget({ platform: 'windows', arch: 'x86_64' }), { os: 'win32', cpu: 'x64', libc: null })
  assert.deepEqual(npmPlatformTarget({ platform: 'win32', arch: 'x64' }), { os: 'win32', cpu: 'x64', libc: null })
  assert.deepEqual(npmPlatformTarget({ platform: 'linux', arch: 'x86_64' }), { os: 'linux', cpu: 'x64', libc: 'glibc' })
  assert.deepEqual(npmPlatformTarget({ platform: 'linux', arch: 'riscv64' }), { os: 'linux', cpu: 'riscv64', libc: 'glibc' })
  // Linux alone has a libc default; an explicit libc always wins.
  assert.deepEqual(
    npmPlatformTarget({ platform: 'linux', arch: 'aarch64', libc: 'musl' }),
    { os: 'linux', cpu: 'arm64', libc: 'musl' }
  )
  assert.equal(npmPlatformTarget({ platform: 'macos', arch: 'aarch64', libc: 'glibc' }).libc, 'glibc')
  assert.deepEqual(npmPlatformTarget(), npmPlatformTarget({ platform: hostPlatform(), arch: hostArch() }))
  // The manifest keeps recording the names Core compares against.
  assert.equal(hostPlatform('darwin'), 'macos')
  assert.equal(hostPlatform('win32'), 'windows')
  assert.equal(hostArch('x64'), 'x86_64')
  assert.equal(hostArch('arm64'), 'aarch64')
})

test('native declarations reject exactly the packages npm would not install', () => {
  const linuxX64 = npmPlatformTarget({ platform: 'linux', arch: 'x86_64' })
  const linuxMusl = npmPlatformTarget({ platform: 'linux', arch: 'x86_64', libc: 'musl' })
  const darwinArm64 = npmPlatformTarget({ platform: 'darwin', arch: 'aarch64' })
  const windowsX64 = npmPlatformTarget({ platform: 'windows', arch: 'x86_64' })
  const field = (manifest, target) => packagePlatformMismatch(manifest, target)?.field ?? null

  // Pure JS declares nothing and is installable everywhere.
  for (const target of [linuxX64, darwinArm64, windowsX64]) {
    assert.equal(packagePlatformMismatch({}, target), null)
    assert.equal(packagePlatformMismatch({ os: [], cpu: [], libc: [] }, target), null)
    assert.equal(field({ os: 'any' }, target), null)
  }
  // String declarations are normalised the way npm does.
  assert.equal(field({ os: 'linux', cpu: 'x64', libc: 'glibc' }, linuxX64), null)
  assert.equal(field({ os: 'darwin' }, linuxX64), 'os')
  assert.deepEqual(
    packagePlatformMismatch({ cpu: ['riscv64'] }, linuxX64),
    { field: 'cpu', declared: ['riscv64'], expected: 'x64' }
  )
  // libc: Linux defaults to glibc, an explicit target libc overrides it, and a
  // declared libc never silently passes a target with no known libc.
  assert.equal(field({ os: ['linux'], cpu: ['x64'] }, linuxX64), null)
  assert.equal(field({ libc: ['glibc'] }, linuxX64), null)
  assert.equal(field({ libc: ['musl'] }, linuxX64), 'libc')
  assert.equal(field({ libc: ['musl'] }, linuxMusl), null)
  assert.equal(field({ libc: ['glibc'] }, linuxMusl), 'libc')
  assert.deepEqual(
    packagePlatformMismatch({ libc: ['musl'] }, darwinArm64),
    { field: 'libc', declared: ['musl'], expected: null }
  )
  assert.equal(field({ libc: ['musl'] }, windowsX64), 'libc')
  assert.equal(
    field({ libc: ['glibc'] }, npmPlatformTarget({ platform: 'darwin', arch: 'aarch64', libc: 'glibc' })),
    null
  )
  // A sole 'any' admits everything; 'any' inside a longer list is not a wildcard.
  assert.equal(field({ os: ['any'] }, darwinArm64), null)
  assert.equal(field({ os: ['any', '!linux'] }, darwinArm64), 'os')
  assert.equal(field({ os: ['any', '!linux'] }, linuxX64), 'os')
  // An explicit negative entry vetoes even when a positive entry matches.
  assert.equal(field({ os: ['linux', '!linux'] }, linuxX64), 'os')
  assert.equal(field({ os: ['!darwin'] }, linuxX64), null)
  assert.equal(field({ os: ['!darwin'] }, darwinArm64), 'os')
  assert.equal(field({ cpu: ['!arm64'] }, darwinArm64), 'cpu')
  assert.equal(field({ cpu: ['!arm64'] }, linuxX64), null)
  // A positive list requires a matching entry.
  assert.equal(field({ os: ['linux', 'darwin'] }, windowsX64), 'os')
  assert.equal(field({ os: ['linux', '!freebsd'] }, linuxX64), null)
})

/**
 * Store fixture for native-platform filtering. Declared packages are hoisted so
 * only an optional edge can reach them; undeclared ones live in the Pi package's
 * own store so only the seed scan reaches them.
 */
const PLATFORM_PACKAGES = {
  'linux-x64-glibc': { os: ['linux'], cpu: ['x64'], libc: ['glibc'] },
  'linux-x64-no-libc': { os: ['linux'], cpu: ['x64'] },
  'linux-x64-musl': { os: ['linux'], cpu: ['x64'], libc: ['musl'] },
  'linux-arm64': { os: ['linux'], cpu: ['arm64'] },
  'linux-riscv64': { os: ['linux'], cpu: ['riscv64'] },
  'freebsd-arm64': { os: ['freebsd'], cpu: ['arm64'] },
  'win32-x64': { os: ['win32'], cpu: ['x64'] },
  'win32-arm64': { os: ['win32'], cpu: ['arm64'] },
  'darwin-arm64': { os: ['darwin'], cpu: ['arm64'] },
  'darwin-x64': { os: ['darwin'], cpu: ['x64'] },
  'darwin-universal': { os: ['darwin'] },
  'pure-js': {},
  'not-darwin': { os: ['!darwin'] },
  'not-arm64': { cpu: ['!arm64'] },
  'any-os': { os: ['any'] },
  'musl-only': { libc: ['musl'] }
}

function makePlatformFixture(root, { declared }) {
  const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
  const names = Object.keys(PLATFORM_PACKAGES)
  writeJson(join(packageRoot, 'package.json'), {
    name: EMBEDDED_PI_PACKAGE,
    version: EMBEDDED_PI_VERSION,
    license: 'MIT',
    ...(declared
      ? { optionalDependencies: Object.fromEntries(names.map((name) => [`@platform/${name}`, '1.0.0'])) }
      : {})
  })
  const install = (store) => {
    for (const name of names) {
      const directory = join(store, '@platform', name)
      writeJson(join(directory, 'package.json'), {
        name: `@platform/${name}`,
        version: '1.0.0',
        main: 'index.js',
        ...PLATFORM_PACKAGES[name]
      })
      writeFileSync(join(directory, 'index.js'), `module.exports = { platform: ${JSON.stringify(name)} }\n`)
    }
  }
  install(declared ? join(root, 'node_modules') : join(packageRoot, 'node_modules'))
  return packageRoot
}

// Expected closure for each bundle target; `keep`/`skip` are the package names
// below `@platform/`. The brief's matrix is covered verbatim, plus `!`-prefixed
// declarations, `any`, a universal darwin package and a libc-only package.
const PLATFORM_MATRIX = [
  {
    label: 'linux/x86_64',
    target: { platform: 'linux', arch: 'x86_64' },
    keep: ['any-os', 'linux-x64-glibc', 'linux-x64-no-libc', 'not-arm64', 'not-darwin', 'pure-js'],
    skip: ['darwin-arm64', 'darwin-universal', 'darwin-x64', 'freebsd-arm64', 'linux-arm64', 'linux-riscv64', 'linux-x64-musl', 'musl-only', 'win32-arm64', 'win32-x64']
  },
  {
    label: 'darwin/aarch64',
    target: { platform: 'darwin', arch: 'aarch64' },
    keep: ['any-os', 'darwin-arm64', 'darwin-universal', 'pure-js'],
    skip: ['darwin-x64', 'freebsd-arm64', 'linux-arm64', 'linux-riscv64', 'linux-x64-glibc', 'linux-x64-musl', 'linux-x64-no-libc', 'musl-only', 'not-arm64', 'not-darwin', 'win32-arm64', 'win32-x64']
  },
  {
    label: 'windows/x86_64',
    target: { platform: 'windows', arch: 'x86_64' },
    keep: ['any-os', 'not-arm64', 'not-darwin', 'pure-js', 'win32-x64'],
    skip: ['darwin-arm64', 'darwin-universal', 'darwin-x64', 'freebsd-arm64', 'linux-arm64', 'linux-riscv64', 'linux-x64-glibc', 'linux-x64-musl', 'linux-x64-no-libc', 'musl-only', 'win32-arm64']
  }
]

test('seeds and optional dependencies exclude native packages for another platform', async () => {
  for (const entry of PLATFORM_MATRIX) {
    for (const declared of [false, true]) {
      const mode = declared ? 'optional dependency' : 'root-store seed'
      const root = workspace()
      try {
        const source = makePlatformFixture(root, { declared })
        const destination = join(root, 'closure')
        const closure = await copyDependencyClosure(source, destination, entry.target)
        assert.equal(
          closure.packages.filter((packaged) => packaged.name === EMBEDDED_PI_PACKAGE).length,
          1,
          `${entry.label} must always package the Pi root package`
        )
        const retained = closure.packages.filter((packaged) => packaged.name !== EMBEDDED_PI_PACKAGE)
        assert.deepEqual(
          retained.map((packaged) => packaged.name).sort(),
          entry.keep.map((name) => `@platform/${name}`).sort(),
          `${entry.label} ${mode}: only installable packages may be copied`
        )
        for (const packaged of retained) {
          const directory = join(destination, ...packaged.placement.split('/'))
          assert.ok(existsSync(join(directory, 'package.json')), `${packaged.name} must be copied`)
          assert.ok(existsSync(join(directory, 'index.js')), `${packaged.name} must keep its runtime file`)
        }
        assert.deepEqual(
          closure.skippedPlatformPackages,
          entry.skip.map((name) => `@platform/${name}`).sort(),
          `${entry.label} ${mode}: every foreign-platform package must be reported`
        )
        // The report must match the tree: a skipped install may not exist anywhere.
        const copied = listFiles(destination)
        for (const name of entry.skip) {
          assert.equal(
            copied.some((file) => file.includes(`/@platform/${name}/`)),
            false,
            `${entry.label} ${mode}: ${name} must not exist in the staged tree`
          )
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  }
})

test('a required copy of a skipped seed keeps another same-name install skipped', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const store = join(root, 'node_modules')
    const foreign = { os: ['linux'], cpu: ['x64'] }
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      optionalDependencies: { 'optional-consumer': '1.0.0' }
    })
    // Seed `native` declares another platform, yet a pure-JS sibling requires it.
    writePackage(join(packageRoot, 'node_modules/native'), { name: 'native', ...foreign })
    writePackage(join(packageRoot, 'node_modules/local-consumer'), {
      name: 'local-consumer',
      dependencies: { native: '1.0.0' }
    })
    // The hoisted install of the same name is reachable only through an optional
    // edge, whose nearest lookup lands on that hoisted copy.
    writePackage(join(store, 'native'), { name: 'native', ...foreign })
    writePackage(join(store, 'optional-consumer'), {
      name: 'optional-consumer',
      optionalDependencies: { native: '1.0.0' }
    })
    const destination = join(root, 'closure')
    const closure = await copyDependencyClosure(packageRoot, destination, { platform: 'darwin', arch: 'aarch64' })
    const copiedNative = closure.packages.filter((packaged) => packaged.name === 'native')
    assert.equal(copiedNative.length, 1, 'the required edge must copy the root-store seed')
    assert.match(copiedNative[0].placement, /pi-coding-agent\/node_modules\/native$/)
    assert.ok(existsSync(join(destination, ...copiedNative[0].placement.split('/'), 'package.json')))
    assert.equal(
      existsSync(join(destination, 'node_modules', 'native')),
      false,
      'the skipped hoisted install must not exist'
    )
    assert.deepEqual(closure.skippedPlatformPackages, ['native'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a packaged install never masks a same-name install skipped for another platform', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const store = join(root, 'node_modules')
    const foreign = { os: ['linux'], cpu: ['x64'] }
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      dependencies: { 'required-consumer': '1.0.0' },
      optionalDependencies: { 'optional-consumer': '1.0.0' }
    })
    // Only this install stays skipped: no required edge reaches the root store.
    writePackage(join(packageRoot, 'node_modules/native'), { name: 'native', ...foreign })
    // The hoisted install is skipped by the optional edge and then copied by the
    // required edge, so the packaged copy must not erase the other skip record.
    writePackage(join(store, 'native'), { name: 'native', ...foreign })
    writePackage(join(store, 'optional-consumer'), {
      name: 'optional-consumer',
      optionalDependencies: { native: '1.0.0' }
    })
    writePackage(join(store, 'required-consumer'), {
      name: 'required-consumer',
      dependencies: { native: '1.0.0' }
    })
    const destination = join(root, 'closure')
    const closure = await copyDependencyClosure(packageRoot, destination, { platform: 'darwin', arch: 'aarch64' })
    assert.ok(
      existsSync(join(destination, 'node_modules', 'native', 'package.json')),
      'the required edge must copy the hoisted install'
    )
    assert.equal(
      existsSync(join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'), 'node_modules', 'native')),
      false,
      'the seed no required edge reaches must not exist'
    )
    assert.deepEqual(closure.skippedPlatformPackages, ['native'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an optional dependency overrides the same name declared in dependencies', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const store = join(root, 'node_modules')
    const target = { platform: 'darwin', arch: 'aarch64' }
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      dependencies: { 'overlap-native': '1.0.0' },
      optionalDependencies: { 'overlap-native': '1.0.0' }
    })
    // npm treats the overlapped name as optional, so its platform declaration is
    // honoured instead of being forced in by the required map.
    writePackage(join(store, 'overlap-native'), { name: 'overlap-native', os: ['linux'], cpu: ['x64'] })
    const destination = join(root, 'closure')
    const closure = await copyDependencyClosure(packageRoot, destination, target)
    assert.deepEqual(closure.packages.map((packaged) => packaged.name), [EMBEDDED_PI_PACKAGE])
    assert.deepEqual(closure.skippedPlatformPackages, ['overlap-native'])
    assert.deepEqual(closure.optionalMissing, [])
    assert.equal(
      existsSync(join(destination, 'node_modules', 'overlap-native')),
      false,
      'a filtered optional install must not exist in the staged tree'
    )

    // The same overlapped edge stays optional when nothing is installed: reported
    // as missing-optional, never as a hard required failure (see the required
    // dependency test above for the genuinely required case).
    rmSync(join(store, 'overlap-native'), { recursive: true, force: true })
    const absent = await copyDependencyClosure(packageRoot, join(root, 'absent'), target)
    assert.deepEqual(absent.optionalMissing, ['overlap-native'])
    assert.deepEqual(absent.skippedPlatformPackages, [])
    assert.equal(existsSync(join(root, 'absent', 'node_modules', 'overlap-native')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('required dependency resolution is never filtered by declared platform', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const foreign = join(root, 'node_modules', '@platform', 'required-foreign')
    writeJson(join(foreign, 'package.json'), {
      name: '@platform/required-foreign',
      version: '1.0.0',
      main: 'index.js',
      os: ['linux'],
      cpu: ['x64'],
      libc: ['glibc']
    })
    writeFileSync(join(foreign, 'index.js'), 'module.exports = {}\n')
    const target = { platform: 'darwin', arch: 'aarch64' }
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      dependencies: { '@platform/required-foreign': '1.0.0' }
    })
    const closure = await copyDependencyClosure(packageRoot, join(root, 'present'), target)
    assert.deepEqual(
      closure.packages.map((packaged) => packaged.name).sort(),
      [EMBEDDED_PI_PACKAGE, '@platform/required-foreign'].sort(),
      'a required edge is copied even when the package declares another platform'
    )
    assert.deepEqual(closure.skippedPlatformPackages, [])

    // A required dependency that is not installed stays a hard error: a platform
    // declaration can never downgrade a required edge to a silent skip.
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      dependencies: { '@platform/required-absent': '1.0.0' }
    })
    await assert.rejects(
      copyDependencyClosure(packageRoot, join(root, 'absent'), target),
      /required Pi dependency is not installed: @platform\/required-absent/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stage refuses a non-empty destination and preserves the user files', async () => {
  const root = workspace()
  try {
    const source = makeFixtureSource(join(root, 'install'), { requestLog: join(root, 'requests.log') })
    const destination = join(root, 'bundle')
    mkdirSync(destination, { recursive: true })
    writeFileSync(join(destination, 'user-note.txt'), 'keep me\n')
    await assert.rejects(
      stageEmbeddedPi({
        source,
        destination,
        nodeExecutable: process.execPath,
        ...platformStagingOptions(),
        launchCheck: false
      }),
      /refusing to overwrite non-empty destination/
    )
    assert.equal(readFileSync(join(destination, 'user-note.txt'), 'utf8'), 'keep me\n')
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.staging-')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('files allowlists accept globs without letting * cross a directory', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const fixture = (relative, contents) => {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, contents)
    }
    const allowList = (files) => writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files
    })
    const copied = (destination) => listFiles(
      join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    ).sort()
    allowList(['dist', 'extensions/*/*.so', '!extensions/skip/*.so'])
    fixture('dist/bundle/cli.js', '// entry\n')
    fixture('extensions/native/clipboard.so', 'native\n')
    fixture('extensions/skip/clipboard.so', 'negated\n')
    fixture('extensions/native/deep/nested.so', 'deeper than one segment\n')
    await copyDependencyClosure(packageRoot, join(root, 'closure'))
    assert.deepEqual(copied(join(root, 'closure')), [
      'dist/bundle/cli.js', 'extensions/native/clipboard.so', 'package.json'
    ])
    // Same package, a second allowlist: `**` spans zero or many directories and
    // `?` stays inside one segment.
    allowList(['native/**/*.so', 'icons/?.png'])
    fixture('native/zero.so', 'zero directories\n')
    fixture('native/one/two/deep.so', 'many directories\n')
    fixture('icons/a.png', 'one character\n')
    fixture('icons/ab.png', 'two characters\n')
    await copyDependencyClosure(packageRoot, join(root, 'globstar'))
    assert.deepEqual(copied(join(root, 'globstar')), [
      'icons/a.png', 'native/one/two/deep.so', 'native/zero.so', 'package.json'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a6_f39_2 files allowlists accept globs without letting * cross a directory', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const fixture = (relative, contents) => {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, contents)
    }
    const allowList = (files) => writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files
    })
    const copied = (destination) => listFiles(
      join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    ).sort()
    allowList(['dist', 'extensions/*/*.so', '!extensions/skip/*.so'])
    fixture('dist/bundle/cli.js', '// entry\n')
    fixture('extensions/native/fixture.so', 'native\n')
    fixture('extensions/skip/fixture.so', 'negated\n')
    fixture('extensions/native/deep/nested.so', 'deeper than one segment\n')
    await copyDependencyClosure(packageRoot, join(root, 'closure'))
    assert.deepEqual(copied(join(root, 'closure')), [
      'dist/bundle/cli.js', 'extensions/native/fixture.so', 'package.json'
    ])
    // Same package, a second allowlist: `**` spans zero or many directories and
    // `?` stays inside one segment.
    allowList(['native/**/*.so', 'icons/?.png'])
    fixture('native/zero.so', 'zero directories\n')
    fixture('native/one/two/deep.so', 'many directories\n')
    fixture('icons/a.png', 'one character\n')
    fixture('icons/ab.png', 'two characters\n')
    await copyDependencyClosure(packageRoot, join(root, 'globstar'))
    assert.deepEqual(copied(join(root, 'globstar')), [
      'icons/a.png', 'native/one/two/deep.so', 'native/zero.so', 'package.json'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a6_f39_0 files allowlists accept globs without letting * cross a directory', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const fixture = (relative, contents) => {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, contents)
    }
    const allowList = (files) => writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files
    })
    const copied = (destination) => listFiles(
      join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    ).sort()
    allowList(['dist', 'extensions/*/*.so', '!extensions/skip/*.so'])
    fixture('dist/bundle/cli.js', '// entry\n')
    fixture('extensions/native/a.so', 'native\n')
    fixture('extensions/skip/a.so', 'negated\n')
    fixture('extensions/native/deep/nested.so', 'deeper than one segment\n')
    await copyDependencyClosure(packageRoot, join(root, 'closure'))
    assert.deepEqual(copied(join(root, 'closure')), [
      'dist/bundle/cli.js', 'extensions/native/a.so', 'package.json'
    ])
    // Same package, a second allowlist: `**` spans zero or many directories and
    // `?` stays inside one segment.
    allowList(['native/**/*.so', 'icons/?.png'])
    fixture('native/zero.so', 'zero directories\n')
    fixture('native/one/two/deep.so', 'many directories\n')
    fixture('icons/a.png', 'one character\n')
    fixture('icons/ab.png', 'two characters\n')
    await copyDependencyClosure(packageRoot, join(root, 'globstar'))
    assert.deepEqual(copied(join(root, 'globstar')), [
      'icons/a.png', 'native/one/two/deep.so', 'native/zero.so', 'package.json'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a6_f39_1 files allowlists accept globs without letting * cross a directory', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    const fixture = (relative, contents) => {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, contents)
    }
    const allowList = (files) => writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files
    })
    const copied = (destination) => listFiles(
      join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    ).sort()
    allowList(['dist', 'extensions/*/*.so', '!extensions/skip/*.so'])
    fixture('dist/bundle/cli.js', '// entry\n')
    fixture('extensions/native/keyboard-input.so', 'native\n')
    fixture('extensions/skip/keyboard-input.so', 'negated\n')
    fixture('extensions/native/deep/nested.so', 'deeper than one segment\n')
    await copyDependencyClosure(packageRoot, join(root, 'closure'))
    assert.deepEqual(copied(join(root, 'closure')), [
      'dist/bundle/cli.js', 'extensions/native/keyboard-input.so', 'package.json'
    ])
    // Same package, a second allowlist: `**` spans zero or many directories and
    // `?` stays inside one segment.
    allowList(['native/**/*.so', 'icons/?.png'])
    fixture('native/zero.so', 'zero directories\n')
    fixture('native/one/two/deep.so', 'many directories\n')
    fixture('icons/a.png', 'one character\n')
    fixture('icons/ab.png', 'two characters\n')
    await copyDependencyClosure(packageRoot, join(root, 'globstar'))
    assert.deepEqual(copied(join(root, 'globstar')), [
      'icons/a.png', 'native/one/two/deep.so', 'native/zero.so', 'package.json'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('multi-platform prebuild directories keep only binaries matching the bundle target', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files: [
        'dist',
        'native/linux/prebuilds/**/*.node',
        'native/darwin/prebuilds/**/*.node',
        'native/win32/prebuilds/**/*.node'
      ]
    })
    for (const relative of [
      'dist/bundle/cli.js',
      'native/linux/prebuilds/linux-x64/linux-platform-x11.node',
      'native/linux/prebuilds/linux-arm64/linux-platform-x11.node',
      'native/darwin/prebuilds/darwin-arm64/darwin-platform.node',
      'native/win32/prebuilds/win32-x64/win32-platform.node'
    ]) {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, relative)
    }
    await copyDependencyClosure(packageRoot, join(root, 'linux-x64'), { platform: 'linux', arch: 'x86_64' })
    assert.deepEqual(
      listFiles(join(root, 'linux-x64', 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))).sort(),
      ['dist/bundle/cli.js', 'native/linux/prebuilds/linux-x64/linux-platform-x11.node', 'package.json']
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a6_f40_0 multi-platform prebuild directories keep only binaries matching the bundle target', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files: [
        'dist',
        'native/linux/prebuilds/**/*.node',
        'native/darwin/prebuilds/**/*.node',
        'native/win32/prebuilds/**/*.node'
      ]
    })
    for (const relative of [
      'dist/bundle/cli.js',
      'native/linux/prebuilds/linux-x64/native-A.node',
      'native/linux/prebuilds/linux-arm64/native-A.node',
      'native/darwin/prebuilds/darwin-arm64/darwin-platform.node',
      'native/win32/prebuilds/win32-x64/win32-platform.node'
    ]) {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, relative)
    }
    await copyDependencyClosure(packageRoot, join(root, 'linux-x64'), { platform: 'linux', arch: 'x86_64' })
    assert.deepEqual(
      listFiles(join(root, 'linux-x64', 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))).sort(),
      ['dist/bundle/cli.js', 'native/linux/prebuilds/linux-x64/native-A.node', 'package.json']
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a6_f40_2 multi-platform prebuild directories keep only binaries matching the bundle target', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files: [
        'dist',
        'native/linux/prebuilds/**/*.node',
        'native/darwin/prebuilds/**/*.node',
        'native/win32/prebuilds/**/*.node'
      ]
    })
    for (const relative of [
      'dist/bundle/cli.js',
      'native/linux/prebuilds/linux-x64/component-x.node',
      'native/linux/prebuilds/linux-arm64/component-x.node',
      'native/darwin/prebuilds/darwin-arm64/darwin-platform.node',
      'native/win32/prebuilds/win32-x64/win32-platform.node'
    ]) {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, relative)
    }
    await copyDependencyClosure(packageRoot, join(root, 'linux-x64'), { platform: 'linux', arch: 'x86_64' })
    assert.deepEqual(
      listFiles(join(root, 'linux-x64', 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))).sort(),
      ['dist/bundle/cli.js', 'native/linux/prebuilds/linux-x64/component-x.node', 'package.json']
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a6_f40_1 multi-platform prebuild directories keep only binaries matching the bundle target', async () => {
  const root = workspace()
  try {
    const packageRoot = join(root, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    writeJson(join(packageRoot, 'package.json'), {
      name: EMBEDDED_PI_PACKAGE,
      version: EMBEDDED_PI_VERSION,
      license: 'MIT',
      files: [
        'dist',
        'native/linux/prebuilds/**/*.node',
        'native/darwin/prebuilds/**/*.node',
        'native/win32/prebuilds/**/*.node'
      ]
    })
    for (const relative of [
      'dist/bundle/cli.js',
      'native/linux/prebuilds/linux-x64/module.node',
      'native/linux/prebuilds/linux-arm64/module.node',
      'native/darwin/prebuilds/darwin-arm64/darwin-platform.node',
      'native/win32/prebuilds/win32-x64/win32-platform.node'
    ]) {
      const absolute = join(packageRoot, ...relative.split('/'))
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, relative)
    }
    await copyDependencyClosure(packageRoot, join(root, 'linux-x64'), { platform: 'linux', arch: 'x86_64' })
    assert.deepEqual(
      listFiles(join(root, 'linux-x64', 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))).sort(),
      ['dist/bundle/cli.js', 'native/linux/prebuilds/linux-x64/module.node', 'package.json']
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('staging refuses a source whose bin.pi is not the packaged entry', async () => {
  const root = workspace()
  try {
    const source = makeFixtureSource(join(root, 'install'), {
      requestLog: join(root, 'requests.log'),
      bin: './dist/other-cli.js'
    })
    const destination = join(root, 'bundle')
    await assert.rejects(
      stageEmbeddedPi({
        source,
        destination,
        nodeExecutable: process.execPath,
        ...platformStagingOptions(),
        launchCheck: false
      }),
      /bin\.pi dist\/other-cli\.js does not match the packaged entry dist\/bundle\/cli\.js/
    )
    assert.equal(existsSync(destination), false)
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.staging-')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('staged bundle', () => {
  const root = workspace()
  const requestLog = join(root, 'requests.log')
  const destination = join(root, 'runtime', 'pi')
  let staged

  before(async () => {
    const source = makeFixtureSource(join(root, 'install'), { requestLog })
    staged = await stageEmbeddedPi({
      source,
      destination,
      nodeExecutable: process.execPath,
      ...platformStagingOptions()
    })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('writes a portable manifest with relative launcher, node and entry', () => {
    const manifest = JSON.parse(readFileSync(staged.manifestPath, 'utf8'))
    assert.equal(manifest.schema, 1)
    assert.equal(manifest.piVersion, EMBEDDED_PI_VERSION)
    assert.equal(manifest.platform, hostPlatform())
    assert.equal(manifest.arch, hostArch())
    assert.match(manifest.nodeVersion, /^v\d+\./)
    assert.equal(manifest.closureComplete, true)
    assert.equal(manifest.launcher, expectedLauncher().name)
    assert.equal(manifest.launchKind, expectedLauncher().kind)
    assert.equal(manifest.node, hostPlatform() === 'windows' ? 'node/node.exe' : 'node/node')
    assert.equal(manifest.entry, `node_modules/${EMBEDDED_PI_PACKAGE}/dist/bundle/cli.js`)
    for (const file of manifest.files) assertPortableRelativePath(file.path)
    assert.ok(!readFileSync(staged.manifestPath, 'utf8').includes(root), 'manifest must not embed machine paths')
    assert.deepEqual(manifest.optionalMissing, ['@mariozechner/clipboard'])
    assert.deepEqual(manifest.skippedPlatformPackages, ['@platform/foreign-seed'])
    assert.deepEqual(staged.skippedPlatformPackages, ['@platform/foreign-seed'])
    assert.equal(
      manifest.files.some((file) => file.path.includes('foreign-seed')),
      false,
      'a native package declared for another platform must not be packaged'
    )
    assert.ok(existsSync(staged.launcher))
    assert.ok(existsSync(staged.entry))
    assert.ok(existsSync(staged.node))
  })

  test('preserves both installed versions of one package name', () => {
    const packageRoot = join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    // Hoisted sibling and alpha's nested copy must both survive at the exact
    // places Node resolves them from.
    assert.ok(existsSync(join(packageRoot, 'node_modules/leaf/package.json')))
    assert.ok(existsSync(join(packageRoot, 'node_modules/alpha/node_modules/leaf/package.json')))
    assert.equal(
      JSON.parse(readFileSync(join(packageRoot, 'node_modules/leaf/package.json'), 'utf8')).version,
      '1.0.0'
    )
    assert.equal(
      JSON.parse(readFileSync(join(packageRoot, 'node_modules/alpha/node_modules/leaf/package.json'), 'utf8')).version,
      '2.0.0'
    )
    // Real runtime resolution, not path shape: each parent sees its own leaf.
    const requireStaged = createRequire(join(destination, 'package-boundary.cjs'))
    assert.deepEqual(requireStaged(join(packageRoot, 'dist/leaf-consumer.js')), { version: '1.0.0' })
    assert.deepEqual(requireStaged(join(packageRoot, 'node_modules/alpha/index.js')), { version: '2.0.0' })
  })

  test('cyclic dependencies terminate with one placement per install', () => {
    const packageRoot = join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'))
    assert.ok(existsSync(join(packageRoot, 'node_modules/alpha/package.json')))
    assert.ok(existsSync(join(packageRoot, 'node_modules/beta/package.json')))
    const manifest = JSON.parse(readFileSync(staged.manifestPath, 'utf8'))
    const paths = manifest.files.map((file) => file.path)
    assert.equal(new Set(paths).size, paths.length, 'no duplicate manifest entries')
    assert.equal(paths.filter((path) => path.endsWith('/node_modules/alpha/package.json')).length, 1)
    assert.equal(paths.filter((path) => path.endsWith('/node_modules/beta/package.json')).length, 1)
  })

  test('copies the dependency closure, licenses and native assets only', () => {
    const bundleFiles = readdirSync(join(destination, 'node_modules', '@earendil-works/pi-ai', 'dist'))
    assert.deepEqual(bundleFiles.sort(), ['index.js', 'native.wasm'])
    assert.ok(existsSync(join(destination, 'node_modules', '@earendil-works/pi-ai', 'LICENSE')))
    assert.ok(existsSync(join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'), 'npm-shrinkwrap.json')))
    assert.equal(existsSync(join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'), 'dist/client/private.js')), false)
    assert.equal(existsSync(join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'), 'test')), false)
    assert.equal(existsSync(join(destination, 'node_modules', ...EMBEDDED_PI_PACKAGE.split('/'), 'docs')), false)
    const notices = readFileSync(join(destination, 'THIRD_PARTY_NOTICES.md'), 'utf8')
    assert.match(notices, /@earendil-works\/pi-ai \| 1\.8\.0 \| MIT/)
    for (const state of ['auth.json', 'models.json', 'settings.json', 'sessions']) {
      assert.equal(existsSync(join(destination, state)), false, `bundle must not contain ${state}`)
    }
    assert.deepEqual(readdirSync(join(root, 'runtime')).filter((name) => name.includes('.staging-')), [])
  })

  test('verification sends only the documented get_state request', () => {
    const requests = readFileSync(requestLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(requests.length >= 1, 'the fixture entry must have received a request')
    assert.deepEqual([...new Set(requests.map((request) => request.type))], ['get_state'])
    for (const request of requests) assert.match(request.id, /^loom-embedded-pi-verify-/)
    assert.ok(!readFileSync(requestLog, 'utf8').includes('prompt'))
  })

  test('re-verifying the staged bundle succeeds and detects payload tampering', async () => {
    const verified = await verifyBundledPi({ root: destination })
    assert.equal(verified.piVersion, EMBEDDED_PI_VERSION)
    assert.deepEqual(verified.manifest.skippedPlatformPackages, ['@platform/foreign-seed'])
    const tampered = join(destination, 'node_modules', '@earendil-works/pi-ai', 'dist', 'index.js')
    const original = readFileSync(tampered)
    writeFileSync(tampered, 'module.exports = { tampered: true }\n')
    await assert.rejects(verifyBundledPi({ root: destination, launchCheck: false }), /hash mismatch|size mismatch/)
    writeFileSync(tampered, original)
    await verifyBundledPi({ root: destination, launchCheck: false })
  })

  test('undocumented files and unsafe manifest paths are rejected', async () => {
    const smuggled = join(destination, 'node_modules', '@earendil-works/pi-ai', 'dist', 'smuggled.js')
    writeFileSync(smuggled, '// not in manifest\n')
    await assert.rejects(verifyBundledPi({ root: destination, launchCheck: false }), /undocumented file/)
    rmSync(smuggled)

    const manifestPath = join(destination, 'pi-bundle.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const escaped = { ...manifest, entry: '../outside.js' }
    writeFileSync(manifestPath, `${JSON.stringify(escaped, null, 2)}\n`)
    await assert.rejects(verifyBundledPi({ root: destination, launchCheck: false }), /portable path|unsafe segment/)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await verifyBundledPi({ root: destination, launchCheck: false })
  })

  test('a bundle staged before platform filtering still verifies', async () => {
    const manifestPath = join(destination, 'pi-bundle.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const legacy = { ...manifest }
    delete legacy.skippedPlatformPackages
    writeFileSync(manifestPath, `${JSON.stringify(legacy, null, 2)}\n`)
    try {
      const verified = await verifyBundledPi({ root: destination, launchCheck: false })
      assert.equal(verified.manifest.skippedPlatformPackages, undefined)
    } finally {
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    }
    await verifyBundledPi({ root: destination, launchCheck: false })
  })

  test('a manifest that skips launcher, node or entry digests is rejected', async () => {
    const manifestPath = join(destination, 'pi-bundle.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    for (const key of ['launcher', 'node', 'entry']) {
      const withoutDigest = {
        ...manifest,
        files: manifest.files.filter((file) => file.path !== manifest[key])
      }
      writeFileSync(manifestPath, `${JSON.stringify(withoutDigest, null, 2)}\n`)
      await assert.rejects(
        verifyBundledPi({ root: destination, launchCheck: false }),
        /does not hash its (launcher|node|entry)/,
        `dropping the ${key} digest must fail verification`
      )
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await verifyBundledPi({ root: destination, launchCheck: false })
  })
})
