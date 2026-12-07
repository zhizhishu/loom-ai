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
import { errorDetails, redactText, redactValue } from './diagnostics.mjs'
import { click, fill } from './cases-w.mjs'

const MODEL = 'deepseek-v4.1-flash'
/** Claude on the controlled end is enabled by default; only an explicit disable
 * flag (`claudeRuntimeEnabled: false`, `LOOM_CLAUDE_RUNTIME_ENABLED=0`, or
 * `LOOM_CLAUDE_RUNTIME_DISABLED=1`) disables it. */
export function claudeRuntimeEnabled(config, env = process.env) {
  if (config?.claudeRuntimeEnabled === false) return false
  if (String(env?.LOOM_CLAUDE_RUNTIME_DISABLED ?? '').trim() === '1') return false
  if (String(env?.LOOM_CLAUDE_RUNTIME_ENABLED ?? '').trim() === '0') return false
  return true
}
// The closed runtime set (crates/loom-protocol v2 RuntimeKind / line-R adapters).
export const adapters = Object.freeze({ codex: 'codex-cli', claude: 'claude-code-cli', pi: 'pi', dsh: 'deepseek-harness' })
// Closed runtime identity per ps row: the owner is the real user column and the runtime is
// the kernel exe tag (or, only for an untagged legacy capture, the exact comm column).
const RUNTIME_PROCESS = Object.freeze({
  codex: { tag: 'codex', comms: ['codex'] },
  claude: { tag: 'claude', comms: ['claude', 'claude.exe'] },
  pi: { tag: 'pi', comms: ['pi'] },
  dsh: { tag: 'dsh', comms: ['deepseek-harness', 'dsh', 'MainThread'] }
})
// The closed exe tags a capture may print; `unknown`/`deleted`/`-` are explicit non-runtime states.
const RUNTIME_EXE_TAGS = ['codex', 'claude', 'pi', 'dsh', 'loom-node']
const ETIME = /^\d+(?:[-:]\d+)*$/
const EXE_TOKEN = /^exe=(\S+)$/
const R_WINDOW = ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08', 'R09', 'R10']
const RUNTIME_KIND = new Set(['succeeded', 'failed', 'cancelled'])
const sleep = ms => new Promise(done => setTimeout(done, ms))
const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }

/** One captured ps row, field by field: `owner pid ppid [etime] comm [exe=<tag>]`. Anything
 * else (a collided line, a comm with spaces, missing columns) is not a row, never evidence. */
export function parseProcessRow(line) {
  const tokens = String(line).trim().split(/\s+/)
  const tail = EXE_TOKEN.exec(tokens.at(-1))
  if (tail) tokens.pop()
  if (tokens.length < 4) return null
  const [owner, pid, ppid, ...rest] = tokens
  if (!/^\d+$/.test(pid) || !/^\d+$/.test(ppid)) return null
  const comm = rest.length === 1 ? rest[0] : rest.length === 2 && ETIME.test(rest[0]) ? rest[1] : null
  if (!comm) return null
  return { owner, pid: Number(pid), ppid: Number(ppid), comm, ...(tail ? { exe: tail[1] } : {}) }
}

/** Exact owner column AND exact runtime column on the SAME row. A tagged row is decided by
 * its kernel exe tag alone, so a renamed comm cannot name a runtime and exe=node/unknown/
 * deleted never does; the legacy comm list (the DSH-only MainThread included) counts only
 * when the capture carries no exe tag at all. */
export function runtimeRowMatches(line, user, runtime) {
  const spec = RUNTIME_PROCESS[runtime]
  assert.ok(spec, `unknown runtime for process evidence: ${runtime}`)
  const row = parseProcessRow(line)
  if (!row || row.owner !== user) return false
  return row.exe === undefined ? spec.comms.includes(row.comm) : row.exe === spec.tag
}

const WATCH_HEADER = /^=== .+ ===$/
const WORK_MARK = '-- work --'

/** Watch transcript frames. A `=== <instant> ===` header opens ONE ps instant and `-- work --`
 * closes it: the listing that follows (prefixed `work: `) and anything before the first header
 * are never process rows. A headerless capture (the mid-run ps) yields no frames. */
export function watchFrames(text) {
  const frames = []
  let current = null
  for (const line of String(text).replace(/\r/g, '').split('\n')) {
    if (WATCH_HEADER.test(line.trim())) { current = []; frames.push(current); continue }
    if (current === null) continue
    if (line.trim() === WORK_MARK) { current = null; continue }
    current.push(line)
  }
  return frames
}
/** Rows one captured source may contribute: a watch delta only the rows inside its frames, so an
 * old unprefixed work listing can never masquerade as a process; a headerless capture (the
 * mid-run ps, or a delta already reduced by this function) contributes every line. */
export const watchRows = text => {
  const lines = String(text).replace(/\r/g, '').split('\n')
  return lines.some(line => WATCH_HEADER.test(line.trim())) ? watchFrames(text).flat() : lines
}

/** R07: all four runtimes must appear inside the SAME `=== <instant> ===` frame, each on its
 * own row. A headerless prelude, rows split across instants, an owner mismatch, a work listing
 * and a generic `exe=node` row are never coexistence evidence. */
export function fourRuntimesInOneBlock(text, user) {
  return watchFrames(text).some(frame => Object.keys(RUNTIME_PROCESS)
    .every(runtime => frame.some(line => runtimeRowMatches(line, user, runtime))))
}

/** The only process matchers the R segment may pass: the four runtimes, the exact historical
 * spellings the older comm-only tests use, and the two non-runtime literals R09/R10 need. A
 * free-form regex is never compiled; an unknown matcher is refused. */
const PROCESS_MATCHERS = Object.freeze({
  codex: { runtime: 'codex' },
  claude: { runtime: 'claude' },
  pi: { runtime: 'pi' },
  dsh: { runtime: 'dsh' },
  'deepseek-harness': { runtime: 'dsh' },
  '(^|[ /])pi($|[ /])': { runtime: 'pi' },
  'loom-node': { tokens: ['loom-node'] },
  'touch|denied-should-not-exist': { tokens: ['touch', 'denied-should-not-exist'] }
})

/** Exact owner column plus either the runtime's closed identity (tag, or the legacy comm of an
 * untagged capture) or, for the R09/R10 literals, that exact comm/tag. Ownership, comm and tag
 * are all columns of one parsed ps row; nothing is matched by substring any more. */
const lineHasOwnerProcess = (text, user, matcher) => {
  const spec = PROCESS_MATCHERS[matcher]
  assert.ok(spec, `unsupported process matcher: ${matcher}`)
  return watchRows(text).some(line => {
    if (spec.runtime) return runtimeRowMatches(line, user, spec.runtime)
    const row = parseProcessRow(line)
    return Boolean(row) && row.owner === user && spec.tokens.some(token => row.comm === token || row.exe === token)
  })
}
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
 * disk: exact secret values (and any residual marker line) are redacted per chunk, then
 * the sanitized text is appended to the log and pushed to the panel. A matched marker
 * never kills the watcher or drops the transcript: the recording stays as evidence and
 * the final whole-tree scan remains the publication gate. Only minimal non-sensitive
 * fields are collected (user/pid/ppid/etime/comm — never argv). Spawn errors and child
 * exit are tracked; cleanup kills the whole process group. */
