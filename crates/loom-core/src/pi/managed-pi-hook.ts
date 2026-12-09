/**
 * LOOM V2 — the managed Pi Hook bridge: one reviewed catalog item body
 * (`{"rules":[...]}`, one to four unique events per Run) executed by the Pi Host that
 * Core already launched for this exact AgentRun.
 *
 * What this file is:
 * - A fail-closed native Pi extension loaded with an explicit `--extension <this file>`.
 *   It registers exactly the events the frozen snapshot names:
 *   `PreToolUse` (`deny_tool`: an exact tool name plus an optional normalized
 *   workspace-relative `pathPrefix`), and `PostToolUse`, `SessionStart`, `Stop`
 *   (`audit_log`, which carries no other fields and never decides anything).
 * - Evidence, not authority: every decision and every audited boundary is appended as one
 *   JSON line to `receipts.jsonl`, the sibling of the frozen `snapshot.json` that Core wrote
 *   into this Host's FRESH private directory. It never writes inside the workspace.
 *
 * Hard boundaries (a rule that asks for anything else is refused, never softened):
 * - It registers no shell, no code execution and no tool. `tool_call` may only return
 *   `{block:true, reason}`; it never returns an allow verdict and never mutates
 *   `event.input`.
 * - It never records tool input or tool output. `tool_call`/`tool_result` receipts carry the
 *   redacted tool name only (`read|write|edit|bash|grep|find|ls|other`) and a bounded
 *   `parts=` count, so a receipt cannot become a copy of the conversation or of the file.
 * - No snapshot, no identity, no journal, no verdict: a missing/invalid/hash-mismatched
 *   snapshot, a snapshot outside the Host private directory, an unusable journal, an
 *   ambiguous path or an internal error all BLOCK the tool call.
 *
 * The readiness fence:
 * - `SessionStart` receipts are emitted only for a `new` or `switch` session, never for the
 *   process `startup` of the same session, and the run's last line is then the closed
 *   `{"kind":"ready",...}` record. Core requires that exact identity match before it prompts
 *   and strips only that one validated line; anything else stays evidence.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

export const HOOK_SNAPSHOT_ENV = "LOOM_PI_HOOK_SNAPSHOT";
export const HOOK_SHA256_ENV = "LOOM_PI_HOOK_SHA256";
export const HOOK_SNAPSHOT_NAME = "snapshot.json";
export const HOOK_RECEIPTS_NAME = "receipts.jsonl";
export const HOOK_SCHEMA_VERSION = 1;
export const HOOK_RULE_LIMIT = 4;
export const MAX_SUMMARY_PARTS = 8;
export const HOOK_EVENTS = Object.freeze([
  "PreToolUse",
  "PostToolUse",
  "SessionStart",
  "Stop",
] as const);
export const HOOK_DECISIONS = Object.freeze(["denied", "pass"] as const);
export const HOOK_STATUSES = Object.freeze(["denied", "ok", "error"] as const);
/** The only tool names a PostToolUse receipt may carry; everything else is `other`. */
export const POST_TOOL_NAMES = Object.freeze([
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "find",
  "ls",
  "other",
] as const);
const READY_SESSION_REASONS = Object.freeze(["new", "switch", "resume"]);
const PATH_ARGUMENT_KEYS = Object.freeze([
  "path",
  "filePath",
  "file_path",
  "dir",
  "directory",
  "cwd",
  "target",
]);
const DIGEST = /^[0-9a-f]{64}$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SNAPSHOT_BYTES = 64 * 1024;
const MAX_RECEIPTS_BYTES = 8 * 1024 * 1024;
export const DENY_REASON = "LOOM managed Hook denied this tool call";

export type PiHookPoint = (typeof HOOK_EVENTS)[number]
export type PiHookRuleAction = "deny_tool" | "audit_log"
export type PiHookDecision = (typeof HOOK_DECISIONS)[number]
export type PiHookStatus = (typeof HOOK_STATUSES)[number]
export type PostToolName = (typeof POST_TOOL_NAMES)[number]

export interface PiHookRule {
  event: PiHookPoint
  action: PiHookRuleAction
  toolName?: string
  pathPrefix?: string
}

