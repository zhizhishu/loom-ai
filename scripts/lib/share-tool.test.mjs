// LOOM V2 — managed `rovai_share_page` share bridge contract (pure helpers + injected runtime).
//
// Run (Root, from loom/): node --test scripts/lib/share-tool.test.mjs
//
// What this proves (no network, no model, no real CLI process, no user data):
//   1  the share tool reaches exactly three Core operations through fixed argv words — never
//      model text, never a shell;
//   2  the tool parameters are closed: {title, html, expiry}. There is no `confirmed` and no
//      owner/user/token/requestId key — the model can never pre-make the user's decision or
//      name the share owner;
//   3  the request id is deterministic over (Run, epoch, operation, toolCallId) and travels as
//      a per-child environment value, so concurrent calls cannot cross request ids;
//   4  a call only plans when the live grant is bound to this Run, still grants the tool, and
//      has not expired;
//   5  the page bytes go into one exclusive 0600 temp file under this Run's ROVAI_RUN_TMP, named
//      from the content digest, canonically re-checked so no symlink stands in for it, and the
//      file is removed when the flow ends;
//   6  the confirm dialog shows Core's composed title and message VERBATIM — the bridge refuses
//      a request result whose message lost the `rovai-share-confirm:<requestId>` marker;
//   7  a real `true` from the user mints through `share-page confirm`; `false`, an undefined
//      answer (timeout) or a missing UI never mints, and the pending request is cancelled;
//   8  managed-host registers the share tool only when the grant carries it; a workflow grant
//      without it keeps loading exactly as before;
//   9  the three operations the bridge invokes share Core's one managed request-id decision, so
//      `loom share-page …` answers with the managed envelope this bridge parses instead of the
//      bare business document (a missing entry is exactly the L10 `builtin_tool.invalid_output`).
//
// The Rust side mirrors the marker constant (`SHARE_CONFIRM_MARKER_PREFIX`) and the grant tool
// set (`file_grant.rs`); Core composes the dialog strings.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import managedHost from '../../crates/loom-core/src/pi/managed-host.ts'
import {
  FILE_GRANT_SCHEMA,
  LOOM_TOOL_NAME,
  WORKFLOW_CONTRACT_FILE,
} from '../../crates/loom-core/src/pi/managed-workflow-tool.ts'
import {
  DIALOG_CONFIRM_TIMEOUT_MS,
  FORBIDDEN_SHARE_INPUT_KEYS,
  MAX_SHARE_PAGE_BYTES,
  MAX_SHARE_TITLE_CHARS,
  SHARE_CANCEL_ARGV,
  SHARE_CONFIRM_ARGV,
  SHARE_CONFIRM_MARKER_PREFIX,
  SHARE_EXPIRIES,
  SHARE_PAGE_GRANT_SCHEMA,
  SHARE_PAGE_TOOL_NAME,
  SHARE_REQUEST_ARGV,
  SHARE_TEMP_PREFIX,
  deriveShareRequestId,
  executeSharePageTool,
  parseShareConfirmOutcome,
  parseShareRequestOutcome,
  planShareFollowUp,
  planSharePageInvocation,
  shareExpiryLabel,
  shareFs,
  shareGrantProblem,
  shareTempFileName,
  validateSharePageParams,
  writeShareTempFile,
} from '../../crates/loom-core/src/pi/managed-share-tool.ts'

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/** A grant document in the exact Core shape (workflow set + the share tool) and a temp CLI. */
function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loom-share-'))
  const cliPath = join(root, 'rovai.exe')
  writeFileSync(cliPath, 'fixture cli\n', 'utf8')
  const grant = {
    schema: FILE_GRANT_SCHEMA,
    runId: options.runId ?? 'run-share-1',
    botId: 'bot-share',
    executionEpoch: options.executionEpoch ?? 7,
    workspaceReal: root,
    allowedTools: options.allowedTools ?? ['read', 'write', 'edit', LOOM_TOOL_NAME, SHARE_PAGE_TOOL_NAME],
    expiresAtEpochMs: options.expiresAtEpochMs ?? Date.now() + 600_000,
    logPath: join(root, 'guard.jsonl'),
    claimId: options.claimId ?? 'claim-share-1',
    fenceGeneration: options.fenceGeneration ?? 1,
    leaseExpiresAtEpochMs: options.leaseExpiresAtEpochMs ?? Date.now() + 600_000,
    requiresClaim: options.requiresClaim ?? true,
  }
  return {
    root,
    cliPath,
    grant,
    binding: { agentRunId: grant.runId, executionEpoch: grant.executionEpoch },
    baseEnv: { [RUN_TMP]: join(root, 'run-tmp'), [CLI_ENV]: cliPath },
  }
}

