/**
 * LOOM V2 — the managed Core share tool: "generate a single-file web page and
 * share it" (`loom_share_page`), added by the `workspace_workflow` policy.
 *
 * Why this file exists:
 * - A Run that produced a web page could hand bytes over with `loom.workspace.write`, but
 *   publishing a public link is an OWNER decision, not a model decision. This bridge is the
 *   typed path for exactly that: one tool whose every call ends in a real user dialog through
 *   the existing Pi extension-UI channel (`ctx.ui.confirm`), and whose mint happens in Core
 *   through the same trusted bound CLI the `loom_loom` bridge uses — no second transport, no
 *   new approval system, no model-supplied identity.
 *
 * The confirmation contract (core-observable, never a model boolean):
 * - The tool parameters are closed: {title, html, expiry}. There is no `confirmed` field and
 *   no owner/user/token field; every such key is refused before a child exists.
 * - `share-page request` hands the page to Core, which reads the bytes, hashes them and
 *   creates one pending request bound to THIS Run's (runId, executionEpoch). Core composes
 *   the exact dialog title and message — including the human-readable title, size, expiry,
 *   content fingerprint and the `loom-share-confirm:<requestId>` marker line.
 * - This bridge shows that Core-composed message VERBATIM through `ctx.ui.confirm`. It never
 *   edits, translates or wraps the message; a dialog the user answers is therefore exactly
 *   the dialog Core minted.
 * - The user's answer flows through the existing extension-UI channel (Core's pending dialogs
 *   and `pi.extensionUi.respond`), where Core records, per requestId, that a human answered
 *   the dialog bearing that marker. Only then does `share-page confirm` mint the link; Core
 *   refuses with `share.confirmation_missing` otherwise. The pending request expires and a
 *   Run can hold only one at a time.
 *
 * This file is a pure contract plus one injected-runtime orchestrator:
 * - No top-level side effects: importing it starts no process and touches no credential or
 *   environment, so `scripts/lib/share-tool.test.mjs` validates the SAME bytes production runs.
 * - It grants nothing on its own. Authority stays in Core: the child carries only the CLI
 *   context / binding credential Core already injected into this Host.
 *
 * Non-goals (hard boundaries):
 * - No `bash`, no shell, no model text in argv. The argv is fixed words from a closed table;
 *   the parameters travel on stdin only.
 * - The only file this module ever creates is one temporary copy of the page under this Run's
 *   `LOOM_RUN_TMP` (exclusive, 0600, name derived from the content digest), removed when the
 *   flow ends. Core reads it during `request`; nothing outside that directory is written.
 * - No silent retry: an unknown outcome is reported as indeterminate instead of being re-sent
 *   with a fresh request id.
 */

import {
  REQUEST_ID_ENV,
  RUN_TMP_ENV,
  resolveTrustedCli,
  runInvocation,
  type RunResult,
  type SpawnFn,
} from "./managed-workflow-tool.ts";
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export const SHARE_PAGE_TOOL_NAME = "loom_share_page";
/** Set by Core's `file_grant.rs` for the workflow policy (mirrored there). */
export const SHARE_PAGE_GRANT_SCHEMA = "loom.runtime.file-guard.v1";
export const SHARE_EXPIRIES = Object.freeze(["1d", "7d", "30d", "never"]);
export type ShareExpiry = (typeof SHARE_EXPIRIES)[number]
/** The human expiry label, mirroring Core's dialog wording exactly. */
export const SHARE_EXPIRY_LABELS = Object.freeze({
  "1d": "1 天 · 1 day",
  "7d": "7 天 · 7 days",
  "30d": "30 天 · 30 days",
  never: "永不过期 · never expires",
} as const satisfies Record<ShareExpiry, string>)
export function shareExpiryLabel(expiry: ShareExpiry): string {
  return SHARE_EXPIRY_LABELS[expiry]
}
export const MAX_SHARE_PAGE_BYTES = 2 * 1024 * 1024
export const MAX_SHARE_TITLE_CHARS = 200
/** The exact dialog marker Core embeds in the confirm message. */
export const SHARE_CONFIRM_MARKER_PREFIX = "loom-share-confirm:"
/** Fixed CLI words. Never assembled from model text. */
export const SHARE_REQUEST_ARGV = Object.freeze(["share-page", "request"])
export const SHARE_CONFIRM_ARGV = Object.freeze(["share-page", "confirm"])
export const SHARE_CANCEL_ARGV = Object.freeze(["share-page", "cancel"])
/** How long the user's confirm dialog stays open before the flow gives up. */
export const DIALOG_CONFIRM_TIMEOUT_MS = 10 * 60_000
const SHARE_REQUEST_ID_NAMESPACE = "loom.share.request-id.v1"
/** The request result must echo the marker for THIS request. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SHARE_TEMP_PREFIX = "share-page-"

const CODE_OK = "ok"
const CODE_USER_DECLINED = "share_user_declined"
const CODE_UI_UNAVAILABLE = "share_ui_unavailable"
/** The one Core operation each fixed follow-up argv maps to. */
const SHARE_FOLLOWUP_OPERATIONS = Object.freeze([
  { argv: SHARE_CONFIRM_ARGV, operation: "share.page.confirm" },
  { argv: SHARE_CANCEL_ARGV, operation: "share.page.cancel" },
] as const)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

