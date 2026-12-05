import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { mockCliSource, toolProjectionSha256, validateEnvPassthrough, armSpecCapture, awaitDetachedSettlementAndSpec, assertFourWayReconciliation, assertUiCarriesContractText, messageBodyScript, C01, C02, C03, C04, C06, C09, C10, C11, C12,
  c01LaunchEnvArgv, C01_ENV_KEYS, C01_ENV_SCRIPT, frozenExecutableRefusalPresented, FROZEN_EXECUTABLE_REFUSAL, SLOT_RETAIN_TEST, CARGO_TEST_RESULT_PATTERN,
  C09_RUNTIME, RUNTIME_CLI_COMMS, parseProcessRows, parseOrphanSamples, runtimeCliPids, launchPids, launchOrphans, managedReceiptForRun, launchReadyForRun, coreCancelLaunchBinding, withCVideo,
  sensitivePassthroughValues, ensureTransparent, retireTransparentFixture } from './cases-c.mjs'

test('mock protocol variants carry the contract lines, the started marker and never the real CLI', () => {
  const ok = mockCliSource('ok', '/mock/marker')
  assert.ok(ok.includes("thread_id:'native-s'"), 'accepted sequence must bind native-s')
  assert.ok(ok.includes("turn_id:'native-t'"), 'accepted sequence must bind native-t')
  assert.ok(mockCliSource('no-accept', '/mock/marker').includes("thread_id:'s'"), 'unaccepted variant uses an unbound session id')
  assert.ok(mockCliSource('no-accept', '/mock/marker').includes("{type:'turn.started'}"), 'unaccepted variant lacks the turn binding')
  assert.ok(mockCliSource('truncate', '/mock/marker').includes('setInterval'), 'truncate variant never reaches completion')
  for (const variant of ['ok', 'no-accept', 'truncate']) {
    const source = mockCliSource(variant, '/mock/marker')
    assert.ok(source.includes("args.includes('--version')"), 'mock must pass the real discovery probe')
    assert.ok(source.includes("args.includes('app-server')"), 'mock must speak the app-server dialect')
    assert.ok(source.includes("if (markerPath) require('node:fs').writeFileSync(markerPath, 'started\\n')"), 'the started marker must be the FIRST exec action')
  }
})

/** The app-server half of the generated mock, sliced away from the legacy `exec` half.
 * Both dialects exist in one file, so every assertion below is scoped to one of them. */
const appServerDialect = source => {
  const start = source.indexOf("if (args.includes('app-server'))"), end = source.indexOf('} else {')
  assert.ok(start > 0 && end > start, 'the generated mock must keep one app-server branch and one legacy branch')
  return source.slice(start, end)
}
const STARTED_MARKER = "if (markerPath) require('node:fs').writeFileSync(markerPath, 'started\\n')"

test('mock app-server dialect keeps discovery and marks only its turn/start', () => {
  for (const variant of ['ok', 'no-accept', 'truncate']) {
    const appServer = appServerDialect(mockCliSource(variant, '/mock/marker'))
    // Discovery is retained: the Core probe sends initialize/initialized/account/read/model/list only.
    for (const method of ['initialize', 'account/read', 'model/list', 'thread/start', 'turn/start']) {
      assert.ok(appServer.includes(`request.method === '${method}'`), `${variant}: the app-server dialect must answer ${method}`)
    }
    // The started marker is the FIRST turn/start action and the only filesystem write here,
    // so no discovery RPC can ever produce it (C06 depends on that: a tampered binary must
    // never reach the dispatch, and a probe must never fake "the CLI started").
    assert.ok(appServer.includes(`if (request.method === 'turn/start') {\n      ${STARTED_MARKER}\n`), `${variant}: the started marker must be the FIRST turn/start action`)
    assert.deepEqual(appServer.split('\n').filter(line => line.includes('writeFileSync')), [`      ${STARTED_MARKER}`], `${variant}: turn/start owns the only app-server write`)
    // The managed worker keeps stdin open until turn/completed and then closes it.
    assert.ok(appServer.includes("lines.on('close', () => process.exit(0))"), `${variant}: a closed stdin must exit 0`)
    // The real native dialect: an unknown request is an RPC error, never a fake result.
    assert.ok(appServer.includes("error: { code: -32601"), `${variant}: unsupported requests must fail loudly`)
  }
})

test('mock ok variant completes the app-server turn with full v2 envelopes', () => {
  const source = mockCliSource('ok', '/mock/marker'), appServer = appServerDialect(source)
  assert.ok(appServer.includes("reply({ turn: { id: 'native-t' } })"), 'turn/start must return the proven native turn id')
  assert.ok(appServer.includes("notify('thread/started', { thread: { id: 'native-s' } })"), 'thread/started must carry params.thread.id')
  assert.ok(appServer.includes("notify('turn/started', { threadId: 'native-s', turn: { id: 'native-t' } })"), 'turn/started must carry params.threadId and params.turn.id')
  assert.ok(appServer.includes("notify('item/completed', { threadId: 'native-s', turnId: 'native-t', item: { id: 'mock-message', type: 'agentMessage', text: 'mock 冻结前正常回复' } })"), 'item/completed must carry threadId, turnId and the agentMessage item')
  assert.ok(appServer.includes("notify('turn/completed', { threadId: 'native-s', turn: { id: 'native-t', status: 'completed', items: [{ id: 'mock-message', type: 'agentMessage', text: 'mock 冻结前正常回复' }] } })"), 'turn/completed must be completed with the final item list')
  assert.ok(!source.includes('setTimeout'), 'the accepted variant never truncates')
  // The legacy dialect still binds the same session and turn for the same case.
  assert.ok(source.includes("thread_id:'native-s'") && source.includes("turn_id:'native-t'"))
})