const RUN_TMP = 'ROVAI_RUN_TMP'
const CLI_ENV = 'ROVAI_AGENT_CLI'

function planRequest(current, params, overrides = {}) {
  return planSharePageInvocation({
    toolCallId: Object.hasOwn(overrides, 'toolCallId') ? overrides.toolCallId : 'share-call-1',
    params,
    grant: Object.hasOwn(overrides, 'grant') ? overrides.grant : current.grant,
    binding: overrides.binding ?? current.binding,
    nowMs: overrides.nowMs ?? Date.now(),
    cliPath: overrides.cliPath ?? current.cliPath,
    baseEnv: overrides.baseEnv ?? current.baseEnv,
    fsApi: overrides.fsApi,
  })
}

/** A fake spawn that answers with the stage-aware responder. Records every invocation. */
function fakeSpawn() {
  const calls = []
  let responder = null
  const spawn = (command, args, spawnOptions) => {
    const record = { command, args: [...args], options: spawnOptions, stdin: '', stdinClosed: false }
    calls.push(record)
    const handlers = new Map()
    const emit = (event, payload) => {
      const handler = handlers.get(event)
      if (handler) handler(payload)
    }
    const child = {
      stdin: {
        write(chunk) { record.stdin += chunk },
        end() {
          record.stdinClosed = true
          if (responder) setImmediate(() => responder(record, emit, calls.length))
        },
        on() {},
      },
      stdout: { on(_event, handler) { handlers.set('stdout', handler) } },
      stderr: { on(_event, handler) { handlers.set('stderr', handler) } },
      on(event, handler) { handlers.set(event, handler) },
      kill() { emit('close', 137) },
    }
    return child
  }
  return { spawn, calls, onEnd(fn) { responder = fn } }
}

function envelope(plan, ok, result, exitCode = 0) {
  return {
    stdout: JSON.stringify({
      contractVersion: 2, ok, operation: plan.operation, requestId: plan.requestId,
      ...(ok ? { result } : { error: { code: result.code, message: result.message } }),
    }),
    exitCode,
  }
}

const PAGE = { title: '本周总结', html: '<html><body><h1>总结</h1></body></html>', expiry: '7d' }
const CORE_REQUEST_ID = 'f8d3a1c2-0000-4000-8000-000000000001'

/** Core's exact contract fixture, shared with the workflow test. */
const CORE_CONTRACT = JSON.parse(readFileSync(new URL('../fixtures/pi-workflow/core-input-contract.json', import.meta.url), 'utf8'))

/** The exact per-stage request id the bridge derives for one follow-up invocation. */
function stageRequestId(current, operation, toolCallId) {
  return deriveShareRequestId({
    runId: current.binding.agentRunId,
    executionEpoch: current.binding.executionEpoch,
    operation,
    toolCallId,
  })
}

function coreRequestResult() {
  return {
    requestId: CORE_REQUEST_ID,
    dialogTitle: '分享网页',
    dialogMessage: [
      '助手想把一个网页分享到公开链接，需要你确认。',
      `标题：${PAGE.title}`,
      '内容：单文件网页，约 1 KB，校验值 3a1f…',
      '有效期：7 天',
      '确认后将立即创建任何人可打开的链接；你可以随时在“我的分享”里停止。',
      `${SHARE_CONFIRM_MARKER_PREFIX}${CORE_REQUEST_ID}`,
    ].join('\n'),
    title: PAGE.title,
    expiry: '7d',
    sha256: '3a1f'.padEnd(64, '0'),
    byteSize: 1024,
  }
}

