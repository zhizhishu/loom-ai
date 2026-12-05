// Wave3 C-segment evidence cases (C01-C12): cospan local dispatch on the packaged Core.
// Three isolated Host instances, because the cospan transport is fixed per environment
// (cospan_adapter.rs:46-61) and must never be switched underneath a running contract:
//   c          transparent, real CLIs          -> C01/C02/C03/C11
//   c-detached detached_managed, real CLIs      -> C04/C05/C09
//   c-mock     detached_managed, mock codex bin -> C06/C07/C08/C10 (marked simulated)
// The four-way reconciliation takes values from the existing contract fields (receipt,
// executionEvidence, exec spec, on-disk manifest/binary) and is correlated per launchId.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { launchHost, within } from '../../../lib/host-test-client.mjs'
import { coreDataDirectoryArguments } from '../../../lib/runtime-camp-files-root.mjs'
import { startProviderFixture } from './cloud-fixture.mjs'
import { SECRET_MARKERS, writeEvidenceFile } from './manifest.mjs'
import { errorDetails, isSensitiveEnvName, redactText } from './diagnostics.mjs'
import { click, fill } from './cases-w.mjs'

const MODEL = 'deepseek-v4.1-flash'
// Thin local duplicate of cases-r's five-sample parser (no cross-segment import):
// the LAST one-second sample decides orphanhood; early samples may show the kill in flight.
export const RUNTIME_CLI_COMMS = ['codex', 'claude', 'pi', 'dsh', 'deepseek-harness']
export function parseOrphanSamples(text) {
  const samples = []
  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (/^\d{2}:\d{2}:\d{2}$/.test(line.trim())) { samples.push([]); continue }
    const row = parseProcessRows(line)[0]
    if (row && samples.length) samples.at(-1).push(row)
  }
  return samples
}
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** Exact preimage of the frozen tool-projection hash, copied from the Core contract
 * (cospan.rs:460-471 ToolProjection::sha256): canonical lines, lowercase-hex digests. */
export function toolProjectionSha256(projection) {
  const valid = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
  if (projection?.mode === 'none') return createHash('sha256').update('cospan-tool-projection:v2\nmode=none\n').digest('hex')
  if (projection?.mode === 'verified_manifest') {
    const { manifestSha256, permissionProfileSha256 } = projection
    if (!valid(manifestSha256) || !valid(permissionProfileSha256)) throw Error('invalid frozen projection digest')
    return createHash('sha256').update(
      'cospan-tool-projection:v2\nmode=verified_manifest\n' +
      `manifest_sha256=${manifestSha256}\npermission_profile_sha256=${permissionProfileSha256}\n`).digest('hex')
  }
  throw Error('invalid tool projection mode')
}

const CLI_CONTRACT_ENV = ['ROVAI_CODEX_BIN', 'CODEX_BIN', 'ROVAI_DSH_BIN', 'DSH_BIN', 'ROVAI_AGENT_CLI', 'ROVAI_CLI_CONTEXT', 'ROVAI_RUN_TMP', 'LOOM_COSPAN_DISPATCH', 'LOOM_COSPAN_TRANSPORT', 'LOOM_COSPAN_NODE', 'LOOM_COSPAN_ENTRY', 'LOOM_COSPAN_TOOL_DIRS']
/** envPassthrough is a closed channel: model gateway variables only, never contract switches. */
export function validateEnvPassthrough(names) {
  for (const name of names) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw blocked(`Invalid options.c.envPassthrough name: ${name}`)
    if (CLI_CONTRACT_ENV.includes(name)) throw blocked(`envPassthrough may not override the cospan/CLI contract env: ${name}`)
    if (!/^(OCT_|ANTHROPIC_|OPENAI_|DEEPSEEK_)/.test(name)) throw blocked(`envPassthrough is restricted to model gateway variables (OCT_/ANTHROPIC_/OPENAI_/DEEPSEEK_), got ${name}`)
  }
}
/** Values of passthrough names that are genuine credential material. `*_BASE_URL` and the
 * other endpoint/switch names are configuration: their values still reach the Host env but
 * are never treated as secrets (so a URL in a log never forces an evidence refusal). */
export function sensitivePassthroughValues(names, env = process.env) {
  const values = []
  for (const name of Array.isArray(names) ? names : []) {
    if (!isSensitiveEnvName(name)) continue
    const value = env?.[name]
    if (typeof value === 'string' && value.trim().length >= 8) values.push(value)
  }
  return [...new Set(values)]
}
const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
/** The comm a runtime's own CLI can show. dsh runs as `node <pkg>/lib/bin.js`
 * (loom-runtime-entrypoint windows.rs:197), so comm alone can never identify it. */
export const RUNTIME_PROCESS_COMMS = Object.freeze({ 'codex-cli': ['codex'], 'deepseek-harness': ['node', 'dsh', 'MainThread'] })
/** Rows of one `ps -eo pid=,ppid=,comm=` table. Clock headers, banners and `ls` output are
 * never rows, and a table without the ppid column yields no rows at all (loud, never a pass). */
export function parseProcessRows(text) {
  const rows = []
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line)
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), comm: match[3] })
  }
  return rows
}
/** Descendants of one pid INSIDE ONE sample: parent links from two different samples would
 * chain a pid to a stale parent, so callers never merge samples for ancestry. */
const descendantsOf = (rows, rootPid) => {
  const seen = new Set(), queue = [rootPid]
  while (queue.length) {
    const parent = queue.pop()
    for (const row of rows) if (row.ppid === parent && row.pid !== rootPid && !seen.has(row.pid)) { seen.add(row.pid); queue.push(row.pid) }
  }
  return seen
}
/** TRANSPARENT only (C02/C03), where the CLI is a child of the Core Host: evidence must descend
 * from the fixture Host pid and carry the runtime's comm, minus any caller-supplied `known` set. A
 * node outside that tree - the runner's own node, a system node - is never evidence. Detached
 * launches must NOT use this: job-worker.mjs:41-48 spawns the worker detached and unrefs it, so the
 * worker is reparented out of the Host tree. */
export function runtimeCliPids(rows, { rootPid, runtime, known = new Set() }) {
  const comms = RUNTIME_PROCESS_COMMS[runtime]
  assert.ok(Array.isArray(comms), `unknown runtime for process evidence: ${runtime}`)
  assert.ok(Number.isSafeInteger(rootPid) && rootPid > 1, 'fixture Host pid is required for launch-scoped process evidence')
  const inside = descendantsOf(rows, rootPid)
  return rows.filter(row => inside.has(row.pid) && !known.has(row.pid) && comms.includes(row.comm)).map(row => row.pid)
}
/** DETACHED only (C09): the launch pid set from ONE pre-stop sample - the run-bound managed
 * receipt's cleanup.pid (the detached worker, job-worker.mjs:413-415) and every descendant it has
 * at that moment, any comm. Recording the pids here is what makes reparenting harmless later. */
export function launchPids(rows, rootPid) {
  assert.ok(Number.isSafeInteger(rootPid) && rootPid > 1, 'managed receipt cleanup.pid is required for launch-scoped process evidence')
  assert.ok(rows.some(row => row.pid === rootPid), `detached launch worker ${rootPid} is absent from the process table; the orphan check cannot be launch-scoped`)
  return [rootPid, ...descendantsOf(rows, rootPid)]
}
/** Orphans of this launch in the LAST sample: any recorded launch pid still present. An empty
 * recorded set is refused, never a blind pass. */
export function launchOrphans(rows, runPids) {
  assert.ok(Array.isArray(runPids) && runPids.length > 0, 'no launch-scoped process was recorded before the stop click; the orphan check would be blind')
  const recorded = new Set(runPids)
  return rows.filter(row => recorded.has(row.pid))
}
/** The managed receipt of exactly this run - never a global "latest": unique binding.runId, and
 * two receipts claiming the same run are ambiguous, not resolved. */
export function managedReceiptForRun(entries, runId) {
  const hits = [...entries.values()].filter(entry => entry.receipt?.binding?.runId === runId)
  assert.ok(hits.length <= 1, `more than one managed receipt claims run ${runId}; the launch binding is ambiguous`)
  return hits[0] ?? null
}
/** A run-bound launch is usable only once its receipt carries cleanup.pid - the prepared receipt
 * appears BEFORE the CLI spawn is tracked, so an early hit is not yet evidence. */
export function launchReadyForRun(entries, runId) {
  const hit = managedReceiptForRun(entries, runId)
  const pid = hit?.receipt?.cleanup?.pid
  return Number.isSafeInteger(pid) && pid > 1 ? hit : null
}

/** C01 terminal ledger. The command is a raw argv (node + fixed `-e` script + one JSON data
 * argument), never a shell string: parentheses/semicolons in a `sh -c` payload are re-parsed
 * by the recorder's own `sh -c` shellCommand (terminal.mjs) and by any later re-quoting.
 * Same shape as the runner's own c.terminalStatus (run-all.mjs:152), which every segment
 * already relies on. Exported so a pure test pins the exact argv. */
export const C01_ENV_KEYS = ['cospanDispatch', 'cospanTransport', 'cospanNode', 'cospanEntry', 'cospanToolDirs', 'codexCli', 'dshCli', 'envPassthrough', 'piReferenceCommit']
export const C01_ENV_SCRIPT = 'process.stdout.write("C01 launch config keys, values redacted, names in receipt: " + JSON.parse(process.argv[1]).join(" ") + "\\n")'
export function c01LaunchEnvArgv(keys = C01_ENV_KEYS) {
  assert.ok(Array.isArray(keys) && keys.length && keys.every(key => typeof key === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(key)), 'C01 launch config key names must be plain identifiers')
  return [process.execPath, ['-e', C01_ENV_SCRIPT, JSON.stringify(keys)]]
}

/** Thin codex-protocol mock (line C fixture protocol, t22c:673). ok: full accepted
 * sequence (frozen-then-tampered); no-accept: unbound ids (acceptance unproven);
 * truncate: streams stay open, completion never arrives. */