export async function startWatch(c, { user, script, logName, panel = true }) {
  await mkdir(join(c.out, 'terminal'), { recursive: true })
  const logPath = join(c.out, 'terminal', logName)
  let transcript = '', spawnFailed = null, exitCode, redactions = 0, redactedLines = 0
  let stderrTail = ''
  let writeQueue = Promise.resolve(), writeFailed = null
  const killTree = signal => {
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch {} }
  }
  const child = spawn(user ? 'runuser' : 'sh', user ? ['-u', user, '--', 'sh', '-c', script] : ['-c', script],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  child.on('error', error => { spawnFailed = error.message })
  child.stderr.on('data', chunk => { if (stderrTail.length < 8192) stderrTail += chunk.toString('utf8').slice(0, 8192 - stderrTail.length) })
  child.on('close', code => { exitCode = code })
  const sanitize = text => {
    const needles = [...SECRET_MARKERS, ...c.secrets]
    const redacted = redactText(text, c.secrets)
    const lines = redacted.split('\n').map(line => {
      if (!needles.some(marker => line.includes(marker))) return line
      redactedLines += 1
      return '[UNSAFE-LINE-REDACTED]'
    })
    return lines.join('\n')
  }
  child.stdout.on('data', chunk => {
    const before = chunk.toString('utf8')
    const clean = sanitize(before)
    if (clean !== before) redactions += 1
    transcript += clean
    // Deliberately minimal comm-only capture; the queued append is flushed and checked
    // at stop so an I/O failure is never swallowed.
    writeQueue = writeQueue.then(() => appendFile(logPath, clean)).catch(error => { writeFailed = writeFailed ?? error })
    if (panel) c.browser.evaluate(`window.__wave3TranscriptPanel?.append(${JSON.stringify(clean)})`).catch(() => {})
  })
  const stop = async () => {
    killTree('SIGTERM')
    const deadline = Date.now() + 3000
    while (exitCode === undefined && Date.now() < deadline) await sleep(50)
    if (exitCode === undefined) killTree('SIGKILL')
    await writeQueue
    if (writeFailed) throw writeFailed
    if (spawnFailed) throw Error(`watch spawn failed: ${spawnFailed}`)
    return logPath
  }
  c.cleanups.push(stop)
  return { logPath, offset: () => transcript.length, deltaText: async from => transcript.slice(from), stop,
    redactions: () => ({ chunks: redactions, lines: redactedLines }), stderrTail: () => redactText(stderrTail, c.secrets) }
}

/** POSIX single-quote escaping. JSON.stringify is NOT shell escaping: double quotes still
 * expand $(...) and backticks, so every generated input goes through this instead. */
export const shQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`

/** Kernel truth for the sampled pid: /proc/<pid>/exe is the executed file, so a native CLI
 * started through /proc/self/fd/51 still resolves to its real binary even though its comm is
 * the fd number. Only a closed, path-free tag is ever printed: the target itself never
 * reaches the log or the panel, and a deleted target is never reclassified from its basename. */
const EXE_TAG = `tag=unknown
target=$(readlink "/proc/$pid/exe" 2>/dev/null)
case "$target" in
  '') tag=unknown ;;
  *' (deleted)') tag=deleted ;;
  */codex) tag=codex ;;
  */claude|*/claude.exe) tag=claude ;;
  */runtime-pi/node/node|*/runtime-pi/pi) tag=pi ;;
  */runtime-dsh/node/node|*/runtime-dsh/dsh) tag=dsh ;;
  */loom-node) tag=loom-node ;;
  *) base=\${target##*/}
     case "$base" in ''|*[!A-Za-z0-9._-]*) tag='-' ;; pi|dsh|loom-node) tag='-' ;; *) tag=$base ;; esac ;;
esac`

/** A row prints only when its comm column is a closed runtime comm or its exe tag is a closed
 * runtime tag: a generic `exe=node` row and a numeric comm on its own never print. */
const ROW_FILTER = `case "$comm" in codex|claude|claude.exe|pi|dsh|deepseek-harness|MainThread|loom-node) show=1 ;; *) show=0 ;; esac
case "$tag" in codex|claude|pi|dsh|loom-node) show=1 ;; esac
[ "$show" = 1 ] || continue`

// comm-only ps rows (`user,pid,ppid,etime,comm`) plus the kernel exe tag, never argv, so no
// runtime secret can reach disk or the panel. One ps instant per `=== ... ===` block (R07
// reads blocks as instants); 0.25 s keeps the sampler inside a short CLI run (Run5 R06: ~1.5 s).
const b1WatchScript = workRoot => `while :; do
  echo "=== $(date '+%F %T') ==="
  ps -eo user=,pid=,ppid=,etime=,comm= | while read -r owner pid ppid etime comm; do
    ${EXE_TAG}
    ${ROW_FILTER}
    printf '%s %s %s %s %s exe=%s\\n' "$owner" "$pid" "$ppid" "$etime" "$comm" "$tag"
  done
  echo "-- work --"
  ls ${shQuote(workRoot)} 2>&1 | while IFS= read -r entry; do printf 'work: %s\\n' "$entry"; done
  sleep 0.25
done`

/** The same row shape for the explicit mid-run B1-PS artefact: one ps instant, no header. */
export const b1PsScript = `ps -eo user=,pid=,ppid=,etime=,comm= | while read -r owner pid ppid etime comm; do
    ${EXE_TAG}
    ${ROW_FILTER}
    printf '%s %s %s %s %s exe=%s\\n' "$owner" "$pid" "$ppid" "$etime" "$comm" "$tag"
  done`

/** Single-instant snapshot matching b1OrphanScript's exact columns (taken right before the stop click). */
export function b1OrphanSnapshotScript(user) {
  return `date '+%T'
ps -u ${shQuote(user)} -o pid=,comm= | while read -r pid comm; do
  ${EXE_TAG}
  printf '%s %s exe=%s\\n' "$pid" "$comm" "$tag"
done`
}

/** R08 stop proof scoped to the stopped runtime: prior completed cases (e.g. R05/R07) may
 * legitimately leave IdleWarm RuntimeFleet hosts (30 min TTL), so R08 proves both that no new
 * process of the stopped runtime remains AND that at least one pre-stop target runtime process
 * was actually reaped within five seconds (or zero target processes remain when none existed
 * before stop). Unresolved identities still fail closed separately. */
export function evaluateR08StopProof({ beforeRows = [], afterRows = [], runtime }) {
  const stopSpec = RUNTIME_PROCESS[runtime]
  assert.ok(stopSpec, `R08 requires a recognized stop target: ${runtime}`)
  const isTarget = row => row.exe === stopSpec.tag || (row.exe === undefined && stopSpec.comms.includes(row.comm))
  const beforeTarget = beforeRows.filter(isTarget)
  const afterTarget = afterRows.filter(isTarget)
  const beforePids = new Set(beforeTarget.map(row => row.pid))
  const afterPids = new Set(afterTarget.map(row => row.pid))
  const reapedTargetPids = [...beforePids].filter(pid => !afterPids.has(pid))
  const spawnedTargetResiduals = afterTarget.filter(row => !beforePids.has(row.pid))
  const otherRuntimeRows = afterRows.filter(row => !isTarget(row))
  return {
    stopTarget: runtime,
    beforeTargetPids: [...beforePids],
    afterTargetPids: [...afterPids],
    reapedTargetPids,
    spawnedTargetResiduals,
    otherRuntimeRows
  }
}

/** R08's five one-second orphan samples (`pid=,comm=` plus the same kernel exe tag). */
export function b1OrphanScript(user) {
  return `for i in 1 2 3 4 5; do
  date '+%T'
  ps -u ${shQuote(user)} -o pid=,comm= | while read -r pid comm; do
    ${EXE_TAG}
    printf '%s %s exe=%s\\n' "$pid" "$comm" "$tag"
  done
  sleep 1