async function runFlow(current, options = {}) {
  const fake = fakeSpawn()
  const confirmAnswers = options.confirmAnswers ?? [true]
  const confirmSeen = []
  const unlinked = []
  const fsApi = shareFs()
  const recorded = {
    confirm(title, message) {
      confirmSeen.push({ title, message })
      return Promise.resolve(confirmAnswers.length ? confirmAnswers.shift() : false)
    },
  }
  fake.onEnd((record, emit, index) => {
    const stdin = JSON.parse(record.stdin)
    if (index === 1) {
      assert.deepEqual(record.args, [...SHARE_REQUEST_ARGV])
      assert.equal(stdin.title, PAGE.title)
      const answer = envelope({ operation: 'share.page.request', requestId: stageRequestId(current, 'share.page.request', options.toolCallId ?? 'share-call-1') },
        true, options.requestResult ?? coreRequestResult())
      emit('stdout', answer.stdout)
      emit('close', answer.exitCode)
      return
    }
    if (record.args[1] === 'confirm') {
      assert.equal(stdin.requestId, CORE_REQUEST_ID)
      const answer = options.confirmResult
        ?? envelope({ operation: 'share.page.confirm', requestId: stageRequestId(current, 'share.page.confirm', CORE_REQUEST_ID) }, true, {
          shareId: 'share-1', urlPath: '/s/fixed-token', expiresAt: null,
        })
      emit('stdout', answer.stdout)
      emit('close', answer.exitCode)
      return
    }
    assert.equal(record.args[1], 'cancel')
    assert.equal(stdin.requestId, CORE_REQUEST_ID)
    const answer = envelope({ operation: 'share.page.cancel', requestId: stageRequestId(current, 'share.page.cancel', CORE_REQUEST_ID) }, true, { cancelled: true })
    emit('stdout', answer.stdout)
    emit('close', answer.exitCode)
  })
  const result = await executeSharePageTool({
    toolCallId: options.toolCallId ?? 'share-call-1',
    params: options.params ?? PAGE,
    grant: current.grant,
    binding: current.binding,
    nowMs: Date.now(),
    cliPath: current.cliPath,
    baseEnv: current.baseEnv,
    spawn: fake.spawn,
    ui: options.ui ?? recorded,
    fsApi: { ...fsApi, unlink(path) { unlinked.push(path); fsApi.unlink(path) } },
    timeoutMs: 2000,
  })
  return { result, fake, confirmSeen, unlinked, fsApi }
}

function stageEnvelope(plan, ok, result) {
  return JSON.stringify({
    contractVersion: 2, ok, operation: plan.operation, requestId: plan.requestId,
    ...(ok ? { result } : { error: { code: result.code, message: result.message ?? '' } }),
  })
}

// ---------------------------------------------------------------------------
// 1 · operation table and argv
// ---------------------------------------------------------------------------

test('1 · the share tool reaches exactly three operations through fixed argv words', () => {
  assert.equal(SHARE_PAGE_TOOL_NAME, 'rovai_share_page')
  assert.deepEqual([...SHARE_REQUEST_ARGV], ['share-page', 'request'])
  assert.deepEqual([...SHARE_CONFIRM_ARGV], ['share-page', 'confirm'])
  assert.deepEqual([...SHARE_CANCEL_ARGV], ['share-page', 'cancel'])
  for (const argv of [SHARE_REQUEST_ARGV, SHARE_CONFIRM_ARGV, SHARE_CANCEL_ARGV]) {
    for (const word of argv) assert.match(word, /^[a-z-]+$/u)
  }
  assert.deepEqual([...SHARE_EXPIRIES], ['1d', '7d', '30d', 'never'])
  assert.equal(MAX_SHARE_PAGE_BYTES, 2 * 1024 * 1024)
  assert.equal(MAX_SHARE_TITLE_CHARS, 200)
  assert.equal(DIALOG_CONFIRM_TIMEOUT_MS, 600_000)
})

// ---------------------------------------------------------------------------
// 2 · parameters are closed
// ---------------------------------------------------------------------------

