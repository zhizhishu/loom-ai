// LOOM V2 — managed `loom_loom` workflow bridge contract (pure helper + injected child runtime).
//
// Run (Root, from loom/): node --test --test-force-exit --test-timeout=120000 scripts/loom-v2-workflow-tool.test.mjs
//
// What this proves (no network, no model, no real CLI process, no user data):
//   1  the operation table is exactly the managed operation set (ten LOOM business operations, one
//      bounded read-only child, the three workspace RPC operations and one group send), and argv is
//      fixed words taken from that table — never model text, never a shell, never `--input-file`;
//   2  the tool parameters are closed: `operation` plus an `input` object whose keys follow the existing
//      Core schemas; Run/bot/Mission/creator/command identity is refused before any child starts;
//   3  a call only plans when the live grant is bound to this Run, still grants the tool, and has not
//      expired — an old policy, a re-bound Host or an expired grant refuses;
//   4  the request id is deterministic over (Run, epoch, operation, toolCallId) and is set as a
//      per-child environment value, so two concurrent calls cannot cross request ids;
//   5  the trusted CLI path is absolute, regular and non-script; relative and `.cmd` paths are refused
//      with no PATH fallback;
//   6  a child that times out, dies, or answers unreadably is reported as indeterminate — never retried
//      with a fresh id and never turned into a fabricated success.
//
// The Rust side asserts the same name/operation set from the embedded sources
// (`crates/loom-core/src/pi.rs`, `mod managed_workflow_source_tests`).

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import managedHost from '../crates/loom-core/src/pi/managed-host.ts'

import {
  ATTACHMENT_OUTPUT_DIR_ENV,
  AUTHORITY_INPUT_KEYS,
  CLI_ENV,
  DISCOVERY_OPERATIONS,
  applyReadbackForCall,
  awaitWorkspaceRun,
  ENVELOPE_VERSION,
  EXIT_CODES,
  FILE_GRANT_SCHEMA,
  LOOM_TOOL_NAME,
  MATERIALIZED_PREFIX,
  MATERIALIZE_OPERATION,
  MAX_MATERIALIZED_BYTES,
  MAX_STDIN_BYTES,
  MAX_WRITE_BYTES,
  REQUEST_ID_ENV,
  RUN_TMP_ENV,
  SUBAGENT_OPERATION,
  SUBAGENT_TIMEOUT_MS,
  WORKSPACE_PROVIDER_KEYS,
  deriveRequestId,
  evidencePathProblem,
  invocationTimeoutMs,
  loomOperations,
  loomToolDescription,
  loomToolParameters as nativeToolParameters,
  materializeReadBack,
  materializedExtension,
  operationCommand,
  operationInputKeys,
  parseEnvelope,
  planInvocation,
  piToolResult,
  publishedCommand,
  readPayload,
  readWorkflowContracts,
  resolveTrustedCli,
  runInvocation,
  validateLoomParams as validateNativeParams,
  workflowContracts,
  workspacePathProblem,
  workspaceWriteDataProblem,
  attachmentFilesProblem,
} from '../crates/loom-core/src/pi/managed-workflow-tool.ts'

const CORE_CONTRACT = JSON.parse(readFileSync(new URL('./fixtures/pi-workflow/core-input-contract.json', import.meta.url), 'utf8'))
const CONTRACTS = workflowContracts(CORE_CONTRACT)
const validateLoomParams = params => validateNativeParams(params, CONTRACTS)
const loomToolParameters = () => nativeToolParameters(CONTRACTS)

test('Core input contracts replace guessed fields and reject incomplete operations before dispatch', async () => {
  const fields = loomToolParameters().properties.input
  assert.equal(fields.additionalProperties, true)
  assert.deepEqual(fields.properties.relativePath, CONTRACTS['loom.evidence'].properties.relativePath)
  assert.deepEqual(fields.properties.tasks.items.required, ['taskId', 'title'])
  // `loom.status`, `thread.message.send` and `loom.workspace.list` declare no required key in
  // Core's catalog; every other managed operation refuses an empty input before a child exists.
  // A workspace operation names its target by omission: Core then uses this Mission's only ready
  // remote workspace, and two candidates must be named explicitly. `read`/`write` still require
  // their own `path` (and `data`), which is what the loop below covers.
  const NO_REQUIRED_INPUT = ['loom.status', 'thread.message.send', 'loom.workspace.list']
  for (const operation of LOOM_OPERATION_NAMES.filter(name => !NO_REQUIRED_INPUT.includes(name))) {
    assert.equal(validateLoomParams({ operation, input: {} }).ok, false, operation + ' empty input')
  }
  // The mirror of Core's catalog: no workspace operation lists `workspaceId` as required any more,
  // while the key stays available so an explicit target is still accepted.
  assert.deepEqual(CONTRACTS['loom.workspace.list'].required, [])
  assert.deepEqual(CONTRACTS['loom.workspace.read'].required, ['path'])
  assert.deepEqual(CONTRACTS['loom.workspace.write'].required, ['path', 'data'])
  for (const operation of ['loom.workspace.list', 'loom.workspace.read', 'loom.workspace.write']) {
    assert.equal(CONTRACTS[operation].properties.workspaceId.maxLength, 128, operation + ' property')
  }
  assert.equal(
    validateLoomParams({ operation: 'loom.workspace.list', input: {} }).ok,
    true,
    'an omitted workspaceId is a valid target',
  )
  // `path` and `files` now belong to the workspace and send operations: they are in the shared
  // provider schema, and `loom.evidence` still refuses them as its own inputs. The provider sees
  // only the workspace key's type; Core keeps the detailed `minLength`/`maxLength` bound above.
  assert.equal(fields.properties.path.type, 'string')
  assert.equal(fields.properties.path.minLength, undefined)
  assert.equal(fields.properties.path.maxLength, undefined)
  assert.equal(fields.properties.workspaceId.maxLength, undefined)
  assert.equal(CONTRACTS['loom.workspace.list'].properties.path.minLength, 1)
  assert.equal(fields.properties.files.type, 'array')
  assert.equal(CONTRACTS['loom.evidence'].properties.path, undefined)
  for (const key of ['path', 'files', 'filePath', 'paths', 'file']) {
    assert.equal(validateLoomParams({ operation: 'loom.evidence', input: { [key]: 'result.md' } }).code, 'loom_input_not_allowed:' + key)
  }
  const help = loomToolDescription(CONTRACTS)
  for (const line of help.split('\n').filter(line => line.includes('. Example: '))) {
    const example = JSON.parse(line.split('. Example: ')[1])
    assert.equal(validateLoomParams(example).ok, true, example.operation)
  }
  assert.match(help, /loom.plan: required input fields: goal, criteria, tasks/u)
  assert.match(help, /loom.evidence: required input fields: relativePath/u)
  assert.match(help, /An assigned worker claims only its own task before writing/u)
  const fixturePath = new URL('./fixtures/pi-workflow/core-input-contract.json', import.meta.url)
  assert.deepEqual(readWorkflowContracts(fileURLToPath(fixturePath)), CONTRACTS)
  const missingCmd = structuredClone(CORE_CONTRACT)
  missingCmd.operations[0].command = []
  assert.throws(() => workflowContracts(missingCmd), /loom_contract_command_missing/u)
  assert.throws(() => workflowContracts({ schemaVersion: 1, operations: [] }), /loom_contract_version_unsupported/u)
  assert.throws(() => workflowContracts({ schemaVersion: 2, operations: [] }), /loom_contract_invalid/u)
  // Exercise the actual extension load path, including the adjacent Core schema file. No child
  // can start: the only invocation deliberately lacks the required plan input.
  const current = fixture()
  const previous = Object.fromEntries(['LOOM_PI_HOST_BINDING_FILE', 'LOOM_PI_FILE_GRANT_FILE', CLI_ENV]
    .map(key => [key, process.env[key]]))
  const bootstrap = 'synthetic managed extension binding'
  const bindingFile = join(current.root, 'binding.json')
  const grantFile = join(current.root, 'grant.json')
  writeFileSync(bindingFile, JSON.stringify({
    schemaVersion: 3, extensionVersion: 'loom-pi-host-v13', hostInstanceId: 'fixture-host',
    hostBindingGeneration: 1, agentRunId: current.grant.runId, executionEpoch: current.grant.executionEpoch,
    nativeBindingId: 'fixture-binding', nativeBindingGeneration: 1, expectedNativeSessionId: null,
    bootstrap, bootstrapPayloadDigest: createHash('sha256').update(bootstrap).digest('hex')
  }), { mode: 0o600 })
  writeFileSync(grantFile, JSON.stringify(current.grant))
  writeFileSync(join(current.root, 'loom-workflow-contract.json'), JSON.stringify(CORE_CONTRACT))
  try {
    process.env.LOOM_PI_HOST_BINDING_FILE = bindingFile
    process.env.LOOM_PI_FILE_GRANT_FILE = grantFile
    process.env[CLI_ENV] = current.cliPath
    const registered = []
    const commands = {}
    managedHost({ registerTool: definition => registered.push(definition), on() {},
      registerCommand: (name, options) => { commands[name] = options.handler } })
    assert.equal(registered.length, 1)
    assert.equal(typeof commands.loom_grant_reissue, 'function')
    assert.equal(registered[0].name, LOOM_TOOL_NAME)
    assert.deepEqual(registered[0].parameters, loomToolParameters())
    assert.equal(registered[0].description, help)
    await assert.rejects(() => registered[0].execute('empty-plan', { operation: 'loom.plan', input: {} }), /loom_input_required:goal,criteria,tasks/u)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(current.root, { recursive: true, force: true })
  }
})

