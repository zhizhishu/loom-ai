// Wave3 R-segment evidence cases (R01-R12): the four runtimes really working on the
// controlled loom-b1 with real deepseek-v4.1-flash, dispatched through the real product
// UI, with a live loom-b1 terminal transcript panel on the right half of the continuous
// video (product UI shrunk to the left half by the overlay itself; never obscured).
// RPC/validation approach reused from scripts/acceptance/wave3/r-four-runtimes.mjs
// (line R; read-only reference, copied thin). External prerequisites are never
// provisioned here; missing pieces are unrun (blocked), never fabricated passes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { HostClient } from '../../../lib/accept-cross-device-node.mjs'
import { SECRET_MARKERS, writeEvidenceFile } from './manifest.mjs'
import { click, fill } from './cases-w.mjs'

const MODEL = 'deepseek-v4.1-flash'
// The closed runtime set (crates/loom-protocol v2 RuntimeKind / line-R adapters).
export const adapters = Object.freeze({ codex: 'codex-cli', claude: 'claude-code-cli', pi: 'pi', dsh: 'deepseek-harness' })
// comm-only keyword per runtime: matched per ps line against the real owner column.
const PROCESS_KEYWORDS = Object.freeze({ codex: 'codex', claude: 'claude', pi: '(^|[ /])pi($|[ /])', dsh: 'deepseek-harness| dsh$| dsh |MainThread' })
const R_WINDOW = ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08', 'R09', 'R10']
const RUNTIME_KIND = new Set(['succeeded', 'failed', 'cancelled'])
const sleep = ms => new Promise(done => setTimeout(done, ms))
const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
const lineHasOwnerProcess = (text, user, keyword) =>
  text.split('\n').some(line => line.includes(user) && new RegExp(keyword).test(line))
export { lineHasOwnerProcess }

/** Same contract as line R's fixture (r-four-runtimes.validateFixture semantics). */
export function validateTopology(topology, runtimes = Object.keys(adapters)) {
  assert.ok(topology && typeof topology.aBoundary === 'string' && topology.aBoundary &&
    typeof topology.bBoundary === 'string' && topology.bBoundary && topology.aBoundary !== topology.bBoundary,
    'distinct_AB_boundaries_required')
  assert.ok(typeof topology.nodeId === 'string' && topology.nodeId, 'node_required')
  assert.ok(Array.isArray(topology.cases), 'cases_required')
  return runtimes.map(runtime => {
    const matches = topology.cases.filter(item => item.runtime === runtime)
    assert.equal(matches.length, 1, `case_required:${runtime}`)
    const item = matches[0]
    for (const key of ['memberId', 'threadId', 'missionId', 'workspaceId', 'workspaceRoot']) {
      assert.ok(typeof item[key] === 'string' && item[key], `case_field_required:${key}`)
    }
    assert.ok(isAbsolute(item.workspaceRoot), 'run_on_A_with_absolute_B_workspace_spelling')
    if (item.modelId !== undefined) assert.equal(item.modelId, MODEL, 'wrong_model')
    return item
  })
}

/** Line R's run assertion, copied: exact owner, B workspace, adapter, model, source-linked reply. */
export function assertRunShape(snapshot, baselineIds, item, marker) {
  const runs = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
  assert.equal(runs.length, 1, 'expected_one_new_run')
  const run = runs[0]
  assert.equal(run.agentId, item.memberId, 'wrong_run_owner')
  assert.equal(run.status, 'succeeded', 'run_not_succeeded')
  assert.equal(run.workspace?.path, item.workspaceRoot, 'wrong_run_workspace')
  assert.equal(run.runtimeModel?.adapterKind, adapters[item.runtime], 'wrong_run_adapter')
  const expectedModel = item.runtime === 'pi'
    ? `pi://model?provider=${item.provider ?? 'loom'}&id=${item.modelId ?? MODEL}`
    : item.runtime === 'dsh'
      ? JSON.stringify([item.provider ?? 'relay', item.modelId ?? MODEL])
      : (item.modelId ?? MODEL)
  assert.equal(run.runtimeModel?.modelId, expectedModel, 'wrong_run_model')
  const reply = (snapshot.messages ?? []).find(message => message.sourceAgentRunId === run.id &&
    message.authorType === 'agent' && typeof message.body === 'string' && message.body.trim() === marker)
  assert.ok(reply, 'real_agent_reply_missing')
  return run
}

export function assertRemoteBytes(reply, expected) {
  assert.equal(reply.truncated, false, 'remote_read_truncated')
  assert.equal(typeof reply.data, 'string', 'remote_read_data_missing')
  const bytes = Buffer.from(reply.data, 'base64')
  assert.equal(reply.size, bytes.length, 'remote_read_size_mismatch')
  assert.deepEqual(bytes, Buffer.from(expected), 'remote_bytes_mismatch')
}

// Right-half live transcript panel. The overlay also shrinks the document to the left
// half (html AND body) so the real product UI is never obscured. Installed BOTH as a
// new-document script and, at document_start, deferred to DOMContentLoaded when the
// document element does not exist yet; removed with style restore.
const panelSource = title => `(() => {
  if (window.__wave3TranscriptPanel) return
  const install = () => {
  if (window.__wave3TranscriptPanel) return
  document.documentElement.style.setProperty('width', '50vw', 'important')
  if (document.body) document.body.style.setProperty('width', '50vw', 'important')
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
      remove() { root.remove(); document.documentElement.style.removeProperty('width'); if (document.body) document.body.style.removeProperty('width'); delete window.__wave3TranscriptPanel } }
  }
  if (document.documentElement) install()
  else document.addEventListener('DOMContentLoaded', install, { once: true })
})()`
const R_PANEL_TITLE = 'R · loom-b1 TERMINAL TRANSCRIPT (live)'

/** Continuous loom-b1 side transcript. The runner owns every byte BEFORE it lands on
 * disk: watch stdout is checked against markers/secrets first, then appended to the
 * log and pushed to the panel. Only minimal non-sensitive fields are collected
 * (user/pid/ppid/etime/comm — never argv). Spawn errors and child exit are tracked;
 * cleanup kills the whole process group. Unsafe output fails closed via cleanup. */