test('2 · parameters accept only title, html and expiry — never a decision or identity', () => {
  const accepted = validateSharePageParams(PAGE)
  assert.equal(accepted.ok, true)
  assert.deepEqual(accepted.call, PAGE)
  for (const key of FORBIDDEN_SHARE_INPUT_KEYS) {
    const refused = validateSharePageParams({ ...PAGE, [key]: true })
    assert.equal(refused.ok, false, `${key} must be refused`)
    assert.equal(refused.code, `share_identity_not_allowed:${key}`)
  }
  for (const [params, code] of [
    [null, 'share_params_not_object'],
    [{ ...PAGE, surprise: 1 }, 'share_param_unknown:surprise'],
    [{ ...PAGE, title: '' }, 'share_title_invalid'],
    [{ ...PAGE, title: 'x'.repeat(MAX_SHARE_TITLE_CHARS + 1) }, 'share_title_invalid'],
    [{ ...PAGE, html: '' }, 'share_html_empty'],
    [{ ...PAGE, html: '   \n  ' }, 'share_html_empty'],
    [{ ...PAGE, html: '好'.repeat(MAX_SHARE_PAGE_BYTES / 3 + 1) }, 'share_html_too_large'],
    [{ ...PAGE, expiry: 'forever' }, 'share_expiry_invalid'],
  ]) {
    const refused = validateSharePageParams(params)
    assert.equal(refused.ok, false, `expected ${code}`)
    assert.equal(refused.code, code)
  }
  // The byte limit is UTF-8 bytes, not characters.
  const atLimit = validateSharePageParams({ ...PAGE, html: 'a'.repeat(MAX_SHARE_PAGE_BYTES) })
  assert.equal(atLimit.ok, true)
})

// ---------------------------------------------------------------------------
// 3 · request identity
// ---------------------------------------------------------------------------

test('3 · request ids are deterministic per run/epoch/operation/toolCall and never model input', () => {
  const base = { runId: 'run-share-1', executionEpoch: 7, operation: 'share.page.request', toolCallId: 'call-1' }
  const first = deriveShareRequestId(base)
  assert.match(first, /^[0-9a-f-]{36}$/u)
  assert.equal(first, deriveShareRequestId(base))
  assert.notEqual(first, deriveShareRequestId({ ...base, toolCallId: 'call-2' }))
  assert.notEqual(first, deriveShareRequestId({ ...base, operation: 'share.page.confirm' }))
  assert.notEqual(first, deriveShareRequestId({ ...base, executionEpoch: 8 }))
})

// ---------------------------------------------------------------------------
// 4 · grant gating
// ---------------------------------------------------------------------------

test('4 · a call only plans while the grant is live, bound and still carries the tool', () => {
  const current = fixture()
  const binding = current.binding
  const now = Date.now()
  assert.equal(shareGrantProblem(current.grant, binding, now), null)
  assert.equal(shareGrantProblem(null, binding, now), 'share_grant_missing')
  assert.equal(shareGrantProblem({ ...current.grant, schema: 'other.v1' }, binding, now), 'share_grant_schema_mismatch')
  assert.equal(shareGrantProblem({ ...current.grant, runId: 'run-other' }, binding, now), 'share_grant_binding_mismatch')
  assert.equal(shareGrantProblem({ ...current.grant, executionEpoch: 9 }, binding, now), 'share_grant_binding_mismatch')
  assert.equal(shareGrantProblem({ ...current.grant, allowedTools: ['read', 'write', 'edit', LOOM_TOOL_NAME] }, binding, now), 'share_tool_not_granted')
  assert.equal(shareGrantProblem({ ...current.grant, expiresAtEpochMs: now - 1 }, binding, now), 'share_grant_expired')
  assert.equal(current.grant.schema, SHARE_PAGE_GRANT_SCHEMA)
})

// ---------------------------------------------------------------------------
// 5 · the temp page file
// ---------------------------------------------------------------------------