/**
 * Identity an operation could try to claim for itself, or a decision it could
 * try to pre-make. Never accepted from the model: the share owner is derived in
 * Core from the authenticated Run, and the confirm decision is the user's real
 * dialog answer.
 */
export const FORBIDDEN_SHARE_INPUT_KEYS = Object.freeze([
  "confirmed",
  "approved",
  "owner",
  "ownerUserId",
  "userId",
  "user",
  "token",
  "shareId",
  "shareUrl",
  "urlPath",
  "requestId",
  "agentRunId",
  "runId",
  "botId",
  "agentId",
  "executionEpoch",
  "force",
  "skipConfirmation",
])

/** The closed tool parameters: title, one single-file HTML page, one expiry. */
export function validateSharePageParams(params: unknown):
  | { ok: true; call: { title: string; html: string; expiry: ShareExpiry } }
  | { ok: false; code: string } {
  if (!isRecord(params)) return { ok: false, code: "share_params_not_object" }
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_SHARE_INPUT_KEYS.includes(key)) return { ok: false, code: `share_identity_not_allowed:${key}` }
    if (key !== "title" && key !== "html" && key !== "expiry") return { ok: false, code: `share_param_unknown:${key}` }
  }
  const { title, html, expiry } = params
  if (typeof title !== "string") return { ok: false, code: "share_title_invalid" }
  if (title.length === 0 || title.length > MAX_SHARE_TITLE_CHARS) return { ok: false, code: "share_title_invalid" }
  if (typeof html !== "string") return { ok: false, code: "share_html_invalid" }
  if (html.length === 0 || html.trim().length === 0) return { ok: false, code: "share_html_empty" }
  // The limit is bytes, not characters: a CJK page cannot pass as "small".
  if (Buffer.byteLength(html, "utf8") > MAX_SHARE_PAGE_BYTES) return { ok: false, code: "share_html_too_large" }
  if (typeof expiry !== "string" || !SHARE_EXPIRIES.includes(expiry as ShareExpiry)) {
    return { ok: false, code: "share_expiry_invalid" }
  }
  return { ok: true, call: { title, html, expiry: expiry as ShareExpiry } }
}

// ---------------------------------------------------------------------------
// Request identity
// ---------------------------------------------------------------------------

/**
 * Deterministic request id for one provider tool call stage:
 * `sha256(namespace, runId, executionEpoch, operation, toolCallId)` as UUIDv8.
 * The same stage retried inside the same Run replays in Core; a different call
 * or stage can never collide. The model supplies none of these inputs.
 */
