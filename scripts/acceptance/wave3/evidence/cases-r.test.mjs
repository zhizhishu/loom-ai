import test from 'node:test'
import assert from 'node:assert/strict'
import { adapters, validateTopology, assertRunShape, assertRemoteBytes, assertReceiptClock, lineHasOwnerProcess, parseOrphanSamples, parseSessionEnv, rWatchOptions, R_WATCH_LOG, RUNTIME_CLI_COMMS, REFUSAL_PRESENTED, refusalPresented, R01, R06, R10, R11, R12 } from './cases-r.mjs'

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