test('5 · the page lands in one exclusive 0600 run-tmp file named from its digest', async () => {
  const current = fixture()
  mkdirSync(current.baseEnv[RUN_TMP], { recursive: true })
  const written = writeShareTempFile(current.baseEnv[RUN_TMP], PAGE.html)
  assert.equal(written.ok, true)
  const expectedName = shareTempFileName(createHash('sha256').update(Buffer.from(PAGE.html, 'utf8')).digest('hex'))
  assert.match(written.file.path, new RegExp(`${SHARE_TEMP_PREFIX}[0-9a-f]{16}\\.html$`, 'u'))
  assert.ok(written.file.path.endsWith(expectedName), 'the temp name is exactly share-page-<digest16>.html')
  assert.equal(readFileSync(written.file.path, 'utf8'), PAGE.html)
  if (process.platform !== 'win32') {
    assert.equal(statSync(written.file.path).mode & 0o777, 0o600)
  }
  // Same bytes → same name → reuse instead of a second write.
  const again = writeShareTempFile(current.baseEnv[RUN_TMP], PAGE.html)
  assert.equal(again.ok, true)
  assert.equal(again.file.path, written.file.path)
  // No run-tmp, no write.
  assert.equal(writeShareTempFile(undefined, PAGE.html).code, 'share_run_tmp_missing')
  assert.equal(writeShareTempFile(join(current.root, 'absent'), PAGE.html).code, 'share_run_tmp_unavailable')
  // A symlink standing in for the file is refused.
  const fakeEscape = {
    ...shareFs(),
    canonicalFile: path => path === written.file.path ? join(current.root, 'elsewhere.html') : null,
  }
  assert.equal(writeShareTempFile(current.baseEnv[RUN_TMP], PAGE.html, fakeEscape).code, 'share_temp_conflict')
})

// ---------------------------------------------------------------------------
// 6 · invocation planning
// ---------------------------------------------------------------------------

test('6 · the plan is fixed words, bounded stdin and this call’s request id', () => {
  const current = fixture()
  mkdirSync(current.baseEnv[RUN_TMP], { recursive: true })
  const planned = planRequest(current, PAGE)
  assert.equal(planned.ok, true)
  assert.deepEqual([...planned.plan.argv], ['share-page', 'request'])
  assert.equal(planned.plan.operation, 'share.page.request')
  assert.equal(planned.plan.env[CLI_ENV], current.cliPath)
  const stdin = JSON.parse(planned.plan.stdin)
  assert.deepEqual(Object.keys(stdin).sort(), ['byteSize', 'expiry', 'htmlPath', 'htmlSha256', 'title'])
  assert.equal(stdin.expiry, '7d')
  assert.equal(stdin.htmlPath, planned.tempFile.path)
  assert.equal(stdin.byteSize, Buffer.byteLength(PAGE.html, 'utf8'))
  assert.match(planned.plan.env['ROVAI_BUILTIN_REQUEST_ID'], /^[0-9a-f-]{36}$/u)
  for (const [overrides, code] of [
    [{ toolCallId: '' }, 'share_tool_call_id_missing'],
    [{ toolCallId: undefined }, 'share_tool_call_id_missing'],
    [{ grant: { ...current.grant, runId: 'other' } }, 'share_grant_binding_mismatch'],
    [{ cliPath: join(current.root, 'missing.exe') }, 'loom_cli_missing'],
    [{ cliPath: join(current.root, 'script.cmd') }, 'loom_cli_not_executable'],
  ]) {
    assert.equal(planRequest(current, PAGE, overrides).code, code, `expected ${code}`)
  }
  // The follow-ups only accept a Core-issued UUID and the frozen argv tables.
  const follow = planShareFollowUp({
    argv: SHARE_CONFIRM_ARGV, requestId: CORE_REQUEST_ID, grant: current.grant,
    binding: current.binding, nowMs: Date.now(), cliPath: current.cliPath, baseEnv: current.baseEnv,
  })
  assert.equal(follow.ok, true)
  assert.equal(follow.plan.operation, 'share.page.confirm')
  assert.deepEqual(JSON.parse(follow.plan.stdin), { requestId: CORE_REQUEST_ID })
  const cancel = planShareFollowUp({
    argv: SHARE_CANCEL_ARGV, requestId: CORE_REQUEST_ID, grant: current.grant,
    binding: current.binding, nowMs: Date.now(), cliPath: current.cliPath, baseEnv: current.baseEnv,
  })
  assert.equal(cancel.plan.operation, 'share.page.cancel')
  assert.equal(planShareFollowUp({
    argv: ['share-page', 'restart'], requestId: CORE_REQUEST_ID, grant: current.grant,
    binding: current.binding, nowMs: Date.now(), cliPath: current.cliPath, baseEnv: current.baseEnv,
  }).code, 'share_followup_argv_invalid')
  assert.equal(planShareFollowUp({
    argv: SHARE_CONFIRM_ARGV, requestId: 'not-a-uuid', grant: current.grant,
    binding: current.binding, nowMs: Date.now(), cliPath: current.cliPath, baseEnv: current.baseEnv,
  }).code, 'share_request_id_invalid')
})

