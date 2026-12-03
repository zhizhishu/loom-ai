import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adapters, UNDERLYING_MODEL, parseArguments, validateFixture, selectionFor, piModelIdentity, parsePiModelIdentity, assertRun, assertRemoteBytes, assertDiscovery, unavailableRuntimes, assertCanonicalWorkspaceRun, finalVerdict, receiptStatus, maxConcurrentRuns, validateProcessReceipt } from './r-four-runtimes.mjs'

const argv = ['--endpoint', 'http://127.0.0.1:9123', '--fixture', 'fixture.json', '--evidence', 'evidence.json']
const item = { runtime: 'codex', memberId: 'member-c', threadId: 'thread-c', missionId: 'mission-c', workspaceId: 'workspace-c', workspaceRoot: '/isolated-B/work' }
const fixture = { aBoundary: 'container:A', bBoundary: 'container:B', nodeId: 'node-B', cases: [item] }
const run = { id: 'run-new', agentId: item.memberId, status: 'succeeded', workspace: { path: item.workspaceRoot }, runtimeModel: { adapterKind: adapters.codex, modelId: UNDERLYING_MODEL } }
const snapshot = () => ({ agentRuns: [run], messages: [{ sourceAgentRunId: run.id, authorType: 'agent', body: '  marker\n' }] })

// One operator fixture carrying every section the full four-runtime run needs.
const fullFixture = () => ({
  aBoundary: 'container:A', bBoundary: 'container:B', nodeId: 'node-b1',
  cases: [
    { ...item, runtime: 'pi', memberId: 'm-pi', threadId: 't-pi', missionId: 'mi-pi', workspaceId: 'w-pi', provider: 'loom' },
    { ...item, runtime: 'codex', memberId: 'm-cx', threadId: 't-cx', missionId: 'mi-cx', workspaceId: 'w-cx' },
    { ...item, runtime: 'claude', memberId: 'm-cl', threadId: 't-cl', missionId: 'mi-cl', workspaceId: 'w-cl' },
    { ...item, runtime: 'dsh', memberId: 'm-ds', threadId: 't-ds', missionId: 'mi-ds', workspaceId: 'w-ds' }
  ],
  group: { threadId: 't-group', members: [
    { ...item, runtime: 'pi', memberId: 'g-pi', threadId: 't-group', missionId: 'gmi-pi', workspaceId: 'gw-pi', workspaceRoot: '/isolated-B/work/g1' },
    { ...item, runtime: 'codex', memberId: 'g-cx', threadId: 't-group', missionId: 'gmi-cx', workspaceId: 'gw-cx', workspaceRoot: '/isolated-B/work/g2' },
    { ...item, runtime: 'claude', memberId: 'g-cl', threadId: 't-group', missionId: 'gmi-cl', workspaceId: 'gw-cl', workspaceRoot: '/isolated-B/work/g3' },
    { ...item, runtime: 'dsh', memberId: 'g-ds', threadId: 't-group', missionId: 'gmi-ds', workspaceId: 'gw-ds', workspaceRoot: '/isolated-B/work/g4' }
  ] },
  stop: { ...item, runtime: 'pi', memberId: 's-pi', threadId: 't-stop', missionId: 'mi-stop', workspaceId: 'w-stop' },
  restart: { ...item, runtime: 'codex', memberId: 'r-cx', threadId: 't-restart', missionId: 'mi-restart', workspaceId: 'w-restart' },
  primary: { memberId: 'm-primary', threadId: 't-primary', missionId: 'mi-primary', workspaceId: 'w-primary', workspaceRoot: '/isolated-B/work/primary' },
  deviceOnly: { nodeId: 'node-b2', missionId: 'mi-b2', workspaceId: 'w-b2', workspaceRoot: '/isolated-B2/work', probeRelative: 'readme.txt', primary: { memberId: 'm-primary', threadId: 't-primary' }, dispatch: { ...item, runtime: 'pi', memberId: 'b2-pi', threadId: 't-b2', workspaceId: 'w-b2' } }
})