test('mock no-accept variant never presents a native turn id in the app-server turn', () => {
  const source = mockCliSource('no-accept', '/mock/marker'), appServer = appServerDialect(source)
  assert.ok(appServer.includes("reply({ thread: { id: 's' }, sandbox: { type: sandboxTypes[requested] || 'workspaceWrite' } })"), 'the session is still proven (thread s)')
  assert.ok(appServer.includes("reply({ turn: {} })"), 'the turn/start response must omit turn.id')
  assert.ok(appServer.includes("notify('turn/started', { threadId: 's', turn: {} })"), 'turn/started must be a true-shaped envelope that carries no turn.id')
  assert.ok(appServer.includes("notify('item/completed', { threadId: 's', item: { id: 'mock-message', type: 'agentMessage', text: 'mock 未绑定接受回执' } })"), 'item/completed must not claim an unproven turnId')
  assert.ok(appServer.includes("notify('turn/completed', { threadId: 's', turn: { status: 'completed', items: [{ id: 'mock-message', type: 'agentMessage', text: 'mock 未绑定接受回执' }] } })"), 'turn/completed is completed but carries no turn id')
  assert.ok(!/turn:\s*\{\s*id/.test(appServer), 'no app-server line of no-accept may carry turn.id')
  assert.ok(!appServer.includes('turnId:'), 'no app-server line of no-accept may carry a turnId field')
})

test('mock truncate variant never completes the app-server turn and exits 0 by itself', () => {
  const source = mockCliSource('truncate', '/mock/marker'), appServer = appServerDialect(source)
  assert.ok(appServer.includes("reply({ turn: { id: 'native-t' } })"), 'the truncated turn is still accepted (native-t)')
  assert.ok(appServer.includes("notify('thread/started', { thread: { id: 'native-s' } })"))
  assert.ok(appServer.includes("notify('turn/started', { threadId: 'native-s', turn: { id: 'native-t' } })"))
  assert.ok(appServer.includes("notify('item/completed', { threadId: 'native-s', turnId: 'native-t', item: { id: 'mock-message', type: 'agentMessage', text: 'mock 截断前缀' } })"))
  assert.ok(!appServer.includes("notify('turn/completed'"), 'the truncated stream must never emit turn/completed')
  assert.ok(appServer.includes('setTimeout(() => process.exit(0), 1500)'), 'the truncated stream exits 0 on its own after the prefix')
  assert.ok(appServer.includes("lines.on('close', () => process.exit(0))"), 'a closed stdin must still exit 0')
})

test('C01 terminal argv is a raw node argv: fixed script, JSON data slot, no shell', () => {
  const [command, args] = c01LaunchEnvArgv()
  assert.equal(command, process.execPath, 'C01 must execute the evidence runner node binary directly')
  assert.deepEqual(args.slice(0, 1), ['-e'], 'the fixed -e script is the only code channel')
  assert.equal(args.length, 3, 'exactly -e, the fixed script and one JSON data argument')
  assert.equal(args[1], C01_ENV_SCRIPT, 'the printed script must be the fixed constant, never assembled')
  assert.deepEqual(JSON.parse(args[2]), C01_ENV_KEYS, 'the data argument carries exactly the receipted key names')
  // Nothing may need the recorder's single-quote escape, and the JSON DATA slot may not carry
  // any shell metacharacter at all. The fixed -e script keeps JS parentheses (inert inside the
  // recorder's single-quoted argv) but no shell sequencing/substitution characters.
  assert.ok(!args[1].includes("'") && !/[`$;&|<>]/.test(args[1]) && !args[1].includes('\n'), 'the fixed script must stay single-quote and shell-sequencing free')
  assert.ok(!/['`$;&|<>()]/.test(args[2]) && !args[2].includes('\n'), `the JSON data argument must be pure data: ${args[2]}`)
  assert.ok(!args.some(arg => ['sh', 'bash', '/bin/sh', '-c'].includes(arg)), 'no shell interpreter or -c payload may remain')
  assert.deepEqual(C01_ENV_KEYS, ['cospanDispatch', 'cospanTransport', 'cospanNode', 'cospanEntry', 'cospanToolDirs', 'codexCli', 'dshCli', 'envPassthrough', 'piReferenceCommit'])
  assert.throws(() => c01LaunchEnvArgv(['ok', 'not a name']), /plain identifiers/)
})

test('toolProjectionSha256 reproduces the Core contract preimage exactly (cospan.rs:460-471)', () => {
  assert.equal(toolProjectionSha256({ mode: 'none' }), 'ccdb153ae09b5eb55ab35fc90fb1a63cb2257da8039ae472e6c484c7d89ce28e')
  assert.equal(toolProjectionSha256({ mode: 'verified_manifest', manifestSha256: 'a'.repeat(64), permissionProfileSha256: 'b'.repeat(64) }),
    '4f3d711a48d0ba16f4c274dd755cdcef5683335817096d78a5d8c9b46a77400b')
  assert.throws(() => toolProjectionSha256({ mode: 'verified_manifest', manifestSha256: 'A'.repeat(64), permissionProfileSha256: 'b'.repeat(64) }), /invalid frozen projection digest/)
  assert.throws(() => toolProjectionSha256({ mode: 'unknown' }), /invalid tool projection mode/)
})

test('envPassthrough is a closed channel: model variables only, never contract switches', () => {
  validateEnvPassthrough(['OCT_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'DEEPSEEK_BASE_URL'])
  for (const name of ['LOOM_COSPAN_DISPATCH', 'LOOM_COSPAN_TRANSPORT', 'ROVAI_CODEX_BIN', 'CODEX_BIN', 'DSH_BIN', 'FOO_BAR', 'oct_api_key']) {
    assert.throws(() => validateEnvPassthrough([name]), Error, `${name} must be refused`)
  }
})

test('passthrough secrets are the credential values only: *_BASE_URL is configuration', () => {
  const env = {
    OCT_API_KEY: 'oct-secret-value-123', ANTHROPIC_AUTH_TOKEN: 'anthropic-token-value',
    ANTHROPIC_BASE_URL: 'https://relay.example.test/v1', OPENAI_BASE_URL: 'https://relay.example.test/openai',
    DEEPSEEK_BASE_URL: 'https://relay.example.test/ds', LOOM_CLAUDE_RUNTIME_ENABLED: '1'
  }
  const values = sensitivePassthroughValues(Object.keys(env), env)
  assert.deepEqual(values.sort(), ['anthropic-token-value', 'oct-secret-value-123'].sort(),
    'only credential values become secrets; every BASE_URL value stays plain configuration')
  assert.equal(values.some(value => value.includes('relay.example.test')), false)
  assert.deepEqual(sensitivePassthroughValues(['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'], env), [])
})

test('missing prerequisites block C cases, never pass and never reach the network', async () => {
  for (const fn of [C01, C02, C03, C04, C06, C09, C10, C11]) {
    await assert.rejects(fn({ options: {} }), error => error.blocked === true)
  }
  await assert.rejects(C10({ options: {} }), error => /slot-retention Rust test/.test(error.message), 'C10 must name the approved Rust test it needs, never fake a slot release')
})

test('armSpecCapture must be armed BEFORE the dispatch and survives the end-of-run spec drop', async () => {
  // Fake cospan tree: an OLD spec exists at arm time (baseline); the dispatch writes a
  // NEW spec during polling (tick>2). The capture must grab it before any drop.
  const raw = JSON.stringify({ contractVersion: 'cospan-managed-detached:v2', launchId: 'launch-9', executionEpoch: 3, runId: 'run-9', target: 'codex', executableSha256: 'a'.repeat(64), toolProjection: { mode: 'none' }, prompt: 'PROMPT MATERIAL MUST NOT SURVIVE' })
  let ticks = 0
  const capture = armSpecCapture({
    listHomes: async () => ['/cospan/uuid-old', '/cospan/uuid-new'],
    readDir: async dir => { ticks++; return dir.includes('uuid-old') ? ['old.json'] : (ticks > 2 ? ['new.json'] : []) },
    readFile: async path => path.endsWith('new.json') ? raw : '',
    sleep: async () => {},
    deadlineMs: 5000
  })
  const spec = await capture.promise
  assert.equal(spec.launchId, 'launch-9'); assert.equal(spec.runId, 'run-9'); assert.equal(spec.executionEpoch, 3)
  assert.ok(!JSON.stringify(spec).includes('PROMPT MATERIAL'), 'prompt material must never be copied')
})

test('armSpecCapture exposes `ready`: the baseline enumeration completes before any polling', async () => {
  // The dispatch race this fixes: if polling starts before the baseline is complete, the spec
  // written by the dispatch can be absorbed into the baseline set and skipped forever. The
  // order of the fs events proves the two phases are sequenced, not merely interleaved.
  const events = []
  const raw = JSON.stringify({ contractVersion: 'cospan-managed-detached:v2', launchId: 'launch-ready', executionEpoch: 4, runId: 'run-ready', target: 'codex', executableSha256: 'b'.repeat(64), toolProjection: { mode: 'none' } })
  let baselineReads = 0
  const capture = armSpecCapture({
    listHomes: async () => { events.push('listHomes'); return ['/cospan/uuid-1'] },
    readDir: async dir => { events.push(`readDir:${dir}`); return ++baselineReads === 1 ? ['old.json'] : ['new.json'] },
    readFile: async () => raw,
    sleep: async () => {},
    deadlineMs: 5000
  })
  const specsDir = join('/cospan/uuid-1', 'specs') // the capture joins paths with the host separator
  assert.equal(typeof capture.ready?.then, 'function', 'the caller needs an awaitable baseline')
  await capture.ready
  const baselineIndex = events.indexOf(`readDir:${specsDir}`)
  const firstPollingList = events.indexOf('listHomes', 1)
  assert.equal(events[0], 'listHomes', 'the baseline starts with its own home listing')
  assert.equal(baselineIndex, 1, 'the baseline readDir must follow its own listing')
  if (firstPollingList !== -1) assert.ok(firstPollingList > baselineIndex, 'no polling may start before the baseline readDir is complete')
  const spec = await capture.promise
  assert.equal(spec.launchId, 'launch-ready', 'the post-baseline spec is captured')
  assert.ok(events.filter(event => event === 'listHomes').length > 1, 'the capture really entered the polling phase')
})

test('armSpecCapture: a capture the caller never awaits cannot leak an unhandled rejection', async () => {
  const rejections = []
  const listener = error => rejections.push(error)
  process.on('unhandledRejection', listener)
  try {
    const capture = armSpecCapture({
      listHomes: async () => { throw Error('baseline listing failed') },
      readDir: async () => [], readFile: async () => '', sleep: async () => {}, deadlineMs: 30
    })
    await assert.rejects(capture.ready, /baseline listing failed/, 'the baseline failure must reach the caller before the dispatch')
    // The caller aborts dispatch here and therefore never awaits `promise`.
    await new Promise(done => setImmediate(done))
    await new Promise(done => setImmediate(done))
    assert.deepEqual(rejections, [], 'a failed capture must not surface as an unhandled rejection')
    await assert.rejects(capture.promise, /baseline listing failed/, 'the polling promise carries the same failure to whoever awaits it')
  } finally { process.off('unhandledRejection', listener) }
})

test('armSpecCapture times out honestly when the spec never appears', async () => {
  await assert.rejects(armSpecCapture({
    listHomes: async () => [], readDir: async () => [], readFile: async () => '',
    sleep: async () => {}, deadlineMs: 30
  }).promise, /exec spec not observed/)
})

test('armSpecCapture stops polling when the dispatch fails, instead of polling out the deadline', async () => {
  // The dispatch throws: the caller stops the capture in its finally. A stop flag is enough —
  // the loop must abandon the poll at once, because fixture cleanup deletes the tree it reads.
  let listCalls = 0
  const capture = armSpecCapture({
    listHomes: async () => { listCalls++; return ['/cospan/uuid-1'] },
    readDir: async () => [], readFile: async () => '', sleep: () => new Promise(done => setImmediate(done)), deadlineMs: 30000
  })
  await capture.ready
  const baselineCalls = listCalls
  capture.stop()
  await assert.rejects(capture.promise, /spec capture stopped before a spec was observed/)
  assert.ok(listCalls <= baselineCalls + 1, `the poll must stop immediately, saw ${listCalls - baselineCalls} further listings`)
  const settledCalls = listCalls
  await new Promise(done => setTimeout(done, 60))
  assert.equal(listCalls, settledCalls, 'no polling may continue after stop()')
})

test('armSpecCapture can be stopped before the dispatch: the baseline runs, no polling follows', async () => {
  let listCalls = 0
  const capture = armSpecCapture({
    listHomes: async () => { listCalls++; return ['/cospan/uuid-2'] },
    readDir: async () => [], readFile: async () => '', sleep: () => new Promise(done => setImmediate(done)), deadlineMs: 30000
  })
  capture.stop()
  await capture.ready
  await assert.rejects(capture.promise, /spec capture stopped before a spec was observed/)
  assert.equal(listCalls, 1, 'only the baseline enumeration may run when the dispatch never starts')
})

// A capture that only settles when the caller stops it: exactly the armSpecCapture stop
// channel, so a helper that waits for the capture without stopping it hangs this test.
function stoppableCapture(events) {
  let rejectSpec
  const capture = { promise: new Promise((_, reject) => { rejectSpec = reject }),
    stop: () => { events.push('stop'); rejectSpec(Error('spec capture stopped before a spec was observed')) } }
  return capture
}

async function settleError(promise) {
  try { await promise } catch (error) { return error }
  return null
}

test('C04/C05 settlement+spec: a failed or cancelled Run stops the capture at once and names only bounded codes', async () => {
  for (const [status, terminalReasonCode, reasonToken, diagnostic, diagnosticToken] of [
    // A failed managed Run carries the contract terminal reason and a public runtime failure.
    ['failed', 'cospan_detached_terminal_unproven', 'cospan_detached_terminal_unproven',
      { failure: { runtimeKind: 'codex-cli', origin: 'environment', phase: 'spawn', code: 'runtime_launch_failed', summary: 'RAW SUMMARY MUST NOT SURFACE', detail: 'RAW DETAIL MUST NOT SURFACE', retryable: false } },
      'runtime_launch_failed'],
    // A cancelled Run really has terminal_reason_code = NULL and no public failure
    // (runtime.rs:6213-6224); the optional cancel_reason_code field is not part of this case.
    ['cancelled', null, 'none', { schemaVersion: 1, failure: null }, 'none']
  ]) {
    const rejections = []
    const listener = error => rejections.push(error)
    process.on('unhandledRejection', listener)
    try {
      const events = []
      const snapshot = { agentRuns: [{ id: 'run-c', status, terminalReasonCode }] }
      const caught = await settleError(awaitDetachedSettlementAndSpec({
        pollSettlement: async () => { events.push('settlement'); return snapshot },
        specCapture: stoppableCapture(events),
        // The real projection (user-automation-v1 §7): failure.code plus summary/detail that
        // MUST NOT reach the case error.
        fetchDiagnostic: async agentRunId => { events.push(`diagnostic:${agentRunId}`); return diagnostic },
        caseId: 'C04'
      }))
      await new Promise(done => setImmediate(done))
      assert.equal(caught?.message,
        `C04 detached run did not succeed: status=${status} terminalReasonCode=${reasonToken} diagnosticCode=${diagnosticToken}`,
        `${status}: the case error must name the Run outcome and the safe diagnostic code, never raw text`)
      assert.deepEqual(events, ['settlement', 'stop', 'diagnostic:run-c'], `${status}: stop the capture before the best-effort diagnostic`)
      assert.deepEqual(rejections, [], `${status}: the observed capture failure must never leak as an unhandled rejection`)
    } finally { process.off('unhandledRejection', listener) }
  }
})

test('C04/C05 settlement+spec: the diagnostic is best effort and only a bounded failure code is reported', async () => {
  const snapshot = { agentRuns: [{ id: 'run-d', status: 'failed', terminalReasonCode: 'cospan_detached_acceptance_unproven' }] }
  for (const [label, fetchDiagnostic, code] of [
    ['a rejecting request', async () => { throw Error('CORE_REQUEST_FAILED raw transport text') }, 'none'],
    ['a synchronously throwing request', () => { throw Error('closed fixture: raw text') }, 'none'],
    ['a code with raw words', async () => ({ failure: { code: 'runtime_launch_failed but the backend said 429' } }), 'none'],
    ['an unbounded code', async () => ({ failure: { code: 'x'.repeat(400) } }), 'none'],
    ['a path-shaped code', async () => ({ failure: { code: '/home/echo/.codex/auth.json' } }), 'none'],
    ['no failure record', async () => ({ schemaVersion: 1 }), 'none'],
    ['a real contract code', async () => ({ failure: { code: 'runtime_launch_failed', detail: 'RAW DETAIL MUST NOT SURFACE' } }), 'runtime_launch_failed']
  ]) {
    const caught = await settleError(awaitDetachedSettlementAndSpec({
      pollSettlement: async () => snapshot,
      specCapture: { promise: Promise.resolve({ launchId: 'captured-but-irrelevant' }), stop: () => {} },
      fetchDiagnostic, caseId: 'C05'
    }))
    assert.equal(caught?.message,
      `C05 detached run did not succeed: status=failed terminalReasonCode=cospan_detached_acceptance_unproven diagnosticCode=${code}`, label)
  }
  // A Run without an id cannot be diagnosed, and no Run at all is the same honest failure.
  let diagnosticCalls = 0
  const noId = await settleError(awaitDetachedSettlementAndSpec({
    pollSettlement: async () => ({ agentRuns: [{ status: 'failed', terminalReasonCode: 'raw reason: 429 from /home/echo' }] }),
    specCapture: { promise: Promise.resolve({}), stop: () => {} },
    fetchDiagnostic: async () => { diagnosticCalls++; return null }, caseId: 'C04'
  }))
  assert.equal(diagnosticCalls, 0, 'a Run without an id must not send a diagnostic request')
  assert.equal(noId?.message, 'C04 detached run did not succeed: status=failed terminalReasonCode=none diagnosticCode=none',
    'an unsafe terminal reason code is dropped, never quoted raw')
  const empty = await settleError(awaitDetachedSettlementAndSpec({
    pollSettlement: async () => ({ agentRuns: [] }),
    specCapture: { promise: Promise.resolve({}), stop: () => {} },
    fetchDiagnostic: async () => { diagnosticCalls++; return null }, caseId: 'C05'
  }))
  assert.equal(empty?.message, 'C05 detached run did not succeed: status=none terminalReasonCode=none diagnosticCode=none')
  assert.equal(diagnosticCalls, 0)
})

test('C04/C05 settlement+spec: a succeeded settlement returns the same snapshot and the observed frozen spec', async () => {
  const snapshot = { agentRuns: [{ id: 'run-ok', status: 'succeeded' }] }
  const spec = { launchId: 'launch-ok', executionEpoch: 2, toolProjection: { mode: 'none' } }
  let stopped = false, diagnosticCalls = 0
  const result = await awaitDetachedSettlementAndSpec({
    pollSettlement: async () => snapshot,
    specCapture: { promise: Promise.resolve(spec), stop: () => { stopped = true } },
    fetchDiagnostic: async () => { diagnosticCalls++; return null }, caseId: 'C05'
  })
  assert.equal(result.snapshot, snapshot, 'the settlement snapshot is returned untouched')
  assert.equal(result.spec, spec, 'the observed frozen spec is returned untouched')
  assert.deepEqual(Object.keys(result), ['snapshot', 'spec'])
  assert.equal(stopped, false, 'the helper never stops the capture on success: the caller finally owns that')
  assert.equal(diagnosticCalls, 0, 'a succeeded Run needs no diagnostic request')
})

test('C04/C05 settlement+spec: a succeeded settlement never accepts a missing spec and never suppresses its capture failure', async () => {
  const snapshot = { agentRuns: [{ id: 'run-ok', status: 'succeeded' }] }
  for (const [label, value] of [['undefined', undefined], ['null', null], ['a bare string', 'launch-1']]) {
    const caught = await settleError(awaitDetachedSettlementAndSpec({
      pollSettlement: async () => snapshot,
      specCapture: { promise: Promise.resolve(value), stop: () => {} },
      fetchDiagnostic: async () => null, caseId: 'C04'
    }))
    assert.equal(caught?.message,
      'C04 detached settlement succeeded without a frozen exec spec: the contract reconciliation cannot be performed',
      `${label} is never a frozen spec`)
  }
  // An early capture failure on a succeeded settlement IS the case failure, rethrown by identity.
  const events = []
  const specError = Error('exec spec not observed under <data>/cospan/*/specs during the run; the frozen-contract reconciliation cannot be performed')
  let caught
  try {
    await awaitDetachedSettlementAndSpec({
      pollSettlement: async () => { events.push('settlement'); return snapshot },
      specCapture: { promise: Promise.reject(specError), stop: () => { events.push('stop') } },
      fetchDiagnostic: async () => { events.push('diagnostic'); return null }, caseId: 'C05'
    })
  } catch (error) { caught = error; events.push('judged') }
  assert.equal(caught, specError, 'the capture failure is rethrown unchanged, never replaced or suppressed')
  assert.deepEqual(events, ['settlement', 'judged'], 'the settlement is awaited before the capture failure is judged')
})

test('C04/C05 settlement+spec: a rejected settlement stops the capture and rethrows the identical error', async () => {
  const rejections = []
  const listener = error => rejections.push(error)
  process.on('unhandledRejection', listener)
  try {
    const events = []
    const settlementError = Error('Core run did not settle')
    const caught = await settleError(awaitDetachedSettlementAndSpec({
      pollSettlement: async () => { events.push('settlement'); throw settlementError },
      specCapture: stoppableCapture(events),
      fetchDiagnostic: async () => { events.push('diagnostic'); return null }, caseId: 'C04'
    }))
    await new Promise(done => setImmediate(done))
    assert.equal(caught, settlementError, 'the settlement error is rethrown by identity')
    assert.deepEqual(events, ['settlement', 'stop'], 'the capture stops at once and no diagnostic request is made')
    assert.deepEqual(rejections, [], 'the settled capture outcome never leaks as an unhandled rejection')
    // A capture that already failed must not replace the settlement error either.
    const specError = Error('capture exploded before the settlement failed')
    const caughtEarly = await settleError(awaitDetachedSettlementAndSpec({
      pollSettlement: async () => { throw settlementError },
      specCapture: { promise: Promise.reject(specError), stop: () => {} },
      fetchDiagnostic: async () => null, caseId: 'C05'
    }))
    assert.equal(caughtEarly, settlementError, 'the settlement error still wins over an early capture failure')
    assert.ok(specError !== caughtEarly)
    await new Promise(done => setImmediate(done))
    assert.deepEqual(rejections, [], 'an early capture failure is observed immediately, never left unhandled')
  } finally { process.off('unhandledRejection', listener) }
})

test('C04/C05 settlement+spec: an early capture rejection never preempts the failed Run outcome', async () => {
  const rejections = []
  const listener = error => rejections.push(error)
  process.on('unhandledRejection', listener)
  try {
    const events = []
    // Genuine cancelled Run shape (runtime.rs:6213-6224): terminal_reason_code = NULL and no
    // public runtime failure; the optional cancel_reason_code is deliberately not consulted.
    const snapshot = { agentRuns: [{ id: 'run-f', status: 'cancelled', terminalReasonCode: null }] }
    const caught = await settleError(awaitDetachedSettlementAndSpec({
      pollSettlement: async () => { events.push('settlement'); return snapshot },
      specCapture: { promise: Promise.reject(Error('capture exploded before the Run ended')), stop: () => { events.push('stop') } },
      fetchDiagnostic: async agentRunId => { events.push(`diagnostic:${agentRunId}`); return { schemaVersion: 1, failure: null } },
      caseId: 'C04'
    }))
    await new Promise(done => setImmediate(done))
    await new Promise(done => setImmediate(done))
    assert.equal(caught?.message,
      'C04 detached run did not succeed: status=cancelled terminalReasonCode=none diagnosticCode=none',
      'the Run outcome is the failure, never the early capture error')
    assert.deepEqual(events, ['settlement', 'stop', 'diagnostic:run-f'])
    assert.deepEqual(rejections, [], 'the early capture rejection was observed immediately')
  } finally { process.off('unhandledRejection', listener) }
})

test('C04/C05 settlement+spec: a settlement that succeeds first still waits for the late capture', async () => {
  const snapshot = { agentRuns: [{ id: 'run-late', status: 'succeeded' }] }
  const events = []
  const spec = { launchId: 'launch-late', executionEpoch: 5 }
  let resolveSpec
  const late = { promise: new Promise(done => { resolveSpec = done }), stop: () => { events.push('stop') } }
  const pending = awaitDetachedSettlementAndSpec({
    pollSettlement: async () => { events.push('settlement'); return snapshot },
    specCapture: late, fetchDiagnostic: async () => null, caseId: 'C05'
  })
  let settled = null
  pending.then(value => { settled = value }, () => { settled = 'rejected' })
  await new Promise(done => setImmediate(done))
  await new Promise(done => setImmediate(done))
  assert.equal(settled, null, 'the settlement resolved first and the helper still waits for the capture')
  resolveSpec(spec)
  const result = await pending
  assert.equal(result.snapshot, snapshot, 'the exact settlement snapshot is returned')
  assert.equal(result.spec, spec, 'the exact late spec is returned')
  assert.deepEqual(events, ['settlement'], 'the helper never stops the capture on a succeeded settlement')
})

test('C04/C05 settlement+spec: a late capture rejection stays a hard failure by identity', async () => {
  const snapshot = { agentRuns: [{ id: 'run-late', status: 'succeeded' }] }
  let rejectSpec
  const late = { promise: new Promise((_, reject) => { rejectSpec = reject }), stop: () => {} }
  const pending = awaitDetachedSettlementAndSpec({
    pollSettlement: async () => snapshot,
    specCapture: late, fetchDiagnostic: async () => null, caseId: 'C04'
  })
  await new Promise(done => setImmediate(done))
  const specError = Error('exec spec not observed under <data>/cospan/*/specs during the run; the frozen-contract reconciliation cannot be performed')
  rejectSpec(specError)
  const caught = await settleError(pending)
  assert.equal(caught, specError, 'the late capture failure is rethrown unchanged, never replaced by a missing-spec assertion')
})

test('C04/C05 settlement+spec: a falsy capture rejection is never replaced by the missing-spec assertion', async () => {
  const snapshot = { agentRuns: [{ id: 'run-falsy', status: 'succeeded' }] }
  for (const falsy of [undefined, null, 0, false, '']) {
    let threw = false, caught
    try {
      await awaitDetachedSettlementAndSpec({
        pollSettlement: async () => snapshot,
        specCapture: { promise: Promise.reject(falsy), stop: () => {} },
        fetchDiagnostic: async () => null, caseId: 'C04'
      })
    } catch (error) { threw = true; caught = error }
    assert.equal(threw, true, `a ${String(falsy)} capture rejection must always propagate`)
    assert.ok(Object.is(caught, falsy), `${String(falsy)} is rethrown by identity, not turned into a missing-spec failure`)
  }
})

test('C04/C05 settlement+spec: a failed settlement stops and settles a REAL armed capture without its 30s deadline', { timeout: 5000 }, async () => {
  // Real armSpecCapture + empty fake cospan tree + setImmediate polling: the composition that
  // matters in the case, where stop() is the only thing that can end the poll before the deadline.
  let listCalls = 0
  const capture = armSpecCapture({
    listHomes: async () => { listCalls++; return ['/cospan/uuid-fake'] },
    readDir: async () => [], readFile: async () => '',
    sleep: () => new Promise(done => setImmediate(done)), deadlineMs: 30000
  })
  await capture.ready
  const baselineCalls = listCalls
  const settlementError = Error('Core run did not settle')
  const started = Date.now()
  const caught = await settleError(awaitDetachedSettlementAndSpec({
    pollSettlement: async () => { throw settlementError },
    specCapture: capture, fetchDiagnostic: async () => null, caseId: 'C04'
  }))
  assert.equal(caught, settlementError, 'the settlement error is rethrown by identity')
  assert.ok(Date.now() - started < 4000, 'the capture must be stopped, never polled out to its 30s deadline')
  assert.ok(listCalls - baselineCalls <= 2, `the poll stops at once, saw ${listCalls - baselineCalls} further listings`)
  const settledCalls = listCalls
  await new Promise(done => setTimeout(done, 30))
  assert.equal(listCalls, settledCalls, 'no polling may continue after the failed settlement')
  await assert.rejects(capture.promise, /spec capture stopped before a spec was observed/)
})

test('C12 refuses an underspecified suite, then demands the named test and a positive pass count on a fake recorder', async () => {
  await assert.rejects(C12({ options: {} }), error => error.blocked === true)
  await assert.rejects(C12({ options: { c: { managedResultSuite: { command: 'node' } } } }), error => error.blocked === true)
  const suite = { command: 'node', args: ['--test', 'x'], passCountPattern: 'pass (\\d+)', testName: 'managed result rejects a stale handle', cwd: '.' }
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(fileURLToPath(new URL('.', import.meta.url)), '.pure-test-'))
  try {
    const files = { absent: 'suite-absent.log', zero: 'suite-zero.log', pass: 'suite-pass.log' } // one file per assertion
    const logPath = name => join(dir, name)
    let currentFile = files.absent
    const context = { options: { c: { managedResultSuite: suite } }, cwd: '.', caseId: 'C12', out: dir, files: [], secrets: [],
      terminalCommand: async () => ({ exitCode: 0, logPath: logPath(currentFile) }), receipt: async () => {}, addFile: () => {} }
    await writeFile(logPath(currentFile), 'some unrelated output\n')
    await assert.rejects(C12(context), /named managed-handle result\(\) test absent/, 'a named test must appear in the output')
    currentFile = files.zero
    // The cargo line must BE `test <exact testName> ... ok`; a prefixed id is a different test.
    await writeFile(logPath(currentFile), 'test managed result rejects a stale handle ... ok\npass 0\n')
    await assert.rejects(C12(context), /no positive pass count/, 'zero pass count is not the business pass')
    currentFile = files.pass
    await writeFile(logPath(currentFile), 'test managed result rejects a stale handle ... ok\npass 3\n')
    await C12(context)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('C10 demands the approved slot-retention Rust test by its exact name and a positive cargo pass count', async () => {
  assert.equal(SLOT_RETAIN_TEST, 'cospan_adapter::tests::uncertain_launch_retains_slot_until_late_receipt_proves_cleanup')
  assert.equal(CARGO_TEST_RESULT_PATTERN, 'test result: ok\\. (\\d+) passed')
  await assert.rejects(C10({ options: {} }), error => error.blocked === true && /slot-retention Rust test/.test(error.message))
  await assert.rejects(C10({ options: { c: { slotSuite: { command: 'cargo' } } } }), error => error.blocked === true, 'a suite without args is refused')
  const suite = { command: 'cargo', args: ['test', '-p', 'loom-core', '--lib', '--', SLOT_RETAIN_TEST, '--exact'], cwd: '.' }
  const exactOk = `test ${SLOT_RETAIN_TEST} ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n`
  const receipts = []
  const harness = log => ({ options: { c: { slotSuite: suite } }, cwd: '.', caseId: 'C10', files: [], secrets: [],
    terminalCommand: async command => { assert.equal(command, 'cargo'); return { exitCode: 0, logPath: '/dev/null' } },
    receipt: async (name, data) => { receipts.push({ name, data }) }, addFile: () => {}, log })
  const runWith = async log => {
    const { mkdtemp, writeFile } = await import('node:fs/promises')
    const dir = await mkdtemp(join(fileURLToPath(new URL('.', import.meta.url)), '.pure-test-'))
    const path = join(dir, 'slot.log')
    await writeFile(path, log)
    const context = harness(log)
    context.terminalCommand = async command => { assert.equal(command, 'cargo'); return { exitCode: 0, logPath: path } }
    try { return await C10(context) } finally { await rm(dir, { recursive: true, force: true }) }
  }
  // Only the short Rust fn name (no module path) is not the approved test identity.
  await assert.rejects(runWith('test uncertain_launch_retains_slot_until_late_receipt_proves_cleanup ... ok\ntest result: ok. 1 passed; 0 failed\n'),
    /named slot-retention Rust test absent/, 'the module-qualified exact name is mandatory')
  // Whole-line match: a PREFIXED or SUFFIXED test id on the line is a different test.
  await assert.rejects(runWith(`test x${SLOT_RETAIN_TEST} ... ok\n\ntest result: ok. 1 passed; 0 failed\n`),
    /named slot-retention Rust test absent/, 'a prefixed test id must not satisfy the exact name')
  await assert.rejects(runWith(`test ${SLOT_RETAIN_TEST}_legacy ... ok\n\ntest result: ok. 1 passed; 0 failed\n`),
    /named slot-retention Rust test absent/, 'a suffixed test id must not satisfy the exact name')
  await assert.rejects(runWith(` see test ${SLOT_RETAIN_TEST} ... ok\n\ntest result: ok. 1 passed; 0 failed\n`),
    /named slot-retention Rust test absent/, 'the line must be the cargo test line, not an embedded quote')
  await assert.rejects(runWith(`test ${SLOT_RETAIN_TEST} ... ok extra\n\ntest result: ok. 1 passed; 0 failed\n`),
    /named slot-retention Rust test absent/, 'trailing text after ok breaks the exact cargo line')
  await assert.rejects(runWith(`test ${SLOT_RETAIN_TEST} ... FAILED\n\ntest result: FAILED. 0 passed; 1 failed\n`),
    /named slot-retention Rust test absent/, 'a FAILED line is never a pass even when the name appears')
  await assert.rejects(runWith(`test ${SLOT_RETAIN_TEST} ... ok\n\ntest result: ok. 0 passed; 0 failed\n`),
    /no positive pass count/, 'zero passed is not the business pass')
  await runWith(exactOk)
  assert.equal(receipts.length, 1, 'exactly one suite receipt per run')
  assert.equal(receipts[0].name, 'slot-retention-test')
  assert.deepEqual(receipts[0].data, { testName: SLOT_RETAIN_TEST, exitCode: 0, passedCount: 1 })
})

test('C02/C03 process evidence is the runtime comm under the fixture Host, never a bare node', () => {
  const rows = parseProcessRows(['12:00:00', '  100    42 loom-host', '  200   100 node', '  201   200 node',
    '  300     1 node', '  400   100 codex', '  900   100 dsh'].join('\n'))
  assert.deepEqual(rows[1], { pid: 200, ppid: 100, comm: 'node' }, 'pid, ppid and comm are all parsed from the ps table')
  assert.deepEqual(runtimeCliPids(rows, { rootPid: 100, runtime: 'deepseek-harness' }), [200, 201, 900], 'dsh is node: a descendant of the Host is the evidence')
  assert.deepEqual(runtimeCliPids(rows, { rootPid: 100, runtime: 'codex-cli' }), [400])
  assert.deepEqual(runtimeCliPids(rows, { rootPid: 999, runtime: 'deepseek-harness' }), [], 'a node outside the Host tree is never evidence')
  assert.deepEqual(runtimeCliPids(rows, { rootPid: 100, runtime: 'deepseek-harness', known: new Set([200, 201, 900]) }), [], 'pre-existing descendants are never this launch CLI')
  assert.throws(() => runtimeCliPids(rows, { rootPid: 100, runtime: 'claude-code-cli' }), /unknown runtime/)
  assert.throws(() => runtimeCliPids(rows, { rootPid: undefined, runtime: 'deepseek-harness' }), /fixture Host pid/)
  assert.deepEqual(parseProcessRows('12:00:00\n-- cospan-private --\n5ec3f0d0-1a2b-4c5d-8e9f-000000000000\n'), [], 'clock headers, banners and ls output are not rows')
})

test('C09 launch pids come from the run-bound worker and survive reparenting; foreign nodes never count', () => {
  const before = parseProcessRows(['  500     1 node', '  501   500 node', '  502   501 codex', '  900     1 node'].join('\n'))
  // The detached worker is reparented to init, so the receipt pid - not Host ancestry - is the root.
  assert.deepEqual(launchPids(before, 500), [500, 501, 502], 'the worker and everything it spawned, any comm')
  assert.throws(() => launchPids(before, 777), /absent from the process table/, 'a root that is not running cannot scope the check')
  assert.throws(() => launchPids(before, undefined), /cleanup\.pid is required/)
  const runPids = launchPids(before, 500)
  // After the kill: a node outside the launch is never an orphan (no false failure) ...
  assert.deepEqual(launchOrphans(parseProcessRows('  900     1 node'), runPids), [])
  // ... but the worker, its child and its reparented grandchild are all still caught.
  assert.deepEqual(launchOrphans(parseProcessRows('  501     1 node'), runPids).map(row => row.pid), [501])
  assert.deepEqual(launchOrphans(parseProcessRows('  500     1 node\n  502     1 codex'), runPids).map(row => row.pid), [500, 502])
  assert.throws(() => launchOrphans(before, []), /orphan check would be blind/)
  // The named-comm filter is unchanged and still applies to the five samples.
  const samples = parseOrphanSamples('12:00:01\n  500  42 node\n  600  42 codex\n12:00:02\n  600  42 codex\n')
  assert.equal(samples.length, 2)
  assert.deepEqual(samples[1].filter(row => RUNTIME_CLI_COMMS.includes(row.comm)).map(row => row.pid), [600])
})

test('C09 binds the receipt of exactly this run and reads the real cospan_cancel payload', () => {
  const entry = (runId, launchId) => ({ launchId, receipt: { binding: { runId, launchId } } })
  const entries = new Map([['launch-a', entry('run-a', 'launch-a')], ['launch-b', entry('run-b', 'launch-b')]])
  assert.equal(managedReceiptForRun(entries, 'run-b').launchId, 'launch-b', 'the exact run decides, never the newest receipt')
  assert.equal(managedReceiptForRun(entries, 'run-x'), null, 'a run without a receipt yields no launch')
  assert.throws(() => managedReceiptForRun(new Map([['l1', entry('run-a', 'l1')], ['l2', entry('run-a', 'l2')]]), 'run-a'), /ambiguous/)
  // The prepared receipt exists before cleanup.pid: waiting on the receipt alone exits too early.
  const prepared = { launchId: 'l1', receipt: { binding: { runId: 'run-1', launchId: 'l1' }, cleanup: { status: 'pending' } } }
  const spawned = { launchId: 'l1', receipt: { binding: { runId: 'run-1', launchId: 'l1' }, cleanup: { status: 'pending', pid: 4242 } } }
  assert.equal(launchReadyForRun(new Map([['l1', prepared]]), 'run-1'), null, 'a prepared receipt without cleanup.pid is not ready')
  assert.equal(launchReadyForRun(new Map([['l1', spawned]]), 'run-1').launchId, 'l1', 'the receipt with the CLI tracker pid is ready')
  assert.equal(launchReadyForRun(new Map([['l1', spawned]]), 'run-2'), null, 'another run never becomes ready')
  assert.equal(launchReadyForRun(new Map([['l1', prepared]]), 'run-1'), null, 'the missing-pid state stays distinguishable from a missing receipt')
  assert.equal(managedReceiptForRun(new Map([['l1', prepared]]), 'run-1').launchId, 'l1', 'the receipt itself is still found')
  // The real cancellation record (cospan.rs:1134-1173): cospan_cancel, core authority,
  // output.binding.launchId only - no terminal payload.
  const payload = { toolCallId: 'cospan-cancel-job-1', status: 'failed', kind: 'cospan_cancel', toolName: 'cospan.cancel',
    title: 'cospan job cancelled after launch', sourceAuthority: 'core', authorizationDecision: 'core_confirmed_owner',
    locationCount: 0, input: { schema: 'cospan-receipt-ledger:v1', launchId: 'launch-1', jobId: 'job-1', target: 'dsh', reasonCode: 'owner_cancelled' },
    output: { binding: { launchId: 'launch-1' }, cliExit: 0, reportedStatus: 'cancelled', cancelAccepted: true },
    errorCode: 'owner_cancelled', receiptId: 'launch-1', summary: 'cospan job job-1 cancelled after launch; the CLI reported status cancelled' }
  const row = { agentRunId: 'run-1', payload }
  assert.equal(coreCancelLaunchBinding({ executionEvidence: [row] }, 'run-1'), 'launch-1', 'the genuine cancel payload must be accepted')
  const terminal = { agentRunId: 'run-1', payload: { kind: 'cospan_managed_terminal', sourceAuthority: 'core', output: { binding: { launchId: 'launch-1' } } } }
  assert.equal(coreCancelLaunchBinding({ executionEvidence: [terminal, row] }, 'run-1'), 'launch-1', 'a managed terminal record for the same launch agrees')
  assert.throws(() => coreCancelLaunchBinding({ executionEvidence: [row] }, 'run-2'), /no Core-owned cancellation evidence/, 'another run’s evidence grants nothing')
  assert.throws(() => coreCancelLaunchBinding({ executionEvidence: [{ agentRunId: 'run-1', payload: { ...payload, sourceAuthority: 'model' } }] }, 'run-1'), /no Core-owned cancellation evidence/)
  assert.throws(() => coreCancelLaunchBinding({ executionEvidence: [{ agentRunId: 'run-1', payload: { ...payload, kind: 'workspace_terminal' } }] }, 'run-1'), /no Core-owned cancellation evidence/)
  assert.throws(() => coreCancelLaunchBinding({ executionEvidence: [{ agentRunId: 'run-1', payload: { ...payload, output: {} } }] }, 'run-1'), /lacks output\.binding\.launchId/)
  assert.throws(() => coreCancelLaunchBinding({ executionEvidence: [row, { agentRunId: 'run-1', payload: { ...payload, output: { binding: { launchId: 'launch-2' } } } }] }, 'run-1'), /disagrees on the launch binding/)
})

test('C09 closes the C recording exactly once and never masks its own failure', async () => {
  const calls = [], finish = async () => { calls.push('finish') }
  const boom = Error('cancelled run did not cancel'), recording = Error('C continuous video missing chapters: C09')
  await assert.rejects(withCVideo({}, async () => { throw boom }, finish), error => error === boom)
  assert.deepEqual(calls, ['finish'], 'the recording is closed even when the case failed')
  calls.length = 0
  await assert.rejects(withCVideo({}, async () => 'ok', async () => { calls.push('finish'); throw recording }), error => error === recording)
  assert.deepEqual(calls, ['finish'], 'a recording failure is the case failure when nothing else failed')
  calls.length = 0
  await assert.rejects(withCVideo({}, async () => { throw boom }, async () => { calls.push('finish'); throw recording }), error => error === boom)
  assert.deepEqual(calls, ['finish'], 'the primary failure survives; the recording error never replaces it')
  assert.equal(await withCVideo({}, async () => 'value', async () => {}), 'value')
})

test('C09 targets the configured real DSH detached runtime, not codex', () => {
  assert.deepEqual(C09_RUNTIME, { kind: 'deepseek-harness', configKey: 'dshCli' })
  assert.ok(!('codexCli' in C09_RUNTIME), 'C09 must not fall back to codex: its contract does not require it')
})

test('C09 retires only the owned transparent fixture: idempotent, room cache dropped, browser/recording/captures intact', async () => {
  const closed = []
  const browser = {
    close: async () => { throw Error('the shared evidence browser must never be closed by fixture retirement') },
    stopRecording: async () => { throw Error('the continuous C recording must never be stopped by fixture retirement') }
  }
  const oldFixture = { label: 'c', closed: false, close: async () => { closed.push('c'); oldFixture.closed = true } }
  const detached = { label: 'c-detached' }, mock = { label: 'c-mock' }
  const captured = ['receipts/C02_transparent-run.json', 'screens/C02_transparent-reply_desktop.png', 'videos/C_detached.mp4']
  const c = {
    options: { c: { hostBinary: '/pkg/loom-host', uiDirectory: '/pkg/ui' } },
    cFixture: oldFixture, cDetached: detached, cMock: mock,
    cProvision: { c: { C02: { threadId: 'old-thread' }, C03: { threadId: 'old-thread-2' } }, 'c-detached': { C09: { threadId: 'detached-thread' } }, 'c-mock': { C06: { threadId: 'mock-thread' } } },
    cBrowser: browser, browser,
    cVideoState: { recording: true, watch: { stopped: false } },
    files: [...captured],
    newBrowser: async () => { throw Error('the shared browser already exists') }
  }
  const retired = await retireTransparentFixture(c)
  assert.equal(retired, oldFixture, 'the owned transparent fixture is the one retired')
  assert.deepEqual(closed, ['c'], 'only the transparent fixture is closed')
  assert.equal(c.cFixture, null, 'no closed object may stay cached')
  assert.equal(c.cProvision.c, undefined, 'the retired Host room/model memo is dropped')
  assert.deepEqual(Object.keys(c.cProvision), ['c-detached', 'c-mock'], 'detached/mock provisions stay untouched')
  assert.equal(c.cDetached, detached, 'the detached fixture is not retired')
  assert.equal(c.cMock, mock, 'the mock fixture is not retired')
  assert.equal(c.cBrowser, browser, 'the shared evidence browser is untouched')
  assert.equal(c.browser, browser, 'browser usage stays valid')
  assert.equal(c.cVideoState.recording, true, 'the continuous C recording is untouched')
  assert.deepEqual(c.files, captured, 'already captured evidence is untouched')
  // close() is idempotent and the cache is gone: a repeat retire is a no-op, never a second close.
  assert.equal(await retireTransparentFixture(c), null)
  assert.deepEqual(closed, ['c'])
  // No transparent fixture at all is a no-op, never an error.
  assert.equal(await retireTransparentFixture({}), null)
  // Recreation: the later C11 call launches a fresh Host, reuses the same browser and starts
  // with an empty provision bucket (no old thread/root can be addressed).
  const freshFixture = { label: 'c', closed: false, host: { request: async () => { throw Error('pure test has no Host') } }, close: async () => {} }
  const launched = []
  const refreshed = await ensureTransparent(c, async (context, label, options) => {
    launched.push({ sameContext: context === c, label, detached: options.detached })
    return freshFixture
  })
  assert.equal(refreshed, freshFixture, 'C11 gets the freshly launched fixture')
  assert.equal(c.cFixture, freshFixture)
  assert.deepEqual(launched, [{ sameContext: true, label: 'c', detached: false }], 'exactly one real launch after retirement')
  assert.equal(c.browser, browser, 'C11 still browses through the shared browser')
  assert.equal(c.cProvision.c, undefined, 'C11 starts with no room from the retired Host')
  assert.equal(c.cVideoState.recording, true, 'retirement/recreation never touches the recording state')
})

test('a failed transparent-fixture close still drops the cache; a closed cached fixture is never reused', async () => {
  const failing = { label: 'c', closed: false, close: async () => { failing.closed = true; throw Error('fixture close failed') } }
  const c = { cFixture: failing, cProvision: { c: { C11: { threadId: 'stale-thread' } } }, cBrowser: {}, browser: {} }
  await assert.rejects(retireTransparentFixture(c), /fixture close failed/, 'the close failure must surface')
  assert.equal(c.cFixture, null, 'even a failed close must not leave the dead Host cached')
  assert.equal(c.cProvision.c, undefined, 'the stale room memo is dropped with the cache')
  // A closed object that was cached some other way is also never handed to C11.
  const closedFixture = { label: 'c', closed: true, close: async () => { throw Error('an already closed fixture must not be closed again') } }
  const freshFixture = { label: 'c', closed: false, host: { request: async () => { throw Error('pure test has no Host') } }, close: async () => {} }
  const browser = {}
  const c2 = { options: { c: { hostBinary: '/pkg/loom-host', uiDirectory: '/pkg/ui' } }, cFixture: closedFixture,
    cProvision: { c: { C02: { threadId: 'old-thread' } }, 'c-detached': { C09: {} } }, cBrowser: browser, browser: null }
  const fixture = await ensureTransparent(c2, async () => freshFixture)
  assert.equal(fixture, freshFixture, 'a closed cache entry is replaced, never returned')
  assert.equal(c2.cFixture, freshFixture)
  assert.equal(c2.browser, browser, 'the shared browser is reused')
  assert.equal(c2.cProvision.c, undefined, 'the stale room memo cannot survive into the new fixture')
  assert.deepEqual(Object.keys(c2.cProvision), ['c-detached'], 'other fixtures’ provisions stay untouched')
  // An OPEN cached fixture is still memoized: no needless relaunch between C02/C03.
  assert.equal(await ensureTransparent(c2, async () => { throw Error('must not relaunch while the fixture is open') }), freshFixture)
})

test('C06 outcome: the exact frozen-executable refusal is mandatory, a different refusal is not accepted', () => {
  assert.equal(FROZEN_EXECUTABLE_REFUSAL, 'frozen executable has changed')
  // The real refusal string (cospan.rs:1581) inside the sanitized public failure detail.
  frozenExecutableRefusalPresented({ runStatus: 'failed', presented: JSON.stringify({ failure: { code: 'runtime_launch_failed', detail: 'frozen executable has changed' } }) })
  frozenExecutableRefusalPresented({ runStatus: 'failed', presented: 'frozen executable has changed' })
  // The refusal text must identify the frozen executable: an unrelated environment complaint
  // that merely shares the word "executable" is not the frozen-executable refusal.
  assert.throws(() => frozenExecutableRefusalPresented({ runStatus: 'failed', presented: 'frozen binary has changed' }), undefined, 'the exact wording is required')
  // Any other refusal code, a passing Run, an empty outcome and a near-miss are all failures.
  for (const outcome of [
    { runStatus: 'failed', presented: JSON.stringify({ failure: { code: 'runtime_integrity_failed', detail: 'Runtime 的本机运行环境不可用' } }) },
    { runStatus: 'failed', presented: JSON.stringify({ failure: { code: 'runtime_executable_unavailable', detail: 'runtime_executable_fingerprint_changed' } }) },
    { runStatus: 'succeeded', presented: JSON.stringify({ failure: null }) },
    { runStatus: 'failed', presented: '' },
    { runStatus: 'failed', presented: 'frozen binary has changed' },
    { runStatus: 'failed', presented: 'frozen executable hash mismatch' }
  ]) assert.throws(() => frozenExecutableRefusalPresented(outcome), undefined, `outcome must be refused: ${JSON.stringify(outcome).slice(0, 200)}`)
})

test('four-way reconciliation: recomputed projection hash, spec/epoch/launch binding, mandatory items', () => {
  const sha = 'a'.repeat(64)
  const projection = { mode: 'verified_manifest', manifestSha256: sha, permissionProfileSha256: 'b'.repeat(64) }
  const computed = toolProjectionSha256(projection)
  const receipt = { contractVersion: 'cospan-managed-detached:v2', binding: { executableSha256: sha, toolProjectionSha256: computed, executionEpoch: 3, launchId: 'launch-1', runId: 'run-1' }, terminal: { finalSha256: sha }, cleanup: { status: 'proven' } }
  const evidence = { payload: { kind: 'cospan_managed_terminal', sourceAuthority: 'core', output: { binding: { toolProjectionSha256: computed, launchId: 'launch-1', runId: 'run-1', executionEpoch: 3 }, terminal: { finalSha256: sha } } } }
  const spec = { launchId: 'launch-1', executionEpoch: 3, runId: 'run-1', target: 'codex', executableSha256: sha, toolProjection: projection }
  const uiText = '字'.repeat(6000)
  const base = { receipt, evidence, spec, runId: 'run-1', computedToolProjectionSha256: computed, executableSha256: sha, manifestSha256: sha, uiText }
  assertFourWayReconciliation(base)
  for (const patch of [
    { receipt: { ...receipt, contractVersion: 'cospan-managed-detached:v1' } },
    { receipt: { ...receipt, binding: { ...receipt.binding, executableSha256: 'c'.repeat(64) } } },
    { spec: null },
    { spec: { ...spec, toolProjection: { mode: 'none' } } },
    { computedToolProjectionSha256: 'd'.repeat(64) },
    { manifestSha256: 'e'.repeat(64) },
    { evidence: { payload: { kind: 'other', sourceAuthority: 'core' } } },
    { uiText: 'short' },
    // Strict binding: an ABSENT field may never fall back to the spec (no `??`).
    { receipt: { ...receipt, binding: { ...receipt.binding, runId: undefined } } },
    { receipt: { ...receipt, binding: { ...receipt.binding, runId: 'run-0' } } },
    { evidence: { payload: { ...evidence.payload, output: { ...evidence.payload.output, binding: { ...evidence.payload.output.binding, runId: undefined } } } } },
    { evidence: { payload: { ...evidence.payload, output: { ...evidence.payload.output, binding: { ...evidence.payload.output.binding, runId: 'run-0' } } } } },
    { evidence: { payload: { ...evidence.payload, output: { ...evidence.payload.output, binding: { ...evidence.payload.output.binding, executionEpoch: undefined } } } } },
    { evidence: { payload: { ...evidence.payload, output: { ...evidence.payload.output, binding: { ...evidence.payload.output.binding, executionEpoch: 2 } } } } }
  ]) assert.throws(() => assertFourWayReconciliation({ ...base, ...patch }), undefined, `drift must refuse: ${JSON.stringify(Object.keys(patch))}`)
})

test('C05/C02 UI body extraction targets one message body, never the card chrome', () => {
  const script = messageBodyScript('message-1')
  assert.ok(script.includes('.ln-transcript article[data-message-id]'), 'the bubble must be found by its message identity')
  assert.ok(script.includes('"message-1"'), 'the id is carried as a JSON string literal, not interpolated raw')
  assert.ok(script.includes('[data-agent-markdown]'), 'only the rendered body region may be compared')
  assert.ok(!script.includes('textContent.trim().length >'), 'no length heuristic may stand in for the message identity')
  assert.equal(messageBodyScript('quote"and\backslash'), messageBodyScript('quote"and\backslash'), 'id quoting is deterministic')
})

test('C05 UI fidelity is per paragraph: markdown blocks keep every character, in order', () => {
  const body = '第一段：分布式验收证据必须可复现。\n\n第二段：每一项结论都要绑定同一个 launchId。\n第三段（段内换行）：这一段也必须逐字出现。\n\n第四段：篡改任何一段都必须被拒绝。'
  // The body region drops block separators: the DOM cannot keep "\n\n" between <p> blocks.
  const uiBody = body.split(/\n+/).join('')
  assert.equal(uiBody.includes(body), false, 'the old whole-body includes() is the bug: block separators never reach textContent')
  assert.equal(assertUiCarriesContractText(uiBody, body), 4, 'every non-empty paragraph is accounted for')
  assert.equal(assertUiCarriesContractText(body.split(/\n+/).join('\n \n'), body), 4, 'block whitespace between paragraphs is allowed')
  assert.equal(assertUiCarriesContractText(uiBody, body.replace(/\n/g, '\r\n')), 4, 'CRLF contract text normalizes to the same paragraphs')
  // A single-paragraph reply keeps exactly the strictness the old check had.
  const single = '只有一段的回复'
  assert.equal(assertUiCarriesContractText(single, single), 1)
  assert.throws(() => assertUiCarriesContractText('只有一段的回覆', single), undefined, 'a changed character is refused')
})

test('C05 UI fidelity refuses a tampered, missing, reordered, duplicated or emptied body', () => {
  const body = 'A 段：完整保留。\n\nB 段：改一个字也要拒绝。\n\nC 段：缺段必须被发现。'
  const bodyOf = (...paragraphs) => paragraphs.join('')
  assert.throws(() => assertUiCarriesContractText(bodyOf('A 段：完整保留。', 'B 段：改一个字也要拒绝！', 'C 段：缺段必须被发现。'), body),
    /does not carry contract paragraph 2\/3 verbatim/, 'a tampered paragraph is refused')
  assert.throws(() => assertUiCarriesContractText(bodyOf('A 段：完整保留。', 'C 段：缺段必须被发现。'), body),
    /does not carry contract paragraph 2\/3 verbatim/, 'a missing paragraph is refused')
  assert.throws(() => assertUiCarriesContractText(bodyOf('C 段：缺段必须被发现。', 'A 段：完整保留。', 'B 段：改一个字也要拒绝。'), body),
    /does not carry contract paragraph 3\/3 verbatim/, 'reordered paragraphs are refused')
  assert.throws(() => assertUiCarriesContractText('', body),
    /body region is missing or empty/, 'an empty body region is refused')
  assert.throws(() => assertUiCarriesContractText(bodyOf('A 段：完整保留。', 'B 段：改一个字也要拒绝。'), body),
    /does not carry contract paragraph 3\/3 verbatim/, 'a truncated body is refused')
  // The normalized non-empty body must be the contract: the DOM may neither add nor drop a
  // character before, between or after the paragraphs (the four SHA checks only see message.body).
  assert.throws(() => assertUiCarriesContractText('alpha篡改内容beta', 'alpha\n\nbeta'),
    /non-empty characters for/, 'text injected between paragraphs is refused')
  assert.throws(() => assertUiCarriesContractText('前缀alpha\n\nbeta', 'alpha\n\nbeta'),
    /non-empty characters for/, 'text injected before the first paragraph is refused')
  assert.throws(() => assertUiCarriesContractText('alpha\n\nbeta后缀', 'alpha\n\nbeta'),
    /non-empty characters for/, 'text injected after the last paragraph is refused')
  assert.throws(() => assertUiCarriesContractText('alpha\n\nalpha\n\nbeta', 'alpha\n\nbeta'),
    /non-empty characters for/, 'a duplicated first paragraph is refused')
  assert.throws(() => assertUiCarriesContractText('alpha\n\nbeta\n\nbeta', 'alpha\n\nbeta'),
    /non-empty characters for/, 'a duplicated last paragraph is refused')
  for (const empty of ['', '\n\n  \r\n', undefined])
    assert.throws(() => assertUiCarriesContractText('一段正文', empty), /carried no contract text/, `an empty contract text is refused: ${JSON.stringify(empty)}`)
})