test('core-controlled grant reissue executes the handler ack and refuses foreign identity', async () => {
  const current = fixture()
  const previous = Object.fromEntries(['LOOM_PI_HOST_BINDING_FILE', 'LOOM_PI_FILE_GRANT_FILE', CLI_ENV]
    .map(key => [key, process.env[key]]))
  const bootstrap = 'synthetic managed extension binding'
  const bindingFile = join(current.root, 'binding.json')
  const grantFile = join(current.root, 'grant.json')
  writeFileSync(bindingFile, JSON.stringify({
    schemaVersion: 3, extensionVersion: 'loom-pi-host-v13', hostInstanceId: 'fixture-host',
    hostBindingGeneration: 1, agentRunId: current.grant.runId, executionEpoch: current.grant.executionEpoch,
    nativeBindingId: 'fixture-binding', nativeBindingGeneration: 1, expectedNativeSessionId: null,
    bootstrap, bootstrapPayloadDigest: createHash('sha256').update(bootstrap).digest('hex')
  }), { mode: 0o600 })
  writeFileSync(grantFile, JSON.stringify(current.grant))
  // The workflow policy loads the adjacent Core schema sidecar next to the binding (same seam the
  // load-path test exercises); the reissue path needs the extension to load cleanly first.
  writeFileSync(join(current.root, 'loom-workflow-contract.json'), JSON.stringify(CORE_CONTRACT))
  try {
    process.env.LOOM_PI_HOST_BINDING_FILE = bindingFile
    process.env.LOOM_PI_FILE_GRANT_FILE = grantFile
    process.env[CLI_ENV] = current.cliPath
    const commands = {}
    managedHost({ registerTool: () => {}, on() {}, registerCommand: (name, options) => { commands[name] = options.handler } })
    const handler = commands.loom_grant_reissue
    assert.equal(typeof handler, 'function')
    // The extension claims exactly one slash command: the reserved name is consumed from the
    // business namespace, and the Rust side refuses it on every business send path.
    assert.deepEqual(Object.keys(commands), ['loom_grant_reissue'])
    const statuses = []
    const ctx = { ui: { setStatus: (key, value) => statuses.push({ key, value }) } }
    const before = JSON.parse(readFileSync(grantFile, 'utf8'))

    // Foreign identity is refused before anything is written: the file stays byte-identical and
    // no guard acknowledgement is republished.
    await assert.rejects(
      () => handler(JSON.stringify({ ...before, runId: 'run-other', claimId: 'claim-2', fenceGeneration: 2,
        leaseExpiresAtEpochMs: Date.now() + 90_000, requiresClaim: true }), ctx),
      /grant_reissue_identity_immutable/u,
    )
    assert.deepEqual(JSON.parse(readFileSync(grantFile, 'utf8')), before)
    assert.equal(statuses.length, 0)

    // A live claim patch moves ONLY the claim fields: the local paths and the rest of the
    // identity are preserved, and the guard acknowledgement is republished from the rewritten file.
    const patch = {
      schema: before.schema, runId: before.runId, botId: before.botId,
      executionEpoch: before.executionEpoch, allowedTools: before.allowedTools,
      expiresAtEpochMs: before.expiresAtEpochMs,
      claimId: 'claim-takeover-2', fenceGeneration: 3,
      leaseExpiresAtEpochMs: Date.now() + 120_000, requiresClaim: true,
    }
    await handler(JSON.stringify(patch), ctx)
    const after = JSON.parse(readFileSync(grantFile, 'utf8'))
    assert.equal(after.claimId, 'claim-takeover-2')
    assert.equal(after.fenceGeneration, 3)
    assert.equal(after.leaseExpiresAtEpochMs, patch.leaseExpiresAtEpochMs)
    assert.equal(after.requiresClaim, true)
    for (const key of ['schema', 'runId', 'botId', 'executionEpoch', 'allowedTools', 'expiresAtEpochMs', 'workspaceReal', 'logPath']) {
      assert.deepEqual(after[key], before[key], key)
    }
    assert.equal(statuses.length, 1)
    assert.equal(statuses[0].key, 'loom-managed-guard-state')
    const ack = JSON.parse(statuses[0].value)
    assert.equal(ack.claimId, 'claim-takeover-2')
    assert.equal(ack.fenceGeneration, 3)
    assert.equal(ack.leaseExpiresAtEpochMs, patch.leaseExpiresAtEpochMs)
    assert.equal(ack.requiresClaim, true)
    assert.equal(ack.workspaceReal, before.workspaceReal)

    // The requirement is monotone: switching the claim gate off is refused, file untouched.
    await assert.rejects(
      () => handler(JSON.stringify({ ...patch, claimId: '', fenceGeneration: 0, leaseExpiresAtEpochMs: 0, requiresClaim: false }), ctx),
      /grant_reissue_requirement_monotonic/u,
    )
    assert.equal(JSON.parse(readFileSync(grantFile, 'utf8')).claimId, 'claim-takeover-2')
    assert.equal(statuses.length, 1)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(current.root, { recursive: true, force: true })
  }
})

test('plan release claim write evidence submit retain exact JSON fields and native failure semantics', async () => {
  const current = fixture()
  const calls = [
    { operation: 'loom.plan', input: { goal: 'Write one file', criteria: [{ criterionId: 'file', text: 'Real registered file' }], tasks: [{ taskId: 't1', title: 'Write file', assigneeAgentId: 'bot-workflow' }] } },
    { operation: 'loom.release', input: { taskId: 't1' } },
    { operation: 'loom.claim', input: { taskId: 't1' } },
    { operation: 'loom.evidence', input: { relativePath: 'result.md', taskId: 't1' } },
    { operation: 'loom.submit', input: { taskId: 't1', evidenceIds: ['artifact-1'] } },
  ]
  let claimed = false
  try {
    for (const [index, params] of calls.entries()) {
      if (params.operation === 'loom.evidence') {
        assert.equal(claimed, true)
        writeFileSync(join(current.root, 'result.md'), '# Actual fixture file\n')
      }
      const planned = plan(current, params, { toolCallId: 'sequence-' + index })
      assert.equal(planned.ok, true)
      const fake = fakeSpawn()
      fake.onEnd((record, emit) => {
        assert.deepEqual(JSON.parse(record.stdin), params.input)
        const result = params.operation === 'loom.evidence' ? { artifact: { artifactId: 'artifact-1' } }
          : params.operation === 'loom.submit' ? { candidateId: 'candidate-1', acceptanceStatus: 'pending' } : { taskId: 't1' }
        emit('stdout', JSON.stringify({ contractVersion: ENVELOPE_VERSION, ok: true, operation: params.operation, requestId: planned.plan.requestId, result }))
        emit('close', 0)
      })
      const native = piToolResult(await runInvocation({ spawn: fake.spawn, plan: planned.plan, timeoutMs: 1000 }))
      assert.equal(fake.calls.length, 1)
      assert.ok(native.content[0].text)
      if (params.operation === 'loom.claim') claimed = true
      if (params.operation === 'loom.submit') assert.equal(JSON.parse(native.content[0].text).acceptanceStatus, 'pending')
    }
    for (const indeterminate of [false, true]) {
      assert.throws(() => piToolResult({ isError: true, code: 'loom.claim_absent', text: 'No current claim', indeterminate }), error => {
        assert.equal(error.code, 'loom.claim_absent'); assert.equal(error.indeterminate, indeterminate)
        if (indeterminate) assert.match(error.message, /do not replay/u)
        return true
      })
    }
  } finally { await rm(current.root, { recursive: true, force: true }) }
})

test('Pi 0.85 SDK distinguishes a returned error flag from a thrown Core rejection', {
  skip: process.env.LOOM_PI_AGENT_LOOP_MODULE ? false : 'explicit installed Pi SDK module path required'
}, async () => {
  const { runAgentLoop } = await import(pathToFileURL(process.env.LOOM_PI_AGENT_LOOP_MODULE).href)
  const run = async (params, execute) => {
    const assistant = { role: 'assistant', content: [{ type: 'toolCall', id: 'offline-call', name: LOOM_TOOL_NAME, arguments: params }], stopReason: 'toolUse', timestamp: 1 }
    const response = { async *[Symbol.asyncIterator]() { yield { type: 'done', message: assistant } }, async result() { return assistant } }
    let providerCalls = 0
    const messages = await runAgentLoop([{ role: 'user', content: 'synthetic offline tool protocol regression', timestamp: 0 }],
      { systemPrompt: '', messages: [], tools: [{ name: LOOM_TOOL_NAME, label: 'LOOM', description: loomToolDescription(CONTRACTS), parameters: loomToolParameters(), execute }] },
      { model: { provider: 'offline', id: 'offline', api: 'openai-completions' }, convertToLlm: messages => messages, shouldStopAfterTurn: () => true },
      () => {}, undefined, () => { providerCalls += 1; return response })
    assert.equal(providerCalls, 1)
    return messages.find(message => message.role === 'toolResult')
  }
  const rejection = { isError: true, code: 'loom.claim_absent', text: 'No current claim', indeterminate: false }
  const valid = { operation: 'loom.status', input: {} }
  const previous = await run(valid, async () => ({ content: [{ type: 'text', text: 'No current claim' }], isError: true }))
  assert.equal(previous.isError, false, 'reproduce the old fulfilled-handler false success')
  const fixed = await run(valid, async () => piToolResult(rejection))
  assert.equal(fixed.isError, true)
  assert.match(fixed.content[0].text, /loom.claim_absent/u)
  let dispatched = 0
  const badPath = await run({ operation: 'loom.evidence', input: { path: 'result.md' } }, async () => { dispatched += 1 })
  assert.equal(badPath.isError, true); assert.equal(dispatched, 0)
  const emptyPlan = await run({ operation: 'loom.plan', input: {} }, async (_id, params) => {
    const checked = validateLoomParams(params)
    if (!checked.ok) throw new Error(checked.code)
    dispatched += 1
  })
  assert.equal(emptyPlan.isError, true); assert.equal(dispatched, 0)
  assert.match(emptyPlan.content[0].text, /loom_input_required:goal,criteria,tasks/u)
})

test('R4 pre-aborted run never spawns, including abort during the import gap', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.workspace.run', input: { toolId: 'shell.command', args: ['echo forbidden'] } })
    assert.equal(planned.ok, true)
    let spawned = 0
    const spawn = () => { spawned++; throw new Error('must not spawn') }
    const already = new AbortController()
    already.abort()
    const before = await runInvocation({ spawn, plan: planned.plan, signal: already.signal })
    assert.equal(before.isError, true); assert.equal(before.indeterminate, false)
    const importing = new AbortController()
    // Same order as managed-host: a plan exists, lazy loading yields, abort arrives, runner starts.
    await Promise.resolve().then(() => importing.abort())
    const during = await runInvocation({ spawn, plan: planned.plan, signal: importing.signal })
    assert.equal(during.isError, true); assert.equal(during.indeterminate, false)
    assert.equal(spawned, 0)
  } finally { await rm(current.root, { recursive: true, force: true }) }
})

test('R4 local/remote command controls keep request identity and abort does not claim termination', async () => {
  const requestId = 'wrpc_' + 'a'.repeat(64)
  const page = (state, events = []) => ({ isError: false, code: '', indeterminate: false, text: JSON.stringify({ requestId, state, events }) })
  assert.equal(validateLoomParams({ operation: 'loom.workspace.run', input: { toolId: 'shell.command', args: ['echo ok'] } }).ok, true)
  for (const args of [[], [''], ['a', 'b'], ['a\0b']]) {
    assert.equal(validateLoomParams({ operation: 'loom.workspace.run', input: { toolId: 'shell.command', args } }).ok, false)
  }
  assert.equal(validateLoomParams({ operation: 'loom.workspace.poll', input: { requestId } }).ok, true)
  assert.equal(validateLoomParams({ operation: 'loom.workspace.poll', input: { requestId: 'invented' } }).ok, false)
  assert.equal(validateLoomParams({ operation: 'loom.workspace.run', input: { toolId: 'shell.command', args: ['echo'], requestId } }).code, 'loom_request_id_invalid')
  const calls = []
  const result = await awaitWorkspaceRun({ initial: page('awaitingApproval'), invoke: async (operation, input, sequence) => {
    calls.push({ operation, input, sequence })
    return calls.length === 1 ? page('running') : page('completed', [{ body: { kind: 'completed', result: { kind: 'run', exitCode: 0 } } }])
  } })
  assert.equal(result.isError, false)
  const first = { seq: 1, body: { kind: 'output', stream: 'stdout', encoding: 'utf8', text: 'first page' } }
  const second = { seq: 2, body: { kind: 'completed', result: { kind: 'run', exitCode: 0 } } }
  const paged = await awaitWorkspaceRun({ initial: { ...page('completed', [first]), text: JSON.stringify({ requestId, state: 'completed', events: [first], hasMore: true, nextAfterSeq: 1 }) },
    invoke: async (operation, input) => {
      assert.equal(operation, 'loom.workspace.poll'); assert.equal(input.afterSeq, 1)
      return page('completed', [second])
    } })
  assert.equal(paged.isError, false)
  assert.deepEqual(JSON.parse(paged.text).events, [first, second])
  assert.deepEqual(calls.map(call => call.operation), ['loom.workspace.poll', 'loom.workspace.poll'])
  assert.deepEqual(calls.map(call => call.sequence), [1, 2])
  assert.ok(calls.every(call => call.input.requestId === requestId))
  const controller = new AbortController()
  controller.abort()
  let cancels = 0
  const cancelled = await awaitWorkspaceRun({ initial: page('running'), signal: controller.signal, invoke: async operation => {
    assert.equal(operation, 'loom.workspace.cancel'); cancels++; return page('cancelRequested')
  } })
  assert.equal(cancels, 1)
  assert.equal(cancelled.indeterminate, true)
  assert.equal(cancelled.isError, true)
})