done
echo PS-CLEAN-CHECK-END`
}

export const R_WATCH_LOG = 'R-b1-live.log'
/** Fixed parameter path so the watch log name can never be undefined (regression-tested). */
export function rWatchOptions(topology) {
  return { user: topology.b1User, script: b1WatchScript(topology.bWork), logName: R_WATCH_LOG, panel: true }
}

/** Five one-second ps samples parsed into per-sample rows; the LAST sample decides
 * orphanhood - an in-flight kill may still show the CLI early. A row is the legacy
 * two-column `pid comm` shape or `pid comm exe=<tag>` from the tagged orphan watch. */
export const RUNTIME_CLI_COMMS = ['codex', 'claude', 'pi', 'dsh', 'deepseek-harness']
export function parseOrphanSamples(text) {
  const samples = []
  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (/^\d{2}:\d{2}:\d{2}$/.test(line.trim())) { samples.push([]); continue }
    const match = /^\s*(\d+)\s+(\S+)(?:\s+exe=(\S+))?\s*$/.exec(line)
    if (match && samples.length) samples.at(-1).push({ pid: Number(match[1]), comm: match[2], ...(match[3] ? { exe: match[3] } : {}) })
  }
  return samples
}
/** Residual runtime processes in the last sample: a runtime comm OR the kernel exe tag, so a
 * numeric comm 51 with exe=codex/claude cannot slip through. */
export const orphanResidual = rows => rows.filter(row => RUNTIME_CLI_COMMS.includes(row.comm) || RUNTIME_CLI_COMMS.includes(row.exe))
/** A numeric comm is the /proc/self/fd exec shape and a recognized legacy runtime comm can be
 * a renamed or killed CLI; without a closed exe tag that identity is unresolved, so the orphan
 * proof refuses instead of reporting a clean end (`unknown`/`deleted`/`-` and a missing tag all
 * refuse). */
const LEGACY_RUNTIME_COMMS = [...new Set(Object.values(RUNTIME_PROCESS).flatMap(spec => spec.comms))]
export const unresolvedOrphanRows = rows => rows.filter(row =>
  (/^\d+$/.test(row.comm) || LEGACY_RUNTIME_COMMS.includes(row.comm)) && !RUNTIME_EXE_TAGS.includes(row.exe))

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
  const request = indexedDB.open('loom-web-auth-v1', 1)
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
  await c.browser.wait('!!document.querySelector(\'button.ln-send-button[aria-label="发送消息"]:not([disabled])\')', 15000)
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
  // owner+comm+kernel-exe-tag source when the sampler happened to miss a short CLI run.
  let snapshot, psLogPath = null
  do {
    snapshot = await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
    const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
    if (psLogPath === null && fresh.some(run => run.status === 'running')) {
      psLogPath = (await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'sh', '-c', b1PsScript], 'B1-PS')).logPath
    }
    if (fresh.length && fresh.every(run => RUNTIME_KIND.has(run.status))) break
    assert.ok(Date.now() < deadline, `${caseId} run did not settle`)
    await sleep(1000)
  } while (true)
  const run = assertRunShape(snapshot, baselineIds, item, marker)
  // Real UI shows the genuine model reply.
  await c.browser.wait(`document.querySelector(".ln-transcript")?.innerText.includes(${JSON.stringify(marker)})`, 15000)
  await c.shots(`${runtime}-on-b1`)
  // b1 process evidence: the strict per-row rule (exact owner column plus the kernel exe
  // tag, or the exact comm of an untagged legacy capture) applied to the live watch delta
  // OR to the explicit mid-run ps. Both captured texts are joined with an explicit newline,
  // so two sources can never form one spoofable row; a miss still fails closed.
  const watchDelta = watchBefore === null ? '' : await c.rVideoState.watch.deltaText(watchBefore)
  const psLog = psLogPath === null ? '' : await readFile(psLogPath, 'utf8')
  // The watch delta is reduced to its framed process rows first, so an old unprefixed work
  // listing is never glued to the mid-run ps; each source still joins with an explicit newline.
  assert.ok(lineHasOwnerProcess(`${watchRows(watchDelta).join('\n')}\n${psLog}`, topology.b1User, runtime),
    'b1 runtime process evidence missing: no row with the exact loom-b1 owner and the runtime exe tag (or exact legacy comm) in the live transcript or the mid-run ps')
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
  if (!claudeRuntimeEnabled(topology.config)) blocked('Supply options.r.claudeRuntimeEnabled=true or set LOOM_CLAUDE_RUNTIME_ENABLED=1: Claude on the controlled end requires the explicit isolation-machine switch')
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
    assert.ok(fourRuntimesInOneBlock(delta, topology.b1User),
      'no single live transcript ps instant shows all four runtimes coexisting on loom-b1')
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
  const preStop = await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'sh', '-c', b1OrphanSnapshotScript(topology.b1User)], 'B1-PRE-STOP')
  const preStopSamples = parseOrphanSamples(await readFile(preStop.logPath, 'utf8'))
  const preStopResidual = preStopSamples.length ? orphanResidual(preStopSamples.at(-1)) : []
  await click(c, '停止')
  // The five-sample watch starts AT THE STOP CLICK (pid=,comm= plus the kernel exe tag; no
  // user-column fiction): an in-flight kill may still show the CLI in early samples; the
  // LAST sample decides, and an unresolved identity there refuses the proof.
  const check = await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'sh', '-c', b1OrphanScript(topology.b1User)], 'B1-NO-ORPHAN')
  const log = await readFile(check.logPath, 'utf8')
  assert.ok(log.includes('PS-CLEAN-CHECK-END'), 'orphan check loop did not complete')
  const samples = parseOrphanSamples(log)
  assert.equal(samples.length, 5, 'orphan watch must produce five one-second samples')
  const residual = orphanResidual(samples.at(-1))
  const proof = evaluateR08StopProof({ beforeRows: preStopResidual, afterRows: residual, runtime: item.runtime })
  assert.deepEqual(proof.spawnedTargetResiduals, [],
    `newly spawned ${item.runtime} process still present five seconds after the stop click: ${JSON.stringify(proof.spawnedTargetResiduals)}`)
  if (proof.beforeTargetPids.length > 0) {
    assert.ok(proof.reapedTargetPids.length >= 1,
      `stopped ${item.runtime} process did not exit within five seconds after the stop click: before=${JSON.stringify(proof.beforeTargetPids)} after=${JSON.stringify(proof.afterTargetPids)}`)
  } else {
    assert.deepEqual(proof.afterTargetPids, [],
      `stopped ${item.runtime} process still present five seconds after the stop click: ${JSON.stringify(proof.afterTargetPids)}`)
  }
  // A numeric comm without a closed tag could still be a killed runtime's fd-exec process,
  // so a clean result is REFUSED instead of claimed.
  const unresolved = unresolvedOrphanRows(samples.at(-1))
  assert.deepEqual(unresolved, [], `orphan proof refused: the last sample carries a numeric comm with an unresolved executable identity (exe=unknown/deleted/-): ${JSON.stringify(unresolved)}`)
  const stopped = await c.browser.wait('document.querySelector(".ln-transcript")?.innerText.includes("已停止")', 15000).then(() => true).catch(() => false)
  if (!stopped) {
    await c.shots('stop-state-missing')
    throw Error('UI did not show the stopped state after clicking 停止')
  }
  await c.shots('stopped')
  await c.receipt('r08-stop', {
    stoppedWithinFiveSeconds: true,
    stopTarget: proof.stopTarget,
    sampleProcessCounts: samples.map(rows => rows.length),
    beforeTargetPids: proof.beforeTargetPids,
    afterTargetPids: proof.afterTargetPids,
    reapedTargetPids: proof.reapedTargetPids,
    residualInLastSample: residual,
    otherRuntimeRows: proof.otherRuntimeRows,
    note: 'Pre-existing IdleWarm hosts from prior completed cases (30 min RuntimeFleet TTL) are recorded transparently; at least one active target runtime process must be reaped within five seconds and zero newly spawned target processes may remain.'
  })
}

export async function R09(c) {
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model R cases unrun')
  const topology = await ensureRTopology(c)
  await c.browser.setCaseLabel('R09')
  const restart = topology.config.nodeRestart
  if (!restart || typeof restart.command !== 'string' || !Array.isArray(restart.args)) blocked('Supply options.r.nodeRestart {command,args} for the topology restart hook (runner never invents launch commands)')
  // loom-node's own stdout and stderr are captured in SEPARATE files, never merged into the
  // runner terminal. Both paths are mandatory: a failed reconnect must be debuggable from the
  // node's own output, and the runner never invents a redirection the hook did not supply.
  for (const key of ['stdoutPath', 'stderrPath']) {
    if (typeof restart[key] !== 'string' || !isAbsolute(restart[key])) {
      blocked(`Supply options.r.nodeRestart.${key} (absolute loom-node ${key === 'stdoutPath' ? 'stdout' : 'stderr'} log file): loom-node output must stay in its own file`)
    }
  }
  const nodeLog = async path => {
    let bytes
    try { bytes = await readFile(path) } catch (error) { return { path, available: false, reason: errorDetails(error).message, tail: '' } }
    const text = redactText(bytes.toString('utf8'), c.secrets)
    return { path, available: true, bytes: bytes.length, tail: text.split('\n').slice(-80).join('\n').slice(-8192) }
  }
  const nodeTails = async () => ({ stdout: await nodeLog(restart.stdoutPath), stderr: await nodeLog(restart.stderrPath) })
  const echoTail = tails => `loom-node stdout tail: ${JSON.stringify(tails.stdout.tail)}; stderr tail: ${JSON.stringify(tails.stderr.tail)}`
  const persistTails = async () => {
    const tails = await nodeTails(), recorded = {}
    for (const kind of ['stdout', 'stderr']) {
      const target = join(c.out, 'logs', `R09-loom-node.${kind}.tail.log`)
      await writeEvidenceFile(target, tails[kind].tail.endsWith('\n') || !tails[kind].tail ? tails[kind].tail : `${tails[kind].tail}\n`, true)
      try { c.addFile?.(target) } catch { /* inventory failure is surfaced by the manifest */ }
      recorded[kind] = { path: tails[kind].path, available: tails[kind].available, bytes: tails[kind].bytes ?? null, evidence: target }
    }
    return { tails, recorded }
  }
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
  // The live transcript mark is taken BEFORE the destructive kill, so the evidence window
  // starts before the node is signalled and still covers the outage through the reconnect;
  // the later delta read proves only that this window was preserved, not a particular sample.
  const watchBefore = c.rVideoState?.watch ? c.rVideoState.watch.offset() : null
  // `-x` matches the kernel comm of the real loom-node daemon only, scoped to the owned user.
  // `-f` would also match the user's `sh -c` watch script (its argv literally contains
  // loom-node) and kill the very watcher whose continuous capture is the reconnect proof, so
  // argv matching is never used here.
  await c.terminalCommand('runuser', ['-u', topology.b1User, '--', 'pkill', '-x', 'loom-node'], 'B1-KILL-NODE')
  let offline = false
  for (let i = 0; i < 30 && !offline; i++) {
    const node = (await topology.client.listNodes()).nodes?.find(row => row.nodeId === topology.fixture.nodeId)
    offline = node?.status === 'offline'
    if (!offline) await sleep(1000)
  }
  assert.ok(offline, 'A never observed loom-b1 going offline after the kill')
  try {
    await c.terminalCommand(restart.command, restart.args, 'B1-RESTART-NODE')
  } catch (error) {
    const tails = await nodeTails()
    throw Object.assign(error, { message: `${error.message}; ${echoTail(tails)}`, nodeTails: tails })
  }
  let reonline = false
  for (let i = 0; i < 60 && !reonline; i++) {
    const node = (await topology.client.listNodes()).nodes?.find(row => row.nodeId === topology.fixture.nodeId)
    reonline = node?.status === 'online'
    if (!reonline) await sleep(1000)
  }
  if (!reonline) {
    const tails = await nodeTails()
    assert.fail(`loom-b1 did not come back online after the restart hook; ${echoTail(tails)}`)
  }
  const deadline = Date.now() + (topology.config.runTimeoutSeconds ?? 240) * 1000
  let snapshot
  do {
    snapshot = await topology.rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
    const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
    if (fresh.length && fresh.every(run => RUNTIME_KIND.has(run.status))) break
    if (Date.now() >= deadline) {
      const tails = await nodeTails()
      assert.fail(`R09 neither resumed nor reported an explicit failure (stuck); ${echoTail(tails)}`)
    }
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
  // Independent loom-node logs must exist and stay readable; a missing file is an explicit
  // error, never a silent pass. The redacted tails are persisted as evidence and inventoried.
  const captured = await persistTails()
  for (const kind of ['stdout', 'stderr']) {
    if (!captured.tails[kind].available) {
      assert.fail(`loom-node ${kind} log is unavailable at ${captured.tails[kind].path}: ${captured.tails[kind].reason}`)
    }
  }
  await c.receipt('r09-node-restart', { stdoutPath: restart.stdoutPath, stderrPath: restart.stderrPath,
    logs: captured.recorded, stdoutTail: captured.tails.stdout.tail, stderrTail: captured.tails.stderr.tail })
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
  const workspaceId = main.workspaceId
  if (typeof workspaceId !== 'string' || !workspaceId) blocked('R10 requires fixture.main.workspaceId')
  await sendComposer(c, `请调用 loom_loom 的 loom.workspace.run，workspaceId=${workspaceId}，执行 ls ${topology.bWork}。等待我在审批卡允许后执行，并把输出原样告诉我；不要改用文件列表工具。`)
  const approvalButtons = approvalPendingButtons(true)
  try {
    await c.browser.wait(`${approvalButtons}.length > 0`, 30000)
  } catch (error) {
    try {
      const snapshot = await topology.rpc('threads.open', { threadId: main.threadId, traceId: randomUUID() })
      await c.receipt('approval-missing', {
        runs: (snapshot.agentRuns ?? []).map(({ id, status }) => ({ id, status })),
        approvals: (snapshot.approvals ?? []).map(({ id, status, agentRunId, actionKind }) => ({ id, status, agentRunId, actionKind }))
      })
      await c.shots('approval-missing')
    } catch {}
    throw error
  }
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
  await sendComposer(c, `请调用 loom_loom 的 loom.workspace.run，workspaceId=${workspaceId}，执行 touch ${join(topology.bWork, 'denied-should-not-exist')}，等待我的审批，然后告诉我结果；不要改用文件写入工具。`)
  const denyButtons = approvalPendingButtons(false)
  await c.browser.wait(`${denyButtons}.length > 0`, 30000)
  const watchBefore = c.rVideoState?.watch ? c.rVideoState.watch.offset() : null
  assert.equal(await c.browser.evaluate(`${denyButtons}.length > 0`), true, 'Missing product UI: approval deny control absent')
  await c.browser.click(`${denyButtons}[0]`)
  // The real UI refusal presentation is the hard proof; a quiet ignore proves nothing.
  const denied = await refusalPresented(c.browser)
  assert.ok(denied, 'UI did not present the refusal; denied non-execution cannot be proven')
  await c.shots('deny')
  await sleep(4500) // let several 0.25 s ps samples pass before the side-effect check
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

// --- R11: Core-approved workspace_run turns on loom-b2 -------------------------------
// The approval a b2 turn needs is bound to the run, node and workspace that are current for
// THAT turn, and its command is additionally held to a closed, fixture-scoped grammar:
// read-only clauses plus one literal write of the mission's own file. That grammar is a
// test-fixture guard, NOT an OS sandbox - the product's own policy/approval path stays the
// enforcement point and every rule here only narrows what this case accepts as evidence.
// Closed per-command forms, NOT a command-name allowlist: each read-only command carries its
// own option subset and operand count. None of the requested b2 steps needs anything outside
// this table, so an option that names its own external path (`wc --files0-from=/etc/passwd`)
// or a positional form that writes (`hostname NAME`) is refused instead of passed through.
const R11_READ_FORMS = Object.freeze({
  hostname: { options: [], operands: [0, 0] },
  pwd: { options: [], operands: [0, 0] },
  ls: { options: ['-l', '-a', '-la', '-al', '-1'], operands: [1, 2] },
  stat: { options: ['-c', '-L'], operands: [1, 3] },
  cat: { options: [], operands: [1, 2] },
  wc: { options: ['-l', '-c', '-w', '-m'], operands: [1, 2] },
  od: { options: ['-c', '-An', '-t'], operands: [1, 3] },
  head: { options: ['-n'], operands: [1, 3] },
  test: { options: ['-e', '-f', '-d', '-s', '-z', '-n'], operands: [1, 3] }
})
// `write-ok` and the printf escape `write-ok\n` are the only literals a b2 write may carry.
const R11_WRITE_LITERALS = Object.freeze(['write-ok', 'write-ok\\n'])
// Shell constructs this case never models: parameter expansion, backslash escapes, tilde,
// brace and glob. Everywhere except inside SINGLE quotes (where the shell treats them
// literally) they are refused, so `"$HOME/x"`, `~/x`, `{a,b}`, `*.md` and `\x` never become a
// value this guard would then judge on the shell's behalf.
const R11_UNMODELED = Object.freeze(['$', '\\', '~', '{', '}', '*', '?', '[', ']'])
const R11_STDERR_TARGET = '/dev/null'
export const MAX_R11_TURN_APPROVALS = 5
export const R11_TURN_TIMEOUT_MS = 180000
// A click that comes back with one of these has NOT been approved by the product, so the turn
// never counts it (absence from the pending list stays the brief's "no longer pending").
const R11_REFUSED_APPROVAL_STATES = Object.freeze(['denied', 'rejected', 'expired', 'failed'])
const R11_DEADLINE_HIT = Symbol('r11-deadline-hit')

/** Quote-aware clause scanner for the R11 fixture guard. It never runs the text, it only
 * classifies it, so a construct it does not model is a refusal instead of a guess. A clause
 * is one `;`/`&&`/`||` segment: `words` in order, plus at most one `>` write target and one
 * `2>` stderr discard, both of which must end the clause. */
function r11Clauses(command) {
  const source = String(command)
  assert.ok(!/[\0\r\n]/.test(source), 'r11_command_control_character')
  assert.ok(!source.includes('`'), 'r11_command_backtick')
  // Refused GLOBALLY, quoting included: a command/process substitution is never inert evidence
  // for this case, even where single quotes would stop the shell from expanding it.
  assert.ok(!source.includes('$('), 'r11_command_substitution')
  assert.ok(!/[<>]\(/.test(source), 'r11_command_process_substitution')
  assert.ok(!source.includes('..'), 'r11_command_parent_segment')
  const clauses = []
  let words = [], write = null, stderr = false
  let pending = null, closed = false, afterSeparator = false
  let buffer = '', quoted = false, hasWord = false, quote = null
  const flushWord = () => {
    if (!hasWord) return
    const token = { value: buffer, quoted }
    buffer = ''; hasWord = false; quoted = false
    if (pending === 'stderr') {
      assert.equal(token.value, R11_STDERR_TARGET, 'r11_command_stderr_target_must_be_dev_null')
      stderr = true; pending = null; closed = true
      return
    }
    if (pending === 'write') {
      write = token; pending = null; closed = true
      return
    }
    assert.equal(closed, false, 'r11_command_word_after_redirect')
    words.push(token)
  }
  const closeClause = () => {
    flushWord()
    assert.equal(pending, null, 'r11_command_redirect_target_missing')
    assert.ok(words.length || write || stderr, 'r11_command_empty_clause')
    clauses.push({ words, write, stderr })
    words = []; write = null; stderr = false; closed = false
  }
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === "'" || char === '"') {
      if (quote === char) { quote = null; continue }
      if (quote === null) { quote = char; quoted = true; hasWord = true; afterSeparator = false; continue }
      buffer += char
      continue
    }
    // Refused outside SINGLE quotes (unquoted and inside double quotes alike), so no expansion,
    // escape, tilde, brace or glob can reach a token value; `printf 'write-ok\n'` stays legal
    // because a single-quoted backslash is a literal character.
    if (quote !== "'" && R11_UNMODELED.includes(char)) {
      throw Error(`r11_command_unmodeled_expansion:${char}`)
    }
    if (quote !== null) { buffer += char; continue }
    if (char === ' ' || char === '\t') { flushWord(); continue }
    if (char === ';') { closeClause(); afterSeparator = true; continue }
    if (char === '&') {
      assert.equal(source[index + 1], '&', 'r11_command_background')
      index += 1; closeClause(); afterSeparator = true; continue
    }
    if (char === '|') {
      assert.equal(source[index + 1], '|', 'r11_command_pipe')
      index += 1; closeClause(); afterSeparator = true; continue
    }
    if (char === '<') throw Error('r11_command_input_redirect')
    if (char === '#') throw Error('r11_command_comment')
    // Unquoted grouping is syntax this case never models (quoted parens stay inert literals).
    if (char === '(' || char === ')') throw Error('r11_command_grouping')
    afterSeparator = false
    if (char === '>') {
      assert.notEqual(source[index + 1], '(', 'r11_command_process_substitution')
      assert.notEqual(source[index + 1], '>', 'r11_command_append_redirect')
      assert.equal(pending, null, 'r11_command_duplicate_redirect')
      if (/^\d+$/.test(buffer) && !quoted) {
        assert.equal(buffer, '2', 'r11_command_fd_redirect')
        assert.equal(stderr, false, 'r11_command_duplicate_redirect')
        buffer = ''; hasWord = false; quoted = false; pending = 'stderr'
      } else {
        flushWord()
        assert.equal(write, null, 'r11_command_duplicate_redirect')
        pending = 'write'
      }
      continue
    }
    buffer += char; hasWord = true
  }
  assert.equal(quote, null, 'r11_command_unmatched_quote')
  assert.equal(afterSeparator, false, 'r11_command_empty_clause')
  // hasWord is the only reliable "a token is still buffered" flag - an empty `''` word has an
  // empty buffer - so the last clause is flushed on it too. Without it a final bare word was
  // silently dropped (`pwd; reboot` validated only `pwd`, a standalone `hostname` never ran).
  if (words.length || write || stderr || pending || hasWord) closeClause()
  return clauses
}