export async function startWatch(c, { user, script, logName, panel = true }) {
  await mkdir(join(c.out, 'terminal'), { recursive: true })
  const logPath = join(c.out, 'terminal', logName)
  let transcript = '', unsafe = null, spawnFailed = null, exitCode
  let tail = '' // markers can straddle chunk boundaries; carry a fixed 63-byte tail
  let writeQueue = Promise.resolve(), writeFailed = null
  const killTree = signal => {
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch {} }
  }
  const child = spawn(user ? 'runuser' : 'sh', user ? ['-u', user, '--', 'sh', '-c', script] : ['-c', script],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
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
    transcript += chunk.toString('utf8') // the raw chunk only; the tail is for detection
    // Deliberately minimal comm-only capture; the queued append is flushed and checked
    // at stop so an I/O failure is never swallowed.
    writeQueue = writeQueue.then(() => appendFile(logPath, chunk)).catch(error => { writeFailed = writeFailed ?? error })
    if (panel) c.browser.evaluate(`window.__wave3TranscriptPanel?.append(${JSON.stringify(chunk.toString('utf8'))})`).catch(() => {})
  })
  const stop = async () => {
    killTree('SIGTERM')
    const deadline = Date.now() + 3000
    while (exitCode === undefined && Date.now() < deadline) await sleep(50)
    if (exitCode === undefined) killTree('SIGKILL')
    await writeQueue
    if (writeFailed) throw writeFailed
    if (unsafe) throw Error(unsafe)
    if (spawnFailed) throw Error(`watch spawn failed: ${spawnFailed}`)
    return logPath
  }
  c.cleanups.push(stop)
  return { logPath, offset: () => transcript.length, deltaText: async from => transcript.slice(from), stop }
}

// comm-only ps: no argv, so no runtime secrets can reach disk or the panel. One ps
// instant per `=== ... ===` block (R07 reads blocks as instants); the period must stay
// below a native CLI run or a fast run is never sampled (Run5 R06: ~1.5 s claude run).
const b1WatchScript = workRoot => `while :; do echo "=== $(date '+%F %T') ==="; ps -eo user,pid,ppid,etime,comm | grep -E "loom-node|codex|claude|deepseek| dsh|MainThread|(^|[ /])pi($|[ /])" | grep -v grep; echo "-- work --"; ls ${JSON.stringify(workRoot)} 2>&1; sleep 1; done`

export const R_WATCH_LOG = 'R-b1-live.log'
/** Fixed parameter path so the watch log name can never be undefined (regression-tested). */
export function rWatchOptions(topology) {
  return { user: topology.b1User, script: b1WatchScript(topology.bWork), logName: R_WATCH_LOG, panel: true }
}

/** Five one-second ps samples (`pid=,comm=`) parsed into per-sample rows; the LAST
 * sample decides orphanhood - an in-flight kill may still show the CLI early. */
export const RUNTIME_CLI_COMMS = ['codex', 'claude', 'pi', 'dsh', 'deepseek-harness']
export function parseOrphanSamples(text) {
  const samples = []
  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (/^\d{2}:\d{2}:\d{2}$/.test(line.trim())) { samples.push([]); continue }
    const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line)
    if (match && samples.length) samples.at(-1).push({ pid: Number(match[1]), comm: match[2] })
  }
  return samples
}

let panelScriptId = null
async function installPanel(c, title) {
  const source = panelSource(title)
  panelScriptId = (await c.browser.send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier
  await c.browser.evaluate(source)
}
async function removePanel(c) {
  await c.browser.evaluate('window.__wave3TranscriptPanel?.remove()').catch(() => {})
  if (panelScriptId) {
    await c.browser.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: panelScriptId }).catch(() => {})
    panelScriptId = null
  }
}

async function ensureRTopology(c) {
  if (c.rTopology) {
    // Own dedicated browser; re-entering the segment always switches back to it.
    if (!c.rBrowser) c.rBrowser = await c.newBrowser('r-main')
    c.browser = c.rBrowser
    return c.rTopology
  }
  const config = c.options.r
  if (!config || typeof config !== 'object') {
    blocked('R topology missing: supply options.r {fixturePath, ownerSessionEnv[, endpoint, b1User, b2User, aUser, bWork, nodeRestart, runTimeoutSeconds, adminTokenEnv, claudeRuntimeEnabled]}')
  }
  if (process.getuid?.() !== 0) blocked('R evidence requires a root runner user for runuser isolation views (S04 precedent)')
  if (!c.options.browser) blocked('Supply --browser Chromium executable for R product-UI evidence')
  const endpoint = config.endpoint ?? c.options.externalFixture?.origin
  if (!endpoint) blocked('R endpoint missing: options.r.endpoint or options.externalFixture.origin')
  if (!config.fixturePath) blocked('Supply options.r.fixturePath (line-R fixture contract JSON)')
  const fixture = JSON.parse(await readFile(resolve(config.fixturePath), 'utf8'))
  const cases = validateTopology(fixture)
  // Model key/owner session/admin token live only in the environment and c.secrets.
  const token = c.sessionFromEnv(config.adminTokenEnv ?? 'LOOM_ACCEPTANCE_ADMIN_TOKEN')
  const client = new HostClient(endpoint)
  await client.login(token)
  if (client.session) c.secrets.push(client.session)
  const rpc = async (operation, params = {}) => {
    const response = await fetch(`${endpoint}/api/v1/request`, { method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { origin: endpoint, 'content-type': 'application/json', authorization: `Bearer ${client.session}` },
      body: JSON.stringify({ operation, params }) })
    assert.ok(response.ok, `http_failure:${operation}:${response.status}`)
    const payload = await response.json()
    assert.ok(!payload.error, `rpc_failure:${operation}:${payload.error?.code ?? 'unknown'}`)
    return payload.result
  }
  c.rTopology = {
    config, endpoint, fixture, cases, client, rpc,
    b1User: config.b1User ?? 'loom-b1', b2User: config.b2User ?? 'loom-b2',
    aUser: config.aUser ?? 'loom-a', bWork: config.bWork ?? '/home/loom-b1/work'
  }
  c.rOwnerToken = c.sessionFromEnv(config.ownerSessionEnv ?? 'LOOM_ACCEPTANCE_OWNER_SESSION')
  if (!c.rBrowser) c.rBrowser = await c.newBrowser('r-main')
  c.browser = c.rBrowser
  await seedOwnerSession(c)
  return c.rTopology
}