test('approved workspace execution never accepts model-supplied host authority', () => {
  const input = { toolId: 'shell.command', args: ['echo approved'] }
  assert.equal(validateLoomParams({ operation: 'loom.workspace.run', input }).ok, true)
  for (const [key, value] of Object.entries({
    workspaceRoot: '/', canonicalRoot: '/', target: 'local', ownerNodeId: 'host',
    executionEpoch: 1, policyRevision: 1, approvalId: 'forged',
    executionAuthorization: { actionId: 'forged' }, shell: '/bin/sh'
  })) {
    assert.equal(validateLoomParams({ operation: 'loom.workspace.run', input: { ...input, [key]: value } }).ok,
      false, `${key} must be supplied by Core, never the model`)
  }
  for (const operation of ['bash', 'powershell', 'shell.command', 'exec']) {
    assert.equal(validateLoomParams({ operation, input: { command: 'echo forbidden' } }).ok, false)
  }
  for (const cwd of ['../outside', '/outside', 'C:\\outside']) {
    assert.equal(validateLoomParams({ operation: 'loom.workspace.run', input: { ...input, cwd } }).ok, false, cwd)
  }
})

test('workspace terminal refusals and unknown effects never replay the command', async () => {
  const requestId = 'wrpc_' + 'b'.repeat(64)
  for (const state of ['denied', 'expired', 'cancelled', 'failed', 'unknown']) {
    let invocations = 0
    const result = await awaitWorkspaceRun({
      initial: { isError: false, code: '', indeterminate: false, text: JSON.stringify({ requestId, state }) },
      invoke: async () => { invocations++; throw new Error('terminal outcomes must not dispatch') }
    })
    assert.equal(result.isError, true, state)
    assert.equal(result.indeterminate, state === 'unknown', state)
    assert.equal(invocations, 0, state)
  }
  let invocations = 0
  const changed = await awaitWorkspaceRun({
    initial: { isError: false, code: '', indeterminate: false, text: JSON.stringify({ requestId, state: 'running' }) },
    invoke: async operation => {
      invocations++
      assert.equal(operation, 'loom.workspace.poll')
      return { isError: false, code: '', indeterminate: false, text: JSON.stringify({
        requestId: 'wrpc_' + 'c'.repeat(64), state: 'completed'
      }) }
    }
  })
  assert.equal(changed.isError, true)
  assert.equal(changed.indeterminate, true)
  assert.equal(invocations, 1)
})

const LOOM_OPERATION_NAMES = [
  'loom.status',
  'loom.skill_suggest',
  'loom.plan',
  'loom.release',
  'loom.claim',
  'loom.claim_heartbeat',
  'loom.evidence',
  'loom.submit',
  'loom.inspect',
  'loom.stage-review',
  'loom.subagent.run',
  'loom.workspace.list',
  'loom.workspace.read',
  'loom.workspace.write',
  'loom.workspace.run',
  'loom.workspace.poll',
  'loom.workspace.cancel',
  'thread.message.send',
]

/** Operation → the exact fixed argv this tool may spawn. Never assembled from model text. */
const EXPECTED_ARGV = {
  'loom.status': ['loom', 'status'],
  'loom.skill_suggest': ['loom', 'skill-suggest'],
  'loom.plan': ['loom', 'plan'],
  'loom.release': ['loom', 'release'],
  'loom.claim': ['loom', 'claim'],
  'loom.claim_heartbeat': ['loom', 'claim-heartbeat'],
  'loom.evidence': ['loom', 'evidence'],
  'loom.submit': ['loom', 'submit'],
  'loom.inspect': ['loom', 'inspect'],
  'loom.stage-review': ['loom', 'stage-review'],
  'loom.subagent.run': ['loom', 'subagent-run'],
  'loom.workspace.list': ['workspace', 'list'],
  'loom.workspace.read': ['workspace', 'read'],
  'loom.workspace.write': ['workspace', 'write'],
  'loom.workspace.run': ['workspace', 'run'],
  'loom.workspace.poll': ['workspace', 'poll'],
  'loom.workspace.cancel': ['workspace', 'cancel'],
  'thread.message.send': ['send'],
}

function freshDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** A grant document in the exact Core shape, plus a temp trusted CLI file. */
function fixture(options = {}) {
  const root = freshDir('loom-workflow-')
  const cliPath = join(root, 'loom.exe')
  writeFileSync(cliPath, 'fixture cli\n', 'utf8')
  const grant = {
    schema: FILE_GRANT_SCHEMA,
    runId: options.runId ?? 'run-workflow-1',
    botId: 'bot-workflow',
    executionEpoch: options.executionEpoch ?? 4,
    workspaceReal: root,
    allowedTools: options.allowedTools ?? ['read', 'write', 'edit', LOOM_TOOL_NAME],
    expiresAtEpochMs: options.expiresAtEpochMs ?? Date.now() + 600_000,
    logPath: join(root, 'guard.jsonl'),
    // P0 step 2: the same claim triple Core now writes into every grant. A workspace_workflow Run is
    // bound to a LOOM Task, so the fixture carries a live claim instead of the empty unbound triple.
    claimId: options.claimId ?? 'claim-workflow-1',
    fenceGeneration: options.fenceGeneration ?? 1,
    leaseExpiresAtEpochMs: options.leaseExpiresAtEpochMs ?? Date.now() + 600_000,
    // P0 step 3: the same document also states the claim is REQUIRED, which is what makes every
    // `write`/`edit` of a LOOM-bound Run depend on that claim staying live.
    requiresClaim: options.requiresClaim ?? true,
  }
  return { root, cliPath, grant, binding: { agentRunId: grant.runId, executionEpoch: grant.executionEpoch } }
}

function plan(fixtureValue, params, overrides = {}) {
  return planInvocation({
    toolCallId: overrides.toolCallId ?? 'call-1',
    params,
    contracts: CONTRACTS,
    grant: Object.hasOwn(overrides, 'grant') ? overrides.grant : fixtureValue.grant,
    binding: overrides.binding ?? fixtureValue.binding,
    nowMs: overrides.nowMs ?? Date.now(),
    cliPath: overrides.cliPath ?? fixtureValue.cliPath,
    baseEnv: overrides.baseEnv ?? { PATH: '/usr/bin', [CLI_ENV]: fixtureValue.cliPath },
    materialized: overrides.materialized ?? null,
  })
}

/** A fake spawn that answers with the registered responder. Records every invocation it received. */
function fakeSpawn(options = {}) {
  const calls = []
  const killEmitsClose = options.killEmitsClose !== false
  let responder = null
  const spawn = (command, args, spawnOptions) => {
    const record = { command, args: [...args], options: spawnOptions, stdin: '', stdinClosed: false, killed: false }
    calls.push(record)
    const handlers = new Map()
    const emit = (event, payload) => {
      const handler = handlers.get(event)
      if (handler) handler(payload)
    }
    const child = {
      stdin: {
        write(chunk) {
          record.stdin += chunk
        },
        end() {
          record.stdinClosed = true
          if (responder) setImmediate(() => responder(record, emit))
        },
        on() {},
      },
      stdout: { on(_event, handler) { handlers.set('stdout', handler) } },
      stderr: { on(_event, handler) { handlers.set('stderr', handler) } },
      on(event, handler) { handlers.set(event, handler) },
      kill() {
        record.killed = true
        if (killEmitsClose) emit('close', 137)
      },
    }
    return child
  }
  return { spawn, calls, onEnd(fn) { responder = fn } }
}

// ---------------------------------------------------------------------------
// 1 · operation table and argv
// ---------------------------------------------------------------------------

test('1 · the tool reaches exactly the managed operations through fixed argv words', () => {
  assert.equal(LOOM_TOOL_NAME, 'loom_loom')
  const ops = loomOperations(CONTRACTS)
  assert.deepEqual([...ops], LOOM_OPERATION_NAMES)
  assert.equal(new Set(ops).size, LOOM_OPERATION_NAMES.length, 'no duplicate operations')
  for (const operation of LOOM_OPERATION_NAMES) {
    const argv = operationCommand(CONTRACTS, operation)
    assert.ok(Array.isArray(argv), `${operation} must map to argv`)
    assert.deepEqual([...argv], EXPECTED_ARGV[operation], `${operation} argv is fixed`)
    // No word is ever derived from model text: every argv entry is a literal CLI word.
    for (const word of argv) assert.match(word, /^[a-z-]+$/u)
    assert.ok(operationInputKeys(CONTRACTS, operation), `${operation} must declare its closed input keys`)
  }
  // Anything outside the managed set has no argv and no input keys.
  for (const operation of ['bash', 'thread.list', '']) {
    assert.equal(publishedCommand(CONTRACTS, operation), null)
    assert.deepEqual([...operationInputKeys(CONTRACTS, operation)], [])
  }
  // The provider-facing schema offers the closed contract operations plus local discovery.
  const schema = loomToolParameters()
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schema.required, ['operation', 'input'])
  assert.deepEqual([...schema.properties.operation.enum], [...LOOM_OPERATION_NAMES, ...DISCOVERY_OPERATIONS])
  assert.deepEqual(Object.keys(schema.properties).sort(), ['input', 'operation'])
})

// ---------------------------------------------------------------------------
// 2 · parameters are closed
// ---------------------------------------------------------------------------

test('2 · parameters accept only a known operation and its existing input keys', () => {
  assert.equal(validateLoomParams({ operation: 'loom.status' }).ok, true)
  assert.equal(validateLoomParams({ operation: 'loom.status', input: {} }).ok, true)
  assert.equal(validateLoomParams({ operation: 'loom.claim', input: { taskId: 't1' } }).ok, true)
  assert.equal(validateLoomParams({ operation: 'loom.evidence', input: { relativePath: 'out/report.md' } }).ok, true)

  const refused = [
    null,
    'loom.status',
    [],
    {},
    { operation: 'loom.accept' },
    { operation: 'bash' },
    { operation: 'loom.status', command: 'ls' },
    { operation: 'loom.status', input: [] },
    { operation: 'loom.claim', input: { taskId: 't1', leaseSeconds: 60, shell: 'ls' } },
  ]
  for (const params of refused) {
    assert.equal(validateLoomParams(params).ok, false, `${JSON.stringify(params)} must be refused`)
  }

  // Authority keys can never be claimed from the payload; undeclared target keys are refused too.
  for (const key of [
    'agentRunId', 'runId', 'botId', 'missionId', 'campId', 'creatorId',
    'commandId', 'requestId', 'executionEpoch', 'reviewerAgentId',
  ]) {
    const outcome = validateLoomParams({ operation: 'loom.submit', input: { taskId: 't1', evidenceIds: [], [key]: 'forged' } })
    assert.equal(outcome.ok, false, `${key} must be refused`)
    const expected = AUTHORITY_INPUT_KEYS.includes(key) ? /loom_authority_not_allowed/ : /loom_input_not_allowed/
    assert.match(outcome.code, expected)
  }
  // The lease identity is the one pair a caller may name, and only to `loom.claim_heartbeat`: every
  // other operation's closed key set still refuses it, so it can never become a second authority.
  for (const key of ['claimId', 'fenceGeneration']) {
    const outcome = validateLoomParams({ operation: 'loom.submit', input: { taskId: 't1', evidenceIds: [], [key]: 'forged' } })
    assert.equal(outcome.ok, false, `${key} must be refused outside a heartbeat`)
    assert.match(outcome.code, /loom_input_not_allowed/)
  }
  assert.equal(
    validateLoomParams({ operation: 'loom.claim_heartbeat', input: { claimId: 'claim-1', fenceGeneration: 1 } }).ok,
    true,
    'a heartbeat names the claim it renews'
  )
  // A field that is legal for another operation is still refused here.
  assert.match(
    validateLoomParams({ operation: 'loom.release', input: { evidenceIds: [] } }).code,
    /loom_input_not_allowed/
  )
})

