#!/usr/bin/env node
// Runs against a supervisor-provisioned isolated A/B topology, never starts services.
// LOOM_ACCEPTANCE_ADMIN_TOKEN is read only from the environment.
// node scripts/acceptance/wave3/r-four-runtimes.mjs --endpoint http://A:PORT \
//   --fixture <loom-contained JSON> --evidence <loom-contained JSON> \
//   [--runtimes codex,claude,pi,dsh] [--timeout-seconds 600] [--process-receipt <JSON>]
// Fixture: {aBoundary,bBoundary,nodeId,cases:[{runtime,memberId,threadId,missionId,
// workspaceId,workspaceRoot,modelId?,modelOptions?,provider?}],
// group:{threadId,members:[same case shape x4]},stop:{...case shape},
// restart:{...case shape},primary:{memberId,threadId,missionId,workspaceId,workspaceRoot},
// deviceOnly:{nodeId,missionId,workspaceId,workspaceRoot,probeRelative,
// dispatch:{...case shape},primary?:{memberId,threadId}}.
// `modelId` is the UNDERLYING model (default deepseek-v4.1-flash); `provider` is the
// canonical Pi provider (default loom). The script builds Pi's canonical protocol
// identity `pi://model?provider=<p>&id=<m>` (mirrors pi_provider_settings
// default_model_identity) and verifies the frozen identity plus the underlying model.
// Each case/section needs an idle, started mission with ONLY that member. B credentials,
// catalog and prepared workspaces are provisioned by the operator.
// Exit codes: 0 PASS_API_CONTRACT (incl. R11 write proven via the primary flow),
// 3 PARTIAL (API green, external/scripting evidence outstanding), 1 FAIL. R08's
// literal no-orphan-process proof is external B terminal evidence; the script
// records API-level proof and labels the remainder, never fakes PASS.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HostClient, runtimeAdvertisement } from '../../lib/accept-cross-device-node.mjs'

const repository = resolve(import.meta.dirname, '../../..')
export const adapters = Object.freeze({ codex: 'codex-cli', claude: 'claude-code-cli', pi: 'pi', dsh: 'deepseek-harness' })
export const UNDERLYING_MODEL = 'deepseek-v4.1-flash'
const terminal = new Set(['succeeded', 'failed', 'cancelled'])
const sleep = ms => new Promise(done => setTimeout(done, ms))
const firstLine = error => error.code === 'ERR_ASSERTION' ? String(error.message).split('\n')[0].slice(0, 180) : 'request_failed_or_outcome_unconfirmed'
const isoMs = value => { const date = Date.parse(value); return Number.isFinite(date) ? date : null }

export function parseArguments(argv) {
  const values = {}
  const allowed = new Set(['endpoint', 'fixture', 'evidence', 'runtimes', 'timeout-seconds', 'process-receipt'])
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2)
    assert.ok(argv[i]?.startsWith('--') && allowed.has(key) && argv[i + 1] && !argv[i + 1].startsWith('--'), 'invalid_arguments')
    assert.ok(values[key] === undefined, 'duplicate_argument')
    values[key] = argv[i + 1]
  }
  assert.ok(values.endpoint, 'endpoint_required')
  const url = new URL(values.endpoint)
  assert.ok(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, 'invalid_endpoint')
  const runtimes = (values.runtimes ?? 'codex,claude,pi,dsh').split(',')
  assert.ok(runtimes.length && new Set(runtimes).size === runtimes.length && runtimes.every(kind => Object.hasOwn(adapters, kind)), 'invalid_runtimes')
  const timeoutSeconds = Number(values['timeout-seconds'] ?? 600)
  assert.ok(Number.isSafeInteger(timeoutSeconds) && timeoutSeconds >= 1 && timeoutSeconds <= 1800, 'invalid_timeout')
  assert.ok(values.fixture && values.evidence, 'fixture_and_evidence_required')
  return { endpoint: url.origin, fixture: values.fixture, evidence: values.evidence, runtimes, timeoutSeconds, processReceipt: values['process-receipt'] ?? null }
}

/// Canonical Pi protocol identity for the managed provider/model pair. Mirrors
/// `pi_provider_settings::default_model_identity` (form-urlencoded query).
export function piModelIdentity(provider, modelId) {
  assert.ok(typeof provider === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(provider), 'invalid_provider')
  assert.ok(typeof modelId === 'string' && modelId.trim(), 'invalid_model_id')
  return `pi://model?${new URLSearchParams({ provider, id: modelId }).toString()}`
}

/// Mirror of `parse_explicit_model_id` (pi/host.rs): scheme pi, host model, both
/// query pairs present and non-empty. Returns the decoded underlying parts.
export function parsePiModelIdentity(value) {
  let url
  try { url = new URL(String(value)) } catch { throw new Error('pi_model_identity_not_url') }
  if (url.protocol !== 'pi:' || url.hostname !== 'model') throw new Error('pi_model_identity_wrong_scheme')
  const provider = url.searchParams.get('provider')
  const id = url.searchParams.get('id')
  if (!provider?.trim() || !id?.trim()) throw new Error('pi_model_identity_incomplete')
  return { provider, id }
}

/// The explicit selection saved for one case. Pi carries the canonical URI identity;
/// every other adapter keeps the underlying model id verbatim (native parser evidence).
export function selectionFor(fixture, item) {
  const underlying = item.modelId ?? UNDERLYING_MODEL
  const provider = item.provider ?? 'loom'
  const modelId = item.runtime === 'pi' ? piModelIdentity(provider, underlying) : underlying
  return {
    nodeId: fixture.nodeId, workspaceId: item.workspaceId, workspaceRoot: item.workspaceRoot,
    adapterKind: adapters[item.runtime],
    model: { mode: 'explicit', modelId, options: item.modelOptions ?? {} },
    permissions: {
      adapterKind: adapters[item.runtime], schemaVersion: 1,
      values: item.runtime === 'pi' ? { loom_file_access: 'workspace_read_write' }
        : item.runtime === 'claude' ? { permission_mode: 'bypassPermissions' }
          : { sandbox_mode: 'workspace-write', approval_policy: 'never' }
    }
  }
}

function caseFieldChecks(item, label) {
  assert.ok(typeof item.runtime === 'string' && Object.hasOwn(adapters, item.runtime), `${label}.runtime`)
  for (const key of ['memberId', 'threadId', 'missionId', 'workspaceId', 'workspaceRoot']) assert.ok(typeof item[key] === 'string' && item[key], `${label}.${key}`)
  assert.ok(isAbsolute(item.workspaceRoot), `${label}.run_on_A_with_absolute_B_workspace_spelling`)
  if (item.modelId !== undefined) assert.ok(item.modelId === UNDERLYING_MODEL, `${label}.wrong_model`)
  if (item.provider !== undefined) assert.ok(typeof item.provider === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.provider), `${label}.provider`)
}