export function mockCliSource(variant, markerPath) {
  const tail = variant === 'ok'
    ? `  for (const e of [{type:'thread.started',thread_id:'native-s'},{type:'turn.started',turn_id:'native-t'},{type:'item.completed',item:{type:'agent_message',text:'mock 冻结前正常回复'}},{type:'turn.completed',turn_id:'native-t'}]) console.log(JSON.stringify(e)); process.exit(0)`
    : variant === 'no-accept'
      ? `  for (const e of [{type:'thread.started',thread_id:'s'},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text:'mock 未绑定接受回执'}},{type:'turn.completed'}]) console.log(JSON.stringify(e)); process.exit(0)`
      : `  console.log(JSON.stringify({type:'thread.started',thread_id:'native-s'})); console.log(JSON.stringify({type:'turn.started',turn_id:'native-t'})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'mock 截断前缀'}})); const hold = setInterval(() => {}, 1000); setTimeout(() => { clearInterval(hold); process.exit(0) }, 1500)`
  // The app-server dialect: the same three variants in the pinned v2 envelopes.
  // `no-accept` proves a session but NEVER a native turn id (the turn/start response and
  // every notification carry true-shaped but empty turn objects), and `truncate` never
  // emits turn/completed.
  const threadId = variant === 'no-accept' ? 's' : 'native-s'
  const turnStartResult = variant === 'no-accept' ? '{ turn: {} }' : "{ turn: { id: 'native-t' } }"
  const notifications = variant === 'ok'
    ? [`      notify('turn/started', { threadId: 'native-s', turn: { id: 'native-t' } })`,
        `      notify('item/completed', { threadId: 'native-s', turnId: 'native-t', item: { id: 'mock-message', type: 'agentMessage', text: 'mock 冻结前正常回复' } })`,
        `      notify('turn/completed', { threadId: 'native-s', turn: { id: 'native-t', status: 'completed', items: [{ id: 'mock-message', type: 'agentMessage', text: 'mock 冻结前正常回复' }] } })`].join('\n')
    : variant === 'no-accept'
      ? [`      notify('turn/started', { threadId: 's', turn: {} })`,
          `      notify('item/completed', { threadId: 's', item: { id: 'mock-message', type: 'agentMessage', text: 'mock 未绑定接受回执' } })`,
          `      notify('turn/completed', { threadId: 's', turn: { status: 'completed', items: [{ id: 'mock-message', type: 'agentMessage', text: 'mock 未绑定接受回执' }] } })`].join('\n')
      : [`      notify('turn/started', { threadId: 'native-s', turn: { id: 'native-t' } })`,
          `      notify('item/completed', { threadId: 'native-s', turnId: 'native-t', item: { id: 'mock-message', type: 'agentMessage', text: 'mock 截断前缀' } })`,
          `      setTimeout(() => process.exit(0), 1500)`].join('\n')
  // The only filesystem write of the app-server branch: the started marker, and only as
  // the FIRST turn/start action. Discovery (initialize/account/read/model/list) never
  // writes it, so C06's tamper check cannot be satisfied by the probe itself.
  const startedMarker = "if (markerPath) require('node:fs').writeFileSync(markerPath, 'started\\n')"
  return `#!/usr/bin/env node
const markerPath = ${JSON.stringify(markerPath ?? null)}
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('codex-cli 0.100.0'); process.exit(0) }
if (args.includes('--help')) { console.log('exec --json --sandbox --config --model app-server'); process.exit(0) }
if (args.includes('generate-json-schema')) {
  const path = require('node:path'), fs = require('node:fs')
  const out = args[args.indexOf('--out') + 1]
  fs.mkdirSync(path.join(out, 'v2'), { recursive: true })
  for (const [name, tokens] of Object.entries({ 'ClientRequest.json': ['model/list','thread/start','thread/resume','runtimeWorkspaceRoots','turn/start','turn/interrupt'], 'ServerNotification.json': ['item/agentMessage/delta','turn/completed'], 'ServerRequest.json': ['item/commandExecution/requestApproval','item/fileChange/requestApproval'] })) fs.writeFileSync(path.join(out, name), JSON.stringify(tokens))
  for (const name of ['ThreadStartResponse.json','TurnStartResponse.json','ItemStartedNotification.json']) fs.writeFileSync(path.join(out, 'v2', name), '{}')
  process.exit(0)
}
if (args.includes('app-server')) {
  const readline = require('node:readline')
  const sandboxTypes = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
  const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
  const notify = (method, params) => send({ method, params })
  const lines = readline.createInterface({ input: process.stdin })
  // The worker keeps stdin open until turn/completed and then closes it: exit 0 on EOF.
  lines.on('close', () => process.exit(0))
  lines.on('line', line => {
    const request = JSON.parse(line)
    if (request.id === undefined) return
    const reply = result => send({ id: request.id, result })
    if (request.method === 'initialize') return reply({ userAgent: 'fixture' })
    if (request.method === 'account/read') return reply({ account: null, requiresOpenaiAuth: false })
    if (request.method === 'model/list') return reply({ data: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture', isDefault: true, supportedReasoningEfforts: [] }], nextCursor: null })
    if (request.method === 'thread/start') {
      const requested = (request.params && request.params.sandbox) || 'workspace-write'
      reply({ thread: { id: '${threadId}' }, sandbox: { type: sandboxTypes[requested] || 'workspaceWrite' } })
      return notify('thread/started', { thread: { id: '${threadId}' } })
    }
    if (request.method === 'turn/start') {
      ${startedMarker}
      reply(${turnStartResult})
${notifications}
      return
    }
    send({ id: request.id, error: { code: -32601, message: 'unsupported fixture app-server request: ' + String(request.method) } })
  })
} else {
  if (!args.includes('exec')) process.exit(8)
  ${startedMarker}
  process.stdin.resume()
  process.stdin.on('end', () => {
${tail}
  })
}
`
}

// Right-half live transcript panel (same thin overlay as cases-r; browser.mjs untouched).
// The overlay also shrinks the document to the left half so the real product UI is never
// obscured; installed as a new-document script too, so navigation cannot lose it.
const panelSource = title => `(() => {
  if (window.__wave3TranscriptPanel) return
  document.documentElement.style.setProperty('width', '50vw', 'important')
  const root = document.createElement('div')
  root.setAttribute('data-wave3-transcript-panel', '')
  root.style.cssText = 'position:fixed!important;top:0!important;right:0!important;width:50vw!important;height:100vh!important;background:#111!important;color:#ddd!important;z-index:2147483646!important;font:12px/16px monospace!important;padding:10px!important;box-sizing:border-box!important;overflow:hidden!important;pointer-events:none!important;'
  const head = document.createElement('div')
  head.textContent = ${JSON.stringify(title)}
  head.style.cssText = 'color:#ffec99;font-weight:bold;border-bottom:1px solid #555;padding-bottom:4px;margin-bottom:6px;'
  const pre = document.createElement('pre')
  pre.style.cssText = 'margin:0;white-space:pre-wrap;word-break:break-all;'
  root.append(head, pre)
  document.documentElement.append(root)
  window.__wave3TranscriptPanel = { pre,
    append(text) { const lines = (pre.textContent + text).split('\\n'); pre.textContent = lines.slice(-22).join('\\n') },
    remove() { root.remove(); document.documentElement.style.removeProperty('width'); delete window.__wave3TranscriptPanel } }
})()`
const C_PANEL_TITLE = 'C · cospan TERMINAL TRANSCRIPT (live)'
const C_WINDOW = ['C04', 'C06', 'C07', 'C08', 'C09']
const C_CHAPTERS = ['C04', 'C06', 'C07', 'C09']

/** Local-side live transcript. Every byte is checked BEFORE it lands on disk; only
 * minimal non-sensitive fields are collected (user/pid/ppid/etime/comm — never argv).
 * Spawn errors and child exit are tracked; cleanup kills the whole process group. */
export async function startWatch(c, { script, logName, panel = true }) {
  await mkdir(join(c.out, 'terminal'), { recursive: true })
  const logPath = join(c.out, 'terminal', logName)
  let transcript = '', unsafe = null, spawnFailed = null, exitCode
  let tail = '' // markers can straddle chunk boundaries; carry a fixed 63-byte tail
  let writeQueue = Promise.resolve(), writeFailed = null
  const killTree = signal => {
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch {} }
  }
  const child = spawn('sh', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  child.on('error', error => { spawnFailed = error.message })
  child.stderr.resume()
  child.on('close', code => { exitCode = code })
  child.stdout.on('data', chunk => {
    if (unsafe) return
    const text = tail + chunk.toString('utf8')
    tail = text.slice(-63)
    if ([...SECRET_MARKERS, ...c.secrets].some(secret => text.includes(secret))) {
      unsafe = 'Unsafe live transcript refused'
      killTree('SIGTERM')
      return
    }
    transcript += chunk.toString('utf8')
    writeQueue = writeQueue.then(() => appendFile(logPath, chunk)).catch(error => { writeFailed = writeFailed ?? error })
    if (panel) c.browser.evaluate(`window.__wave3TranscriptPanel?.append(${JSON.stringify(chunk.toString('utf8'))})`).catch(() => {})
  })
  const stop = async () => {
    killTree('SIGTERM')
    const deadline = Date.now() + 3000
    while (exitCode === undefined && Date.now() < deadline) await sleep(50)
    if (exitCode === undefined) killTree('SIGKILL')
    await writeQueue // flush pending appends; an I/O failure must NOT be swallowed
    if (writeFailed) throw writeFailed
    if (unsafe) throw Error(unsafe)
    if (spawnFailed) throw Error(`watch spawn failed: ${spawnFailed}`)
    return logPath
  }
  c.cleanups.push(stop)
  return { logPath, offset: () => transcript.length, deltaText: async from => transcript.slice(from), stop }
}

/** One packaged-Host instance. close() is registered BEFORE launch and is idempotent;
 * it closes whatever Host object the fixture currently holds, so restarts are covered.
 * mockCodex: the codex bin slot is the instance's own staged mock file. */
