import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

import { stageCospanRuntime } from './server-cospan-runtime.mjs'

const repository = resolve(import.meta.dirname, '../..')
const read = path => readFileSync(join(repository, path), 'utf8')

test('linux personal workflow ships one linux x64 artifact and verifies the delivered archive', () => {
  const workflow = read('.github/workflows/loom-v2-e3-linux.yml')
  assert.match(workflow, /node scripts\/build-server\.mjs --target-key linux-x64 --debug/)
  assert.match(workflow, /scripts\/runtime\/pi-source\/package\.json scripts\/runtime\/pi-source\/package-lock\.json/)
  assert.match(workflow, /package-computer-runtime-linux\.mjs/)
  assert.match(workflow, /package-linux-personal\.mjs/)
  assert.match(workflow, /loom-personal-preview-linux-\$\{\{ env\.LOOM_SOURCE_COMMIT \}\}/)
  assert.match(workflow, /cmp out\/linux-personal\/loom-personal-linux-x64\.tar\.gz out\/linux-personal-download\/loom-personal-linux-x64\.tar\.gz/)
  assert.match(workflow, /repository: ZiChuanLan\/pi-purge/)
  assert.match(workflow, /ref: d0196ccfd773b0ed342bd2f25372aff65f1a4a53/)
  assert.match(workflow, /983a3c3cc3011928a33805d84414060729fd2aa81822bc7ba94008943a65d71d/)
  assert.match(workflow, /--pi-purge-file reference\/pi-purge-current\/extensions\/pi-purge\.ts/)
  assert.match(workflow, /LOOM_COMPUTER_AGENT_PI_MCP='1'/)
})

test('linux personal launcher starts server with isolated runtime and five computer defaults', () => {
  const manager = read('scripts/manage-loom-personal.sh')
  for (const snippet of [
    'ROVAI_EMBEDDED_PI_ROOT="$root/runtime/pi"',
    'LOOM_COMPUTER_PYTHON="$computer/python"',
    'LOOM_COMPUTER_HELPER="$computer/host_desktop.py"',
    'LOOM_COMPUTER_AGENT_PYTHON="$computer/python"',
    'LOOM_COMPUTER_AGENT_BRIDGE="$computer/mcp_bridge.py"',
    "LOOM_COMPUTER_AGENT_PI_MCP='1'",
    '--data-dir "$data" --listen "127.0.0.1:$listen_port"'
  ]) assert.ok(manager.includes(snippet), snippet)
  assert.doesNotMatch(manager, /migration|Purge/i)
  for (const script of ['scripts/manage-loom-personal.sh', 'scripts/start-loom-personal.sh', 'scripts/install-loom-personal.sh']) {
    const result = spawnSync('sh', ['-n', join(repository, script)], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
})

test('linux computer runtime packages helper bridge and pinned Pillow wheel selection', () => {
  const packager = read('scripts/package-computer-runtime-linux.mjs')
  assert.match(packager, /LINUX_PILLOW_VERSION = '12\.3\.0'/)
  assert.match(packager, /host_desktop\.py/)
  assert.match(packager, /mcp_bridge\.py/)
  assert.match(packager, /manylinux_2_28_x86_64/)
  assert.match(packager, /pillow==\$\{LINUX_PILLOW_VERSION\}/)
})

test('Linux candidate stages the vendored cospan runtime and license', t => {
  const destination = mkdtempSync(join(tmpdir(), 'loom-cospan-package-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  stageCospanRuntime(repository, destination)
  for (const member of ['bin/cospan.mjs', 'src/native-stdio.mjs', 'src/cli.mjs', 'package.json', 'LICENSE']) {
    assert.deepEqual(readFileSync(join(destination, 'runtime/cospan', member)), readFileSync(join(repository, 'third-party/cospan', member)))
  }
  assert.match(read('scripts/build-server.mjs'), /target\.platform === 'linux'\) stageCospanRuntime/)
  assert.match(read('scripts/package-linux-personal.mjs'), /'runtime\/cospan\/src\/native-stdio\.mjs'/)
})

test('linux package manifest requires web frontend, Pi and computer runtime', () => {
  const packager = read('scripts/package-linux-personal.mjs')
  for (const snippet of ['web-ui/index.html', 'runtime/pi/pi-bundle.json', 'runtime/computer/computer-bundle.json', "target: 'linux-x64'", 'runtime/extensions/pi-purge/upstream/extensions/pi-purge.ts', 'runtime/office/linux-x64/office-bundle.json', 'runtime/office/linux-x64/libreoffice/program/soffice', 'runtime/office/linux-x64/poppler/bin/pdftoppm', 'makeRuntimeDirectoriesTraversable', '983a3c3cc3011928a33805d84414060729fd2aa81822bc7ba94008943a65d71d']) assert.ok(packager.includes(snippet), snippet)
})

// --- installation-time runtime selection (light edition) -------------------
// Every packaged runtime is still copied; --runtimes only decides the
// LOOM_ENABLED_RUNTIMES list the launcher exports at start.
const manager = join(repository, 'scripts/manage-loom-personal.sh')
const canonicalAll = ['codex-cli', 'pi', 'deepseek-harness', 'claude-code-cli']

function makeFakePackage(root, commit = 'a'.repeat(40)) {
  const dir = join(root, 'package')
  const write = (path, body, executable = false) => {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), body)
    if (executable) chmodSync(join(dir, path), 0o755)
  }
  for (const name of ['loom-server', 'loom-host', 'loom']) write(name, '#!/bin/sh\necho fake\n', true)
  write('web-ui/index.html', '<html></html>')
  write('skills/cli-operations/SKILL.md', '# skill')
  write('package-info', 'target=linux-x64\n')
  write('candidate-manifest.json', JSON.stringify({ target: 'linux-x64', commit }))
  write('runtime/pi/pi-bundle.json', '{}')
  write('runtime/pi/pi', '#!/bin/sh\n', true)
  write('runtime/pi/node/node', '#!/bin/sh\n', true)
  // verify_package enumerates the packaged DSH runtime too, so the fixture must
  // carry it (and the dsh.cmd the packager ships) or no install path can run.
  write('runtime/dsh/dsh-runtime-bundle.json', '{}')
  write('runtime/dsh/dsh', '#!/bin/sh\n', true)
  write('runtime/dsh/dsh.cmd', '@echo off\n')
  write('runtime/dsh/node/node', '#!/bin/sh\n', true)
  write('runtime/computer/computer-bundle.json', '{}')
  write('runtime/computer/python', '#!/bin/sh\n', true)
  write('runtime/computer/host_desktop.py', 'x')
  write('runtime/computer/mcp_bridge.py', 'x')
  return dir
}

// A server stand-in that reports the environment the launcher exported. The
// Claude opt-in is printed as "unset" when the variable is absent, so a test can
// tell "not set" from "set to an empty/other value".
const reportingServer = '#!/bin/sh\nprintf "ENABLED=%s\\n" "${LOOM_ENABLED_RUNTIMES-unset}"\n' +
  'printf "CLAUDE=%s\\n" "${LOOM_CLAUDE_RUNTIME_ENABLED-unset}"\n'
function recordEnabledRuntimes(packageDir) {
  const server = join(packageDir, 'loom-server')
  writeFileSync(server, reportingServer)
  chmodSync(server, 0o755)
}
// Same stand-in, but installed into the active release (what Start executes).
function recordInstalledServer(release) {
  const server = join(release, 'loom-server')
  chmodSync(server, 0o644)
  writeFileSync(server, reportingServer)
  chmodSync(server, 0o755)
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'loom-linux-runtimes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return {
    root,
    pkg: makeFakePackage(root),
    install: join(root, 'programs'),
    data: join(root, 'personal data'),
    savedFile: join(root, 'programs', '.loom-runtimes')
  }
}