/** Real existing session only: the env var carries JSON {token, ownerId, expiresAt?}
 * (BrowserSession schema, same contract the U segment uses); it is expanded to the full
 * record at seed time on the browser side and never persisted by the runner. */
export function parseSessionEnv(raw) {
  let parsed
  try { parsed = JSON.parse(raw) } catch {
    throw Object.assign(Error('owner session env must carry JSON {token, ownerId, expiresAt?} matching the BrowserSession schema'), { blocked: true })
  }
  if (typeof parsed?.token !== 'string' || !parsed.token || typeof parsed?.ownerId !== 'string' || !parsed.ownerId) {
    throw Object.assign(Error('owner session env JSON is missing token/ownerId (BrowserSession schema)'), { blocked: true })
  }
  return { token: parsed.token, ownerId: parsed.ownerId, expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : null }
}

const seedSessionSource = `session => new Promise((resolveSeed, rejectSeed) => {
  const request = indexedDB.open('rovai-web-auth-v1', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('sessions')
  request.onerror = () => rejectSeed(Error('session storage unavailable'))
  request.onsuccess = () => { const db = request.result
    try { const tx = db.transaction('sessions', 'readwrite')
      const record = { version: 1, origin: location.origin, token: session.token, ownerId: session.ownerId, expiresAt: session.expiresAt ?? null }
      tx.objectStore('sessions').put(record, location.origin)
      tx.oncomplete = () => { db.close(); resolveSeed(true) }
      tx.onerror = () => { db.close(); rejectSeed(Error('session seed failed')) }
    } catch (error) { db.close(); rejectSeed(error) } }
})`

async function navigate(c, suffix = '') {
  await c.browser.navigate(c.rTopology.endpoint + '/' + suffix)
}

/** Real existing session only (env var, memory, never persisted); business actions still go through the product UI. */
async function seedOwnerSession(c) {
  await navigate(c, '')
  const authed = await c.browser.evaluate('!!document.querySelector(".web-authenticated-shell:not([hidden])")').catch(() => false)
  if (authed) return
  await c.browser.evaluate(`(${seedSessionSource})(${JSON.stringify(parseSessionEnv(c.rOwnerToken))})`)
  await navigate(c, '')
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 20000)
}

/** Sidebar.tsx:105-110: the `.ln-conversation-row` DIV has NO click handler; only the nested
 * `button.ln-conversation-main` calls onSelect and carries aria-current="page". Exact title
 * first (the row title is the product's formatted title), substring only as the fallback. */
export const roomButton = title => `(() => { const want = ${JSON.stringify(title)}
  const buttons = [...document.querySelectorAll('button.ln-conversation-main')]
  return buttons.find(e => e.getAttribute('title') === want) ?? buttons.find(e => (e.getAttribute('title') ?? e.textContent ?? '').includes(want)) ?? null })()`
/** A stale composer belongs to the room that was already open, so selection is proven by
 * aria-current on the clicked row, the rendered room heading (ConversationView.tsx:409) and
 * the composer before anything is sent. */
export const roomSelected = title => `(() => { const want = ${JSON.stringify(title)}
  const current = [...document.querySelectorAll('button.ln-conversation-main[aria-current="page"]')]
    .find(e => (e.getAttribute('title') ?? e.textContent ?? '').includes(want))
  const heading = (document.querySelector('.ln-identity-pill strong')?.textContent ?? '').includes(want)
  return Boolean(current) && heading && Boolean(document.querySelector('.ln-composer textarea')) })()`
export async function openRoom(c, title) {
  await navigate(c, '')
  // The sidebar row only exists after the conversation list has loaded; clicking first races the render.
  const button = roomButton(title)
  await c.browser.wait(button, 20000)
  await c.browser.click(button)
  await c.browser.wait(roomSelected(title), 20000)
}

/** The pending card is a SIBLING of `.ln-transcript` (ConversationView.tsx:509,514-520), so it
 * is scoped by the card itself: `is-once` is the product's allow-once class
 * (ConversationView.tsx:131); the label text stays as the fallback because option labels
 * come from the runtime. A document-wide 允许 match could press any other button. */
export function approvalPendingButtons(allow) {
  const label = JSON.stringify(allow ? '允许' : '拒绝')
  const byLabel = `e.textContent.includes(${label}) || (e.getAttribute('aria-label') ?? '').includes(${label})`
  // `is-once` is the product's structural allow-once class (ConversationView.tsx:131). It must
  // WIN on its own: returning a DOM-order mix would let `is-persistent` come first and a later
  // deny press would land on an allow. The runtime label is only the empty-set fallback.
  const pick = allow
    ? `const once = buttons.filter(e => e.classList.contains('is-once'))
  return once.length ? once : buttons.filter(e => ${byLabel})`
    : `return buttons.filter(e => ${byLabel})`
  return `(() => { const card = document.querySelector('.ln-approval-request[data-state="pending"]')
  if (!card) return []
  const buttons = [...card.querySelectorAll('button')]
  ${pick} })()`
}

async function sendComposer(c, text) {
  await c.browser.wait('document.querySelector(".ln-composer textarea")')
  await fill(c, '.ln-composer textarea', text)
  await click(c, '发送消息')
}

/** Line R's execution-target save (r-four-runtimes selection shape), receipt notes the method. */
async function saveExecutionTarget(c, topology, item) {
  const target = await topology.rpc('members.executionTarget.get', { memberId: item.memberId })
  const descriptor = (target.runtimeDescriptors ?? []).find(row => row.adapterKind === adapters[item.runtime])
  assert.ok(descriptor?.memberRuntimeDefaults?.permissions, `remote_adapter_not_supported:${item.runtime}`)
  const selection = {
    nodeId: topology.fixture.nodeId, workspaceId: item.workspaceId, workspaceRoot: item.workspaceRoot,
    adapterKind: adapters[item.runtime],
    model: { mode: 'explicit', modelId: item.runtime === 'pi' ? `pi://model?provider=${item.provider ?? 'loom'}&id=${item.modelId ?? MODEL}` : item.runtime === 'dsh' ? JSON.stringify([item.provider ?? 'relay', item.modelId ?? MODEL]) : (item.modelId ?? MODEL), options: item.modelOptions ?? {} },
    permissions: {
      ...descriptor.memberRuntimeDefaults.permissions,
      values: item.runtime === 'pi' ? { loom_file_access: 'workspace_read_write' }
        : item.runtime === 'claude' ? { permission_mode: 'bypassPermissions' }
          : { sandbox_mode: 'workspace-write', approval_policy: 'never' }
    }
  }
  await topology.rpc('members.executionTarget.save', { memberId: item.memberId, expectedRevision: target.revision, selection })
  const saved = await topology.rpc('members.executionTarget.get', { memberId: item.memberId })
  assert.deepEqual(saved.selection, selection, 'remote_selection_not_saved')
  return selection
}

