import test from 'node:test'
import assert from 'node:assert/strict'
import { adapters, validateTopology, assertRunShape, assertRemoteBytes, assertReceiptClock, lineHasOwnerProcess, parseOrphanSamples, parseSessionEnv, rWatchOptions, R_WATCH_LOG, RUNTIME_CLI_COMMS, REFUSAL_PRESENTED, refusalPresented, roomButton, roomSelected, approvalPendingButtons, R01, R06, R10, R11, R12 } from './cases-r.mjs'

const item = { runtime: 'codex', memberId: 'member-c', threadId: 'thread-c', missionId: 'mission-c', workspaceId: 'workspace-c', workspaceRoot: '/home/loom-b1/work' }
const fixture = { aBoundary: 'cloud:A', bBoundary: 'desk:B', nodeId: 'node-B', cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh' }] }
const run = { id: 'run-new', agentId: item.memberId, status: 'succeeded', workspace: { path: item.workspaceRoot }, runtimeModel: { adapterKind: adapters.codex, modelId: 'deepseek-v4.1-flash' } }
const snapshot = () => ({ agentRuns: [run], messages: [{ sourceAgentRunId: run.id, authorType: 'agent', body: ` ${'marker'}\n` }] })

test('adapters are the frozen four-runtime set', () => {
  assert.deepEqual(adapters, { codex: 'codex-cli', claude: 'claude-code-cli', pi: 'pi', dsh: 'deepseek-harness' })
})

test('validateTopology requires every runtime once, distinct boundaries, absolute B workspaces and the required model', () => {
  assert.deepEqual(validateTopology(fixture).map(row => row.runtime), ['codex', 'claude', 'pi', 'dsh'])
  assert.throws(() => validateTopology({ ...fixture, bBoundary: fixture.aBoundary }), /distinct_AB/)
  assert.throws(() => validateTopology({ ...fixture, cases: fixture.cases.slice(1) }), /case_required:codex/)
  assert.throws(() => validateTopology({ ...fixture, cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh', workspaceRoot: 'relative/path' }] }), /absolute/)
  assert.throws(() => validateTopology({ ...fixture, cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh', modelId: 'other-model' }] }), /wrong_model/)
  assert.throws(() => validateTopology({ ...fixture, cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh' }, { ...item, runtime: 'dsh' }] }), /case_required/)
})

test('assertRunShape enforces owner, workspace, adapter, model and the source-linked marker reply', () => {
  assert.equal(assertRunShape(snapshot(), new Set(['old-run']), item, 'marker').id, run.id)
  for (const change of [
    { status: 'failed' }, { status: 'running' }, { agentId: 'other-member' },
    { workspace: { path: '/A/local' } },
    { runtimeModel: { adapterKind: 'pi', modelId: 'deepseek-v4.1-flash' } },
    { runtimeModel: { adapterKind: adapters.codex, modelId: 'other-model' } }
  ]) assert.throws(() => assertRunShape({ ...snapshot(), agentRuns: [{ ...run, ...change }] }, new Set(['old-run']), item, 'marker'))
  assert.throws(() => assertRunShape({ ...snapshot(), messages: [{ authorType: 'user', body: 'marker' }] }, new Set(['old-run']), item, 'marker'))
  assert.throws(() => assertRunShape({ ...snapshot(), agentRuns: [run, { ...run, id: 'second' }] }, new Set(['old-run']), item, 'marker'))
})

test('assertRemoteBytes verifies truncation flag, size and exact bytes', () => {
  const content = 'hello\n'
  const reply = { truncated: false, data: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content) }
  assertRemoteBytes(reply, content)
  assert.throws(() => assertRemoteBytes({ ...reply, truncated: true }, content))
  assert.throws(() => assertRemoteBytes({ ...reply, size: 99 }, content))
  assert.throws(() => assertRemoteBytes(reply, 'other\n'))
})

test('process evidence matches per ps line only: owner and runtime on the same line, never across lines', () => {
  const ps = 'loom-b1  111     1 0:05 loom-node\nloom-b1  222   111 0:02 codex\nroot      333     1 0:30 node'
  assert.equal(lineHasOwnerProcess(ps, 'loom-b1', 'codex'), true)
  assert.equal(lineHasOwnerProcess(ps, 'root', 'codex'), false, 'cross-line adjacency must not match')
  assert.equal(lineHasOwnerProcess(ps, 'loom-b1', 'deepseek-harness'), false)
  assert.equal(lineHasOwnerProcess(ps, 'loom-b1', '(^|[ /])pi($|[ /])'), false)
  assert.equal(lineHasOwnerProcess('loom-b1  444   111 0:01 pi\n', 'loom-b1', '(^|[ /])pi($|[ /])'), true)
})

test('R06 process evidence still proves ownership when the watch missed a short run but the mid-run ps has the line', () => {
  // Run5 R06 shape: the sampler never landed inside the ~1.5 s claude run, so the delta
  // carries loom-node only; the explicit mid-run ps (artefact log, not a boolean) does.
  const delta = ['=== 2026-12-03 10:11:01 ===', 'loom-b1    900      1 20:14 loom-node', '-- work --', 'hello.md',
    '=== 2026-12-03 10:11:02 ===', 'loom-b1    900      1 20:15 loom-node', '-- work --', 'hello.md'].join('\n')
  const ps = ['USER       PID  PPID COMMAND', 'loom-b1   4242   900 claude', 'root      4243     1 claude'].join('\n')
  assert.equal(lineHasOwnerProcess(delta, 'loom-b1', 'claude'), false, 'the watch delta alone proves nothing here')
  assert.equal(lineHasOwnerProcess(`${delta}\n${ps}`, 'loom-b1', 'claude'), true, 'the case joins both captured sources with an explicit newline')
  assert.equal(lineHasOwnerProcess(`${delta}\n${ps}`, 'loom-b1', 'codex'), false, 'a different runtime comm is never accepted')
})

test('R06 process evidence never accepts another owner or a cross-line join between the two sources', () => {
  const delta = 'loom-b1    900      1 20:14 loom-node'
  assert.equal(lineHasOwnerProcess(`${delta}\nUSER PID PPID COMMAND\nroot 4243 1 claude`, 'loom-b1', 'claude'), false,
    'the claude line under another owner is reported by ps but never accepted')
  assert.equal(lineHasOwnerProcess(`${delta}\n 4244 900 claude`, 'loom-b1', 'claude'), false,
    'the explicit newline keeps the owner and the comm on separate lines')
  assert.equal(lineHasOwnerProcess(`${delta} 4244 900 claude`, 'loom-b1', 'claude'), true,
    'without that separator the two sources would collapse into one spoofable line - that is why it is there')
})

test('R watch cadence stays one ps instant per block and below a short CLI run', () => {
  const { script } = rWatchOptions({ b1User: 'loom-b1', bWork: '/home/loom-b1/work' })
  assert.match(script, /\bsleep 1\b/, 'the sampler period must stay at one second')
  assert.equal(/\bsleep 2\b/.test(script), false, 'the 2 s period that missed Run5 R06 must not come back')
  assert.equal(script.split('ps -eo').length, 2, 'exactly one ps sample per `=== ... ===` block, as R07 reads blocks as instants')
  assert.ok(script.includes('user,pid,ppid,etime,comm'), 'comm only, never argv')
})

test('R watch parameters are fixed and regression-tested (log name never undefined)', () => {
  const topology = { b1User: 'loom-b1', bWork: '/home/loom-b1/work' }
  const options = rWatchOptions(topology)
  assert.equal(options.logName, R_WATCH_LOG)
  assert.equal(R_WATCH_LOG, 'R-b1-live.log')
  assert.equal(options.user, 'loom-b1')
  assert.ok(options.script.includes('comm'), 'watch collects comm only, never argv')
  assert.ok(!options.script.includes('--forest'), 'watch must not collect raw argv via --forest')
  assert.deepEqual(RUNTIME_CLI_COMMS.sort(), ['claude', 'codex', 'deepseek-harness', 'dsh', 'pi'])
})

test('five-sample orphan watch: the LAST sample decides, early in-flight samples do not fail', () => {
  const log = ['12:00:01', ' 111 loom-node', ' 222 codex', '12:00:02', ' 111 loom-node', '12:00:03', ' 111 loom-node', '12:00:04', ' 111 loom-node', '12:00:05', ' 111 loom-node', 'PS-CLEAN-CHECK-END'].join('\n')
  const samples = parseOrphanSamples(log)
  assert.equal(samples.length, 5)
  assert.ok(samples[0].some(row => row.comm === 'codex'), 'the first sample may still show the kill in flight')
  const residual = samples.at(-1).filter(row => RUNTIME_CLI_COMMS.includes(row.comm))
  assert.deepEqual(residual, [], 'vanished process must not fail the five-second check')
  const dirty = parseOrphanSamples(log.replace('12:00:05\n 111 loom-node', '12:00:05\n 111 loom-node\n 333 codex'))
  assert.ok(dirty.at(-1).some(row => row.comm === 'codex'), 'a real residue in the last sample must be detectable')
})

test('session env parses the BrowserSession schema and refuses fabricated shapes', () => {
  const session = parseSessionEnv(JSON.stringify({ token: 'tok-1', ownerId: 'owner-1', expiresAt: 123 }))
  assert.deepEqual(session, { token: 'tok-1', ownerId: 'owner-1', expiresAt: 123 })
  assert.deepEqual(parseSessionEnv(JSON.stringify({ token: 'tok-1', ownerId: 'owner-1' })).expiresAt, null)
  assert.throws(() => parseSessionEnv('not-json'), /BrowserSession schema/)
  assert.throws(() => parseSessionEnv(JSON.stringify({ token: 'tok-1' })), /ownerId/)
  assert.throws(() => parseSessionEnv(JSON.stringify({ ownerId: 'owner-1' })), /token/)
})

test('missing prerequisites block, never pass and never reach the network', async () => {
  for (const fn of [R01, R06, R10, R11, R12]) {
    await assert.rejects(fn({ options: {} }), error => error.blocked === true)
  }
})

test('R10 refusal proof reads the product denial node, not only the transcript', async () => {
  // The real conversation DOM: `.ln-approval-result` is a sibling of `.ln-transcript`.
  const page = (...nodes) => ({
    querySelectorAll: selector => nodes.filter(node => node.selector === selector),
    querySelector: selector => nodes.find(node => node.selector === selector) ?? null
  })
  const transcript = { selector: '.ln-transcript', innerText: '' }
  const denied = { selector: '.ln-approval-result[data-state="denied"]', innerText: 'touch denied-should-not-exist 已拒绝' }
  const approved = { selector: '.ln-approval-result[data-state="approved"]', innerText: 'ls work 已同意' }
  const presented = document => Boolean(new Function('document', `return (${REFUSAL_PRESENTED})`)(document))
  assert.equal(presented(page(transcript, denied)), true, 'the sibling denied result IS the refusal presentation')
  assert.equal(presented(page({ ...transcript, innerText: '已拒绝，未执行该命令' })), true, 'transcript wording also stands')
  assert.equal(presented(page(transcript, approved)), false, 'an approved result is never a refusal')
  assert.equal(presented(page(transcript)), false, 'a silent ignore must never pass')
  const browser = { wait: async (expression, timeoutMs) => { assert.equal(expression, REFUSAL_PRESENTED); assert.equal(timeoutMs, 20000); return true } }
  assert.equal(await refusalPresented(browser), true)
  assert.equal(await refusalPresented({ wait: async () => { throw Error('Evidence page condition timed out') } }), false, 'a wait timeout stays a failure')
})

test('R06 needs the explicit claude isolation switch; R12 needs in-session run records and ordered parseable clocks', async () => {
  await assert.rejects(R06({ options: { r: {} } }), error => error.blocked === true)
  await assert.rejects(R12({ options: {} }), error => error.blocked === true && /R03/.test(error.message))
  assertReceiptClock({ caseId: 'R03', startedAt: '2026-01-01T00:00:01Z', finishedAt: '2026-01-01T00:00:02Z' })
  assert.throws(() => assertReceiptClock({ caseId: 'R04', startedAt: null, finishedAt: null }), /not parseable/, 'null clocks never pass')
  assert.throws(() => assertReceiptClock({ caseId: 'R05', startedAt: '2026-01-01T00:00:02Z', finishedAt: '2026-01-01T00:00:01Z' }), /precedes/, 'end-before-start never passes')
})

test('R room opening presses the real sidebar button and proves the switch, never the row DIV', () => {
  // Sidebar.tsx:105-110: the row DIV has no click handler; only the nested button selects.
  const button = roomButton('主助手 · 验收')
  assert.ok(button.includes('button.ln-conversation-main'), 'the click target must be the select button')
  assert.equal(button.includes('ln-conversation-row'), false, 'the handler-less row DIV is never the target')
  assert.ok(button.indexOf("getAttribute('title') === want") < button.indexOf('includes(want)'), 'exact title match comes before the substring fallback')
  const selected = roomSelected('主助手 · 验收')
  assert.ok(selected.includes('button.ln-conversation-main[aria-current="page"]'), 'selection is proven by the product aria-current state')
  assert.ok(selected.includes('.ln-identity-pill strong'), 'the rendered room heading must be that room')
  assert.ok(selected.includes('.ln-composer textarea'), 'the composer must be ready before the send')
})

test('R10 approval buttons are scoped to the pending card and allow-once WINS structurally', () => {
  const allow = approvalPendingButtons(true)
  assert.ok(allow.includes('.ln-approval-request[data-state="pending"]'), 'the pending card scopes the search')
  assert.ok(allow.includes("buttons.filter(e => e.classList.contains('is-once'))"), 'allow-once is selected by its product class')
  assert.ok(allow.includes('return once.length ? once : buttons.filter('), 'the is-once set alone is returned; the label filter is only the empty fallback')
  assert.ok(allow.indexOf("classList.contains('is-once')") < allow.indexOf('允许'), 'structure is decided before any label text')
  assert.equal(/classList\.contains\('is-once'\)\s*\|\|/.test(allow), false, 'never an OR that lets is-persistent into the allow press')
  assert.equal(allow.includes('querySelectorAll("button")'), false, 'never a document-wide 允许 match')
  const deny = approvalPendingButtons(false)
  assert.ok(deny.includes('.ln-approval-request[data-state="pending"]') && deny.includes('拒绝'))
  assert.equal(deny.includes('is-once'), false, 'deny carries no allow class')
  assert.ok(REFUSAL_PRESENTED.includes('.ln-approval-result[data-state="denied"]'), 'the denial presentation check is unchanged')
})

// --- R06 end-to-end wiring: the real R06 -> sharedRuntimeCase path with a cached
// rTopology/rBrowser and real temp terminal logs. Fixtures stay local to the test file; no
// production seam is added for testing. The delta is the Run5 R06 shape (the claude.exe line
// is owned by root, never by loom-b1), so the case can only pass by reading the captured
// B1-PS artefact - reverting the wiring to delta-only fails this test. ---
async function r06Case({ psLines, deltaLines }) {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'loom-r06-wiring-'))
  const calls = []
  const item = { runtime: 'claude', memberId: 'member-claude', threadId: 'thread-claude', missionId: 'mission-claude',
    workspaceId: 'workspace-b1', workspaceRoot: '/home/loom-b1/work', memberName: 'Claude member' }
  // The composer text carries the run marker; the fake product echoes it back as the reply.
  const marker = () => /\bloom-claude-[0-9a-f-]{36}\b/.exec(calls.join('\n'))?.[0]
  const settled = () => ({ id: 'run-r06', agentId: item.memberId, status: 'succeeded', version: 1,
    workspace: { path: item.workspaceRoot }, runtimeModel: { adapterKind: 'claude-code-cli', modelId: 'deepseek-v4.1-flash' } })
  let selection = null, polls = 0
  const rpc = async (operation, params) => {
    calls.push(`rpc:${operation}`)
    if (operation === 'members.executionTarget.get') {
      return { revision: 1, selection, runtimeDescriptors: [{ adapterKind: 'claude-code-cli',
        memberRuntimeDefaults: { permissions: { permission_mode: 'bypassPermissions' } } }] }
    }
    if (operation === 'members.executionTarget.save') { selection = params.selection; return {} }
    if (operation !== 'threads.open') throw Error(`unexpected rpc ${operation}`)
    polls += 1
    if (polls === 1) return { agentRuns: [], messages: [] }
    if (polls === 2) return { agentRuns: [{ ...settled(), status: 'running' }], messages: [] } // the poll that triggers B1-PS
    return { agentRuns: [settled()], messages: [{ sourceAgentRunId: 'run-r06', authorType: 'agent', body: marker() }] }
  }
  const browser = {
    async navigate(url) { calls.push(`navigate:${url}`) },
    async wait(expression) { calls.push(`wait:${String(expression).slice(0, 60)}`); return true },
    async click(selector) { calls.push(`click:${String(selector).slice(0, 60)}`) },
    async evaluate(expression) { calls.push(String(expression)) }, // fill() records the composer text, hence the marker
    async setCaseLabel(caseId) { calls.push(`label:${caseId}`) }
  }
  const terminalCommand = async (command, args, suffix) => {
    calls.push(`terminal:${suffix}`)
    const logPath = join(dir, `${suffix}.log`)
    await writeFile(logPath, suffix === 'B1-PS' ? psLines : suffix === 'B1-CAT' ? `${marker()}\n` : 'ABSENT-FROM-A\n')
    return { exitCode: 0, evidenceStatus: 'pass', logPath }
  }
  const content = () => `${marker()}\n`
  const c = {
    options: {}, out: dir, caseId: 'R06', files: [], secrets: [], cleanups: [],
    rTopology: { endpoint: 'http://127.0.0.1:9', config: { claudeRuntimeEnabled: true, runTimeoutSeconds: 30 }, cases: [item],
      fixture: { nodeId: 'node-B' }, rpc, b1User: 'loom-b1', aUser: 'loom-a', b2User: 'loom-b2',
      client: { workspaceFiles: async () => ({ truncated: false, data: Buffer.from(content()).toString('base64'),
        size: Buffer.byteLength(content()) }) } },
    rBrowser: browser, browser,
    rVideoState: { recording: true, watch: { offset: () => 0, deltaText: async () => deltaLines } },
    shots: async name => { calls.push(`shot:${name}`) },
    receipt: async name => { calls.push(`receipt:${name}`) },
    terminalCommand
  }
  return { c, calls, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('R06 wiring proves ownership from the explicit B1-PS log when the delta has no loom-b1 claude.exe line', async () => {
  const deltaLines = ['=== 2026-12-03 10:11:01 ===', 'loom-b1    900      1 20:14 loom-node', 'root      4243      1 20:15 claude.exe',
    '-- work --', 'hello.md'].join('\n')
  const psLines = ['USER       PID  PPID COMMAND', 'loom-b1   4242   900 claude.exe', 'root      4243     1 claude.exe'].join('\n')
  assert.equal(lineHasOwnerProcess(deltaLines, 'loom-b1', 'claude'), false, 'the Run5 delta shape cannot prove ownership on its own')
  const { c, calls, cleanup } = await r06Case({ psLines, deltaLines })
  try { await R06(c) } finally { await cleanup() }
  assert.ok(calls.includes('terminal:B1-PS'), 'the mid-run ps artefact was captured')
  assert.equal(c.rRuns.length, 1)
  assert.equal(c.rRuns[0].runtime, 'claude')
  assert.ok(calls.includes('terminal:B1-CAT'), 'the run reached the file evidence after the ownership proof')
})

test('R06 wiring fails when only another owner owns the claude.exe ps line', async () => {
  const deltaLines = ['=== 2026-12-03 10:11:01 ===', 'loom-b1    900      1 20:14 loom-node', '-- work --', 'hello.md'].join('\n')
  const psLines = ['USER       PID  PPID COMMAND', 'root      4243      1 claude.exe', 'loom-b1    900      1 loom-node'].join('\n')
  const { c, calls, cleanup } = await r06Case({ psLines, deltaLines })
  try {
    await assert.rejects(() => R06(c), /b1 runtime process evidence missing/)
  } finally { await cleanup() }
  assert.equal(calls.includes('terminal:B1-CAT'), false, 'the failing case never reaches the file evidence')
  assert.equal(c.rRuns, undefined, 'a failed ownership proof records no run')
})