function manage(f, args, options = {}) {
  const result = spawnSync('sh', [manager, ...args, '--install-dir', f.install], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: f.root }, ...options
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result
}

// Same launcher, but the caller expects a refusal: the Windows manager fails
// fast on an unknown runtime, so Linux must not exit 0 here either.
function manageFails(f, args, options = {}) {
  return spawnSync('sh', [manager, ...args, '--install-dir', f.install], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: f.root }, ...options
  })
}

const savedRuntimes = f => readFileSync(f.savedFile, 'utf8').trim()

test('--runtimes accepts short names and canonical adapter ids in any order', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'claude,pi'])
  // Canonical AdapterKind order, not the order the owner typed.
  assert.equal(savedRuntimes(f), 'pi,claude-code-cli')
  assert.match(manage(f, ['status']).stdout, /^runtimes=pi,claude-code-cli$/m)
  rmSync(f.install, { recursive: true, force: true })

  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi,dsh,deepseek-harness,pi'])
  assert.equal(savedRuntimes(f), 'pi,deepseek-harness')
  rmSync(f.install, { recursive: true, force: true })

  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes=codex-cli,claude-code-cli'])
  assert.equal(savedRuntimes(f), 'codex-cli,claude-code-cli')
  rmSync(f.install, { recursive: true, force: true })

  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'deepseek-harness'])
  assert.equal(savedRuntimes(f), 'deepseek-harness')
})

test('--runtimes is case-insensitive and accepts semicolons and spaces', t => {
  const f = fixture(t)
  // Windows splits on [,;\s]+ and lowercases every token; Linux must do the
  // same so the same command line means the same installation on both.
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'PI; Claude'])
  assert.equal(savedRuntimes(f), 'pi,claude-code-cli')
  rmSync(f.install, { recursive: true, force: true })

  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'Claude;DSH  CODEX'])
  // Still the canonical lowercase comma list, never the owner's spelling.
  assert.equal(savedRuntimes(f), 'codex-cli,deepseek-harness,claude-code-cli')
  rmSync(f.install, { recursive: true, force: true })

  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', ' DeepSeek-Harness\tPi '])
  assert.equal(savedRuntimes(f), 'pi,deepseek-harness')
})

test('a non-interactive install without --runtimes selects all four and never blocks', t => {
  const f = fixture(t)
  // stdin is not a TTY: the prompt must be skipped instead of hanging in CI.
  const result = manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data], {
    input: '', stdio: ['pipe', 'pipe', 'pipe']
  })
  assert.equal(savedRuntimes(f), canonicalAll.join(','))
  assert.match(result.stdout, new RegExp(`Enabled runtimes: ${canonicalAll.join(',')}`))
  assert.doesNotMatch(result.stdout + result.stderr, /Light edition: choose/)
  // An explicitly empty selection means "not chosen yet", exactly like an
  // omitted flag: it keeps the all-four default instead of installing nothing.
  rmSync(f.install, { recursive: true, force: true })
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', ''])
  assert.equal(savedRuntimes(f), canonicalAll.join(','))
})