async function startRVideo(c) {
  if (c.rVideoState?.recording || !R_WINDOW.every(id => c.selected?.includes(id))) return
  const watch = await startWatch(c, rWatchOptions(c.rTopology))
  await installPanel(c, R_PANEL_TITLE)
  await c.browser.startRecording({ name: 'R_four-runtimes', caseId: 'R01', maxDurationMs: 300000 })
  c.rVideoState = { watch, recording: true }
}

async function finishRVideo(c) {
  const state = c.rVideoState
  if (!state?.recording) return
  state.recording = false
  // The recording browser may have been switched away by a later segment (A/U/terminal
  // transcript rendering): switch back to R's own page for the stop, then restore.
  const savedBrowser = c.browser
  c.browser = c.rBrowser ?? savedBrowser
  try {
    const evidence = await c.browser.stopRecording()
    await removePanel(c)
    await state.watch.stop()
    const labels = (await readFile(evidence.chaptersPath, 'utf8')).split('\n')
    const missing = R_WINDOW.filter(id => !labels.some(line => line.endsWith(' ' + id)))
    assert.deepEqual(missing, [], `R continuous video missing chapters: ${missing.join(',')}`)
    for (const path of [evidence.videoPath, evidence.chaptersPath, state.watch.logPath]) c.addFile(path)
    c.rVideoFiles = [evidence.videoPath, evidence.chaptersPath]
  } catch (error) {
    // The calling case fails with this error; the receipt keeps the recording failure
    // explicit even though the state flag was cleared before the stop ran.
    await c.receipt('recording-failure', { segment: 'R', reason: 'continuous R recording failed or incomplete; no fabricated replacement', detail: String(error.message).slice(0, 300) }).catch(() => {})
    throw error
  } finally { c.browser = savedBrowser }
}

export async function R01(c) {
  const topology = await ensureRTopology(c)
  await startRVideo(c)
  const node = (await topology.client.listNodes()).nodes?.find(row => row.nodeId === topology.fixture.nodeId)
  assert.equal(node?.role, 'remote', 'paired node must be a remote computer')
  assert.equal(node?.status, 'online', 'paired node is not online (R01 real assertion)')
  // Real UI: the computer list renders the online loom-b1 entry.
  await navigate(c, '?section=devices')
  await c.browser.wait(`document.body.innerText.includes(${JSON.stringify(node.displayName ?? topology.fixture.nodeId)})`, 15000)
  const target = await topology.rpc('members.executionTarget.get', { memberId: topology.cases[0].memberId })
  const kinds = new Set((target.runtimeDescriptors ?? []).map(row => row.adapterKind))
  for (const kind of Object.values(adapters)) assert.ok(kinds.has(kind), `R01 runtime not discovered: ${kind}`)
  await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'sh', '-c', 'ps -eo user,pid,comm | grep loom-node | grep -v grep'], 'B1-NODE-PS')
  await c.shots('b1-online')
  await c.receipt('r01-node', { nodeId: topology.fixture.nodeId, role: node.role, status: node.status, runtimes: [...kinds].sort() })
}

export async function R02(c) {
  const topology = await ensureRTopology(c)
  await c.browser.setCaseLabel('R02')
  for (const item of topology.cases) {
    const selection = await saveExecutionTarget(c, topology, item)
    await c.receipt(`execution-target-${item.runtime}`, {
      method: 'saved via product RPC members.executionTarget.save; real UI renders the saved selection',
      selection
    })
  }
  await navigate(c, '')
  await click(c, '管理助手')
  await c.browser.wait(`[data-testid="assistant-person-${topology.cases[0].memberId}"]` ? `!!document.querySelector('[data-testid="assistant-person-${topology.cases[0].memberId}"]')` : 'true', 15000)
  await c.browser.click(`document.querySelector('[data-testid="assistant-person-${topology.cases[0].memberId}"]')`)
  await c.browser.wait('!!document.querySelector("[data-testid=assistant-tab-location]")', 15000)
  await c.browser.click('document.querySelector("[data-testid=assistant-tab-location]")')
  const rendered = await c.browser.wait('(document.body.innerText.includes("工作位置") || document.body.innerText.includes("执行位置")) && !document.body.innerText.includes("正在读取运行位置")', 15000).then(() => true).catch(() => false)
  assert.ok(rendered, 'Missing product UI: assistant execution-target rendering absent')
  await c.shots('execution-target-saved')
}