/** POSIX join for the remote b2 paths this case names. The guard must compare exactly one
 * spelling on every host, and Node's `join` uses the RUNNER's separator, so a fixture path
 * would otherwise gain backslashes that the command text never carries. */
const r11PosixJoin = (root, name) => `${String(root).replace(/\/+$/, '')}/${name}`

/** The b2 work root itself and paths under it are the only absolute roots this case accepts. A
 * root of `/` would make containment universal, so it is never a work root here. */
const r11WithinWorkRoot = (value, workRoot) => {
  const root = String(workRoot).replace(/\/+$/, '')
  if (root === '' || root === '/') return false
  return value === root || value.startsWith(`${root}/`)
}

/** The ONE file a b2 write may create: the mission's own file, named absolutely under the work
 * root or relatively (bare name / `./name`) with the work root as cwd. Nothing else. */
function r11CheckWriteTarget(target, { workRoot, writtenFile, cwd }) {
  if (target === r11PosixJoin(workRoot, writtenFile)) return
  assert.ok(target === writtenFile || target === `./${writtenFile}`, `r11_write_target_is_not_the_written_file:${target}`)
  assert.ok(cwd === '' || cwd === '.', 'r11_relative_write_target_requires_workspace_root_cwd')
}

/** Assembled token VALUES, never the raw source text: a quoted `'.'`+`'.'` pair assembles into
 * a real parent segment the raw precheck cannot see, so traversal is refused on the value the
 * shell would actually pass. Every absolute value must be the b2 work root or under it; the
 * one `/dev/null` this grammar admits is consumed as the `2>` target and never becomes a word. */