export interface PiHookSnapshot {
  schemaVersion: number
  agentRunId: string
  executionEpoch: number
  snapshotDigest: string
  hookId: string
  workspaceRoot: string
  rules: PiHookRule[]
}

export interface HookHost {
  snapshot: PiHookSnapshot
  /** Exact frozen rule digest Core reported for this Run. */
  snapshotDigest: string
  /** Core-resolved workspace root; receipts never land inside it. */
  workspaceRoot: string
  receiptsPath: string
  /** Next free contiguous receipt sequence number. */
  nextSeq: number
}

export type HookHostLoad = { ok: true; host: HookHost } | { ok: false; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason }
}

/**
 * The snapshot's own path prefix is already workspace-relative; accept only one normalized
 * spelling so that a reviewer and the receipt agree byte for byte.
 */
export function normalizePathPrefix(value: unknown): string | null {
  if (typeof value !== "string") return null
  const prefix = value.trim()
  if (prefix.length === 0 || prefix.length > 256) return null
  if (prefix.includes("\\") || prefix.includes("\u0000") || prefix.startsWith("/")) return null
  if (prefix.includes(":") || prefix.endsWith("/")) return null
  const parts = prefix.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null
  return prefix
}

/** One parsed rule, or a closed reason. Unknown keys are refused, never ignored. */
function parseRule(value: unknown, index: number): PiHookRule | string {
  if (!isRecord(value)) return `rule_${index}_invalid`
  const allowed = new Set(["event", "action", "toolName", "pathPrefix"])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return `rule_${index}_unknown_field`
  }
  const event = value.event
  if (typeof event !== "string" || !(HOOK_EVENTS as readonly string[]).includes(event)) {
    return `rule_${index}_event_unsupported`
  }
  const action = value.action
  if (action === "audit_log") {
    if (event === "PreToolUse") return `rule_${index}_action_unsupported`
    // An audit rule carries no decision field at all: it cannot deny and cannot target.
    if ("toolName" in value || "pathPrefix" in value) return `rule_${index}_audit_fields`
    return { event: event as PiHookPoint, action }
  }
  if (action !== "deny_tool") return `rule_${index}_action_unsupported`
  if (event !== "PreToolUse") return `rule_${index}_deny_event_unsupported`
  const toolName = value.toolName
  if (typeof toolName !== "string" || !TOOL_NAME.test(toolName)) return `rule_${index}_tool_invalid`
  const rule: PiHookRule = { event: "PreToolUse", action, toolName }
  if ("pathPrefix" in value) {
    const prefix = normalizePathPrefix(value.pathPrefix)
    if (prefix === null) return `rule_${index}_path_prefix_invalid`
    rule.pathPrefix = prefix
  }
  return rule
}

/**
 * Validate one frozen snapshot. Only the caller-supplied catalog body shape is accepted:
 * `{"rules":[...]}`, one to four rules, unique events, no shell/code/tool registration.
 */
export function parseHookSnapshot(body: unknown): { ok: true; snapshot: PiHookSnapshot } | { ok: false; reason: string } {
  if (!isRecord(body)) return fail("snapshot_invalid")
  const allowed = new Set([
    "schemaVersion",
    "agentRunId",
    "executionEpoch",
    "snapshotDigest",
    "hookId",
    "workspaceRoot",
    "rules",
  ])
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return fail("snapshot_unknown_field")
  }
  if (body.schemaVersion !== HOOK_SCHEMA_VERSION) return fail("snapshot_schema_unsupported")
  if (typeof body.agentRunId !== "string" || body.agentRunId.length === 0 || body.agentRunId.length > 128) {
    return fail("snapshot_run_invalid")
  }
  const epoch = body.executionEpoch
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) {
    return fail("snapshot_epoch_invalid")
  }
  if (typeof body.snapshotDigest !== "string" || !DIGEST.test(body.snapshotDigest)) {
    return fail("snapshot_digest_invalid")
  }
  if (typeof body.hookId !== "string" || body.hookId.length === 0 || body.hookId.length > 160) {
    return fail("snapshot_hook_invalid")
  }
  if (typeof body.workspaceRoot !== "string" || !isAbsolute(body.workspaceRoot)) {
    return fail("snapshot_workspace_invalid")
  }
  const raw = body.rules
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > HOOK_RULE_LIMIT) {
    return fail("snapshot_rules_invalid")
  }
  const rules: PiHookRule[] = []
  const events = new Set<string>()
  for (let index = 0; index < raw.length; index += 1) {
    const parsed = parseRule(raw[index], index)
    if (typeof parsed === "string") return fail(parsed)
    if (events.has(parsed.event)) return fail(`rule_${index}_event_duplicate`)
    events.add(parsed.event)
    rules.push(parsed)
  }
  return {
    ok: true,
    snapshot: {
      schemaVersion: HOOK_SCHEMA_VERSION,
      agentRunId: body.agentRunId,
      executionEpoch: epoch,
      snapshotDigest: body.snapshotDigest,
      hookId: body.hookId,
      workspaceRoot: body.workspaceRoot,
      rules,
    },
  }
}