async function launchCFixture(c, label, { detached, mockCodex } = {}) {
  const config = c.options.c
  if (!config || typeof config !== 'object') {
    blocked('C fixture missing: supply options.c {hostBinary, uiDirectory, cospanDispatch?, cospanTransport?, cospanNode?, cospanEntry?, cospanToolDirs?, codexCli?, dshCli?, envPassthrough?, piBaselineCommit?}')
  }
  if (process.platform !== 'linux') blocked('C evidence requires the packaged Linux Host runner')
  if (!c.options.browser) blocked('Supply --browser Chromium executable for C product-UI evidence')
  for (const key of ['hostBinary', 'uiDirectory']) {
    if (typeof config[key] !== 'string' || !config[key]) blocked(`Supply options.c.${key}`)
  }
  if (detached) {
    if (String(config.cospanDispatch) !== '1') blocked('Supply options.c.cospanDispatch="1" for the detached instance')
    for (const key of ['cospanTransport', 'cospanNode', 'cospanEntry', 'cospanToolDirs']) {
      if (typeof config[key] !== 'string' || !config[key]) blocked(`Supply options.c.${key} (cospan_adapter.rs gates, never guessed)`)
    }
  }
  const root = join(c.out, `repo-${label}`), home = join(root, 'home'), data = join(root, 'core'), bin = join(root, 'bin')
  const codexPath = mockCodex ? join(bin, 'codex') : config.codexCli
  await mkdir(home, { recursive: true, mode: 0o700 })
  await mkdir(data, { mode: 0o700 })
  await mkdir(bin, { recursive: true, mode: 0o700 })
  const passthroughNames = Array.isArray(config.envPassthrough) ? config.envPassthrough : []
  validateEnvPassthrough(passthroughNames)
  const passedEnv = {}
  // Only real credential values become secrets; *_BASE_URL stays plain configuration.
  c.secrets.push(...sensitivePassthroughValues(passthroughNames))
  for (const name of passthroughNames) {
    const value = process.env[name]
    if (value !== undefined) passedEnv[name] = value
  }
  const detachedAmbientHidden = new Set(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'])
  const hostPassedEnv = detached
    ? (mockCodex ? {} : Object.fromEntries(Object.entries(passedEnv).filter(([k]) => !detachedAmbientHidden.has(k))))
    : passedEnv
  const detachedOverlay = {}
  if (detached && !mockCodex) {
    for (const k of ['OCT_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL']) {
      if (typeof passedEnv[k] === 'string' && passedEnv[k].length > 0) detachedOverlay[k] = passedEnv[k]
    }
    if (process.env.CODEX_HOME) detachedOverlay.CODEX_HOME = process.env.CODEX_HOME
    detachedOverlay.DSH_HOME = process.env.DSH_HOME || join(data, 'runtime-home', 'dsh')
  }
  const provider = await startProviderFixture()
  let closed = false
  const fixture = { label, config, root, home, data, bin, host: null, provider, origin: null, claimCode: null, launchArgs: null, env: null, detachedOverlay, close: null,
    // Read-only lifecycle state: ensureTransparent must never hand out a fixture whose Host is gone.
    get closed() { return closed } }
  const close = async () => {
    if (closed) return
    closed = true
    let failure = null
    try { await fixture.host?.close() } catch (error) { failure = failure ?? error }
    try { await provider.close() } catch (error) { failure = failure ?? error }
    try { await rm(root, { recursive: true, force: true }) } catch (error) { failure = failure ?? error }
    if (failure) throw failure
  }
  fixture.close = close
  c.cleanups.push(close)
  const env = {
    HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    LOOM_DEPLOYMENT_MODE: 'server', LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1',
    LOOM_OWNER_GITHUB_ID: '4242', LOOM_OWNER_GITHUB_LOGIN: 'fixture-owner',
    LOOM_GITHUB_CLIENT_ID: provider.clients.github.id, LOOM_GITHUB_CLIENT_SECRET: provider.clients.github.secret,
    LOOM_GITHUB_OAUTH_BASE_URL: provider.origin, LOOM_GITHUB_API_BASE_URL: provider.origin,
    LOOM_GOOGLE_CLIENT_ID: provider.clients.google.id, LOOM_GOOGLE_CLIENT_SECRET: provider.clients.google.secret,
    LOOM_GOOGLE_OAUTH_BASE_URL: provider.origin, LOOM_GOOGLE_API_BASE_URL: provider.origin,
    LANG: 'C', TZ: 'UTC',
    PI_CODING_AGENT_DIR: join(data, 'runtime-home', 'pi'),
    DSH_HOME: (!mockCodex && process.env.DSH_HOME) || join(data, 'runtime-home', 'dsh'),
    ...(!mockCodex && process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
    ...(detached ? { LOOM_COSPAN_DISPATCH: '1', LOOM_COSPAN_TRANSPORT: config.cospanTransport, LOOM_COSPAN_NODE: config.cospanNode, LOOM_COSPAN_ENTRY: config.cospanEntry, LOOM_COSPAN_TOOL_DIRS: config.cospanToolDirs } : {}),
    ...(config.piRuntimeRoot ? { ROVAI_EMBEDDED_PI_ROOT: config.piRuntimeRoot } : {}),
    ...(config.dshRuntimeRoot && !mockCodex ? { ROVAI_EMBEDDED_DSH_ROOT: config.dshRuntimeRoot } : {}),
    ...((mockCodex || config.codexCli) ? { ROVAI_CODEX_BIN: codexPath, CODEX_BIN: codexPath } : {}),
    ...(config.dshCli && !mockCodex ? { ROVAI_DSH_BIN: config.dshCli, DSH_BIN: config.dshCli } : {}),
    ...hostPassedEnv
  }
  const launchArgs = [...coreDataDirectoryArguments(data, { homeDirectory: home }), '--skill-library-root', join(data, 'skills'), '--mcp-config-path', join(data, 'mcp.json')]
  fixture.env = env
  fixture.launchArgs = launchArgs
  fixture.host = launchHost(config.hostBinary, launchArgs, { cwd: root, env, requestTimeoutMs: 60000 })
  try {
    await within(fixture.host.ready, 90000, 'Core readiness')
    const web = await fixture.host.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory: config.uiDirectory })
    fixture.origin = web.origin
    fixture.claimCode = await within((async () => {
      const deadline = Date.now() + 29000
      while (Date.now() < deadline) {
        const match = /one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(fixture.host.stderr())
        if (match) return match[1]
        await sleep(25)
      }
      throw Error('Claim code unavailable')
    })(), 30000, 'claim readiness')
    c.secrets.push(fixture.claimCode)
  } catch (error) {
    // Retain the real startup failure: Core stderr tail plus the redacted error facts are
    // written to a local JSON log and registered as evidence; only exact credential values
    // and the one-time claim code are replaced. Missing assets still block.
    const fixtureSecrets = [provider.clients.github.secret, provider.clients.google.secret]
    const claimCodePattern = /(one-time Owner GitHub claim code:\s*)[A-Za-z0-9_-]+/g
    let hostStderrTail = ''
    try {
      hostStderrTail = redactText(String(fixture.host?.stderr?.() ?? '').slice(-8192), fixtureSecrets)
        .replace(claimCodePattern, '$1[REDACTED]')
    } catch { /* Core stderr is diagnostic only */ }
    let details
    try {
      details = JSON.parse(JSON.stringify(errorDetails(error, fixtureSecrets)).replace(claimCodePattern, '$1[REDACTED]'))
    } catch { details = { name: 'Error', message: 'C fixture startup failed' } }
    let diagnosticsPath = null
    try {
      await mkdir(join(c.out, 'logs'), { recursive: true })
      diagnosticsPath = join(c.out, 'logs', `c-fixture-startup-${label}.json`)
      await writeFile(diagnosticsPath, JSON.stringify({ at: new Date().toISOString(), fixture: 'c', label, error: details, hostStderrTail }, null, 2) + '\n')
      c.addFile?.(diagnosticsPath)
    } catch { diagnosticsPath = null }
    await close()
    throw Object.assign(blocked(`C fixture startup failed${diagnosticsPath ? `; diagnostics: ${diagnosticsPath}` : ''}`), { details, diagnosticsPath, cause: error })
  }
  return fixture
}

async function discoverReady(fixture, kind) {
  const deadline = Date.now() + 30000
  let lastCheckAt = 0
  while (!(await fixture.host.request('runtime.installations.list')).some(row => row.adapterKind === kind && row.snapshot?.probeStatus === 'ready')) {
    assert.ok(Date.now() < deadline, `supplied ${kind} executable did not pass the real Core discovery`)
    if (Date.now() - lastCheckAt >= 1500) {
      lastCheckAt = Date.now()
      const check = await fixture.host.request('runtime.product.check', { runtimeKind: kind }).catch(() => null)
      if (check?.ready === true) continue
    }
    await sleep(200)
  }
}

/** Drop the transparent fixture cache and its room/model memo. `c.cProvision` is keyed by
 * fixture label, so a room provisioned against the retired Host/root must never be handed
 * to a later case (C11) as if it still lived in the new Host. */
function forgetTransparentFixture(c, fixture) {
  if (c.cFixture === fixture) c.cFixture = null
  if (typeof fixture?.label === 'string' && c.cProvision && typeof c.cProvision === 'object') delete c.cProvision[fixture.label]
}

/** Retire ONLY the owned transparent fixture (label 'c') and every cache that pointed into
 * its Host/data root. C02/C03's transparent relay keeps its CLI alive inside repo-c after
 * the run settles, so that process can still be present when C09 starts its GLOBAL
 * named-comm orphan watch; the watch rule itself stays global and unchanged, so our own
 * process has to be gone instead. close() is idempotent, so the LIFO runner cleanup runs it
 * again harmlessly. The shared evidence browser and the continuous C recording are NOT
 * touched: only the Host, the OAuth provider fixture and repo-c are closed/removed. C11 later
 * calls ensureTransparent again and must build a fresh Host, never reuse the closed object. */
export async function retireTransparentFixture(c) {
  const fixture = c.cFixture ?? null
  if (!fixture) return null
  // Drop the cache BEFORE awaiting close: a close failure must not leave a dead Host cached.
  forgetTransparentFixture(c, fixture)
  await fixture.close()
  return fixture
}

export async function ensureTransparent(c, launch = launchCFixture) {
  // A closed fixture is never a cache hit (C09 retires it before its orphan watch): drop it
  // and its rooms so this call launches a fresh Host for C11.
  if (c.cFixture?.closed) forgetTransparentFixture(c, c.cFixture)
  if (c.cFixture) {
    if (!c.cBrowser) c.cBrowser = await c.newBrowser('c-main')
    c.browser = c.cBrowser
    return c.cFixture
  }
  const config = c.options.c
  c.cFixture = await launch(c, 'c', { detached: false })
  const supplied = [['codex-cli', 'codexCli'], ['deepseek-harness', 'dshCli']].filter(([, key]) => config[key])
  if (supplied.length) {
    for (const [, key] of supplied) {
      if (!(await stat(config[key]).catch(() => null))) blocked(`options.c.${key} file not found`)
    }
    await c.cFixture.host.request('runtime.discovery.rescan', { interactiveShell: false })
    for (const [kind] of supplied) await discoverReady(c.cFixture, kind)
  }
  if (!c.cBrowser) c.cBrowser = await c.newBrowser('c-main')
  c.browser = c.cBrowser
  return c.cFixture
}

async function ensureDetached(c) {
  if (c.cDetached) {
    if (!c.cBrowser) c.cBrowser = await c.newBrowser('c-main')
    c.browser = c.cBrowser
    return c.cDetached
  }
  const config = c.options.c
  c.cDetached = await launchCFixture(c, 'c-detached', { detached: true })
  if (config.codexCli || config.dshCli) {
    if (config.codexCli && !(await stat(config.codexCli).catch(() => null))) blocked('options.c.codexCli file not found')
    if (config.dshCli && !(await stat(config.dshCli).catch(() => null))) blocked('options.c.dshCli file not found')
    await c.cDetached.host.request('runtime.discovery.rescan', { interactiveShell: false })
    if (config.codexCli) await discoverReady(c.cDetached, 'codex-cli')
    if (config.dshCli) await discoverReady(c.cDetached, 'deepseek-harness')
  }
  if (!c.cBrowser) c.cBrowser = await c.newBrowser('c-main')
  c.browser = c.cBrowser
  return c.cDetached
}

/** Mock instance: the codex bin slot IS the staged mock file, so the Core can only pick
 * the mock; variants are swapped by rewriting that one file and rescanning. */