test('2b · evidence paths are pre-checked before any child is started', () => {
  assert.equal(evidencePathProblem('out/report.md'), null)
  assert.equal(evidencePathProblem('report.md'), null)
  const cases = [
    ['', /path_missing/],
    ['../outside/report.md', /path_parent_escape/],
    ['/etc/passwd', /path_not_relative/],
    ['C:\\Windows\\win.ini', /path_not_relative/],
    ['\\\\server\\share\\x.md', /path_not_relative/],
    ['a.txt:stream', /path_alternate_data_stream/],
    ['trailing.md ', /path_trailing_dot_or_space/],
    ['CON', /path_reserved_device_name/],
    [`nul${String.fromCharCode(0)}byte.md`, /path_nul_byte/],
  ]
  for (const [value, pattern] of cases) {
    assert.match(String(evidencePathProblem(value)), pattern, `${value} must be refused`)
  }
  // And the refusal surfaces through the parameter gate, not only through the helper.
  for (const [relativePath, pattern] of [['../x.md', /loom_evidence_path_parent_escape/], ['/abs.md', /loom_evidence_path_not_relative/]]) {
    const outcome = validateLoomParams({ operation: 'loom.evidence', input: { relativePath } })
    assert.equal(outcome.ok, false)
    assert.match(outcome.code, pattern)
  }
})

// ---------------------------------------------------------------------------
// 3 · the grant, not the payload, authorizes the call
// ---------------------------------------------------------------------------

