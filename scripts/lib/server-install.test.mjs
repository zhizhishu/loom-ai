import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { archiveServerPackage } from './server-archive.mjs'
import { makeRuntimeDirectoriesTraversable, makeWebUiWorldReadable } from './server-package-permissions.mjs'
import { installPreRenameProgramAliases } from './server-compat-programs.mjs'
import { hostServerTargetKey } from './sidecar-targets.mjs'

const repository = resolve(import.meta.dirname, '../..')
const windows = process.platform === 'win32'
const target = hostServerTargetKey()

test('Native installer verifies before switching, safely repeats, retains data, and configures PATH once', { timeout: 120_000 }, () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-installer-')))
  const account = join(fixture, 'account'), prefix = join(fixture, 'installation'), bin = join(account, '.local/bin')
  const payload = join(fixture, 'payload'), release = join(fixture, 'release')
  const version = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')).version
  const program = windows ? 'loom-server.exe' : 'loom-server'
  const data = join(account, '.rovai-server')
  // Preserve setuid/setgid/sticky bits so exact-mode assertions cannot hide them.
  const mode = path => statSync(path).mode & 0o7777
  mkdirSync(join(payload, 'web-ui'), { recursive: true }); mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'sentinel'), 'existing business data')
  writeFileSync(join(payload, 'web-ui/index.html'), 'first matching UI')
  mkdirSync(join(payload, 'skills/cli-operations'), { recursive: true })
  writeFileSync(join(payload, 'skills/cli-operations/SKILL.md'), '---\nname: cli-operations\ndescription: Fixture.\n---\n')
  writeFileSync(join(payload, 'package-info'), `schema=1\nversion=${version}\ntarget=${target}\n`)
  mkdirSync(join(payload, 'runtime/pi/node_modules/pi'), { recursive: true })
  writeFileSync(join(payload, 'runtime/pi/pi'), '#!/bin/sh\n')
  writeFileSync(join(payload, 'runtime/pi/node_modules/pi/index.js'), 'runtime\n')
  writeFileSync(join(payload, 'runtime/pi/node_modules/pi/key.json'), '{"private":true}\n')
  // On Unix the package/installer seam uses a tiny native-shell executable;
  // actual Rust/Core/data lifecycle is independently owned by server-entry.
  if (windows) copyFileSync(process.env.ROVAI_SERVER_BIN ?? join(repository, 'target/debug', program), join(payload, program))
  else { writeFileSync(join(payload, program), `#!/bin/sh\nprintf '%s\\n' 'loom-server ${version}'\n`); chmodSync(join(payload, program), 0o755) }
  const publicDirectories = [
    'web-ui',
    'skills',
    'skills/cli-operations',
    'runtime',
    'runtime/pi',
    'runtime/pi/node_modules',
    'runtime/pi/node_modules/pi'
  ]
  const publicFiles = [
    'package-info',
    'web-ui/index.html',
    'skills/cli-operations/SKILL.md',
    'runtime/pi/node_modules/pi/index.js'
  ]
  const executableFiles = [program, 'runtime/pi/pi']
  const privateKey = 'runtime/pi/node_modules/pi/key.json'
  // The package build normalizes these modes; reproduce them explicitly so an
  // installer regression is the only reason the installed modes can differ.
  const normalizePayloadModes = () => {
    if (windows) return
    chmodSync(payload, 0o755)
    for (const relative of publicDirectories) chmodSync(join(payload, relative), 0o755)
    for (const relative of publicFiles) chmodSync(join(payload, relative), 0o644)
    for (const relative of executableFiles) chmodSync(join(payload, relative), 0o755)
    chmodSync(join(payload, privateKey), 0o600)
  }
  const assertInstalledModes = revision => {
    for (const path of [prefix, join(prefix, 'revisions'), revision, bin, ...publicDirectories.map(relative => join(revision, relative))]) {
      assert.ok(statSync(path).isDirectory(), path)
      assert.equal(mode(path), 0o755, path)
    }
    for (const relative of publicFiles) {
      const path = join(revision, relative)
      assert.ok(statSync(path).isFile(), path)
      assert.equal(mode(path), 0o644, path)
    }
    for (const relative of executableFiles) {
      const path = join(revision, relative)
      assert.ok(statSync(path).isFile(), path)
      assert.equal(mode(path), 0o755, path)
    }
    const key = join(revision, privateKey)
    assert.ok(statSync(key).isFile(), key)
    assert.equal(mode(key), 0o600, key)
    // The installer's global 077 still owns its marker and the user profiles.
    assert.equal(mode(join(prefix, 'INSTALLER-V1')), 0o600, 'INSTALLER-V1')
    for (const name of ['.profile', '.bashrc', '.bash_profile', '.zshrc']) assert.equal(mode(join(account, name)), 0o600, name)
  }
  const install = () => windows
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', join(repository, 'scripts/install-server.ps1'), '-Version', version, '-FromDirectory', release, '-InstallDirectory', prefix, '-NoModifyPath'], { encoding: 'utf8' })
    : spawnSync('/bin/sh', [join(repository, 'scripts/install-server.sh'), '--version', version, '--from-dir', release, '--prefix', prefix, '--bin-dir', bin], { cwd: fixture, env: { ...process.env, HOME: account, ZDOTDIR: account, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, encoding: 'utf8' })
  const success = () => { const result = install(); assert.equal(result.status, 0, result.stdout + result.stderr) }
  try {
    normalizePayloadModes()
    const first = archiveServerPackage(payload, release, { version, target })
    success()
    const installed = join(prefix, 'current', program)
    assert.equal(execFileSync(installed, ['--version'], { encoding: 'utf8' }).trim(), `loom-server ${version}`)
    const initialLocation = realpathSync(installed)
    if (!windows) assertInstalledModes(join(prefix, 'revisions', first.digest))
    success()
    if (!windows) {
      assert.equal(realpathSync(installed), initialLocation)
      assert.equal(realpathSync(join(bin, program)), initialLocation)
      assertInstalledModes(join(prefix, 'revisions', first.digest))
      for (const name of ['.profile', '.bashrc', '.bash_profile', '.zshrc']) assert.equal(readFileSync(join(account, name), 'utf8').split('# loom-server PATH').length - 1, 1)
    }
    const valid = readFileSync(first.archive)
    writeFileSync(first.archive, Buffer.concat([valid, Buffer.from('corrupted')]))
    const corrupt = install(); assert.notEqual(corrupt.status, 0); assert.match(corrupt.stderr, /checksum mismatch/i)
    assert.equal(readFileSync(join(prefix, 'current/web-ui/index.html'), 'utf8'), 'first matching UI')
    rmSync(join(payload, 'skills/cli-operations/SKILL.md'))
    archiveServerPackage(payload, release, { version, target })
    const missingSkill = install(); assert.notEqual(missingSkill.status, 0); assert.match(missingSkill.stderr, /Incomplete package|bundled Skills mismatch/i)
    assert.equal(readFileSync(join(prefix, 'current/web-ui/index.html'), 'utf8'), 'first matching UI')
    writeFileSync(join(payload, 'skills/cli-operations/SKILL.md'), '---\nname: cli-operations\ndescription: Fixture.\n---\n')
    writeFileSync(join(payload, 'web-ui/index.html'), 'replacement matching UI')
    normalizePayloadModes()
    archiveServerPackage(payload, release, { version, target }); success()
    assert.equal(readFileSync(join(prefix, 'current/web-ui/index.html'), 'utf8'), 'replacement matching UI')
    if (!windows) assert.equal(readFileSync(join(initialLocation, '../web-ui/index.html'), 'utf8'), 'first matching UI')
    // Package coordinates are checked after checksum and before installation.
    writeFileSync(join(payload, 'package-info'), `schema=1\nversion=${version}\ntarget=wrong-platform\n`)
    archiveServerPackage(payload, release, { version, target })
    const mismatch = install(); assert.notEqual(mismatch.status, 0); assert.match(mismatch.stderr, /target mismatch|target, WebUI, or bundled Skills mismatch/i)
    assert.equal(readFileSync(join(prefix, 'current/web-ui/index.html'), 'utf8'), 'replacement matching UI')
    if (!windows) {
      // Even a correctly checksummed archive cannot install symlink members.
      const evil = join(fixture, 'evil'); mkdirSync(join(evil, 'rovai-server'), { recursive: true })
      symlinkSync(data, join(evil, 'rovai-server/escape'))
      execFileSync('tar', ['-czf', first.archive, '-C', evil, 'rovai-server'])
      writeFileSync(join(release, 'SHA256SUMS'), `${createHash('sha256').update(readFileSync(first.archive)).digest('hex')}  ${first.archive.split('/').at(-1)}\n`)
      const unsafe = install(); assert.notEqual(unsafe.status, 0); assert.match(unsafe.stderr, /links or special files/)
    }
    assert.equal(readFileSync(join(data, 'sentinel'), 'utf8'), 'existing business data')
    assert.deepEqual(readdirSync(data), ['sentinel'])
    assert.equal(existsSync(join(account, '.rovai')), false)
  } finally { rmSync(fixture, { recursive: true, force: true }) }
})