async function ensureMockFixture(c, variant) {
  if (!c.cMock) {
    c.cMock = await launchCFixture(c, 'c-mock', { detached: true, mockCodex: true })
  }
  if (!c.cBrowser) c.cBrowser = await c.newBrowser('c-main')
  c.browser = c.cBrowser
  const mockPath = join(c.cMock.bin, 'codex')
  if (c.cMock.variant !== variant) {
    await writeFile(mockPath, mockCliSource(variant, join(c.cMock.bin, 'mock-started.marker')))
    chmodSync(mockPath, 0o755)
    c.cMock.variant = variant
  }
  await c.cMock.host.request('runtime.discovery.rescan', { interactiveShell: false })
  await discoverReady(c.cMock, 'codex-cli')
  return c.cMock
}

async function navigate(c, fixture, suffix = '') { await c.browser.navigate(fixture.origin + '/' + suffix) }

async function ownerUi(c, fixture) {
  fixture.provider.select('owner')
  await navigate(c, fixture, '')
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])") || (!!document.querySelector(".web-login") && !document.querySelector(".web-login-pending"))', 20000)
  if (await c.browser.evaluate('!!document.querySelector(".web-authenticated-shell:not([hidden])")')) return
  await fill(c, '.web-login input[type=password]', fixture.claimCode)
  await click(c, '使用 GitHub 认领并绑定管理员')
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  fixture.ownerClaimed = true
}

async function provisionRoom(c, fixture, kind, label) {
  c.cProvision ??= {}
  c.cProvision[fixture.label] ??= {}
  if (c.cProvision[fixture.label][label]) return c.cProvision[fixture.label][label]
  const workspace = join(fixture.root, `ws-${label.toLowerCase()}`)
  await mkdir(workspace, { recursive: true })
  if (!(await stat(join(workspace, '.git')).catch(() => null))) {
    await writeFile(join(workspace, 'README.md'), `seed ${label}\n`)
    execFileSync('git', ['-C', workspace, 'init', '-b', 'main'], { stdio: 'ignore' })
    execFileSync('git', ['-C', workspace, 'add', 'README.md'], { stdio: 'ignore' })
    execFileSync('git', ['-C', workspace, '-c', 'user.name=LOOM', '-c', 'user.email=loom@invalid', 'commit', '-m', 'init'], { stdio: 'ignore' })
  }
  const created = await fixture.host.request('members.create', { commandId: randomUUID(), command: {
    displayName: `${label} 助手`, teamRole: 'Builder', professionalResponsibilities: 'Wave3 C-segment evidence.',
    personalityTraits: ['Careful'], workingPrinciples: 'Keep complete evidence.', growthTopic: '' } })
  assert.equal(created.status, 'applied', `members.create refused for ${label}`)
  const agentId = created.payload.agentId
  const profile = await fixture.host.request('members.get', { agentId })
  if (kind === 'pi' || (kind === 'deepseek-harness' && fixture.label !== 'c-mock')) {
    const snap = await fixture.host.request('pi.modelProvider.get')
    await fixture.host.request('pi.modelProvider.save', { baseUrl: 'https://oct.agent-ai.vip/v1', modelId: MODEL, api: 'openai-completions', keyRevision: snap.keyRevision ?? 0 })
  }
  const detachedModel = fixture.label !== 'c' && kind !== 'pi'
  const overlay = (detachedModel && fixture.label !== 'c-mock') ? { ...(fixture.detachedOverlay ?? {}) } : {}
  const configured = await fixture.host.request('members.runtime.set', { commandId: randomUUID(), command: {
    agentId, expectedVersion: profile.version, adapterKind: kind,
    model: detachedModel ? { mode: 'runtime_default', options: {} } : { mode: 'explicit', modelId: kind === 'pi' ? `pi://model?provider=loom&id=${MODEL}` : kind === 'deepseek-harness' ? JSON.stringify(['relay', MODEL]) : MODEL, options: {} },
    permissions: { adapterKind: kind, schemaVersion: 1, values: kind === 'pi' ? { loom_file_access: 'workspace_read_write' } : { sandbox_mode: 'workspace-write', approval_policy: 'never' } },
    ...(Object.keys(overlay).length > 0 ? { environment: { expectedRevision: 0, json: JSON.stringify(overlay), inheritCommon: true } } : {}) } })
  assert.equal(configured.status, 'applied', `members.runtime.set refused for ${label}`)
  const camp = await fixture.host.request('camps.create', { commandId: randomUUID(), name: `${label} 房间`, workspace: { projectPath: workspace }, memberAgentIds: [agentId], defaultLeadAgentId: agentId, collaborationMode: 'peer' })
  assert.equal(camp.status, 'applied', `camps.create refused for ${label}`)
  const room = { agentId, threadId: camp.payload.threadId, workspace, name: `${label} 房间`, kind }
  await fixture.host.request('runtime.discovery.rescan', { interactiveShell: false })
  c.cProvision[fixture.label][label] = room
  return room
}

async function openRoom(c, fixture, title) {
  await navigate(c, fixture, '')
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 20000)
  await c.browser.click(`[...document.querySelectorAll('.ln-conversation-row')].find(e=>e.textContent.includes(${JSON.stringify(title)}))`)
  await c.browser.wait('document.querySelector(".ln-composer textarea")')
}

async function sendComposer(c, text) {
  await fill(c, '.ln-composer textarea', text)
  await click(c, '发送消息')
}

async function pollSettled(c, fixture, threadId, { timeoutSeconds = 180, onRunning } = {}) {
  const deadline = Date.now() + timeoutSeconds * 1000
  let snapshot, psTaken = false
  do {
    snapshot = await fixture.host.request('camps.snapshot', { threadId })
    const runs = snapshot.agentRuns ?? []
    if (!psTaken && onRunning && runs.some(run => run.status === 'running')) { await onRunning(); psTaken = true }
    if (runs.length && runs.every(run => TERMINAL.has(run.status))) break
    assert.ok(Date.now() < deadline, 'Core run did not settle')
    await sleep(500)
  } while (true)
  return snapshot
}

/** Actual cospan private layout (cospan_adapter.rs:62, cospan.rs:1324-1327): every
 * dispatch gets its own managed home <data>/cospan/<dispatch-uuid> with specs/ and
 * launches/ beneath it. The Host process HOME (fixture.env.HOME) is a different
 * directory and must never be mixed with it. */
async function cospanHomes(fixture) {
  const parent = join(fixture.data, 'cospan')
  return (await readdir(parent).catch(() => [])).map(entry => join(parent, entry))
}

/** Correlated read: receipts keyed by launchId from the real cospan private tree,
 * never a global "latest". */
async function collectManagedReceipts(fixture) {
  const found = new Map()
  for (const home of await cospanHomes(fixture)) {
    for (const launch of await readdir(join(home, 'launches')).catch(() => [])) {
      const path = join(home, 'launches', launch, 'managed-receipt.json')
      if (!(await stat(path).catch(() => null))) continue
      try {
        const receipt = JSON.parse(await readFile(path, 'utf8'))
        found.set(receipt.binding?.launchId ?? launch, { path, launchId: receipt.binding?.launchId ?? launch, receipt })
      } catch {}
    }
  }
  return found
}

async function readManagedReceipt(fixture, launchId) {
  assert.ok(/^[A-Za-z0-9_-]+$/.test(launchId ?? ''), 'launch binding missing an id')
  const hit = (await collectManagedReceipts(fixture)).get(launchId)
  assert.ok(hit, `managed receipt missing for launch ${launchId} under ${join(fixture.data, 'cospan')}`)
  return hit.receipt
}

/** Arming the spec observation MUST happen before the dispatch: the frozen exec spec
 * lives at <data>/cospan/<dispatch-uuid>/specs/<uuid>.json and is dropped when the run
 * ends (PromptFile, cospan.rs:1598-1604), so capturing after settlement can never see
 * it. Returns a promise (polls until the deadline) carrying SAFE contract fields only;
 * prompt material is never copied or persisted. fs/sleep are injectable so the ARM
 * BEFORE DISPATCH ordering is verifiable in pure tests. */
export function armSpecCapture({ listHomes, readDir, readFile: readJson, sleep: delay, deadlineMs = 30000 }) {
  // Two phases, both observable by the caller: `ready` is the baseline enumeration and MUST
  // be awaited before the dispatch (otherwise the spec written by the dispatch can land in
  // the baseline set and be skipped forever), `promise` polls for a spec that is not in it.
  const ready = (async () => {
    const before = new Set()
    for (const home of await listHomes()) {
      for (const entry of await readDir(join(home, 'specs')).catch(() => [])) before.add(join(home, 'specs', entry))
    }
    return before
  })()
  // The thinnest stop channel: a caller whose dispatch (or settlement poll) failed must not
  // leave a background poll running against a fixture that cleanup is about to delete.
  let stopped = false
  const run = (async () => {
    const before = await ready
    const deadline = Date.now() + deadlineMs
    while (Date.now() < deadline) {
      if (stopped) throw Error('spec capture stopped before a spec was observed')
      for (const home of await listHomes()) {
        for (const entry of await readDir(join(home, 'specs')).catch(() => [])) {
          const path = join(home, 'specs', entry)
          if (before.has(path)) continue
          try {
            const raw = JSON.parse(await readJson(path, 'utf8'))
            if (raw.contractVersion === 'cospan-managed-detached:v2' && raw.launchId) {
              return { home, path, contractVersion: raw.contractVersion, launchId: raw.launchId,
                executionEpoch: raw.executionEpoch, runId: raw.runId, target: raw.target,
                toolProjection: raw.toolProjection, executableSha256: raw.executableSha256 }
            }
          } catch {}
        }
      }
      if (stopped) throw Error('spec capture stopped before a spec was observed')
      await delay(50)
    }
    throw Error('exec spec not observed under <data>/cospan/*/specs during the run; the frozen-contract reconciliation cannot be performed')
  })()
  // Pre-armed: a caller that fails before awaiting `promise` must never leak its rejection.
  run.catch(() => {})
  return { ready: ready.then(() => undefined), promise: run, stop: () => { stopped = true } }
}

/** One bounded contract token (status, terminal reason code, failure code) for an evidence
 * message. This is a bounded-SYNTAX filter on known contract fields, not secret detection:
 * a value with whitespace, quoting, path/URL punctuation or an over-long shape is replaced by
 * `none`, so a long raw reason never lands in the case error verbatim. */
function safeContractToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(value) ? value : null
}

/** Settlement and the frozen-spec capture, awaited CONCURRENTLY but judged separately.
 * The capture promise is observed immediately with both handlers (`ok:false` keeps ANY
 * rejection value by identity, falsy included): a capture that fails before the settlement
 * ends is neither an unhandled rejection nor lost behind `Promise.all`'s first rejection.
 * A Run that ends `failed`/`cancelled` IS this case's failure: the capture stops at once (a
 * poll would outlive the fixture cleanup), the observed outcome settles, and the best-effort
 * `agentRuns.diagnostic.get` is reduced to its failure CODE. A succeeded settlement must
 * still hand over the frozen spec: its capture rejection is rethrown unchanged, never
 * suppressed, and an absent spec is never accepted. */