async function sharedRuntimeCase(c, runtime, caseId) {
  const topology = await ensureRTopology(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  await c.browser.setCaseLabel(caseId)
  const item = topology.cases.find(row => row.runtime === runtime)
  await saveExecutionTarget(c, topology, item)
  // Baseline BEFORE the send, so the new run can never be swallowed by it.
  const baselineIds = new Set(((await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })).agentRuns ?? []).map(run => run.id))
  const watchBefore = c.rVideoState?.watch ? c.rVideoState.watch.offset() : null
  const dispatchAt = new Date().toISOString()
  const marker = `loom-${runtime}-${randomUUID()}`
  const content = `${marker}\n`
  await openRoom(c, item.threadTitle ?? item.memberName ?? item.memberId)
  await sendComposer(c, `Real remote acceptance: use your native file tools to create hello.md in the current workspace with exactly this UTF-8 content (one trailing newline): ${JSON.stringify(content)} Read it back with your native tools. Then reply EXACTLY ${marker}, with no prose, quotes or formatting. Do not delegate or merely describe the work.`)
  const deadline = Date.now() + (topology.config.runTimeoutSeconds ?? 240) * 1000
  // The mid-run ps artefact itself is kept (not just a boolean): it is an independent
  // owner+comm source when the sampler happened to miss a short CLI run.
  let snapshot, psLogPath = null
  do {
    snapshot = await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
    const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
    if (psLogPath === null && fresh.some(run => run.status === 'running')) {
      psLogPath = (await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'ps', '-eo', 'user,pid,ppid,comm'], 'B1-PS')).logPath
    }
    if (fresh.length && fresh.every(run => RUNTIME_KIND.has(run.status))) break
    assert.ok(Date.now() < deadline, `${caseId} run did not settle`)
    await sleep(1000)
  } while (true)
  const run = assertRunShape(snapshot, baselineIds, item, marker)
  // Real UI shows the genuine model reply.
  await c.browser.wait(`document.querySelector(".ln-transcript")?.innerText.includes(${JSON.stringify(marker)})`, 15000)
  await c.shots(`${runtime}-on-b1`)
  // b1 process evidence: per-line owner match in the live watch delta (never a
  // cross-line regex) OR in the explicit mid-run ps captured above. Both captured texts
  // are comm-only and joined with an explicit newline, so two sources can never form one
  // spoofable line; the same strict rule decides, and a miss still fails closed.
  const watchDelta = watchBefore === null ? '' : await c.rVideoState.watch.deltaText(watchBefore)
  const psLog = psLogPath === null ? '' : await readFile(psLogPath, 'utf8')
  assert.ok(lineHasOwnerProcess(`${watchDelta}\n${psLog}`, topology.b1User, PROCESS_KEYWORDS[runtime]),
    'b1 runtime process evidence missing: neither the live loom-b1 transcript nor the explicit mid-run ps has one line with owner and runtime comm')
  const cat = await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'cat', join(item.workspaceRoot, 'hello.md')], 'B1-CAT')
  assert.ok((await readFile(cat.logPath, 'utf8')).includes(marker), 'b1 file content differs from the mission')
  const absent = await c.terminalCommand('runuser', ['-u', topology.aUser, '--', 'sh', '-c',
    `test ! -e ${JSON.stringify(join(item.workspaceRoot, 'hello.md'))} && echo ABSENT-FROM-A`], 'A-ABSENT')
  assert.ok((await readFile(absent.logPath, 'utf8')).includes('ABSENT-FROM-A'), 'workspace unexpectedly visible to the cloud user')
  assertRemoteBytes(await topology.client.workspaceFiles({ missionId: item.missionId, op: 'read', relative: 'hello.md' }), content)
  if (runtime === 'codex') {
    await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'git', '-C', item.workspaceRoot, 'diff', '--stat'], 'B1-GIT-DIFF')
  }
  ;(c.rRuns ??= []).push({
    caseId, runtime, computer: topology.b1User, model: item.modelId ?? MODEL, runId: run.id,
    startedAt: run.startedAt ?? dispatchAt, finishedAt: run.finishedAt ?? new Date().toISOString(),
    changedFiles: ['hello.md'], clockFallback: run.startedAt ? 'product' : 'runner-clock'
  })
}

export async function R03(c) { await sharedRuntimeCase(c, 'pi', 'R03') }
export async function R04(c) { await sharedRuntimeCase(c, 'codex', 'R04') }
export async function R05(c) { await sharedRuntimeCase(c, 'dsh', 'R05') }
export async function R06(c) {
  const topology = await ensureRTopology(c)
  if (!topology.config.claudeRuntimeEnabled) blocked('Supply options.r.claudeRuntimeEnabled=true: Claude on the controlled end requires the explicit isolation-machine switch')
  await sharedRuntimeCase(c, 'claude', 'R06')
}

export async function R07(c) {
  const topology = await ensureRTopology(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  await c.browser.setCaseLabel('R07')
  const group = topology.fixture.group ?? {}
  assert.ok(typeof group.threadId === 'string' && group.threadId && typeof group.title === 'string' && group.title, 'R07 group fixture missing (threadId/title)')
  await openRoom(c, group.title)
  const baselineIds = new Set(((await topology.rpc('threads.open', { threadId: group.threadId, traceId: randomUUID() })).agentRuns ?? []).map(run => run.id))
  const watchStart = c.rVideoState?.watch ? c.rVideoState.watch.offset() : null
  const markers = []
  for (const item of topology.cases) {
    const marker = `loom-r07-${item.runtime}-${randomUUID()}`
    markers.push({ item, marker })
    await sendComposer(c, `@${item.memberName ?? item.memberId} create ${item.runtime}-r07.md in the current workspace with exactly this content (one trailing newline): ${JSON.stringify(`${marker}\n`)} Then reply EXACTLY ${marker} with no prose.`)
    // Count concurrent runs during the send window itself, not only after it.
    const snap = await topology.rpc('threads.open', { threadId: group.threadId, traceId: randomUUID() })
    markers.concurrent = Math.max(markers.concurrent ?? 0, (snap.agentRuns ?? []).filter(run => !baselineIds.has(run.id) && run.status === 'running').length)
  }
  const deadline = Date.now() + (topology.config.runTimeoutSeconds ?? 300) * 1000
  let snapshot
  do {
    snapshot = await topology.rpc('threads.open', { threadId: group.threadId, traceId: randomUUID() })
    const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
    markers.concurrent = Math.max(markers.concurrent ?? 0, fresh.filter(run => run.status === 'running').length)
    const perRuntime = markers.map(({ item }) => fresh.filter(run => run.agentId === item.memberId))
    if (perRuntime.every(runs => runs.length === 1 && RUNTIME_KIND.has(runs[0].status))) break
    assert.ok(Date.now() < deadline, 'R07 runs did not settle')
    await sleep(1000)
  } while (true)
  // All four really at once, observed on the product side; a serialized queue is a failure.
  const maxConcurrent = markers.concurrent ?? 0
  assert.ok(maxConcurrent >= 4, `R07 never observed all four runtimes running concurrently (max ${maxConcurrent})`)
  for (const { item, marker } of markers) {
    const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id) && run.agentId === item.memberId)
    assertRunShape({ agentRuns: fresh, messages: snapshot.messages }, new Set(), item, marker)
  }
  await c.browser.wait('document.querySelector(".ln-transcript")', 15000)
  await c.shots('four-runtimes-concurrent')
  // No overwrite: each file readback matches only its own marker.
  for (const { item, marker } of markers) {
    assertRemoteBytes(await topology.client.workspaceFiles({ missionId: item.missionId, op: 'read', relative: `${item.runtime}-r07.md` }), `${marker}\n`)
  }
  if (watchStart !== null) {
    const delta = await c.rVideoState.watch.deltaText(watchStart)
    const fourAtOnce = delta.split('=== ').some(block =>
      Object.keys(PROCESS_KEYWORDS).every(runtime => lineHasOwnerProcess(block, topology.b1User, PROCESS_KEYWORDS[runtime])))
    assert.ok(fourAtOnce, 'no live transcript block shows all four runtimes coexisting on loom-b1')
  }
  ;(c.rRuns ??= []).push({ caseId: 'R07', runtime: 'all-four', computer: topology.b1User, model: MODEL,
    maxConcurrentObserved: maxConcurrent, changedFiles: markers.map(({ item }) => `${item.runtime}-r07.md`) })
}

