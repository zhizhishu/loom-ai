#!/usr/bin/env node
// Runs against a supervisor-provisioned isolated A/B topology, never starts services.
// LOOM_ACCEPTANCE_ADMIN_TOKEN is read only from the environment.
// node scripts/acceptance/wave3/r-four-runtimes.mjs --endpoint http://A:PORT \
//   --fixture <loom-contained JSON> --evidence <loom-contained JSON> \
//   [--runtimes codex,claude,pi,dsh] [--timeout-seconds 600]
// Fixture: {aBoundary,bBoundary,nodeId,cases:[{runtime,memberId,threadId,missionId,
// workspaceId,workspaceRoot,modelId?,modelOptions?}]}. Each case needs an idle,
// started mission with ONLY that member. B credentials/catalog are provisioned.
// This intentionally changes the isolated members' remote selections; no daily instance.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HostClient } from '../../lib/accept-cross-device-node.mjs'

const repository = resolve(import.meta.dirname, '../../..')
export const adapters = Object.freeze({ codex: 'codex-cli', claude: 'claude-code-cli', pi: 'pi', dsh: 'deepseek-harness' })
const terminal = new Set(['succeeded', 'failed', 'cancelled'])
const sleep = ms => new Promise(done => setTimeout(done, ms))

export function parseArguments(argv) {
  const values = {}
  const allowed = new Set(['endpoint', 'fixture', 'evidence', 'runtimes', 'timeout-seconds'])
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
  return { endpoint: url.origin, fixture: values.fixture, evidence: values.evidence, runtimes, timeoutSeconds }
}