test('defaults require all four runtimes, not just the functioning pair', () => {
  assert.deepEqual(parseArguments(argv).runtimes, ['codex', 'claude', 'pi', 'dsh'])
  assert.deepEqual(parseArguments([...argv, '--runtimes', 'codex,claude']).runtimes, ['codex', 'claude'])
  assert.throws(() => parseArguments([...argv, '--runtimes', 'pi,pi']))
  assert.throws(() => parseArguments([...argv, '--runtimes', 'unknown']))
  assert.throws(() => parseArguments([...argv, '--token', 'secret']))
  assert.throws(() => parseArguments([...argv, '--timeout-seconds', '0']))
  assert.throws(() => parseArguments(['--endpoint', 'http://user:secret@host', '--fixture', 'f', '--evidence', 'e']), /invalid_endpoint/)
  assert.throws(() => parseArguments(['--fixture', 'f', '--evidence', 'e']), /endpoint_required/)
})

test('fixture requires distinct A/B boundaries and a real case for every requested runtime', () => {
  assert.deepEqual(validateFixture({ ...fullFixture(), cases: [item] }, ['codex']), [item])
  assert.throws(() => validateFixture({ ...fullFixture(), bBoundary: fixture.aBoundary }, ['codex']))
  assert.throws(() => validateFixture(fixture, ['codex', 'pi']), /case_required:pi/)
  const missingCase = fullFixture()
  missingCase.cases = missingCase.cases.filter(entry => entry.runtime !== 'codex')
  assert.throws(() => validateFixture(missingCase, ['codex', 'claude', 'pi', 'dsh']), /case_required:codex/)
  assert.throws(() => validateFixture({ ...fullFixture(), cases: [{ ...item, runtime: 'codex' }, { ...item, runtime: 'pi' }] }, ['codex', 'pi']), /isolated_cases_required/)
  for (const modelId of ['not-the-required-model', 'deepseek-v4.1-flash-suffix', 'provider/deepseek-v4.1-flash']) {
    assert.throws(() => validateFixture({ ...fullFixture(), cases: [{ ...item, modelId }] }, ['codex']), /wrong_model/)
  }
})

test('the full four-runtime run requires every R01-R12 section; subsets may omit them', () => {
  assert.doesNotThrow(() => validateFixture(fullFixture(), ['codex', 'claude', 'pi', 'dsh']))
  for (const section of ['group', 'stop', 'restart', 'primary', 'deviceOnly']) {
    const broken = fullFixture(); delete broken[section]
    assert.throws(() => validateFixture(broken, ['codex', 'claude', 'pi', 'dsh']), new RegExp(`section_required`))
  }
  const groupBroken = fullFixture(); groupBroken.group.members[1].threadId = 'other-thread'
  assert.throws(() => validateFixture(groupBroken, ['codex', 'claude', 'pi', 'dsh']), /group_single_thread_required/)
  const overlapBroken = fullFixture(); overlapBroken.group.members[0].workspaceRoot = overlapBroken.group.members[1].workspaceRoot
  assert.throws(() => validateFixture(overlapBroken, ['codex', 'claude', 'pi', 'dsh']), /group_separate_workspaces_required/)
  const shared = fullFixture(); shared.deviceOnly.nodeId = shared.nodeId
  assert.throws(() => validateFixture(shared, ['codex', 'claude', 'pi', 'dsh']), /deviceOnly_distinct_node_required/)
})

test('Pi selection carries the canonical protocol identity; other adapters stay raw', () => {
  const fixture = fullFixture()
  const pi = selectionFor(fixture, fixture.cases[0])
  assert.equal(pi.model.modelId, 'pi://model?provider=loom&id=deepseek-v4.1-flash')
  assert.deepEqual(pi.permissions.values, { loom_file_access: 'workspace_read_write' })
  const codex = selectionFor(fixture, fixture.cases[1])
  assert.equal(codex.model.modelId, UNDERLYING_MODEL)
  assert.deepEqual(codex.permissions.values, { sandbox_mode: 'workspace-write', approval_policy: 'never' })
  const claude = selectionFor(fixture, fixture.cases[2])
  assert.deepEqual(claude.permissions.values, { permission_mode: 'bypassPermissions' })
  assert.equal(selectionFor(fixture, { ...fixture.cases[1], provider: 'not-UPPER' }).model.modelId, UNDERLYING_MODEL)
  assert.throws(() => selectionFor(fixture, { ...fixture.cases[0], provider: 'UPPER' }), /invalid_provider/)
})