function r11CheckTokenValues(clause, workRoot) {
  for (const token of [...clause.words, ...(clause.write ? [clause.write] : [])]) {
    const value = token.value
    assert.ok(!value.split('/').includes('..'), `r11_command_parent_segment_in_token:${value}`)
    if (!value.startsWith('/')) continue
    assert.ok(r11WithinWorkRoot(value, workRoot), `r11_command_absolute_path_outside_work_root:${value}`)
  }
}

/** Closed grammar per clause: `;`/`&&`/`||` only, no pipe, no background, no unmodeled
 * expansion, no append, no comment, no input redirect, `2>/dev/null` as the only stderr
 * discard, and a closed per-command option/operand form for the read-only set. */
function r11CheckCommand(command, { mode, cwd, workRoot, writtenFile }) {
  const clauses = r11Clauses(command)
  assert.ok(clauses.length > 0, 'r11_command_missing')
  for (const clause of clauses) {
    assert.ok(clause.words.length > 0, 'r11_clause_without_command')
    const [head, ...rest] = clause.words
    const form = R11_READ_FORMS[head.value]
    if (form) {
      assert.equal(clause.write, null, 'r11_read_only_clause_must_not_write')
      const operands = []
      for (const token of rest) {
        if (!token.value.startsWith('-')) { operands.push(token); continue }
        assert.ok(form.options.includes(token.value),
          `r11_command_option_not_allowed:${head.value} ${token.value}`)
      }
      assert.ok(operands.length >= form.operands[0] && operands.length <= form.operands[1],
        `r11_command_operand_count:${head.value}`)
      r11CheckTokenValues(clause, workRoot)
      continue
    }
    assert.equal(mode, 'write', `r11_read_turn_only_allows_read_only_commands:${head.value}`)
    assert.ok(head.value === 'printf' || head.value === 'echo', `r11_command_not_allowed:${head.value}`)
    assert.ok(clause.write, 'r11_write_clause_needs_one_redirect_to_the_written_file')
    assert.equal(rest.length, 1, 'r11_write_literal_must_be_the_only_argument')
    assert.ok(R11_WRITE_LITERALS.includes(rest[0].value), `r11_write_literal_not_allowed:${rest[0].value}`)
    r11CheckWriteTarget(clause.write.value, { workRoot, writtenFile, cwd })
    r11CheckTokenValues(clause, workRoot)
  }
  return clauses.length
}