// The packaged WebUI must be readable by an unprivileged runtime identity (the
// container runs as uid 10001). `scripts/build-server.mjs` copies a Vite build
// out of a `mkdtempSync` directory -- 0700/0600 -- so a package that keeps the
// build mode boots from the checkout yet is unreadable inside the image.
// POSIX modes do not exist on Windows; this is a Unix packaging property.
test('Packaged WebUI is normalized to world-readable modes for the runtime identity', { skip: windows && 'POSIX permission bits are not observable on Windows' }, () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-webui-mode-')))
  const mode = path => statSync(path).mode & 0o7777
  try {
    // Reproduce the packaging input: the private Vite `mkdtempSync` build tree.
    const build = join(fixture, 'build')
    mkdirSync(join(build, 'assets/nested'), { recursive: true })
    writeFileSync(join(build, 'index.html'), '<!doctype html><title>Packaged UI</title>')
    writeFileSync(join(build, 'assets/app.js'), 'console.log("packaged")\n')
    for (const directory of [build, join(build, 'assets'), join(build, 'assets/nested')]) chmodSync(directory, 0o700)
    for (const file of ['index.html', 'assets/app.js']) chmodSync(join(build, file), 0o600)
    const destination = join(fixture, 'server')
    cpSync(build, join(destination, 'web-ui'), { recursive: true })
    // cpSync's source-mode preservation is not contractual across Node versions,
    // so pin the copy to what the Vite mkdtemp build tree actually is.
    for (const relative of ['web-ui', 'web-ui/assets', 'web-ui/assets/nested']) chmodSync(join(destination, relative), 0o700)
    for (const relative of ['web-ui/index.html', 'web-ui/assets/app.js']) chmodSync(join(destination, relative), 0o600)
    assert.equal(mode(join(destination, 'web-ui')), 0o700, 'the fixture must start exactly as the Vite mkdtemp leaves it')
    makeWebUiWorldReadable(join(destination, 'web-ui'))
    const directories = ['web-ui', 'web-ui/assets', 'web-ui/assets/nested']
    for (const relative of directories) assert.equal(mode(join(destination, relative)), 0o755, relative)
    for (const relative of ['web-ui/index.html', 'web-ui/assets/app.js']) assert.equal(mode(join(destination, relative)), 0o644, relative)
    // Stated as an ownership-independent permission predicate: any identity may
    // traverse every directory and read every file. This is what uid 10001 needs.
    for (const relative of directories) assert.equal(mode(join(destination, relative)) & 0o005, 0o005, `${relative} is not world-traversable`)
    for (const relative of ['web-ui/index.html', 'web-ui/assets/app.js']) assert.equal(mode(join(destination, relative)) & 0o004, 0o004, `${relative} is not world-readable`)
    // Normalization is idempotent, so a repeated package never widens further.
    makeWebUiWorldReadable(join(destination, 'web-ui'))
    for (const relative of [...directories, 'web-ui/index.html', 'web-ui/assets/app.js']) assert.ok([0o755, 0o644].includes(mode(join(destination, relative))), relative)
  } finally { rmSync(fixture, { recursive: true, force: true }) }
})