export async function awaitDetachedSettlementAndSpec({ pollSettlement, specCapture, fetchDiagnostic, caseId }) {
  const observed = specCapture.promise.then(spec => ({ ok: true, spec }), error => ({ ok: false, error }))
  let snapshot
  try {
    snapshot = await pollSettlement()
  } catch (error) {
    // The settlement itself failed: stop the poll that fixture cleanup would race, settle the
    // observation, and rethrow the very same error to the caller.
    specCapture.stop()
    await observed
    throw error
  }
  const run = (snapshot?.agentRuns ?? []).at(-1)
  if (run?.status !== 'succeeded') {
    specCapture.stop()
    await observed
    // Best effort: an absent/failing diagnostic never replaces the Run outcome below.
    let diagnostic = null
    if (run?.id) { try { diagnostic = await fetchDiagnostic(run.id) } catch {} }
    assert.fail(`${caseId} detached run did not succeed: status=${safeContractToken(run?.status) ?? 'none'} terminalReasonCode=${safeContractToken(run?.terminalReasonCode) ?? 'none'} diagnosticCode=${safeContractToken(diagnostic?.failure?.code) ?? 'none'}`)
  }
  const outcome = await observed
  // The discriminated outcome, not a truthiness test: a falsy rejection value (null, 0, '') is
  // still a capture failure and must never degrade into the missing-spec assertion below.
  if (!outcome.ok) throw outcome.error
  if (!outcome.spec || typeof outcome.spec !== 'object') assert.fail(`${caseId} detached settlement succeeded without a frozen exec spec: the contract reconciliation cannot be performed`)
  return { snapshot, spec: outcome.spec }
}

function parseEvidenceOutput(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return {} }
  }
  return value && typeof value === 'object' ? value : {}
}

/** Four-way reconciliation, contract fields only; every item is mandatory.
 * 1 contractVersion v2; 2 executableSha256 vs live frozen binary; 3 toolProjectionSha256
 * across receipt + executionEvidence + exec spec, with the projection manifest's own
 * on-disk sha; 4 final bytes: receipt sha = evidence sha = managed-final.bin = UI text. */
export function assertFourWayReconciliation({ receipt, evidence, spec, runId, computedToolProjectionSha256, executableSha256, manifestSha256, uiText }) {
  assert.ok(receipt, 'managed receipt missing')
  assert.equal(receipt.contractVersion, 'cospan-managed-detached:v2', 'contractVersion must be v2')
  assert.equal(receipt.binding?.executableSha256, executableSha256, 'executableSha256 differs from the live frozen binary')
  assert.ok(spec, 'frozen exec spec was not captured during the run; the projection reconciliation is impossible')
  assert.equal(spec.toolProjection?.mode, 'verified_manifest', 'detached v2 requires the verified projection manifest')
  // The projection hash must be RECOMPUTED from the frozen toolProjection and equal the
  // receipt and evidence contract fields (cospan.rs:460-471 preimage).
  assert.ok(/^[a-f0-9]{64}$/.test(computedToolProjectionSha256 ?? ''), 'recomputed toolProjectionSha256 missing')
  assert.equal(computedToolProjectionSha256, receipt.binding?.toolProjectionSha256, 'recomputed toolProjectionSha256 differs from the receipt binding')
  // evidence kind/authority are checked BEFORE touching payload.output.
  assert.ok(evidence?.payload?.kind === 'cospan_managed_terminal' && evidence.payload?.sourceAuthority === 'core', 'Core-owned managed terminal evidence missing')
  const output = parseEvidenceOutput(evidence.payload.output)
  assert.ok(output.binding, 'execution evidence output binding missing')
  // runId/epoch/launchId must agree across spec, receipt binding and evidence output.
  assert.equal(spec.launchId, output.binding.launchId, 'launchId drift between exec spec and execution evidence')
  assert.equal(spec.launchId, receipt.binding?.launchId, 'launchId drift between exec spec and managed receipt')
  assert.equal(spec.executionEpoch, receipt.binding?.executionEpoch, 'executionEpoch drift between exec spec and managed receipt')
  // Strict: every binding field must carry THIS run's identity. A `?? spec.runId` fallback
  // would silently accept an absent evidence field, so absence is a hard failure.
  assert.equal(receipt.binding?.runId, runId, 'managed receipt runId is absent or differs from the settled run')
  assert.equal(spec.runId, runId, 'exec spec runId differs from the settled run')
  assert.equal(output.binding.runId, runId, 'execution evidence runId is absent or differs from the settled run')
  assert.equal(output.binding.executionEpoch, spec.executionEpoch, 'execution evidence executionEpoch is absent or differs from the frozen spec')
  assert.equal(receipt.binding?.executionEpoch, output.binding.executionEpoch, 'executionEpoch drift between managed receipt and execution evidence')
  assert.equal(output.binding.toolProjectionSha256, computedToolProjectionSha256, 'toolProjectionSha256 drift between recomputation and execution evidence')
  assert.equal(manifestSha256, spec.toolProjection.manifestSha256, 'projection manifest on-disk sha drift')
  assert.ok(/^[a-f0-9]{64}$/.test(receipt.terminal?.finalSha256 ?? ''), 'receipt terminal finalSha256 missing')
  assert.equal(output.terminal?.finalSha256, receipt.terminal.finalSha256, 'terminal finalSha256 drift between receipt and execution evidence')
  assert.ok(typeof uiText === 'string' && uiText.length > 5000, `UI full text below 5000 chars (${uiText?.length ?? 0})`)
}

/** The rendered body region of exactly one contract message.
 * The assistant bubble is `<article data-message-id>`; its rendered Markdown lives in the
 * `[data-agent-markdown]` region, which excludes the author, the timestamp, the thinking
 * bubbles and the copy/expand controls. The harness never compares the whole card, and never
 * guesses the body by a length heuristic. */
export function messageBodyScript(messageId) {
  return `(() => {
    const card = [...document.querySelectorAll('.ln-transcript article[data-message-id]')]
      .find(element => element.dataset.messageId === ${JSON.stringify(String(messageId))})
    return card?.querySelector('[data-agent-markdown]')?.textContent ?? ''
  })()`
}

/** Rendered-text fidelity of one message body (`messageBodyScript`).
 * Markdown renders "\n\n" as separate <p> blocks, so `textContent` keeps no block separators
 * and one whole-body `includes()` fails on every multi-paragraph answer. Each non-empty
 * contract paragraph must appear verbatim in order, and the region's normalized non-empty
 * text must be exactly the contract's — so text missing, duplicated, reordered, injected
 * before/between/after the paragraphs, or edited is refused. Byte fidelity is a separate
 * check (receipt sha = managed-final.bin = message.body); this one is about the DOM. */
export function assertUiCarriesContractText(uiBody, body, label = 'UI message body') {
  const text = typeof uiBody === 'string' ? uiBody : ''
  const contract = String(body ?? '').replace(/\r\n?/g, '\n')
  const paragraphs = contract.split(/\n+/).map(part => part.trim()).filter(part => part.length > 0)
  assert.ok(paragraphs.length > 0, `${label} carried no contract text`)
  assert.ok(text.trim().length > 0, `${label} body region is missing or empty`)
  let cursor = 0
  for (const [index, paragraph] of paragraphs.entries()) {
    const at = text.indexOf(paragraph, cursor)
    assert.ok(at >= 0, `${label} does not carry contract paragraph ${index + 1}/${paragraphs.length} verbatim (${JSON.stringify(paragraph.slice(0, 60))}...)`)
    cursor = at + paragraph.length
  }
  // Normalized non-empty content of the whole body region must be the contract itself: not a
  // character may be added before, between or after the contract paragraphs, and none lost.
  const nonEmpty = value => value.replace(/\s+/g, '')
  const shown = nonEmpty(text)
  const expected = nonEmpty(paragraphs.join(''))
  assert.equal(shown.length, expected.length, `${label} shows ${shown.length} non-empty characters for ${expected.length} contract characters`)
  assert.equal(shown, expected, `${label} non-empty body text differs from the contract text`)
  return paragraphs.length
}

async function startCVideo(c) {
  if (c.cVideoState?.recording || !C_WINDOW.every(id => c.selected?.includes(id))) return
  const fixture = c.cDetached
  const watch = await startWatch(c, { logName: `C-live.log`, panel: true, script: `while :; do echo "=== $(date '+%F %T') ==="; ps -eo user,pid,ppid,etime,comm | grep -E "codex|deepseek|cospan|loom-(host|core)" | grep -v grep; echo "-- cospan-private --"; ls ${JSON.stringify(join(fixture.data, 'cospan'))} 2>/dev/null; sleep 2; done` })
  c.panelScriptId = (await c.browser.send('Page.addScriptToEvaluateOnNewDocument', { source: panelSource(C_PANEL_TITLE) })).identifier
  await c.browser.evaluate(panelSource(C_PANEL_TITLE))
  await c.browser.startRecording({ name: 'C_detached', caseId: 'C04', maxDurationMs: 300000 })
  c.cVideoState = { watch, recording: true }
}

async function finishCVideo(c) {
  const state = c.cVideoState
  if (!state?.recording) return
  state.recording = false
  // The recording browser may have been switched away by a later segment (A/U/terminal
  // transcript rendering): switch back to C's own page for the stop, then restore.
  const savedBrowser = c.browser
  c.browser = c.cBrowser ?? savedBrowser
  try {
    const evidence = await c.browser.stopRecording()
    await c.browser.evaluate('window.__wave3TranscriptPanel?.remove()').catch(() => {})
    if (c.panelScriptId) { await c.browser.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: c.panelScriptId }).catch(() => {}); c.panelScriptId = null }
    await state.watch.stop()
    const labels = (await readFile(evidence.chaptersPath, 'utf8')).split(`\n`)
    const missing = C_CHAPTERS.filter(id => !labels.some(line => line.endsWith(' ' + id)))
    assert.deepEqual(missing, [], `C continuous video missing chapters: ${missing.join(',')}`)
    for (const path of [evidence.videoPath, evidence.chaptersPath, state.watch.logPath]) c.addFile(path)
  } catch (error) {
    // The calling case fails with this error; the receipt keeps the recording failure
    // explicit even though the state flag was cleared before the stop ran.
    await c.receipt('recording-failure', { segment: 'C', reason: 'continuous C recording failed or incomplete; no fabricated replacement', detail: String(error.message).slice(0, 300) }).catch(() => {})
    throw error
  } finally { c.browser = savedBrowser }
}

