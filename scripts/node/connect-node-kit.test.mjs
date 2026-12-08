// Static token checks for the standalone LOOM Node kit (scripts/node).
//
// These tests only read files: exact token presence in the kit scripts, plus
// existence of the vendored helper tree this kit refers to. They do not run the
// connect scripts, the packager or a node/server process, so they cannot prove
// packaging or runtime behaviour: a runner has to do that (`README-package.md`
// section 6).
//
//   node --test scripts/node/connect-node-kit.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'

const repository = resolve(import.meta.dirname, '../..')
const scripts = join(repository, 'scripts/node')
const read = name => readFileSync(join(scripts, name), 'utf8')
const has = (source, token) => assert.ok(source.includes(token), `missing: ${token}`)

for (const name of ['Connect-LoomNode.sh', 'Connect-LoomNode-macOS.sh']) {
  test(`${name} passes the physical desktop as two quoted loom-node flags`, () => {
    const source = read(name)
    // Both absolute helper paths must reach loom-node as one argv pair, quoted
    // so a kit directory with spaces stays a single argument.
    has(source, 'set -- "$@" --computer-helper "$computer_helper" --computer-python "$computer_python"')
    has(source, 'exec "$node_bin" "$@"')
    has(source, `printf '%s\\n' "$pair_code" | "$node_bin" "$@" --pair-code-stdin`)
    has(source, '[ -z "$missing_shower" ] ||')
  })

  test(`${name} enables neither device unless it is named`, () => {
    const source = read(name)
    assert.match(source, /^computer_helper=''$/m, 'no helper path may be baked into the script')
    assert.match(source, /^shower_sidecar=''$/m, 'no sidecar path may be baked into the script')
    has(source, 'if [ -n "$computer_helper" ]; then')
    has(source, 'export LOOM_SHOWER_SIDECAR LOOM_SHOWER_NODE')
    has(source, 'resolve_kit_tool()')
  })
}

test('Connect-LoomNode.ps1 quotes the same two trusted paths', () => {
  const source = read('Connect-LoomNode.ps1')
  has(source, "[string]$ComputerHelper = ''")
  has(source, "[string]$ShowerSidecar = ''")
  // One pair of quotes per value, so a kit directory with spaces stays intact.
  has(source, `' --computer-helper "' + $ComputerHelper`)
  has(source, `'" --computer-python "' + $ComputerPython`)
  has(source, '$env:LOOM_SHOWER_SIDECAR = $ShowerSidecar')
  has(source, 'if ($showerMissing.Count -gt 0)')
  has(source, `if ($Value.Contains('"'))`)
})

test('Connect-LoomNode.ps1 resolves relative paths against the PowerShell location', () => {
  const source = read('Connect-LoomNode.ps1')
  // [IO.Path]::GetFullPath alone resolves against the .NET process working
  // directory, which PowerShell 5.1 does not move on Set-Location, so every
  // operator-supplied path goes through one helper that joins $PWD first.
  assert.match(source, /^function Resolve-KitPath\(\[string\]\$Value\) \{$/m)
  has(source, 'Join-Path $PWD.ProviderPath $Value')
  has(source, '$full = Resolve-KitPath $Value')
  has(source, '$dataDirPath = Resolve-KitPath $DataDir')
  has(source, '$showerRoot = Resolve-KitPath $env:LOOM_SHOWER_DATA_ROOT')
  // Two calls at most, both inside the helper: one for a rooted value and one
  // for the already-joined location.
  assert.equal((source.match(/\[IO\.Path\]::GetFullPath\(/g) ?? []).length, 2)
})

test('the packaging helper names the runtime files and the test-file rule', () => {
  const source = read('package-node-resources.mjs')
  has(source, "const COMPUTER_FILES = ['host_desktop.py']")
  has(source, 'const TEST_FILE =')
  has(source, '\\.test\\.mjs')
  has(source, "if (manifest.type !== 'module')")
  has(source, 'const SHOWER_REQUIRED')
})

test('every helper the kit claims still exists in the repository', () => {
  const required = [
    'resources/computer/host_desktop.py',
    'resources/shower/loom-shower-sidecar.mjs',
    'resources/shower/package.json',
    'resources/shower/upstream/LICENSE',
    'resources/shower/upstream/shower-manager.js',
    'resources/shower/upstream/shower-linux.js',
    'resources/shower/upstream/shower-windows.js'
  ]
  for (const relative of required) assert.ok(existsSync(join(repository, relative)), relative)
  const manifest = JSON.parse(readFileSync(join(repository, 'resources/shower/package.json'), 'utf8'))
  assert.equal(manifest.type, 'module', 'the upstream .js modules are ESM and need this package.json')
})

for (const [name, tokens] of [
  ['README.md', ['-ComputerHelper', '-ComputerPython', '-ShowerSidecar', '-ShowerNode', 'Pillow', 'LOOM_SHOWER_DATA_ROOT']],
  ['README-linux.md', ['--computer-helper', '--computer-python', '--shower-sidecar', '--shower-node', 'Pillow', 'LOOM_SHOWER_DATA_ROOT', 'X11']],
  ['README-macos.md', ['--computer-helper', '--shower-sidecar', 'LOOM_SHOWER']]
]) {
  test(`${name} documents the flags the connect script accepts`, () => {
    const source = read(name)
    for (const token of tokens) has(source, token)
  })
}