test('pi model identity builds and parses the exact canonical URI round trip', () => {
  assert.equal(piModelIdentity('loom', 'deepseek-v4.1-flash'), 'pi://model?provider=loom&id=deepseek-v4.1-flash')
  assert.deepEqual(parsePiModelIdentity('pi://model?provider=loom&id=deepseek-v4.1-flash'), { provider: 'loom', id: 'deepseek-v4.1-flash' })
  // Reserved characters survive the round trip like pi/host.rs's own test.
  const encoded = piModelIdentity('openai-codex', 'gpt-5.6/special')
  assert.deepEqual(parsePiModelIdentity(encoded), { provider: 'openai-codex', id: 'gpt-5.6/special' })
  for (const bad of ['deepseek-v4.1-flash', 'https://model?provider=loom&id=x', 'pi://other?provider=loom&id=x', 'pi://model?provider=loom', 'pi://model?provider=&id=x']) {
    assert.throws(() => parsePiModelIdentity(bad))
  }
  assert.throws(() => piModelIdentity('UPPER', 'x'), /invalid_provider/)
})

test('a successful run needs exact owner, B workspace, adapter, frozen identity and source-linked reply', () => {
  assert.equal(assertRun(snapshot(), new Set(['old-run']), item, 'marker').id, run.id)
  for (const change of [
    { status: 'failed', terminalReasonCode: 'remote_adapter_not_supported' },
    { status: 'running' }, { agentId: 'other-member' },
    { workspace: { path: '/A/local' } },
    { runtimeModel: { adapterKind: 'pi', modelId: UNDERLYING_MODEL } },
    { runtimeModel: { adapterKind: adapters.codex, modelId: 'other-model' } }
  ]) assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, ...change }] }, new Set(), item, 'marker'))
  assert.throws(() => assertRun({ ...snapshot(), messages: [{ authorType: 'user', body: 'marker' }] }, new Set(), item, 'marker'))
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [] }, new Set(), item, 'marker'))
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [run, { ...run, id: 'second' }] }, new Set(), item, 'marker'))
})

test('Pi runs prove the frozen URI identity AND the underlying model, not either alone', () => {
  const piItem = { ...item, runtime: 'pi', provider: 'loom' }
  const piRun = { ...run, runtimeModel: { adapterKind: 'pi', modelId: 'pi://model?provider=loom&id=deepseek-v4.1-flash' } }
  assert.equal(assertRun({ ...snapshot(), agentRuns: [piRun] }, new Set(), piItem, 'marker').id, piRun.id)
  // Raw model id on a Pi run: refused even though the underlying model matches.
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, runtimeModel: { adapterKind: 'pi', modelId: UNDERLYING_MODEL } }] }, new Set(), piItem, 'marker'), /wrong_run_model_identity/)
  // Canonical identity wrapping a different underlying model: refused.
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, runtimeModel: { adapterKind: 'pi', modelId: 'pi://model?provider=loom&id=glm-5.3' } }] }, new Set(), piItem, 'marker'), /wrong_run_model/)
  // Wrong provider inside the identity: refused.
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, runtimeModel: { adapterKind: 'pi', modelId: 'pi://model?provider=other&id=deepseek-v4.1-flash' } }] }, new Set(), piItem, 'marker'), /wrong_model_provider|wrong_run_model_identity/)
})

test('observed model must exactly match the requested allowed identity without leaking it', () => {
  const selected = { ...item, modelId: 'deepseek-v4.1-flash' }
  assert.equal(assertRun(snapshot(), new Set(), selected, 'marker').id, run.id)
  for (const modelId of ['deepseek-v4.1-flash-suffix', 'provider/deepseek-v4.1-flash', 'secret-model-content']) {
    assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, runtimeModel: { adapterKind: adapters.codex, modelId } }] }, new Set(), selected, 'marker'), error => {
      assert.equal(error.message, 'wrong_run_model')
      assert.ok(!error.message.includes(modelId))
      return true
    })
  }
  assert.throws(() => assertRun(snapshot(), new Set(), { ...selected, modelId: 'deepseek-v4.1-flash-suffix' }, 'marker'), /wrong_model/)
})

test('marker embedded in refusal prose or formatting is not a successful reply', () => {
  for (const body of ['I cannot write the file: marker', 'done marker', 'marker extra', '"marker"', '```marker```']) {
    assert.throws(() => assertRun({ ...snapshot(), messages: [{ sourceAgentRunId: run.id, authorType: 'agent', body }] }, new Set(), item, 'marker'), error => {
      assert.equal(error.message, 'real_agent_reply_missing')
      assert.ok(!error.message.includes(body))
      return true
    })
  }
})