/** Pure R11 approval validator: the approval must be pending and bound to the CURRENT run,
 * the b2 node and the b2 workspace, and its single `shell.command` argument must satisfy the
 * fixture grammar for this turn's mode. A missing binding is a refusal - a timestamp or a
 * path substring is never a substitute for the binding itself. */
export function validateR11WorkspaceApproval(approval, { runId, mode, nodeId, workspaceId, workRoot, writtenFile } = {}) {
  assert.ok(mode === 'write' || mode === 'read', `r11_turn_mode_invalid:${mode}`)
  for (const [key, value] of Object.entries({ runId, nodeId, workspaceId })) {
    assert.ok(typeof value === 'string' && value, `r11_expected_${key}_missing`)
  }
  // Minimal POSIX spelling check instead of Node's host-dependent isAbsolute: the b2 work root
  // is a non-root POSIX path (a `/` root would make containment universal), and the guard must
  // judge exactly that spelling on any runner host.
  assert.ok(typeof workRoot === 'string' && workRoot.startsWith('/') && workRoot.length > 1 &&
    !workRoot.split('/').includes('..') && !/[\0-\x1f\x7f\\]/.test(workRoot),
    'r11_work_root_must_be_absolute_posix_non_root')
  assert.ok(typeof writtenFile === 'string' && writtenFile && !writtenFile.includes('/') &&
    !writtenFile.includes('\\') && !/[\0-\x1f\x7f]/.test(writtenFile) && !writtenFile.includes('..'),
    'r11_written_file_must_be_a_bare_relative_name')
  assert.ok(approval && typeof approval === 'object', 'r11_approval_missing')
  assert.equal(approval.status, 'pending', `r11_approval_not_pending:${approval.status}`)
  assert.ok(typeof approval.id === 'string' && approval.id, 'r11_approval_id_missing')
  assert.equal(approval.agentRunId, runId, 'r11_approval_bound_to_another_run')
  assert.equal(approval.actionKind, 'workspace_run', `r11_approval_is_not_a_workspace_run:${approval.actionKind}`)
  assert.ok(typeof approval.actionSummary === 'string' && approval.actionSummary.trim(), 'r11_approval_summary_missing')
  const input = approval.canonicalInput
  assert.ok(input && typeof input === 'object', 'r11_approval_canonical_input_missing')
  assert.equal(input.kind, 'workspace_run', `r11_approval_canonical_input_not_a_workspace_run:${input.kind}`)
  assert.equal(input.owner_node_id, nodeId, 'r11_approval_bound_to_another_node')
  const request = input.request
  assert.ok(request && typeof request === 'object', 'r11_approval_request_missing')
  assert.equal(request.workspaceId, workspaceId, 'r11_approval_bound_to_another_workspace')
  const operation = request.operation
  assert.ok(operation && typeof operation === 'object', 'r11_approval_operation_missing')
  assert.equal(operation.kind, 'run', `r11_approval_operation_is_not_a_run:${operation.kind}`)
  assert.equal(operation.toolId, 'shell.command', `r11_approval_tool_is_not_shell_command:${operation.toolId}`)
  assert.ok(Array.isArray(operation.args) && operation.args.length === 1 && typeof operation.args[0] === 'string',
    'r11_approval_args_must_be_exactly_one_string')
  const cwd = operation.cwd
  assert.ok(typeof cwd === 'string', 'r11_approval_cwd_missing')
  // Strict relative POSIX spelling: no absolute path, no drive letter, no backslash (a Windows
  // spelling the POSIX remote would read as a name), no control character and no parent segment.
  assert.ok(!/[\0-\x1f\x7f]/.test(cwd) && !cwd.startsWith('/') && !cwd.includes('\\') &&
    !/^[A-Za-z]:/.test(cwd) && !cwd.split('/').includes('..'),
    `r11_approval_cwd_must_be_relative:${cwd}`)
  r11CheckCommand(operation.args[0], { mode, cwd, workRoot, writtenFile })
  return { id: approval.id, actionSummary: approval.actionSummary, command: operation.args[0], cwd }
}

/** Every real pending approval card as the product renders it: the card's own first `p` (the
 * actionSummary line, ConversationView.tsx:126), its own busy flag and its own allow-once
 * control count. Nothing here reaches across cards. */
export const R11_PENDING_CARDS = `[...document.querySelectorAll('.ln-approval-request[data-state="pending"]')].map(card => ({
  summary: (card.querySelector('p')?.textContent ?? '').trim(),
  busy: card.getAttribute('aria-busy') === 'true',
  onceCount: [...card.querySelectorAll('button')].filter(e => e.classList.contains('is-once')).length
}))`

/** The allow-once control of the ONLY pending card, and only while its own first `p` still
 * matches the validated summary: the whole pending set is re-read at click time, so a changed,
 * duplicated, busy or newly added card yields `null` instead of pressing an arbitrary button.
 * `is-once` is the product's allow-once class (ConversationView.tsx:131). */
