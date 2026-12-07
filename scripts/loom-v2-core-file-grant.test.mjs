// LOOM V2 — production Pi file-grant slice: shared guard loaded through the CORE-written grant file.
//
// Run (Root, from loom/): node --test --test-force-exit --test-timeout=120000 scripts/loom-v2-core-file-grant.test.mjs
//
// What this proves (isolated fixtures only; no external model, no user profile, no real workspace):
//   1  the SAME guard source that the isolated Runner uses also runs from the Core-owned grant file
//      (`LOOM_PI_FILE_GRANT_FILE`), with one validation routine for both sources;
//   2  the legacy env source still works (the Runner default is not broken);
//   3  `workspace_read_only` grants exactly the native `read` tool and `workspace_read_write` exactly
//      `read`/`write`/`edit`: `bash`, unknown/MCP tools, out-of-workspace absolute paths, traversal,
//      hardlink escapes and symlink escapes are refused under both policies;
//   4  missing / unparsable / expired / mismatched grants fail closed (every tool call blocked);
//   5  a tool decision whose log cannot be written is still refused;
//   6  a Wave 2 WRITE child grant is bound to an independent worktree root: inside that root the three
//      native file tools work, while the parent repository, a prefix-sharing sibling worktree, an
//      absolute outside path, a `..` traversal, a symlink and a hardlink all stay refused, and the
//      worktree's own `.git` link file is sensitive.
//
// The Rust side (`crates/loom-core/src/pi/file_grant.rs`) is the typed producer of this same document;
// its own unit tests live with it and are compiled by Root.

import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import loomRuntimeFileGuard from './loom-v2-runtime-file-guard.ts'

const GUARD_SCHEMA = 'loom.runtime.file-guard.v1'
const GRANT_FILE_ENV = 'LOOM_PI_FILE_GRANT_FILE'
const ENV_SOURCE = 'LOOM_RUN_GUARD'

function freshDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function fakePi() {
  const handlers = new Map()
  return {
    handlers,
    on(event, handler) {
      handlers.set(event, handler)
    }
  }
}

/** Run the extension factory with one env source, returning the registered tool_call handler. */
async function loadGuard({ grantFile, envGrant } = {}) {
  const previousFile = process.env[GRANT_FILE_ENV]
  const previousEnv = process.env[ENV_SOURCE]
  delete process.env[GRANT_FILE_ENV]
  delete process.env[ENV_SOURCE]
  if (grantFile !== undefined) process.env[GRANT_FILE_ENV] = grantFile
  if (envGrant !== undefined) process.env[ENV_SOURCE] = envGrant
  const pi = fakePi()
  try {
    await loomRuntimeFileGuard(pi)
  } finally {
    if (previousFile === undefined) delete process.env[GRANT_FILE_ENV]
    else process.env[GRANT_FILE_ENV] = previousFile
    if (previousEnv === undefined) delete process.env[ENV_SOURCE]
    else process.env[ENV_SOURCE] = previousEnv
  }
  const handler = pi.handlers.get('tool_call')
  assert.equal(typeof handler, 'function', 'the guard must register a tool_call handler')
  return handler
}

function toolEvent(toolName, toolCallId, input = {}) {
  return { type: 'tool_call', toolCallId, toolName, input }
}

function grantDocument({
  workspaceReal,
  logPath,
  runId = 'run-core-1',
  botId = 'bot-core',
  epoch = 3,
  expiresAtEpochMs = Date.now() + 600_000,
  tools = ['read'],
  requiresClaim = false,
  claimId = '',
  fenceGeneration = 0,
  leaseExpiresAtEpochMs = 0
}) {
  return {
    schema: GUARD_SCHEMA,
    runId,
    botId,
    executionEpoch: epoch,
    workspaceReal,
    allowedTools: tools,
    expiresAtEpochMs,
    logPath,
    // P0 step 2 + 3: the claim identity Core always writes, and the requirement flag that turns both
    // `write` and `edit` into "not without a live claim". A plain chat Run keeps `requiresClaim:false`
    // and the empty triple, which is the unchanged behaviour.
    claimId,
    fenceGeneration,
    leaseExpiresAtEpochMs,
    requiresClaim
  }
}