export function deriveShareRequestId(input: {
  runId: string
  executionEpoch: number
  operation: string
  toolCallId: string
}): string {
  const hex = createHash("sha256")
    .update([SHARE_REQUEST_ID_NAMESPACE, input.runId, String(input.executionEpoch), input.operation, input.toolCallId].join("\0"))
    .digest("hex")
    .slice(0, 32)
    .split("")
  hex[12] = "8"
  hex[16] = "89ab"[Number.parseInt(hex[16], 16) & 0x3]
  const s = hex.join("")
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

// ---------------------------------------------------------------------------
// Temporary page file
// ---------------------------------------------------------------------------

/** The filesystem seam, so the contract test proves the policy without a real Run directory. */
export type ShareFs = {
  /** Canonical absolute path of an existing real directory, or null. */
  canonicalDirectory(path: string): string | null
  /** Exclusive create that throws `code: "EEXIST"` instead of replacing a name. */
  writeExclusive(path: string, bytes: Buffer): void
  /** Canonical absolute path of an existing regular file, or null. */
  canonicalFile(path: string): string | null
  /** Best-effort unlink. */
  unlink(path: string): void
}

/** Production seam. Nothing here searches PATH, follows a symlink or consults the model. */
export function shareFs(): ShareFs {
  return {
    canonicalDirectory(path) {
      try {
        if (!lstatSync(path).isDirectory()) return null
        return realpathSync(path)
      } catch {
        return null
      }
    },
    writeExclusive(path, bytes) {
      const descriptor = openSync(path, "wx", 0o600)
      try {
        writeSync(descriptor, bytes)
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
    },
    canonicalFile(path) {
      try {
        const info = lstatSync(path)
        if (info.isSymbolicLink() || !info.isFile()) return null
        return realpathSync(path)
      } catch {
        return null
      }
    },
    unlink(path) {
      try {
        unlinkSync(path)
      } catch {
        // A temp file that is already gone needs no cleanup.
      }
    },
  }
}

/** The temp name is derived from the content digest: one page, one name. */
export function shareTempFileName(sha256: string): string {
  return `${SHARE_TEMP_PREFIX}${sha256.slice(0, 16)}.html`
}

export type ShareTempFile = { path: string; sha256: string; byteSize: number }

/**
 * Write the page into this Run's run-private temp directory: exclusive create,
 * 0600, no path from the model, and a post-write canonical check so no symlink
 * can stand in for the file. A Host without a usable run-tmp refuses rather
 * than guessing a directory.
 */
export function writeShareTempFile(runTmp: unknown, html: string, fsApi?: ShareFs): { ok: true; file: ShareTempFile } | { ok: false; code: string } {
  const fs = fsApi ?? shareFs()
  if (typeof runTmp !== "string" || runTmp.length === 0) return { ok: false, code: "share_run_tmp_missing" }
  const root = fs.canonicalDirectory(runTmp)
  if (root === null) return { ok: false, code: "share_run_tmp_unavailable" }
  const bytes = Buffer.from(html, "utf8")
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const target = join(root, shareTempFileName(sha256))
  try {
    fs.writeExclusive(target, bytes)
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : ""
    if (code === "EEXIST") {
      // Same digest means same bytes: reuse the existing copy only when it still
      // resolves to this exact directory.
      if (fs.canonicalFile(target) === target) {
        return { ok: true, file: { path: target, sha256, byteSize: bytes.length } }
      }
      return { ok: false, code: "share_temp_conflict" }
    }
    return { ok: false, code: "share_temp_write_failed" }
  }
  if (fs.canonicalFile(target) !== target) return { ok: false, code: "share_temp_escaped" }
  return { ok: true, file: { path: target, sha256, byteSize: bytes.length } }
}

/** Remove one temp page file this bridge wrote (best-effort, bounded). */
export function removeShareTempFile(file: ShareTempFile | null | undefined, fsApi?: ShareFs): void {
  if (!file) return
  ;(fsApi ?? shareFs()).unlink(file.path)
}

// ---------------------------------------------------------------------------
// Grant and invocation planning
// ---------------------------------------------------------------------------

/**
 * The live grant checks every call repeats: bound to THIS Run, not expired, and
 * still carrying the share tool. Mirrors the workflow bridge's checks so the
 * two managed tools can never disagree about what a grant admits.
 */
export function shareGrantProblem(
  grant: unknown,
  binding: { agentRunId: string; executionEpoch: number },
  nowMs: number,
): string | null {
  if (!isRecord(grant)) return "share_grant_missing"
  if (grant.schema !== SHARE_PAGE_GRANT_SCHEMA) return "share_grant_schema_mismatch"
  if (grant.runId !== binding.agentRunId || grant.executionEpoch !== binding.executionEpoch) {
    return "share_grant_binding_mismatch"
  }
  if (!Array.isArray(grant.allowedTools) || !grant.allowedTools.includes(SHARE_PAGE_TOOL_NAME)) {
    return "share_tool_not_granted"
  }
  const expiresAt = grant.expiresAtEpochMs
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || nowMs >= expiresAt) {
    return "share_grant_expired"
  }
  return null
}

export type ShareInvocationPlan = {
  cliPath: string
  argv: readonly string[]
  env: Record<string, string>
  stdin: string
  operation: string
  requestId: string
}

function sharePlanEnv(baseEnv: Record<string, string | undefined>, requestId: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") env[key] = value
  }
  env[REQUEST_ID_ENV] = requestId
  return env
}