test('an unknown runtime is refused instead of silently narrowing', t => {
  const f = fixture(t)
  // Windows throws "Unknown LOOM runtime: turbo"; Linux must fail the same way
  // for an explicit --runtimes instead of dropping the typo and defaulting.
  const install = manageFails(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi,turbo'])
  assert.notEqual(install.status, 0, 'an explicit unknown runtime must not install successfully')
  assert.match(install.stderr, /Unknown LOOM runtime: turbo/)
  // Nothing is installed, so no runtime list was recorded.
  assert.equal(existsSync(f.savedFile), false)

  // A partial selection must not be quietly widened to all four either.
  const allBogus = manageFails(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'bogus,nope'])
  assert.notEqual(allBogus.status, 0)
  assert.match(allBogus.stderr, /Unknown LOOM runtime: bogus,nope/)
  assert.equal(existsSync(f.savedFile), false)

  // The same applies to start and portable, so a restart cannot change the set.
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  const start = manageFails(f, ['start', '--runtimes', 'pi,turbo'])
  assert.notEqual(start.status, 0)
  assert.match(start.stderr, /Unknown LOOM runtime: turbo/)
  assert.equal(savedRuntimes(f), 'pi', 'a refused start must not rewrite the saved selection')
  const portable = manageFails(f, ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-x'), '--runtimes', 'turbo'])
  assert.notEqual(portable.status, 0)
  assert.match(portable.stderr, /Unknown LOOM runtime: turbo/)
})

test('a saved selection with an unknown runtime fails closed, not back to all four', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  // Simulate a damaged or hand-edited state file from another manager.
  writeFileSync(f.savedFile, 'pi,turbo\n')
  const start = manageFails(f, ['start'])
  assert.notEqual(start.status, 0, 'a corrupt saved selection must not start LOOM with a different set')
  assert.match(start.stderr, /runtime selection in .*\.loom-runtimes is not usable: turbo/)
  // status reports the damage instead of pretending the default applies.
  const status = manageFails(f, ['status'])
  assert.notEqual(status.status, 0)
  assert.match(status.stderr, /is not usable: turbo/)
  // An upgrade must not silently overwrite the damaged file with all four.
  const upgrade = manageFails(f, ['install', '--package-dir', f.pkg])
  assert.notEqual(upgrade.status, 0)
  assert.match(upgrade.stderr, /is not usable: turbo/)
  assert.equal(savedRuntimes(f), 'pi,turbo')
  // An explicit --runtimes still lets the owner repair the installation.
  manage(f, ['install', '--package-dir', f.pkg, '--runtimes', 'pi,claude'])
  assert.equal(savedRuntimes(f), 'pi,claude-code-cli')
  assert.match(manage(f, ['status']).stdout, /^runtimes=pi,claude-code-cli$/m)
})

test('an upgrade keeps the saved selection unless --runtimes overrides it', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'dsh,claude'])
  assert.equal(savedRuntimes(f), 'deepseek-harness,claude-code-cli')
  manage(f, ['install', '--package-dir', f.pkg], { input: '' })
  assert.equal(savedRuntimes(f), 'deepseek-harness,claude-code-cli')
  manage(f, ['install', '--package-dir', f.pkg, '--runtimes', 'codex'])
  assert.equal(savedRuntimes(f), 'codex-cli')
  assert.match(manage(f, ['status']).stdout, /^runtimes=codex-cli$/m)
})