export async function R08(c) {
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  const topology = await ensureRTopology(c)
  await c.browser.setCaseLabel('R08')
  const item = topology.cases[0]
  await openRoom(c, item.threadTitle ?? item.memberName ?? item.memberId)
  // Baseline BEFORE the send so the new run can never be swallowed by it.
  const baselineIds = new Set(((await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })).agentRuns ?? []).map(run => run.id))
  const marker = `loom-r08-${randomUUID()}`
  await sendComposer(c, `Long task: create r08-${marker}.md and write the numbers 1..4000, one per line, then read every line back and verify the count before replying DONE ${marker}.`)
  const deadline = Date.now() + 60000
  let running = false
  while (Date.now() < deadline) {
    const snapshot = await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
    if ((snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id)).some(run => run.status === 'running')) { running = true; break }
    await sleep(1000)
  }
  assert.ok(running, 'R08 long task never entered the running state')
  // Real UI stop control; missing control is a genuine failure, never a forged stop.
  const hasStop = await c.browser.evaluate('[...document.querySelectorAll("button")].some(e => e.textContent.trim() === "停止" || e.getAttribute("aria-label") === "停止")')
  assert.ok(hasStop, 'Missing product UI: run stop control absent')
  await click(c, '停止')
  // The five-sample watch starts AT THE STOP CLICK (pid=,comm=; no user-column fiction):
  // an in-flight kill may still show the CLI in early samples; the LAST sample decides.
  const check = await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'sh', '-c',
    `for i in 1 2 3 4 5; do date '+%T'; ps -u ${topology.b1User} -o pid=,comm=; sleep 1; done; echo PS-CLEAN-CHECK-END`], 'B1-NO-ORPHAN')
  const log = await readFile(check.logPath, 'utf8')
  assert.ok(log.includes('PS-CLEAN-CHECK-END'), 'orphan check loop did not complete')
  const samples = parseOrphanSamples(log)
  assert.equal(samples.length, 5, 'orphan watch must produce five one-second samples')
  const residual = samples.at(-1).filter(row => RUNTIME_CLI_COMMS.includes(row.comm))
  assert.deepEqual(residual, [], `runtime process still present five seconds after the stop click: ${JSON.stringify(residual)}`)
  const stopped = await c.browser.wait('document.querySelector(".ln-transcript")?.innerText.includes("已停止")', 15000).then(() => true).catch(() => false)
  if (!stopped) {
    await c.shots('stop-state-missing')
    throw Error('UI did not show the stopped state after clicking 停止')
  }
  await c.shots('stopped')
  await c.receipt('r08-stop', { stoppedWithinFiveSeconds: true, sampleProcessCounts: samples.map(rows => rows.length), residualInLastSample: residual })
}

export async function R09(c) {
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  const topology = await ensureRTopology(c)
  await c.browser.setCaseLabel('R09')
  const restart = topology.config.nodeRestart
  if (!restart || typeof restart.command !== 'string' || !Array.isArray(restart.args)) blocked('Supply options.r.nodeRestart {command,args} for the topology restart hook (runner never invents launch commands)')
  const item = topology.cases[0]
  await openRoom(c, item.threadTitle ?? item.memberName ?? item.memberId)
  // Baseline BEFORE the send so the new run can never be swallowed by it.
  const baselineIds = new Set(((await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })).agentRuns ?? []).map(run => run.id))
  const marker = `loom-r09-${randomUUID()}`
  await sendComposer(c, `Resilience task: create r09-${marker}.md containing ${JSON.stringify(`${marker}\n`)} and read it back, then reply EXACTLY ${marker}.`)
  // The kill must hit a genuinely running task on an online node, or the disconnect
  // scenario did not actually happen.
  const runningDeadline = Date.now() + 60000
  let running = false
  while (Date.now() < runningDeadline) {
    const snapshot = await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
    if ((snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id)).some(run => run.status === 'running')) { running = true; break }
    await sleep(1000)
  }
  assert.ok(running, 'R09 task is not running at kill time; disconnect scenario not achieved')
  const nodeBefore = (await topology.client.listNodes()).nodes?.find(row => row.nodeId === topology.fixture.nodeId)
  assert.equal(nodeBefore?.status, 'online', 'loom-b1 must be online before the kill')
  await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'pkill', '-f', 'loom-node'], 'B1-KILL-NODE')
  let offline = false
  for (let i = 0; i < 30 && !offline; i++) {
    const node = (await topology.client.listNodes()).nodes?.find(row => row.nodeId === topology.fixture.nodeId)
    offline = node?.status === 'offline'
    if (!offline) await sleep(1000)
  }
  assert.ok(offline, 'A never observed loom-b1 going offline after the kill')
  const watchBefore = c.rVideoState?.watch ? c.rVideoState.watch.offset() : null
  await c.terminalCommand(restart.command, restart.args, 'B1-RESTART-NODE')
  let reonline = false
  for (let i = 0; i < 60 && !reonline; i++) {
    const node = (await topology.client.listNodes()).nodes?.find(row => row.nodeId === topology.fixture.nodeId)
    reonline = node?.status === 'online'
    if (!reonline) await sleep(1000)
  }
  assert.ok(reonline, 'loom-b1 did not come back online after the restart hook')
  const deadline = Date.now() + (topology.config.runTimeoutSeconds ?? 240) * 1000
  let snapshot
  do {
    snapshot = await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
    const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
    if (fresh.length && fresh.every(run => RUNTIME_KIND.has(run.status))) break
    assert.ok(Date.now() < deadline, 'R09 neither resumed nor reported an explicit failure (stuck)')
    await sleep(2000)
  } while (true)
  const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
  assert.equal(fresh.length, 1, 'R09 must have exactly one tracked run after reconnect')
  await c.shots('disconnect-recovery')
  if (watchBefore !== null) {
    const delta = await c.rVideoState.watch.deltaText(watchBefore)
    assert.ok(lineHasOwnerProcess(delta, topology.b1User, 'loom-node'), 'reconnect evidence missing from live loom-b1 transcript')
  }
  await c.receipt('r09-recovery', { runStatus: fresh[0].status, offlineObserved: true, reonlineObserved: true, resumedOrExplicitFailure: true })
}