// ---------------------------------------------------------------------------
// 7 · Core result parsing
// ---------------------------------------------------------------------------

test('7 · the dialog strings pass through only with this request’s marker', () => {
  const good = parseShareRequestOutcome(JSON.stringify(coreRequestResult()))
  assert.equal(good.ok, true)
  assert.equal(good.requestId, CORE_REQUEST_ID)
  assert.match(good.dialogMessage, new RegExp(`${SHARE_CONFIRM_MARKER_PREFIX}${CORE_REQUEST_ID}`))
  const withoutMarker = coreRequestResult()
  withoutMarker.dialogMessage = withoutMarker.dialogMessage.split('\n').filter(line => !line.startsWith(SHARE_CONFIRM_MARKER_PREFIX)).join('\n')
  assert.equal(parseShareRequestOutcome(JSON.stringify(withoutMarker)).code, 'share_request_marker_missing')
  const otherMarker = coreRequestResult()
  otherMarker.requestId = 'e7d3a1c2-0000-4000-8000-000000000002'
  assert.equal(parseShareRequestOutcome(JSON.stringify(otherMarker)).code, 'share_request_marker_missing')
  assert.equal(parseShareRequestOutcome('not json').code, 'share_request_unreadable')
  assert.equal(parseShareRequestOutcome(JSON.stringify({ ...coreRequestResult(), requestId: 'nope' })).code, 'share_request_unreadable')
  assert.equal(parseShareRequestOutcome('').code, 'share_request_unreadable')

  const minted = parseShareConfirmOutcome(JSON.stringify({ shareId: 'share-1', urlPath: '/s/tok', expiresAt: null }))
  assert.equal(minted.ok, true)
  assert.equal(minted.urlPath, '/s/tok')
  // Core answers exactly three fields; the expiry label is derived from the call.
  assert.equal(shareExpiryLabel('7d'), '7 天 · 7 days')
  for (const bad of [
    JSON.stringify({ shareId: 'share-1', urlPath: '/other/tok', expiresAt: null }),
    JSON.stringify({ shareId: '', urlPath: '/s/tok', expiresAt: null }),
    JSON.stringify({ shareId: 'share-1', urlPath: '/s/tok', expiresAt: 5 }),
    JSON.stringify({ shareId: 'share-1', urlPath: '/s/tok' }),
  ]) {
    assert.equal(parseShareConfirmOutcome(bad).ok, false, bad)
  }
})

// ---------------------------------------------------------------------------
// 8 · the full flow
// ---------------------------------------------------------------------------

test('8 · a real confirm mints; the dialog strings are Core’s verbatim; the temp file is cleaned up', async () => {
  const current = fixture()
  mkdirSync(current.baseEnv[RUN_TMP], { recursive: true })
  const { result, fake, confirmSeen, unlinked } = await runFlow(current)
  assert.equal(fake.calls.length, 2, 'request and confirm only — no cancel')
  assert.deepEqual(fake.calls[0].args, [...SHARE_REQUEST_ARGV])
  assert.deepEqual(fake.calls[1].args, [...SHARE_CONFIRM_ARGV])
  assert.equal(fake.calls[1].stdin, JSON.stringify({ requestId: CORE_REQUEST_ID }))
  assert.equal(result.isError, false)
  assert.match(result.text, /\/s\/fixed-token/u)
  assert.match(result.text, /7 天/u)
  assert.equal(confirmSeen.length, 1)
  const core = coreRequestResult()
  assert.equal(confirmSeen[0].title, core.dialogTitle)
  assert.equal(confirmSeen[0].message, core.dialogMessage, 'the dialog message is Core’s composed text verbatim')
  assert.equal(unlinked.length, 1, 'the temp page file is removed when the flow ends')
  assert.equal(existsSync(unlinked[0]), false)
})