test('only exact untruncated B endpoint bytes count; a reply alone cannot pass', () => {
  const expected = 'unique proof\n'
  const reply = { data: Buffer.from(expected).toString('base64'), size: Buffer.byteLength(expected), truncated: false }
  assertRemoteBytes(reply, expected)
  assert.throws(() => assertRemoteBytes({ ...reply, truncated: true }, expected))
  assert.throws(() => assertRemoteBytes({ ...reply, size: 1 }, expected))
  assert.throws(() => assertRemoteBytes(reply, 'different bytes\n'))
  assert.throws(() => assertRemoteBytes({}, expected))
})

test('R07 all-four concurrency needs one moment with all four runs open, not merely two', () => {
  const at = Date.now()
  const interval = (from, to) => ({ startedAt: new Date(at + from).toISOString(), endedAt: to === null ? null : new Date(at + to).toISOString() })
  assert.equal(maxConcurrentRuns([interval(0, 300), interval(10, 200), interval(20, 150), interval(30, 250)], at + 400).max, 4)
  assert.equal(maxConcurrentRuns([interval(0, 90), interval(100, 190), interval(200, 290), interval(300, 390)], at + 400).max, 1)
  assert.equal(maxConcurrentRuns([interval(0, 100), interval(50, 150), interval(100, 200)], at + 400).max, 2)
  // Open intervals (still running) count at the sample end.
  const open = [interval(0, null), interval(10, null), interval(20, null), interval(30, 90)]
  assert.equal(maxConcurrentRuns(open, at + 400).max, 4)
  assert.equal(maxConcurrentRuns([], at).max, 0)
})

test('R01 discovery needs a present path and a real availability, not just an advertised row', () => {
  const cli = (adapterKind, over = {}) => ({ adapterKind, path: `/usr/local/bin/${adapterKind}`, pathPresent: true, availability: 'reported', ...over })
  const node = (replacements = {}) => ({ nodeId: 'node-b1', role: 'remote', status: 'online', clis: [
    cli('pi', replacements.pi), cli('codex-cli', replacements['codex-cli']),
    cli('claude-code-cli', replacements['claude-code-cli']), cli('deepseek-harness', replacements['deepseek-harness'])
  ] })
  // Production wiring: the EXACT production input is the short-key runtimes array,
  // never undefined — the old direct passthrough probed the wrong spellings.
  assert.equal(assertDiscovery(node(), ['codex', 'claude', 'pi', 'dsh']).length, 4)
  assert.equal(assertDiscovery(node(), ['codex', 'pi']).length, 2)
  assert.throws(() => assertDiscovery(node(), ['codex', 'nonsense']), /unknown_runtime:nonsense/)
  for (const broken of [
    { path: 'path_missing', pathPresent: false, availability: 'path_missing' },
    { path: '/gone/pi', pathPresent: false, availability: 'path_missing' },
    { path: '/usr/local/bin/pi', pathPresent: true, availability: 'path_missing' }
  ]) assert.throws(() => assertDiscovery(node({ pi: broken }), ['codex', 'claude', 'pi', 'dsh']), /runtime_path_missing|runtime_not_available/)
  assert.deepEqual(unavailableRuntimes({ nodeId: 'node-b2', role: 'remote', status: 'online', clis: [] }).length, 4)
  assert.deepEqual(unavailableRuntimes(node({ pi: { path: '/x/pi', pathPresent: false, availability: 'path_missing' } })), ['pi'])
})

test('R10/R11 approval canonical payload is the ACTUAL serialization: snake_case owner_node_id, camelCase request', () => {
  const canonical = {
    kind: 'workspace_run',
    request: { version: 1, requestId: 'wrpc_x', workspaceId: 'w-b2', timeoutMs: 30000, operation: { kind: 'run', toolId: 'shell.command', args: ['printf b2write > r11-b2.txt'], cwd: '' } },
    owner_node_id: 'node-b2',
    policy_revision: 1
  }
  assert.equal(assertCanonicalWorkspaceRun(canonical, { nodeId: 'node-b2', workspaceId: 'w-b2', mustMention: 'r11-b2' }), canonical)
  // The guessed camelCase spelling must NOT pass the owner check.
  const { owner_node_id, ...camelOnly } = canonical
  assert.throws(() => assertCanonicalWorkspaceRun({ ...camelOnly, ownerNodeId: 'node-b2' }, { nodeId: 'node-b2', workspaceId: 'w-b2', mustMention: 'r11-b2' }), /approval_owner_node_mismatch/)
  assert.throws(() => assertCanonicalWorkspaceRun({ ...canonical, owner_node_id: 'node-b1' }, { nodeId: 'node-b2', workspaceId: 'w-b2', mustMention: 'r11-b2' }), /approval_owner_node_mismatch/)
  assert.throws(() => assertCanonicalWorkspaceRun(canonical, { nodeId: 'node-b2', workspaceId: 'w-other', mustMention: 'r11-b2' }), /approval_workspace_mismatch/)
  assert.throws(() => assertCanonicalWorkspaceRun({ ...canonical, request: { ...canonical.request, operation: { kind: 'run', toolId: 'git.status', args: [], cwd: '' } } }, { nodeId: 'node-b2', workspaceId: 'w-b2', mustMention: 'r11-b2' }), /approval_tool_not_shell/)
  assert.throws(() => assertCanonicalWorkspaceRun(canonical, { nodeId: 'node-b2', workspaceId: 'w-b2', mustMention: 'other-marker' }), /approval_request_mismatch/)
})