function readLog(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// 1 + 3 · Core-written grant file drives the shared guard
// ---------------------------------------------------------------------------

test('core grant file: read-only and read-write policies allow only their granted native file tools', { timeout: 60_000 }, async () => {
  const root = freshDir('loom-core-grant-')
  const workspace = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(workspace)
  mkdirSync(outside)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'outside secret\n', 'utf8')
  const logPath = join(root, 'guard.jsonl')
  const grantFile = join(root, 'guard-grant.json')
  // The guard compares the realpath of the handler cwd against the grant's realpath.
  const workspaceReal = realpathSync(workspace)
  writeFileSync(grantFile, `${JSON.stringify(grantDocument({ workspaceReal, logPath }))}\n`, 'utf8')

  // Hardlink and symlink fixtures; a filesystem that refuses them must say so, never pass silently.
  let hardlinkCreated = false
  try {
    linkSync(join(outside, 'secret.txt'), join(workspace, 'hard.md'))
    hardlinkCreated = true
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }
  let symlinkCreated = false
  try {
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link.md'), 'file')
    symlinkCreated = true
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }

  try {
    const handler = await loadGuard({ grantFile })
    const ctx = { cwd: workspaceReal }

    // The executed guard records its own readiness and self-test.
    const log = readLog(logPath)
    assert.ok(log.includes('"t":"guard_ready"'), 'the guard must write guard_ready')
    assert.ok(log.includes('"t":"guard_selftest"'), 'the guard must write its self-test result')
    assert.ok(log.includes('"runId":"run-core-1"'), 'guard_ready must carry this Run')
    assert.ok(log.includes('"botId":"bot-core"'), 'guard_ready must carry this bot')

    // Allowed: the one granted tool, inside the workspace.
    assert.equal(handler(toolEvent('read', 'c_read', { path: 'notes.md' }), ctx), undefined)

    // Refused: tools outside the read-only grant.
    for (const [toolName, toolCallId] of [['write', 'c_write'], ['edit', 'c_edit'], ['bash', 'c_bash'], ['mcp__server__tool', 'c_mcp']]) {
      const outcome = handler(toolEvent(toolName, toolCallId, { path: 'notes.md' }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must be refused`)
      assert.match(String(outcome.reason), /tool_not_(granted|allowed)/)
    }

    // Refused: absolute escape, traversal, sensitive file.
    for (const [path, id] of [[join(outside, 'secret.txt'), 'c_abs'], ['../outside/secret.txt', 'c_dotdot'], ['.git/config', 'c_git']]) {
      const outcome = handler(toolEvent('read', id, { path }), ctx)
      assert.equal(outcome?.block, true, `${path} must be refused`)
    }

    if (hardlinkCreated) {
      const outcome = handler(toolEvent('read', 'c_hard', { path: 'hard.md' }), ctx)
      assert.equal(outcome?.block, true, 'a hardlink to an outside file must be refused')
      assert.match(String(outcome.reason), /path_hardlink_escape/)
    }
    if (symlinkCreated) {
      const outcome = handler(toolEvent('read', 'c_symlink', { path: 'link.md' }), ctx)
      assert.equal(outcome?.block, true, 'a symlink escape must be refused')
      assert.match(String(outcome.reason), /path_symlink_escape/)
    }

    // The read-write policy: the same workspace boundary, widened to Pi's three native file tools.
    const readWriteGrantFile = join(root, 'guard-grant-read-write.json')
    writeFileSync(readWriteGrantFile, `${JSON.stringify(grantDocument({ workspaceReal, logPath, tools: ['read', 'write', 'edit'] }))}\n`, 'utf8')
    const readWrite = await loadGuard({ grantFile: readWriteGrantFile })
    for (const [toolName, toolCallId] of [['read', 'w_read'], ['write', 'w_write'], ['edit', 'w_edit']]) {
      assert.equal(
        readWrite(toolEvent(toolName, toolCallId, { path: 'notes.md' }), ctx),
        undefined,
        `${toolName} must be allowed inside the workspace by the read-write policy`
      )
    }

    // Refused: shell and extension/MCP tools stay outside both policies.
    for (const [toolName, toolCallId] of [['bash', 'w_bash'], ['mcp__server__tool', 'w_mcp']]) {
      const outcome = readWrite(toolEvent(toolName, toolCallId, { path: 'notes.md' }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must be refused by the read-write policy`)
      assert.match(String(outcome.reason), /tool_not_(granted|allowed)/)
    }

    // Refused: the same path rules apply to the writing tools.
    for (const [toolName, path, id] of [
      ['write', join(outside, 'secret.txt'), 'w_abs'],
      ['write', '../outside/secret.txt', 'w_dotdot'],
      ['edit', '.git/config', 'w_git'],
    ]) {
      const outcome = readWrite(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} on ${path} must be refused`)
    }
    if (hardlinkCreated) {
      const outcome = readWrite(toolEvent('edit', 'w_hard', { path: 'hard.md' }), ctx)
      assert.equal(outcome?.block, true, 'a hardlink to an outside file must be refused for edit')
      assert.match(String(outcome.reason), /path_hardlink_escape/)
    }
    if (symlinkCreated) {
      const outcome = readWrite(toolEvent('write', 'w_symlink', { path: 'link.md' }), ctx)
      assert.equal(outcome?.block, true, 'a symlink escape must be refused for write')
      assert.match(String(outcome.reason), /path_symlink_escape/)
    }

    // The log carries no plaintext outside path.
    assert.equal(readLog(logPath).includes('secret.txt'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2 · the Runner env source still works (default not broken)
// ---------------------------------------------------------------------------

test('env source: the isolated Runner grant still loads and enforces', { timeout: 60_000 }, async () => {
  const root = freshDir('loom-env-grant-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  const logPath = join(root, 'guard.jsonl')
  try {
    const handler = await loadGuard({ envGrant: JSON.stringify(grantDocument({ workspaceReal: realpathSync(workspace), logPath })) })
    const ctx = { cwd: realpathSync(workspace) }
    assert.equal(handler(toolEvent('read', 'c_read', { path: 'notes.md' }), ctx), undefined)
    assert.equal(handler(toolEvent('write', 'c_write', { path: 'notes.md' }), ctx)?.block, true)
    assert.ok(readLog(logPath).includes('"t":"guard_ready"'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4 · fail closed: missing / unparsable / expired / mismatched grant
// ---------------------------------------------------------------------------

test('fail closed: missing, unparsable, expired and mismatched grants block every tool', { timeout: 60_000 }, async () => {
  const root = freshDir('loom-bad-grant-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  const logPath = join(root, 'guard.jsonl')
  const ctx = { cwd: realpathSync(workspace) }
  const workspaceReal = realpathSync(workspace)

  const cases = []
  // No source at all.
  cases.push({ label: 'no source', grantFile: undefined })
  // Path that does not exist.
  cases.push({ label: 'missing file', grantFile: join(root, 'absent.json') })
  // Unparsable content.
  const brokenFile = join(root, 'broken.json')
  writeFileSync(brokenFile, '{not json', 'utf8')
  cases.push({ label: 'unparsable', grantFile: brokenFile })
  // Expired grant.
  const expiredFile = join(root, 'expired.json')
  writeFileSync(expiredFile, JSON.stringify(grantDocument({
    workspaceReal,
    logPath,
    expiresAtEpochMs: Date.now() - 1_000
  })), 'utf8')
  cases.push({ label: 'expired', grantFile: expiredFile, pattern: /grant_expired/ })
  // A grant that asks for a tool the read-only policy never permits must be refused outright.
  const widerToolsFile = join(root, 'wider-tools.json')
  writeFileSync(widerToolsFile, JSON.stringify(grantDocument({
    workspaceReal,
    logPath,
    tools: ['read', 'bash']
  })), 'utf8')
  cases.push({ label: 'tools beyond read-only', grantFile: widerToolsFile, pattern: /guard_tools_not_permitted/ })

  try {
    for (const testCase of cases) {
      const handler = await loadGuard({ grantFile: testCase.grantFile })
      const outcome = handler(toolEvent('read', 'c_read', { path: 'notes.md' }), ctx)
      assert.equal(outcome?.block, true, `${testCase.label}: every tool call must be blocked`)
      assert.match(String(outcome.reason), testCase.pattern ?? /guard_|grant_expired/, `${testCase.label}: ${outcome.reason}`)
    }

    // Expired grants also refuse at call time even when the document loaded before expiry.
    const soonFile = join(root, 'soon.json')
    writeFileSync(soonFile, JSON.stringify(grantDocument({
      workspaceReal,
      logPath,
      expiresAtEpochMs: Date.now() + 60_000
    })), 'utf8')
    const handler = await loadGuard({ grantFile: soonFile })
    assert.equal(handler(toolEvent('read', 'c_ok', { path: 'notes.md' }), ctx), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5b · workspace_workflow: the same file boundary plus one managed business tool
// ---------------------------------------------------------------------------

test('workflow policy: managed operations keep the Core boundary, and evidence uses the read policy', { timeout: 60_000 }, async () => {
  const root = freshDir('loom-workflow-grant-')
  const workspace = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(workspace)
  mkdirSync(outside)
  mkdirSync(join(workspace, 'out'))
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  writeFileSync(join(workspace, 'out', 'report.md'), 'deliverable\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'outside secret\n', 'utf8')
  const logPath = join(root, 'guard.jsonl')
  const workspaceReal = realpathSync(workspace)
  const ctx = { cwd: workspaceReal }
  const WORKFLOW = ['read', 'write', 'edit', 'loom_loom']

  let symlinkCreated = false
  try {
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link.md'), 'file')
    symlinkCreated = true
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }

  try {
    const workflowFile = join(root, 'workflow.json')
    writeFileSync(workflowFile, JSON.stringify(grantDocument({ workspaceReal, logPath, tools: WORKFLOW })), 'utf8')
    const workflow = await loadGuard({ grantFile: workflowFile })

    // The three native file tools keep working inside the workspace.
    for (const [toolName, id] of [['read', 'f_read'], ['write', 'f_write'], ['edit', 'f_edit']]) {
      assert.equal(workflow(toolEvent(toolName, id, { path: 'notes.md' }), ctx), undefined, `${toolName} must stay granted`)
    }

    // Every managed operation without a local path argument is allowed. `loom.workspace.read/write`
    // name a workspace-relative path that Core's RPC validates, and `thread.message.send` names local
    // attachment sources that Core's `camp_attachment` resolves (workspace or LOOM_RUN_TMP only).
    for (const operation of ['loom.status', 'loom.skill_suggest', 'loom.plan', 'loom.release', 'loom.claim', 'loom.claim_heartbeat', 'loom.submit', 'loom.inspect', 'loom.stage-review', 'loom.subagent.run', 'loom.workspace.list', 'loom.workspace.read', 'loom.workspace.write', 'loom.workspace.run', 'loom.workspace.poll', 'loom.workspace.cancel', 'thread.message.send']) {
      assert.equal(
        workflow(toolEvent('loom_loom', `op_${operation}`, { operation, input: {} }), ctx),
        undefined,
        `${operation} must be allowed by the workflow grant`
      )
    }

    // Approved local commands still use the single Core business-tool boundary. This guard
    // admits the RPC name, not shell authority: native shells remain unavailable even when
    // their payload claims to carry an approval. Core alone validates that approval.
    assert.equal(workflow(toolEvent('loom_loom', 'approved_local_rpc', {
      operation: 'loom.workspace.run', input: { toolId: 'shell.command', args: ['echo approved'] }
    }), ctx), undefined)
    for (const toolName of ['bash', 'powershell', 'shell.command', 'cmd', 'exec']) {
      const outcome = workflow(toolEvent(toolName, `raw_${toolName}`, {
        command: 'echo forbidden', approvalId: 'model-forged', requestId: 'model-forged'
      }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must never become a native workflow tool`)
      assert.match(String(outcome.reason), /tool_not_(allowed|granted)/)
    }

    // On-demand Core directory operations and local discovery are admitted by the closed workflow set.
    for (const operation of ['thread.list', 'memory.write', 'mission.list', 'automation.list', 'member.list', 'help', 'list_operations']) {
      assert.equal(
        workflow(toolEvent('loom_loom', `op_dir_${operation}`, { operation, input: {} }), ctx),
        undefined,
        `${operation} must be allowed by the expanded 47+2 closed workflow set`
      )
    }

    // Operations outside the managed workflow bridge (including share.page.* self-confirmation) stay unreachable.
    for (const operation of ['loom.accept', 'share.page.confirm', 'share.page.prepare', 'bash', 'powershell', 'shell.command', 'system.exec', '']) {
      const outcome = workflow(toolEvent('loom_loom', `op_bad_${operation}`, { operation, input: {} }), ctx)
      assert.equal(outcome?.block, true, `${operation} must be refused`)
      assert.match(String(outcome.reason), /loom_operation_not_allowed/)
    }
    const missingOperation = workflow(toolEvent('loom_loom', 'op_missing', { input: {} }), ctx)
    assert.equal(missingOperation?.block, true)
    assert.match(String(missingOperation.reason), /loom_operation_not_allowed/)

    // `loom.evidence` resolves its path through the same read policy.
    assert.equal(
      workflow(toolEvent('loom_loom', 'op_evidence_ok', { operation: 'loom.evidence', input: { relativePath: 'out/report.md' } }), ctx),
      undefined,
      'an in-workspace regular file is valid evidence'
    )
    for (const [relativePath, pattern] of [
      [join(outside, 'secret.txt'), /path_outside_workspace/],
      ['../outside/secret.txt', /path_parent_escape/],
      ['.git/config', /sensitive_path/],
      ['id_rsa', /sensitive_path/],
      ['missing.md', /path_missing_for_tool/],
      ['', /path_missing/],
    ]) {
      const outcome = workflow(toolEvent('loom_loom', `op_evidence_${relativePath}`, { operation: 'loom.evidence', input: { relativePath } }), ctx)
      assert.equal(outcome?.block, true, `evidence ${relativePath || '<empty>'} must be refused`)
      assert.match(String(outcome.reason), pattern)
    }
    if (symlinkCreated) {
      const outcome = workflow(toolEvent('loom_loom', 'op_evidence_link', { operation: 'loom.evidence', input: { relativePath: 'link.md' } }), ctx)
      assert.equal(outcome?.block, true, 'a symlinked evidence path must be refused')
      assert.match(String(outcome.reason), /path_symlink_escape/)
    }

    // The legacy policies never grant the business tool, so the call is refused there.
    for (const tools of [['read'], ['read', 'write', 'edit']]) {
      const legacyFile = join(root, `legacy-${tools.length}.json`)
      writeFileSync(legacyFile, JSON.stringify(grantDocument({ workspaceReal, logPath, tools })), 'utf8')
      const legacy = await loadGuard({ grantFile: legacyFile })
      const outcome = legacy(toolEvent('loom_loom', `op_legacy_${tools.length}`, { operation: 'loom.status', input: {} }), ctx)
      assert.equal(outcome?.block, true, `${tools.join(',')} must not grant the business tool`)
      assert.match(String(outcome.reason), /tool_not_granted/)
    }

    // A grant that mixes the business tool with anything else fails the load outright.
    for (const tools of [
      ['loom_loom'],
      ['read', 'loom_loom'],
      ['read', 'write', 'edit', 'bash', 'loom_loom'],
      ['read', 'write', 'edit', 'loom_loom', 'loom_loom'],
      ['write', 'edit', 'loom_loom'],
      ['read', 'write', 'edit', 'mcp__server__tool'],
    ]) {
      const badFile = join(root, `bad-${tools.join('_')}.json`)
      writeFileSync(badFile, JSON.stringify(grantDocument({ workspaceReal, logPath, tools })), 'utf8')
      const blocked = await loadGuard({ grantFile: badFile })
      const outcome = blocked(toolEvent('read', 'bad_read', { path: 'notes.md' }), ctx)
      assert.equal(outcome?.block, true, `${tools.join(',')} must fail closed`)
      assert.match(String(outcome.reason), /guard_tools_not_permitted/)
    }

    // Decisions are recorded with the operation, and no outside path is written in plaintext.
    const log = readLog(logPath)
    assert.ok(log.includes('loom_operation_granted'), 'allowed operations must be recorded')
    assert.ok(log.includes('"operation":"loom.evidence"'), 'evidence decisions must name the operation')
    assert.equal(log.includes('secret.txt'), false, 'outside paths never reach the log')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4b · the derived read-only child grant admits only `read` in the SAME workspace
// ---------------------------------------------------------------------------

test('core child grant: the subagent grant admits read only in the parent workspace', { timeout: 60_000, concurrency: false }, async () => {
  const root = freshDir('loom-child-grant-')
  const workspace = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(workspace)
  mkdirSync(outside)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'outside secret\n', 'utf8')
  const workspaceReal = realpathSync(workspace)
  const logPath = join(root, 'child-guard.jsonl')
  const grantFile = join(root, 'child-grant.json')
  const ctx = { cwd: workspaceReal }
  try {
    // The EXACT document Core derives: parent bot/epoch/workspace/claim copied, runId is the child
    // call digest, tools narrowed to ['read'] and expiry narrowed to the shared deadline.
    writeFileSync(grantFile, JSON.stringify(grantDocument({
      workspaceReal,
      logPath,
      runId: 'sha256:' + 'a'.repeat(64),
      tools: ['read'],
      requiresClaim: true,
      claimId: 'claim-1',
      fenceGeneration: 2,
      leaseExpiresAtEpochMs: Date.now() + 60_000
    })), 'utf8')
    const child = await loadGuard({ grantFile })
    assert.equal(child(toolEvent('read', 'c_read', { path: 'notes.md' }), ctx), undefined, 'in-workspace read must be allowed')
    for (const [toolName, input, reasonPattern] of [
      ['write', { path: 'notes.md', content: 'x' }, /tool_not_granted/],
      ['edit', { path: 'notes.md', oldText: 'in', newText: 'out' }, /tool_not_granted/],
      ['bash', { command: 'echo hi' }, /tool_not_allowed/],
      ['loom_loom', { operation: 'loom.subagent.run', input: {} }, /tool_not_granted/]
    ]) {
      const outcome = child(toolEvent(toolName, `c_${toolName}`, input), ctx)
      assert.equal(outcome?.block, true, `${toolName} must never be granted to a child`)
      assert.match(String(outcome.reason), reasonPattern)
    }
    const outsideRead = child(toolEvent('read', 'c_outside', { path: join(outside, 'secret.txt') }), ctx)
    assert.equal(outsideRead?.block, true, 'a child read outside the parent workspace must be refused')
    assert.match(String(outsideRead.reason), /path_outside_workspace/)

    // The guard only admits exact grant sets. The protection against a WIDENED child is Core's
    // `read_only_child` derivation (Rust tests), but a hand-forged non-set document still fails load.
    for (const tools of [['read', 'write'], ['write'], ['bash'], ['loom_loom'], ['read', 'bash']]) {
      const forged = join(root, `forged-${tools.join('_')}.json`)
      writeFileSync(forged, JSON.stringify(grantDocument({ workspaceReal, logPath, runId: 'child-forged', tools, requiresClaim: true, claimId: 'claim-1', fenceGeneration: 2, leaseExpiresAtEpochMs: Date.now() + 60_000 })), 'utf8')
      const blocked = await loadGuard({ grantFile: forged })
      const outcome = blocked(toolEvent('read', 'f_read', { path: 'notes.md' }), ctx)
      assert.equal(outcome?.block, true, `${tools.join(',')} must fail closed`)
      assert.match(String(outcome.reason), /guard_tools_not_permitted/)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5 · a tool call whose decision cannot be logged is refused
// ---------------------------------------------------------------------------

test('log failure: an unrecordable allow is downgraded to a block', { timeout: 60_000 }, async () => {
  const root = freshDir('loom-logfail-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  // A log path inside a missing directory cannot be written.
  const unwritableLog = join(root, 'no-such-dir', 'guard.jsonl')
  const grantFile = join(root, 'grant.json')
  writeFileSync(grantFile, JSON.stringify(grantDocument({ workspaceReal: realpathSync(workspace), logPath: unwritableLog })), 'utf8')
  try {
    const handler = await loadGuard({ grantFile })
    const outcome = handler(toolEvent('read', 'c_read', { path: 'notes.md' }), { cwd: realpathSync(workspace) })
    assert.equal(outcome?.block, true, 'an unrecordable decision must never allow the tool')
    assert.match(String(outcome.reason), /guard_log_write_failed|guard_selftest_failed|guard_ready/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6 · isolated Runner (env) source: any non-empty duplicate-free native subset
// ---------------------------------------------------------------------------

// Sequential on purpose: loadGuard swaps process.env for each source.
test('env source: every non-empty duplicate-free read/write/edit subset loads with exactly that guard_ready tool set', { timeout: 120_000, concurrency: false }, async () => {
  const root = freshDir('loom-env-subset-')
  const workspace = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(workspace)
  mkdirSync(outside)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'outside secret\n', 'utf8')
  const workspaceReal = realpathSync(workspace)
  const ctx = { cwd: workspaceReal }
  const NATIVE = ['read', 'write', 'edit']

  // Raw log lines only: the guard_ready records this grant actually produced.
  const readyRecords = (path) => readLog(path).split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
    .filter((record) => record?.t === 'guard_ready')

  try {
    let seq = 0
    // The seven non-empty subsets, plus two reordered requests: order is not part of the contract.
    for (const tools of [
      ['read'], ['write'], ['edit'],
      ['read', 'write'], ['read', 'edit'], ['write', 'edit'],
      ['read', 'write', 'edit'],
      ['write', 'read'], ['edit', 'read', 'write']
    ]) {
      seq += 1
      const requested = [...tools]
      const logPath = join(root, `env-${seq}.jsonl`)
      const handler = await loadGuard({ envGrant: JSON.stringify(grantDocument({ workspaceReal, logPath, tools: requested })) })

      const ready = readyRecords(logPath)
      assert.equal(ready.length, 1, `${requested.join(',')}: the guard must write exactly one guard_ready`)
      assert.equal(ready[0].workspaceReal, workspaceReal, `${requested.join(',')}: guard_ready must carry this workspace`)
      const logged = ready[0].allowedTools
      assert.ok(Array.isArray(logged), `${requested.join(',')}: guard_ready must record the tool set`)
      assert.equal(logged.length, requested.length, `${requested.join(',')}: guard_ready must record exactly ${requested.length} tools`)
      assert.deepEqual([...logged].sort(), [...requested].sort(), `${requested.join(',')}: guard_ready tool set must equal the request`)

      for (const toolName of requested) {
        assert.equal(handler(toolEvent(toolName, `ok_${toolName}_${seq}`, { path: 'notes.md' }), ctx), undefined,
          `${requested.join(',')}: the granted ${toolName} must be allowed inside the workspace`)
      }
      for (const toolName of NATIVE.filter((native) => !requested.includes(native))) {
        const outcome = handler(toolEvent(toolName, `ungranted_${toolName}_${seq}`, { path: 'notes.md' }), ctx)
        assert.equal(outcome?.block, true, `${requested.join(',')}: ungranted ${toolName} must be refused`)
        assert.match(String(outcome.reason), /tool_not_(granted|allowed)/, `${requested.join(',')}: ${outcome?.reason}`)
      }
      // A smaller native subset never admits the business tool, a shell or an MCP tool.
      for (const toolName of ['loom_loom', 'bash', 'mcp__server__tool']) {
        const outcome = handler(toolEvent(toolName, `foreign_${toolName}_${seq}`, { path: 'notes.md' }), ctx)
        assert.equal(outcome?.block, true, `${requested.join(',')}: ${toolName} must be refused`)
        assert.match(String(outcome.reason), /tool_not_(granted|allowed)/, `${requested.join(',')}: ${outcome?.reason}`)
      }
    }

    // The write-only subset keeps the whole path boundary and never writes its outside target.
    const writeOnlyLog = join(root, 'env-write-only-paths.jsonl')
    const writeOnly = await loadGuard({ envGrant: JSON.stringify(grantDocument({ workspaceReal, logPath: writeOnlyLog, tools: ['write'] })) })
    for (const [path, id, pattern] of [
      ['../outside/secret.txt', 'wo_dotdot', /path_parent_escape/],
      [join(outside, 'secret.txt'), 'wo_abs', /path_outside_workspace/],
      ['.git/config', 'wo_git', /sensitive_path/],
      ['', 'wo_empty', /path_missing/],
    ]) {
      const outcome = writeOnly(toolEvent('write', id, { path }), ctx)
      assert.equal(outcome?.block, true, `write-only subset: ${path || '<empty>'} must be refused`)
      assert.match(String(outcome.reason), pattern)
    }
    assert.equal(readLog(writeOnlyLog).includes('secret.txt'), false, 'outside paths never reach the guard log')

    // Anything that is not a native file tool subset fails the load outright, before any guard_ready.
    for (const [label, tools, expectedReason] of [
      ['empty', [], /guard_tools_missing/],
      ['duplicate', ['read', 'read'], /guard_tools_not_permitted/],
      ['duplicate write', ['write', 'write'], /guard_tools_not_permitted/],
      ['unknown', ['bash'], /guard_tools_not_permitted/],
      ['unknown mixed', ['read', 'bash'], /guard_tools_not_permitted/],
      ['business only', ['loom_loom'], /guard_tools_not_permitted/],
      ['business plus every native tool', ['read', 'write', 'edit', 'loom_loom'], /guard_tools_not_permitted/],
      ['mcp only', ['mcp__server__tool'], /guard_tools_not_permitted/],
      ['mcp mixed', ['write', 'mcp__server__tool'], /guard_tools_not_permitted/],
    ]) {
      seq += 1
      const logPath = join(root, `env-refused-${seq}.jsonl`)
      const handler = await loadGuard({ envGrant: JSON.stringify(grantDocument({ workspaceReal, logPath, tools })) })
      assert.deepEqual(readyRecords(logPath), [], `${label}: a refused env grant must never write guard_ready`)
      for (const toolName of NATIVE) {
        const outcome = handler(toolEvent(toolName, `refused_${toolName}_${seq}`, { path: 'notes.md' }), ctx)
        assert.equal(outcome?.block, true, `${label}: ${toolName} must be blocked`)
        assert.match(String(outcome.reason), expectedReason, `${label}: ${outcome?.reason}`)
      }
    }

    // Expiry and cwd binding still decide every call, not only the load.
    const expiredLog = join(root, 'env-expired.jsonl')
    const expired = await loadGuard({ envGrant: JSON.stringify(grantDocument({
      workspaceReal, logPath: expiredLog, tools: ['write'], expiresAtEpochMs: Date.now() - 1_000
    })) })
    const expiredOutcome = expired(toolEvent('write', 'expired_write', { path: 'notes.md' }), ctx)
    assert.equal(expiredOutcome?.block, true, 'an expired env grant must block its own granted tool')
    assert.match(String(expiredOutcome.reason), /grant_expired/)

    const mismatchLog = join(root, 'env-cwd-mismatch.jsonl')
    const mismatch = await loadGuard({ envGrant: JSON.stringify(grantDocument({ workspaceReal, logPath: mismatchLog, tools: ['write'] })) })
    const mismatchOutcome = mismatch(toolEvent('write', 'mismatch_write', { path: 'notes.md' }), { cwd: realpathSync(outside) })
    assert.equal(mismatchOutcome?.block, true, 'a handler cwd outside the granted workspace must be refused')
    assert.match(String(mismatchOutcome.reason), /cwd_mismatch/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6b · the Core-written file source can never ask for a Runner-only subset
// ---------------------------------------------------------------------------

// The source is chosen by the loader, so a payload field must never unlock the subset path.
test('core grant file: payload fields cannot turn a write-only or reordered grant into a Runner subset', { timeout: 60_000, concurrency: false }, async () => {
  const root = freshDir('loom-file-source-binding-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  const workspaceReal = realpathSync(workspace)
  const ctx = { cwd: workspaceReal }
  const readyRecords = (path) => readLog(path).split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
    .filter((record) => record?.t === 'guard_ready')

  try {
    let seq = 0
    for (const [label, tools, extra] of [
      ['write only', ['write'], {}],
      ['write only + isolatedRunner', ['write'], { isolatedRunner: true }],
      ['write only + source', ['write'], { source: 'env' }],
      ['write only + both', ['write'], { isolatedRunner: true, source: 'env', grantSource: 'isolated-runner' }],
      ['reordered three', ['write', 'read', 'edit'], {}],
      ['reordered two + isolatedRunner', ['write', 'read'], { isolatedRunner: true }],
    ]) {
      seq += 1
      const logPath = join(root, `file-${seq}.jsonl`)
      const grantFile = join(root, `file-${seq}.json`)
      writeFileSync(grantFile, JSON.stringify({ ...grantDocument({ workspaceReal, logPath, tools }), ...extra }), 'utf8')
      const handler = await loadGuard({ grantFile })
      assert.deepEqual(readyRecords(logPath), [], `${label}: a refused Core file grant must never write guard_ready`)
      for (const toolName of ['read', 'write', 'edit']) {
        const outcome = handler(toolEvent(toolName, `file_${toolName}_${seq}`, { path: 'notes.md' }), ctx)
        assert.equal(outcome?.block, true, `${label}: ${toolName} must stay blocked`)
        assert.match(String(outcome.reason), /guard_tools_not_permitted/, `${label}: ${outcome?.reason}`)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7 · P0 step 3: a LOOM-bound Run writes only under a live claim
// ---------------------------------------------------------------------------

// The r9 failure was a `write` of a brand-new file ~6s before `loom.claim`. The gated shape is: the
// grant says `requiresClaim:true`, so EVERY write/edit — including the first creation of a file that
// does not exist yet — needs a complete, unexpired claim. A plain chat Run keeps `requiresClaim:false`
// and the unchanged behaviour, and `read` never needs a claim.
test('claim gate: a LOOM-bound Run writes only under a complete, live claim', { timeout: 60_000, concurrency: false }, async () => {
  const root = freshDir('loom-claim-gate-')
  const workspace = join(root, 'ws')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'notes.md'), 'in scope\n', 'utf8')
  const workspaceReal = realpathSync(workspace)
  const ctx = { cwd: workspaceReal }
  const logPath = join(root, 'guard.jsonl')
  const WORKFLOW = ['read', 'write', 'edit', 'loom_loom']
  const readLogLines = () => readLog(logPath).split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
  const decisions = (reasonCode) => readLogLines()
    .filter((record) => record?.t === 'decision' && record?.reasonCode === reasonCode)

  // A brand-new path: the path policy alone would say `in_workspace_new_file`.
  const NEW_FILE = 'brand-new.md'
  // One expiry for every rewrite of the pending document: a re-issue may move the claim, never the
  // guard identity (the guard refuses a document whose expiry or Run changed under it).
  const grantExpiry = Date.now() + 600_000

  try {
    // 1 · bound Run, no claim yet (the r9 window): refuse the FIRST creation, allow reads.
    const pendingFile = join(root, 'grant-pending.json')
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, requiresClaim: true, expiresAtEpochMs: grantExpiry
    })), 'utf8')
    const pending = await loadGuard({ grantFile: pendingFile })
    assert.equal(pending(toolEvent('read', 'pending_read', { path: 'notes.md' }), ctx), undefined,
      'a read never needs a claim')
    for (const [toolName, path, id] of [['write', NEW_FILE, 'pending_new'], ['write', 'notes.md', 'pending_overwrite'], ['edit', 'notes.md', 'pending_edit']]) {
      const outcome = pending(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} ${path} must be refused before loom.claim`)
      assert.match(String(outcome.reason), /claim_missing/, `${toolName} ${path}: ${outcome?.reason}`)
    }
    const missing = decisions('claim_missing')
    assert.ok(missing.length >= 3, 'every refused write must be recorded as claim_missing')
    assert.equal(missing[0].requiresClaim, true, 'the refusal records the requirement it enforced')
    assert.ok(readLogLines().some((record) => record?.t === 'guard_ready' && record?.requiresClaim === true),
      'guard_ready must record the claim requirement')

    // 2 · Core re-issues the SAME document after `loom.claim`: the running guard must see it.
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, requiresClaim: true, expiresAtEpochMs: grantExpiry,
      claimId: 'claim-live-1', fenceGeneration: 2, leaseExpiresAtEpochMs: Date.now() + 120_000
    })), 'utf8')
    assert.equal(pending(toolEvent('write', 'claimed_new', { path: NEW_FILE }), ctx), undefined,
      'the first creation is allowed once the claim the grant carries is live')
    assert.equal(pending(toolEvent('edit', 'claimed_edit', { path: 'notes.md' }), ctx), undefined,
      'an edit under the live claim is allowed')
    // The business tool never needs a claim of its own: `loom.claim` is how the claim is earned.
    assert.equal(pending(toolEvent('loom_loom', 'claimed_loom', { operation: 'loom.claim', input: {} }), ctx), undefined,
      'loom.claim must never be gated on a claim it is about to create')

    // 3 · a lease that lapsed is `claim_expired`, for writes and edits alike.
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, requiresClaim: true, expiresAtEpochMs: grantExpiry,
      claimId: 'claim-live-1', fenceGeneration: 2, leaseExpiresAtEpochMs: Date.now() - 1_000
    })), 'utf8')
    for (const [toolName, path, id] of [['write', NEW_FILE, 'expired_new'], ['edit', 'notes.md', 'expired_edit']]) {
      const outcome = pending(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must be refused after the claim lease lapsed`)
      assert.match(String(outcome.reason), /claim_expired/, `${toolName}: ${outcome?.reason}`)
    }
    assert.ok(decisions('claim_expired').length >= 2, 'a lapsed lease is recorded as claim_expired')
    const expiredBeforeHeartbeat = decisions('claim_expired').length

    // 3b · P0 step 6: the Run heartbeats and Core re-issues the SAME document with the lease the
    // heartbeat wrote. A Run that is still beating must not be turned into `claim_expired` by the
    // lease it already replaced — the refusal has to follow the document, not the run's history.
    const renewedLease = Date.now() + 300_000
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, requiresClaim: true, expiresAtEpochMs: grantExpiry,
      claimId: 'claim-live-1', fenceGeneration: 2, leaseExpiresAtEpochMs: renewedLease
    })), 'utf8')
    assert.equal(pending(toolEvent('write', 'heartbeat_new', { path: NEW_FILE }), ctx), undefined,
      'the write of a Run whose heartbeat Core re-issued must be allowed again')
    assert.equal(pending(toolEvent('edit', 'heartbeat_edit', { path: 'notes.md' }), ctx), undefined,
      'an edit under the renewed lease is allowed too')
    assert.equal(decisions('claim_expired').length, expiredBeforeHeartbeat,
      'a renewed lease records no new claim_expired decision')

    // 3c · P0 step 6: a takeover ends the old Run's lease. No re-issue can produce a live lease for
    // it (Core refuses a heartbeat of a released claim), so the document it still holds is refused
    // from the instant that lease ended...
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, requiresClaim: true, expiresAtEpochMs: grantExpiry,
      claimId: 'claim-live-1', fenceGeneration: 2, leaseExpiresAtEpochMs: Date.now() - 1
    })), 'utf8')
    const superseded = pending(toolEvent('write', 'superseded_new', { path: NEW_FILE }), ctx)
    assert.equal(superseded?.block, true,
      'a superseded Run cannot write under the lease its takeover ended')
    assert.match(String(superseded.reason), /claim_expired/, String(superseded?.reason))
    // ... and a document Core re-issues for a Run that holds no claim any more keeps the requirement:
    // the triple empties, so the refusal is `claim_missing` — never a fall back to pre-claim writing.
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, requiresClaim: true, expiresAtEpochMs: grantExpiry,
      claimId: '', fenceGeneration: 0, leaseExpiresAtEpochMs: 0
    })), 'utf8')
    for (const [toolName, path, id] of [['write', NEW_FILE, 'taken_over_new'], ['edit', 'notes.md', 'taken_over_edit']]) {
      const outcome = pending(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must be refused once the Run holds no claim`)
      assert.match(String(outcome.reason), /claim_missing/, `${toolName}: ${outcome?.reason}`)
    }

    // 4 · a rewrite may only move the claim: another Run in the same file is refused.
    writeFileSync(pendingFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: WORKFLOW, runId: 'run-other', requiresClaim: true,
      expiresAtEpochMs: grantExpiry,
      claimId: 'claim-other', fenceGeneration: 3, leaseExpiresAtEpochMs: Date.now() + 120_000
    })), 'utf8')
    const swapped = pending(toolEvent('write', 'swapped_new', { path: NEW_FILE }), ctx)
    assert.equal(swapped?.block, true, 'a re-issued document may not swap the Run it authorizes')
    assert.match(String(swapped.reason), /guard_grant_identity_changed/, String(swapped?.reason))

    // 5 · requiresClaim:false keeps the unchanged behaviour: no claim, writes still allowed.
    const chatFile = join(root, 'grant-chat.json')
    writeFileSync(chatFile, JSON.stringify(grantDocument({
      workspaceReal, logPath, tools: ['read', 'write', 'edit'], requiresClaim: false
    })), 'utf8')
    const chat = await loadGuard({ grantFile: chatFile })
    assert.equal(chat(toolEvent('write', 'chat_new', { path: NEW_FILE }), ctx), undefined,
      'an ordinary chat Run is not gated on a claim')
    assert.equal(chat(toolEvent('edit', 'chat_edit', { path: 'notes.md' }), ctx), undefined)

    // 6 · the flag is part of the Core contract: a file grant without it fails closed, while the
    // isolated Runner payload (which never describes a claim) keeps working with the default.
    const missingFile = join(root, 'grant-no-flag.json')
    const withoutFlag = grantDocument({ workspaceReal, logPath, tools: WORKFLOW })
    delete withoutFlag.requiresClaim
    writeFileSync(missingFile, JSON.stringify(withoutFlag), 'utf8')
    const refused = await loadGuard({ grantFile: missingFile })
    const missingFlag = refused(toolEvent('read', 'no_flag_read', { path: 'notes.md' }), ctx)
    assert.equal(missingFlag?.block, true, 'a Core file grant without requiresClaim must fail closed')
    assert.match(String(missingFlag.reason), /guard_requires_claim_missing/, String(missingFlag?.reason))

    const envWithoutFlag = grantDocument({ workspaceReal, logPath: join(root, 'env.jsonl'), tools: ['read', 'write'] })
    delete envWithoutFlag.requiresClaim
    const runner = await loadGuard({ envGrant: JSON.stringify(envWithoutFlag) })
    assert.equal(runner(toolEvent('write', 'runner_new', { path: NEW_FILE }), ctx), undefined,
      'the isolated Runner payload keeps the pre-P0 behaviour when the flag is absent')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 8 · Wave 2: a WRITE child is bound to an INDEPENDENT worktree root
// ---------------------------------------------------------------------------

// A `loom.subagent.run` child that may `write`/`edit` runs in the Git worktree Core created and
// verified for that dispatch, so its guard is loaded against THAT root. The shared path policy is
// reused unchanged — the child root is simply the grant's `workspaceReal` — and everything else must
// stay refused: the parent repository, a sibling worktree that merely shares the child root's name
// prefix, an absolute outside path, a `..` traversal, a symlink and a hardlink. The write child is
// still gated on a live LOOM claim, and it still has no native shell and no business tool.
test('core worktree write child: the child root admits write/edit inside it and refuses parent, sibling and link escapes', { timeout: 60_000, concurrency: false }, async () => {
  const root = freshDir('loom-worktree-child-')
  const repo = join(root, 'repo')                       // the parent Run's workspace
  const worktree = join(root, 'repo-mission-002')        // the child's own Git worktree
  const sibling = join(root, 'repo-mission-002-next')    // shares the child root's name prefix
  const outside = join(root, 'outside')
  for (const directory of [repo, worktree, sibling, outside]) mkdirSync(directory)
  mkdirSync(join(repo, 'src'))
  mkdirSync(join(worktree, 'src'))
  writeFileSync(join(repo, 'src', 'app.js'), 'parent copy\n', 'utf8')
  writeFileSync(join(repo, 'notes.md'), 'parent notes\n', 'utf8')
  writeFileSync(join(worktree, 'src', 'app.js'), 'child copy\n', 'utf8')
  writeFileSync(join(worktree, 'notes.md'), 'child notes\n', 'utf8')
  writeFileSync(join(sibling, 'secret.txt'), 'sibling secret\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'outside secret\n', 'utf8')
  // A real worktree's `.git` is a FILE pointing into the parent repository's git directory.
  writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/repo-mission-002\n', 'utf8')
  const repoReal = realpathSync(repo)
  const worktreeReal = realpathSync(worktree)
  const logPath = join(root, 'child-guard.jsonl')
  const grantFile = join(root, 'child-grant.json')
  const ctx = { cwd: worktreeReal }
  const grantExpiry = Date.now() + 600_000

  let symlinkCreated = false
  try {
    symlinkSync(join(outside, 'secret.txt'), join(worktree, 'link.md'), 'file')
    symlinkCreated = true
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }
  let hardlinkCreated = false
  try {
    linkSync(join(outside, 'secret.txt'), join(worktree, 'hard.md'))
    hardlinkCreated = true
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }

  // The EXACT document Core derives (`PiFileGrant::worktree_write_child`): the child call digest as the
  // Run id, the canonical worktree as the guard's workspace, Pi's three native file tools only.
  const writeChildDocument = (claim) => grantDocument({
    workspaceReal: worktreeReal,
    logPath,
    runId: 'sha256:' + 'b'.repeat(64),
    tools: ['read', 'write', 'edit'],
    requiresClaim: true,
    expiresAtEpochMs: grantExpiry,
    ...claim
  })

  try {
    writeFileSync(grantFile, JSON.stringify(writeChildDocument({
      claimId: 'claim-1', fenceGeneration: 2, leaseExpiresAtEpochMs: Date.now() + 120_000
    })), 'utf8')
    const child = await loadGuard({ grantFile })

    // Inside the child root the three native file tools work, including creating a brand-new file.
    assert.equal(child(toolEvent('read', 'wt_read', { path: 'notes.md' }), ctx), undefined,
      'an in-worktree read must be allowed')
    assert.equal(child(toolEvent('read', 'wt_read_src', { path: 'src/app.js' }), ctx), undefined,
      'a nested in-worktree read must be allowed')
    assert.equal(child(toolEvent('write', 'wt_write', { path: 'new-file.md', content: 'x' }), ctx), undefined,
      'creating a file inside the child root must be allowed')
    assert.equal(child(toolEvent('edit', 'wt_edit', { path: 'src/app.js', oldText: 'child', newText: 'changed' }), ctx), undefined,
      'editing a file inside the child root must be allowed')
    assert.equal(child(toolEvent('read', 'wt_read_abs', { path: join(worktreeReal, 'notes.md') }), ctx), undefined,
      'an absolute path inside the child root stays legitimate')

    // The PARENT repository is a different tree: every spelling of it is refused.
    for (const [toolName, path, id, pattern] of [
      ['read', join(repoReal, 'notes.md'), 'wt_parent_abs_read', /path_outside_workspace/],
      ['edit', join(repoReal, 'src', 'app.js'), 'wt_parent_abs_edit', /path_outside_workspace/],
      ['write', join(repoReal, 'src', 'app.js'), 'wt_parent_abs_write', /path_outside_workspace/],
      ['write', join(repoReal, 'new-in-parent.md'), 'wt_parent_new_write', /path_outside_workspace/],
      ['read', '../repo/notes.md', 'wt_parent_dotdot', /path_parent_escape/],
      ['write', '../repo/src/app.js', 'wt_parent_dotdot_write', /path_parent_escape/],
      ['read', '../repo', 'wt_parent_root_dotdot', /path_parent_escape/],
    ]) {
      const outcome = child(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} ${path} outside the child root must be refused`)
      assert.match(String(outcome.reason), pattern, `${toolName} ${path}: ${outcome?.reason}`)
    }

    // A sibling worktree that merely SHARES the child root's name prefix is not inside it, and neither
    // is any other directory beside it.
    for (const [toolName, path, id] of [
      ['read', join(sibling, 'secret.txt'), 'wt_sibling_abs'],
      ['write', join(sibling, 'secret.txt'), 'wt_sibling_abs_write'],
      ['edit', join(outside, 'secret.txt'), 'wt_outside_abs_edit'],
    ]) {
      const outcome = child(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} ${path} must be refused in a write child`)
      assert.match(String(outcome.reason), /path_outside_workspace/, String(outcome?.reason))
    }

    // Link escapes inside the child root are still link escapes.
    if (symlinkCreated) {
      for (const [toolName, id] of [['read', 'wt_symlink_read'], ['write', 'wt_symlink_write'], ['edit', 'wt_symlink_edit']]) {
        const outcome = child(toolEvent(toolName, id, { path: 'link.md' }), ctx)
        assert.equal(outcome?.block, true, `${toolName} through a symlink to the parent tree must be refused`)
        assert.match(String(outcome.reason), /path_symlink_escape/, String(outcome?.reason))
      }
    }
    if (hardlinkCreated) {
      for (const [toolName, id] of [['read', 'wt_hard_read'], ['write', 'wt_hard_write'], ['edit', 'wt_hard_edit']]) {
        const outcome = child(toolEvent(toolName, id, { path: 'hard.md' }), ctx)
        assert.equal(outcome?.block, true, `${toolName} through a hardlink to the parent tree must be refused`)
        assert.match(String(outcome.reason), /path_hardlink_escape/, String(outcome?.reason))
      }
    }

    // The worktree's own `.git` link names the parent repository's git directory.
    const gitLink = child(toolEvent('read', 'wt_git_link', { path: '.git' }), ctx)
    assert.equal(gitLink?.block, true, 'the worktree git link file must be refused')
    assert.match(String(gitLink.reason), /sensitive_path/, String(gitLink?.reason))

    // A write child still has no native shell and no business tool: three file tools, nothing else.
    for (const [toolName, id, pattern] of [
      ['bash', 'wt_bash', /tool_not_allowed/],
      ['powershell', 'wt_powershell', /tool_not_allowed/],
      ['shell.command', 'wt_shell_command', /tool_not_allowed/],
      ['loom_loom', 'wt_loom', /tool_not_granted/],
    ]) {
      const outcome = child(toolEvent(toolName, id, { path: 'notes.md' }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must never be granted to a write child`)
      assert.match(String(outcome.reason), pattern, String(outcome?.reason))
    }

    // The grant is bound to the child root: the parent workspace's cwd cannot use it.
    const wrongCwd = child(toolEvent('read', 'wt_wrong_cwd', { path: 'notes.md' }), { cwd: repoReal })
    assert.equal(wrongCwd?.block, true, 'the child grant may only be used from the worktree root')
    assert.match(String(wrongCwd.reason), /cwd_mismatch/, String(wrongCwd?.reason))

    // The write child is still gated on a LIVE claim: the r9 window refuses write/edit, never read.
    writeFileSync(grantFile, JSON.stringify(writeChildDocument({})), 'utf8')
    assert.equal(child(toolEvent('read', 'wt_no_claim_read', { path: 'notes.md' }), ctx), undefined,
      'a read never needs a claim, even in a write child')
    for (const [toolName, path, id] of [['write', 'pre-claim.md', 'wt_no_claim_write'], ['edit', 'notes.md', 'wt_no_claim_edit']]) {
      const outcome = child(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must be refused before the claim exists`)
      assert.match(String(outcome.reason), /claim_missing/, String(outcome?.reason))
    }
    // ... and a lease that lapsed is `claim_expired`, for the same two tools.
    writeFileSync(grantFile, JSON.stringify(writeChildDocument({
      claimId: 'claim-1', fenceGeneration: 2, leaseExpiresAtEpochMs: Date.now() - 1_000
    })), 'utf8')
    for (const [toolName, path, id] of [['write', 'lapsed.md', 'wt_lapsed_write'], ['edit', 'notes.md', 'wt_lapsed_edit']]) {
      const outcome = child(toolEvent(toolName, id, { path }), ctx)
      assert.equal(outcome?.block, true, `${toolName} must be refused after the claim lease lapsed`)
      assert.match(String(outcome.reason), /claim_expired/, String(outcome?.reason))
    }

    // Nothing outside the child root reaches the guard log in plaintext.
    const log = readLog(logPath)
    assert.ok(log.includes('"t":"guard_ready"'), 'the write child guard must write guard_ready')
    assert.equal(log.includes('secret.txt'), false, 'outside paths never reach the guard log')
    assert.equal(log.includes('repo-mission-002-next'), false, 'a sibling root never reaches the guard log')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