function foldPath(value: string): string {
  // Windows filesystem identity is case-insensitive; compare the folded spelling only.
  return sep === "\\" ? value.toLowerCase() : value
}

/** A workspace-relative, forward-slash path, or `null` when it cannot be proven contained. */
export function normalizeWorkspacePath(value: unknown, workspaceRoot: string): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null
  if (value.includes("\u0000")) return null
  const root = resolve(workspaceRoot)
  const absolute = isAbsolute(value) ? resolve(value) : resolve(root, value)
  const foldedRoot = foldPath(root)
  const foldedAbsolute = foldPath(absolute)
  if (foldedAbsolute === foldedRoot) return ""
  const prefix = foldedRoot.endsWith(sep) ? foldedRoot : `${foldedRoot}${sep}`
  if (!foldedAbsolute.startsWith(prefix)) return null
  // Component matching only: `src/gen` is never a prefix of `src/generator`.
  return foldedAbsolute.slice(prefix.length).split(sep).join("/")
}

/** Whole-component, case-folded prefix test. An empty prefix covers the whole workspace. */
export function pathPrefixMatches(prefix: string, relativePath: string): boolean {
  const wanted = foldPath(prefix).split("/")
  const actual = foldPath(relativePath).split("/")
  if (actual.length < wanted.length) return false
  return wanted.every((part, index) => part === actual[index])
}

