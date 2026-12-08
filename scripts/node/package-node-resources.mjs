#!/usr/bin/env node
// Stage the optional device helpers into a standalone LOOM Node kit.
//
// The kit itself is four root files: `loom-node`, the `loom` CLI helper, the
// connect script and `README.md`. Nothing about that changes here; this script
// only adds the two directories a node can opt into later:
//
//   resources/computer/host_desktop.py   the physical desktop helper
//   resources/shower/                    the virtual screen sidecar + upstream
//
// loom-node still enables neither device on its own: the physical desktop
// needs `--computer-helper` plus `--computer-python`, and the virtual screen
// needs all six `LOOM_SHOWER_*` values (see scripts/node/README-package.md).
//
//   node scripts/node/package-node-resources.mjs --staging out/loom-node-kit
//   node scripts/node/package-node-resources.mjs --verify --staging out/loom-node-kit
//
// Copying is deliberately narrow: only what the node itself executes travels.
// `mcp_bridge.py` is the Host's assistant bridge and the sidecar's own tests
// are not runtime files, so neither is staged.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

const repository = resolve(import.meta.dirname, '../..')
const computerSource = join(repository, 'resources/computer')
const showerSource = join(repository, 'resources/shower')

const COMPUTER_FILES = ['host_desktop.py']
// The vendored tree keeps its ESM contract only when package.json travels with
// it: every upstream module is a `.js` file with `import` statements. This list
// is hardcoded: it names the runtime files the sidecar and the two backends
// import today, checked by hand against resources/shower. verify() only checks
// that these names exist; it does not parse imports, so a new upstream import
// needs a new entry here.
const SHOWER_REQUIRED = [
  'package.json',
  'loom-shower-sidecar.mjs',
  'UPSTREAM.md',
  'upstream/LICENSE',
  'upstream/shower-manager.js',
  'upstream/shower-linux.js',
  'upstream/shower-windows.js',
  'upstream/shower-protocol.js',
  'upstream/message-protocol.js',
  'upstream/cua-protocol.js',
  'upstream/cua-mcp.js',
  'upstream/cua-driver.js',
  'upstream/cua-tools.js'
]
const TEST_FILE = /\.test\.mjs$/

function parseArgs(argv) {
  const options = { staging: '', verify: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--verify') options.verify = true
    else if (argument === '--staging') options.staging = argv[++index] ?? ''
    else if (argument === '--help' || argument === '-h') options.help = true
    else throw new Error(`unknown argument: ${argument}`)
  }
  return options
}

function usage() {
  return 'usage: node scripts/node/package-node-resources.mjs --staging <kit directory> [--verify]'
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function copyTree(from, to, staged) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      copyTree(source, target, staged)
      continue
    }
    if (!entry.isFile()) throw new Error(`resources/shower may contain only files and directories: ${entry.name}`)
    if (TEST_FILE.test(entry.name)) continue
    copyFileSync(source, target)
    staged.push({ path: target, sha256: sha256(target), source: sha256(source) })
  }
}

function stage(staging) {
  if (!existsSync(staging) || !statSync(staging).isDirectory()) {
    throw new Error(`the staging directory must already exist (the kit root): ${staging}`)
  }
  const root = join(staging, 'resources')
  const computer = join(root, 'computer')
  const shower = join(root, 'shower')
  // A second run into the same kit would keep helper modules this run no longer
  // stages, and --verify would still pass on the mixture. Refuse instead of
  // deleting anything: re-run after removing resources/ yourself, or stage into
  // a fresh kit directory.
  requireEmptyTarget(computer)
  requireEmptyTarget(shower)
  const staged = []
  mkdirSync(computer, { recursive: true })
  for (const name of COMPUTER_FILES) {
    const target = join(computer, name)
    copyFileSync(join(computerSource, name), target)
    staged.push({ path: target, sha256: sha256(target), source: sha256(join(computerSource, name)) })
  }
  copyTree(showerSource, shower, staged)
  for (const file of staged) {
    if (file.sha256 !== file.source) throw new Error(`staged bytes differ from the repository copy: ${file.path}`)
  }
  console.log(`Staged ${staged.length} helper files under ${root}`)
  verify(staging)
  console.log('Neither device is enabled yet. Point the connect script at them:')
  console.log(`  Connect-LoomNode.sh  --computer-helper "${join(computer, 'host_desktop.py')}" --computer-python python3`)
  console.log(`  Connect-LoomNode.ps1 -ComputerHelper "${join(computer, 'host_desktop.py')}" -ComputerPython python`)
  console.log(`  Connect-LoomNode.sh  --shower-sidecar "${join(shower, 'loom-shower-sidecar.mjs')}" --shower-node node`)
  console.log(`  Connect-LoomNode.ps1 -ShowerSidecar "${join(shower, 'loom-shower-sidecar.mjs')}" -ShowerNode node`)
  console.log('The virtual screen also needs LOOM_SHOWER_DATA_ROOT and the tenant/device/bot identity;')
  console.log('the physical desktop needs a Python 3 with Pillow. Neither is installed by this script.')
}

// The only targets this script ever writes are those two directories, so it
// refuses a non-empty one instead of replacing it: one stale upstream module
// left beside fresh ones would look exactly like a complete kit.
function requireEmptyTarget(target) {
  if (!existsSync(target)) return
  if (!statSync(target).isDirectory()) {
    throw new Error(`the kit path is not a directory: ${target}; remove it and stage again`)
  }
  if (readdirSync(target).length > 0) {
    throw new Error(`refusing to stage over a non-empty ${target}; remove the previous resources/ (or use a fresh kit directory) and run this again, so no stale helper file survives`)
  }
}

function verify(staging) {
  const root = join(staging, 'resources')
  const expected = [
    ...COMPUTER_FILES.map(name => `computer/${name}`),
    ...SHOWER_REQUIRED.map(name => `shower/${name}`)
  ]
  for (const relative of expected) {
    const path = join(root, relative)
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new Error(`the kit is missing resources/${relative}; run without --verify to stage it`)
    }
  }
  const manifest = JSON.parse(readFileSync(join(root, 'shower/package.json'), 'utf8'))
  if (manifest.type !== 'module') {
    throw new Error('resources/shower/package.json must declare "type": "module": the vendored upstream .js files are ESM')
  }
  const tests = walk(root).filter(path => TEST_FILE.test(path))
  if (tests.length) throw new Error(`the kit must not carry test files: ${tests[0]}`)
  console.log(`Verified ${expected.length} required helper files present under ${root} (presence only; --staging re-copies and byte-compares them)`)
}

function walk(directory) {
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...walk(path))
    else if (entry.isFile()) found.push(path)
    else throw new Error(`the kit may contain only files and directories: ${path}`)
  }
  return found
}

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
  } else if (options.staging === '') {
    throw new Error(usage())
  } else if (options.verify) {
    verify(resolve(options.staging))
  } else {
    stage(resolve(options.staging))
  }
} catch (error) {
  console.error(`package-node-resources: ${error.message}`)
  process.exitCode = 1
}
