import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { mockCliSource, toolProjectionSha256, validateEnvPassthrough, armSpecCapture, assertFourWayReconciliation, C01, C02, C04, C06, C09, C10, C11, C12 } from './cases-c.mjs'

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

test('missing prerequisites block C cases, never pass and never reach the network', async () => {
  for (const fn of [C01, C02, C04, C06, C09, C10, C11]) {
    await assert.rejects(fn({ options: {} }), error => error.blocked === true)
  }
  await assert.rejects(C10({ options: {} }), error => /slots interface/.test(error.message), 'C10 must name the missing observable slots interface, not fake a release')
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

test('armSpecCapture times out honestly when the spec never appears', async () => {
  await assert.rejects(armSpecCapture({
    listHomes: async () => [], readDir: async () => [], readFile: async () => '',
    sleep: async () => {}, deadlineMs: 30
  }).promise, /exec spec not observed/)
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
    await writeFile(logPath(currentFile), 'test cospan managed result rejects a stale handle ... ok\npass 0\n')
    await assert.rejects(C12(context), /no positive pass count/, 'zero pass count is not the business pass')
    currentFile = files.pass
    await writeFile(logPath(currentFile), 'test cospan managed result rejects a stale handle ... ok\npass 3\n')
    await C12(context)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('four-way reconciliation: recomputed projection hash, spec/epoch/launch binding, mandatory items', () => {
  const sha = 'a'.repeat(64)
  const projection = { mode: 'verified_manifest', manifestSha256: sha, permissionProfileSha256: 'b'.repeat(64) }
  const computed = toolProjectionSha256(projection)
  const receipt = { contractVersion: 'cospan-managed-detached:v2', binding: { executableSha256: sha, toolProjectionSha256: computed, executionEpoch: 3, launchId: 'launch-1' }, terminal: { finalSha256: sha }, cleanup: { status: 'proven' } }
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
    { uiText: 'short' }
  ]) assert.throws(() => assertFourWayReconciliation({ ...base, ...patch }), undefined, `drift must refuse: ${JSON.stringify(Object.keys(patch))}`)
})