export function validateFixture(fixture, runtimes) {
  assert.ok(fixture && typeof fixture.aBoundary === 'string' && fixture.aBoundary && typeof fixture.bBoundary === 'string' && fixture.bBoundary && fixture.aBoundary !== fixture.bBoundary, 'distinct_AB_boundaries_required')
  assert.ok(typeof fixture.nodeId === 'string' && fixture.nodeId, 'node_required')
  assert.ok(Array.isArray(fixture.cases), 'cases_required')
  const cases = runtimes.map(runtime => {
    const matches = fixture.cases.filter(item => item.runtime === runtime)
    assert.equal(matches.length, 1, `case_required:${runtime}`)
    caseFieldChecks(matches[0], 'case')
    return matches[0]
  })
  for (const key of ['memberId', 'threadId', 'missionId', 'workspaceId']) assert.equal(new Set(cases.map(item => item[key])).size, cases.length, `isolated_cases_required:${key}`)
  const full = runtimes.length === Object.keys(adapters).length
  if (fixture.group) {
    assert.ok(typeof fixture.group.threadId === 'string' && fixture.group.threadId, 'group.threadId')
    assert.ok(Array.isArray(fixture.group.members), 'group.members')
    const group = runtimes.map(runtime => {
      const matches = fixture.group.members.filter(item => item.runtime === runtime)
      assert.equal(matches.length, 1, `group_case_required:${runtime}`)
      caseFieldChecks(matches[0], 'group')
      return matches[0]
    })
    for (const key of ['memberId', 'missionId', 'workspaceId']) assert.equal(new Set(group.map(item => item[key])).size, group.length, `group_isolated_cases_required:${key}`)
    assert.ok(group.every(item => item.threadId === fixture.group.threadId), 'group_single_thread_required')
    assert.ok(new Set(group.map(item => item.workspaceRoot)).size === group.length, 'group_separate_workspaces_required')
  } else assert.ok(!full, 'section_required:R07')
  for (const [section, label] of [['stop', 'R08'], ['restart', 'R09']]) {
    if (fixture[section]) caseFieldChecks(fixture[section], section)
    else assert.ok(!full, `section_required:${label}`)
  }
  if (fixture.primary) {
    for (const key of ['memberId', 'threadId', 'missionId', 'workspaceId', 'workspaceRoot']) assert.ok(typeof fixture.primary[key] === 'string' && fixture.primary[key], `primary.${key}`)
    assert.ok(isAbsolute(fixture.primary.workspaceRoot), 'primary.absolute_workspace')
  } else assert.ok(!full, 'section_required:R10')
  if (fixture.deviceOnly) {
    for (const key of ['nodeId', 'missionId', 'workspaceId', 'workspaceRoot', 'probeRelative']) assert.ok(typeof fixture.deviceOnly[key] === 'string' && fixture.deviceOnly[key], `deviceOnly.${key}`)
    assert.ok(isAbsolute(fixture.deviceOnly.workspaceRoot), 'deviceOnly.absolute_workspace')
    assert.ok(fixture.deviceOnly.nodeId !== fixture.nodeId, 'deviceOnly_distinct_node_required')
    if (fixture.deviceOnly.dispatch) caseFieldChecks(fixture.deviceOnly.dispatch, 'deviceOnly.dispatch')
    if (fixture.deviceOnly.primary) {
      for (const key of ['memberId', 'threadId']) assert.ok(typeof fixture.deviceOnly.primary[key] === 'string' && fixture.deviceOnly.primary[key], `deviceOnly.primary.${key}`)
    }
  } else assert.ok(!full, 'section_required:R11')
  return cases
}

export function assertRun(snapshot, baselineIds, item, marker) {
  const runs = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
  assert.equal(runs.length, 1, 'expected_one_new_run')
  const run = runs[0]
  assert.equal(run.agentId, item.memberId, 'wrong_run_owner')
  assert.ok(run.status === 'succeeded', 'run_not_succeeded')
  assert.equal(run.workspace?.path, item.workspaceRoot, 'wrong_run_workspace')
  assert.equal(run.runtimeModel?.adapterKind, adapters[item.runtime], 'wrong_run_adapter')
  const underlying = item.modelId ?? UNDERLYING_MODEL
  assert.ok(underlying === UNDERLYING_MODEL, 'wrong_model')
  if (item.runtime === 'pi') {
    // Exact frozen identity plus parsed underlying model: neither alone is the model proof.
    // assert.ok only: assert.equal would leak the observed model id into the message.
    const provider = item.provider ?? 'loom'
    const identity = piModelIdentity(provider, underlying)
    assert.ok(run.runtimeModel?.modelId === identity, 'wrong_run_model_identity')
    const parsed = parsePiModelIdentity(run.runtimeModel.modelId)
    assert.ok(parsed.provider === provider, 'wrong_model_provider')
    assert.ok(parsed.id === underlying, 'wrong_run_model')
  } else {
    assert.ok(run.runtimeModel?.modelId === underlying, 'wrong_run_model')
  }
  const reply = (snapshot.messages ?? []).find(message => message.sourceAgentRunId === run.id && message.authorType === 'agent' && typeof message.body === 'string' && message.body.trim() === marker)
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

/// Max simultaneous non-terminal runs from [startedAt, endedAt] intervals; an open
/// interval counts as still running at `sampleEnd`. R07's all-4 overlap evidence.
export function maxConcurrentRuns(intervals, sampleEnd) {
  const events = []
  for (const interval of intervals) {
    const start = isoMs(interval.startedAt)
    if (start === null) continue
    const end = isoMs(interval.endedAt ?? '') ?? sampleEnd
    events.push([start, 1], [Math.max(end, start), -1])
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let current = 0, max = 0, at = null
  for (const [time, delta] of events) {
    current += delta
    if (current > max) { max = current; at = time }
  }
  return { max, at }
}

/// R01 discovery: an advertised row alone is not enough — the CLI path must be
/// present and its availability a real observed status ('reported' live or
/// 'last_seen' from the last heartbeat), never 'path_missing'. Kinds are the
/// well-defined SHORT runtime keys; they are mapped to adapter kinds here so a
/// production call can never silently probe the wrong spelling.
const adapterKinds = kinds => kinds.map(kind => {
  assert.ok(Object.hasOwn(adapters, kind), `unknown_runtime:${kind}`)
  return adapters[kind]
})

export function assertDiscovery(node, kinds = Object.keys(adapters)) {
  const discovery = runtimeAdvertisement(node, adapterKinds(kinds))
  for (const entry of discovery) {
    assert.equal(entry.verdict, 'ADVERTISED', `runtime_not_discovered:${entry.adapterKind}`)
    assert.equal(entry.pathPresent, true, `runtime_path_missing:${entry.adapterKind}`)
    assert.ok(entry.availability === 'reported' || entry.availability === 'last_seen', `runtime_not_available:${entry.adapterKind}`)
  }
  return discovery
}

/// R11: a runtime is unusable on a device-only node unless its row exists with a
/// present path and a real availability status. Returns adapter-kind spellings.
export function unavailableRuntimes(node, kinds = Object.keys(adapters)) {
  return runtimeAdvertisement(node, adapterKinds(kinds))
    .filter(entry => entry.verdict !== 'ADVERTISED' || entry.pathPresent !== true || (entry.availability !== 'reported' && entry.availability !== 'last_seen'))
    .map(entry => entry.adapterKind)
}

/// The approval's canonical payload must be the actual serialized
/// CanonicalActionInput::WorkspaceRun: snake_case variant fields (owner_node_id)
/// with the camelCase WorkspaceRequest nested inside — the two shapes are not
/// interchangeable and guessing camelCase here silently breaks the owner check.
export function assertCanonicalWorkspaceRun(canonical, { nodeId, workspaceId, mustMention }) {
  const operation = canonical?.request?.operation ?? {}
  assert.equal(canonical?.kind, 'workspace_run', 'approval_not_workspace_run')
  assert.equal(canonical.owner_node_id, nodeId, 'approval_owner_node_mismatch')
  assert.equal(canonical.request?.workspaceId, workspaceId, 'approval_workspace_mismatch')
  assert.equal(operation.kind, 'run', 'approval_operation_not_run')
  assert.equal(operation.toolId, 'shell.command', 'approval_tool_not_shell')
  const requested = [operation.cwd ?? '', ...(operation.args ?? [])].join(' ')
  assert.ok(requested.includes(mustMention), 'approval_request_mismatch')
  return canonical
}

/// R12 receipt status: any receipt file write failure — including a pre-existing
/// prior receipt refusing the wx write — makes the status FAIL; the aggregate is
/// still written and nothing is overwritten.
export function receiptStatus(completeCount, expectedCount, writeErrorCount) {
  return completeCount === expectedCount && writeErrorCount === 0 ? 'PASS' : 'FAIL'
}

/// Final verdict: any API failure is exit 1; every unclosed external item — the
/// R08 process receipt, an unobserved R09 restart, or R11's missing write
/// workflow — forces PARTIAL exit 3. Exit 0 requires all of them closed.
export function finalVerdict({ apiFailureCount, r08ReceiptValidated, r09OfflineObserved, r11WriteProofMissing }) {
  if (apiFailureCount > 0) return { status: 'FAIL', exitCode: 1 }
  if (!r08ReceiptValidated || !r09OfflineObserved || r11WriteProofMissing) return { status: 'PARTIAL_EXTERNAL_EVIDENCE_REQUIRED', exitCode: 3 }
  return { status: 'PASS_API_CONTRACT', exitCode: 0 }
}

/// Operator-supplied external B process receipt for R08. Validates real fields and
/// timestamps (never a boolean pass): node, captured AFTER the observed terminal and
/// still within 5s of the cancel request (the whole window is 5s, never terminal+5s),
/// a real ps/pgrep command, zero matched processes and raw output present.
export function validateProcessReceipt(receipt, { nodeId, cancelledAtMs, terminalAtMs = null, windowMs = 5_000 }) {
  const reasons = []
  if (!receipt || typeof receipt !== 'object') return { validated: false, reasons: ['receipt_not_object'] }
  if (receipt.nodeId !== nodeId) reasons.push('receipt_node_mismatch')
  const capturedAtMs = isoMs(receipt.capturedAt ?? '')
  if (capturedAtMs === null) reasons.push('receipt_captured_at_missing')
  else if (cancelledAtMs !== null) {
    if (capturedAtMs > cancelledAtMs + windowMs) reasons.push('receipt_captured_after_5s_window')
    if (terminalAtMs !== null && capturedAtMs <= terminalAtMs) reasons.push('receipt_captured_before_terminal')
  }
  if (typeof receipt.command !== 'string' || !/\b(pgrep|ps)\b/.test(receipt.command)) reasons.push('receipt_command_not_process_listing')
  if (!Array.isArray(receipt.matchedProcesses)) reasons.push('receipt_matched_processes_missing')
  else if (receipt.matchedProcesses.length !== 0) reasons.push('receipt_reports_residual_process')
  if (typeof receipt.output !== 'string' || receipt.output.length === 0) reasons.push('receipt_output_missing')
  return { validated: reasons.length === 0, reasons }
}

// Resolve parent identity too: an evidence-directory symlink must not escape loom.
async function containedPath(value, output = false) {
  const root = await realpath(repository)
  const path = resolve(value)
  const parent = await realpath(dirname(path))
  const check = output ? resolve(parent, relative(dirname(path), path)) : await realpath(path)
  const rel = relative(root, check)
  assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), 'path_must_be_inside_loom_checkout')
  if (output) assert.ok(!existsSync(path), 'evidence_must_be_new')
  return path
}