/**
 * Plan `share-page request`: the trusted CLI, fixed words, and the page file
 * Core will read. The stdin carries title/expiry plus the temp path and the
 * digest the bridge computed, so Core can refuse bytes that changed on disk.
 */
export function planSharePageInvocation(options: {
  toolCallId: unknown
  params: unknown
  grant: unknown
  binding: { agentRunId: string; executionEpoch: number }
  nowMs: number
  cliPath: unknown
  baseEnv: Record<string, string | undefined>
  fsApi?: ShareFs
}): { ok: true; plan: ShareInvocationPlan; tempFile: ShareTempFile } | { ok: false; code: string } {
  if (typeof options.toolCallId !== "string" || options.toolCallId.trim().length === 0) {
    return { ok: false, code: "share_tool_call_id_missing" }
  }
  const grantProblem = shareGrantProblem(options.grant, options.binding, options.nowMs)
  if (grantProblem) return { ok: false, code: grantProblem }
  const validated = validateSharePageParams(options.params)
  if (!validated.ok) return validated
  const resolved = resolveTrustedCli(options.cliPath)
  if (!resolved.ok) return { ok: false, code: resolved.code }
  const written = writeShareTempFile(options.baseEnv[RUN_TMP_ENV], validated.call.html, options.fsApi)
  if (!written.ok) return written
  const requestId = deriveShareRequestId({
    runId: options.binding.agentRunId,
    executionEpoch: options.binding.executionEpoch,
    operation: "share.page.request",
    toolCallId: options.toolCallId,
  })
  return {
    ok: true,
    tempFile: written.file,
    plan: {
      cliPath: resolved.cliPath,
      argv: SHARE_REQUEST_ARGV,
      env: sharePlanEnv(options.baseEnv, requestId),
      stdin: JSON.stringify({
        title: validated.call.title,
        expiry: validated.call.expiry,
        htmlPath: written.file.path,
        htmlSha256: written.file.sha256,
        byteSize: written.file.byteSize,
      }),
      operation: "share.page.request",
      requestId,
    },
  }
}

/**
 * Plan `share-page confirm` / `share-page cancel` for one Core-issued request.
 * The requestId must be a UUID Core issued (echoed back), never model text.
 */
export function planShareFollowUp(options: {
  argv: readonly string[]
  requestId: unknown
  grant: unknown
  binding: { agentRunId: string; executionEpoch: number }
  nowMs: number
  cliPath: unknown
  baseEnv: Record<string, string | undefined>
}): { ok: true; plan: ShareInvocationPlan } | { ok: false; code: string } {
  const grantProblem = shareGrantProblem(options.grant, options.binding, options.nowMs)
  if (grantProblem) return { ok: false, code: grantProblem }
  if (typeof options.requestId !== "string" || !UUID_SHAPE.test(options.requestId)) {
    return { ok: false, code: "share_request_id_invalid" }
  }
  const operation = SHARE_FOLLOWUP_OPERATIONS.find((entry) =>
    entry.argv.length === options.argv.length && entry.argv.every((word, index) => word === options.argv[index]))
  if (!operation) return { ok: false, code: "share_followup_argv_invalid" }
  const resolved = resolveTrustedCli(options.cliPath)
  if (!resolved.ok) return { ok: false, code: resolved.code }
  const requestId = deriveShareRequestId({
    runId: options.binding.agentRunId,
    executionEpoch: options.binding.executionEpoch,
    operation: operation.operation,
    toolCallId: options.requestId,
  })
  return {
    ok: true,
    plan: {
      cliPath: resolved.cliPath,
      argv: options.argv,
      env: sharePlanEnv(options.baseEnv, requestId),
      stdin: JSON.stringify({ requestId: options.requestId }),
      operation: operation.operation,
      requestId,
    },
  }
}