test('start and portable export LOOM_ENABLED_RUNTIMES from the saved selection', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi,claude'])
  recordEnabledRuntimes(f.pkg)
  const release = join(f.install, 'versions', 'a'.repeat(40))
  recordInstalledServer(release)
  // start reuses the saved install-time choice.
  assert.match(manage(f, ['start', '--port', '64999']).stdout, /^ENABLED=pi,claude-code-cli$/m)
  // an explicit --runtimes on start replaces it and is persisted.
  assert.match(manage(f, ['start', '--runtimes', 'codex']).stdout, /^ENABLED=codex-cli$/m)
  assert.equal(savedRuntimes(f), 'codex-cli')
  // portable has no saved state: default all four unless --runtimes is given.
  assert.match(manage(f, ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-a')]).stdout,
    /^ENABLED=codex-cli,pi,deepseek-harness,claude-code-cli$/m)
  assert.match(manage(f, ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-b'), '--runtimes', 'pi']).stdout,
    /^ENABLED=pi$/m)
  // A typo on start/portable is refused like on install, never exported widened.
  for (const args of [['start', '--runtimes', 'pi,turbo'],
    ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-c'), '--runtimes', 'turbo']]) {
    const refused = manageFails(f, args)
    assert.notEqual(refused.status, 0, args.join(' '))
    assert.match(refused.stderr, /Unknown LOOM runtime: turbo/, args.join(' '))
  }
  assert.equal(savedRuntimes(f), 'codex-cli')
})

test('the interactive prompt validates the typed answer like --runtimes', { skip: !existsSync('/usr/bin/script') }, t => {
  const f = fixture(t)
  // `script` hands the installer a real tty on stdin, so the first-install
  // prompt runs. The answer uses a semicolon and numeric menu indices. The
  // launcher command is single-quoted because the fixture data directory
  // contains a space that script(1) would otherwise split on.
  const quoted = value => `'${String(value).replaceAll("'", `'\\''`)}'`
  const interact = (answer, install) => spawnSync('sh', ['-c',
    `printf '%s\\n' ${quoted(answer)} | script -qec ${quoted(
      `sh ${quoted(manager)} install --package-dir ${quoted(f.pkg)} --data-dir ${quoted(f.data)} --install-dir ${quoted(install)}`)} /dev/null`],
  { encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: f.root } })

  const picked = interact('2;4', join(f.root, 'prompt-picked'))
  assert.equal(picked.status, 0, picked.stderr || picked.stdout)
  assert.equal(readFileSync(join(f.root, 'prompt-picked', '.loom-runtimes'), 'utf8').trim(), 'pi,claude-code-cli')

  // Pressing Enter keeps the all-four default.
  const blank = interact('', join(f.root, 'prompt-empty'))
  assert.equal(blank.status, 0, blank.stderr || blank.stdout)
  assert.equal(readFileSync(join(f.root, 'prompt-empty', '.loom-runtimes'), 'utf8').trim(), canonicalAll.join(','))

  // An unknown typed token fails fast instead of being dropped from the answer.
  const bad = interact('2,turbo', join(f.root, 'prompt-bad'))
  assert.notEqual(bad.status, 0)
  assert.match(bad.stdout + bad.stderr, /Unknown LOOM runtime: turbo/)
  assert.equal(existsSync(join(f.root, 'prompt-bad', '.loom-runtimes')), false)
})

test('installing a runtime subset still copies the whole package', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  const release = join(f.install, 'versions', 'a'.repeat(40))
  // "Not selected" never means "not installed": every runtime file is copied.
  for (const path of ['runtime/pi/pi-bundle.json', 'runtime/pi/pi', 'runtime/pi/node/node',
    'runtime/computer/computer-bundle.json', 'runtime/computer/python', 'web-ui/index.html']) {
    assert.ok(existsSync(join(release, path)), path)
  }
})

// --- Claude opt-in derived from the effective runtime selection -------------
// Selecting claude-code-cli must make the Server process inherit
// LOOM_CLAUDE_RUNTIME_ENABLED=1; a selection without it must leave the variable
// absent even when the launching shell exported it. Nothing may be written to a
// file for this: the flag is derived on every launch.
const claudeLine = output => (output.match(/^CLAUDE=(.*)$/m) || [, '<missing>'])[1]

function startOutput(f, extra = [], options = {}) {
  return manage(f, ['start', '--port', '64997', ...extra], options)
}

test('a selection with claude opts the Server in, a selection without it does not', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'claude,pi'])
  assert.equal(savedRuntimes(f), 'pi,claude-code-cli')
  recordInstalledServer(join(f.install, 'versions', 'a'.repeat(40)))
  const withClaude = startOutput(f)
  assert.equal(claudeLine(withClaude.stdout), '1')
  assert.match(withClaude.stdout, /^Claude runtime: 1$/m)
  // The flag is derived, never persisted.
  assert.equal(existsSync(join(f.install, '.loom-claude-runtime')), false)
  assert.doesNotMatch(readFileSync(join(f.install, '.loom-runtimes'), 'utf8'), /CLAUDE_RUNTIME_ENABLED/)

  // Dropping Claude from the selection drops the opt-in on the next start.
  manage(f, ['start', '--runtimes', 'pi'])
  assert.equal(savedRuntimes(f), 'pi')
  assert.equal(claudeLine(startOutput(f).stdout), 'unset')
  assert.match(startOutput(f).stdout, /^Claude runtime: off$/m)
})

test('a launch without claude does not inherit LOOM_CLAUDE_RUNTIME_ENABLED from its shell', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'codex'])
  recordInstalledServer(join(f.install, 'versions', 'a'.repeat(40)))
  // The owner's shell (or a previous manual smoke) exported the opt-in: a
  // non-Claude launch must clear it instead of leaking Claude into the Server.
  const leaked = startOutput(f, [], { env: { ...process.env, HOME: f.root, LOOM_CLAUDE_RUNTIME_ENABLED: '1' } })
  assert.equal(claudeLine(leaked.stdout), 'unset')
  // Portable follows the same rule: default all four includes Claude, an
  // explicit non-Claude selection clears an inherited value. Portable runs the
  // Server straight out of the package directory, not an installed release.
  recordEnabledRuntimes(f.pkg)
  const portableDefault = manage(f, ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-claude')],
    { env: { ...process.env, HOME: f.root, LOOM_CLAUDE_RUNTIME_ENABLED: '0' } })
  assert.equal(claudeLine(portableDefault.stdout), '1')
  const portablePi = manage(f, ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-pi'), '--runtimes', 'pi'],
    { env: { ...process.env, HOME: f.root, LOOM_CLAUDE_RUNTIME_ENABLED: '1' } })
  assert.equal(claudeLine(portablePi.stdout), 'unset')
  assert.match(portablePi.stdout, /^ENABLED=pi$/m)
})

test('an upgrade keeps a previously selected Claude opt-in', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'dsh,claude'])
  // Upgrading to the same commit without --runtimes keeps the saved selection,
  // so the next start is still opted in.
  manage(f, ['install', '--package-dir', f.pkg])
  assert.equal(savedRuntimes(f), 'deepseek-harness,claude-code-cli')
  recordInstalledServer(join(f.install, 'versions', 'a'.repeat(40)))
  assert.equal(claudeLine(startOutput(f).stdout), '1')
  // Upgrading with an explicit non-Claude selection removes the opt-in, and a
  // later upgrade with no flag must not resurrect it.
  manage(f, ['install', '--package-dir', f.pkg, '--runtimes', 'dsh'])
  manage(f, ['install', '--package-dir', f.pkg])
  assert.equal(savedRuntimes(f), 'deepseek-harness')
  recordInstalledServer(join(f.install, 'versions', 'a'.repeat(40)))
  assert.equal(claudeLine(startOutput(f).stdout), 'unset')
})

// --- program names across the LOOM rename ----------------------------------
// A package being installed or run portable is a *new* package and must ship the
// current loom* program names. An already installed version being started or
// rolled back to may predate the rename, so its servers/host/CLI are resolved
// against the files it really ships: loom* first, rovai* as the compatible
// second spelling. Only executable names are involved; the state files, their
// schema and the data directory are unchanged by this.
const legacyProgramNames = { 'loom-server': 'rovai-server', 'loom-host': 'rovai-host', loom: 'rovai' }

// Rewrite one fake package in place to the pre-rename program spelling.
function renameProgramsToLegacy(packageDir) {
  for (const [current, legacy] of Object.entries(legacyProgramNames)) {
    const source = join(packageDir, current)
    if (!existsSync(source)) continue
    writeFileSync(join(packageDir, legacy), readFileSync(source))
    chmodSync(join(packageDir, legacy), 0o755)
    rmSync(source)
  }
}

// A reporting Server stand-in written under whichever name the release ships.
function recordInstalledServerUnder(release, name) {
  const server = join(release, name)
  writeFileSync(server, reportingServer)
  chmodSync(server, 0o755)
  return server
}

test('install and portable still require the current loom* program names', t => {
  const f = fixture(t)
  renameProgramsToLegacy(f.pkg)
  // A legacy package is still a valid *installed* version, but it can never
  // become a new installation or a portable run: that would let a package built
  // before the rename enter the current install line.
  const install = manageFails(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data])
  assert.notEqual(install.status, 0)
  assert.match(install.stderr, /missing executable loom-server/)
  assert.equal(existsSync(join(f.install, '.loom-current')), false)
  const portable = manageFails(f, ['portable', '--package-dir', f.pkg, '--data-dir', join(f.root, 'portable-legacy')])
  assert.notEqual(portable.status, 0)
  assert.match(portable.stderr, /missing executable loom-server/)
})

test('an installed pre-rename version still starts by its own program names', t => {
  const f = fixture(t)
  // A current install first, so the state files are written by the same manager.
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  const release = join(f.install, 'versions', 'a'.repeat(40))
  renameProgramsToLegacy(release)
  // Only the legacy Server exists now, and it reports the environment it got, so
  // a successful start proves the launcher executed the version's own spelling.
  recordInstalledServerUnder(release, 'rovai-server')
  const started = manage(f, ['start', '--port', '64995'])
  assert.match(started.stdout, /^ENABLED=pi$/m)
  // The state files and their schema are untouched by program-name resolution.
  assert.equal(readFileSync(join(f.install, '.loom-current'), 'utf8').trim(), 'a'.repeat(40))
  // The shell stores a physical POSIX path, including when these fixtures run under Git Bash.
  const canonicalData = spawnSync('sh', ['-c', 'CDPATH= cd -- "$1" && pwd -P', 'sh', f.data], {
    encoding: 'utf8', timeout: 60000
  })
  assert.equal(canonicalData.status, 0, canonicalData.stderr || canonicalData.stdout)
  assert.equal(readFileSync(join(f.install, '.loom-data-dir'), 'utf8').trim(), canonicalData.stdout.trim())
  assert.equal(savedRuntimes(f), 'pi')
  assert.match(manage(f, ['status']).stdout, /^current=a{40}$/m)
})

test('an installed version is preferred by its loom* names when it ships both', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  const release = join(f.install, 'versions', 'a'.repeat(40))
  // Both spellings present: loom-server wins, exactly like the Windows manager.
  writeFileSync(join(release, 'rovai-server'), '#!/bin/sh\nprintf "SPELLING=legacy\\n"\n')
  chmodSync(join(release, 'rovai-server'), 0o755)
  recordInstalledServerUnder(release, 'loom-server')
  assert.match(manage(f, ['start', '--port', '64994']).stdout, /^ENABLED=pi$/m)
  assert.doesNotMatch(manage(f, ['start', '--port', '64993']).stdout, /SPELLING=legacy/)
})

test('start and rollback refuse an installed version that ships neither spelling', t => {
  const f = fixture(t)
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  const release = join(f.install, 'versions', 'a'.repeat(40))
  // A half-copied version is a broken package, not an acceptable fallback.
  rmSync(join(release, 'loom-host'))
  const start = manageFails(f, ['start'])
  assert.notEqual(start.status, 0)
  assert.match(start.stderr, /missing executable loom-host \(also accepts the pre-rename name\)/)
  const rollback = manageFails(f, ['rollback'])
  assert.notEqual(rollback.status, 0)
  assert.equal(readFileSync(join(f.install, '.loom-current'), 'utf8').trim(), 'a'.repeat(40))
})

test('rollback switches onto a pre-rename installed version without touching the state', t => {
  const f = fixture(t)
  // Install the current package, then a second version whose programs keep the
  // current names and is the only candidate previous release.
  manage(f, ['install', '--package-dir', f.pkg, '--data-dir', f.data, '--runtimes', 'pi'])
  const current = 'a'.repeat(40), previous = 'b'.repeat(40)
  const previousPackage = makeFakePackage(join(f.root, 'previous'), previous)
  manage(f, ['install', '--package-dir', previousPackage, '--runtimes', 'pi'])
  assert.equal(readFileSync(join(f.install, '.loom-current'), 'utf8').trim(), previous)
  // Both directions are made pre-rename, so the installed version that is
  // started now and the rollback target are each verified by the names they
  // really ship instead of the current loom* spelling.
  const previousRelease = join(f.install, 'versions', previous)
  const currentRelease = join(f.install, 'versions', current)
  renameProgramsToLegacy(previousRelease)
  renameProgramsToLegacy(currentRelease)
  recordInstalledServerUnder(previousRelease, 'rovai-server')
  recordInstalledServerUnder(currentRelease, 'rovai-server')
  assert.match(manage(f, ['start', '--port', '64992']).stdout, /^ENABLED=pi$/m)
  const switched = manage(f, ['rollback'])
  assert.match(switched.stdout, /Previous program version selected/)
  assert.equal(readFileSync(join(f.install, '.loom-current'), 'utf8').trim(), current)
  assert.equal(readFileSync(join(f.install, '.loom-previous'), 'utf8').trim(), previous)
  // The rollback target is launched under its own spelling too.
  assert.match(manage(f, ['start', '--port', '64991']).stdout, /^ENABLED=pi$/m)
  // A rollback onto the pre-rename version is refused once it no longer ships
  // either CLI spelling: a half-copied version is a broken package, and the
  // recorded versions are left exactly as they were.
  rmSync(join(previousRelease, 'rovai'), { force: true })
  rmSync(join(previousRelease, 'loom'), { force: true })
  const refused = manageFails(f, ['rollback'])
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /missing executable loom \(also accepts the pre-rename name\)/)
  assert.equal(readFileSync(join(f.install, '.loom-current'), 'utf8').trim(), current)
  assert.equal(readFileSync(join(f.install, '.loom-previous'), 'utf8').trim(), previous)
})

// --- delivered-archive install smoke ---------------------------------------
// The workflow must not stop at verifying the archive bytes: it unpacks the
// downloaded tar.gz, installs it non-interactively with an explicit runtime
// selection and asserts the recorded install state. A start is optional, but
// it must be bounded and always shut down instead of holding a port.
test('the workflow smoke-installs the downloaded archive and asserts its recorded state', () => {
  const workflow = read('.github/workflows/loom-v2-e3-linux.yml')
  const start = workflow.indexOf('Smoke install the delivered Linux package')
  assert.ok(start > 0, 'the install-only smoke step is missing')
  // It runs after the closure check: bytes first, then installation.
  assert.ok(start > workflow.indexOf('Verify delivered Linux package closure'))
  const smoke = workflow.slice(start)
  // Unpack the archive downloaded from the run, never the local build output.
  assert.match(smoke, /tar -xzf out\/linux-personal-download\/loom-personal-linux-x64\.tar\.gz/)
  // Non-interactive install with an explicit, testable runtime pair.
  assert.match(smoke, /Install-Loom\.sh/)
  assert.match(smoke, /--runtimes pi,dsh/)
  assert.match(smoke, /<\/dev\/null/)
  // The recorded install state, not just stdout.
  assert.match(smoke, /\.loom-current/)
  assert.match(smoke, /\.loom-runtimes"\)" = 'pi,deepseek-harness'/)
  assert.match(smoke, /\.loom-data-dir/)
  assert.match(smoke, /\.loom-port/)
  assert.match(smoke, /--action status .*runtimes=pi,deepseek-harness/)
  // A start must be cleaned up and its port waited for with a bound.
  assert.match(smoke, /trap cleanup EXIT/)
  assert.match(smoke, /seq 1 \d+/)
  assert.match(smoke, /kill "\$pid"/)
  // No unbounded waits and no long-lived port owner.
  assert.doesNotMatch(smoke, /while true/)
})

// --- node pairing TLS acceptance (the Linux half of the E3 node channel) ----
// The Linux job must run the same fail-closed node pairing TLS gate the Windows E3
// job runs, keep its TAP inside the uploaded evidence directory, and keep running it
// when a change lands in the harness or in one of the modules it imports directly.
// The shape is the Windows contract (.github/workflows/loom-v2-e3-windows.yml:326-341
// for the run step, :696-709 for the evidence upload) plus the cloud redaction rule
// (scripts/acceptance/cloud-real-acceptance.ps1:1676-1678): a credential-shaped TAP is
// never uploaded. Quoting and `$PWD` spelling are not pinned; what is pinned is that a
// missing prerequisite, a lost exit code, a skip, an extra credential or a dropped TAP
// all make this gate fail instead of passing quietly.
test('linux workflow runs the node pairing TLS acceptance fail-closed and uploads its TAP evidence', () => {
  const workflow = read('.github/workflows/loom-v2-e3-linux.yml')
  const steps = workflow.split(/\r?\n(?= {6}- name: )/)
  const indexOfStep = prefix => steps.findIndex(entry => entry.startsWith(`      - name: ${prefix}`))
  const declared = (workflow.match(/^ {6}- name: .*$/gm) ?? []).map(line => line.replace(/^ {6}- name: /, '').trim())

  const stepName = 'Verify the node pairing channel over a real TLS termination'
  // Exactly once at job-step indentation, so the gate cannot be shadowed by, or hidden
  // inside, a neighbouring step.
  assert.deepEqual(declared.filter(name => name === stepName), [stepName],
    'the node pairing TLS gate must be declared exactly once as a job step')

  const server = indexOfStep('Build Linux server preview')
  const helpers = indexOfStep('Build Linux LOOM helper binaries')
  const pairing = indexOfStep(stepName)
  const kit = indexOfStep('Package the standalone Linux Node kit')
  assert.ok(server > 0 && helpers > server, 'the helper build must follow the server preview build')
  assert.ok(pairing > helpers, 'the node pairing TLS gate must consume the binaries this job built')
  assert.ok(kit > pairing, 'the node pairing TLS gate must run before the Node kit is packaged')

  const step = steps[pairing]
  assert.match(step, /^ {6}- name: Verify the node pairing channel over a real TLS termination\r?\n {8}shell: bash\r?\n {8}run: \|\r?\n/m)
  // A step-level condition or a tolerated failure would let the gate pass without a TAP.
  assert.doesNotMatch(step, /^ {8}if:/m)
  assert.doesNotMatch(step, /continue-on-error/)
  // Fail closed on every input: no escape hatch on a missing runner temp, a missing
  // debug Host or a missing openssl, and no inherited evidence directory.
  assert.match(step, /^ {10}set -euo pipefail$/m)
  assert.match(step, /^ {10}if \[ -z "\$\{RUNNER_TEMP:-\}" \]; then$/m)
  assert.match(step, /^ {10}if \[ ! -x "?(?:\$PWD\/)?target\/debug\/loom-host"? \]; then$/m,
    'the gate must refuse to run without the debug loom-host this job built')
  assert.match(step, /^ {10}if ! command -v openssl /m, 'openssl must be a hard prerequisite')
  assert.match(step, /^ {10}evidence="\$\{RUNNER_TEMP\}\/loom-v2-e3"$/m)
  assert.match(step, /^ {10}tap="\$(?:\{evidence\}|evidence)\/node-pair-tls-tap\.txt"$/m)
  assert.match(step, /^ {10}export ROVAI_HOST_BIN="\$PWD\/target\/debug\/loom-host"$/m,
    'the acceptance must run against the Host binary this job built')

  // The exact command, reporter and budget: a different timeout is a different gate.
  const command = 'node --test --test-force-exit --test-reporter=tap --test-timeout=420000 scripts/lib/loom-v2-node-pair-tls.test.mjs 2>&1 | tee "$tap"'
  const pipeline = step.indexOf(command)
  assert.ok(pipeline > 0, 'the exact node pairing TLS command must be present')
  // `tee` hides node's status and errexit would leave before it is read, so errexit is
  // lifted for the pipeline only and node's own PIPESTATUS decides the step.
  assert.match(step.slice(0, pipeline), /^ {10}set \+e$/m)
  const afterPipeline = step.slice(pipeline + command.length)
  assert.match(afterPipeline, /^\n {10}status=\$\{?PIPESTATUS\[0\]\}?\r?\n {10}set -e$/m,
    'the pipeline status must come from PIPESTATUS[0], never from tee')
  assert.match(afterPipeline, /\[ "\$status" -ne 0 \]/)

  // A missing or empty TAP, a reported failure, a skipped leg or fewer than nine legs
  // are all failures: no summary line may stand in for a leg that never ran.
  assert.match(step, /\[ ! -s "\$tap" \]/)
  assert.match(step, /grep -Eq '\^# fail 0\$' "\$tap"/)
  assert.match(step, /grep -Eq '\^# skipped 0\$' "\$tap"/)
  assert.match(step, /passed=\$\(sed -n 's\/\^# pass /)
  assert.match(step, /\[ -z "\$passed" \] \|\| \[ "\$passed" -lt 9 \]/)

  // A credential-shaped TAP is refused here, so it can never reach the upload step.
  const credentialScan = /^ {10}if grep -Eiq '([^']*)' "\$tap"; then$/m.exec(step)?.[1] ?? ''
  assert.ok(credentialScan.length > 0, 'the TAP must be scanned for credential-shaped output')
  assert.match(credentialScan, /bearer/i)
  // The shipped scan is a POSIX ERE inside a single-quoted grep argument, so its
  // `[[:space:]]` classes are translated before it is exercised here. What is pinned is
  // what the scan refuses, not how it spells it: a bearer header with a non-empty token
  // and every api key / api-key / api_key / apikey shape, with a colon or an equals sign
  // and a non-empty token behind it.
  const scan = new RegExp(credentialScan
    .replaceAll('[^[:space:]]', '\\S')
    .replaceAll('[[:space:]]', '\\s')
    .replaceAll('[[:space:]', '[\\s'), 'i')
  for (const shaped of [
    'Authorization: Bearer eyJhbGciOi',
    'authorization:bearer t',
    'api key: sk-live-123',
    'api key=sk-live-123',
    'api-key: sk-live-123',
    'api-key=sk-live-123',
    'api_key: sk-live-123',
    'api_key=sk-live-123',
    'apikey:sk-live-123',
    'apikey=sk-live-123',
    'API KEY = sk-live-123'
  ]) assert.match(shaped, scan, `${shaped} must be refused as credential-shaped`)
  // A bare mention, or a key with nothing behind the separator, is not a credential:
  // the scan must not turn ordinary TAP text into a false refusal.
  for (const benign of [
    'api key',
    'api-key',
    'api_key',
    'apikey',
    'api_key:',
    'api key=',
    'api_key: ',
    'api key = ',
    'authorization: bearer',
    '"pairingCodeShape": "eight characters of RFC 4648 Base32 (A-Z2-7)"'
  ]) assert.doesNotMatch(benign, scan, `${benign} must not be refused`)
  assert.match(step, /credential-shaped output/)
  assert.match(step, /not uploaded|stays in this log/i)

  // The provenance of this contract is named on (or immediately above) the step itself.
  const previousLines = (steps[pairing - 1] ?? '').split(/\r?\n/)
  let cursor = previousLines.length - 1
  while (cursor >= 0 && previousLines[cursor].trim() === '') cursor -= 1
  const preamble = []
  for (; cursor >= 0 && /^ {6}#/.test(previousLines[cursor]); cursor -= 1) preamble.unshift(previousLines[cursor])
  const provenance = `${preamble.join('\n')}\n${step}`
  for (const reference of [
    '.github/workflows/loom-v2-e3-windows.yml:326-341',
    '.github/workflows/loom-v2-e3-windows.yml:696-709',
    'scripts/acceptance/cloud-real-acceptance.ps1:1676-1678'
  ]) assert.ok(provenance.includes(reference), `the gate must cite ${reference}`)

  // The harness owns the member identity and the shortened TTL and installs no trust
  // store, so the workflow must not pre-set them, and the gate must not wait unboundedly.
  for (const forbidden of ['NODE_EXTRA_CA_CERTS', 'LOOM_CLOUD_USERS', 'LOOM_TEST_PAIRING_TTL_SECONDS', 'while true']) {
    assert.ok(!step.includes(forbidden), `the node pairing TLS gate must not use ${forbidden}`)
  }

  const uploadIndex = indexOfStep('Upload node pairing TLS evidence')
  assert.equal(uploadIndex, pairing + 1, 'the TAP evidence upload must immediately follow the gate')
  assert.deepEqual(declared.filter(name => name === 'Upload node pairing TLS evidence'), ['Upload node pairing TLS evidence'])
  const upload = steps[uploadIndex]
  // Only a passing gate hands its TAP on: a failed or credential-shaped run stays in logs.
  assert.match(upload, /^ {8}if: success\(\)$/m)
  assert.match(upload, /^ {8}uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4$/m)
  assert.doesNotMatch(upload, /continue-on-error|if: always\(\)/)
  assert.match(upload, /^ {10}name: loom-v2-e3-linux-node-pair-tls-\$\{\{ env\.LOOM_SOURCE_COMMIT \}\}$/m)
  // The upload admits exactly the TAP file this gate wrote, from the same directory.
  const evidenceDirectory = /evidence="\$\{RUNNER_TEMP\}\/([^"]+)"/.exec(step)?.[1]
  const tapName = /tap="\$(?:\{evidence\}|evidence)\/([^"]+)"/.exec(step)?.[1]
  assert.equal(evidenceDirectory, 'loom-v2-e3')
  assert.equal(tapName, 'node-pair-tls-tap.txt')
  assert.ok(upload.includes('path: ${{ runner.temp }}/' + evidenceDirectory + '/' + tapName),
    'the upload must carry the exact TAP this gate wrote')
  assert.match(upload, /^ {10}if-no-files-found: error$/m)
  assert.match(upload, /^ {10}retention-days: 7$/m)
})

// The Linux job only protects the branch when a PR re-runs it. The harness lives in
// scripts/lib, and the three modules it imports directly do not match any test-file
// glob, so each one needs its own exact entry. Widening the filter to all of
// scripts/lib would fire a 90 minute job for unrelated tooling.
test('linux workflow trigger paths cover the node pairing TLS test and its modules', () => {
  const workflow = read('.github/workflows/loom-v2-e3-linux.yml')
  const prBlock = (workflow.split(/^ {2}pull_request:\r?\n/m)[1] ?? '').split(/^permissions:/m)[0]
  assert.ok(prBlock, 'the pull_request trigger block must exist')
  const pathsBlock = prBlock.split(/^ {4}paths:\r?\n/m)[1]
  assert.ok(pathsBlock, 'the pull_request trigger must declare an explicit paths filter')
  const entries = pathsBlock.split(/\r?\n/)
    .filter(line => line.startsWith('      - '))
    .map(line => line.slice(8).trim().replace(/^['"]|['"]$/g, ''))
  assert.ok(entries.length > 10, 'the trigger filter must list explicit repository paths')
  assert.deepEqual(entries, [...new Set(entries)], 'the trigger paths must not be duplicated')

  const harness = 'scripts/lib/loom-v2-node-pair-tls.test.mjs'
  const modules = [
    'scripts/lib/host-test-client.mjs',
    'scripts/lib/loom-node-tls-proxy.mjs',
    'scripts/lib/runtime-camp-files-root.mjs'
  ]
  const required = [harness, ...modules]
  // Each dependency is its own exact entry, never a shared glob.
  for (const file of required) assert.ok(entries.includes(file), `the trigger paths must name ${file} explicitly`)

  // Glob support is intentionally minimal: `**` crosses directories, `*` does not.
  const globMatches = (pattern, file) => {
    if (!pattern.includes('*')) return pattern === file
    const source = pattern.split('**')
      .map(part => part.split('*').map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
      .join('.*')
    return new RegExp(`^${source}$`, 'u').test(file)
  }
  const widening = new Set(['scripts', 'scripts/**', 'scripts/*', 'scripts/lib', 'scripts/lib/**', 'scripts/lib/*', 'scripts/lib/*.mjs', '**'])
  for (const entry of entries) {
    assert.ok(!entry.startsWith('/') && !entry.includes('..'), `trigger paths must stay inside the repository: ${entry}`)
    assert.ok(!widening.has(entry), `the trigger filter must not widen to every script: ${entry}`)
    for (const file of required) {
      // A glob that already covers one of these files is widening by another name.
      assert.ok(entry === file || !(entry.includes('*') && globMatches(entry, file)),
        `the trigger filter must not widen ${file} to ${entry}`)
    }
  }
  const covered = file => entries.some(entry => globMatches(entry, file))
  for (const file of required) assert.ok(covered(file), `${file} must re-trigger the Linux job`)

  // Those exact entries stay meaningful only while the harness really imports those modules.
  const harnessSource = read(harness)
  for (const module of ['./host-test-client.mjs', './runtime-camp-files-root.mjs', './loom-node-tls-proxy.mjs']) {
    const specifier = module.replaceAll('.', '\\.')
    assert.match(harnessSource, new RegExp(`^import \\{[^}]*\\} from '${specifier}'$`, 'm'),
      `the node pairing TLS harness must import ${module} directly`)
  }
})
