import { createHash } from 'node:crypto'
import { spawnSync, execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { hostServerTargetKey, serverTarget } from './lib/sidecar-targets.mjs'
import { stageOfficeRuntime } from './lib/server-office-runtime.mjs'
import { stageCospanRuntime } from './lib/server-cospan-runtime.mjs'
import { archiveServerPackage } from './lib/server-archive.mjs'
import { inspectLinuxServerAbi } from './lib/linux-server-abi.mjs'
import { makeWebUiWorldReadable } from './lib/server-package-permissions.mjs'
import { serverPiRuntime, stageCanvasRuntime, stageServerPiRuntime } from './lib/server-canvas-runtime.mjs'
import { makeRuntimeDirectoriesTraversable } from './lib/server-package-permissions.mjs'

// The optional Pi Purge extension ships the pinned upstream source file plus the
// MIT LICENSE that attributes it. scripts/package-linux-personal.mjs pins the same
// sha256 and the E3 Linux workflow rewrites the same file the same way before it
// verifies, so the pin below covers the CRLF-normalized bytes rather than this
// checkout's line endings.
const PI_PURGE_SOURCE_SHA256 = '983a3c3cc3011928a33805d84414060729fd2aa81822bc7ba94008943a65d71d'
const PI_PURGE_PACKAGE_PATH = 'runtime/extensions/pi-purge/upstream/extensions/pi-purge.ts'
const PI_PURGE_LICENSE_PATH = 'runtime/extensions/pi-purge/upstream/LICENSE'

const repository = resolve(import.meta.dirname, '..')
const arguments_ = process.argv.slice(2)
const targetIndex = arguments_.indexOf('--target-key')
const key = targetIndex === -1 ? hostServerTargetKey() : arguments_[targetIndex + 1]
const target = serverTarget(key)
const debug = arguments_.includes('--debug')
const profile = debug ? 'debug' : 'release'
const outputIndex = arguments_.indexOf('--output-dir')
const customOutput = outputIndex === -1 ? null : arguments_[outputIndex + 1]
if (outputIndex !== -1 && (!customOutput || customOutput.startsWith('--'))) throw new Error('--output-dir requires a new directory')
const destination = customOutput ? resolve(customOutput) : join(repository, 'out/server', key)
if (customOutput && existsSync(destination)) throw new Error('--output-dir must not replace an existing installation')
const purgeIndex = arguments_.indexOf('--pi-purge-file')
const customPiPurge = purgeIndex === -1 ? null : arguments_[purgeIndex + 1]
if (purgeIndex !== -1 && (!customPiPurge || customPiPurge.startsWith('--'))) throw new Error('--pi-purge-file requires the pinned pi-purge.ts path')
const allowed = new Set(['--debug', '--target-key', key, '--output-dir', ...(customOutput ? [customOutput] : []), '--pi-purge-file', ...(customPiPurge ? [customPiPurge] : [])])
if (arguments_.some((argument) => !allowed.has(argument))) throw new Error('Unknown Server build option')
// Native verification owns the resulting executable; do not package a foreign
// binary as though this machine had run its platform acceptance.
if (target.key !== hostServerTargetKey()) throw new Error('Server packaging must run on its native platform and architecture')

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repository, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.status !== 0) throw new Error(`Server build step failed: ${command}`)
}
// `--pi-purge-file` or LOOM_PI_PURGE_FILE names a checkout outside this
// repository, so staging the pinned extension cannot dirty the recorded manifest
// and cannot ship an unverified copy. With neither, the in-repo reference
// checkout is used when it exists and the optional extension is left out.
function stagePiPurgeExtension() {
  const requested = customPiPurge ?? process.env.LOOM_PI_PURGE_FILE
  const source = requested ? resolve(requested) : join(repository, 'reference/pi-purge-current/extensions/pi-purge.ts')
  if (!existsSync(source)) {
    // An explicit path is a promise this package keeps; an absent default only
    // means this checkout never staged the optional extension.
    if (requested) throw new Error(`Pi Purge source is missing: ${source}`)
    console.log(`Pi Purge extension skipped: ${source} is not present (optional; pass --pi-purge-file to include it)`)
    return
  }
  const normalized = readFileSync(source, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
  const digest = createHash('sha256').update(normalized).digest('hex')
  if (digest !== PI_PURGE_SOURCE_SHA256) throw new Error(`Pi Purge source byte pin mismatch: ${source} is sha256 ${digest}`)
  // The upstream MIT LICENSE ships beside the extension, as it does in the pinned
  // mirror that scripts/loom-v2-pi-purge-stage.mjs stages. Without it the package
  // would redistribute third-party source with no copyright or permission text.
  const license = join(resolve(dirname(source), '..'), 'LICENSE')
  if (!existsSync(license)) throw new Error(`Pi Purge attribution is missing: ${license}`)
  const licenseText = readFileSync(license, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
  // The same three facts scripts/loom-v2-pi-purge-stage.mjs asserts about this text.
  if (!/^MIT License\s*$/m.test(licenseText) || !licenseText.includes('ZiChuanLan') || !licenseText.includes('Permission is hereby granted')) {
    throw new Error(`Pi Purge LICENSE does not carry the pinned MIT attribution: ${license}`)
  }
  const staged = join(destination, PI_PURGE_PACKAGE_PATH)
  mkdirSync(dirname(staged), { recursive: true })
  writeFileSync(staged, normalized)
  writeFileSync(join(destination, PI_PURGE_LICENSE_PATH), licenseText)
  // The runtime tree must stay reachable and readable for uid 10001 in the image.
  if (target.platform !== 'win32') {
    chmodSync(staged, 0o644)
    chmodSync(join(destination, PI_PURGE_LICENSE_PATH), 0o644)
  }
  console.log(`Pi Purge extension staged at ${staged} (sha256 ${digest}) with its upstream LICENSE`)
}
// Fail before expensive builds if the native portable Pi closure was not staged.
const piRuntime = await serverPiRuntime(repository, target)
// A Desktop build may empty out/web while native Rust compilation runs.
// Own this UI build directory until the matching package has been copied.
const webBuildDirectory = mkdtempSync(join(tmpdir(), 'loom-server-web-'))
try {
  run('pnpm', ['build:web', '--outDir', webBuildDirectory])
  run('cargo', ['build', '--locked', '-p', 'loom-host', '-p', 'loom-core', '--bin', 'loom-host', '--bin', 'loom-server', '--bin', 'loom', ...(debug ? [] : ['--release'])])
  if (customOutput) {
    mkdirSync(dirname(destination), { recursive: true })
    mkdirSync(destination) // Refuse a concurrently created installation, too.
  } else {
    rmSync(destination, { recursive: true, force: true })
    mkdirSync(destination, { recursive: true })
  }
  for (const name of ['loom-host', 'loom-server', 'loom']) {
    const executable = `${name}${target.executableSuffix}`
    copyFileSync(join(repository, 'target', profile, executable), join(destination, executable))
    if (target.platform !== 'win32') chmodSync(join(destination, executable), 0o755)
  }
  if (!existsSync(join(webBuildDirectory, 'index.html'))) throw new Error('Server WebUI build is missing index.html')
  // The Vite build directory is a 0700 mkdtemp, so the staged WebUI inherits
  // that private mode; normalize it so the package itself is world-readable.
  cpSync(webBuildDirectory, join(destination, 'web-ui'), { recursive: true })
  if (target.platform !== 'win32') makeWebUiWorldReadable(join(destination, 'web-ui'))
  // Managed Skills are runtime resources, not compile-time embeds. Keep them
  // beside the Server executables so a release works outside this checkout.
  cpSync(join(repository, 'skills'), join(destination, 'skills'), { recursive: true })
  if (target.platform === 'linux') stageCospanRuntime(repository, destination)
  stageCanvasRuntime(repository, destination)
  stageOfficeRuntime(repository, destination)
  mkdirSync(join(destination, 'scripts/loom-computer-bridge'), { recursive: true })
  copyFileSync(
    join(repository, 'scripts/lib/computer-agent-mcp-bridge.mjs'),
    join(destination, 'scripts/loom-computer-bridge/mcp_bridge.mjs')
  )
  stageServerPiRuntime(piRuntime, destination)
  // Own the pinned optional extension here so the runtime permission pass below
  // normalizes the directories an unprivileged container identity has to reach.
  stagePiPurgeExtension()
  if (target.platform !== 'win32') {
    makeRuntimeDirectoriesTraversable(join(destination, 'runtime'))
    makeWebUiWorldReadable(join(destination, 'scripts'))
    makeRuntimeDirectoriesTraversable(join(destination, 'node_modules'))
  }
  copyFileSync(join(repository, 'LICENSE'), join(destination, 'LICENSE'))
  const version = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')).version
  writeFileSync(join(destination, 'package-info'), `schema=1\nversion=${version}\ntarget=${target.key}\n`)
  copyFileSync(join(repository, 'scripts', target.platform === 'win32' ? 'install-server.ps1' : 'install-server.sh'), join(destination, target.platform === 'win32' ? 'install-server.ps1' : 'install-server.sh'))
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repository, encoding: 'utf8' }).trim().length > 0
  // The copied guide must also work outside a checkout. Keep its canonical
  // documentation links pinned to the package's recorded source revision.
  const guideBase = `https://github.com/zhizhishu/loom-ai/blob/${commit}/docs/development/server-preview.md`
  const guide = readFileSync(join(repository, 'docs/development/server-preview.md'), 'utf8')
    .replace(/\]\((?!https?:|#)([^)]+)\)/g, (_, target) => `](${new URL(target, guideBase).href})`)
  writeFileSync(join(destination, 'README.md'), guide)
  if (target.key === 'linux-x64') {
    writeFileSync(join(destination, 'linux-abi.json'), JSON.stringify(inspectLinuxServerAbi(destination), null, 2) + '\n')
  }
  const files = {}
  function hashTree(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = `${prefix}${entry.name}`
      if (entry.isDirectory()) hashTree(join(directory, entry.name), `${relative}/`)
      else if (entry.isFile()) files[relative] = createHash('sha256').update(readFileSync(join(directory, entry.name))).digest('hex')
      else throw new Error('Server package may contain only regular files and directories')
    }
  }
  hashTree(destination)
  writeFileSync(join(destination, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, version, commit, dirty, target: target.key, rustTarget: target.rustTarget,
    profile, qualification: 'development-preview', files
  }, null, 2) + '\n')
  execFileSync(join(destination, `loom-host${target.executableSuffix}`), ['--version'], { stdio: 'inherit' })
  execFileSync(join(destination, `loom-server${target.executableSuffix}`), ['--version'], { stdio: 'inherit' })
  console.log(`Server preview staged at ${destination}`)
  const archive = archiveServerPackage(destination, customOutput ? `${destination}-release` : join(repository, 'out/server/releases', key), { version, target: key })
  console.log(`Unpublished Server archive: ${archive.archive}`)
} finally {
  rmSync(webBuildDirectory, { recursive: true, force: true })
}