// ---------------------------------------------------------------------------
// Core result parsing
// ---------------------------------------------------------------------------

/**
 * Parse `share-page request`'s result. Core composes the exact dialog strings
 * and embeds the marker for THIS request; a result whose message lost the
 * marker is refused instead of shown.
 */
export function parseShareRequestOutcome(text: unknown):
  | { ok: true; requestId: string; dialogTitle: string; dialogMessage: string; autoConfirmed: boolean }
  | { ok: false; code: string } {
  if (typeof text !== "string" || text.length === 0) return { ok: false, code: "share_request_unreadable" }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: "share_request_unreadable" }
  }
  if (!isRecord(parsed)) return { ok: false, code: "share_request_unreadable" }
  const { requestId, dialogTitle, dialogMessage, autoConfirmed } = parsed
  if (typeof requestId !== "string" || !UUID_SHAPE.test(requestId)) return { ok: false, code: "share_request_unreadable" }
  if (typeof dialogTitle !== "string" || dialogTitle.length === 0 || dialogTitle.length > 256) {
    return { ok: false, code: "share_request_unreadable" }
  }
  if (typeof dialogMessage !== "string" || dialogMessage.length === 0 || dialogMessage.length > 8192) {
    return { ok: false, code: "share_request_unreadable" }
  }
  if (!dialogMessage.includes(`${SHARE_CONFIRM_MARKER_PREFIX}${requestId}`)) {
    return { ok: false, code: "share_request_marker_missing" }
  }
  return { ok: true, requestId, dialogTitle, dialogMessage, autoConfirmed: autoConfirmed === true }
}

/** Parse `share-page confirm`'s result into the minted link. Core answers exactly
 *  three fields; the human expiry label is derived from the call's own validated
 *  expiry, never from the reply. */
export function parseShareConfirmOutcome(text: unknown):
  | { ok: true; shareId: string; urlPath: string; expiresAt: string | null }
  | { ok: false; code: string } {
  if (typeof text !== "string" || text.length === 0) return { ok: false, code: "share_confirm_unreadable" }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: "share_confirm_unreadable" }
  }
  if (!isRecord(parsed)) return { ok: false, code: "share_confirm_unreadable" }
  const { shareId, urlPath, expiresAt } = parsed
  if (typeof shareId !== "string" || shareId.length === 0 || shareId.length > 128) {
    return { ok: false, code: "share_confirm_unreadable" }
  }
  if (typeof urlPath !== "string" || !urlPath.startsWith("/s/")) return { ok: false, code: "share_confirm_unreadable" }
  if (expiresAt !== null && typeof expiresAt !== "string") return { ok: false, code: "share_confirm_unreadable" }
  return { ok: true, shareId, urlPath, expiresAt }
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/** The dialog seam (`ctx.ui`) the extension hands to the tool execution. */
export type ShareUi = { confirm(title: string, message: string, opts?: Record<string, unknown>): Promise<unknown> }

/**
 * The whole tool call: plan → hand bytes to Core → show Core's dialog verbatim →
 * mint on a real confirm, cancel on a decline. Every stage cleans up the temp
 * page file; a declined or unavailable UI never leaves a pending request
 * undiscarded (best-effort cancel; Core's TTL is the backstop).
 */