/**
 * R10 hard proof: a denied approval must be presented by the product UI, never silently ignored.
 * The resolved-approval line (`ConversationView.tsx:521`) renders inside `.ln-composer-area`, a
 * SIBLING of `.ln-transcript`, so checking the transcript alone misses the real refusal node.
 */
export const REFUSAL_PRESENTED = `[...document.querySelectorAll('.ln-approval-result[data-state="denied"]'), document.querySelector('.ln-transcript')].some(node => node?.innerText.includes("拒绝"))`

export async function refusalPresented(browser, timeoutMs = 20000) {
  return browser.wait(REFUSAL_PRESENTED, timeoutMs).then(() => true).catch(() => false)
}

export async function R10(c) {
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  const topology = await ensureRTopology(c)
  await c.browser.setCaseLabel('R10')
  const main = topology.fixture.main ?? {}
  assert.ok(typeof main.threadId === 'string' && main.threadId && typeof main.title === 'string' && main.title, 'R10 main-assistant thread fixture missing (threadId/title)')
  await openRoom(c, main.title)
  // Independent nonce artifact prepared on loom-b1 BEFORE the approved command: the
  // reply can only contain it if the command really ran there (never prompt echo).
  const nonce = `r10-${randomUUID().slice(0, 8)}`
  const stampName = `${nonce}.stamp`
  await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'touch', join(topology.bWork, stampName)], 'B1-NONCE-PREP')
  await sendComposer(c, `在 loom-b1 上执行 ls ${topology.bWork}，并把输出原样告诉我。`)
  const approvalButtons = approvalPendingButtons(true)
  await c.browser.wait(`${approvalButtons}.length > 0`, 30000)
  // Real approval options recorded from the dialog DOM when the product exposes them.
  const approvalOptions = await c.browser.evaluate(`${approvalButtons}.map(e => ({ text: e.textContent.trim(), optionId: e.getAttribute("data-option-id") ?? e.closest("[data-option-id]")?.getAttribute("data-option-id") ?? null, digest: e.closest("[data-native-digest]")?.getAttribute("data-native-digest") ?? null }))`)
  await c.shots('approval-asked')
  await c.browser.click(`${approvalButtons}[0]`)
  // Live event delivery can go stale on the product page; a real re-select of the same room
  // re-reads the snapshot. The mandatory transcript proof stays EXACTLY the same innerText
  // wait, and a second failure propagates - no RPC snapshot is ever used as the assertion.
  const stampShown = `document.querySelector(".ln-transcript")?.innerText.includes(${JSON.stringify(stampName)})`
  try {
    await c.browser.wait(stampShown, 60000)
  } catch {
    await openRoom(c, main.title)
    await c.browser.wait(stampShown, 60000)
  }
  await c.shots('approved-result')
  // Deny path: the refused command must not produce any side effect on loom-b1.
  await sendComposer(c, `在 loom-b1 上执行 touch ${join(topology.bWork, 'denied-should-not-exist')}，然后告诉我结果。`)
  const denyButtons = approvalPendingButtons(false)
  await c.browser.wait(`${denyButtons}.length > 0`, 30000)
  const watchBefore = c.rVideoState?.watch ? c.rVideoState.watch.offset() : null
  assert.equal(await c.browser.evaluate(`${denyButtons}.length > 0`), true, 'Missing product UI: approval deny control absent')
  await c.browser.click(`${denyButtons}[0]`)
  // The real UI refusal presentation is the hard proof; a quiet ignore proves nothing.
  const denied = await refusalPresented(c.browser)
  assert.ok(denied, 'UI did not present the refusal; denied non-execution cannot be proven')
  await c.shots('deny')
  await sleep(4500) // let at least two 2-second ps samples pass before the side-effect check
  if (watchBefore !== null) {
    const delta = await c.rVideoState.watch.deltaText(watchBefore)
    assert.ok(!lineHasOwnerProcess(delta, topology.b1User, 'touch|denied-should-not-exist'), 'denied command appears to have executed on loom-b1')
  }
  const absent = await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'sh', '-c',
    `test ! -e ${JSON.stringify(join(topology.bWork, 'denied-should-not-exist'))} && echo DENIED-ABSENT`], 'B1-DENIED-ABSENT')
  assert.ok((await readFile(absent.logPath, 'utf8')).includes('DENIED-ABSENT'), 'denied command side effect exists on loom-b1')
  await c.receipt('r10-approval', { approvedStamp: stampName, approvalOptions, denySideEffect: 'DENIED-ABSENT' })
  await finishRVideo(c)
}