export async function C01(c) {
  const fixture = await ensureTransparent(c)
  await ownerUi(c, fixture)
  await navigate(c, fixture, '?section=runtime')
  const rendered = await c.browser.wait('document.body.innerText.includes("AI 引擎") || document.body.innerText.includes("运行端")', 10000).then(() => true).catch(() => false)
  assert.ok(rendered, 'Missing product UI: runtime settings section absent')
  await c.shots('runtime-settings')
  const config = c.options.c
  const keys = Object.fromEntries(C01_ENV_KEYS.map(name => [name, config[name] ?? (name === 'envPassthrough' ? [] : null)]))
  await c.receipt('launch-env', { keys, valuesRedacted: true, note: 'values live only in the runner environment; never printed or persisted' })
  const [command, args] = c01LaunchEnvArgv(C01_ENV_KEYS)
  await c.terminalCommand(command, args, 'C01-ENV')
}

async function transparentRun(c, kind, caseId, configKey) {
  const fixture = await ensureTransparent(c)
  if (!fixture.config[configKey]) blocked(`Supply options.c.${configKey} for the real ${kind} CLI`)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model C cases unrun')
  await ownerUi(c, fixture)
  await c.browser.setCaseLabel(caseId)
  const room = await provisionRoom(c, fixture, kind, caseId)
  // Dedicated short watch: the CLI process-chain evidence is mandatory, sampled every
  // 500 ms from before the dispatch; panel rendering stays off (no recording here).
  const watch = await startWatch(c, { logName: `${caseId}-live.log`, panel: false,
    script: `while :; do date "+%T"; ps -eo pid=,ppid=,comm=; sleep 0.5; done` })
  try {
    await openRoom(c, fixture, room.name)
    const watchStart = watch.offset()
    const marker = `c-transparent-${randomUUID()}`
    await sendComposer(c, `透传验收：请原样回复一个词：${marker}`)
    const snapshot = await pollSettled(c, fixture, room.threadId, { timeoutSeconds: 180 })
    const run = (snapshot.agentRuns ?? []).at(-1)
    assert.equal(run?.status, 'succeeded', 'transparent run did not succeed')
    const expectedModel = kind === 'deepseek-harness' ? JSON.stringify(['relay', MODEL]) : MODEL
    assert.equal(run.runtimeModel?.modelId, expectedModel, 'transparent run model mismatch')
    const message = (snapshot.messages ?? []).find(row => row.sourceAgentRunId === run.id && row.authorType === 'agent')
    assert.ok(typeof message?.body === 'string' && message.body.includes(marker), 'real transparent reply missing (contract level)')
    await c.browser.wait('document.querySelector(".ln-transcript")', 15000)
    // The rendered reply body (never the card chrome) must carry the contract reply verbatim.
    await c.browser.wait(`${messageBodyScript(message.id)}.length > 0`, 15000)
    const uiBody = await c.browser.evaluate(messageBodyScript(message.id))
    assertUiCarriesContractText(uiBody, message.body, 'C02/C03 transparent UI body')
    await c.shots('transparent-reply')
    // Non-empty CLI process-chain evidence from the watch that started before dispatch.
    const delta = await watch.deltaText(watchStart)
    // Launch-scoped: only a descendant of this fixture's Host pid counts, evaluated per sample
    // (merging samples could chain a pid to a stale parent). dsh really is `node`.
    const cliPids = [...new Set(parseOrphanSamples(delta).flatMap(sample => runtimeCliPids(sample, { rootPid: fixture.host?.child?.pid, runtime: kind })))]
    assert.ok(cliPids.length > 0, `no ${kind} process-chain evidence in the live transcript (no ${RUNTIME_PROCESS_COMMS[kind].join('/')} process descended from the fixture Host pid)`)
    await c.receipt('transparent-run', { caseId, kind, runId: run.id, replyChars: message.body.length, processEvidencePids: cliPids, processEvidence: 'dedicated 500ms launch-scoped ps pid/ppid/comm watch; ' + caseId + '-live.log' })
  } finally { await watch.stop() }
}

export async function C02(c) { await transparentRun(c, 'codex-cli', 'C02', 'codexCli') }
export async function C03(c) { await transparentRun(c, 'deepseek-harness', 'C03', 'dshCli') }

async function detachedRealRun(c, caseId, configKey) {
  const fixture = await ensureDetached(c)
  if (!fixture.config[configKey]) blocked(`Supply options.c.${configKey} for the real detached ${configKey === "codexCli" ? "codex" : "dsh"} CLI`)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model C cases unrun')
  await ownerUi(c, fixture)
  if (caseId === 'C04') await startCVideo(c)
  await c.browser.setCaseLabel(caseId)
  const room = await provisionRoom(c, fixture, configKey === 'codexCli' ? 'codex-cli' : 'deepseek-harness', caseId)
  await openRoom(c, fixture, room.name)
  // ARM BEFORE DISPATCH: the capture runs alongside the settlement poll, because the
  // spec is dropped the moment the run ends.
  const specCapture = armSpecCapture({ listHomes: () => cospanHomes(fixture), readDir: readdir, readFile, sleep, deadlineMs: 30000 })
  let snapshot, spec
  try {
    await specCapture.ready // the baseline enumeration must be complete BEFORE the dispatch
    await sendComposer(c, '请输出一篇不少于 6000 字的连贯中文说明文，主题：分布式验收证据的设计与采集。只输出正文段落，不要使用列表、标题或代码块。')
    // Fail-fast: a failed/cancelled Run keeps its own status, terminal reason code and the
    // sanitized Core diagnostic code instead of surfacing the capture's generic timeout.
    ;({ snapshot, spec } = await awaitDetachedSettlementAndSpec({
      pollSettlement: () => pollSettled(c, fixture, room.threadId, { timeoutSeconds: 420 }),
      specCapture,
      fetchDiagnostic: agentRunId => fixture.host.request('agentRuns.diagnostic.get', { agentRunId }),
      caseId
    }))
  } finally {
    // A failed dispatch/settlement must stop the capture here: polling on would outlive the
    // fixture (cleanup deletes it) and only end at the deadline.
    specCapture.stop()
    await specCapture.promise.catch(() => {})
  }
  const run = (snapshot.agentRuns ?? []).at(-1)
  const message = (snapshot.messages ?? []).find(row => row.sourceAgentRunId === run.id && row.authorType === 'agent')
  assert.ok(typeof message?.body === 'string' && message.body.length > 5000, `detached full reply below 5000 chars (${message?.body?.length ?? 0})`)
  const evidence = (snapshot.executionEvidence ?? []).find(row => row.agentRunId === run.id && row.payload?.kind === 'cospan_managed_terminal' && row.payload?.sourceAuthority === 'core')
  const outputBinding = parseEvidenceOutput(evidence?.payload?.output)?.binding
  assert.ok(outputBinding, 'execution evidence lacks the output binding; the managed contract cannot be reconciled')
  // Bind spec <-> evidence <-> receipt on launchId and the execution epoch.
  assert.equal(spec.launchId, outputBinding.launchId, 'launchId drift between exec spec and execution evidence')
  const receipt = await readManagedReceipt(fixture, spec.launchId)
  assert.equal(receipt.binding?.launchId, spec.launchId, 'launchId drift between exec spec and managed receipt')
  assert.equal(receipt.binding?.executionEpoch, spec.executionEpoch, 'executionEpoch drift between exec spec and managed receipt')
  assert.equal(receipt.binding?.executableSha256, spec.executableSha256, 'executableSha256 drift between exec spec and managed receipt')
  // The projection hash is RECOMPUTED from the frozen toolProjection (cospan.rs:460-471
  // preimage) and must equal the receipt and evidence contract fields.
  const computedToolProjectionSha256 = toolProjectionSha256(spec.toolProjection)
  assert.equal(computedToolProjectionSha256, receipt.binding?.toolProjectionSha256, 'recomputed toolProjectionSha256 differs from the receipt binding')
  assert.equal(computedToolProjectionSha256, outputBinding.toolProjectionSha256, 'recomputed toolProjectionSha256 differs from the execution evidence')
  // The projection manifest's own on-disk sha must match the frozen record.
  const manifestSha256 = createHash('sha256').update(await readFile(spec.toolProjection.manifestPath)).digest('hex')
  const exeSha = createHash('sha256').update(await readFile(fixture.config[configKey])).digest('hex')
  assertFourWayReconciliation({ receipt, evidence, spec, runId: run.id, computedToolProjectionSha256, executableSha256: exeSha, manifestSha256, uiText: message.body })
  // UI verbatim: the rendered reply body of this exact message must carry the final text as-is
  // (author, time and the copy/expand controls live outside the body region and are ignored).
  await c.browser.wait(`${messageBodyScript(message.id)}.length > 0`, 15000)
  const uiBody = await c.browser.evaluate(messageBodyScript(message.id))
  assertUiCarriesContractText(uiBody, message.body, `${caseId} detached UI body`)
  await c.terminalCommand('sha256sum', [fixture.config[configKey]], 'EXE-SHA')
  const finalBytes = await readFile(receipt.terminal.finalBytesPath)
  assert.equal(createHash('sha256').update(finalBytes).digest('hex'), receipt.terminal.finalSha256, 'managed-final.bin bytes differ from the receipt sha')
  assert.equal(createHash('sha256').update(message.body, 'utf8').digest('hex'), receipt.terminal.finalSha256, 'UI full-text sha differs from managed-final.bin')
  assert.equal(receipt.cleanup?.status, 'proven', 'successful detached run cleanup must be proven')
  const textPath = join(c.out, 'receipts', `${caseId}-ui-text.txt`)
  await writeEvidenceFile(textPath, message.body, true)
  c.addFile(textPath)
  await c.shots('detached-full-text')
  await c.receipt('detached-contract', { caseId, launchId: spec.launchId, executionEpoch: spec.executionEpoch, contractVersion: receipt.contractVersion, toolProjectionSha256: computedToolProjectionSha256, executableSha256Match: true, finalSha256: receipt.terminal.finalSha256, uiTextChars: message.body.length, cleanup: receipt.cleanup.status, specFields: 'safe contract fields only; prompt material never copied' })
}

export async function C04(c) { await detachedRealRun(c, 'C04', 'codexCli') }
export async function C05(c) { await detachedRealRun(c, 'C05', 'dshCli') }