export async function executeSharePageTool(options: {
  toolCallId: unknown
  params: unknown
  grant: unknown
  binding: { agentRunId: string; executionEpoch: number }
  nowMs: number
  cliPath: unknown
  baseEnv: Record<string, string | undefined>
  signal?: AbortSignal | undefined
  spawn: SpawnFn
  ui: unknown
  fsApi?: ShareFs
  /** Test seams; production uses the defaults. */
  run?: typeof runInvocation
  timeoutMs?: number
}): Promise<RunResult> {
  const run = options.run ?? runInvocation
  const fsApi = options.fsApi
  // The expiry label for the final result comes from the call's own validated
  // expiry — the Core reply carries only the three mint fields.
  const validated = validateSharePageParams(options.params)
  if (!validated.ok) return failure(validated.code, "分享工具拒绝：参数或授权不满足，未创建链接。", false)
  const expiryLabel = shareExpiryLabel(validated.call.expiry)
  const planned = planSharePageInvocation({
    toolCallId: options.toolCallId,
    params: options.params,
    grant: options.grant,
    binding: options.binding,
    nowMs: options.nowMs,
    cliPath: options.cliPath,
    baseEnv: options.baseEnv,
    fsApi,
  })
  if (!planned.ok) return failure(planned.code, "分享工具拒绝：参数或授权不满足，未创建链接。", false)
  if (!isRecord(options.ui) || typeof options.ui.confirm !== "function") {
    return failure(CODE_UI_UNAVAILABLE, "分享工具拒绝：当前没有可用的用户确认界面，未创建链接。", false)
  }
  const confirm: (title: string, message: string) => Promise<unknown> = (title, message) =>
    options.ui.confirm(title, message, { signal: options.signal, timeoutMs: DIALOG_CONFIRM_TIMEOUT_MS })
  try {
    const requestOutcome = await run({
      spawn: options.spawn,
      plan: planned.plan,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    if (requestOutcome.isError) return requestOutcome
    const request = parseShareRequestOutcome(requestOutcome.text)
    if (!request.ok) return failure(request.code, "分享请求结果不可读，未创建链接。 Outcome unknown; do not replay this call.", true)
    const confirmed = request.autoConfirmed ? true : await confirm(request.dialogTitle, request.dialogMessage)
    if (confirmed !== true) {
      // The user said no (or the dialog timed out): discard the pending request.
      const cancelled = await planShareFollowUp({
        argv: SHARE_CANCEL_ARGV,
        requestId: request.requestId,
        grant: options.grant,
        binding: options.binding,
        nowMs: Date.now(),
        cliPath: planned.plan.cliPath,
        baseEnv: options.baseEnv,
      })
      if (cancelled.ok) {
        await run({ spawn: options.spawn, plan: cancelled.plan, signal: options.signal, timeoutMs: options.timeoutMs })
      }
      return { isError: false, code: CODE_USER_DECLINED, text: "用户未确认，未创建分享链接。", indeterminate: false }
    }
    const followUp = planShareFollowUp({
      argv: SHARE_CONFIRM_ARGV,
      requestId: request.requestId,
      grant: options.grant,
      binding: options.binding,
      nowMs: Date.now(),
      cliPath: planned.plan.cliPath,
      baseEnv: options.baseEnv,
    })
    if (!followUp.ok) return failure(followUp.code, "分享确认计划被拒绝，链接可能未创建。 Outcome unknown; do not replay this call.", true)
    const confirmOutcome = await run({
      spawn: options.spawn,
      plan: followUp.plan,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    if (confirmOutcome.isError) return confirmOutcome
    const minted = parseShareConfirmOutcome(confirmOutcome.text)
    if (!minted.ok) return failure(minted.code, "分享结果不可读。 Outcome unknown; do not replay this call.", true)
    const expiry = minted.expiresAt === null ? "" : `，${minted.expiresAt} 失效`
    const confirmNote = request.autoConfirmed
      ? "当前助手已开启全权限，已自动确认；可随时在“我的分享”里停止分享。"
      : "用户已在确认弹窗中同意；可随时在“我的分享”里停止分享。"
    return {
      isError: false,
      code: CODE_OK,
      text: `已创建分享链接（${expiryLabel}${expiry}）：${minted.urlPath}\n${confirmNote}`,
      indeterminate: false,
    }
  } finally {
    removeShareTempFile(planned.ok ? planned.tempFile : null, fsApi)
  }
}

function failure(code: string, text: string, indeterminate: boolean): RunResult {
  return { isError: true, code, text, indeterminate }
}