export function validateFixture(fixture, runtimes) {
  assert.ok(fixture && typeof fixture.aBoundary === 'string' && fixture.aBoundary && typeof fixture.bBoundary === 'string' && fixture.bBoundary && fixture.aBoundary !== fixture.bBoundary, 'distinct_AB_boundaries_required')
  assert.ok(typeof fixture.nodeId === 'string' && fixture.nodeId, 'node_required')
  assert.ok(Array.isArray(fixture.cases), 'cases_required')
  const cases = runtimes.map(runtime => {
    const matches = fixture.cases.filter(item => item.runtime === runtime)
    assert.equal(matches.length, 1, `case_required:${runtime}`)
    const item = matches[0]
    for (const key of ['memberId', 'threadId', 'missionId', 'workspaceId', 'workspaceRoot']) assert.ok(typeof item[key] === 'string' && item[key], `case_field_required:${key}`)
    assert.ok(isAbsolute(item.workspaceRoot), 'run_on_A_with_absolute_B_workspace_spelling')
    if (item.modelId !== undefined) assert.ok(item.modelId === 'deepseek-v4.1-flash', 'wrong_model')
    return item
  })
  for (const key of ['memberId', 'threadId', 'missionId', 'workspaceId']) assert.equal(new Set(cases.map(item => item[key])).size, cases.length, `isolated_cases_required:${key}`)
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
  const requestedModel = item.modelId ?? 'deepseek-v4.1-flash'
  assert.ok(requestedModel === 'deepseek-v4.1-flash', 'wrong_model')
  assert.ok(run.runtimeModel?.modelId === requestedModel, 'wrong_run_model')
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

export async function runAcceptance(options) {
  const evidencePath = await containedPath(options.evidence, true)
  const fixturePath = await containedPath(options.fixture)
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'))
  const cases = validateFixture(fixture, options.runtimes)
  assert.ok(cases.every(item => !existsSync(item.workspaceRoot)), 'B_workspace_visible_on_A_refusing_shared_directory')
  const token = process.env.LOOM_ACCEPTANCE_ADMIN_TOKEN
  assert.ok(token, 'LOOM_ACCEPTANCE_ADMIN_TOKEN_required')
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
  const node = (await client.listNodes()).nodes?.find(row => row.nodeId === fixture.nodeId)
  assert.ok(node?.role === 'remote' && node.status === 'online', 'remote_node_not_online')
  const results = []
  for (const item of cases) {
    let stage = 'target'
    try {
      const target = await rpc('members.executionTarget.get', { memberId: item.memberId })
      assert.ok(target.availableWorkspaces.some(workspace => workspace.nodeId === fixture.nodeId && workspace.workspaceId === item.workspaceId && workspace.workspaceRoot === item.workspaceRoot && workspace.missionId === item.missionId), 'remote_workspace_not_authorized')
      const descriptor = target.runtimeDescriptors.find(row => row.adapterKind === adapters[item.runtime])
      assert.ok(descriptor?.memberRuntimeDefaults?.permissions, `remote_adapter_not_supported:${item.runtime}`)
      const selection = {
        nodeId: fixture.nodeId, workspaceId: item.workspaceId, workspaceRoot: item.workspaceRoot,
        adapterKind: adapters[item.runtime],
        model: { mode: 'explicit', modelId: item.modelId ?? 'deepseek-v4.1-flash', options: item.modelOptions ?? {} },
        permissions: {
          ...descriptor.memberRuntimeDefaults.permissions,
          values: item.runtime === 'pi' ? { loom_file_access: 'workspace_read_write' }
            : item.runtime === 'claude' ? { permission_mode: 'bypassPermissions' }
              : { sandbox_mode: 'workspace-write', approval_policy: 'never' }
        }
      }
      await rpc('members.executionTarget.save', { memberId: item.memberId, expectedRevision: target.revision, selection })
      const saved = await rpc('members.executionTarget.get', { memberId: item.memberId })
      assert.deepEqual(saved.selection, selection, 'remote_selection_not_saved')
      stage = 'dispatch'
      const baseline = await rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
      assert.deepEqual((baseline.members ?? []).filter(member => member.membershipStatus === 'active').map(member => member.agentId), [item.memberId], 'fixture_requires_one_active_member')
      assert.ok((baseline.agentRuns ?? []).every(run => terminal.has(run.status)), 'fixture_not_idle')
      const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
      const marker = `loom-r-${item.runtime}-${randomUUID()}`
      const filename = `${marker}.txt`
      const content = `${marker}\n`
      const sent = await rpc('thread.messages.send', {
        commandId: randomUUID(), threadId: item.threadId,
        content: { version: 2, segments: [{ kind: 'text', text: `Real remote acceptance: use your native file tools to create ${filename} in the current workspace with exactly this UTF-8 content (one trailing newline): ${JSON.stringify(content)}. Read it back with your native tools. Then reply EXACTLY ${marker}, with no prose, quotes or formatting. Do not delegate or merely describe the work.` }] },
        execution: { purpose: 'Wave3 four-runtime real A/B write/read', completionRole: 'required' }
      })
      assert.equal(sent.commandResult?.status, 'accepted', 'dispatch_not_accepted')
      stage = 'completion'
      const deadline = Date.now() + options.timeoutSeconds * 1000
      let snapshot
      while (Date.now() < deadline) {
        snapshot = await rpc('threads.open', { threadId: item.threadId, traceId: randomUUID() })
        const fresh = (snapshot.agentRuns ?? []).filter(run => !baselineIds.has(run.id))
        if (fresh.length && fresh.every(run => terminal.has(run.status))) break
        await sleep(1000)
      }
      assert.ok(snapshot, 'completion_timeout')
      const run = assertRun(snapshot, baselineIds, item, marker)
      stage = 'B-readback'
      const listing = await client.workspaceFiles({ missionId: item.missionId, op: 'list', relative: '' })
      assert.equal(listing.ownerRole, 'remote', 'file_endpoint_is_not_remote')
      assert.equal(listing.online, true, 'file_endpoint_is_not_online')
      assertRemoteBytes(await client.workspaceFiles({ missionId: item.missionId, op: 'read', relative: filename }), content)
      results.push({ runtime: item.runtime, status: 'PASS', runId: run.id, nodeId: fixture.nodeId, workspaceId: item.workspaceId, filename })
    } catch (error) {
      // Never serialize native errors/payloads: they can contain provider secrets.
      results.push({ runtime: item.runtime, status: 'FAIL', stage, reason: error.code === 'ERR_ASSERTION' ? String(error.message).split('\n')[0].slice(0, 180) : 'request_failed_or_outcome_unconfirmed' })
    }
  }
  const evidence = { status: results.every(result => result.status === 'PASS') ? 'PASS' : 'FAIL', scope: 'native-write-read-reply-only', runtimes: options.runtimes, model: 'deepseek-v4.1-flash', aBoundary: fixture.aBoundary, bBoundary: fixture.bBoundary, results,
    notRun: ['cancel', 'disconnect-reconnect', 'exact-native-resume'] }
  await mkdir(dirname(evidencePath), { recursive: true })
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(evidence))
  return evidence.status === 'PASS' ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = await runAcceptance(parseArguments(process.argv.slice(2))) }
  catch { console.error('four-runtime acceptance refused/failed; check isolated topology, arguments and authentication'); process.exitCode = 1 }
}