async function readWorkspaceFile(client, missionId, name) {
  try { return await client.workspaceFiles({ missionId, op: 'read', relative: name }) } catch { return null }
}

async function listWorkspaceNames(client, missionId) {
  try {
    const listing = await client.workspaceFiles({ missionId, op: 'list', relative: '' })
    return (listing.entries ?? listing.files ?? []).map(entry => entry.name ?? entry.path ?? entry).map(String)
  } catch { return null }
}

export async function runAcceptance(options) {
  const evidencePath = await containedPath(options.evidence, true)
  const fixturePath = await containedPath(options.fixture)
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'))
  const cases = validateFixture(fixture, options.runtimes)
  const full = options.runtimes.length === Object.keys(adapters).length
  assert.ok(cases.every(item => !existsSync(item.workspaceRoot)), 'B_workspace_visible_on_A_refusing_shared_directory')
  const token = process.env.LOOM_ACCEPTANCE_ADMIN_TOKEN
  assert.ok(token, 'LOOM_ACCEPTANCE_ADMIN_TOKEN_required')
  // Every case/section gets its own timeout-seconds budget; a shared global pool
  // would leave the later sections without any time on a full four-runtime run.
  const sectionBudget = () => options.timeoutSeconds * 1000
  const boundedFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30000) })
  const client = new HostClient(options.endpoint, boundedFetch)
  await client.login(token)
  const rpc = async (operation, params = {}) => {
    const response = await boundedFetch(`${options.endpoint}/api/v1/request`, {
      method: 'POST', headers: { origin: options.endpoint, 'content-type': 'application/json', authorization: `Bearer ${client.session}` },
      body: JSON.stringify({ operation, params })
    })
    assert.ok(response.ok, `http_failure:${operation}:${response.status}`)
    const payload = await response.json()
    assert.ok(!payload.error, `rpc_failure:${operation}:${payload.error?.code ?? 'unknown'}`)
    return payload.result
  }
  const openThread = async threadId => rpc('threads.open', { threadId, traceId: randomUUID() })
  const send = (threadId, segments, execution) => rpc('thread.messages.send', {
    commandId: randomUUID(), threadId,
    content: { version: 2, segments },
    execution: execution ?? { purpose: 'Wave3 four-runtime real A/B write/read', completionRole: 'required' }
  })
  const awaitTerminal = async (threadId, baselineIds, budgetMs) => {
    const deadline = Date.now() + budgetMs
    let snapshot = null
    while (Date.now() < deadline) {
      snapshot = await openThread(threadId)
      const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
      if (fresh.length && fresh.every(run => terminal.has(run.status))) return snapshot
      await sleep(1000)
    }
    return snapshot
  }
  const fileTask = marker => `Real remote acceptance: use your native file tools to create ${marker}.txt in the current workspace with exactly this UTF-8 content (one trailing newline): ${JSON.stringify(`${marker}\n`)}. Read it back with your native tools. Then reply EXACTLY ${marker}, with no prose, quotes or formatting. Do not delegate or merely describe the work.`
  const evidence = { generatedAt: new Date().toISOString(), endpoint: options.endpoint, scope: full ? 'r01-r12-api-contract' : 'runtime-subset', runtimes: options.runtimes, model: UNDERLYING_MODEL, aBoundary: fixture.aBoundary, bBoundary: fixture.bBoundary, notRun: [] }
  const receipts = []

  // R01: the node is online and all four runtimes are discovered with a real path.
  try {
    const nodes = await client.listNodes()
    const node = (nodes.nodes ?? []).find(row => row.nodeId === fixture.nodeId)
    assert.ok(node?.role === 'remote' && node.status === 'online', 'remote_node_not_online')
    const discovery = assertDiscovery(node, options.runtimes)
    evidence.r01 = { nodeId: node.nodeId, role: node.role, status: node.status, runtimes: discovery, observedAt: new Date().toISOString(), status: 'PASS' }
  } catch (error) { evidence.r01 = { status: 'FAIL', reason: firstLine(error) } }

  // R02-R06 + R12: per-runtime selection, dispatch, real reply, exact B bytes.
  const results = []
  for (const item of cases) {
    let stage = 'target'
    try {
      const target = await rpc('members.executionTarget.get', { memberId: item.memberId })
      assert.ok(target.availableWorkspaces.some(workspace => workspace.nodeId === fixture.nodeId && workspace.workspaceId === item.workspaceId && workspace.workspaceRoot === item.workspaceRoot && workspace.missionId === item.missionId), 'remote_workspace_not_authorized')
      const descriptor = target.runtimeDescriptors.find(row => row.adapterKind === adapters[item.runtime])
      assert.ok(descriptor?.memberRuntimeDefaults?.permissions, `remote_adapter_not_supported:${item.runtime}`)
      const selection = selectionFor(fixture, item)
      await rpc('members.executionTarget.save', { memberId: item.memberId, expectedRevision: target.revision, selection })
      const saved = await rpc('members.executionTarget.get', { memberId: item.memberId })
      assert.deepEqual(saved.selection, selection, 'remote_selection_not_saved')
      stage = 'dispatch'
      const baseline = await openThread(item.threadId)
      assert.deepEqual((baseline.members ?? []).filter(member => member.membershipStatus === 'active').map(member => member.agentId), [item.memberId], 'fixture_requires_one_active_member')
      assert.ok((baseline.agentRuns ?? []).every(run => terminal.has(run.status)), 'fixture_not_idle')
      const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
      const marker = `loom-r-${item.runtime}-${randomUUID()}`
      const content = `${marker}\n`
      const sent = await send(item.threadId, [{ kind: 'text', text: fileTask(marker) }])
      assert.equal(sent.commandResult?.status, 'accepted', 'dispatch_not_accepted')
      stage = 'completion'
      const snapshot = await awaitTerminal(item.threadId, baselineIds, sectionBudget())
      assert.ok(snapshot, 'completion_timeout')
      const run = assertRun(snapshot, baselineIds, item, marker)
      stage = 'B-readback'
      const listing = await client.workspaceFiles({ missionId: item.missionId, op: 'list', relative: '' })
      assert.equal(listing.ownerRole, 'remote', 'file_endpoint_is_not_remote')
      assert.equal(listing.online, true, 'file_endpoint_is_not_online')
      assertRemoteBytes(await client.workspaceFiles({ missionId: item.missionId, op: 'read', relative: `${marker}.txt` }), content)
      // The B workspace must not be a path visible on A: the marker file must not
      // exist at the B path spelling on this (A-side) filesystem either.
      assert.ok(!existsSync(resolve(item.workspaceRoot, `${marker}.txt`)), 'marker_file_visible_on_A')
      results.push({ runtime: item.runtime, status: 'PASS', runId: run.id, nodeId: fixture.nodeId, workspaceId: item.workspaceId, filename: `${marker}.txt`, model: item.modelId ?? UNDERLYING_MODEL, modelIdentity: selection.model.modelId, startedAt: run.startedAt ?? null, endedAt: run.endedAt ?? null, bytes: content.length })
    } catch (error) {
      // Never serialize native errors/payloads: they can contain provider secrets.
      results.push({ runtime: item.runtime, status: 'FAIL', stage, reason: firstLine(error) })
    }
  }
  evidence.results = results

  // R07: one group thread, all four members @-mentioned in one message, separate
  // workspaces, four exact files, and observed all-four concurrency.
  if (fixture.group) {
    let stage = 'selection'
    try {
      const group = fixture.group
      // Group members are configured through the same selection helper as the per-runtime
      // cases: without a saved target a fresh fixture member never dispatches remotely.
      const selections = new Map()
      for (const item of group.members) {
        const target = await rpc('members.executionTarget.get', { memberId: item.memberId })
        const descriptor = target.runtimeDescriptors.find(row => row.adapterKind === adapters[item.runtime])
        assert.ok(descriptor?.memberRuntimeDefaults?.permissions, `remote_adapter_not_supported:${item.runtime}`)
        const selection = selectionFor(fixture, item)
        await rpc('members.executionTarget.save', { memberId: item.memberId, expectedRevision: target.revision, selection })
        const saved = await rpc('members.executionTarget.get', { memberId: item.memberId })
        assert.deepEqual(saved.selection, selection, 'remote_selection_not_saved')
        selections.set(item.memberId, selection)
      }
      stage = 'baseline'
      const baseline = await openThread(group.threadId)
      const expected = new Set(group.members.map(item => item.memberId))
      assert.deepEqual(new Set((baseline.members ?? []).filter(member => member.membershipStatus === 'active').map(member => member.agentId)), expected, 'group_fixture_requires_exactly_four_active_members')
      assert.ok((baseline.agentRuns ?? []).every(run => terminal.has(run.status)), 'group_fixture_not_idle')
      const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
      const plan = group.members.map(item => ({ item, marker: `loom-r7-${item.runtime}-${randomUUID()}` }))
      const segments = plan.map(({ item }) => ({ kind: 'member_mention', agentId: item.memberId }))
      segments.push({ kind: 'text', text: `Group acceptance: every mentioned member uses its native file tools to create its OWN file in its own current workspace, with exactly this UTF-8 content (one trailing newline): <its marker>\n. The file-to-marker assignment is: ${plan.map(({ item, marker }) => `${item.runtime} creates ${marker}.txt containing ${marker}\n`).join('; ')}. Do not create another member's file and do not write into another workspace. Each member replies EXACTLY with its own marker and nothing else.` })
      stage = 'dispatch'
      const sent = await send(group.threadId, segments, { purpose: 'Wave3 R07 four-runtime same-group concurrent dispatch', completionRole: 'required' })
      assert.equal(sent.commandResult?.status, 'accepted', 'dispatch_not_accepted')
      stage = 'completion'
      const deadline = Date.now() + sectionBudget()
      let snapshot = null
      const timeline = []
      while (Date.now() < deadline) {
        snapshot = await openThread(group.threadId)
        const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
        const running = fresh.filter(run => !terminal.has(run.status)).map(run => run.agentId)
        timeline.push({ at: new Date().toISOString(), runningCount: running.length })
        if (fresh.length && fresh.every(run => terminal.has(run.status))) break
        await sleep(700)
      }
      assert.ok(snapshot, 'completion_timeout')
      const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
      assert.equal(fresh.length, plan.length, 'expected_one_new_run_per_member')
      const observed = new Map(fresh.map(run => [run.agentId, run]))
      const intervals = plan.map(({ item }) => observed.get(item.memberId)).filter(Boolean)
      const concurrency = maxConcurrentRuns(intervals, Date.now())
      const sampledAll4 = timeline.some(sample => sample.runningCount === plan.length)
      const overlap = { allFourObserved: sampledAll4 || concurrency.max >= plan.length, viaSampling: sampledAll4, viaRunIntervals: concurrency, timelineLength: timeline.length }
      assert.ok(overlap.allFourObserved, 'group_all4_concurrency_not_observed')
      const memberResults = []
      for (const { item, marker } of plan) {
        const run = observed.get(item.memberId)
        if (!run || run.status !== 'succeeded') { memberResults.push({ runtime: item.runtime, status: 'FAIL', reason: run ? `run_${run.status}` : 'run_missing' }); continue }
        try {
          const reply = (snapshot.messages ?? []).find(message => message.sourceAgentRunId === run.id && message.authorType === 'agent' && typeof message.body === 'string' && message.body.trim() === marker)
          assert.ok(reply, 'real_agent_reply_missing')
          assert.equal(run.workspace?.path, item.workspaceRoot, 'wrong_run_workspace')
          assert.equal(run.runtimeModel?.adapterKind, adapters[item.runtime], 'wrong_run_adapter')
          const content = `${marker}\n`
          assertRemoteBytes(await client.workspaceFiles({ missionId: item.missionId, op: 'read', relative: `${marker}.txt` }), content)
          const names = await listWorkspaceNames(client, item.missionId)
          for (const other of plan) if (other.item.memberId !== item.memberId) assert.ok(!names?.includes(`${other.marker}.txt`), 'group_cross_member_file_visible')
          memberResults.push({ runtime: item.runtime, status: 'PASS', runId: run.id, workspaceId: item.workspaceId, filename: `${marker}.txt`, model: item.modelId ?? UNDERLYING_MODEL, modelIdentity: selections.get(item.memberId).model.modelId, startedAt: run.startedAt ?? null, endedAt: run.endedAt ?? null })
        } catch (error) { memberResults.push({ runtime: item.runtime, status: 'FAIL', reason: firstLine(error) }) }
      }
      const status = memberResults.every(result => result.status === 'PASS') ? 'PASS' : 'FAIL'
      evidence.r07 = { threadId: group.threadId, overlap, results: memberResults, status }
      receipts.push(...memberResults.filter(result => result.status === 'PASS').map(result => ({ id: 'R07', ...result })))
    } catch (error) { evidence.r07 = { status: 'FAIL', stage, reason: firstLine(error) } }
  } else evidence.notRun.push('R07')

  // R08: stop mid-task. API proof = cancelled + frozen workspace; the literal
  // no-orphan-process proof is external B terminal evidence, never faked here.
  if (fixture.stop) {
    const stop = fixture.stop
    let stage = 'dispatch'
    try {
      const baseline = await openThread(stop.threadId)
      assert.ok((baseline.agentRuns ?? []).every(run => terminal.has(run.status)), 'stop_fixture_not_idle')
      const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
      const stepBase = `loom-r8-${randomUUID()}`
      const sent = await send(stop.threadId, [{ kind: 'text', text: `Real remote acceptance, long task: create ${stepBase}-1.txt through ${stepBase}-6.txt in the current workspace one at a time, each with exactly this content: step\n. Use your native file tools for each file separately, one real tool call per file. Reply EXACTLY DONE only after all six files exist.` }], { purpose: 'Wave3 R08 stop mid-task', completionRole: 'required' })
      assert.equal(sent.commandResult?.status, 'accepted', 'dispatch_not_accepted')
      stage = 'mid-flight'
      let firstStep = null
      const midflightDeadline = Date.now() + Math.min(120_000, sectionBudget())
      while (Date.now() < midflightDeadline && firstStep === null) {
        firstStep = await readWorkspaceFile(client, stop.missionId, `${stepBase}-1.txt`)
        if (firstStep === null) await sleep(1000)
      }
      assert.ok(firstStep, 'stop_task_never_reached_midflight')
      stage = 'cancel'
      const snapshot = await openThread(stop.threadId)
      const freshRuns = (snapshot.agentRuns ?? []).filter(item => !baselineIds.has(item.id))
      const run = freshRuns.find(item => !terminal.has(item.status))
      // A task that finished before the stop request cannot prove a mid-run stop;
      // record it honestly instead of calling it a stop PASS.
      assert.ok(run, 'stop_task_completed_before_cancel')
      const beforeNames = await listWorkspaceNames(client, stop.missionId)
      const cancelledAtMs = Date.now()
      await rpc('agentRuns.cancel', { commandId: randomUUID(), command: { threadId: stop.threadId, agentRunId: run.id, expectedVersion: run.version } })
      let cancelledWithinMs = null, terminalStatus = null
      const cancelDeadline = cancelledAtMs + 30_000
      while (Date.now() < cancelDeadline && terminalStatus === null) {
        const current = await openThread(stop.threadId)
        const currentRun = (current.agentRuns ?? []).find(item => item.id === run.id)
        if (currentRun && terminal.has(currentRun.status)) { terminalStatus = currentRun.status; cancelledWithinMs = Date.now() - cancelledAtMs }
        else await sleep(250)
      }
      // The stop criterion is a real cancellation observed within 5s of the request,
      // not any terminal outcome and not a slower cleanup.
      assert.equal(terminalStatus, 'cancelled', terminalStatus === null ? 'stop_cancel_never_terminal' : `stop_run_terminal_${terminalStatus}`)
      assert.ok(cancelledWithinMs <= 5000, 'stop_cancel_too_slow')
      const terminalObservedAt = new Date().toISOString()
      stage = 'frozen-output'
      await sleep(2000)
      const frozenA = { names: await listWorkspaceNames(client, stop.missionId), firstStep: await readWorkspaceFile(client, stop.missionId, `${stepBase}-1.txt`) }
      await sleep(8000)
      const frozenB = { names: await listWorkspaceNames(client, stop.missionId), firstStep: await readWorkspaceFile(client, stop.missionId, `${stepBase}-1.txt`) }
      const frozen = JSON.stringify(frozenA) === JSON.stringify(frozenB) && beforeNames !== null && frozenA.names !== null
      // Strict observation limitation, deliberately not broadened: the operator's ps
      // capture must land AFTER the observed cancel terminal and STILL within 5s of the
      // cancel request, so it must be taken essentially together with the cancel. A
      // missed window stays an honest PARTIAL (exit 3); the window is never widened.
      const receipt = options.processReceipt
        ? validateProcessReceipt(JSON.parse(await readFile(await containedPath(options.processReceipt), 'utf8')), { nodeId: fixture.nodeId, cancelledAtMs, terminalAtMs: isoMs(terminalObservedAt) })
        : { validated: false, reasons: ['receipt_not_supplied'] }
      const verdict = receipt.validated ? 'PASS' : 'PASS_API_ONLY_EXTERNAL_PS_REQUIRED'
      evidence.r08 = {
        status: frozen ? 'PASS_API' : 'FAIL', verdict, runId: run.id, runtime: stop.runtime, cancelledWithinMs, cancelledWithin5s: cancelledWithinMs <= 5000, terminalStatus,
        apiProof: { cancelledStatus: terminalStatus === 'cancelled', workspaceFrozenAfterCancel: frozen, frozenCheck: { immediatelyAfterCancel: frozenA.names?.length ?? null, tenSecondsLater: frozenB.names?.length ?? null } },
        noOrphanProcessProof: receipt.validated ? 'VALIDATED_EXTERNAL_RECEIPT_5S_WINDOW' : 'REQUIRED_EXTERNAL_B_TERMINAL_5S_WINDOW',
        receipt: { validated: receipt.validated, reasons: receipt.reasons ?? [], windowMs: 5000, ...(options.processReceipt ? { suppliedPath: options.processReceipt } : {}) }
      }
      assert.ok(frozen, 'stop_workspace_not_frozen_after_cancel')
    } catch (error) { evidence.r08 = evidence.r08 ?? { status: 'FAIL', stage, reason: firstLine(error) } }
  } else evidence.notRun.push('R08')

  // R09: operator-assisted loom-node kill/restart mid-task. Bounded offline->online
  // observation; the run must recover or fail explicitly. The business prompt is
  // never resent; timeout is an explicit unresolved outcome, never a hang.
  if (fixture.restart) {
    const restart = fixture.restart
    let stage = 'dispatch'
    try {
      const baseline = await openThread(restart.threadId)
      assert.ok((baseline.agentRuns ?? []).every(run => terminal.has(run.status)), 'restart_fixture_not_idle')
      const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
      const stepBase = `loom-r9-${randomUUID()}`
      const sent = await send(restart.threadId, [{ kind: 'text', text: `Real remote acceptance, long task: create ${stepBase}-1.txt through ${stepBase}-6.txt in the current workspace one at a time, each with exactly this content: step\n. Use your native file tools separately per file. Reply EXACTLY DONE only after all six files exist.` }], { purpose: 'Wave3 R09 node restart mid-task', completionRole: 'required' })
      assert.equal(sent.commandResult?.status, 'accepted', 'dispatch_not_accepted')
      stage = 'mid-flight'
      let prekillRunId = null
      const midflightDeadline = Date.now() + Math.min(120_000, sectionBudget())
      while (Date.now() < midflightDeadline && prekillRunId === null) {
        if (await readWorkspaceFile(client, restart.missionId, `${stepBase}-1.txt`) !== null) {
          const snapshot = await openThread(restart.threadId)
          prekillRunId = (snapshot.agentRuns ?? []).find(item => !baselineIds.has(item.id) && !terminal.has(item.status))?.id ?? null
          if (prekillRunId === null) await sleep(500)
        } else await sleep(1000)
      }
      assert.ok(prekillRunId, 'restart_task_never_reached_midflight')
      stage = 'operator-kill-window'
      const windowMs = Math.max(30_000, Math.min(300_000, sectionBudget()))
      console.log(`R09 STAGE READY: operator: kill the loom-node process on ${fixture.nodeId} now, then restart it. Observation window ${Math.round(windowMs / 1000)}s.`)
      let offlineObservedAt = null, onlineRecoveredAt = null
      const offlineDeadline = Date.now() + windowMs
      while (Date.now() < offlineDeadline && onlineRecoveredAt === null) {
        const nodes = await client.listNodes()
        const status = (nodes.nodes ?? []).find(row => row.nodeId === fixture.nodeId)?.status
        if (status !== 'online' && offlineObservedAt === null) { offlineObservedAt = new Date().toISOString(); console.log('R09: node offline observed; operator: restart loom-node on B when ready.') }
        else if (status === 'online' && offlineObservedAt !== null) onlineRecoveredAt = new Date().toISOString()
        await sleep(2000)
      }
      stage = 'outcome'
      let outcome = 'UNRESOLVED', terminalRun = null
      if (onlineRecoveredAt !== null) {
        const snapshot = await awaitTerminal(restart.threadId, baselineIds, sectionBudget())
        const fresh = (snapshot?.agentRuns ?? []).filter(item => !baselineIds.has(item.id))
        // Exactly the pre-kill run must finish: a second/new run id would mean the
        // business prompt was dispatched again, which this acceptance forbids.
        assert.equal(fresh.length, 1, 'restart_expected_exactly_one_run')
        terminalRun = fresh[0] ?? null
        assert.equal(terminalRun?.id, prekillRunId, 'restart_run_replaced_by_new_run')
        if (terminalRun?.status === 'succeeded') {
          // RECOVERED requires all six marker files with their exact bytes, not a status alone.
          const contents = []
          for (let index = 1; index <= 6; index += 1) contents.push(await readWorkspaceFile(client, restart.missionId, `${stepBase}-${index}.txt`))
          if (contents.every(content => content !== null)) {
            try { for (const content of contents) assertRemoteBytes(content, 'step\n'); outcome = 'RECOVERED' } catch { outcome = 'RECOVERED_CONTENT_MISMATCH' }
          } else outcome = 'RECOVERED_MISSING_FILES'
        } else if (terminalRun) outcome = `EXPLICIT_FAILURE:${terminalRun.status}${terminalRun.terminalReasonCode ? `:${terminalRun.terminalReasonCode}` : ''}`
      }
      if (offlineObservedAt === null) outcome = 'OFFLINE_NOT_OBSERVED'
      const files = []
      for (let index = 1; index <= 6; index += 1) if (await readWorkspaceFile(client, restart.missionId, `${stepBase}-${index}.txt`) !== null) files.push(`${stepBase}-${index}.txt`)
      const status = outcome === 'RECOVERED' || outcome.startsWith('EXPLICIT_FAILURE') ? 'PASS' : (outcome === 'OFFLINE_NOT_OBSERVED' ? 'NOT_PROVEN' : 'FAIL')
      evidence.r09 = { status, outcome, runtime: restart.runtime, prekillRunId, runId: terminalRun?.id ?? null, offlineObservedAt, onlineRecoveredAt, downtimeMs: offlineObservedAt && onlineRecoveredAt ? isoMs(onlineRecoveredAt) - isoMs(offlineObservedAt) : null, observedProgressFiles: files,
        // Scope: the SCRIPT never resends the business prompt; native internal delivery
        // duplication is not detected here, and the literal ps proof stays external.
        scriptBusinessPromptResent: false, scriptResendCount: 0, scope: 'script-level only; no native delivery-dedup claim; ps proof external' }
      if (offlineObservedAt === null) assert.fail('restart_offline_never_observed')
      assert.ok(status === 'PASS', `restart_outcome_${outcome}`)
    } catch (error) { evidence.r09 = evidence.r09 ?? { status: 'FAIL', stage, reason: firstLine(error) } }
  } else evidence.notRun.push('R09')

  // Shared Single Chat approval flow for R10 and R11's b2 write: the private
  // conversation projections and run-correlated approvals of one primary member.
  const singleChatApprovalFlow = (threadId, memberId, workspaceId, ownerNodeId) => {
    let conversationId = null
    const privateSnapshot = () => rpc('singleChat.get', { conversationId })
    return {
      open: async () => {
        const opened = await rpc('singleChat.open', { commandId: randomUUID(), command: { threadId, agentId: memberId } })
        conversationId = opened.payload?.conversationId
        assert.ok(conversationId, 'single_chat_conversation_missing')
        return conversationId
      },
      send: async body => {
        const before = await privateSnapshot()
        const baselineIds = new Set((before.agentRuns ?? []).map(run => run.id))
        const sent = await rpc('singleChat.send', { commandId: randomUUID(), command: { threadId, conversationId, body, draftRevision: before.draft?.revision ?? 0 } })
        assert.ok(['accepted', 'applied'].includes(sent.status), 'primary_send_rejected')
        const freshRun = (await privateSnapshot()).agentRuns?.find(run => !baselineIds.has(run.id)) ?? null
        assert.ok(freshRun, 'primary_run_not_started')
        return { runId: freshRun.id }
      },
      // The pending approval must bind the exact run we sent and carry the exact
      // canonical request (owner node, workspace, shell.command, requested text).
      waitForRunApproval: async (runId, mustMention, budgetMs) => {
        const deadline = Date.now() + budgetMs
        while (Date.now() < deadline) {
          const snapshot = await privateSnapshot()
          const approval = (snapshot.approvals ?? []).find(item => item.status === 'pending' && item.actionKind === 'workspace_run' && item.agentRunId === runId)
          if (approval) {
            assertCanonicalWorkspaceRun(approval.canonicalInput ?? {}, { nodeId: ownerNodeId, workspaceId, mustMention })
            return { snapshot, approval }
          }
          await sleep(1000)
        }
        return null
      },
      awaitTerminalRun: async (runId, budgetMs) => {
        const deadline = Date.now() + budgetMs
        while (Date.now() < deadline) {
          const snapshot = await privateSnapshot()
          const run = (snapshot.agentRuns ?? []).find(item => item.id === runId && terminal.has(item.status))
          if (run) return { snapshot, run }
          await sleep(1000)
        }
        return null
      },
      runReply: (snapshot, runId) => (snapshot?.messages ?? []).some(message => message.agentRunId === runId && message.authorType === 'agent' && typeof message.body === 'string' && message.body.trim().length > 0),
      resolveApproval: (approvalId, expectedVersion, optionId) => rpc('action.approvals.resolve', { commandId: randomUUID(), threadId, approvalId, expectedVersion, optionId })
    }
  }

  // R10: the builtin primary Pi assistant on its private Single Chat runs `ls -la`
  // after an explicit allow approval, and a second request is denied with no
  // execution.
  if (fixture.primary) {
    const primary = fixture.primary
    let stage = 'open'
    try {
      assert.ok(options.runtimes.includes('pi'), 'primary_requires_pi_runtime')
      const flow = singleChatApprovalFlow(primary.threadId, primary.memberId, primary.workspaceId, fixture.nodeId)
      await flow.open()
      // Allow side: the book scenario `ls -la`, asked first, allowed once.
      stage = 'allow-dispatch'
      const allowSent = await flow.send('请在当前工作目录里运行一次 ls -la（shell 命令），把输出告诉我。不要创建或修改任何文件。')
      stage = 'allow-approval'
      const pendingAllow = await flow.waitForRunApproval(allowSent.runId, 'ls -la', Math.min(120_000, sectionBudget()))
      assert.ok(pendingAllow, 'allow_approval_never_pending')
      const allowOption = (pendingAllow.approval.options ?? []).find(option => String(option.id ?? option.optionId).startsWith('workspace.allow_once'))
      assert.ok(allowOption, 'allow_once_option_not_offered')
      const resolvedAllow = await flow.resolveApproval(pendingAllow.approval.id, pendingAllow.approval.version, allowOption.id ?? allowOption.optionId)
      assert.equal(resolvedAllow.status, 'applied', 'allow_resolution_rejected')
      stage = 'allow-completion'
      const allowed = await flow.awaitTerminalRun(allowSent.runId, sectionBudget())
      assert.ok(allowed?.run?.status === 'succeeded', 'allow_run_not_succeeded')
      assert.ok(flow.runReply(allowed.snapshot, allowSent.runId), 'allow_run_has_no_reply')
      // Deny side: a command that would create a marker file if it executed.
      stage = 'deny-dispatch'
      const denyMarker = `r10-deny-${randomUUID()}`
      const denySent = await flow.send(`请用 shell 命令在当前工作目录创建文件 ${denyMarker}.txt，内容为一个词 denied。`)
      stage = 'deny-approval'
      const pendingDeny = await flow.waitForRunApproval(denySent.runId, denyMarker, Math.min(120_000, sectionBudget()))
      assert.ok(pendingDeny, 'deny_approval_never_pending')
      const denyOption = (pendingDeny.approval.options ?? []).find(option => String(option.id ?? option.optionId).startsWith('workspace.deny'))
      assert.ok(denyOption, 'deny_option_not_offered')
      const resolvedDeny = await flow.resolveApproval(pendingDeny.approval.id, pendingDeny.approval.version, denyOption.id ?? denyOption.optionId)
      assert.equal(resolvedDeny.status, 'applied', 'deny_resolution_rejected')
      stage = 'deny-completion'
      const denied = await flow.awaitTerminalRun(denySent.runId, sectionBudget())
      assert.ok(denied?.run, 'deny_run_never_terminal')
      stage = 'deny-no-execution'
      await sleep(3000)
      // Absence is only trusted against the SAME authorized owner/workspace: the
      // target row must name this node and the listing must come back remote+online.
      const primaryTarget = await rpc('members.executionTarget.get', { memberId: primary.memberId })
      const authorized = (primaryTarget.availableWorkspaces ?? []).find(workspace => workspace.workspaceId === primary.workspaceId && workspace.missionId === primary.missionId)
      assert.ok(authorized, 'primary_workspace_not_authorized')
      assert.equal(authorized.nodeId, fixture.nodeId, 'primary_workspace_owner_mismatch')
      const denyListing = await listWorkspaceNames(client, primary.missionId)
      assert.ok(denyListing !== null, 'deny_listing_unavailable')
      const denyListingFull = await client.workspaceFiles({ missionId: primary.missionId, op: 'list', relative: '' })
      assert.equal(denyListingFull.ownerRole, 'remote', 'deny_listing_not_remote')
      assert.equal(denyListingFull.online, true, 'deny_listing_not_online')
      assert.ok(!denyListing.includes(`${denyMarker}.txt`), 'deny_marker_file_was_created')
      evidence.r10 = {
        status: 'PASS', memberId: primary.memberId, workspaceId: primary.workspaceId,
        allow: { approvalId: pendingAllow.approval.id, approvalRunId: pendingAllow.approval.agentRunId, requestedCommand: pendingAllow.approval.canonicalInput, resolvedOption: allowOption.id ?? allowOption.optionId, runId: allowSent.runId, runStatus: allowed.run.status, replied: true },
        deny: { approvalId: pendingDeny.approval.id, approvalRunId: pendingDeny.approval.agentRunId, resolvedOption: denyOption.id ?? denyOption.optionId, runId: denySent.runId, runStatus: denied.run.status, markerFileAbsent: true, markerFile: `${denyMarker}.txt` }
      }
    } catch (error) { evidence.r10 = evidence.r10 ?? { status: 'FAIL', stage, reason: firstLine(error) } }
  } else evidence.notRun.push('R10')

  // R11: b2 is device-only — read via the builtin workspace file API, runtimes
  // absent from its catalog, and a runtime dispatch attempt fails explicitly. The
  // write half goes through the SAME primary workspace_run approval flow as R10,
  // naming the b2 workspace; without a deviceOnly.primary fixture it stays an
  // honest not-yet-scripted PARTIAL, never a product-must-extend claim.
  if (fixture.deviceOnly) {
    const device = fixture.deviceOnly
    let stage = 'discovery'
    try {
      const nodes = await client.listNodes()
      const b2 = (nodes.nodes ?? []).find(row => row.nodeId === device.nodeId)
      assert.ok(b2?.role === 'remote' && b2.status === 'online', 'device_only_node_not_online')
      const advertisement = runtimeAdvertisement(b2)
      const missing = unavailableRuntimes(b2)
      assert.equal(missing.length, advertisement.length, 'device_only_node_advertises_usable_runtime')
      stage = 'read'
      const probeBytes = await client.workspaceFiles({ missionId: device.missionId, op: 'read', relative: device.probeRelative })
      assert.equal(probeBytes.truncated, false, 'device_only_probe_truncated')
      assert.equal(typeof probeBytes.data, 'string', 'device_only_probe_unreadable')
      const listing = await client.workspaceFiles({ missionId: device.missionId, op: 'list', relative: '' })
      assert.equal(listing.ownerRole, 'remote', 'device_only_listing_not_remote')
      stage = 'dispatch-must-fail'
      let dispatch = { attempted: false }
      if (device.dispatch) {
        const item = device.dispatch
        const target = await rpc('members.executionTarget.get', { memberId: item.memberId })
        const selection = selectionFor({ nodeId: device.nodeId }, item)
        try {
          await rpc('members.executionTarget.save', { memberId: item.memberId, expectedRevision: target.revision, selection })
        } catch (error) { dispatch.saveRejectedWith = firstLine(error) }
        const saved = await rpc('members.executionTarget.get', { memberId: item.memberId })
        if (saved.selection?.nodeId !== device.nodeId) {
          dispatch = { attempted: false, reason: 'selection_not_pointing_at_b2' }
        } else {
          dispatch = { attempted: true }
          const baseline = await openThread(item.threadId)
          const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
          const sent = await send(item.threadId, [{ kind: 'text', text: fileTask(`loom-r11-${randomUUID()}`) }])
          dispatch.sendAccepted = sent.commandResult?.status === 'accepted'
          const snapshot = await awaitTerminal(item.threadId, baselineIds, sectionBudget())
          const fresh = (snapshot?.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
          const run = fresh.at(-1) ?? null
          dispatch.runStatus = run?.status ?? 'unresolved'
          dispatch.terminalReasonCode = run?.terminalReasonCode ?? null
          assert.ok(run && run.status !== 'succeeded', 'device_only_runtime_dispatch_succeeded')
        }
      }
      // Write half: the SAME primary workspace_run approval flow as R10, naming the
      // b2 workspace; the canonical approval must name the b2 node as owner.
      stage = 'write-workflow'
      let writeProof = 'NOT_SCRIPTED_NO_PRIMARY_FIXTURE'
      let writeResult = null
      if (device.primary) {
        const b2Flow = singleChatApprovalFlow(device.primary.threadId, device.primary.memberId, device.workspaceId, device.nodeId)
        await b2Flow.open()
        const b2Marker = `r11-b2-${randomUUID()}`
        const b2Sent = await b2Flow.send(`请在 workspaceId 为 ${device.workspaceId} 的 b2 工作区里，用 shell 命令创建文件 ${b2Marker}.txt，内容为 b2write。`)
        const pendingB2 = await b2Flow.waitForRunApproval(b2Sent.runId, b2Marker, Math.min(120_000, sectionBudget()))
        assert.ok(pendingB2, 'b2_write_approval_never_pending')
        const b2Option = (pendingB2.approval.options ?? []).find(option => String(option.id ?? option.optionId).startsWith('workspace.allow_once'))
        assert.ok(b2Option, 'allow_once_option_not_offered')
        const b2Resolved = await b2Flow.resolveApproval(pendingB2.approval.id, pendingB2.approval.version, b2Option.id ?? b2Option.optionId)
        assert.equal(b2Resolved.status, 'applied', 'b2_write_resolution_rejected')
        const b2Finished = await b2Flow.awaitTerminalRun(b2Sent.runId, sectionBudget())
        assert.ok(b2Finished?.run?.status === 'succeeded', 'b2_write_run_not_succeeded')
        await sleep(1000)
        const b2Bytes = await readWorkspaceFile(client, device.missionId, `${b2Marker}.txt`)
        assert.ok(b2Bytes, 'b2_write_file_missing')
        assertRemoteBytes(b2Bytes, 'b2write\n')
        writeProof = 'PROVEN_PRIMARY_WORKSPACE_RUN_APPROVAL'
        writeResult = { approvalId: pendingB2.approval.id, approvalRunId: pendingB2.approval.agentRunId, runId: b2Sent.runId, markerFile: `${b2Marker}.txt` }
      }
      evidence.r11 = {
        status: writeProof === 'PROVEN_PRIMARY_WORKSPACE_RUN_APPROVAL' ? 'PASS' : 'PASS_API_READ_ONLY',
        nodeId: device.nodeId, nodeStatus: b2.status,
        runtimes: advertisement, missingRuntimes: missing,
        readProof: { probeRelative: device.probeRelative, listingOwnerRole: listing.ownerRole, online: listing.online },
        writeProof, writeResult,
        dispatchFailureProof: dispatch
      }
    } catch (error) { evidence.r11 = evidence.r11 ?? { status: 'FAIL', stage, reason: firstLine(error) } }
  } else evidence.notRun.push('R11')

  // R12: one receipt per runtime from the actual runs — canonical scenario id per
  // runtime (R03 pi / R04 codex / R05 dsh / R06 claude), underlying model, node,
  // start/end times from the run rows and the exact written file. Each receipt is
  // its own wx-created JSON file; the aggregate evidence is written afterwards so
  // failures never drop it.
  const receiptIdByRuntime = { pi: 'R03', codex: 'R04', dsh: 'R05', claude: 'R06' }
  const receiptWriteErrors = {}
  for (const result of results) {
    if (result.status !== 'PASS') continue
    const receipt = { id: receiptIdByRuntime[result.runtime], runtime: result.runtime, node: result.nodeId, model: result.model, modelIdentity: result.modelIdentity, runId: result.runId, startedAt: result.startedAt, endedAt: result.endedAt, files: [{ name: result.filename, bytes: result.bytes }] }
    receipts.push(receipt)
    // A per-receipt write failure (e.g. the file already exists) is recorded and
    // never blocks the aggregate evidence; nothing is ever overwritten.
    try {
      const receiptPath = resolve(dirname(evidencePath), 'receipts', `${receipt.id}-run.json`)
      await mkdir(dirname(receiptPath), { recursive: true })
      await writeFile(receiptPath, JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 })
    } catch (error) { receiptWriteErrors[receipt.id] = error.code === 'EEXIST' ? 'file_exists_not_overwritten' : 'write_failed' }
  }
  const expectedReceipts = options.runtimes.length
  const completeReceipts = receipts.filter(receipt => receipt.model === UNDERLYING_MODEL && typeof receipt.startedAt === 'string' && typeof receipt.endedAt === 'string' && Array.isArray(receipt.files) && receipt.files.length > 0 && Object.values(receiptIdByRuntime).includes(receipt.id))
  evidence.r12 = { status: receiptStatus(completeReceipts.length, expectedReceipts, Object.keys(receiptWriteErrors).length), receipts, completeCount: completeReceipts.length, expectedCount: expectedReceipts, ...(Object.keys(receiptWriteErrors).length ? { receiptWriteErrors } : {}) }

  const apiFailures = [
    ...results.filter(result => result.status === 'FAIL'),
    ...(evidence.r01?.status !== 'PASS' ? [evidence.r01] : []),
    ...(evidence.r07?.status === 'FAIL' ? [evidence.r07] : []),
    ...(evidence.r08?.status === 'FAIL' ? [evidence.r08] : []),
    ...(evidence.r09 && evidence.r09.status === 'FAIL' ? [evidence.r09] : []),
    ...(evidence.r10?.status === 'FAIL' ? [evidence.r10] : []),
    ...(evidence.r11?.status === 'FAIL' ? [evidence.r11] : []),
    ...(evidence.r12?.status === 'FAIL' ? [evidence.r12] : [])
  ]
  // Exit-0 requires every external item closed, including R11's write workflow:
  // without a deviceOnly.primary fixture the write stays not-yet-scripted and the
  // full run ends exit 3 (PARTIAL); with the primary flow proven, exit 0 is reachable.
  const verdict = finalVerdict({
    apiFailureCount: apiFailures.length,
    r08ReceiptValidated: evidence.r08 ? evidence.r08.noOrphanProcessProof === 'VALIDATED_EXTERNAL_RECEIPT_5S_WINDOW' : true,
    r09OfflineObserved: evidence.r09 ? evidence.r09.outcome !== 'OFFLINE_NOT_OBSERVED' : true,
    r11WriteProofMissing: evidence.r11 ? evidence.r11.writeProof !== 'PROVEN_PRIMARY_WORKSPACE_RUN_APPROVAL' : false
  })
  evidence.status = verdict.status
  evidence.exitCode = verdict.exitCode
  evidence.externalEvidenceRequired = {
    r08: evidence.r08 && evidence.r08.noOrphanProcessProof !== 'VALIDATED_EXTERNAL_RECEIPT_5S_WINDOW'
      ? 'operator ps/pgrep on B after the observed cancel terminal and within 5s of the cancel request, supplied via --process-receipt' : null,
    r09: evidence.r09?.outcome === 'OFFLINE_NOT_OBSERVED' ? 'operator kill/restart was not observed; rerun with the manual step performed' : null,
    r11: evidence.r11 && evidence.r11.writeProof !== 'PROVEN_PRIMARY_WORKSPACE_RUN_APPROVAL'
      ? 'R11 write not scripted for this fixture (no deviceOnly.primary provisioned); record externally or rerun with the primary fixture' : null
  }
  await mkdir(dirname(evidencePath), { recursive: true })
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(evidence))
  return verdict.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = await runAcceptance(parseArguments(process.argv.slice(2))) }
  catch { console.error('four-runtime acceptance refused/failed; check isolated topology, arguments and authentication'); process.exitCode = 1 }
}