test('3 · a call plans only for a grant bound to this Run that still carries the tool', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.status' })
    assert.equal(planned.ok, true)
    assert.equal(planned.plan.operation, 'loom.status')
    assert.deepEqual([...planned.plan.argv], ['loom', 'status'])
    assert.equal(planned.plan.stdin, '{}', 'parameters travel on stdin as one JSON object')

    const expired = plan(current, { operation: 'loom.status' }, { nowMs: current.grant.expiresAtEpochMs })
    assert.equal(expired.ok, false)
    assert.equal(expired.code, 'loom_grant_expired')

    const otherRun = plan(current, { operation: 'loom.status' }, {
      grant: { ...current.grant, runId: 'run-other' },
    })
    assert.equal(otherRun.ok, false)
    assert.equal(otherRun.code, 'loom_grant_binding_mismatch')

    const otherEpoch = plan(current, { operation: 'loom.status' }, {
      grant: { ...current.grant, executionEpoch: current.grant.executionEpoch + 1 },
    })
    assert.equal(otherEpoch.ok, false)
    assert.equal(otherEpoch.code, 'loom_grant_binding_mismatch')

    // The legacy policies never carry the tool, so the call refuses even if the name is guessed.
    for (const allowedTools of [['read'], ['read', 'write', 'edit']]) {
      const legacy = plan(current, { operation: 'loom.status' }, {
        grant: { ...current.grant, allowedTools },
      })
      assert.equal(legacy.ok, false)
      assert.equal(legacy.code, 'loom_tool_not_granted')
    }
    // No grant at all (legacy native policy) refuses too.
    assert.equal(plan(current, { operation: 'loom.status' }, { grant: null }).code, 'loom_grant_missing')

    // A tool call id is mandatory: without one there is no stable request identity.
    assert.equal(plan(current, { operation: 'loom.status' }, { toolCallId: '' }).code, 'loom_tool_call_id_missing')
    assert.equal(plan(current, { operation: 'loom.status' }, { toolCallId: 7 }).code, 'loom_tool_call_id_missing')
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4 · stable, per-child request identity
// ---------------------------------------------------------------------------

test('4 · the request id is stable per call and never shared between concurrent children', async () => {
  const current = fixture()
  try {
    const a = plan(current, { operation: 'loom.evidence', input: { relativePath: 'out/report.md' } }, { toolCallId: 'call-a' })
    const aAgain = plan(current, { operation: 'loom.evidence', input: { relativePath: 'out/report.md' } }, { toolCallId: 'call-a' })
    const b = plan(current, { operation: 'loom.evidence', input: { relativePath: 'out/report.md' } }, { toolCallId: 'call-b' })
    assert.equal(a.plan.requestId, aAgain.plan.requestId, 'a retried call must reuse its request id')
    assert.notEqual(a.plan.requestId, b.plan.requestId, 'two calls must not share an id')
    assert.match(a.plan.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(a.plan.env[REQUEST_ID_ENV], a.plan.requestId)
    // The id is bound to the authenticated Run and to the operation, not to the payload.
    assert.notEqual(
      deriveRequestId({ runId: 'run-1', executionEpoch: 1, operation: 'loom.status', toolCallId: 'x' }),
      deriveRequestId({ runId: 'run-2', executionEpoch: 1, operation: 'loom.status', toolCallId: 'x' })
    )
    assert.notEqual(
      deriveRequestId({ runId: 'run-1', executionEpoch: 1, operation: 'loom.status', toolCallId: 'x' }),
      deriveRequestId({ runId: 'run-1', executionEpoch: 1, operation: 'loom.claim', toolCallId: 'x' })
    )
    // `process.env` is never touched, so a concurrent call cannot observe or mutate the other's id.
    assert.equal(process.env[REQUEST_ID_ENV], undefined)

    const fake = fakeSpawn()
    const results = await Promise.all([
      runInvocation({ spawn: fake.spawn, plan: a.plan, timeoutMs: 200 }),
      runInvocation({ spawn: fake.spawn, plan: b.plan, timeoutMs: 200 }),
    ])
    assert.equal(fake.calls.length, 2)
    const envs = fake.calls.map((call) => call.options.env[REQUEST_ID_ENV])
    assert.equal(envs[0], a.plan.requestId)
    assert.equal(envs[1], b.plan.requestId)
    assert.notEqual(envs[0], envs[1])
    for (const call of fake.calls) {
      assert.equal(call.options.shell, false, 'no shell, ever')
      assert.deepEqual(call.args, ['loom', 'evidence'])
      assert.equal(JSON.parse(call.stdin).relativePath, 'out/report.md')
      assert.equal(call.stdinClosed, true)
    }
    // The fake children never answered: an unreadable outcome is indeterminate, not a success.
    for (const result of results) {
      assert.equal(result.isError, true)
      assert.equal(result.indeterminate, true)
    }
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5 · trusted executable
// ---------------------------------------------------------------------------

test('5 · the CLI path must be an absolute non-script regular file with no fallback', async () => {
  const current = fixture()
  try {
    assert.equal(resolveTrustedCli(current.cliPath).ok, true)
    assert.equal(resolveTrustedCli(undefined).code, 'loom_cli_missing')
    assert.equal(resolveTrustedCli('').code, 'loom_cli_missing')
    assert.equal(resolveTrustedCli('loom.exe').code, 'loom_cli_not_absolute')
    assert.equal(resolveTrustedCli(join(current.root, 'missing.exe')).code, 'loom_cli_missing')
    // No PATH search: a bare name is never resolved to an executable.
    assert.equal(plan(current, { operation: 'loom.status' }, { cliPath: 'loom' }).ok, false)
    // A directory is not an executable.
    assert.equal(resolveTrustedCli(current.root).code, 'loom_cli_not_regular_file')

    for (const script of ['loom.cmd', 'loom.bat', 'loom.ps1', 'loom.js', 'loom.sh']) {
      const path = join(current.root, script)
      writeFileSync(path, 'fixture\n', 'utf8')
      assert.equal(resolveTrustedCli(path).code, 'loom_cli_not_executable', `${script} must be refused`)
    }

    // A symlinked CLI path is refused on every platform that can create one.
    const linkPath = join(current.root, 'linked.exe')
    let symlinked = false
    try {
      symlinkSync(current.cliPath, linkPath, 'file')
      symlinked = true
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    }
    if (symlinked) {
      assert.equal(resolveTrustedCli(linkPath).code, 'loom_cli_symlink')
    }
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6 · outcomes: success, rejection, unknown
// ---------------------------------------------------------------------------

test('6 · a failed or unknown child outcome is reported honestly and never re-sent', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.submit', input: { taskId: 't1', evidenceIds: ['e1'] } })
    assert.equal(planned.ok, true)

    // Success: one envelope, bounded, without stderr content.
    const okFake = fakeSpawn()
    okFake.onEnd((record, emit) => {
      emit('stdout', JSON.stringify({ contractVersion: 2, ok: true, operation: 'loom.submit', requestId: planned.plan.requestId, result: { candidateId: 'c1' } }))
      emit('close', 0)
    })
    const ok = await runInvocation({ spawn: okFake.spawn, plan: planned.plan, timeoutMs: 5_000 })
    assert.equal(ok.isError, false)
    assert.equal(ok.indeterminate, false)
    assert.equal(ok.code, 'ok')
    assert.match(ok.text, /c1/)

    // Core rejection: the code and message come from Core, never from stderr.
    const rejectedFake = fakeSpawn()
    rejectedFake.onEnd((_record, emit) => {
      emit('stdout', JSON.stringify({ contractVersion: 2, ok: false, operation: 'loom.submit', requestId: planned.plan.requestId, error: { code: 'loom.claim_fence_stale', message: 'stale fence' } }))
      emit('stderr', 'API_KEY=super-secret-value')
      emit('close', 1)
    })
    const rejected = await runInvocation({ spawn: rejectedFake.spawn, plan: planned.plan, timeoutMs: 5_000 })
    assert.equal(rejected.isError, true)
    assert.equal(rejected.indeterminate, false)
    assert.equal(rejected.code, 'loom.claim_fence_stale')
    assert.equal(rejected.text.includes('secret'), false, 'stderr must never reach the model')

    // Indeterminate: the CLI could not say what happened.
    const indeterminateFake = fakeSpawn()
    indeterminateFake.onEnd((_record, emit) => {
      emit('stderr', 'boom')
      emit('close', 3)
    })
    const indeterminate = await runInvocation({ spawn: indeterminateFake.spawn, plan: planned.plan, timeoutMs: 5_000 })
    assert.equal(indeterminate.isError, true)
    assert.equal(indeterminate.indeterminate, true)

    // A result for another operation is refused outright.
    const wrongOpFake = fakeSpawn()
    wrongOpFake.onEnd((_record, emit) => {
      emit('stdout', JSON.stringify({ contractVersion: 2, ok: true, operation: 'loom.claim', requestId: planned.plan.requestId, result: {} }))
      emit('close', 0)
    })
    const wrongOp = await runInvocation({ spawn: wrongOpFake.spawn, plan: planned.plan, timeoutMs: 5_000 })
    assert.equal(wrongOp.code, 'loom_operation_mismatch')
    assert.equal(wrongOp.indeterminate, true)

    // Timeout: killed and reported as unknown, with exactly one child started (no retry).
    const hangFake = fakeSpawn()
    const timedOut = await runInvocation({ spawn: hangFake.spawn, plan: planned.plan, timeoutMs: 20 })
    assert.equal(timedOut.code, 'loom_timed_out')
    assert.equal(timedOut.indeterminate, true)
    assert.equal(hangFake.calls.length, 1)
    assert.equal(hangFake.calls[0].killed, true)

    // Cancellation behaves the same way.
    const abortFake = fakeSpawn()
    const controller = new AbortController()
    const cancelledPromise = runInvocation({ spawn: abortFake.spawn, plan: planned.plan, signal: controller.signal, timeoutMs: 5_000 })
    controller.abort()
    const cancelled = await cancelledPromise
    assert.equal(cancelled.code, 'loom_cancelled')
    assert.equal(cancelled.indeterminate, true)
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7 · envelope parsing
// ---------------------------------------------------------------------------

test('7 · only one bounded JSON envelope counts as a result', () => {
  const good = parseEnvelope(JSON.stringify({ ok: true, operation: 'loom.status', requestId: 'r', result: { planId: 'p' } }))
  assert.equal(good.ok, true)
  assert.equal(good.operation, 'loom.status')

  for (const value of [null, '', '   ', 'not json', '{"ok":"yes"}', '[]', `${'x'.repeat(70 * 1024)}`]) {
    const outcome = parseEnvelope(value)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.code, 'builtin_tool.invalid_output')
  }
})

// ---------------------------------------------------------------------------
// 8 · only THIS call's envelope counts (identity, version, exit code)
// ---------------------------------------------------------------------------

function reply(fields) {
  return JSON.stringify({ contractVersion: ENVELOPE_VERSION, ...fields })
}

/** Run one planned call against a fake child that prints `stdout` and exits with `exitCode`. */
async function runOnce(current, planned, stdout, exitCode) {
  const fake = fakeSpawn()
  fake.onEnd((_record, emit) => {
    if (stdout !== null) emit('stdout', stdout)
    emit('close', exitCode)
  })
  const result = await runInvocation({ spawn: fake.spawn, plan: planned.plan, timeoutMs: 5_000 })
  return { result, fake }
}

test('8 · a missing or mismatched call identity is never a success', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.claim', input: { taskId: 't1' } })
    assert.equal(planned.ok, true)
    const cases = [
      ['operation missing', reply({ ok: true, requestId: planned.plan.requestId, result: { claimId: 'c' } }), 'loom_operation_mismatch'],
      ['operation wrong', reply({ ok: true, operation: 'loom.submit', requestId: planned.plan.requestId, result: {} }), 'loom_operation_mismatch'],
      ['requestId missing', reply({ ok: true, operation: 'loom.claim', result: { claimId: 'c' } }), 'loom_request_id_mismatch'],
      ['requestId foreign', reply({ ok: true, operation: 'loom.claim', requestId: 'a-foreign-id', result: {} }), 'loom_request_id_mismatch'],
      ['requestId of another call', reply({ ok: true, operation: 'loom.claim', requestId: plan(current, { operation: 'loom.claim', input: { taskId: 't1' } }, { toolCallId: 'other' }).plan.requestId, result: {} }), 'loom_request_id_mismatch'],
      ['contractVersion missing', JSON.stringify({ ok: true, operation: 'loom.claim', requestId: planned.plan.requestId, result: {} }), 'loom_envelope_version_mismatch'],
      ['contractVersion wrong', JSON.stringify({ contractVersion: ENVELOPE_VERSION + 1, ok: true, operation: 'loom.claim', requestId: planned.plan.requestId, result: {} }), 'loom_envelope_version_mismatch'],
    ]
    for (const [label, stdout, expected] of cases) {
      // A clean exit 0 does not rescue a foreign envelope.
      const { result } = await runOnce(current, planned, stdout, EXIT_CODES.ok)
      assert.equal(result.isError, true, `${label} must not be a success`)
      assert.equal(result.indeterminate, true, `${label} must stay an unknown outcome`)
      assert.equal(result.code, expected, `${label}: ${result.code}`)
    }
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

test('9 · success requires exit 0 and a result; a rejection requires the contract exit code', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.status' })
    const requestId = planned.plan.requestId

    const scenarios = [
      ['ok with exit 1', reply({ ok: true, operation: 'loom.status', requestId, result: {} }), 1, 'loom_exit_mismatch', true],
      ['ok with exit 3', reply({ ok: true, operation: 'loom.status', requestId, result: {} }), EXIT_CODES.outcomeIndeterminate, 'loom_exit_mismatch', true],
      ['ok without result', reply({ ok: true, operation: 'loom.status', requestId }), EXIT_CODES.ok, 'loom_result_missing', true],
      ['ok with an error', reply({ ok: true, operation: 'loom.status', requestId, result: {}, error: { code: 'x' } }), EXIT_CODES.ok, 'loom_result_missing', true],
      ['reject with exit 0', reply({ ok: false, operation: 'loom.status', requestId, error: { code: 'loom.task_not_found', message: 'gone' } }), EXIT_CODES.ok, 'loom_exit_mismatch', true],
      ['reject with exit 3', reply({ ok: false, operation: 'loom.status', requestId, error: { code: 'loom.task_not_found', message: 'gone' } }), EXIT_CODES.outcomeIndeterminate, 'loom_exit_mismatch', true],
      ['reject without a code', reply({ ok: false, operation: 'loom.status', requestId, error: { message: 'gone' } }), EXIT_CODES.rejection, 'loom_rejection_malformed', true],
      ['disabled feature', reply({ ok: false, operation: 'loom.status', requestId, error: { code: 'task.feature_disabled', message: 'disabled' } }), EXIT_CODES.featureDisabled, 'task.feature_disabled', false],
      ['indeterminate rejection', reply({ ok: false, operation: 'loom.status', requestId, error: { code: 'builtin_tool.outcome_indeterminate', message: 'unknown' } }), EXIT_CODES.outcomeIndeterminate, 'builtin_tool.outcome_indeterminate', true],
      ['matching rejection', reply({ ok: false, operation: 'loom.status', requestId, error: { code: 'loom.claim_fence_stale', message: 'stale' } }), EXIT_CODES.rejection, 'loom.claim_fence_stale', false],
    ]
    for (const [label, stdout, exitCode, expectedCode, expectedUnknown] of scenarios) {
      const { result } = await runOnce(current, planned, stdout, exitCode)
      assert.equal(result.code, expectedCode, `${label}: ${result.code}`)
      assert.equal(result.indeterminate, expectedUnknown, `${label} indeterminate`)
      assert.equal(result.isError, expectedUnknown || expectedCode !== 'ok', `${label} isError`)
    }

    // The one fully valid shape is still a success.
    const { result: ok } = await runOnce(current, planned, reply({ ok: true, operation: 'loom.status', requestId, result: { planId: 'p' } }), EXIT_CODES.ok)
    assert.equal(ok.isError, false)
    assert.equal(ok.indeterminate, false)
    assert.equal(ok.code, 'ok')
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

test('10 · unreadable output is unknown even on a clean exit', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.inspect', input: { taskId: 't1' } })
    for (const stdout of [null, '', 'not json', '{"ok":', '[]']) {
      for (const exitCode of [EXIT_CODES.ok, EXIT_CODES.rejection]) {
        const { result } = await runOnce(current, planned, stdout, exitCode)
        assert.equal(result.isError, true)
        assert.equal(result.indeterminate, true, 'Core may already have committed the operation')
        assert.equal(result.code, 'builtin_tool.invalid_output')
      }
    }
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 11 · byte accounting and multibyte decoding
// ---------------------------------------------------------------------------

test('11 · a multibyte character split across stdout chunks is decoded, not corrupted', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.status' })
    const body = reply({
      ok: true,
      operation: 'loom.status',
      requestId: planned.plan.requestId,
      result: { note: '验收通过 — 报告已提交' },
    })
    const bytes = Buffer.from(body, 'utf8')
    const firstNonAscii = bytes.findIndex((byte) => byte >= 0x80)
    assert.ok(firstNonAscii > 0, 'the fixture must contain multibyte text')
    const cut = firstNonAscii + 1 // inside the first multibyte sequence
    const fake = fakeSpawn()
    fake.onEnd((_record, emit) => {
      emit('stdout', bytes.subarray(0, cut))
      emit('stdout', bytes.subarray(cut, cut + 2))
      emit('stdout', bytes.subarray(cut + 2))
      emit('close', EXIT_CODES.ok)
    })
    const result = await runInvocation({ spawn: fake.spawn, plan: planned.plan, timeoutMs: 5_000 })
    assert.equal(result.isError, false, result.text)
    assert.equal(result.indeterminate, false)
    assert.match(result.text, /验收通过 — 报告已提交/)
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

test('12 · an oversized JSON stdin payload is refused before any child exists', async () => {
  const current = fixture()
  try {
    // MAX_STDIN_BYTES/3 CJK characters are MAX_STDIN_BYTES *bytes* plus the rest of the JSON, so a
    // character-count budget would have let this through.
    const oversized = plan(current, {
      operation: 'loom.plan',
      input: {
        goal: '验'.repeat(Math.ceil(MAX_STDIN_BYTES / 3) + 64),
        criteria: [{ criterionId: 'c1', text: 'x' }],
        tasks: [{ taskId: 't1', title: 'y' }],
      },
    })
    assert.equal(oversized.ok, false)
    assert.equal(oversized.code, 'loom_input_too_large')
    assert.equal('plan' in oversized, false, 'an oversized call has no invocation to spawn')

    // A payload that fits in bytes is accepted, and its stdin is exactly the parameter JSON.
    const fitting = plan(current, {
      operation: 'loom.plan',
      input: {
        goal: '验'.repeat(100),
        criteria: [{ criterionId: 'c1', text: 'x' }],
        tasks: [{ taskId: 't1', title: 'y' }],
      },
    })
    assert.equal(fitting.ok, true)
    assert.ok(Buffer.byteLength(fitting.plan.stdin, 'utf8') <= MAX_STDIN_BYTES)
    assert.equal(JSON.parse(fitting.plan.stdin).goal.length, 100)
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 14 · workspace write/read/send parameters and the managed stdin budget
// ---------------------------------------------------------------------------

/** One read page in the exact shape Core's `render_page` emits for a completed read. */
function readPage(result, extra = {}) {
  return JSON.stringify({
    requestId: 'wrpc_' + '1'.repeat(64), state: 'completed', runId: 'run', sessionId: 'session',
    attempt: 1, deadlineUnixMs: 10_000, lastSeq: 2, nextAfterSeq: 2, hasMore: false,
    outputBytes: 0, omittedBytes: 0, archives: [],
    events: [
      { seq: 1, body: { kind: 'accepted' } },
      { seq: 2, body: { kind: 'completed', result } },
    ],
    ...extra,
  })
}

function readResult(result) {
  return { isError: false, code: 'ok', text: readPage(result), indeterminate: false }
}

/** An in-memory filesystem seam: no real directory, no real child. */
function fakeMaterializeFs(options = {}) {
  const directory = options.directory ?? '/run-tmp'
  const files = new Map(options.files ?? [])
  return {
    files,
    canonicalDirectory(path) {
      if (options.directoryVisible === false) return null
      return path === directory ? directory : null
    },
    createExclusive(path, bytes) {
      if (options.createFails) throw Object.assign(new Error('create failed'), { code: options.createFails })
      if (files.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      files.set(path, Buffer.from(bytes))
    },
    readRegularFile(path) {
      return files.get(path) ?? null
    },
    canonicalFile(path) {
      if (options.fileEscape) return `/elsewhere/${path.split('/').pop()}`
      return files.has(path) ? path : null
    },
  }
}

test('14 · a 1 MiB workspace write fits the managed stdin budget and one byte more is refused', () => {
  const current = fixture()
  try {
    const exact = Buffer.alloc(MAX_WRITE_BYTES, 0x41)
    const planned = plan(current, {
      operation: 'loom.workspace.write',
      input: { workspaceId: 'workspace-1', path: 'deliverables/report.docx', data: exact.toString('base64') },
    })
    assert.equal(planned.ok, true, planned.code)
    assert.deepEqual([...planned.plan.argv], ['workspace', 'write'])
    assert.ok(
      Buffer.byteLength(planned.plan.stdin, 'utf8') <= MAX_STDIN_BYTES,
      'a protocol-maximum write must fit the managed stdin budget',
    )
    assert.equal(Buffer.from(JSON.parse(planned.plan.stdin).data, 'base64').length, MAX_WRITE_BYTES)

    // The bridge refuses an over-limit body from its length alone, before a child exists.
    const oversized = plan(current, {
      operation: 'loom.workspace.write',
      input: { workspaceId: 'workspace-1', path: 'out/big.bin', data: Buffer.alloc(MAX_WRITE_BYTES + 1, 0x41).toString('base64') },
    })
    assert.equal(oversized.ok, false)
    assert.equal(oversized.code, 'loom_workspace_write_data_too_large')
    assert.equal('plan' in oversized, false)

    // A write is one relative path plus complete base64; nothing else is reachable.
    assert.match(validateLoomParams({ operation: 'loom.workspace.write', input: { workspaceId: 'w', path: '../x', data: 'eA==' } }).code, /loom_workspace_path_parent_escape/u)
    assert.match(validateLoomParams({ operation: 'loom.workspace.write', input: { workspaceId: 'w', path: '.git/HEAD', data: 'eA==' } }).code, /loom_workspace_path_git_metadata/u)
    assert.match(validateLoomParams({ operation: 'loom.workspace.write', input: { workspaceId: 'w', path: 'out/a', data: 'not-base64' } }).code, /loom_workspace_write_data_not_base64/u)
    for (const key of ['mode', 'append', 'delete', 'outputPath', 'command']) {
      assert.match(
        validateLoomParams({ operation: 'loom.workspace.write', input: { workspaceId: 'w', path: 'out/a', data: 'eA==', [key]: 'x' } }).code,
        new RegExp(`loom_input_not_allowed:${key}`, 'u'),
      )
    }
    // Exactly 1 MiB of decoded bytes is the ceiling, from the length alone.
    assert.equal(workspaceWriteDataProblem(Buffer.alloc(MAX_WRITE_BYTES, 1).toString('base64')), null)
    assert.equal(workspaceWriteDataProblem(Buffer.alloc(MAX_WRITE_BYTES + 1, 1).toString('base64')), 'write_data_too_large')
    // A read path may name Git metadata; only a write target may not.
    assert.equal(workspacePathProblem('.git/HEAD', { write: false }), null)
    assert.equal(workspacePathProblem('.git/HEAD', { write: true }), 'path_git_metadata')
    assert.equal(workspacePathProblem('a//b', { write: false }), 'path_empty_segment')
    assert.equal(workspacePathProblem('dir\\file', { write: false }), 'path_not_relative')
  } finally { rm(current.root, { recursive: true, force: true }) }
})

test('15 · an untruncated read becomes one durable local file under the attachment output root', () => {
  const payload = Buffer.from('UEsDBBQAAAAIAA==', 'base64')
  const sha = createHash('sha256').update(payload).digest('hex')
  const expectedName = `${MATERIALIZED_PREFIX}${sha.slice(0, 16)}.docx`
  // The seam joins with the platform separator, exactly like the production implementation.
  const outputRoot = resolve('/attachments/camp-1')
  const runTmp = resolve('/run-tmp')
  const expectedTarget = join(outputRoot, expectedName)
  const wholeRead = () => readResult({ kind: 'read', encoding: 'base64', data: payload.toString('base64'), offset: 0, truncated: false })

  // 1. A whole read is materialized under the run directory with a content-addressed name.
  const fsApi = fakeMaterializeFs({ directory: outputRoot })
  const first = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'deliverables/report.docx', attachmentOutputRoot: outputRoot, fsApi,
  })
  assert.equal(first.localFile.path, expectedTarget)
  assert.equal(first.localFile.bytes, payload.length)
  assert.equal(first.localFile.sha256, sha)
  assert.ok(fsApi.files.get(expectedTarget).equals(payload), 'the copy holds the exact bytes')
  assert.match(first.text, /local file: .*loom-read-[0-9a-f]{16}\.docx/u)
  assert.match(first.text, /thread\.message\.send files/u)

  // 2. The same bytes map to the same name and are reused, never re-written.
  const again = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'deliverables/report.docx', attachmentOutputRoot: outputRoot, fsApi,
  })
  assert.equal(again.localFile.path, first.localFile.path)
  assert.match(again.text, /already materialized/u)

  // 3. A name already holding different bytes is a conflict, not an overwrite.
  const conflictFs = fakeMaterializeFs({ directory: outputRoot, files: [[expectedTarget, Buffer.from('different')]] })
  const conflict = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'deliverables/report.docx', attachmentOutputRoot: outputRoot, fsApi: conflictFs,
  })
  assert.equal(conflict.localFile, undefined)
  assert.match(conflict.text, /loom_materialize_conflict/u)
  assert.equal(conflictFs.files.get(expectedTarget).toString(), 'different')

  // 4. Nothing is materialized without a real output root, a whole page, or a contained result.
  const noRoot = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'out.docx', attachmentOutputRoot: undefined, fsApi,
  })
  assert.equal(noRoot.localFile, undefined)
  assert.match(noRoot.text, /loom_attachment_output_unavailable/u)
  const relativeRoot = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'out.docx', attachmentOutputRoot: 'relative/attachments', fsApi,
  })
  assert.match(relativeRoot.text, /loom_attachment_output_unavailable/u)
  // The retired run directory is NOT a fallback: a readback with only LOOM_RUN_TMP writes nothing.
  const runTmpOnly = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'out.docx',
    attachmentOutputRoot: undefined, fsApi: fakeMaterializeFs({ directory: runTmp }), runTmp,
  })
  assert.equal(runTmpOnly.localFile, undefined, 'run-tmp must never receive a durable copy')
  assert.match(runTmpOnly.text, /loom_attachment_output_unavailable/u)
  assert.equal(runTmpOnly.text.includes('local file:'), false)
  const truncated = materializeReadBack({
    operation: MATERIALIZE_OPERATION,
    result: readResult({ kind: 'read', encoding: 'base64', data: payload.toString('base64'), offset: 0, truncated: true }),
    requestedPath: 'out.docx', attachmentOutputRoot: outputRoot, fsApi,
  })
  assert.equal(truncated.localFile, undefined)
  assert.match(truncated.text, /loom_read_truncated/u)
  const escaped = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'out.docx', attachmentOutputRoot: outputRoot,
    fsApi: fakeMaterializeFs({ directory: outputRoot, fileEscape: true }),
  })
  assert.equal(escaped.localFile, undefined)
  assert.match(escaped.text, /loom_materialize_escaped/u)
  // A page from a nonzero offset is one slice of the file, never the whole file: it stays a note.
  const offsetPage = materializeReadBack({
    operation: MATERIALIZE_OPERATION,
    result: readResult({ kind: 'read', encoding: 'base64', data: payload.toString('base64'), offset: 1024, truncated: false }),
    requestedPath: 'out.docx', attachmentOutputRoot: outputRoot, fsApi,
  })
  assert.equal(offsetPage.localFile, undefined, 'a nonzero-offset read must not become a complete file')
  assert.match(offsetPage.text, /loom_read_offset_nonzero/u)
  assert.match(offsetPage.text, /No local attachment copy/u)
  assert.equal(fsApi.files.size, 1, 'only the whole read produced a copy')
  const createFails = materializeReadBack({
    operation: MATERIALIZE_OPERATION, result: wholeRead(), requestedPath: 'out.docx', attachmentOutputRoot: outputRoot,
    fsApi: fakeMaterializeFs({ directory: outputRoot, createFails: 'EACCES' }),
  })
  assert.equal(createFails.localFile, undefined)
  assert.match(createFails.text, /loom_materialize_failed/u)

  // 5. A failed operation and every other operation pass through untouched.
  const failed = { isError: true, code: 'path_rejected', text: 'rejected', indeterminate: false }
  assert.equal(materializeReadBack({ operation: MATERIALIZE_OPERATION, result: failed, requestedPath: 'a.docx', attachmentOutputRoot: '/attachments/camp-1', fsApi }), failed)
  const other = { isError: false, code: 'ok', text: '{"kind":"list"}', indeterminate: false }
  assert.equal(materializeReadBack({ operation: 'loom.workspace.list', result: other, requestedPath: 'a.docx', attachmentOutputRoot: '/attachments/camp-1', fsApi }), other)

  // 6. The model never names the output: only a safe extension of the requested path survives.
  assert.equal(materializedExtension('deliverables/report.docx'), '.docx')
  assert.equal(materializedExtension('deliverables/REPORT.DOCX'), '.docx')
  assert.equal(materializedExtension('payload.exe'), '.bin')
  assert.equal(materializedExtension('payload.ps1'), '.bin')
  assert.equal(materializedExtension('payload'), '.bin')
  assert.equal(materializedExtension('../../etc/passwd'), '.bin')
  assert.equal(materializedExtension('a/b.tar.gz'), '.gz')
  assert.equal(materializedExtension(undefined), '.bin')
  assert.equal(readPayload(readPage({ kind: 'read', encoding: 'utf8', text: 'hello', offset: 0, truncated: false })).ok, true)
  assert.equal(readPayload('not json').code, 'loom_read_result_unparsable')
  assert.equal(readPayload(readPage({ kind: 'read', encoding: 'base64', data: 'eA', offset: 0, truncated: false })).code, 'loom_read_result_malformed')
  assert.equal(readPayload(readPage({ kind: 'read', encoding: 'base64', data: 'eA==', offset: 0, truncated: false }, { state: 'running' })).code, 'loom_read_not_completed:running')
  assert.equal(readPayload(readPage({ kind: 'read', encoding: 'base64', data: 'eA==', offset: 64, truncated: false })).code, 'loom_read_offset_nonzero')
  assert.equal(readPayload(readPage({ kind: 'read', encoding: 'utf8', text: 'tail', offset: 5, truncated: false })).code, 'loom_read_offset_nonzero')
  assert.equal(readPayload('').code, 'loom_read_result_missing')
})

test('15b · the production materialization seam writes one private file and never overwrites', async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), 'loom-readback-output-'))
  const runTmp = mkdtempSync(join(tmpdir(), 'loom-readback-run-tmp-'))
  try {
    const bytes = Buffer.from('fixture-docx-bytes-for-one-run', 'utf8')
    const result = readResult({ kind: 'read', encoding: 'base64', data: bytes.toString('base64'), offset: 0, truncated: false })
    const first = materializeReadBack({ operation: MATERIALIZE_OPERATION, result, requestedPath: 'out/report.docx', attachmentOutputRoot: outputRoot })
    assert.ok(first.localFile, first.text)
    assert.equal(readFileSync(first.localFile.path).equals(bytes), true, 'the copy is byte-identical')
    assert.equal(statSync(first.localFile.path).isFile(), true)
    assert.equal(first.localFile.path.endsWith('.docx'), true)
    assert.equal(resolve(first.localFile.path).startsWith(resolve(outputRoot)), true, 'the copy lives in the attachment output root')
    assert.equal(resolve(first.localFile.path).startsWith(resolve(runTmp)), false, 'the copy never lives in run-tmp')
    if (process.platform !== 'win32') assert.equal(statSync(first.localFile.path).mode & 0o777, 0o600)
    // A retry reuses the identical copy instead of failing or rewriting it.
    const again = materializeReadBack({ operation: MATERIALIZE_OPERATION, result, requestedPath: 'out/report.docx', attachmentOutputRoot: outputRoot })
    assert.equal(again.localFile.path, first.localFile.path)
    assert.match(again.text, /already materialized/u)
    // A different payload never reuses this name.
    const other = readResult({ kind: 'read', encoding: 'base64', data: Buffer.from('another payload').toString('base64'), offset: 0, truncated: false })
    const second = materializeReadBack({ operation: MATERIALIZE_OPERATION, result: other, requestedPath: 'out/report.docx', attachmentOutputRoot: outputRoot })
    assert.notEqual(second.localFile.path, first.localFile.path)
    assert.equal(existsSync(first.localFile.path) && existsSync(second.localFile.path), true)
    // A real symlink standing where the copy would go is refused, never followed.
    const sha = createHash('sha256').update(bytes).digest('hex')
    const linkedName = `${MATERIALIZED_PREFIX}${sha.slice(0, 16)}.md`
    const outside = join(outputRoot, 'outside-target.txt')
    writeFileSync(outside, 'outside secret\n', 'utf8')
    let linked = false
    try {
      symlinkSync(outside, join(outputRoot, linkedName), 'file')
      linked = true
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    }
    if (linked) {
      const linkResult = materializeReadBack({ operation: MATERIALIZE_OPERATION, result, requestedPath: 'out/report.md', attachmentOutputRoot: outputRoot })
      assert.equal(linkResult.localFile, undefined)
      assert.match(linkResult.text, /loom_materialize_conflict/u)
      assert.equal(readFileSync(outside, 'utf8'), 'outside secret\n')
    }
    // Deleting the retired run directory cannot touch the durable copy.
    await rm(runTmp, { recursive: true, force: true })
    assert.equal(existsSync(first.localFile.path), true, 'the durable copy survives run-tmp deletion')
    assert.equal(readFileSync(first.localFile.path).equals(bytes), true)
    // A replay of the same read reuses the same durable name instead of writing again.
    const replay = materializeReadBack({ operation: MATERIALIZE_OPERATION, result, requestedPath: 'out/report.docx', attachmentOutputRoot: outputRoot })
    assert.equal(replay.localFile.path, first.localFile.path)
    assert.match(replay.text, /already materialized/u)
  } finally {
    await rm(outputRoot, { recursive: true, force: true })
    await rm(runTmp, { recursive: true, force: true })
  }
})

