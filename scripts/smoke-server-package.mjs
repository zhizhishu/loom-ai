import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile, lstat, chmod, readdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { basename, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pause } from './lib/host-web-browser.mjs'

// Native package/upgrade boundary, not a second business HTTP test. Only local
// records are created; no model, daily App or installed service is started.
//
// Both packages are LOOM packages. The baseline is an older LOOM release, so the
// upgrade path is LOOM's own update, never another product's: a package that
// does not ship the LOOM program set is refused instead of driven through a
// second generation. Data always comes from the fresh root this run creates
// (no old database is scanned, migrated or imported).
const args = process.argv.slice(2)
if (process.platform !== 'darwin' || args.length < 1 || args.length > 2) {
  throw Error('Usage on macOS: node scripts/smoke-server-package.mjs <package> [<baseline-package>]')
}
const withBaseline = args.length === 2
const fixture = await realpath(await mkdtemp(join(tmpdir(), 'loom-server-package-')))
const product = join(fixture, 'product')
await cp(resolve(args[0]), product, { recursive: true })
const baseline = withBaseline ? join(fixture, 'baseline') : null
if (baseline) await cp(resolve(args[1]), baseline, { recursive: true })

// The one program set a LOOM package carries. Anything else at the top level is
// an unknown layout: it is refused rather than resolved through a fallback.
const LOOM_PROGRAMS = ['loom-host', 'loom-server', 'loom']
const LOOM_DATABASE = 'loom.sqlite'

async function verify(directory) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  assert.equal(manifest.target, `macos-${process.arch === 'arm64' ? 'arm64' : 'x64'}`)
  for (const [name, expected] of Object.entries(manifest.files)) {
    assert.ok(!name.split('/').some(part => part === '..' || !part) && !name.startsWith('/'))
    const path = join(directory, name)
    assert.equal((await lstat(path)).isFile(), true)
    assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), expected, name)
  }
  for (const program of LOOM_PROGRAMS) {
    const path = join(directory, program)
    const info = await lstat(path).catch(() => null)
    if (!info || !info.isFile()) throw Error(`the package does not ship ${program}; it is not a LOOM package`)
  }
  for (const entry of await readdir(directory)) {
    if (LOOM_PROGRAMS.includes(entry) || entry === 'install-server.sh') continue
    const path = join(directory, entry)
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw Error(`unexpected linked package member: ${entry}`)
    if (info.isFile() && (info.mode & 0o111) !== 0) throw Error(`unexpected executable in package: ${entry}`)
  }
  return { commit: manifest.commit, dirty: manifest.dirty, profile: manifest.profile, target: manifest.target, manifestSha256: createHash('sha256').update(await readFile(join(directory, 'manifest.json'))).digest('hex') }
}