/** Every path-shaped argument of one native tool call, normalized; ambiguous means blocked. */
export function toolCallPaths(input: unknown, workspaceRoot: string): { ok: true; paths: string[] } | { ok: false } {
  if (input === undefined || input === null) return { ok: true, paths: [] }
  if (!isRecord(input)) return { ok: false }
  const paths: string[] = []
  for (const key of PATH_ARGUMENT_KEYS) {
    if (!(key in input)) continue
    const normalized = normalizeWorkspacePath(input[key], workspaceRoot)
    if (normalized === null) return { ok: false }
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return { ok: true, paths }
}

/**
 * The single deny decision. `undefined` means "no rule matched" — it is not an allow
 * verdict: this bridge never grants anything.
 */
export function matchDenyRule(
  rules: readonly PiHookRule[],
  toolName: string,
  paths: readonly string[] | null,
): PiHookRule | null {
  for (const rule of rules) {
    if (rule.action !== "deny_tool" || rule.event !== "PreToolUse") continue
    if (rule.toolName !== toolName) continue
    if (rule.pathPrefix === undefined) return rule
    // A path-scoped rule needs the path: when it is absent or ambiguous we fail closed.
    if (paths === null || paths.length === 0) return rule
    if (paths.some((path) => pathPrefixMatches(rule.pathPrefix as string, path))) return rule
  }
  return null
}

export function redactedToolName(toolName: unknown): PostToolName {
  return typeof toolName === "string" && (POST_TOOL_NAMES as readonly string[]).includes(toolName)
    ? (toolName as PostToolName)
    : "other"
}

/** `0..8` rendered as a digit, anything larger as the frozen `8+` label. */
export function partsLabel(count: number): string {
  const bounded = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  return bounded >= MAX_SUMMARY_PARTS ? `${MAX_SUMMARY_PARTS}+` : String(bounded)
}

function postResultParts(event: Record<string, unknown>): number {
  const content = event.content
  if (Array.isArray(content)) return content.length
  const parts = event.parts
  return Array.isArray(parts) ? parts.length : 0
}

function receiptSeq(row: unknown, expectedSeq: number): number | null {
  if (!isRecord(row)) return null
  const seq = row.seq
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq === expectedSeq ? seq : null
}

/**
 * Load the Host-private identity once. Any deviation is a closed reason: the caller then
 * blocks instead of guessing which Run a receipt would belong to.
 */
export function loadHookHost(env: Record<string, string | undefined>): HookHostLoad {
  const snapshotPath = env[HOOK_SNAPSHOT_ENV]
  const expected = env[HOOK_SHA256_ENV]
  if (typeof snapshotPath !== "string" || snapshotPath.length === 0) return fail("snapshot_path_missing")
  if (typeof expected !== "string" || !DIGEST.test(expected)) return fail("snapshot_hash_missing")
  if (!isAbsolute(snapshotPath)) return fail("snapshot_path_not_absolute")
  const info = (() => {
    try {
      return lstatSync(snapshotPath)
    } catch {
      return null
    }
  })()
  if (info === null || !info.isFile() || info.isSymbolicLink()) return fail("snapshot_file_invalid")
  if (info.size <= 0 || info.size > MAX_SNAPSHOT_BYTES) return fail("snapshot_file_unbounded")
  let bytes: Buffer
  try {
    bytes = readFileSync(snapshotPath)
  } catch {
    return fail("snapshot_file_unreadable")
  }
  if (bytes.length !== info.size) return fail("snapshot_file_changed")
  // The transport integrity value is the hash of these exact bytes.
  if (createHash("sha256").update(bytes).digest("hex") !== expected) return fail("snapshot_hash_mismatch")
  let body: unknown
  try {
    body = JSON.parse(bytes.toString("utf8"))
  } catch {
    return fail("snapshot_json_invalid")
  }
  const parsed = parseHookSnapshot(body)
  if (!parsed.ok) return parsed
  const snapshot = parsed.snapshot
  let hostDirectory: string
  let workspaceRoot: string
  try {
    hostDirectory = realpathSync(dirname(resolve(snapshotPath)))
    workspaceRoot = realpathSync(snapshot.workspaceRoot)
  } catch {
    return fail("snapshot_directory_unavailable")
  }
  // Receipts are written ONLY into this Host's fresh private directory, never the workspace.
  const foldedDirectory = foldPath(hostDirectory)
  const foldedWorkspace = foldPath(workspaceRoot)
  const workspacePrefix = foldedWorkspace.endsWith(sep) ? foldedWorkspace : `${foldedWorkspace}${sep}`
  if (foldedDirectory === foldedWorkspace || foldedDirectory.startsWith(workspacePrefix)) {
    return fail("snapshot_directory_not_private")
  }
  const receiptsPath = resolve(hostDirectory, HOOK_RECEIPTS_NAME)
  let nextSeq = 1
  const existing = (() => {
    try {
      const receipts = lstatSync(receiptsPath)
      if (!receipts.isFile() || receipts.isSymbolicLink() || receipts.size > MAX_RECEIPTS_BYTES) return null
      return receipts
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null
    }
  })()
  if (existing === null) return fail("receipts_file_invalid")
  if (existing !== "absent") {
    let rows: unknown[]
    try {
      const text = readFileSync(receiptsPath, "utf8")
      rows = text.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line))
    } catch {
      return fail("receipts_file_unreadable")
    }
    let expectedSeq = 1
    for (const row of rows) {
      if (isRecord(row) && row.kind === "ready") continue
      if (receiptSeq(row, expectedSeq) === null) return fail("receipts_sequence_not_contiguous")
      expectedSeq += 1
    }
    nextSeq = expectedSeq
  }
  // A journal we cannot append to is a journal we cannot prove: block instead of prompt.
  try {
    const fd = openSync(receiptsPath, "a")
    closeSync(fd)
  } catch {
    return fail("receipts_file_unwritable")
  }
  return {
    ok: true,
    host: {
      snapshot,
      snapshotDigest: snapshot.snapshotDigest,
      workspaceRoot,
      receiptsPath,
      nextSeq,
    },
  }
}

interface HookRuntime {
  host: HookHost
  sessionId: string | null
  nextSeq: number
  journalFailed: boolean
}