test('16 · thread.message.send is the ordinary attachment path for a materialized file', async () => {
  const current = fixture()
  const outputRoot = mkdtempSync(join(tmpdir(), 'loom-send-path-'))
  try {
    // The bridge materialized this exact file into this Run's attachment output root.
    const localFile = join(outputRoot, `${MATERIALIZED_PREFIX}0123456789abcdef.docx`)
    writeFileSync(localFile, 'docx-bytes', 'utf8')
    const materialized = { root: outputRoot, files: new Set([localFile]) }
    const planned = plan(current, { operation: 'thread.message.send', input: { body: 'Delivery attached.', files: [localFile] } },
      { baseEnv: { PATH: '/usr/bin', [CLI_ENV]: current.cliPath, [ATTACHMENT_OUTPUT_DIR_ENV]: outputRoot }, materialized })
    assert.equal(planned.ok, true, planned.code)
    assert.deepEqual([...planned.plan.argv], ['send'], 'the fixed CLI word is the one group-send verb')
    assert.deepEqual(JSON.parse(planned.plan.stdin), { body: 'Delivery attached.', files: [localFile] })

    // Authority is never claimable from the payload, and no undeclared key is reachable.
    for (const key of ['agentRunId', 'runId', 'botId', 'missionId', 'campId', 'creatorId', 'commandId', 'requestId', 'executionEpoch', 'workspaceReal', 'logPath']) {
      const expected = AUTHORITY_INPUT_KEYS.includes(key) ? /loom_authority_not_allowed/u : /loom_input_not_allowed/u
      assert.match(
        validateLoomParams({ operation: 'thread.message.send', input: { [key]: 'forged' } }).code,
        expected,
        `${key} must be refused`,
      )
    }
    for (const key of ['file', 'filePath', 'paths', 'attachments', 'taskId', 'threadId']) {
      assert.match(
        validateLoomParams({ operation: 'thread.message.send', input: { [key]: 'x' } }).code,
        new RegExp(`loom_input_not_allowed:${key}`, 'u'),
        `${key} is not a catalog key`,
      )
    }
    // No shape no authority could accept reaches a child.
    assert.equal(validateLoomParams({ operation: 'thread.message.send', input: {} }).ok, true)
    assert.equal(validateLoomParams({ operation: 'thread.message.send', input: { files: [] } }).ok, true)
    assert.match(validateLoomParams({ operation: 'thread.message.send', input: { files: ['../escape.docx'] } }).code, /loom_send_files_parent_escape/u)
    assert.match(validateLoomParams({ operation: 'thread.message.send', input: { files: ['a\u0000b'] } }).code, /loom_send_files_nul_byte/u)
    assert.match(validateLoomParams({ operation: 'thread.message.send', input: { files: 'a.docx' } }).code, /loom_send_files_not_array/u)
    assert.match(validateLoomParams({ operation: 'thread.message.send', input: { files: Array.from({ length: 11 }, (_, index) => `f${index}.docx`) } }).code, /loom_send_files_too_many/u)
    assert.equal(attachmentFilesProblem([localFile], { attachmentOutputRoot: outputRoot, materialized }), null)
    // An absolute file this bridge never materialized is refused, even inside the output root.
    assert.equal(attachmentFilesProblem([localFile], { attachmentOutputRoot: outputRoot, materialized: null }), 'path_not_allowed')
    assert.equal(attachmentFilesProblem([localFile], { attachmentOutputRoot: outputRoot, materialized: { root: outputRoot, files: new Set() } }), 'path_not_allowed')
    assert.equal(attachmentFilesProblem(['deliverables/report.docx']), null, 'a relative path needs no run directory')
  } finally {
    await rm(current.root, { recursive: true, force: true })
    await rm(outputRoot, { recursive: true, force: true })
  }
})