test('9 · a decline, a timeout and a missing UI never mint', async () => {
  const current = fixture()
  mkdirSync(current.baseEnv[RUN_TMP], { recursive: true })
  for (const answer of [false, undefined]) {
    const { result, fake } = await runFlow(current, { confirmAnswers: [answer] })
    assert.equal(result.isError, false)
    assert.equal(result.code, 'share_user_declined')
    assert.match(result.text, /未确认/u)
    assert.equal(fake.calls.length, 2, 'request plus the cancel that discards the pending request')
    assert.deepEqual(fake.calls[1].args, [...SHARE_CANCEL_ARGV])
    assert.equal(JSON.parse(fake.calls[1].stdin).requestId, CORE_REQUEST_ID)
  }
  // No UI: refused before any child exists.
  const { result, fake } = await runFlow(current, { ui: {} })
  assert.equal(result.isError, true)
  assert.equal(result.code, 'share_ui_unavailable')
  assert.equal(fake.calls.length, 0)
})

test('10 · unreadable or unmarked request results are reported as unknown outcomes', async () => {
  const current = fixture()
  mkdirSync(current.baseEnv[RUN_TMP], { recursive: true })
  // Core echoes another request id: the bridge cannot trust it.
  const mismatched = coreRequestResult()
  mismatched.dialogMessage = mismatched.dialogMessage.replace(CORE_REQUEST_ID, 'e7d3a1c2-0000-4000-8000-000000000002')
  const mismatch = await runFlow(current, { requestResult: mismatched })
  assert.equal(mismatch.result.isError, true)
  assert.equal(mismatch.result.indeterminate, true)
  // Confirm refused because no human confirmation was recorded in Core: a real rejection
  // envelope (exit code 1, this call's request id echoed) with the Core error code.
  const refused = await runFlow(current, {
    confirmResult: {
      stdout: stageEnvelope(
        {
          operation: 'share.page.confirm',
          requestId: deriveShareRequestId({
            runId: current.binding.agentRunId,
            executionEpoch: current.binding.executionEpoch,
            operation: 'share.page.confirm',
            toolCallId: CORE_REQUEST_ID,
          }),
        },
        false,
        { code: 'share.confirmation_missing', message: 'The share request has no recorded user confirmation.' },
      ),
      exitCode: 1,
    },
  })
  assert.equal(refused.result.isError, true)
  assert.equal(refused.result.code, 'share.confirmation_missing')
  assert.equal(refused.fake.calls.length, 2)
})

// ---------------------------------------------------------------------------
// 11 · managed-host registration gating
// ---------------------------------------------------------------------------

test('11 · the host registers the share tool only when the grant carries it', async () => {
  const previous = Object.fromEntries(['ROVAI_PI_HOST_BINDING_FILE', 'ROVAI_PI_FILE_GRANT_FILE', CLI_ENV]
    .map(key => [key, process.env[key]]))
  const load = async (allowedTools) => {
    const current = fixture({ allowedTools })
    const bootstrap = 'synthetic managed extension binding'
    const bindingFile = join(current.root, 'binding.json')
    writeFileSync(bindingFile, JSON.stringify({
      schemaVersion: 3, extensionVersion: 'rovai-pi-host-v13', hostInstanceId: 'fixture-host',
      hostBindingGeneration: 1, agentRunId: current.grant.runId, executionEpoch: current.grant.executionEpoch,
      nativeBindingId: 'fixture-binding', nativeBindingGeneration: 1, expectedNativeSessionId: null,
      bootstrap, bootstrapPayloadDigest: createHash('sha256').update(bootstrap).digest('hex'),
    }), { mode: 0o600 })
    writeFileSync(join(current.root, 'grant.json'), JSON.stringify(current.grant))
    writeFileSync(join(current.root, WORKFLOW_CONTRACT_FILE), JSON.stringify(CORE_CONTRACT))
    process.env.ROVAI_PI_HOST_BINDING_FILE = bindingFile
    process.env.ROVAI_PI_FILE_GRANT_FILE = join(current.root, 'grant.json')
    process.env[CLI_ENV] = current.cliPath
    try {
      const registered = []
      managedHost({ registerTool: definition => registered.push(definition), on() {} })
      return registered.map(definition => definition.name)
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(current.root, { recursive: true, force: true })
    }
  }
  assert.deepEqual(await load(['read', 'write', 'edit', LOOM_TOOL_NAME, SHARE_PAGE_TOOL_NAME]),
    [LOOM_TOOL_NAME, SHARE_PAGE_TOOL_NAME])
  assert.deepEqual(await load(['read', 'write', 'edit', LOOM_TOOL_NAME]), [LOOM_TOOL_NAME])
  assert.deepEqual(await load(['read', 'write', 'edit']), [])
  assert.deepEqual(await load(['read']), [])
})