async function mockNegative(c, caseId, variant, expectedCode) {
  const fixture = await ensureMockFixture(c, variant)
  await ownerUi(c, fixture)
  await c.browser.setCaseLabel(caseId)
  const room = await provisionRoom(c, fixture, 'codex-cli', caseId)
  // Started-marker: the mock writes it as its FIRST exec action, so "the CLI really
  // started" is proven by the marker, never inferred from a missing receipt.
  const markerPath = join(fixture.bin, 'mock-started.marker')
  await rm(markerPath, { force: true })
  await openRoom(c, fixture, room.name)
  await sendComposer(c, 'mock 反例用例：请回复 mock。')
  const snapshot = await pollSettled(c, fixture, room.threadId, { timeoutSeconds: 240 })
  const run = (snapshot.agentRuns ?? []).at(-1)
  assert.equal(run?.status, 'failed', `${caseId} mock negative must fail the real run`)
  assert.ok(await stat(markerPath).catch(() => null), `the mock CLI never started; ${caseId} cannot be evidenced`)
  await c.browser.wait('document.querySelector(".ln-transcript")', 10000)
  await c.shots('mock-refused')
  const evidence = (snapshot.executionEvidence ?? []).find(row => row.agentRunId === run.id && row.payload?.kind === 'cospan_managed_terminal')
  const launchId = parseEvidenceOutput(evidence?.payload?.output)?.binding?.launchId
  assert.ok(launchId, `${caseId} execution evidence lacks the launch binding; the receipt cannot be correlated`)
  const receipt = await readManagedReceipt(fixture, launchId)
  const presented = JSON.stringify({ terminalReasonCode: run.terminalReasonCode ?? null, receiptErrorCode: receipt.terminal?.errorCode ?? null, evidence: snapshot.executionEvidence ?? [] })
  assert.ok(presented.includes(expectedCode), `${caseId} expected refusal code ${expectedCode} absent from the run outcome`)
  await c.receipt('mock-negative', { caseId, variant, expectedCode, managedErrorCode: receipt.terminal?.errorCode ?? null, runStatus: run.status, simulated: true, method: 'mock codex bin slot; started-marker proves the CLI ran; Core refusal is real' })
}

export const FROZEN_EXECUTABLE_REFUSAL = 'frozen executable has changed'

/** C06 acceptance shape, isolated so it is testable without the packaged Core: the Run must
 * FAIL and the presented contract text must carry the EXACT Core refusal (cospan.rs:1581).
 * Any other refusal code (e.g. runtime_integrity_failed) is a failure, never a substitute. */
export function frozenExecutableRefusalPresented({ runStatus, presented }) {
  assert.equal(runStatus, 'failed', `freeze-then-tamper must fail the Run, not end ${runStatus}`)
  const text = typeof presented === 'string' ? presented : ''
  assert.ok(text.includes(FROZEN_EXECUTABLE_REFUSAL), `exact refusal "${FROZEN_EXECUTABLE_REFUSAL}" absent from the run outcome; presented: ${text.slice(0, 1200)}`)
}

export async function C06(c) {
  // Freeze, then tamper — stated exactly for what it is. The only identity this harness can
  // freeze itself is the DISCOVERY FROZEN CATALOG IDENTITY of the staged mock executable
  // (runtime.discovery.rescan + the ready probe record it; the harness hashes the same bytes).
  // That is NOT a managed exec-spec (cospan-managed-detached:v2) freeze proof, and this case
  // never claims one: it requires only the EXACT refusal "frozen executable has changed"
  // (cospan.rs:1581) plus the started-marker's absence. The mock writes its marker as its FIRST
  // exec action, so "the CLI never started" is observed, never inferred. If the boundary starts
  // the tampered file or lets the Run succeed, the case is unrun. Upstream cospan has no
  // managed/receipt implementation (附录R 线C row 4), so nothing is copied here: LOOM's own
  // managed contract and receipt are used, and the case is simulated (mock bin slot).
  const fixture = await ensureMockFixture(c, 'ok')
  await ownerUi(c, fixture)
  await c.browser.setCaseLabel('C06')
  const room = await provisionRoom(c, fixture, 'codex-cli', 'C06')
  await openRoom(c, fixture, room.name)
  const mockPath = join(fixture.bin, 'codex')
  const markerPath = join(fixture.bin, 'mock-started.marker')
  await rm(markerPath, { force: true })
  const installation = (await fixture.host.request('runtime.installations.list')).find(row => row.adapterKind === 'codex-cli')
  const discoveryFrozenSha256 = createHash('sha256').update(await readFile(mockPath)).digest('hex')
  // Same protocol, different bytes: a started tampered CLI is still detectable by its marker.
  await writeFile(mockPath, mockCliSource('ok', markerPath) + `\n// tampered after freeze ${randomUUID()}\n`)
  chmodSync(mockPath, 0o755)
  const tamperedSha256 = createHash('sha256').update(await readFile(mockPath)).digest('hex')
  assert.notEqual(tamperedSha256, discoveryFrozenSha256, 'the tamper must change the frozen executable bytes')
  await sendComposer(c, 'mock 冻结后篡改用例：请回复 mock。')
  const snapshot = await pollSettled(c, fixture, room.threadId, { timeoutSeconds: 240 })
  const run = (snapshot.agentRuns ?? []).at(-1)
  const markerPresent = !!(await stat(markerPath).catch(() => null))
  const diagnostic = run ? await fixture.host.request('agentRuns.diagnostic.get', { agentRunId: run.id }).catch(() => null) : null
  const codes = (snapshot.executionEvidence ?? []).flatMap(row => {
    const out = parseEvidenceOutput(row.payload?.output)
    return [out?.errorCode ?? null, out?.terminal?.errorCode ?? null]
  }).filter(Boolean)
  const presented = JSON.stringify({ runStatus: run?.status ?? null, terminalReasonCode: run?.terminalReasonCode ?? null,
    failure: run?.failure ?? null, diagnosticFailure: diagnostic?.failure ?? null, evidenceCodes: codes })
  await c.receipt('c06-freeze-tamper', { simulated: true,
    freezeEvidence: 'discovery frozen catalog identity of the staged mock executable only; NOT a managed exec-spec (cospan-managed-detached:v2) freeze proof',
    managedSpecFreezeProven: false, discoveryProbeStatus: installation?.snapshot?.probeStatus ?? null,
    discoveryFrozenSha256, tamperedSha256, rescanAfterTamper: false, dispatchAfterTamper: true, markerPresent,
    runStatus: run?.status ?? null, presented: presented.slice(0, 1200), accepted: 'exact refusal text plus absent started-marker only',
    method: 'mock codex bin slot rewritten after the discovery freeze, no rescan; started-marker proves whether the CLI ran' })
  await c.browser.wait('document.querySelector(".ln-transcript")', 10000).catch(() => {})
  await c.shots('frozen-executable-refusal')
  // A started tampered CLI, or a succeeding Run, means this Core boundary never applied the
  // freeze-before-tamper check: unrun, never a simulated pass.
  if (markerPresent || run?.status === 'succeeded') {
    blocked('C06 is unrun: the configured Core boundary started the tampered executable or let the Run succeed, so the frozen-executable refusal was not exercised (no freeze-before-tamper evidence)')
  }
  frozenExecutableRefusalPresented({ runStatus: run?.status, presented })
}

export async function C07(c) { await mockNegative(c, 'C07', 'no-accept', 'cospan_detached_acceptance_unproven') }
export async function C08(c) { await mockNegative(c, 'C08', 'truncate', 'cospan_detached_terminal_unproven') }

/** C09 is not a codex case: managed detached acceptance needs a native session AND turn
 * (cospan.rs:2114-2118) and the codex exec path can fail before the long task ever runs, so C09
 * uses the same real configured detached runtime as C05. */
export const C09_RUNTIME = Object.freeze({ kind: 'deepseek-harness', configKey: 'dshCli' })

/** C04 opens the continuous C recording; C09 must close it on success AND on failure, before
 * C10-C12. A recording failure never replaces the case's own failure (finishCVideo already
 * receipts its own error). */
export async function withCVideo(c, body, finish = finishCVideo) {
  let primary = null
  try { return await body() } catch (error) { primary = error; throw error }
  finally { try { await finish(c) } catch (error) { if (!primary) throw error } }
}

/** Core-owned evidence that may carry a cancellation's launch binding. The real cancellation
 * record is kind `cospan_cancel`, sourceAuthority `core`, with output.binding.launchId only
 * (cospan.rs:1134-1173); the managed terminal record is accepted too when the run also has one. */
export const CORE_CANCEL_EVIDENCE_KINDS = ['cospan_cancel', 'cospan_managed_terminal']
/** The launch binding of THIS run's Core-owned cancellation evidence. A row from another run, a
 * non-core row, a non-cancellation kind, a missing binding or two disagreeing bindings refuse. */
export function coreCancelLaunchBinding(snapshot, runId) {
  const owned = (snapshot.executionEvidence ?? []).filter(row => row.agentRunId === runId &&
    row.payload?.sourceAuthority === 'core' && CORE_CANCEL_EVIDENCE_KINDS.includes(row.payload?.kind))
  assert.ok(owned.length > 0, 'cancelled run has no Core-owned cancellation evidence; cleanup proof cannot be correlated')
  const launchIds = [...new Set(owned.map(row => parseEvidenceOutput(row.payload?.output)?.binding?.launchId ?? null))]
  assert.equal(launchIds.length, 1, `Core cancellation evidence disagrees on the launch binding: ${JSON.stringify(launchIds)}`)
  assert.ok(typeof launchIds[0] === 'string' && launchIds[0], 'Core cancellation evidence lacks output.binding.launchId')
  return launchIds[0]
}