// Embedded runtime trees mix executables and data files. Their directories are
// package structure and must stay traversable by the unprivileged container
// identity, while file executable bits must not be flattened away.
test('Packaged runtime directories are traversable without changing file modes', { skip: windows && 'POSIX permission bits are not observable on Windows' }, () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'loom-runtime-mode-')))
  const mode = path => statSync(path).mode & 0o7777
  try {
    const runtime = join(fixture, 'runtime/pi/node_modules/pi')
    mkdirSync(runtime, { recursive: true })
    writeFileSync(join(fixture, 'runtime/pi/pi'), '#!/bin/sh\n')
    writeFileSync(join(runtime, 'index.js'), 'runtime\n')
    chmodSync(join(fixture, 'runtime'), 0o700)
    chmodSync(join(fixture, 'runtime/pi'), 0o700)
    chmodSync(join(fixture, 'runtime/pi/node_modules'), 0o700)
    chmodSync(runtime, 0o700)
    chmodSync(join(fixture, 'runtime/pi/pi'), 0o755)
    chmodSync(join(runtime, 'index.js'), 0o600)
    makeRuntimeDirectoriesTraversable(join(fixture, 'runtime'))
    for (const path of [fixture + '/runtime', fixture + '/runtime/pi', fixture + '/runtime/pi/node_modules', runtime]) {
      assert.equal(mode(path), 0o755, path)
    }
    assert.equal(mode(join(fixture, 'runtime/pi/pi')), 0o755)
    assert.equal(mode(join(runtime, 'index.js')), 0o600)
  } finally { rmSync(fixture, { recursive: true, force: true }) }
})