test('16b · a send attachment is workspace-relative or a file this bridge materialized', async () => {
  const current = fixture()
  const outputRoot = mkdtempSync(join(tmpdir(), 'loom-send-output-'))
  const outside = mkdtempSync(join(tmpdir(), 'loom-send-outside-'))
  try {
    const delivered = join(outputRoot, `${MATERIALIZED_PREFIX}0123456789abcdef.docx`)
    writeFileSync(delivered, 'docx-bytes', 'utf8')
    // A real file in the same output root that the bridge never wrote: an ordinary host path.
    const foreign = join(outputRoot, 'someone-elses.docx')
    writeFileSync(foreign, 'foreign-bytes', 'utf8')
    const secret = join(outside, 'secret.docx')
    writeFileSync(secret, 'secret-bytes', 'utf8')
    const materialized = { root: outputRoot, files: new Set([delivered]) }
    const env = { PATH: '/usr/bin', [CLI_ENV]: current.cliPath, [ATTACHMENT_OUTPUT_DIR_ENV]: outputRoot, [RUN_TMP_ENV]: outputRoot }
    const send = (files, baseEnv = env, materializedFiles = materialized) =>
      plan(current, { operation: 'thread.message.send', input: { files } }, { baseEnv, materialized: materializedFiles })
    const refused = (files, baseEnv = env, materializedFiles = materialized) => {
      const outcome = send(files, baseEnv, materializedFiles)
      assert.equal(outcome.ok, false, `${JSON.stringify(files)} must be refused`)
      assert.equal(outcome.code, 'loom_send_path_not_allowed', `${JSON.stringify(files)} code`)
      assert.equal('plan' in outcome, false, 'no child is planned for a refused path')
    }
    // The generated copy and every workspace-relative path are accepted.
    assert.equal(send([delivered]).ok, true, send([delivered]).code)
    assert.equal(send(['deliverables/report.docx']).ok, true)
    assert.equal(send(['deliverables/report.docx'], { PATH: '/usr/bin', [CLI_ENV]: current.cliPath }).ok, true)
    // Any other absolute host path is refused: outside the output root, an output-root file the bridge
    // never materialized, the directory itself, a name that is not a real file, and a Host with no
    // usable attachment output root at all.
    refused([secret])
    refused([delivered, secret])
    refused([foreign])
    refused([join(outputRoot, 'never-written.docx')])
    refused([delivered, foreign])
    refused([outputRoot])
    refused([join(outputRoot, 'missing.docx')])
    refused([resolve(outputRoot, '..', 'escape.docx')])
    // A registry that says "materialized" without the Host naming that same root is not authority.
    refused([delivered], { PATH: '/usr/bin', [CLI_ENV]: current.cliPath, [ATTACHMENT_OUTPUT_DIR_ENV]: join(outputRoot, 'elsewhere') },
      { root: join(outputRoot, 'elsewhere'), files: new Set([delivered]) })
    // A Host that handed this bridge no output root at all has nothing to compare against.
    refused([delivered], { PATH: '/usr/bin', [CLI_ENV]: current.cliPath }, null)
    // An empty registry is an empty allow-list, never "everything in the root".
    refused([delivered], env, null)
    // A canonical output root that no longer exists refuses, even when the registry names it.
    refused([delivered], env, { root: join(outputRoot, 'gone'), files: new Set([delivered]) })
    // A registry that holds a different file refuses this one.
    refused([delivered], env, { root: outputRoot, files: new Set([foreign]) })
    // run-tmp is no longer an absolute-send authority: a file under LOOM_RUN_TMP that the bridge
    // materialized nowhere is refused even though run-tmp is canonical.
    const runTmpOnlyDir = mkdtempSync(join(tmpdir(), 'loom-send-run-tmp-only-'))
    try {
      const runTmpFile = join(runTmpOnlyDir, `${MATERIALIZED_PREFIX}0123456789abcdef.docx`)
      writeFileSync(runTmpFile, 'docx-bytes', 'utf8')
      refused([runTmpFile], { PATH: '/usr/bin', [CLI_ENV]: current.cliPath, [RUN_TMP_ENV]: runTmpOnlyDir })
    } finally {
      await rm(runTmpOnlyDir, { recursive: true, force: true })
    }
    // A symlink inside the output root is a host path this bridge never follows.
    let linked = false
    try {
      symlinkSync(secret, join(outputRoot, 'link.docx'), 'file')
      linked = true
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    }
    if (linked) refused([join(outputRoot, 'link.docx')])
    // The existing shape, count, NUL and parent checks still answer first.
    assert.equal(send(['../escape.docx']).code, 'loom_send_files_parent_escape')
    assert.equal(send(['a\u0000b']).code, 'loom_send_files_nul_byte')
    assert.equal(send(Array.from({ length: 11 }, (_, index) => `${index}.docx`)).code, 'loom_send_files_too_many')
  } finally {
    await rm(current.root, { recursive: true, force: true })
    await rm(outputRoot, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('15c · the extension wiring resolves the requested path and LOOM_ATTACHMENT_OUTPUT_DIR in one place', () => {
  const outputRoot = resolve('/attachments/camp-1')
  const fsApi = fakeMaterializeFs({ directory: outputRoot })
  const result = readResult({ kind: 'read', encoding: 'base64', data: Buffer.from('docx-bytes').toString('base64'), offset: 0, truncated: false })
  const recorded = []
  const delivered = applyReadbackForCall({
    operation: MATERIALIZE_OPERATION,
    result,
    params: { operation: MATERIALIZE_OPERATION, input: { workspaceId: 'w', path: 'deliverables/report.docx' } },
    env: { [ATTACHMENT_OUTPUT_DIR_ENV]: outputRoot },
    recordMaterialized: (root, file) => recorded.push([root, file]),
    fsApi,
  })
  assert.ok(delivered.localFile, delivered.text)
  assert.equal(delivered.localFile.path.endsWith('.docx'), true)
  assert.deepEqual(recorded, [[outputRoot, delivered.localFile.path]], 'the written file becomes the only sendable absolute path')
  // A readback that produced no file records nothing.
  const recordedAfterMiss = []
  applyReadbackForCall({
    operation: 'loom.workspace.list',
    result: { isError: false, code: 'ok', text: '{"kind":"list"}', indeterminate: false },
    params: { operation: 'loom.workspace.list', input: {} },
    env: { [ATTACHMENT_OUTPUT_DIR_ENV]: outputRoot },
    recordMaterialized: (root, file) => recordedAfterMiss.push([root, file]),
    fsApi,
  })
  assert.deepEqual(recordedAfterMiss, [])
  // No output root, no local copy — and the model still sees the read result.
  const unwired = applyReadbackForCall({
    operation: MATERIALIZE_OPERATION,
    result,
    params: { operation: MATERIALIZE_OPERATION, input: { workspaceId: 'w', path: 'deliverables/report.docx' } },
    env: {},
    fsApi,
  })
  assert.equal(unwired.localFile, undefined)
  assert.match(unwired.text, /loom_attachment_output_unavailable/u)
  // A malformed parameter object can never select a path.
  const noInput = applyReadbackForCall({ operation: MATERIALIZE_OPERATION, result, params: 'not-an-object', env: { [ATTACHMENT_OUTPUT_DIR_ENV]: outputRoot }, fsApi })
  assert.equal(noInput.localFile !== undefined, true, 'extension falls back to .bin rather than failing')
  assert.equal(noInput.localFile.path.endsWith('.bin'), true)
})

test('17 · the managed bridge mirrors Core catalog keys for every bridged operation', () => {
  const fields = loomToolParameters().properties.input
  for (const operation of loomOperations(CONTRACTS)) {
    assert.deepEqual(
      [...operationInputKeys(CONTRACTS, operation)].sort(),
      Object.keys(CONTRACTS[operation].properties).sort(),
      `${operation} keys must mirror Core's catalog exactly`,
    )
  }
  assert.deepEqual([...operationInputKeys(CONTRACTS, 'loom.workspace.write')].sort(), ['data', 'path', 'requestId', 'timeoutMs', 'workspaceId'])
  assert.deepEqual([...operationInputKeys(CONTRACTS, 'thread.message.send')].sort(), ['body', 'files', 'mentionUser', 'publicOnly', 'to'])
  // Provider-facing: every workspace key is a bare scalar, while Core's catalog keeps the metadata.
  for (const key of WORKSPACE_PROVIDER_KEYS) {
    const catalog = Object.values(CONTRACTS).map(schema => schema.properties[key]).find(property => property)
    assert.deepEqual(fields.properties[key], { type: catalog.type }, `${key} is a provider scalar`)
  }
  assert.equal(fields.properties.data.maxLength, undefined)
  assert.equal(CONTRACTS['loom.workspace.write'].properties.data.maxLength, 1_398_104)
  assert.equal(fields.properties.path.minLength, undefined)
  assert.equal(CONTRACTS['loom.workspace.read'].properties.path.minLength, 1)
  assert.equal(fields.properties.files.maxItems, 10)
  assert.equal(fields.properties.workspaceId.maxLength, undefined)
  assert.equal(CONTRACTS['loom.workspace.list'].properties.workspaceId.maxLength, 128)
  // Original operations are not projected: their published schemas are Core's, byte for byte.
  assert.deepEqual(fields.properties.tasks, CONTRACTS['loom.plan'].properties.tasks)
  assert.deepEqual(fields.properties.relativePath, CONTRACTS['loom.evidence'].properties.relativePath)
  assert.deepEqual(fields.properties.criteria, CONTRACTS['loom.plan'].properties.criteria)
})

test('17b · shallow workspace schemas are a provider-compatibility projection, not looser validation', () => {
  const fields = loomToolParameters().properties.input
  // Only `{ type }` survives for a workspace key: no nested or validation-heavy metadata at all.
  const VALIDATION_METADATA = ['minimum', 'maximum', 'default', 'format', 'minLength', 'maxLength', 'pattern', 'description', 'items']
  for (const key of WORKSPACE_PROVIDER_KEYS) {
    assert.deepEqual(Object.keys(fields.properties[key]), ['type'], `${key} carries the type only`)
    for (const metadata of VALIDATION_METADATA) {
      assert.equal(Object.hasOwn(fields.properties[key], metadata), false, `${key}.${metadata} is not provider-facing`)
    }
  }
  assert.deepEqual(
    WORKSPACE_PROVIDER_KEYS.map(key => [key, fields.properties[key].type]),
    [['workspaceId', 'string'], ['path', 'string'], ['limit', 'integer'], ['offset', 'integer'],
      ['maxBytes', 'integer'], ['data', 'string'], ['requestId', 'string'], ['timeoutMs', 'integer'],
      ['toolId', 'string'], ['cwd', 'string'], ['afterSeq', 'integer']],
  )
  // The projection is presentation only: Core's catalog metadata and the closed host checks stand.
  assert.equal(CONTRACTS['loom.workspace.read'].properties.offset.maximum, 18_446_744_073_709_551_616)
  assert.equal(CONTRACTS['loom.workspace.read'].properties.maxBytes.default, 65_536)
  assert.equal(CONTRACTS['loom.workspace.list'].properties.limit.maximum, 200)
  assert.equal(CONTRACTS['loom.workspace.list'].properties.requestId.format, 'uuid')
  assert.equal(CONTRACTS['loom.workspace.write'].properties.data.maxLength, 1_398_104)
  // `validateLoomParams` is unchanged: it still refuses a key the workspace operation never
  // declares, a missing required key, and a payload Core would reject — the shallow schema is not
  // a second validator and relaxes nothing on the wire.
  assert.equal(
    validateLoomParams({ operation: 'loom.workspace.read', input: { path: 'a', maximum: 1 } }).code,
    'loom_input_not_allowed:maximum',
  )
  assert.equal(validateLoomParams({ operation: 'loom.workspace.write', input: { path: 'a' } }).code, 'loom_input_required:data')
  assert.equal(validateLoomParams({ operation: 'loom.workspace.read', input: { path: '../x' } }).code, 'loom_workspace_path_parent_escape')
  assert.equal(
    validateLoomParams({ operation: 'loom.workspace.write', input: { path: 'a', data: 'not-base64' } }).code,
    'loom_workspace_write_data_not_base64',
  )
  // A range bound is Core's: the host bridge does not re-implement it from the projected schema.
  assert.equal(validateLoomParams({ operation: 'loom.workspace.read', input: { path: 'a', maxBytes: 1_048_577 } }).ok, true)
})

// ---------------------------------------------------------------------------
// 13 · a child that never confirms termination
// ---------------------------------------------------------------------------

test('13 · an aborted child that never closes is reported as unknown, not as a clean cancellation', async () => {
  const current = fixture()
  try {
    const planned = plan(current, { operation: 'loom.submit', input: { taskId: 't1', evidenceIds: ['e1'] } })
    const fake = fakeSpawn({ killEmitsClose: false })
    const controller = new AbortController()
    const started = Date.now()
    const promise = runInvocation({
      spawn: fake.spawn,
      plan: planned.plan,
      signal: controller.signal,
      timeoutMs: 5_000,
      killConfirmMs: 40,
    })
    controller.abort()
    const result = await promise
    assert.equal(result.isError, true)
    assert.equal(result.indeterminate, true)
    assert.equal(result.code, 'loom_kill_unconfirmed')
    assert.equal(fake.calls.length, 1, 'no automatic retry with a fresh request id')
    assert.equal(fake.calls[0].killed, true)
    assert.ok(Date.now() - started >= 30, 'the result must wait for the bounded kill confirmation')
    assert.equal(/\b\d{3,}\b/.test(result.text), false, 'no pid or other process fact is reported')
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 18 · the bounded read-only child
// ---------------------------------------------------------------------------

test('18 · subagent.run is one bounded read-only call with its own long budget', async () => {
  const current = fixture()
  try {
    // Positive: one task, fixed argv, stdin-only parameters, and the bridge request id.
    const planned = plan(current, {
      operation: 'loom.subagent.run',
      input: { task: 'Summarize the README.', focus: 'build only', timeoutSeconds: 90, maxSummaryChars: 2048 },
    })
    assert.equal(planned.ok, true)
    assert.deepEqual([...planned.plan.argv], ['loom', 'subagent-run'])
    assert.deepEqual(JSON.parse(planned.plan.stdin), {
      task: 'Summarize the README.', focus: 'build only', timeoutSeconds: 90, maxSummaryChars: 2048,
    })
    assert.equal(planned.plan.env[REQUEST_ID_ENV], planned.plan.requestId)

    // The one 120 s operation gets a bounded bridge window longer than Core's budget; every other
    // operation keeps the ordinary default.
    assert.equal(SUBAGENT_OPERATION, 'loom.subagent.run')
    assert.ok(SUBAGENT_TIMEOUT_MS > 120_000, 'the bridge must outlive the 120 s Core budget')
    assert.equal(invocationTimeoutMs('loom.subagent.run'), SUBAGENT_TIMEOUT_MS)
    assert.equal(invocationTimeoutMs('loom.status'), 60_000)

    // Closed input: no identity, no depth/model/cwd/tool parameter, and no null coercion.
    for (const refused of [
      {},
      { task: '' },
      { task: '   \n\t ' },
      { task: 'a'.repeat(16_385) },
      { task: 'é'.repeat(8_193) },
      { task: 't', focus: null },
      { task: 't', focus: 'é'.repeat(2_049) },
      { task: 't', timeoutSeconds: 0 },
      { task: 't', timeoutSeconds: 121 },
      { task: 't', timeoutSeconds: 1.5 },
      { task: 't', maxSummaryChars: 0 },
      { task: 't', maxSummaryChars: 8_193 },
      { task: 't', timeoutSeconds: null },
      { task: 't', maxSummaryChars: null },
      { task: 't', agentRunId: 'run-1' },
      { task: 't', depth: 1 },
      { task: 't', model: 'gpt-4' },
      { task: 't', cwd: '/' },
      { task: 't', toolId: 'shell.command' },
      { task: 't', childCallId: 'child-1' },
    ]) {
      assert.equal(
        validateLoomParams({ operation: 'loom.subagent.run', input: refused }).ok,
        false,
        JSON.stringify(refused).slice(0, 80),
      )
    }
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: '   \n\t ' } }).code, 'loom_subagent_task_empty')
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: 'a'.repeat(16_385) } }).code, 'loom_subagent_task_too_large')
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: 't', focus: 'x'.repeat(4_097) } }).code, 'loom_subagent_focus_too_large')
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: 't', timeoutSeconds: 121 } }).code, 'loom_subagent_timeout_invalid')
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: 't', maxSummaryChars: 0 } }).code, 'loom_subagent_max_summary_chars_invalid')
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: 't', agentRunId: 'run-1' } }).code, 'loom_authority_not_allowed:agentRunId')
    assert.equal(validateLoomParams({ operation: 'loom.subagent.run', input: { task: 't', model: 'gpt-4' } }).code, 'loom_input_not_allowed:model')

    // No grant at all still refuses before a child can exist.
    assert.equal(plan(current, { operation: 'loom.subagent.run', input: { task: 't' } }, { grant: null }).code, 'loom_grant_missing')

    // A pre-aborted call never spawns, even for the long operation.
    const aborted = fakeSpawn()
    const controller = new AbortController()
    controller.abort()
    const cancelled = await runInvocation({
      spawn: aborted.spawn,
      plan: planned.plan,
      signal: controller.signal,
      timeoutMs: 5_000,
    })
    assert.equal(cancelled.code, 'loom_cancelled')
    assert.equal(cancelled.indeterminate, false)
    assert.equal(aborted.calls.length, 0)

    // Every contracted terminal status is an ordinary successful result, never an error mapping.
    for (const status of ['completed', 'failed', 'cancelled', 'timed_out', 'budget_exceeded']) {
      const fake = fakeSpawn()
      const result = {
        childCallId: 'child-1',
        status,
        summary: 'bounded',
        usage: {
          inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
          costUsd: 0.01, contextTokens: 3, turns: 1,
        },
        artifactRef: null,
      }
      fake.onEnd((_record, emit) => {
        emit('stdout', JSON.stringify({
          contractVersion: 2, ok: true, operation: 'loom.subagent.run',
          requestId: planned.plan.requestId, result,
        }))
        emit('close', 0)
      })
      const outcome = await runInvocation({ spawn: fake.spawn, plan: planned.plan, timeoutMs: 5_000 })
      assert.equal(outcome.isError, false, status)
      assert.deepEqual(JSON.parse(outcome.text), result, status)
    }
  } finally {
    await rm(current.root, { recursive: true, force: true })
  }
})