async function cancelRun(c) {
  const fixture = await ensureDetached(c)
  if (!fixture.config[C09_RUNTIME.configKey]) blocked('Supply options.c.dshCli for the real cancellation run (C09 does not require codex)')
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model C cases unrun')
  // C09's orphan rule is deliberately GLOBAL (named runtime comms in the LAST sample, any
  // owner) and is never narrowed. C02/C03's transparent relay can keep its own CLI alive
  // inside repo-c after the run settles, so retire that fixture here - before the pre-stop
  // sample and the watch - instead of exempting it. This closes only the transparent
  // Host/provider/root and its room cache: the shared browser and the C04->C09 recording
  // stay up, and a later C11 rebuilds a fresh transparent fixture from scratch.
  const retiredTransparent = await retireTransparentFixture(c)
  await ownerUi(c, fixture)
  await c.browser.setCaseLabel('C09')
  const room = await provisionRoom(c, fixture, C09_RUNTIME.kind, 'C09')
  await openRoom(c, fixture, room.name)
  await sendComposer(c, '长任务：请写一篇八千字的中文说明文，主题：长任务取消语义。只输出正文。')
  const runningDeadline = Date.now() + 60000
  let runningRun = null
  while (Date.now() < runningDeadline) {
    const snapshot = await fixture.host.request('camps.snapshot', { threadId: room.threadId })
    runningRun = (snapshot.agentRuns ?? []).find(row => row.status === 'running') ?? null
    if (runningRun) break
    await sleep(1000)
  }
  assert.ok(runningRun, 'C09 long task never entered the running state')
  // The launch root is THIS run's managed receipt: the detached worker is spawned detached and
  // unrefed (job-worker.mjs:41-48) and reparents out of the Host tree, so Host ancestry proves
  // nothing here. Correlation is the exact runId, never a global "latest" receipt, and the
  // prepared receipt only counts once it carries cleanup.pid (the spawned CLI tracker root).
  const launchDeadline = Date.now() + 20000
  let launch = null, seen = null
  do {
    const entries = await collectManagedReceipts(fixture)
    seen = managedReceiptForRun(entries, runningRun.id)
    launch = launchReadyForRun(entries, runningRun.id)
    if (launch || Date.now() >= launchDeadline) break
    await sleep(200)
  } while (true)
  assert.ok(seen, `no managed receipt is bound to the running run ${runningRun.id}; the cancellation cannot be correlated`)
  assert.ok(launch, `managed receipt for run ${runningRun.id} never reported cleanup.pid; the CLI tracker root is unknown`)
  const cliPid = launch.receipt.cleanup.pid
  // The CLI tracker root is not the detached _worker: it is the pid the managed contract persisted
  // for the spawned CLI chain, so its live descendants are the launch's own processes.
  assert.ok(Number.isSafeInteger(cliPid) && cliPid > 1, 'managed receipt carries no cleanup.pid; the orphan check cannot be launch-scoped')
  const hasStop = await c.browser.evaluate('[...document.querySelectorAll("button")].some(e => e.textContent.trim() === "停止" || e.getAttribute("aria-label") === "停止")')
  assert.ok(hasStop, 'Missing product UI: run stop control absent')
  // Launch pid set from ONE sample taken right before the stop click: the CLI tracker root and
  // whatever it has spawned. comm-only, so no argv or secret can reach the log.
  const runPids = launchPids(parseProcessRows(await readFile(
    (await c.terminalCommand('sh', ['-c', 'ps -eo pid=,ppid=,comm=; echo C09-PS-BEFORE-END'], 'C09-PS-BEFORE')).logPath, 'utf8')), cliPid)
  // The 5-second orphan watch starts at the stop click, not after the settlement poll.
  await click(c, '停止')
  const check = await c.terminalCommand('sh', ['-c', 'for i in 1 2 3 4 5; do date "+%T"; ps -eo pid=,ppid=,comm=; sleep 1; done; echo C09-PS-END'], 'NO-ORPHAN')
  const log = await readFile(check.logPath, 'utf8')
  assert.ok(log.includes('C09-PS-END'), 'orphan check loop did not complete')
  const samples = parseOrphanSamples(log)
  assert.equal(samples.length, 5, 'orphan watch must produce five one-second samples')
  const last = samples.at(-1)
  // Both filters are kept: the named runtime comms (unchanged, never weakened) AND this launch's
  // own pids, because dsh is node. A node outside the launch is never an orphan.
  const named = last.filter(row => RUNTIME_CLI_COMMS.includes(row.comm))
  const residual = [...new Map([...named, ...launchOrphans(last, runPids)].map(row => [row.pid, row])).values()]
  assert.deepEqual(residual, [], 'orphan CLI process still present five seconds after the stop click (named runtime comm or launch pid)')
  const snapshot = await pollSettled(c, fixture, room.threadId, { timeoutSeconds: 120 })
  const run = (snapshot.agentRuns ?? []).at(-1)
  assert.equal(run?.status, 'cancelled', 'C09 run did not cancel')
  await c.shots('cancelled')
  const launchId = coreCancelLaunchBinding(snapshot, run.id)
  assert.equal(launchId, launch.launchId, 'launchId drift between the Core cancellation evidence and the run-bound managed receipt')
  const receipt = await readManagedReceipt(fixture, launchId)
  assert.equal(receipt.binding?.launchId, launchId, 'launchId drift between execution evidence and managed receipt')
  assert.equal(receipt.binding?.runId, run.id, 'managed receipt runId is absent or differs from the cancelled run')
  assert.equal(receipt.cleanup?.status, 'proven', 'CleanupStatus must be proven after cancellation')
  assert.equal(receipt.cleanup?.remainingDescendants ?? 0, 0, 'cleanup proof reports surviving descendants')
  await c.receipt('c09-cancel', { runtime: C09_RUNTIME.kind, cancelled: true, runId: run.id, launchId, cleanup: receipt.cleanup.status,
    remainingDescendants: receipt.cleanup?.remainingDescendants ?? null, cleanupPid: cliPid,
    launchPids: runPids, orphansInLastSample: residual.length, namedResidualInLastSample: named.length,
    transparentFixtureRetired: retiredTransparent ? retiredTransparent.label : null,
    orphanWatch: 'five 1s ps pid/ppid/comm samples from the stop click; named runtime comms plus the run-bound receipt cleanup.pid and its descendants' })
}

export async function C09(c) { await withCVideo(c, () => cancelRun(c)) }

/** Named-test suite runner shared by C12 (managed handle) and C10 (slot lifecycle).
 * exit 0 alone is never the business pass: the EXACT named test must be reported ok and the
 * positive pass count must come from the suite summary. The cast/log is recorded by the
 * runner's terminal recorder and the count is receipted, never inferred. */
async function namedTestSuite(c, { suite, requirement, suffix, testName, passCountPattern, label, receiptName }) {
  if (!suite || typeof suite !== 'object') blocked(requirement)
  if (typeof suite.command !== 'string' || !suite.command || !Array.isArray(suite.args) ||
      suite.args.some(arg => typeof arg !== 'string') ||
      typeof testName !== 'string' || !testName || typeof passCountPattern !== 'string' || !passCountPattern) {
    blocked(`${requirement}; command, args and the exact test identity are mandatory (exit 0 alone is never the business pass)`)
  }
  const reply = await c.terminalCommand(suite.command, suite.args, suffix, { cwd: suite.cwd ?? c.cwd, allowNonzero: true })
  const log = await readFile(reply.logPath, 'utf8')
  // Whole-line match: `includes(name + ' ... ok')` would also accept a PREFIXED or SUFFIXED
  // test id on the same line, i.e. a different test passing under a similar name.
  const okLine = new RegExp(`^test ${testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\.\\.\\. ok$`, 'm')
  assert.ok(okLine.test(log), `${label} absent from the output (expected the exact line "test ${testName} ... ok")`)
  const match = new RegExp(passCountPattern, 'm').exec(log)
  assert.ok(match && Number(match[1]) > 0, `no positive pass count in the ${label} output`)
  assert.equal(reply.exitCode, 0, `${label} exited nonzero`)
  await c.receipt(receiptName, { testName, exitCode: reply.exitCode, passedCount: Number(match[1]) })
}

/** The approved authority for the cospan slot lifecycle (cospan_adapter.rs:709-758): a launch
 * whose receipt is uncertain retains the slot (`state.stopping && recovering`), a missing
 * receipt grants no cancel authority, and only the late receipt proving cleanup releases it. */
export const SLOT_RETAIN_TEST = 'cospan_adapter::tests::uncertain_launch_retains_slot_until_late_receipt_proves_cleanup'
export const CARGO_TEST_RESULT_PATTERN = 'test result: ok\\. (\\d+) passed'

export async function C10(c) {
  // The packaged Core exposes no queryable slot interface, and a vanishing receipt/spec file
  // is not OS-level release evidence, so the slot lifecycle is evidenced by the approved Rust
  // unit test instead of a fabricated UI observation. Rust runs on the Colab runner only.
  await namedTestSuite(c, {
    suite: c.options.c?.slotSuite, suffix: 'SLOT-RETAIN-TEST',
    testName: SLOT_RETAIN_TEST, passCountPattern: CARGO_TEST_RESULT_PATTERN,
    label: 'named slot-retention Rust test', receiptName: 'slot-retention-test',
    requirement: `Supply options.c.slotSuite {command,args,cwd?} for the approved cospan slot-retention Rust test ${SLOT_RETAIN_TEST} (Rust runs on the Colab runner only)`
  })
}

export async function C11(c) {
  const fixture = await ensureTransparent(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model C cases unrun')
  const reference = c.options.c?.piReferenceCommit
  if (!reference || !/^[a-f0-9]{7,64}$/.test(reference)) blocked('Supply options.c.piReferenceCommit (the R-line reference for pi.rs): C11 reconciles the final pi.rs against it or stays unrun pending semantic review')
  await ownerUi(c, fixture)
  await c.browser.setCaseLabel('C11')
  const room = await provisionRoom(c, fixture, 'pi', 'C11')
  await openRoom(c, fixture, room.name)
  const marker = `c11-pi-${randomUUID()}`
  await sendComposer(c, `请原样回复一个词：${marker}`)
  const snapshot = await pollSettled(c, fixture, room.threadId, { timeoutSeconds: 180 })
  const run = (snapshot.agentRuns ?? []).at(-1)
  assert.equal(run?.status, 'succeeded', 'Pi transparent reply failed (C11 real assertion)')
  const message = (snapshot.messages ?? []).find(row => row.sourceAgentRunId === run.id && row.authorType === 'agent')
  assert.ok(message?.body?.includes(marker), 'Pi did not really reply (contract level)')
  await c.browser.wait('document.querySelector(".ln-transcript")', 15000)
  await c.shots('pi-unaffected')
  // pi.rs must equal the R-line reference EXACTLY (empty diff and identical blob sha);
  // a non-empty git stat alone proves nothing about C-line modifications.
  await c.terminalCommand('git', ['-C', c.cwd, 'diff', '--stat', reference, 'HEAD', '--', 'crates/loom-core/src/pi.rs'], 'PI-RS-RECONCILE')
  const refBlob = await c.exec('git', ['-C', c.cwd, 'rev-parse', reference + ':crates/loom-core/src/pi.rs'])
  const headBlob = await c.exec('git', ['-C', c.cwd, 'rev-parse', 'HEAD:crates/loom-core/src/pi.rs'])
  assert.ok(/^[a-f0-9]{40,64}$/.test(refBlob.stdout.trim()), 'R-line reference commit has no pi.rs blob; wrong reference')
  assert.equal(headBlob.stdout.trim(), refBlob.stdout.trim(), 'pi.rs blob sha differs from the R-line reference; the C line must not modify it')
  await c.receipt('c11-pi', { runId: run.id, replyChars: message.body.length, piReferenceCommit: reference, piBlobSha: headBlob.stdout.trim(), reconciled: 'final pi.rs identical to the R-line reference (empty diff + same blob sha)' })
}

export async function C12(c) {
  await namedTestSuite(c, {
    suite: c.options.c?.managedResultSuite, suffix: 'MANAGED-RESULT-TEST',
    testName: c.options.c?.managedResultSuite?.testName, passCountPattern: c.options.c?.managedResultSuite?.passCountPattern,
    label: 'named managed-handle result() test', receiptName: 'managed-result-test',
    requirement: 'Supply options.c.managedResultSuite {command,args,passCountPattern,testName,cwd?} for the managed-handle result() unit test'
  })
}

export { finishCVideo }

export const casesC = { C01, C02, C03, C04, C05, C06, C07, C08, C09, C10, C11, C12 }