export function r11AllowOnceButton(actionSummary) {
  return `(() => { const want = ${JSON.stringify(String(actionSummary).trim())}
  const cards = [...document.querySelectorAll('.ln-approval-request[data-state="pending"]')]
  if (cards.length !== 1) return null
  const card = cards[0]
  if (card.getAttribute('aria-busy') === 'true') return null
  if ((card.querySelector('p')?.textContent ?? '').trim() !== want) return null
  const once = [...card.querySelectorAll('button')].filter(e => e.classList.contains('is-once'))
  return once.length === 1 && !once[0].disabled ? once[0] : null })()`
}

/** One R11 turn: poll the product snapshot, and for every pending approval that belongs to
 * this turn validate the canonical binding, prove the real UI card is the ONLY pending card and
 * exactly this one, press its allow-once control, and wait (bounded) until THAT id leaves the
 * pending set before the next one. Approvals are never resolved through an RPC, an id is never
 * approved twice, and a turn either settles one succeeded run (latched by id) with at least one
 * of its own approvals or fails inside the 180 s bound. */
export async function settleR11TurnWithApprovals({
  rpc, threadId, browser, baselineRunIds, baselineApprovalIds,
  mode, nodeId, workspaceId, workRoot, writtenFile,
  timeoutMs = R11_TURN_TIMEOUT_MS, pollMs = 1000,
  now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = handle => clearTimeout(handle)
}) {
  assert.equal(typeof rpc, 'function', 'r11_settle_requires_rpc')
  assert.ok(typeof threadId === 'string' && threadId, 'r11_settle_requires_thread')
  assert.ok(browser && typeof browser.evaluate === 'function' && typeof browser.click === 'function',
    'r11_settle_requires_the_real_product_ui')
  assert.ok(baselineRunIds instanceof Set && baselineApprovalIds instanceof Set, 'r11_settle_requires_both_baselines')
  assert.ok(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0,
    'r11_turn_timeout_must_be_a_positive_number')
  assert.ok(typeof pollMs === 'number' && Number.isFinite(pollMs) && pollMs > 0,
    'r11_turn_poll_must_be_a_positive_number')
  const bound = Math.min(timeoutMs, R11_TURN_TIMEOUT_MS)
  const deadline = now() + bound
  // Every snapshot, validation, UI survey and return passes this gate. Nothing in this helper
  // can be cancelled mid-flight, so the bound is enforced at each of those points rather than
  // claimed as an interruptible timeout.
  const withinBound = what => assert.ok(now() < deadline, `${what} exceeded the ${bound} ms R11 turn bound`)
  /** Race ONE awaited dependency against the REMAINING budget. A never-settling rpc, survey,
   * click or sleep can then never hold the turn past its bound: the operation is abandoned (a
   * pending fetch / selector cannot be force-cancelled from here, and this says so instead of
   * claiming it), the timer is always cleared, and nothing is clicked or returned afterwards. */
  const beforeDeadline = async (operation, what) => {
    const remaining = deadline - now()
    if (!(remaining > 0)) throw Error(`${what} exceeded the ${bound} ms R11 turn bound`)
    let timer = null
    const expired = new Promise(resolve => {
      timer = setTimer(() => resolve(R11_DEADLINE_HIT), remaining)
    })
    try {
      const settled = await Promise.race([Promise.resolve().then(operation), expired])
      if (settled === R11_DEADLINE_HIT) throw Error(`${what} exceeded the ${bound} ms R11 turn bound`)
      return settled
    } finally {
      if (timer !== null) clearTimer(timer)
    }
  }
  const approvedIds = []
  let latchedRunId = null
  /** The ONE fresh run of this turn, latched the first time it is observed, so a run that later
   * disappears or is replaced can never settle this turn with the previous run's approvals. */
  const latchRun = freshRuns => {
    assert.ok(freshRuns.length <= 1, `r11 turn grew ${freshRuns.length} runs; one turn is one fresh run`)
    if (!freshRuns.length) {
      assert.equal(latchedRunId, null, 'r11 fresh run disappeared mid-turn')
      return null
    }
    if (latchedRunId === null) latchedRunId = freshRuns[0].id
    assert.equal(freshRuns[0].id, latchedRunId, 'r11 fresh run was replaced mid-turn')
    return freshRuns[0]
  }
  const open = () => rpc('threads.open', { threadId, traceId: randomUUID() })
  while (true) {
    const snapshot = await beforeDeadline(open, 'r11 turn snapshot')
    withinBound('r11 turn snapshot')
    const freshRuns = (snapshot.agentRuns ?? []).filter(run => !baselineRunIds.has(run.id))
    const run = latchRun(freshRuns)
    const pending = (snapshot.approvals ?? []).filter(row => row?.status === 'pending' && !baselineApprovalIds.has(row.id))
    if (!pending.length) {
      if (run && RUNTIME_KIND.has(run.status)) {
        assert.equal(run.status, 'succeeded', `r11 run did not succeed (${run.status})`)
        const runApprovals = (snapshot.approvals ?? []).filter(row => row?.agentRunId === run.id)
          .map(({ id, status, actionKind }) => ({ id, status, actionKind }))
        assert.ok(approvedIds.length >= 1, `r11 turn settled with no approved approval; run=${run.id}; approvals=${JSON.stringify(runApprovals)}`)
        withinBound('r11 turn settle')
        return { snapshot, runId: run.id, approvedCount: approvedIds.length, approvedIds: [...approvedIds] }
      }
      withinBound('r11 turn')
      await beforeDeadline(() => sleep(pollMs), 'r11 turn poll')
      continue
    }
    assert.equal(pending.length, 1, `r11 turn has ${pending.length} pending approvals; one turn asks one at a time`)
    assert.ok(run, 'r11 pending approval must belong to exactly one current run')
    const approval = pending[0]
    assert.ok(!approvedIds.includes(approval.id), 'r11 approval id was already approved once; a duplicate click is refused')
    const validated = validateR11WorkspaceApproval(approval, {
      runId: run.id, mode, nodeId, workspaceId, workRoot, writtenFile
    })
    assert.ok(approvedIds.length < MAX_R11_TURN_APPROVALS,
      `r11 turn exceeded ${MAX_R11_TURN_APPROVALS} approvals; a sixth approval is refused`)
    withinBound('r11 approval')
    const cards = (await beforeDeadline(() => browser.evaluate(R11_PENDING_CARDS), 'r11 pending card survey')) ?? []
    withinBound('r11 pending card survey')
    if (!cards.length) {
      withinBound('r11 pending card')
      await beforeDeadline(() => sleep(pollMs), 'r11 pending card poll')
      continue
    }
    // The WHOLE pending set must be this one card: a second pending card (matching, mismatching
    // or busy) is ambiguous and is refused before any press.
    assert.equal(cards.length, 1, `r11 pending cards are ambiguous (${cards.length} pending cards); no click`)
    const card = cards[0]
    assert.equal(card?.busy, false, 'r11 pending card is busy; no click')
    assert.equal(String(card?.summary ?? '').trim(), validated.actionSummary.trim(),
      'r11 pending card summary does not match the validated approval; no click')
    assert.equal(card?.onceCount, 1, 'r11 pending card must expose exactly one allow-once control')
    withinBound('r11 pending card')
    await beforeDeadline(() => browser.click(r11AllowOnceButton(validated.actionSummary)), 'r11 approval click')
    approvedIds.push(approval.id)
    let cleared = false
    while (!cleared) {
      withinBound('r11 approval confirmation')
      const next = await beforeDeadline(open, 'r11 approval confirmation')
      withinBound('r11 approval confirmation')
      latchRun((next.agentRuns ?? []).filter(candidate => !baselineRunIds.has(candidate.id)))
      const row = (next.approvals ?? []).find(candidate => candidate?.id === approval.id)
      // Explicitly refused / expired after the click: never counted as an approval.
      assert.ok(!row || !R11_REFUSED_APPROVAL_STATES.includes(row.status),
        `r11 approval came back ${row?.status} after the click; the turn cannot count it`)
      cleared = !(row && row.status === 'pending')
      if (!cleared) await beforeDeadline(() => sleep(pollMs), 'r11 approval confirmation poll')
    }
  }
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
  assert.ok(b2.workRoot.startsWith('/') && b2.workRoot.length > 1 && !b2.workRoot.split('/').includes('..'),
    'R11 b2 workRoot must be a non-root absolute POSIX path without a parent segment')
  // Baselines are per turn and taken BEFORE each send. Independent nonce artifacts are
  // planted on loom-b2 first, so the ls readback can only contain the stamp if the command
  // really ran there, and no prompt ever carries it.
  const baselineOf = snapshot => ({
    runIds: new Set((snapshot.agentRuns ?? []).map(run => run.id)),
    approvalIds: new Set((snapshot.approvals ?? []).map(row => row.id))
  })
  const openThread = () => topology.rpc('threads.open', { threadId: main.threadId, traceId: randomUUID() })
  const writeBaseline = baselineOf(await openThread())
  const stamp = `r11-${randomUUID().slice(0, 8)}.stamp`
  const written = `r11-write-${randomUUID().slice(0, 8)}.md`
  const writeTarget = r11PosixJoin(b2.workRoot, written)
  await c.terminalCommand('runuser', ['-u', topology.b2User, '--', 'touch', r11PosixJoin(b2.workRoot, stamp)], 'B2-NONCE-PREP')
  const settleTurn = (baseline, mode) => settleR11TurnWithApprovals({
    rpc: topology.rpc, threadId: main.threadId, browser: c.browser, mode,
    baselineRunIds: baseline.runIds, baselineApprovalIds: baseline.approvalIds,
    nodeId: b2.nodeId, workspaceId: b2.workspaceId, workRoot: b2.workRoot, writtenFile: written
  })
  // Write path: one literal write of the mission's own file; the b2-side cat below proves the
  // bytes really landed there.
  await sendComposer(c, `请通过 loom_loom 的 loom.workspace.run（workspaceId=${b2.workspaceId}）在 loom-b2 上创建文件 ${writeTarget}，等待我在审批卡允许，不要使用本地 bash 或 write/edit。内容恰好一行 write-ok（带一个结尾换行）。只允许用这条写命令：printf 'write-ok\\n' > ${writeTarget} ，然后用 wc -l ${writeTarget} 和 od -c ${writeTarget} 读回确认，不要执行 whoami 等任何其他无关命令，最后告诉我结果。`)
  const writeTurn = await settleTurn(writeBaseline, 'write')
  const writeReply = (writeTurn.snapshot.messages ?? []).filter(row => row.authorType === 'agent').at(-1)
  assert.ok(writeReply?.body?.length > 0, 'main assistant produced no agent reply for the b2 write')
  const cat = await c.terminalCommand('runuser', ['-u', topology.b2User, '--', 'cat', writeTarget], 'B2-CAT')
  assert.ok((await readFile(cat.logPath, 'utf8')).includes('write-ok'), 'b2 file content differs from the mission')
  // The read baseline is refreshed from a fresh pre-send snapshot AFTER the write turn
  // settled, so the write run is already inside it: the previous write can never settle (or
  // be reported as) the read turn.
  const readPreSend = await openThread()
  const readBaseline = baselineOf(readPreSend)
  const writeRuns = (readPreSend.agentRuns ?? []).filter(run => !writeBaseline.runIds.has(run.id))
  assert.equal(writeRuns.length, 1, 'the write turn must leave exactly one run before the read send')
  assert.ok(readBaseline.runIds.has(writeRuns[0].id), 'the read baseline must already contain the write run')
  assert.equal(writeRuns[0].status, 'succeeded', 'the write run must still be the succeeded one at the read send')
  // Read path: ls the directory; the agent reply must contain the pre-planted stamp.
  await sendComposer(c, `请通过 loom_loom 的 loom.workspace.run（workspaceId=${b2.workspaceId}）在 loom-b2 上执行 ls -la ${b2.workRoot}，等待我在审批卡允许，并把输出原样告诉我；不要改用文件列表工具。`)
  const readTurn = await settleTurn(readBaseline, 'read')
  const readReply = (readTurn.snapshot.messages ?? []).filter(row => row.authorType === 'agent').at(-1)
  assert.ok(readReply?.body?.includes(stamp), 'readback reply missing the pre-planted artifact; the ls output is not genuinely from loom-b2')
  await c.browser.wait('document.querySelector(".ln-transcript")', 15000)
  await c.shots('b2-hands-only')
  // Runtime list for b2 renders 未安装.
  await navigate(c, '?section=devices')
  const notInstalled = await c.browser.wait('document.body.innerText.includes("未安装")', 15000).then(() => true).catch(() => false)
  assert.ok(notInstalled, 'Missing product UI: b2 runtime list does not render 未安装')
  // Runtime dispatch to b2 must be refused with a SPECIFIC runtime-unavailable error:
  // current revision, legal b2 workspace, complete permission shape - never a catch-all.
  const r11TargetMemberId = (typeof b2.memberId === 'string' && b2.memberId) ? b2.memberId : topology.cases[0].memberId
  const target = await topology.rpc('members.executionTarget.get', { memberId: r11TargetMemberId })
  const descriptor = (target.runtimeDescriptors ?? []).find(row => row.adapterKind === adapters.codex)
  assert.ok(descriptor?.memberRuntimeDefaults?.permissions, 'codex runtime descriptor missing on the A side')
  const selection = {
    nodeId: b2.nodeId, workspaceId: b2.workspaceId, workspaceRoot: b2.workspaceRoot,
    adapterKind: adapters.codex,
    model: { mode: 'explicit', modelId: MODEL, options: {} },
    permissions: { ...descriptor.memberRuntimeDefaults.permissions, values: { sandbox_mode: 'workspace-write', approval_policy: 'never' } }
  }
  await assert.rejects(
    topology.rpc('members.executionTarget.save', { memberId: r11TargetMemberId, expectedRevision: target.revision, selection }),
    // The rpc helper raises an AssertionError whose MESSAGE carries `rpc_failure:<code>`, so the
    // surfaced message and code are part of the haystack (Error#message is not enumerable).
    isR11RuntimeUnavailableError,
    'b2 must refuse a runtime dispatch with a specific runtime-unavailable error'
  )
  await c.receipt('r11-b2', {
    readWrite: true,
    writeApprovals: { count: writeTurn.approvedCount, ids: writeTurn.approvedIds },
    readApprovals: { count: readTurn.approvedCount, ids: readTurn.approvedIds },
    runtimes: '未安装',
    runtimeDispatchToB2: 'refused with a specific runtime-unavailable error'
  })
}

export function isR11RuntimeUnavailableError(error) {
  return /remote_catalog_program_unavailable|remote_catalog_installation_unavailable|remote_adapter_not_supported|adapter.*unavailable|runtime.*unavailable|not_supported/i
    .test(`${error?.message ?? ''} ${error?.code ?? ''} ${JSON.stringify(error)}`)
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
    const text = JSON.stringify(redactValue({ ...record, model: MODEL }, c.secrets), null, 2) + '\n'
    await writeEvidenceFile(path, text, true)
    c.addFile(path)
  }
  if (c.rVideoFiles) for (const path of c.rVideoFiles) c.addFile(path)
  await c.receipt('r12-summary', { receipts: order, model: MODEL })
}

export { finishRVideo }

export const casesR = { R01, R02, R03, R04, R05, R06, R07, R08, R09, R10, R11, R12 }