// ---------------------------------------------------------------------------
// 12 · the CLI contract the three invocations depend on
// ---------------------------------------------------------------------------

test('12 · the three invocations are managed operations, so the CLI answers with the envelope', () => {
  // `rovai share-page request|confirm|cancel` runs the same trusted CLI as the workflow bridge: it
  // sets ROVAI_BUILTIN_REQUEST_ID and reads {contractVersion, ok, operation, requestId, result|error}.
  // The CLI prints that envelope only for operations in its managed request-id set — otherwise it
  // prints the bare business document, which this bridge must refuse as `builtin_tool.invalid_output`
  // (the L10 symptom). Pin the two sides together so the set can never silently lose an operation the
  // bridge really calls.
  const current = fixture()
  mkdirSync(current.baseEnv[RUN_TMP], { recursive: true })
  const followUp = argv => planShareFollowUp({
    argv, requestId: CORE_REQUEST_ID, grant: current.grant, binding: current.binding,
    nowMs: Date.now(), cliPath: current.cliPath, baseEnv: current.baseEnv,
  })
  const operations = [
    planRequest(current, PAGE).plan.operation,
    followUp(SHARE_CONFIRM_ARGV).plan.operation,
    followUp(SHARE_CANCEL_ARGV).plan.operation,
  ]
  assert.deepEqual(operations, ['share.page.request', 'share.page.confirm', 'share.page.cancel'])
  const transport = readFileSync(new URL('../../crates/loom-core/src/builtin_tool_transport.rs', import.meta.url), 'utf8')
  const shareSet = transport.match(/pub const MANAGED_SHARE_PAGE_OPERATIONS: \[&str; \d+\] = \[([\s\S]*?)\];/u)
  assert.ok(shareSet, 'Core must declare the managed share-page operation set')
  for (const operation of operations) {
    assert.ok(shareSet[1].includes(`"${operation}"`),
      `${operation} must accept the bridge request id, or the CLI answers without the envelope this bridge parses`)
  }
  // The share operations are their own managed bridge: the workflow set is the published workflow
  // Host contract (`scripts/fixtures/pi-workflow/core-input-contract.json`), so it keeps 17 entries
  // and must not grow a share operation behind that contract's back.
  const workflowSet = transport.match(/pub const MANAGED_WORKFLOW_OPERATIONS: \[&str; \d+\] = \[([\s\S]*?)\];/u)
  assert.ok(workflowSet, 'Core must declare the managed CLI operation set')
  for (const operation of operations) {
    assert.ok(!workflowSet[1].includes(`"${operation}"`),
      `${operation} belongs to the share bridge, not to the workflow Host contract`)
  }
  // One shared decision, never a second per-bridge list inside the CLI.
  assert.match(transport, /pub fn accepts_managed_request_id\(operation: &str\) -> bool \{\s*is_managed_workflow_operation\(operation\) \|\| MANAGED_SHARE_PAGE_OPERATIONS\.contains\(&operation\)/u,
    'Core must decide the managed request-id set in one place')
  const cli = readFileSync(new URL('../../crates/loom-core/src/bin/rovai.rs', import.meta.url), 'utf8')
  assert.match(cli, /fn managed_workflow_request_id\(operation: &str, raw: Option<&str>\) -> Result<Option<String>> \{\s*if !accepts_managed_request_id\(operation\)/u,
    'the CLI must take its request identity from the shared managed request-id decision')
})