test('final verdict: missing R11 write cannot exit 0; FAIL stays exit 1; closed externals exit 0', () => {
  assert.deepEqual(finalVerdict({ apiFailureCount: 0, r08ReceiptValidated: true, r09OfflineObserved: true, r11WriteProofMissing: true }), { status: 'PARTIAL_EXTERNAL_EVIDENCE_REQUIRED', exitCode: 3 })
  assert.deepEqual(finalVerdict({ apiFailureCount: 0, r08ReceiptValidated: false, r09OfflineObserved: true, r11WriteProofMissing: false }), { status: 'PARTIAL_EXTERNAL_EVIDENCE_REQUIRED', exitCode: 3 })
  assert.deepEqual(finalVerdict({ apiFailureCount: 0, r08ReceiptValidated: true, r09OfflineObserved: false, r11WriteProofMissing: false }), { status: 'PARTIAL_EXTERNAL_EVIDENCE_REQUIRED', exitCode: 3 })
  assert.deepEqual(finalVerdict({ apiFailureCount: 1, r08ReceiptValidated: true, r09OfflineObserved: true, r11WriteProofMissing: false }), { status: 'FAIL', exitCode: 1 })
  assert.deepEqual(finalVerdict({ apiFailureCount: 0, r08ReceiptValidated: true, r09OfflineObserved: true, r11WriteProofMissing: false }), { status: 'PASS_API_CONTRACT', exitCode: 0 })
})

test('R12 receipt writes: any write error, even EEXIST from a prior receipt, fails the status', () => {
  assert.equal(receiptStatus(4, 4, 0), 'PASS')
  assert.equal(receiptStatus(4, 4, 1), 'FAIL')
  assert.equal(receiptStatus(3, 4, 0), 'FAIL')
  assert.equal(receiptStatus(0, 4, 2), 'FAIL')
})

test('R08 external process receipt validates real fields and timestamps, never a bare flag', () => {
  const now = Date.now()
  const context = { nodeId: 'node-b1', cancelledAtMs: now, terminalAtMs: now + 2000 }
  const good = { nodeId: 'node-b1', capturedAt: new Date(now + 3500).toISOString(), command: 'pgrep -af "pi|codex|claude|dsh"', matchedProcesses: [], output: 'no matching processes' }
  assert.deepEqual(validateProcessReceipt(good, context), { validated: true, reasons: [] })
  for (const [broken, reason] of [
    [{ ...good, nodeId: 'node-other' }, 'receipt_node_mismatch'],
    [{ ...good, capturedAt: new Date(now + 5500).toISOString() }, 'receipt_captured_after_5s_window'],
    [{ ...good, capturedAt: new Date(now + 1000).toISOString() }, 'receipt_captured_before_terminal'],
    [{ ...good, capturedAt: null }, 'receipt_captured_at_missing'],
    [{ ...good, capturedAt: 'not-a-date' }, 'receipt_captured_at_missing'],
    [{ ...good, command: 'echo done' }, 'receipt_command_not_process_listing'],
    [{ ...good, matchedProcesses: ['pid-1'] }, 'receipt_reports_residual_process'],
    [{ ...good, matchedProcesses: 'none' }, 'receipt_matched_processes_missing'],
    [{ ...good, output: '' }, 'receipt_output_missing'],
    [null, 'receipt_not_object'],
    [{}, 'receipt_node_mismatch']
  ]) {
    const result = validateProcessReceipt(broken, context)
    assert.equal(result.validated, false)
    assert.ok(result.reasons.some(value => String(value).includes(reason)), `${reason} expected in ${JSON.stringify(result.reasons)}`)
  }
})