function appendRows(runtime: HookRuntime, rows: readonly Record<string, unknown>[]): boolean {
  if (rows.length === 0) return true
  const payload = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`
  try {
    const fd = openSync(runtime.host.receiptsPath, "a")
    try {
      writeSync(fd, payload)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // The journal is the evidence; without it nothing further may be decided.
    runtime.journalFailed = true
    return false
  }
  return true
}

function receipt(
  runtime: HookRuntime,
  seq: number,
  point: PiHookPoint,
  kind: "invoked" | "result",
  handlerId: string,
  toolName: string | null,
  decision: PiHookDecision,
  status: PiHookStatus,
  summary: string,
): Record<string, unknown> {
  const { snapshot } = runtime.host
  const row: Record<string, unknown> = {
    schemaVersion: HOOK_SCHEMA_VERSION,
    agentRunId: snapshot.agentRunId,
    executionEpoch: snapshot.executionEpoch,
    snapshotDigest: snapshot.snapshotDigest,
    hookId: snapshot.hookId,
    sessionId: runtime.sessionId,
    seq,
    turn: 0,
    handlerId,
    point,
    kind,
  }
  if (toolName !== null) row.toolName = toolName
  if (kind === "result") {
    row.durationMs = 0
    row.decision = decision
    row.status = status
    row.summary = summary
  }
  return row
}

/** One `invoked` + one paired `result` row, `handlerId` bound to the invocation sequence. */
function appendPair(
  runtime: HookRuntime,
  point: PiHookPoint,
  toolName: string | null,
  decision: PiHookDecision,
  status: PiHookStatus,
  summary: string,
): boolean {
  const invokedSeq = runtime.nextSeq
  const handlerId = `pi-${invokedSeq}`
  const rows = [
    receipt(runtime, invokedSeq, point, "invoked", handlerId, toolName, decision, status, summary),
    receipt(runtime, invokedSeq + 1, point, "result", handlerId, toolName, decision, status, summary),
  ]
  if (!appendRows(runtime, rows)) return false
  runtime.nextSeq = invokedSeq + 2
  return true
}

function ruleFor(runtime: HookRuntime, event: PiHookPoint): PiHookRule | null {
  return runtime.host.snapshot.rules.find((rule) => rule.event === event) ?? null
}

function deny(reason: string): { block: true; reason: string } {
  return { block: true, reason }
}

export interface ManagedPiHookHandlers {
  toolCall(event: unknown): unknown
  toolResult(event: unknown): unknown
  sessionStart(event: unknown, context?: unknown): unknown
  agentEnd(event: unknown): unknown
}

/**
 * The whole bridge over one already-validated Host identity. Handlers never throw: an
 * internal failure denies the tool call and stops touching the journal.
 */
export function createManagedPiHook(host: HookHost): ManagedPiHookHandlers {
  const runtime: HookRuntime = { host, sessionId: null, nextSeq: host.nextSeq, journalFailed: false }

  function toolCall(event: unknown): unknown {
    const record = isRecord(event) ? event : {}
    const toolName = typeof record.toolName === "string" ? record.toolName : ""
    if (runtime.journalFailed) return deny(`${DENY_REASON}: journal_unavailable`)
    // A receipt must carry the session Core fenced, so a snapshot without a recorded
    // `SessionStart` (or a call that somehow arrives before it) can only deny.
    if (runtime.sessionId === null) return deny(`${DENY_REASON}: session_not_ready`)
    if (toolName.length === 0) return deny(DENY_REASON)
    const denyRules = host.snapshot.rules.filter((rule) => rule.action === "deny_tool")
    if (denyRules.length === 0) return undefined
    const needsPaths = denyRules.some((rule) => rule.pathPrefix !== undefined && rule.toolName === toolName)
    let paths: string[] | null = null
    if (needsPaths) {
      // Ambiguous or unprovable path: the rule cannot be evaluated, so it denies.
      const extracted = toolCallPaths(record.input ?? record.args, host.workspaceRoot)
      if (!extracted.ok) return deny(`${DENY_REASON}: path_ambiguous`)
      paths = extracted.paths
    }
    const matched = matchDenyRule(denyRules, toolName, paths)
    if (matched === null) {
      // Path-scoped rules that only matched nothing still log nothing: PreToolUse is deny-only.
      return undefined
    }
    if (!appendPair(runtime, "PreToolUse", matched.toolName ?? toolName, "denied", "denied", "denied")) {
      return deny(`${DENY_REASON}: journal_unavailable`)
    }
    return deny(DENY_REASON)
  }

  function toolResult(event: unknown): unknown {
    const record = isRecord(event) ? event : {}
    if (ruleFor(runtime, "PostToolUse") === null) return undefined
    if (runtime.journalFailed || runtime.sessionId === null) return undefined
    const status: PiHookStatus = record.isError === true || record.error !== undefined ? "error" : "ok"
    appendPair(
      runtime,
      "PostToolUse",
      redactedToolName(record.toolName),
      "pass",
      status,
      `${status}:parts=${partsLabel(postResultParts(record))}`,
    )
    return undefined
  }

  function sessionStart(event: unknown, context?: unknown): unknown {
    if (runtime.journalFailed) return undefined
    const record = isRecord(event) ? event : {}
    const reason = typeof record.reason === "string" ? record.reason : ""
    // The process `startup` of an existing session is not a new or switched session.
    if (!(READY_SESSION_REASONS as readonly string[]).includes(reason)) return undefined
    const ctx = isRecord(context) ? context : null
    const sessionManager = ctx && isRecord(ctx.sessionManager) ? ctx.sessionManager : null
    const ctxSessionId =
      sessionManager && typeof sessionManager.getSessionId === "function"
        ? (sessionManager.getSessionId as () => unknown)()
        : null
    const sessionId =
      typeof record.sessionId === "string" && record.sessionId.length > 0
        ? record.sessionId
        : typeof ctxSessionId === "string" && ctxSessionId.length > 0
          ? ctxSessionId
          : null
    if (sessionId === null) return undefined
    runtime.sessionId = sessionId
    if (ruleFor(runtime, "SessionStart") !== null) {
      if (!appendPair(runtime, "SessionStart", null, "pass", "ok", "ok")) return undefined
    }
    const { snapshot } = runtime.host
    appendRows(runtime, [
      {
        kind: "ready",
        sessionId,
        agentRunId: snapshot.agentRunId,
        executionEpoch: snapshot.executionEpoch,
        snapshotDigest: snapshot.snapshotDigest,
      },
    ])
    return undefined
  }

  function agentEnd(event: unknown): unknown {
    if (ruleFor(runtime, "Stop") === null) return undefined
    if (runtime.journalFailed || runtime.sessionId === null) return undefined
    const record = isRecord(event) ? event : {}
    const status: PiHookStatus = record.error !== undefined ? "error" : "ok"
    appendPair(runtime, "Stop", null, "pass", status, status)
    return undefined
  }

  return { toolCall, toolResult, sessionStart, agentEnd }
}

/**
 * Register the audited events the frozen snapshot names. `session_start` is always
 * registered so Core's readiness fence and session identity are captured even when
 * `SessionStart` itself is not audited.
 */
export function registerManagedPiHook(
  pi: { on(name: string, handler: (event: unknown, context?: unknown) => unknown): unknown },
  handlers: ManagedPiHookHandlers,
  events: readonly PiHookPoint[],
): void {
  pi.on("session_start", (event, context) => handlers.sessionStart(event, context))
  if (events.includes("PreToolUse")) pi.on("tool_call", (event) => handlers.toolCall(event))
  if (events.includes("PostToolUse")) pi.on("tool_result", (event) => handlers.toolResult(event))
  if (events.includes("Stop")) pi.on("agent_end", (event) => handlers.agentEnd(event))
}

export default function managedPiHook(pi: {
  on(name: string, handler: (event: unknown, context?: unknown) => unknown): unknown
}): void {
  const loaded = loadHookHost(process.env as Record<string, string | undefined>)
  if (!loaded.ok) {
    // No usable identity: refuse every tool call and write nothing anywhere.
    try {
      process.stderr.write(`[loom-hook] ${loaded.reason}\n`)
    } catch {}
    pi.on("tool_call", () => deny(`${DENY_REASON}: ${loaded.reason}`))
    return
  }
  const handlers = createManagedPiHook(loaded.host)
  registerManagedPiHook(
    pi,
    handlers,
    loaded.host.snapshot.rules.map((rule) => rule.event),
  )
}