// The fixture above proves the helper. This proves `scripts/build-server.mjs`
// actually calls it: run it against a staged package with `ROVAI_WEB_UI` set.
// The installed-package copy seam is covered by the Native installer test above.
const stagedWebUi = process.env.ROVAI_WEB_UI
test('Staged package WebUI stays traversable and readable for other users', { skip: windows
  ? 'POSIX permission bits are not observable on Windows'
  : !stagedWebUi && 'ROVAI_WEB_UI is not set; run after scripts/build-server.mjs to assert real package output' }, () => {
  assert.ok(existsSync(stagedWebUi), `ROVAI_WEB_UI does not exist: ${stagedWebUi}`)
  assert.ok(statSync(stagedWebUi).isDirectory(), `ROVAI_WEB_UI is not a directory: ${stagedWebUi}`)
  const mode = path => statSync(path).mode & 0o7777
  const directories = [], files = []
  const walk = directory => {
    directories.push(directory)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = join(directory, entry.name)
      if (entry.isDirectory()) walk(child)
      else if (entry.isFile()) files.push(child)
    }
  }
  walk(stagedWebUi)
  assert.ok(files.length > 0, 'the staged WebUI must contain files')
  for (const directory of directories) assert.equal(mode(directory) & 0o005, 0o005, `${directory} is not traversable by other users`)
  for (const file of files) assert.equal(mode(file) & 0o004, 0o004, `${file} is not readable by other users`)
})

test('Server package keeps executable pre-rename compatibility entry points', { skip: windows && 'Unix wrapper behavior is POSIX-specific; Windows uses copied PE files' }, () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-compat-')))
  try {
    for (const [name, text] of [
      ['loom-server', 'loom-server 9.9.9'],
      ['loom-host', 'loom-host 9.9.9'],
      ['loom', 'rovai 9.9.9 contract-v46 ipc-v3']
    ]) {
      writeFileSync(join(fixture, name), `#!/bin/sh\nprintf '%s\\n' '${text}'\n`)
      chmodSync(join(fixture, name), 0o755)
    }
    installPreRenameProgramAliases(fixture, { platform: 'linux', executableSuffix: '' })
    assert.equal(execFileSync(join(fixture, 'rovai-server'), ['--version'], { encoding: 'utf8' }).trim(), 'rovai-server 9.9.9')
    assert.equal(execFileSync(join(fixture, 'rovai-host'), ['--version'], { encoding: 'utf8' }).trim(), 'rovai-host 9.9.9')
    assert.equal(execFileSync(join(fixture, 'rovai'), ['--version'], { encoding: 'utf8' }).trim(), 'rovai 9.9.9 contract-v46 ipc-v3')
    for (const name of ['rovai-server', 'rovai-host', 'rovai']) assert.equal(statSync(join(fixture, name)).mode & 0o111, 0o111, name)
  } finally { rmSync(fixture, { recursive: true, force: true }) }
})