const current = await verify(product)
const previous = baseline ? await verify(baseline) : null
const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
const program = (directory, name) => join(directory, name)
const report = {
  current,
  previous,
  upgrade: withBaseline ? 'pending' : 'not_covered_no_baseline',
  fixture,
  realRuntime: false,
  checks: {}
}
let active
let prepared = null
try {
  // The upgrade phase starts from the baseline and its own fresh data root; the
  // current package then opens exactly that LOOM root.
  const startingPackage = withBaseline ? baseline : product
  prepared = JSON.parse(execFileSync(program(startingPackage, 'loom-host'), ['prepare', '--data-dir', join(fixture, 'data')], { cwd: startingPackage, env, encoding: 'utf8' }))
  assert.equal(resolve(prepared.dataDir), resolve(fixture, 'data'))
  assert.match(execFileSync(program(product, 'loom-host'), ['--version'], { env, encoding: 'utf8' }), /^loom-host /)
  assert.match(execFileSync(program(product, 'loom-server'), ['--version'], { env, encoding: 'utf8' }), /^loom-server /)
  execFileSync(program(product, 'loom'), ['--help'], { env, encoding: 'utf8' })
  report.checks.manifestHashes = true
  report.checks.relocatedPackage = true
  report.checks.bundledCliStarts = true
  // The child environment carries no Node: the package must run on its own.
  report.checks.hostRunsWithoutNodeOnPath = true

  const workspace = join(fixture, 'workspace'); await mkdir(workspace)
  let threadId
  let before
  if (withBaseline) {
    // 1) The older LOOM release creates its own records in the fresh root.
    active = launchPipe(baseline, prepared.runArguments)
    const profiles = await active.request('members.list')
    const created = await active.request('camps.create', { commandId: randomUUID(), name: 'Package upgrade fixture', workspace: { projectPath: workspace, name: 'workspace' }, memberAgentIds: [profiles[0].agentId], defaultLeadAgentId: profiles[0].agentId, collaborationMode: 'peer' })
    assert.equal(created.status, 'applied')
    threadId = created.payload.threadId ?? created.payload.campId
    assert.equal(typeof threadId, 'string')
    const sent = await active.request('camp.messages.send', { commandId: randomUUID(), threadId, content: { version: 2, segments: [{ kind: 'text', text: 'PRESERVED_PACKAGE_MESSAGE' }] }, replyToThreadMessageId: null, execution: null })
    assert.equal(sent.commandResult.status, 'applied')
    before = await active.request('camps.snapshot', { threadId })
    assert.ok(before.messages.some(message => message.body === 'PRESERVED_PACKAGE_MESSAGE'))
    await active.stop(); active = null
    report.checks.baselineWroteOwnRecords = true

    // 2) Preserve the complete stopped baseline so a rollback restores bytes,
    //    never an "upgraded database opened by an older executable" experiment.
    await cp(prepared.dataDir, join(fixture, 'backup-data'), { recursive: true })
    const hasRuntimeFiles = await lstat(prepared.runtimeCampFilesRoot).then(() => true, () => false)
    if (hasRuntimeFiles) await copyStoppedFixtureTree(prepared.runtimeCampFilesRoot, join(fixture, 'backup-runtime-files'))
    const beforeDatabase = createHash('sha256').update(await readFile(join(prepared.dataDir, LOOM_DATABASE))).digest('hex')
    console.log(JSON.stringify({ stage: 'closed-baseline-backed-up', threadId }))

    // 3) The current LOOM release opens that same root and keeps the records.
    active = launchPipe(product, prepared.runArguments)
    const upgraded = await active.request('camps.snapshot', { threadId })
    assert.equal(upgraded.messages.filter(message => message.body === 'PRESERVED_PACKAGE_MESSAGE').length, 1)
    await active.stop(); active = null
    report.checks.upgradedPackageKeptPersistedData = true

    // 4) Authorized Web reads see the same single message, and nothing twice.
    const administrator = randomBytes(32).toString('hex')
    active = launchHeadless(administrator)
    const origin = await active.origin()
    const login = await fetch(`${origin}/api/v1/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ protocolVersion: 6, administratorToken: administrator }), redirect: 'error' })
    assert.equal(login.status, 200)
    const token = (await login.json()).token
    const opened = await fetch(`${origin}/api/v1/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ operation: 'camps.open', params: { threadId, traceId: randomUUID() } }), redirect: 'error' }).then(response => response.json())
    assert.equal(opened.error, null)
    assert.equal(opened.result.messages.filter(message => message.body === 'PRESERVED_PACKAGE_MESSAGE').length, 1)
    assert.equal((await fetch(origin, { redirect: 'error' })).status, 200)
    await active.stop(); active = null
    report.checks.authorizedWebReadsPreservedMessageOnce = true
    report.checks.headlessSignalSettled = true

    // 5) Roll back only by restoring the complete stopped baseline tree. Keep
    //    both admitted root directories in place: their native identities are
    //    part of the Runtime root marker, so replacing the directory would
    //    invalidate it.
    await cp(prepared.dataDir, join(fixture, 'upgraded-data'), { recursive: true })
    await cp(join(fixture, 'backup-data'), prepared.dataDir, { recursive: true })
    if (hasRuntimeFiles) {
      await copyStoppedFixtureTree(prepared.runtimeCampFilesRoot, join(fixture, 'upgraded-runtime-files'))
      await copyStoppedFixtureTree(join(fixture, 'backup-runtime-files'), prepared.runtimeCampFilesRoot)
    }
    assert.equal(createHash('sha256').update(await readFile(join(prepared.dataDir, LOOM_DATABASE))).digest('hex'), beforeDatabase,
      'the restored stopped baseline must be byte-identical to the backup')
    active = launchPipe(baseline, prepared.runArguments)
    const restored = await active.request('camps.snapshot', { threadId })
    assert.equal(restored.messages.filter(message => message.body === 'PRESERVED_PACKAGE_MESSAGE').length, 1)
    await active.stop(); active = null
    report.checks.stoppedBackupRollback = true
    report.upgrade = 'covered'
  } else {
    // No baseline given: prove the fresh installation only, and say so instead of
    // implying an upgrade was exercised.
    active = launchPipe(product, prepared.runArguments)
    const profiles = await active.request('members.list')
    const created = await active.request('camps.create', { commandId: randomUUID(), name: 'Package fresh fixture', workspace: { projectPath: workspace, name: 'workspace' }, memberAgentIds: [profiles[0].agentId], defaultLeadAgentId: profiles[0].agentId, collaborationMode: 'peer' })
    assert.equal(created.status, 'applied')
    threadId = created.payload.threadId ?? created.payload.campId
    const sent = await active.request('camp.messages.send', { commandId: randomUUID(), threadId, content: { version: 2, segments: [{ kind: 'text', text: 'FRESH_PACKAGE_MESSAGE' }] }, replyToThreadMessageId: null, execution: null })
    assert.equal(sent.commandResult.status, 'applied')
    const snapshot = await active.request('camps.snapshot', { threadId })
    assert.equal(snapshot.messages.filter(message => message.body === 'FRESH_PACKAGE_MESSAGE').length, 1)
    await active.stop(); active = null
    assert.equal((await lstat(join(prepared.dataDir, LOOM_DATABASE))).isFile(), true)
    report.checks.freshDataRootCreated = true
    report.upgrade = 'not_covered_no_baseline'
    console.log(JSON.stringify({ stage: 'fresh-install-only', upgrade: report.upgrade }))
  }
  report.status = 'passed'
  console.log(JSON.stringify({ stage: 'passed', ...report }))
} catch (error) { report.status = 'failed'; report.error = error.message; throw error }
finally {
  if (active) await active.stop().catch(() => undefined)
  await writeFile(join(fixture, 'package-acceptance.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ stage: 'fixture-retained', fixture }))
}

function processHost(directory, extra) {
  const child = spawn(program(directory, 'loom-host'), extra, { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = '', stdout = ''
  child.stderr.on('data', value => { stderr = (stderr + value).slice(-8192) })
  child.stdout.on('data', value => { stdout = (stdout + value).slice(-8192) })
  const closed = new Promise(resolveClosed => child.once('close', (code, signal) => resolveClosed({ code, signal })))
  async function stop(signal) {
    if (child.exitCode === null && child.signalCode === null) { if (signal) child.kill(signal); else child.stdin.end() }
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
    try { assert.deepEqual(await closed, { code: 0, signal: null }, 'Host must settle before exit') } finally { clearTimeout(timer) }
  }
  return { child, stop, closed, output: () => stdout + '\n' + stderr }
}
function launchPipe(directory, runArguments) {
  const host = processHost(directory, runArguments)
  const pending = new Map(); let next = 0
  createInterface({ input: host.child.stdout }).on('line', line => {
    const message = JSON.parse(line), request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id); clearTimeout(request.timer)
    message.error ? request.reject(Error(message.error.message)) : request.resolve(message.result)
  })
  host.closed.then(() => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(Error('Host exited before response: ' + host.output().slice(-4000))) } pending.clear() })
  return {
    ...host, request: (method, params = {}) => new Promise((resolveRequest, rejectRequest) => {
      const id = ++next, timer = setTimeout(() => { pending.delete(id); rejectRequest(Error(`Host request timed out: ${method}`)) }, 30000)
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer }); host.child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }
}
function launchHeadless(administrator) {
  const host = processHost(product, ['run', ...prepared.runArguments, '--web-listen', '127.0.0.1:0', '--web-ui', join(product, 'web-ui'), '--web-token-stdin'])
  host.child.stdin.end(administrator + '\n')
  return {
    ...host, stop: () => host.stop('SIGTERM'), origin: async () => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (host.child.exitCode !== null) throw Error('Host refused startup: ' + host.output().replaceAll(administrator, '[administrator]'))
        if (host.output().includes('Host Core is ready')) { const origin = host.output().match(/origin="(http:\/\/127\.0\.0\.1:\d+)"/)?.[1]; if (origin) return origin }
        await pause(100)
      }
      throw Error('Host readiness timeout')
    }
  }
}

async function copyStoppedFixtureTree(source, destination) {
  // A stopped LOOM runtime view may use execute-only directories. This smoke
  // owns these exact stopped, model-free fixture trees: temporarily add owner
  // directory read permission for copying, then restore source and backup modes.
  const directories = []
  async function visit(relative = '') {
    const path = join(source, relative), info = await lstat(path)
    if (!info.isDirectory()) return
    directories.push({ relative, mode: info.mode & 0o777 })
    await chmod(path, (info.mode & 0o777) | 0o500)
    for (const name of await readdir(path)) await visit(join(relative, name))
  }
  try {
    await visit()
    await cp(source, destination, { recursive: true })
  } finally {
    for (const { relative, mode } of directories.reverse()) {
      await chmod(join(source, relative), mode)
      if (await lstat(join(destination, relative)).then(() => true, () => false)) await chmod(join(destination, relative), mode)
    }
  }
}