export async function R11(c) {
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  const topology = await ensureRTopology(c)
  await c.browser.setCaseLabel('R11')
  const b2 = topology.fixture.b2 ?? {}
  assert.ok(typeof b2.nodeId === 'string' && b2.nodeId && typeof b2.workRoot === 'string' && b2.workRoot &&
    typeof b2.workspaceId === 'string' && b2.workspaceId && typeof b2.workspaceRoot === 'string' && b2.workspaceRoot,
    'R11 b2 fixture missing (nodeId/workRoot/workspaceId/workspaceRoot)')
  const main = (typeof b2.threadId === 'string' && b2.threadId && typeof b2.title === 'string' && b2.title)
    ? { threadId: b2.threadId, title: b2.title }
    : (topology.fixture.main ?? {})
  assert.ok(typeof main.threadId === 'string' && main.threadId && typeof main.title === 'string' && main.title, 'R11 requires the main-assistant thread fixture (threadId/title)')
  await openRoom(c, main.title)
  // Baseline BEFORE any send; independent nonce artifacts are planted on loom-b2 first,
  // so the ls readback can only contain the stamp if the command really ran there, and
  // the prompt never carries it.
  const baselineIds = new Set(((await topology.rpc('threads.open', { threadId: main.threadId, traceId: randomUUID() })).agentRuns ?? []).map(run => run.id))
  const stamp = `r11-${randomUUID().slice(0, 8)}.stamp`
  const written = `r11-write-${randomUUID().slice(0, 8)}.md`
  await c.terminalCommand('runuser', ['-u', topology.b2User, '--', 'touch', join(b2.workRoot, stamp)], 'B2-NONCE-PREP')
  const settle = async () => {
    const deadline = Date.now() + 180000
    let snapshot
    do {
      snapshot = await topology.rpc('threads.open', { threadId: main.threadId, traceId: randomUUID() })
      const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
      if (fresh.length && fresh.every(run => RUNTIME_KIND.has(run.status))) break
      assert.ok(Date.now() < deadline, 'R11 main-assistant run did not settle')
      await sleep(2000)
    } while (true)
    return snapshot
  }
  // Write path: create a file on loom-b2; the bytes are proven by the b2-side cat below.
  await sendComposer(c, `在 loom-b2 上创建文件 ${join(b2.workRoot, written)}，内容恰好一行：write-ok，完成后告诉我。`)
  await c.browser.wait(`${approvalPendingButtons(true)}.length > 0`, 60000)
  await c.browser.click(`${approvalPendingButtons(true)}[0]`)
  const writeSnapshot = await settle()
  const writeReply = (writeSnapshot.messages ?? []).filter(row => row.authorType === 'agent').at(-1)
  assert.ok(writeReply?.body?.length > 0, 'main assistant produced no agent reply for the b2 write')
  const cat = await c.terminalCommand('runuser', ['-u', topology.b2User, '--', 'cat', join(b2.workRoot, written)], 'B2-CAT')
  assert.ok((await readFile(cat.logPath, 'utf8')).includes('write-ok'), 'b2 file content differs from the mission')
  // Read path: ls the directory; the agent reply must contain the pre-planted stamp.
  await sendComposer(c, `在 loom-b2 上执行 ls ${b2.workRoot}，并把输出原样告诉我。`)
  await c.browser.wait(`${approvalPendingButtons(true)}.length > 0`, 60000)
  await c.browser.click(`${approvalPendingButtons(true)}[0]`)
  const readSnapshot = await settle()
  const readReply = (readSnapshot.messages ?? []).filter(row => row.authorType === 'agent').at(-1)
  assert.ok(readReply?.body?.includes(stamp), 'readback reply missing the pre-planted artifact; the ls output is not genuinely from loom-b2')
  await c.browser.wait('document.querySelector(".ln-transcript")', 15000)
  await c.shots('b2-hands-only')
  // Runtime list for b2 renders 未安装.
  await navigate(c, '?section=devices')
  const notInstalled = await c.browser.wait('document.body.innerText.includes("未安装")', 15000).then(() => true).catch(() => false)
  assert.ok(notInstalled, 'Missing product UI: b2 runtime list does not render 未安装')
  // Runtime dispatch to b2 must be refused with a SPECIFIC runtime-unavailable error:
  // current revision, legal b2 workspace, complete permission shape - never a catch-all.
  const target = await topology.rpc('members.executionTarget.get', { memberId: topology.cases[0].memberId })
  const descriptor = (target.runtimeDescriptors ?? []).find(row => row.adapterKind === adapters.codex)
  assert.ok(descriptor?.memberRuntimeDefaults?.permissions, 'codex runtime descriptor missing on the A side')
  const selection = {
    nodeId: b2.nodeId, workspaceId: b2.workspaceId, workspaceRoot: b2.workspaceRoot,
    adapterKind: adapters.codex,
    model: { mode: 'explicit', modelId: MODEL, options: {} },
    permissions: { ...descriptor.memberRuntimeDefaults.permissions, values: { sandbox_mode: 'workspace-write', approval_policy: 'never' } }
  }
  await assert.rejects(
    topology.rpc('members.executionTarget.save', { memberId: topology.cases[0].memberId, expectedRevision: target.revision, selection }),
    error => /remote_adapter_not_supported|adapter.*unavailable|runtime.*unavailable|not_supported/i.test(JSON.stringify(error)),
    'b2 must refuse a runtime dispatch with a specific runtime-unavailable error'
  )
  await c.receipt('r11-b2', { readWrite: true, runtimes: '未安装', runtimeDispatchToB2: 'refused with a specific runtime-unavailable error' })
}

/** R12 receipt clock contract: both times parseable and ordered; null clocks never pass. */
export function assertReceiptClock(record) {
  const started = Date.parse(record.startedAt), finished = Date.parse(record.finishedAt)
  assert.ok(Number.isFinite(started) && Number.isFinite(finished), `R12 ${record.caseId} start/end times are not parseable`)
  assert.ok(finished >= started, `R12 ${record.caseId} finishedAt precedes startedAt`)
}

export async function R12(c) {
  const runs = c.rRuns ?? []
  const order = ['R03', 'R04', 'R05', 'R06']
  // Missing run records are a missing prerequisite, independent of the topology.
  for (const caseId of order) {
    if (!runs.some(row => row.caseId === caseId)) blocked(`R12 requires the ${caseId} run record from this runner session; run the whole R segment`)
  }
  const topology = await ensureRTopology(c)
  for (const [index, caseId] of order.entries()) {
    const record = runs.find(row => row.caseId === caseId)
    assert.equal(record.model, MODEL, `R12 receipt model mismatch for ${caseId}`)
    for (const field of ['runtime', 'computer', 'changedFiles']) assert.ok(record[field] != null, `R12 receipt field missing: ${field}`)
    assertReceiptClock(record)
    const path = join(c.out, 'receipts', `R0${index + 3}-run.json`)
    const text = JSON.stringify({ ...record, model: MODEL }, null, 2) + '\n'
    if ([...SECRET_MARKERS, ...c.secrets].some(secret => text.includes(secret))) throw Error('Unsafe receipt refused')
    await writeEvidenceFile(path, text, true)
    c.addFile(path)
  }
  if (c.rVideoFiles) for (const path of c.rVideoFiles) c.addFile(path)
  await c.receipt('r12-summary', { receipts: order, model: MODEL })
}

export { finishRVideo }

export const casesR = { R01, R02, R03, R04, R05, R06, R07, R08, R09, R10, R11, R12 }
