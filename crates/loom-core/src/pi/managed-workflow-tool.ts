/**
 * LOOM V2 — the one managed Core business tool the `workspace_workflow` Pi policy adds.
 *
 * Why this file exists:
 * - `workspace_read_only` / `workspace_read_write` give a Pi Run a workspace boundary but only Pi's
 *   own native `read`/`write`/`edit`. A Run that produces a deliverable could therefore not register
 *   evidence or submit it, because `loom loom evidence|submit` needs a process — and `bash` is
 *   deliberately outside every guarded policy. The result was that a human/test host recorded the
 *   Run's own artifacts for it.
 * - This module is the *typed bridge* for exactly that gap: one tool (`loom_loom`) that can reach
 *   only the managed operations Core already ships — the ten `loom.*` business operations, one
 *   bounded read-only `loom.subagent.run`, the six `loom.workspace.*` RPC operations that move real
 *   bytes into and out of the Run's authorized workspace, one ordinary `thread.message.send`, and the
 *   on-demand directory tier (memory, mission, task, thread, history, single chat, automation,
 *   member) a Run needs to orient itself before it acts — spawned as a fixed trusted executable with
 *   no shell, with the operation parameters on stdin as one JSON object.
 *
 * One schema authority, projected on demand: the operation set, every input schema and every CLI
 * argv word come from the Core-materialized contract this Host already receives
 * (`loom-workflow-contract.json`, built from `team_tool_catalog` and
 * `builtin_tool_transport::MANAGED_WORKFLOW_OPERATIONS`). This file keeps NO second operation,
 * schema or argv table: it derives them. Because the whole catalog would be far too much prompt for
 * one tool, the delivery family is described eagerly and everything else is answered by `help`
 * (alias `list_operations`) — a discovery call that starts no child and returns one family, or one
 * operation's complete Core schema, at a time.
 *
 * Binary deliveries: Pi's own `write` tool is text-only, so a Run cannot materialize a `.docx` with
 * it. After an untruncated `loom.workspace.read`, this bridge decodes the returned bytes itself and
 * writes one generated copy under this Run's durable attachment output root
 * (`LOOM_ATTACHMENT_OUTPUT_DIR`, the Camp `attachmentOutputRoot` Core already exposes) with mode
 * 0600, exclusive create and a content-addressed name, then reports that absolute path. That root
 * outlives the Run: the process-private run-tmp tree is retired when the Run ends, so a copy left
 * there would make a group attachment's `sourcePath` dangle. `thread.message.send` `files` is the
 * existing ordinary attachment path, so the model never needs a filesystem capability of its own. A
 * `files` entry is either a workspace-relative path (unchanged semantics) or exactly one of the
 * absolute files this bridge materialized in this extension process; every other absolute host path
 * is refused before a child starts.
 *
 * This file is a pure contract plus one injected-runtime helper:
 * - No top-level side effects: importing it starts no process and touches no credential or
 *   environment, so `scripts/loom-v2-workflow-tool.test.mjs` validates the SAME bytes production runs.
 * - It grants nothing on its own. Authority stays in Core: the child carries only the CLI context /
 *   binding credential Core already injected into this Host, and Core authenticates the Run from that
 *   binding. This module never claims a Run, bot, Mission, creator or command identity.
 *
 * Non-goals (hard boundaries):
 * - No `bash`, no arbitrary CLI, no MCP, no `--input-file` path, and no model text in argv. The argv
 *   is Core's own published `command` for the operation (one word for `send`); the model's
 *   parameters travel on stdin only.
 * - No generic Core forwarder: a call names one operation of the published closed set, and an
 *   operation, key, identity field or confirmation Core did not publish is refused before a child
 *   starts.
 * - No arbitrary output path and no delete: the only file this module ever creates is one generated
 *   copy under the Run's attachment output root, and it never overwrites an existing name.
 * - No silent retry: an unknown outcome is reported as indeterminate instead of being re-sent with a
 *   fresh request id.
 */

import { createHash } from "node:crypto"
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs"
import { extname, isAbsolute, join, resolve, sep } from "node:path"
import { StringDecoder } from "node:string_decoder"

export const LOOM_TOOL_NAME = "loom_loom"
export const WORKFLOW_CONTRACT_FILE = "loom-workflow-contract.json"
export const WORKFLOW_POLICY = "workspace_workflow"
export const FILE_GRANT_SCHEMA = "loom.runtime.file-guard.v1"
/** Set by this bridge on the exact child it spawns; never on `process.env`. */
export const REQUEST_ID_ENV = "LOOM_BUILTIN_REQUEST_ID"
/** Core-filled absolute path of the bundled LOOM Agent CLI for this Run. */
export const CLI_ENV = "LOOM_AGENT_CLI"

/**
 * The discovery operation names. They are NOT Core business operations and are never forwarded to a
 * child: `help` answers from the Core-materialized contract this bridge already loaded, so a model
 * asks for one family — or one operation — at a time instead of receiving every schema at once.
 * `list_operations` is accepted as the alias of a no-argument `help`.
 */
export const HELP_OPERATION = "help"
export const LIST_OPERATIONS_ALIAS = "list_operations"
export const DISCOVERY_OPERATIONS: readonly string[] = Object.freeze([HELP_OPERATION, LIST_OPERATIONS_ALIAS])
/** The only keys a discovery call may carry. */
export const DISCOVERY_INPUT_KEYS: readonly string[] = Object.freeze(["group", "operation"])
/** A discovery answer is documentation, never a payload: far below any result budget. */
export const MAX_DISCOVERY_BYTES = 16 * 1024

export function isDiscoveryOperation(operation: unknown): boolean {
  return typeof operation === "string" && DISCOVERY_OPERATIONS.includes(operation)
}

/**
 * The managed operation set, IN CORE'S ORDER, derived from the Core-materialized contract document.
 *
 * There is deliberately no operation table here. Core's `managed_workflow_contract()`
 * (`crates/loom-core/src/pi.rs`) projects `MANAGED_WORKFLOW_OPERATIONS` from the one
 * `team_tool_catalog` schema owner, and this bridge reads exactly that document; a second table in
 * TypeScript would be a second authority for the same closed set.
 */
export function loomOperations(contracts: WorkflowContracts): readonly string[] {
  return Object.keys(contracts ?? {})
}

/**
 * The fixed CLI words Core published for one operation (its `command`, projected from
 * `BUILTIN_TOOL_CLI_IDENTITIES`). The model never supplies a word, and a contract without one is
 * refused rather than guessed: an operation that cannot name its CLI identity is not callable.
 */
export function operationCommand(contracts: WorkflowContracts, operation: string): readonly string[] {
  const command = contracts?.[operation]?.command
  if (!Array.isArray(command) || command.length === 0) throw new Error("loom_contract_command_missing")
  return command as readonly string[]
}

/** The CLI group word one operation belongs to (`loom`, `workspace`, `memory`, `task`, …). */
export function operationGroup(contracts: WorkflowContracts, operation: string): string {
  const command = publishedCommand(contracts, operation)
  if (command !== null) return command[0]
  // A Core that has not published `command` yet still gets usable discovery: group by the
  // operation's own leading word. Only the label is provisional — a call still needs the real
  // command, so this can never invent an argv word.
  return operation.split(".")[0]
}

/**
 * The closed input key names of one operation, unioned over every `oneOf`/`anyOf`/`allOf` branch.
 *
 * Deriving them is what keeps this bridge free of a second schema table: a key Core does not declare
 * cannot pass `validateLoomParams`, and a key Core adds needs no edit here. `missionId`, `agentId`,
 * `threadId` and every other TARGET identifier are declared by Core per operation and are therefore
 * accepted exactly where Core accepts them.
 */
export function operationInputKeys(contracts: WorkflowContracts, operation: string): readonly string[] {
  const fields = contracts?.[operation]?.inputFields
  return isRecord(fields) ? Object.keys(fields) : []
}

/** The keys Core requires in EVERY variant of that operation's input, and nothing more. */
export function operationRequiredKeys(contracts: WorkflowContracts, operation: string): readonly string[] {
  const required = contracts?.[operation]?.requiredKeys
  return Array.isArray(required) ? (required as readonly string[]) : []
}

/** One Core input schema exactly as Core wrote it, without this bridge's computed companions. */
export function publishedInputSchema(row: Record<string, unknown>): Record<string, unknown> {
  const published: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (key === "command" || key === "inputFields" || key === "requiredKeys") continue
    published[key] = value
  }
  return published
}

/** The recursive closed shape of one Core input schema. */
export type WorkflowInputShape = {
  /** Every property name declared at the root or in any branch, first declaration wins. */
  inputFields: Record<string, unknown>
  /** The keys required by every `oneOf`/`anyOf` variant. */
  requiredKeys: string[]
}

/**
 * Read one Core input schema as a closed shape, following `properties` through `oneOf`/`anyOf`/
 * `allOf` exactly like Core's own `collect_schema_properties` / `required_in_every_variant`.
 *
 * A real Core schema is often a branch container rather than a flat object: `memory.view`,
 * `memory.write`, `automation.create` and `thread.read` are rooted at `oneOf` and carry no root
 * `properties` at all. Treating those as "not an object schema" refused the whole managed Host, so
 * the rule is: every object that declares `properties` must also forbid undeclared ones
 * (`additionalProperties: false`), and a container that declares none delegates that rule to its
 * branches. Nothing is rewritten: the full schema — branches included — is what `help` publishes.
 */
export function closedInputShape(schema: unknown): WorkflowInputShape | null {
  const inputFields: Record<string, unknown> = {}
  if (!collectClosedFields(schema, inputFields)) return null
  return { inputFields, requiredKeys: requiredInEveryVariant(schema) }
}

function collectClosedFields(schema: unknown, inputFields: Record<string, unknown>): boolean {
  if (!isRecord(schema)) return false
  let closed = true
  const properties = schema.properties
  if (isRecord(properties)) {
    for (const [name, definition] of Object.entries(properties)) {
      if (!Object.hasOwn(inputFields, name)) inputFields[name] = definition
    }
    // A schema that declares properties must refuse everything else.
    if (schema.additionalProperties !== false) closed = false
  }
  for (const keyword of ["oneOf", "anyOf", "allOf"]) {
    const variants = schema[keyword]
    if (!Array.isArray(variants)) continue
    for (const variant of variants) {
      if (!collectClosedFields(variant, inputFields)) closed = false
    }
  }
  return closed
}

/** The keys required by every variant, mirroring Core's `required_in_every_variant`. */
function requiredInEveryVariant(schema: unknown): string[] {
  if (!isRecord(schema)) return []
  for (const keyword of ["oneOf", "anyOf"]) {
    const variants = schema[keyword]
    if (!Array.isArray(variants) || variants.length === 0) continue
    let intersection: Set<string> | null = null
    for (const variant of variants) {
      const next = new Set(requiredInEveryVariant(variant))
      if (intersection === null) {
        intersection = next
        continue
      }
      for (const key of [...intersection]) {
        if (!next.has(key)) intersection.delete(key)
      }
    }
    return [...(intersection ?? new Set<string>())]
  }
  const declared = schema.required
  const required = new Set<string>(
    Array.isArray(declared) ? declared.filter((key): key is string => typeof key === "string") : [],
  )
  const all = schema.allOf
  if (Array.isArray(all)) {
    for (const variant of all) {
      for (const key of requiredInEveryVariant(variant)) required.add(key)
    }
  }
  return [...required]
}

/**
 * The input keys this bridge projects to a provider as bare scalars.
 *
 * Every one of them is a workspace-operation key, and every one is a flat string/integer in Core's
 * catalog. The projection exists only because some providers (OCT/Mistral) refuse the whole tool
 * when the input object carries nested validation metadata for these keys. Nothing else changes:
 * `validateLoomParams` and Core's closed catalog schema keep the real bounds.
 */
export const WORKSPACE_PROVIDER_KEYS = Object.freeze([
  "workspaceId",
  "path",
  "limit",
  "offset",
  "maxBytes",
  "data",
  "requestId",
  "timeoutMs",
  "toolId",
  "cwd",
  "afterSeq",
])

/**
 * The caller's own authority, and the command identity Core mints.
 *
 * These are refused even where a Core schema declares them: naming them can only be an attempt to act
 * as somebody else. Core authenticates the Run, bot, epoch, tenant, workspace and command from the
 * binding this Host was launched with, never from a tool input.
 *
 * TARGET identifiers — `missionId`, `agentId`, `memberId`, `threadId`, `campId`, … — are deliberately
 * NOT listed here. Core declares them per operation, they name an object the authenticated Run may
 * already address, and Core authorizes that access itself; the operation's own closed key set
 * (`operationInputKeys`) is what keeps them out of every operation that does not declare them.
 *
 * `requestId` is a TARGET too, and it is never the call identity: `member.update` REQUIRES it as a
 * caller-chosen, Core-validated UUID (`member_update_input_schema`), and the workspace RPC operations
 * document it as an explicit retry id. This bridge's own per-call request id is derived from the Run
 * binding and passed as the `LOOM_BUILTIN_REQUEST_ID` environment value (never read from, or written
 * to, a model parameter), so the two can never be confused.
 */
export const AUTHORITY_INPUT_KEYS: readonly string[] = Object.freeze([
  "agentRunId",
  "runId",
  "botId",
  "creatorId",
  "commandId",
  "executionEpoch",
  "reviewerAgentId",
  "reviewedAt",
  "tenantId",
  "workspaceReal",
  "logPath",
])

/**
 * The User's own decision, which no model may assert for them.
 *
 * Kept separate from [`AUTHORITY_INPUT_KEYS`] because it is a different fact: not "who is this" but
 * "what did the human decide". Core's Member card, automation confirmation, workspace command
 * approval and share page are all decided outside a tool input, and this bridge must never be able to
 * stand in for them.
 */
export const USER_DECISION_INPUT_KEYS: readonly string[] = Object.freeze([
  "confirm",
  "confirmed",
  "confirmation",
  "approve",
  "approved",
  "approval",
  "userConfirmed",
  "force",
  "skipConfirmation",
  "bypassApproval",
])

/**
 * Child stdout budget. One `loom.workspace.read` page can carry a full 1 MiB read as standard
 * padded base64 (⌈1 048 576 / 3⌉ × 4 = 1 398 104 bytes) plus the bounded page envelope, so the
 * budget is one 2 MiB block instead of 64 KiB. Anything larger is reported, never half-read.
 */
export const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024
/**
 * JSON stdin budget, measured in UTF-8 bytes *before* a child exists. A `loom.workspace.write`
 * carries at most 1 MiB of decoded bytes, which is 1 398 104 bytes of base64 plus the operation's
 * closed keys, so 2 MiB is the smallest block that admits the protocol maximum.
 */
export const MAX_STDIN_BYTES = 2 * 1024 * 1024
/** How long a killed child gets to confirm its own close before the outcome is called unknown. */
export const KILL_CONFIRM_MS = 2_000
/** Must match `BUILTIN_TOOL_ENVELOPE_VERSION` in crates/loom-core/src/builtin_tool_transport.rs. */
export const ENVELOPE_VERSION = 2
/** Exit-code contract of the CLI (`envelope_exit_code` in bin/loom.rs). */
export const EXIT_CODES = Object.freeze({ ok: 0, rejection: 1, featureDisabled: 2, outcomeIndeterminate: 3 })
const CODE_FEATURE_DISABLED = "task.feature_disabled"
const CODE_OUTCOME_INDETERMINATE = "builtin_tool.outcome_indeterminate"
const CODE_INVALID_OUTPUT = "builtin_tool.invalid_output"
export const DEFAULT_TIMEOUT_MS = 60_000
/**
 * The one managed operation whose single call may take its full 120 s Core budget.
 *
 * Core refuses to run a child longer than 120 s (`timeoutSeconds` maximum). The CLI waits 130 s for
 * one attempt, and this bridge waits 140 s, so the CLI can always produce its own determinate
 * envelope before the bridge kills it. Only this operation gets the longer budget.
 */
export const SUBAGENT_OPERATION = "loom.subagent.run"
export const SUBAGENT_TIMEOUT_MS = 140_000
export const SUBAGENT_TASK_MAX_BYTES = 16_384
export const SUBAGENT_FOCUS_MAX_BYTES = 4_096
export const SUBAGENT_TIMEOUT_SECONDS_MAX = 120
export const SUBAGENT_SUMMARY_CHARS_MAX = 8_192

/** The bridge-side budget for one operation: the child gets its longer bounded window, others keep 60 s. */
export function invocationTimeoutMs(operation: string): number {
  return operation === SUBAGENT_OPERATION ? SUBAGENT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS
}
const MAX_CHILD_STREAM_BYTES = 128 * 1024
const REQUEST_ID_NAMESPACE = "loom.loom.request-id.v1"
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i
/** Interpreters, not executables: a child started through one is an arbitrary-command surface. */
const SCRIPT_EXTENSIONS = [".cmd", ".bat", ".com", ".ps1", ".vbs", ".js", ".mjs", ".cjs", ".sh", ".py"]
const IS_WIN = process.platform === "win32"
/** The run-private directory Core already fills for this Run (readable; retired when the Run ends). */
export const RUN_TMP_ENV = "LOOM_RUN_TMP"
/**
 * This Run's durable Camp attachment output root — the only place this module writes.
 *
 * Core fills it from the same `attachment_authorization.output_root` that `RUN_FACTS` publishes as
 * `attachmentOutputRoot`, so a generated copy survives the Run (and the run-tmp retirement that
 * follows it) and stays attachable. A Host without it neither guesses nor falls back to run-tmp.
 */
export const ATTACHMENT_OUTPUT_DIR_ENV = "LOOM_ATTACHMENT_OUTPUT_DIR"
/** The one operation whose untruncated result bytes become a local file. */
export const MATERIALIZE_OPERATION = "loom.workspace.read"
/** Mirrors `MAX_WRITE_BYTES` / `MAX_READ_BYTES` in crates/loom-protocol/src/workspace_rpc.rs. */
export const MAX_MATERIALIZED_BYTES = 1_048_576
export const MAX_WRITE_BYTES = 1_048_576
export const MATERIALIZED_PREFIX = "loom-read-"
/** Path text longer than this keeps only a compact summary in the model's context. */
const MAX_INLINE_RESULT_CHARS = 64 * 1024
/** A generated copy must never look executable to a later consumer. */
const MATERIALIZED_DENIED_EXTENSIONS = new Set([
  "exe", "com", "scr", "pif", "msi", "msp", "dll", "cpl", "ocx", "drv", "sys", "bat", "cmd",
  "ps1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "lnk", "hta", "reg", "pl", "jar", "app", "xll",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function norm(target: string): string {
  const unified = resolve(target)
  return IS_WIN ? unified.toLowerCase() : unified
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

// ---------------------------------------------------------------------------
// Trusted executable
// ---------------------------------------------------------------------------

/**
 * Resolve the one trusted CLI path Core named for this Run.
 *
 * Refused: anything relative, a NUL byte, a Windows device/UNC prefix, an interpreter script
 * (`.cmd`/`.bat`/…), a non-regular file, a symlink, and — on Windows, where junctions and reparse
 * points are indistinguishable from ordinary directories by `lstat` — any path whose real path
 * differs. There is no PATH search and no fallback: a Host that cannot resolve this path simply does
 * not register the tool.
 */
export function resolveTrustedCli(
  raw: unknown,
): { ok: true; cliPath: string } | { ok: false; code: string } {
  if (typeof raw !== "string" || raw.trim().length === 0) return { ok: false, code: "loom_cli_missing" }
  if (raw.includes("\0")) return { ok: false, code: "loom_cli_nul_byte" }
  if (!isAbsolute(raw)) return { ok: false, code: "loom_cli_not_absolute" }
  if (IS_WIN) {
    if (/^\\\\[?.]\\/.test(raw)) return { ok: false, code: "loom_cli_device_namespace" }
    if (/^\\\\/.test(raw)) return { ok: false, code: "loom_cli_unc" }
  }
  if (SCRIPT_EXTENSIONS.includes(extname(raw).toLowerCase())) {
    return { ok: false, code: "loom_cli_not_executable" }
  }
  let stat
  try {
    stat = lstatSync(raw)
  } catch {
    return { ok: false, code: "loom_cli_missing" }
  }
  if (stat.isSymbolicLink()) return { ok: false, code: "loom_cli_symlink" }
  if (!stat.isFile()) return { ok: false, code: "loom_cli_not_regular_file" }
  let real: string
  try {
    real = realpathSync(raw)
  } catch {
    return { ok: false, code: "loom_cli_unresolvable" }
  }
  if (IS_WIN && norm(real) !== norm(raw)) return { ok: false, code: "loom_cli_reparse" }
  return { ok: true, cliPath: real }
}

// ---------------------------------------------------------------------------
// Request identity
// ---------------------------------------------------------------------------

/**
 * Deterministic request id for one provider tool call:
 * `sha256(namespace, runId, executionEpoch, operation, toolCallId)` rendered as a UUIDv8.
 *
 * The same call retried inside the same Run therefore replays in Core instead of executing twice,
 * while a different Run, a different operation or a different call can never collide. The model
 * supplies none of these inputs.
 */
export function deriveRequestId(input: {
  runId: string
  executionEpoch: number
  operation: string
  toolCallId: string
}): string {
  const hex = sha256Hex(
    [REQUEST_ID_NAMESPACE, input.runId, String(input.executionEpoch), input.operation, input.toolCallId].join("\0"),
  )
    .slice(0, 32)
    .split("")
  // UUIDv8: custom, deterministic. Set the version and RFC 9562 variant nibbles.
  hex[12] = "8"
  hex[16] = "89ab"[Number.parseInt(hex[16], 16) & 0x3]
  const s = hex.join("")
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

/**
 * Pre-check a `loom.evidence` path. The shared guard remains the authority (it resolves, realpaths and
 * proves the file is a regular, non-hardlinked, in-workspace file); this only refuses obvious syntax
 * before a child is ever started.
 */
export function evidencePathProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return "path_missing"
  if (raw.includes("\0")) return "path_nul_byte"
  if (raw.length > 1000) return "path_too_long"
  if (isAbsolute(raw)) return "path_not_relative"
  if (/^[A-Za-z]:/.test(raw)) return "path_not_relative"
  if (raw.startsWith("\\\\") || raw.startsWith("//")) return "path_not_relative"
  const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0)
  if (segments.length === 0) return "path_is_workspace_root"
  for (const segment of segments) {
    if (segment === "..") return "path_parent_escape"
    if (segment.includes(":")) return "path_alternate_data_stream"
    if (/[. ]$/.test(segment)) return "path_trailing_dot_or_space"
    if (RESERVED_DEVICE.test(segment)) return "path_reserved_device_name"
  }
  return null
}

/**
 * Pre-check a workspace RPC path before a child exists.
 *
 * Core's `validate_relative_path` / `validate_write_path` remain the authority. This refuses the
 * obvious syntax early so a rejected path never costs a process: it rejects every backslash, an
 * empty or dot component, an absolute or drive/UNC form, an alternate-data-stream colon, a trailing
 * dot or space, a DOS device basename, and — for a write target only — any Git metadata component.
 */
export function workspacePathProblem(raw: unknown, options: { write: boolean }): string | null {
  if (typeof raw !== "string" || raw.length === 0) return "path_missing"
  if (raw.includes("\0")) return "path_nul_byte"
  if (Buffer.byteLength(raw, "utf8") > 4096) return "path_too_long"
  if (raw.startsWith("/") || raw.includes("\\")) return "path_not_relative"
  if (/^[A-Za-z]:/.test(raw)) return "path_not_relative"
  for (const segment of raw.split("/")) {
    if (segment.length === 0) return "path_empty_segment"
    if (segment === "." || segment === "..") return "path_parent_escape"
    if (segment.includes(":")) return "path_alternate_data_stream"
    if (/[\u0000-\u001f\u007f]/.test(segment)) return "path_control_byte"
    if (/[. ]$/.test(segment)) return "path_trailing_dot_or_space"
    if (RESERVED_DEVICE.test(segment)) return "path_reserved_device_name"
    if (options.write && segment.toLowerCase() === ".git") return "path_git_metadata"
  }
  return null
}

/**
 * Which local file extension one untruncated read may keep.
 *
 * Only the extension of the requested path survives, and only when it is a short alphanumeric
 * suffix that is not an executable/script type. The model never names the output file: the name
 * is generated from the payload digest, so the same bytes always map to the same run-private name.
 */
export function materializedExtension(requestedPath: unknown): string {
  if (typeof requestedPath !== "string") return ".bin"
  const last = requestedPath.split("/").pop() ?? ""
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(last)
  if (!match) return ".bin"
  const suffix = match[1].toLowerCase()
  if (MATERIALIZED_DENIED_EXTENSIONS.has(suffix)) return ".bin"
  return `.${suffix}`
}

export type LoomCall = { operation: string; input: Record<string, unknown> }
export type WorkflowContracts = Readonly<Record<string, Record<string, unknown>>>
/** Bound on the closed set Core may publish: a runaway document must fail the tool, not the Host. */
export const MAX_MANAGED_OPERATIONS = 64
/** Bound on the materialized contract file: the whole 47-operation catalog fits, nothing streams. */
export const MAX_CONTRACT_FILE_BYTES = 262_144
/** The operations of the separate managed share bridge, which this tool may never reach. */
export const SHARE_PAGE_PREFIX = "share.page."
const OPERATION_NAME = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.-]*$/u
const CLOSED_INPUT_KEY = /^[A-Za-z][A-Za-z0-9_]*$/u
const CLI_WORD = /^[a-z][a-z-]*$/u

/**
 * The projection contract this bridge reads, materialized by Core beside the private Host binding.
 *
 * `2` is the managed-projection contract: every row carries its `inputSchema` AND the fixed CLI
 * `command` Core projects from its own CLI identity table, so this bridge needs no argv table of its
 * own. A document of any other version is refused instead of being half-understood.
 */
export const WORKFLOW_CONTRACT_SCHEMA_VERSION = 2

/** Core materializes its existing schemas beside the private Host binding. */
export function workflowContracts(value: unknown): WorkflowContracts {
  if (!isRecord(value) || value.schemaVersion !== WORKFLOW_CONTRACT_SCHEMA_VERSION
    || !Array.isArray(value.operations)
    || value.operations.length === 0 || value.operations.length > MAX_MANAGED_OPERATIONS) {
    throw new Error(isRecord(value) && value.schemaVersion !== WORKFLOW_CONTRACT_SCHEMA_VERSION
      ? "loom_contract_version_unsupported"
      : "loom_contract_invalid")
  }
  const contracts: Record<string, Record<string, unknown>> = Object.create(null)
  for (const row of value.operations) {
    if (!isRecord(row) || typeof row.operation !== "string" || !OPERATION_NAME.test(row.operation)
      || Object.hasOwn(contracts, row.operation) || !isRecord(row.inputSchema)) {
      throw new Error("loom_contract_invalid")
    }
    // A share-page operation has its own managed bridge and ends in a real user confirmation, so it
    // can never be reachable through this tool — `share.page.confirm` above all. A contract that
    // tries to smuggle one in fails the whole load instead of being silently ignored.
    if (row.operation.startsWith(SHARE_PAGE_PREFIX)) throw new Error("loom_contract_share_operation")
    const schema = row.inputSchema
    // A real Core input schema is not always a flat object: `memory.view`, `memory.write`,
    // `automation.create` and `thread.read` are rooted at `oneOf`. The closed shape is read
    // recursively, and the full schema (branches included) is what this bridge keeps.
    const shape = closedInputShape(schema)
    if (shape === null) throw new Error("loom_contract_invalid")
    const keys = Object.keys(shape.inputFields)
    if (keys.some(key => !CLOSED_INPUT_KEY.test(key))) throw new Error("loom_contract_invalid")
    if (shape.requiredKeys.some(key => !keys.includes(key))) throw new Error("loom_contract_invalid")
    // Core's fixed CLI words for this operation, projected from its own CLI identity table. A
    // contract row without a usable command is not callable at all, so it fails the load instead of
    // leaving a tool that cannot reach anything.
    const command = closedCommand(row.command)
    if (command === null) throw new Error("loom_contract_command_missing")
    contracts[row.operation] = {
      ...schema,
      command,
      inputFields: shape.inputFields,
      requiredKeys: shape.requiredKeys,
    }
  }
  return Object.freeze(contracts)
}

/** One published `command` array, or `null` when Core did not publish a usable one. */
function closedCommand(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2) return null
  for (const word of raw) {
    if (typeof word !== "string" || !CLI_WORD.test(word)) return null
  }
  return Object.freeze([...raw]) as readonly string[]
}

export function readWorkflowContracts(file: string): WorkflowContracts {
  if (!isAbsolute(file)) throw new Error("loom_contract_path_invalid")
  const info = lstatSync(file)
  // The document now carries the whole managed catalog (47 Core input schemas plus their fixed CLI
  // words), so the bound is one block large enough for it and still far below anything a Host would
  // stream. The file is Core-written inside the private Host root and never model-influenced.
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CONTRACT_FILE_BYTES) {
    throw new Error("loom_contract_file_invalid")
  }
  return workflowContracts(JSON.parse(readFileSync(file, "utf8")))
}

/** Accept exactly `{ operation, input? }` for one bridged operation with its closed key set. */
export function validateLoomParams(
  params: unknown,
  contracts: WorkflowContracts,
  sendPaths?: SendPathContext,
): { ok: true; call: LoomCall } | { ok: false; code: string } {
  if (!isRecord(params)) return { ok: false, code: "loom_params_not_object" }
  for (const key of Object.keys(params)) {
    if (key !== "operation" && key !== "input") return { ok: false, code: `loom_param_unknown:${key}` }
  }
  const operation = params.operation
  if (typeof operation !== "string" || operation.length === 0) {
    return { ok: false, code: "loom_operation_not_allowed" }
  }
  // Discovery is this bridge's own documentation path: it starts no child and names no Core
  // operation, so it is answered from the loaded contract itself (see `discoveryAnswer`).
  if (isDiscoveryOperation(operation)) return validateDiscoveryParams(operation, params.input)
  if (!Object.hasOwn(contracts, operation)) {
    return { ok: false, code: "loom_operation_not_allowed" }
  }
  const rawInput = params.input === undefined || params.input === null ? {} : params.input
  if (!isRecord(rawInput)) return { ok: false, code: "loom_input_not_object" }
  // The closed key set is Core's own schema (every `oneOf`/`anyOf` branch unioned), never a second
  // table here: a key Core does not declare for THIS operation cannot reach a child, and no operation
  // can be widened by naming a field another operation happens to accept.
  const allowed = operationInputKeys(contracts, operation)
  for (const key of Object.keys(rawInput)) {
    // Core's catalog decides which TARGET identifiers exist per operation; only the caller's own
    // authority and the User's decision survive that rule, and neither may ever be asserted here.
    if (USER_DECISION_INPUT_KEYS.includes(key)) return { ok: false, code: `loom_user_decision_not_allowed:${key}` }
    if (AUTHORITY_INPUT_KEYS.includes(key)) return { ok: false, code: `loom_authority_not_allowed:${key}` }
    if (!allowed.includes(key)) return { ok: false, code: `loom_input_not_allowed:${key}` }
  }
  if (operation === "loom.workspace.poll" || operation === "loom.workspace.cancel") {
    if (typeof rawInput.requestId !== "string" || !/^wrpc_[0-9a-f]{64}$/.test(rawInput.requestId)) return { ok: false, code: "loom_request_id_invalid" }
  }
  if (operation === "loom.workspace.run") {
    if (Object.hasOwn(rawInput, "requestId") && (typeof rawInput.requestId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawInput.requestId))) {
      return { ok: false, code: "loom_request_id_invalid" }
    }
    const args = rawInput.args ?? []
    if (!Array.isArray(args) || (rawInput.toolId === "git.status" ? args.length !== 0
      : rawInput.toolId !== "shell.command" || args.length !== 1 || typeof args[0] !== "string" || !args[0].trim() || args[0].includes("\0") || Buffer.byteLength(args[0], "utf8") > 8192)) {
      return { ok: false, code: "loom_command_invalid" }
    }
    if (rawInput.cwd !== undefined && rawInput.cwd !== "" && workspacePathProblem(rawInput.cwd, { write: false })) return { ok: false, code: "loom_workspace_cwd_invalid" }
  }
  // `Object.hasOwn` above already proved this operation's row exists.
  const missing = operationRequiredKeys(contracts, operation).filter(key => !Object.hasOwn(rawInput, key))
  if (missing.length) return { ok: false, code: `loom_input_required:${missing.join(",")}` }
  if (operation === "loom.evidence") {
    const problem = evidencePathProblem(rawInput.relativePath)
    if (problem) return { ok: false, code: `loom_evidence_${problem}` }
  }
  if (operation === "loom.workspace.read" || operation === "loom.workspace.write") {
    const problem = workspacePathProblem(rawInput.path, { write: operation === "loom.workspace.write" })
    if (problem) return { ok: false, code: `loom_workspace_${problem}` }
  }
  if (operation === "loom.workspace.write" && typeof rawInput.data === "string") {
    // Refuse an obviously over-limit payload before a child exists. Core still decodes and enforces
    // the same 1 MiB ceiling; this only spares the model a pointless process round trip.
    const encodedSizeProblem = workspaceWriteDataProblem(rawInput.data)
    if (encodedSizeProblem) return { ok: false, code: `loom_workspace_${encodedSizeProblem}` }
  }
  if (operation === "loom.workspace.list" && Object.hasOwn(rawInput, "path")) {
    // The workspace root is expressed by omitting `path`; every present path is a real relative one.
    const problem = workspacePathProblem(rawInput.path, { write: false })
    if (problem) return { ok: false, code: `loom_workspace_${problem}` }
  }
  if (operation === "thread.message.send") {
    const problem = attachmentFilesProblem(rawInput.files, sendPaths)
    if (problem) return { ok: false, code: `loom_send_${problem}` }
  }
  if (operation === SUBAGENT_OPERATION) {
    // The provider schema bounds the shape; this pre-check refuses the byte and integer rules Core
    // will refuse anyway, before a child exists. Core remains the authority.
    const problem = subagentInputProblem(rawInput)
    if (problem) return { ok: false, code: `loom_subagent_${problem}` }
  }
  return { ok: true, call: { operation, input: rawInput } }
}

/**
 * Accept exactly `{ group? }` or `{ operation? }` for a discovery call.
 *
 * Discovery is documentation, not business: it carries no identity, no request id and no Core
 * payload, so it can neither read nor change anything. `list_operations` is the alias of a
 * no-argument `help`; naming a target through the alias is refused so there is only one spelling per
 * request.
 */
function validateDiscoveryParams(
  operation: string,
  rawInput: unknown,
): { ok: true; call: LoomCall } | { ok: false; code: string } {
  const input = rawInput === undefined || rawInput === null ? {} : rawInput
  if (!isRecord(input)) return { ok: false, code: "loom_input_not_object" }
  for (const key of Object.keys(input)) {
    if (!DISCOVERY_INPUT_KEYS.includes(key)) return { ok: false, code: `loom_input_not_allowed:${key}` }
  }
  const group = input.group
  const target = input.operation
  if (group !== undefined && (typeof group !== "string" || !/^[a-z][a-z0-9-]*$/u.test(group))) {
    return { ok: false, code: "loom_discovery_group_invalid" }
  }
  if (target !== undefined
    && (typeof target !== "string" || target.length === 0 || target.length > 200 || target.includes("\0"))) {
    return { ok: false, code: "loom_discovery_operation_invalid" }
  }
  if (group !== undefined && target !== undefined) return { ok: false, code: "loom_discovery_target_ambiguous" }
  if (operation === LIST_OPERATIONS_ALIAS && (group !== undefined || target !== undefined)) {
    return { ok: false, code: "loom_discovery_target_ambiguous" }
  }
  return { ok: true, call: { operation, input } }
}

/**
 * The answer to one discovery call, built only from the Core-materialized contract.
 *
 * Layering: no argument returns every family and its operations (a few short lines), `{group}`
 * returns one family with the required/optional keys of each operation, and `{operation}` returns
 * that operation's complete Core input schema. The model therefore pays for one schema at a time
 * instead of receiving the whole catalog in its prompt.
 */
export function discoveryAnswer(contracts: WorkflowContracts, input: Record<string, unknown>): string {
  const target = typeof input.operation === "string" ? input.operation : null
  const group = typeof input.group === "string" ? input.group : null
  const operations = loomOperations(contracts)
  if (target !== null) {
    const schema = contracts[target]
    if (!isRecord(schema)) {
      return boundedDiscovery(JSON.stringify({
        error: "loom_discovery_unknown_operation",
        operation: target,
        hint: "Call help with no arguments for the published families.",
      }))
    }
    const required = [...operationRequiredKeys(contracts, target)]
    return boundedDiscovery(JSON.stringify({
      operation: target,
      group: operationGroup(contracts, target),
      command: publishedCommand(contracts, target),
      required,
      optional: operationInputKeys(contracts, target).filter(key => !required.includes(key)),
      // Core's schema EXACTLY as written, `oneOf`/`anyOf` branches included: discovery must never be a
      // lossy rewrite, or the model would be calling a shape Core does not accept.
      inputSchema: publishedInputSchema(schema),
    }))
  }
  const families = new Map<string, string[]>()
  for (const operation of operations) {
    const key = operationGroup(contracts, operation)
    const members = families.get(key) ?? []
    members.push(operation)
    families.set(key, members)
  }
  if (group !== null) {
    const members = families.get(group)
    if (members === undefined) {
      return boundedDiscovery(JSON.stringify({
        error: "loom_discovery_unknown_group",
        group,
        groups: [...families.keys()],
      }))
    }
    return boundedDiscovery(JSON.stringify({
      group,
      operations: members.map(operation => {
        const required = [...operationRequiredKeys(contracts, operation)]
        return {
          operation,
          required,
          optional: operationInputKeys(contracts, operation).filter(key => !required.includes(key)),
        }
      }),
      hint: "Call help with {operation} for that operation's complete input schema.",
    }))
  }
  return boundedDiscovery(JSON.stringify({
    operations: operations.length,
    groups: [...families.entries()].map(([name, members]) => ({ group: name, operations: members })),
    hint: "Call help with {group} for one family, or {operation} for one complete input schema. The caller's own Run, Member, Mission and bot authority and the User's own confirmation always come from Core; a target identifier such as missionId or agentId is passed only where Core declares it.",
  }))
}

/** One bounded discovery answer in UTF-8 bytes. */
function boundedDiscovery(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_DISCOVERY_BYTES) return text
  return `${text.slice(0, MAX_DISCOVERY_BYTES)}\n[loom] help answer truncated; ask for one group or one operation.`
}

/** The published CLI words of one operation, or `null` when this Core did not publish them. */
export function publishedCommand(contracts: WorkflowContracts, operation: string): readonly string[] | null {
  const command = contracts?.[operation]?.command
  return Array.isArray(command) && command.length > 0 ? (command as readonly string[]) : null
}

/**
 * Pre-check the one read-only child call: the task must carry non-whitespace text and every present
 * field must respect the same UTF-8 byte / integer bounds Core enforces. An explicit `null` is a
 * present value and is refused, never coerced into "omitted".
 */
export function subagentInputProblem(input: Record<string, unknown>): string | null {
  const task = input.task
  if (typeof task !== "string" || task.trim().length === 0) return "task_empty"
  if (Buffer.byteLength(task, "utf8") > SUBAGENT_TASK_MAX_BYTES) return "task_too_large"
  if (input.focus !== undefined) {
    if (typeof input.focus !== "string") return "focus_not_string"
    if (Buffer.byteLength(input.focus, "utf8") > SUBAGENT_FOCUS_MAX_BYTES) return "focus_too_large"
  }
  if (input.timeoutSeconds !== undefined
    && !(Number.isInteger(input.timeoutSeconds) && (input.timeoutSeconds as number) >= 1
      && (input.timeoutSeconds as number) <= SUBAGENT_TIMEOUT_SECONDS_MAX)) return "timeout_invalid"
  if (input.maxSummaryChars !== undefined
    && !(Number.isInteger(input.maxSummaryChars) && (input.maxSummaryChars as number) >= 1
      && (input.maxSummaryChars as number) <= SUBAGENT_SUMMARY_CHARS_MAX)) return "max_summary_chars_invalid"
  return null
}

/**
 * Cheap shape and size check for one write payload, without decoding it.
 *
 * Standard padded base64 decodes to `3 * (length / 4)` bytes minus padding, so an over-limit body is
 * refused from its length alone. Core remains the authority for the exact byte count.
 */
export function workspaceWriteDataProblem(data: string): string | null {
  if (data.length % 4 !== 0) return "write_data_not_base64"
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(data)) return "write_data_not_base64"
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  if ((data.length / 4) * 3 - padding > MAX_WRITE_BYTES) return "write_data_too_large"
  return null
}

/**
 * Pre-check the local sources one group send may name.
 *
 * Each entry must be a non-empty local path string with no NUL and no parent segment. A relative
 * entry keeps its unchanged workspace semantics: Core resolves it against the Run workspace. An
 * absolute entry is only admissible when it is exactly one of the files this bridge materialized in
 * this extension process, inside the canonical attachment output root this Run was given (see
 * `MaterializedRegistry`). Core's `camp_attachment::freeze_agent_sources` remains the authority for
 * the freeze itself; this refuses every other host path — and every shape no authority could accept —
 * before a child exists.
 */
export function attachmentFilesProblem(raw: unknown, paths?: SendPathContext): string | null {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) return "files_not_array"
  if (raw.length > 10) return "files_too_many"
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.length === 0) return "files_not_string"
    if (entry.includes("\0")) return "files_nul_byte"
    if (entry.length > 4096) return "files_too_long"
    if (entry.split(/[\\/]+/).some((segment) => segment === "..")) return "files_parent_escape"
  }
  return absoluteFilesProblem(raw, paths)
}

/**
 * The exact canonical files this bridge materialized in this extension process, plus the canonical
 * attachment output root they were written into.
 *
 * This registry is the whole absolute-path allow-list for a send: a path that is not in here was not
 * produced by the bridge, even when it sits in the same directory. Paths compare case-insensitively
 * on Windows, where two spellings can name one file.
 */
export type MaterializedRegistry = {
  root: string
  files: ReadonlySet<string>
}

/** The Run's output root env values, the materialized allow-list, and the filesystem seam a test drives. */
export type SendPathContext = {
  runTmp?: unknown
  attachmentOutputRoot?: unknown
  materialized?: MaterializedRegistry | null
  fsApi?: MaterializeFs
}

/**
 * Refuse an arbitrary absolute host path.
 *
 * An absolute entry may only name a file this bridge materialized: its canonical path must be in the
 * registry, the registry's canonical root must still exist, and that exact canonical path must sit
 * inside it. A Host with no usable output root, or a file the bridge never wrote, refuses every
 * absolute entry rather than guessing.
 */
function absoluteFilesProblem(files: readonly string[], paths?: SendPathContext): string | null {
  const absolute = files.filter(isAbsoluteHostPath)
  if (absolute.length === 0) return null
  const fsApi = paths?.fsApi ?? materializeFs()
  const materialized = paths?.materialized ?? null
  if (!materialized) return "path_not_allowed"
  const root = fsApi.canonicalDirectory(materialized.root)
  if (root === null) return "path_not_allowed"
  for (const entry of absolute) {
    const settled = fsApi.canonicalFile(entry)
    if (settled === null || !containedIn(root, settled)) return "path_not_allowed"
    if (!registryHas(materialized.files, settled)) return "path_not_allowed"
  }
  return null
}

/** True when this exact canonical path is one the bridge materialized (case-insensitive on Windows). */
function registryHas(files: ReadonlySet<string>, settled: string): boolean {
  if (files.has(settled)) return true
  if (!IS_WIN) return false
  const target = norm(settled)
  for (const known of files) {
    if (norm(known) === target) return true
  }
  return false
}

/** Absolute, drive-qualified or host-rooted: every shape Core would resolve as a host path. */
function isAbsoluteHostPath(entry: string): boolean {
  return isAbsolute(entry) || entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/u.test(entry)
}

/** True when `target` is the canonical directory itself or lies beneath it. */
function containedIn(root: string, target: string): boolean {
  const base = norm(root).replace(/[\\/]+$/u, "")
  const full = norm(target)
  return full === base || full.startsWith(base + sep)
}

/**
 * The delivery tier: the operations whose input hints are published eagerly.
 *
 * The managed bridge carries the whole catalog, but the model's prompt should not carry every
 * schema. The eager tier is the original managed delivery surface — the `loom.*` family plus the one
 * ordinary group send — whose hints Core has always projected; every other family (memory, mission,
 * task, thread, history, single chat, automation, member) is reached through `help` on demand. The
 * rule is a family test, not a table: a new directory operation needs no edit here.
 */
export function eagerDeliveryOperation(operation: string): boolean {
  return operation.startsWith("loom.") || operation === "thread.message.send"
}

/**
 * Preserve Core's field shapes for providers. Per-operation required keys are named in the
 * description and checked before a child starts; Core still owns final validation.
 *
 * Every published hint mirrors its catalog schema byte-for-byte. The workspace operations are the one
 * projection: their flat scalar keys are published without
 * `minimum`/`maximum`/`default`/`format`/`minLength`/`maxLength`/`pattern` or a long description,
 * because OCT/Mistral otherwise refuses this whole tool as too complex. That shallow shape is a
 * provider-compatibility projection only: `validateLoomParams` still refuses an unknown key before
 * a child exists, and Core's closed catalog schema still owns every real bound.
 *
 * `input` is open (`additionalProperties: true`) on the provider side alone. Core still validates
 * every call against its own closed schema, and `validateLoomParams` refuses any key Core did not
 * declare for that operation. Publishing all 50 operations' schemas in one flat object is what this
 * layering avoids — and a shared key with two different shapes degrades to its bare `type` (or is
 * omitted) instead of failing the whole tool registration.
 */
export function loomToolParameters(contracts: WorkflowContracts): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["operation", "input"],
    properties: {
      operation: { type: "string", enum: [...loomOperations(contracts), ...DISCOVERY_OPERATIONS] },
      input: {
        type: "object",
        additionalProperties: true,
        properties: providerInputHints(contracts),
        description:
          "Operation parameters from Core's own catalog schema. Call operation \"help\" with no input for the families, {group} for one family, or {operation} for one complete input schema.",
      },
    },
  }
}

/**
 * The merged provider hints of the delivery tier.
 *
 * A name every declaring operation shapes identically keeps that shape; a shared name with differing
 * shapes keeps only the `type` they agree on (or is omitted when they do not even agree on that), so
 * one flat map can never misdescribe an operation or abort registration. `help` carries the exact
 * per-operation shape.
 */
function providerInputHints(contracts: WorkflowContracts): Record<string, unknown> {
  const variants = new Map<string, unknown[]>()
  for (const operation of loomOperations(contracts)) {
    if (!eagerDeliveryOperation(operation)) continue
    // The union of every branch's properties, exactly as Core declares them.
    const fields = contracts[operation]?.inputFields
    if (!isRecord(fields)) throw new Error("loom_contract_missing")
    const workspace = operation.startsWith("loom.workspace.")
    for (const [name, schema] of Object.entries(fields)) {
      const projected = workspace && WORKSPACE_PROVIDER_KEYS.includes(name)
        ? providerScalarSchema(name, schema)
        : JSON.parse(JSON.stringify(schema))
      const seen = variants.get(name) ?? []
      seen.push(projected)
      variants.set(name, seen)
    }
  }
  const properties: Record<string, unknown> = {}
  for (const [name, shapes] of variants) {
    const first = JSON.stringify(shapes[0])
    if (shapes.every(shape => JSON.stringify(shape) === first)) {
      properties[name] = shapes[0]
      continue
    }
    const types = shapes.map(shape => (isRecord(shape) ? shape.type : undefined))
    const distinct = types.filter((type, index) => types.findIndex(other => JSON.stringify(other) === JSON.stringify(type)) === index)
    if (distinct.length === 1 && distinct[0] !== undefined) properties[name] = { type: distinct[0] }
  }
  return properties
}

/** The bare `{ type }` shape a provider sees for one workspace input key. */
function providerScalarSchema(name: string, schema: unknown): Record<string, unknown> {
  if (!isRecord(schema) || (schema.type !== "string" && schema.type !== "integer")) {
    throw new Error(`loom_contract_property_invalid:${name}`)
  }
  return { type: schema.type }
}

// ---------------------------------------------------------------------------
// Invocation plan
// ---------------------------------------------------------------------------

export function loomToolDescription(contracts: WorkflowContracts): string {
  const examples: Record<string, Record<string, unknown>> = {
    "loom.status": {},
    "loom.skill_suggest": { name: "triage-release", description: "Triage a release", instructions: "Inspect evidence before shipping.", rationale: "The user confirmed this repeatable workflow." },
    "loom.plan": { goal: "Deliver the requested file", criteria: [{ criterionId: "file", text: "File is registered and awaits User acceptance" }], tasks: [{ taskId: "task-1", title: "Write the requested file", assigneeAgentId: "member-agent-id", acceptanceCriteria: [{ criterionId: "file", text: "The requested file exists" }] }] },
    "loom.release": { taskId: "task-1" },
    "loom.claim": { taskId: "task-1" },
    "loom.claim_heartbeat": { claimId: "claim-from-claim", fenceGeneration: 1 },
    "loom.evidence": { relativePath: "result.md", taskId: "task-1" },
    "loom.submit": { taskId: "task-1", evidenceIds: ["artifact-from-evidence"] },
    "loom.inspect": { taskId: "task-1" },
    "loom.stage-review": { taskId: "task-1", candidateId: "candidate-from-inspect", policyRevision: 1, manifestHash: "0".repeat(64), verdict: "pass", reason: "The inspected evidence meets the criteria", criteriaResults: [{ criterionId: "file", satisfied: true }] },
    "loom.subagent.run": { task: "Summarize the current Mission's README for the delivery summary." },
    "loom.workspace.list": { workspaceId: "mission-workspace-id" },
    "loom.workspace.read": { workspaceId: "mission-workspace-id", path: "deliverables/report.docx" },
    "loom.workspace.write": { workspaceId: "mission-workspace-id", path: "deliverables/report.md", data: "IyBSZXBvcnQ=" },
    "loom.workspace.run": { toolId: "shell.command", args: ["echo ready"] },
    "loom.workspace.poll": { requestId: "wrpc_" + "0".repeat(64) },
    "loom.workspace.cancel": { requestId: "wrpc_" + "0".repeat(64) },
    "thread.message.send": { body: "Delivery attached.", files: ["<localFile path returned by loom.workspace.read>"] },
  }
  const lines = [
    "Call one current-Mission operation as {operation, input}. Put the operation's JSON fields inside input. The caller's own identity — which Run, bot, Member and execution epoch is asking — always comes from Core authentication and is never an input field.",
    "Read status first. Only the Default Lead imports the one plan; importing starts the approved automatic dispatch for assigned tasks. Do not release, message, claim, or implement those tasks in the Lead run. In a multi-task plan, task acceptanceCriteria must name only that task's own output; cross-task Mission criteria belong only on the terminal task. An assigned worker claims only its own task before writing, registers each actual file with relativePath, then submits the returned artifactId values. Submit leaves the delivery awaiting User acceptance.",
    "For stage-review, inspect first and copy that candidateId, policyRevision and manifestHash. Review only an authorized task assigned to you; do not review your own output or accept for the User.",
    "Examples show JSON shape. Replace example task, member, candidate and artifact identifiers with actual current values. relativePath is a file path relative to the Mission workspace.",
    "A workspace path is always relative to the prepared Mission workspace: no absolute path, no `..`, no backslash and no `.git` component. `loom.workspace.write` stores exactly one file from complete base64 `data` (at most 1 MiB decoded); it cannot create a directory, delete a file, or run anything.",
    "To deliver real bytes (for example a .docx) into the group: call loom.workspace.read with offset 0 and a maxBytes large enough for the whole file. When the read is not truncated this bridge writes one run-private copy and returns its absolute `localFile` path. Pass exactly that path in thread.message.send files; never invent an output path and never paste binary content into body. If the read reports truncated, re-read with a larger maxBytes; there is no local copy for a partial file.",
    "Remote commands run only on the selected workspace Node. shell.command takes one command text; default is user approval. Directory grants constrain cwd only, not filesystem access. Poll/cancel refer to the observed request, not a new execution. Unknown never means retry the command.",
    "thread.message.send files accepts only a path relative to the Mission workspace or that returned run-private `localFile` path; any other absolute host path is refused.",
    "loom.subagent.run starts one synchronous read-only child for research or summarization and returns {childCallId,status,summary,usage,artifactRef}. The child inherits this Run's workspace boundary and can only read: it cannot write, run workspace commands, message or claim work. timeoutSeconds (1-120, default 120) and maxSummaryChars (1-8192, default 8192) may only narrow those defaults, and Core chooses the child's identity and model. Inspect status before acting on summary; failed, cancelled, timed_out and budget_exceeded are real outcomes, and a call without a result is unknown rather than retryable.",
  ]
  for (const operation of loomOperations(contracts)) {
    // The delivery tier keeps its concrete example; every other operation is described only by its
    // family line below and reached through `help`, so adding a family never grows this prompt.
    if (!Object.hasOwn(examples, operation)) continue
    const required = operationRequiredKeys(contracts, operation)
    const optional = operationInputKeys(contracts, operation).filter(key => !required.includes(key))
    lines.push(`${operation}: required input fields: ${required.join(", ") || "none"}; optional: ${optional.join(", ") || "none"}. Example: ${JSON.stringify({ operation, input: examples[operation] })}`)
  }
  // One bounded line per non-delivery family: the model sees what exists without carrying every
  // schema, then asks `help` for exactly the one it needs. Grouping comes from Core's own command
  // word, so a new operation joins its family with no edit here.
  const families = new Map<string, string[]>()
  for (const operation of loomOperations(contracts)) {
    if (Object.hasOwn(examples, operation)) continue
    const group = operationGroup(contracts, operation)
    const members = families.get(group) ?? []
    members.push(operation)
    families.set(group, members)
  }
  for (const [group, members] of families) {
    lines.push(`${group} (on demand): ${members.join(", ")}`)
  }
  lines.push("Call {operation:\"help\"} with no input for every family and its operations, {group} for one family's required and optional fields, or {operation} for one complete Core input schema. Discovery is a local answer: it starts no command.")
  lines.push("This tool never supplies a decision. The caller's own Run, bot, Member, epoch and workspace authority comes from Core's binding, and the User's confirmations (Member creation or update, a remote command approval, the share page) come from the User. A TARGET identifier Core declares for an operation — missionId, agentId, memberId, threadId — is a normal input there, authorized by Core against that same Run; it is refused for every operation that does not declare it, and an authority or confirmation field is refused everywhere.")
  return lines.join("\n")
}

export type Binding = { agentRunId: string; executionEpoch: number }

export type InvocationPlan = {
  cliPath: string
  argv: readonly string[]
  env: Record<string, string>
  stdin: string
  operation: string
  requestId: string
  /**
   * Set only for a discovery call (`help` / `list_operations`): the bounded answer this bridge
   * produced from the Core contract. `runInvocation` returns it without starting a child, so the
   * managed Host needs no second code path for it.
   */
  answer?: string
}

/**
 * Build the exact invocation for one tool call: the operation Core's contract published, plus a
 * per-child environment carrying this call's request id. Nothing here reads or writes `process.env`,
 * so two concurrent calls in one Host cannot cross request ids.
 *
 * `materialized` is the extension process's own record of the files this bridge wrote. It is never
 * derived from the environment, so a Run cannot widen its own absolute-path allow-list by naming a
 * directory.
 */
export function planInvocation(options: {
  toolCallId: unknown
  params: unknown
  contracts: WorkflowContracts
  grant: unknown
  binding: Binding
  nowMs: number
  cliPath: unknown
  baseEnv: Record<string, string | undefined>
  /** The files this bridge materialized in this process; absent means "none". */
  materialized?: MaterializedRegistry | null
}): { ok: true; plan: InvocationPlan } | { ok: false; code: string } {
  const { grant, binding, nowMs } = options
  if (typeof options.toolCallId !== "string" || options.toolCallId.trim().length === 0) {
    return { ok: false, code: "loom_tool_call_id_missing" }
  }
  if (!isRecord(grant)) return { ok: false, code: "loom_grant_missing" }
  if (grant.schema !== FILE_GRANT_SCHEMA) return { ok: false, code: "loom_grant_schema_mismatch" }
  if (grant.runId !== binding.agentRunId || grant.executionEpoch !== binding.executionEpoch) {
    return { ok: false, code: "loom_grant_binding_mismatch" }
  }
  if (!Array.isArray(grant.allowedTools) || !grant.allowedTools.includes(LOOM_TOOL_NAME)) {
    return { ok: false, code: "loom_tool_not_granted" }
  }
  const expiresAt = grant.expiresAtEpochMs
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || nowMs >= expiresAt) {
    return { ok: false, code: "loom_grant_expired" }
  }
  const validated = validateLoomParams(options.params, options.contracts, {
    runTmp: options.baseEnv[RUN_TMP_ENV],
    attachmentOutputRoot: options.baseEnv[ATTACHMENT_OUTPUT_DIR_ENV],
    materialized: options.materialized ?? null,
  })
  if (!validated.ok) return validated
  // Discovery answers from the loaded contract and starts nothing: no CLI path, no child, no request
  // id. The live grant above was still checked first, so an expired or re-bound policy cannot
  // discover either.
  if (isDiscoveryOperation(validated.call.operation)) {
    return {
      ok: true,
      plan: {
        cliPath: "",
        argv: [],
        env: {},
        stdin: "",
        operation: validated.call.operation,
        requestId: "",
        answer: discoveryAnswer(options.contracts, validated.call.input),
      },
    }
  }
  const resolved = resolveTrustedCli(options.cliPath)
  if (!resolved.ok) return resolved
  // The argv is Core's own published `command` for this operation, never a word from the model and
  // never a table kept in this file. A Core that has not published it refuses the call rather than
  // letting the bridge guess.
  let argv: readonly string[]
  try {
    argv = operationCommand(options.contracts, validated.call.operation)
  } catch {
    return { ok: false, code: "loom_contract_command_missing" }
  }
  const requestId = deriveRequestId({
    runId: binding.agentRunId,
    executionEpoch: binding.executionEpoch,
    operation: validated.call.operation,
    toolCallId: options.toolCallId,
  })
  const stdin = JSON.stringify(validated.call.input)
  // The budget is UTF-8 bytes, checked before a child exists: a multibyte payload cannot pass as
  // "short" just because its character count is small.
  if (Buffer.byteLength(stdin, "utf8") > MAX_STDIN_BYTES) {
    return { ok: false, code: "loom_input_too_large" }
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.baseEnv)) {
    if (typeof value === "string") env[key] = value
  }
  env[REQUEST_ID_ENV] = requestId
  return {
    ok: true,
    plan: {
      cliPath: resolved.cliPath,
      argv,
      env,
      stdin,
      operation: validated.call.operation,
      requestId,
    },
  }
}

// ---------------------------------------------------------------------------
// Readback materialization
// ---------------------------------------------------------------------------
/** The bytes of one untruncated read, decoded by encoding, never by guesswork. */
export type ReadPayload = { bytes: Buffer; encoding: "utf8" | "base64"; offset: number }

/** Filesystem seam, so the contract test proves the policy without a real Run directory. */
export type MaterializeFs = {
  /** Canonical absolute path of an existing real directory, or null. */
  canonicalDirectory(path: string): string | null
  /** Exclusive create that throws `code: "EEXIST"` instead of replacing a name. */
  createExclusive(path: string, bytes: Buffer): void
  /** Existing regular file bytes, or null when the name is not a regular file. */
  readRegularFile(path: string): Buffer | null
  /** Canonical absolute path of an existing regular file, or null. */
  canonicalFile(path: string): string | null
}

export type MaterializedFile = { path: string; bytes: number; sha256: string }

function base64Payload(raw: unknown): Buffer | null {
  if (typeof raw !== "string" || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(raw)) return null
  const bytes = Buffer.from(raw, "base64")
  // A tolerant decoder can accept a body its own encoder would never emit; the round trip is the check.
  return Buffer.from(bytes.toString("base64"), "base64").equals(bytes) ? bytes : null
}

/**
 * Decode the completed result of one read page. Pure: no filesystem, no environment.
 *
 * Only a whole read is materializable. A truncated page is refused, and so is a page taken from a
 * nonzero offset: its bytes are one slice of the file, and a local copy that silently holds half of
 * a document is worse than no file at all.
 */
export function readPayload(text: unknown):
  | { ok: true; payload: ReadPayload }
  | { ok: false; code: string } {
  if (typeof text !== "string" || text.length === 0) return { ok: false, code: "loom_read_result_missing" }
  let page: unknown
  try {
    page = JSON.parse(text)
  } catch {
    // A page the child itself truncated cannot be trusted to hold the whole file.
    return { ok: false, code: "loom_read_result_unparsable" }
  }
  if (!isRecord(page)) return { ok: false, code: "loom_read_result_missing" }
  if (page.state !== "completed") return { ok: false, code: `loom_read_not_completed:${String(page.state)}` }
  const events = Array.isArray(page.events) ? page.events : []
  let result: Record<string, unknown> | null = null
  for (const event of events) {
    const body = isRecord(event) ? event.body : null
    if (isRecord(body) && body.kind === "completed" && isRecord(body.result) && body.result.kind === "read") {
      result = body.result
    }
  }
  if (result === null) return { ok: false, code: "loom_read_result_missing" }
  if (result.truncated !== false) return { ok: false, code: "loom_read_truncated" }
  if (typeof result.offset !== "number" || !Number.isSafeInteger(result.offset) || result.offset < 0) {
    return { ok: false, code: "loom_read_offset_invalid" }
  }
  // A page from a nonzero offset is a slice, never the whole file: it is reported, not materialized.
  if (result.offset !== 0) return { ok: false, code: "loom_read_offset_nonzero" }
  let bytes: Buffer | null
  let encoding: "utf8" | "base64"
  if (result.encoding === "utf8" && typeof result.text === "string") {
    encoding = "utf8"
    bytes = Buffer.from(result.text, "utf8")
  } else if (result.encoding === "base64") {
    encoding = "base64"
    bytes = base64Payload(result.data)
    if (bytes === null) return { ok: false, code: "loom_read_result_malformed" }
  } else {
    return { ok: false, code: "loom_read_result_malformed" }
  }
  if (bytes.length > MAX_MATERIALIZED_BYTES) return { ok: false, code: "loom_read_result_too_large" }
  return { ok: true, payload: { bytes, encoding, offset: result.offset } }
}

/** The production seam. Nothing here searches PATH, follows a symlink or consults the model. */
function materializeFs(): MaterializeFs {
  return {
    canonicalDirectory(path) {
      try {
        if (!statSync(path).isDirectory()) return null
        return realpathSync(path)
      } catch {
        return null
      }
    },
    createExclusive(path, bytes) {
      const descriptor = openSync(path, "wx", 0o600)
      try {
        writeSync(descriptor, bytes)
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
    },
    readRegularFile(path) {
      try {
        const info = lstatSync(path)
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MATERIALIZED_BYTES) return null
        return readFileSync(path)
      } catch {
        return null
      }
    },
    canonicalFile(path) {
      try {
        const info = lstatSync(path)
        if (!info.isFile() || info.isSymbolicLink()) return null
        return realpathSync(path)
      } catch {
        return null
      }
    },
  }
}

/**
 * Turn the bytes of one untruncated read into a durable copy under the Run's attachment output root.
 *
 * The root is the Camp `attachmentOutputRoot` Core handed this Host; it is the ONLY directory this
 * bridge writes, and it is never `LOOM_RUN_TMP`: the run-tmp tree is retired with the Run, which is
 * exactly what made an attached `sourcePath` dangle. A Host without a usable output root reports a
 * fail-safe note and writes nothing — there is no run-tmp fallback.
 *
 * The name is generated from the payload digest, so a retry (or a replay) maps to the same file and a
 * different payload can never reuse a name. Creation is exclusive: an existing name is either the
 * identical copy (reused) or a conflict (refused). No path comes from the model, nothing is
 * overwritten, and nothing outside the canonicalized output root is written.
 */
export function materializeReadBack(options: {
  operation: string
  result: RunResult
  requestedPath: unknown
  attachmentOutputRoot: unknown
  fsApi?: MaterializeFs
}): RunResult {
  const { operation, result } = options
  if (operation !== MATERIALIZE_OPERATION || result.isError) return result
  const fsApi = options.fsApi ?? materializeFs()
  const withNote = (code: string): RunResult => ({
    ...result,
    text: `${result.text}\n[loom] No local attachment copy: ${code}. Use a smaller maxBytes with offset 0 and retry the read if the file must be attached.`,
  })
  const outputRoot = options.attachmentOutputRoot
  const root = typeof outputRoot === "string" && outputRoot.length > 0 ? fsApi.canonicalDirectory(outputRoot) : null
  // Fail safe: never fall back to the process-private run directory.
  if (root === null) return withNote("loom_attachment_output_unavailable")
  const decoded = readPayload(result.text)
  if (!decoded.ok) return withNote(decoded.code)
  const { bytes, encoding, offset } = decoded.payload
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const name = `${MATERIALIZED_PREFIX}${sha256.slice(0, 16)}${materializedExtension(options.requestedPath)}`
  const target = join(root, name)
  let reused = false
  try {
    fsApi.createExclusive(target, bytes)
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : ""
    if (code !== "EEXIST") return withNote("loom_materialize_failed")
    const existing = fsApi.readRegularFile(target)
    if (existing === null || !existing.equals(bytes)) return withNote("loom_materialize_conflict")
    reused = true
  }
  // The written name must still resolve to this exact directory: no symlink can stand in for it.
  const settled = fsApi.canonicalFile(target)
  if (settled === null || settled !== join(root, name)) return withNote("loom_materialize_escaped")
  const file: MaterializedFile = { path: settled, bytes: bytes.length, sha256 }
  const header = result.text.length <= MAX_INLINE_RESULT_CHARS
    ? result.text
    : JSON.stringify({ kind: "read", encoding, bytes: bytes.length, offset, truncated: false })
  return {
    ...result,
    localFile: file,
    text: `${header}\n\n[loom] local file: ${file.path}\n`
      + `${bytes.length} bytes, sha256 ${sha256}, ${reused ? "already materialized" : "written"} under this Run's attachment output root, untruncated read from offset 0.`
      + ` Pass exactly this path in thread.message.send files to attach it.`,
  }
}

/**
 * Production wiring for one finished call: the extension hands over the planned operation, the raw
 * provider parameters and its own environment, and this resolves the inputs the readback needs (the
 * requested workspace path and `LOOM_ATTACHMENT_OUTPUT_DIR`) in ONE place a unit test can drive.
 *
 * `recordMaterialized` is the extension's own allow-list: it is called with the canonical path of
 * every file this bridge wrote, so a later `thread.message.send` can name exactly that file and
 * nothing else. A failed materialization records nothing.
 */
export function applyReadbackForCall(options: {
  operation: string
  result: RunResult
  params: unknown
  env: Record<string, string | undefined>
  recordMaterialized?: (root: string, path: string) => void
  fsApi?: MaterializeFs
}): RunResult {
  const input = isRecord(options.params) && isRecord(options.params.input) ? options.params.input : {}
  const request: Parameters<typeof materializeReadBack>[0] = {
    operation: options.operation,
    result: options.result,
    requestedPath: input.path,
    attachmentOutputRoot: options.env[ATTACHMENT_OUTPUT_DIR_ENV],
  }
  if (options.fsApi) request.fsApi = options.fsApi
  const delivered = materializeReadBack(request)
  const file = delivered.localFile
  if (file && options.recordMaterialized) {
    const root = options.env[ATTACHMENT_OUTPUT_DIR_ENV]
    if (typeof root === "string" && root.length > 0) options.recordMaterialized(root, file.path)
  }
  return delivered
}

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

export type EnvelopeOutcome = {
  ok: boolean
  operation: string | null
  requestId: string | null
  contractVersion: number | null
  result: unknown
  hasError: boolean
  code: string | null
  message: string | null
}

const INVALID_OUTPUT: EnvelopeOutcome = {
  ok: false,
  operation: null,
  requestId: null,
  contractVersion: null,
  result: null,
  hasError: false,
  code: CODE_INVALID_OUTPUT,
  message: null,
}

/** Parse exactly one bounded JSON envelope. Unparsable output is not a success and never a retry. */
export function parseEnvelope(stdout: unknown): EnvelopeOutcome {
  if (typeof stdout !== "string") return INVALID_OUTPUT
  if (stdout.length === 0 || stdout.length > MAX_ENVELOPE_BYTES) return INVALID_OUTPUT
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return INVALID_OUTPUT
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return INVALID_OUTPUT
  }
  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") return INVALID_OUTPUT
  const error = isRecord(parsed.error) ? parsed.error : null
  return {
    ok: parsed.ok,
    operation: typeof parsed.operation === "string" ? parsed.operation : null,
    requestId: typeof parsed.requestId === "string" ? parsed.requestId : null,
    contractVersion: typeof parsed.contractVersion === "number" ? parsed.contractVersion : null,
    result: parsed.result ?? null,
    hasError: error !== null,
    code: error && typeof error.code === "string" ? error.code : null,
    message: error && typeof error.message === "string" ? error.message.slice(0, 2_000) : null,
  }
}

// ---------------------------------------------------------------------------
// Child runtime
// ---------------------------------------------------------------------------

export type ChildStream = { on(event: string, listener: (chunk: unknown) => void): void }
export type ChildProcess = {
  stdin: {
    write(chunk: string): void
    end(): void
    on(event: string, listener: (error: unknown) => void): void
  }
  stdout: ChildStream
  stderr: ChildStream
  on(event: string, listener: (...args: unknown[]) => void): void
  kill(signal?: string): void
}
export type SpawnFn = (command: string, args: readonly string[], options: Record<string, unknown>) => ChildProcess

// Keep one tool invocation alive across approval and Node execution. Every control call has
// its own CLI identity; only the observed wrpc target is shared. Never retry the run itself.
export async function awaitWorkspaceRun(options: {
  initial: RunResult
  invoke: (operation: string, input: Record<string, unknown>, sequence: number, signal?: AbortSignal) => Promise<RunResult>
  signal?: AbortSignal
}): Promise<RunResult> {
  let result = options.initial
  let requestId: string | null = null
  let sequence = 0
  const events: any[] = []
  const seen = new Set<number>()
  let eventBytes = 0
  while (!result.isError) {
    let page: any
    try { page = JSON.parse(result.text) } catch { return failure("loom_workspace_unreadable", "Workspace outcome unknown.", true) }
    if (typeof page.requestId !== "string" || !/^wrpc_[0-9a-f]{64}$/.test(page.requestId)) return failure("loom_request_id_invalid", "Workspace outcome unknown.", true)
    if (requestId !== null && requestId !== page.requestId) return failure("loom_request_id_invalid", "Workspace request changed.", true)
    requestId = page.requestId
    for (const event of Array.isArray(page.events) ? page.events : []) {
      if (Number.isSafeInteger(event.seq) && seen.has(event.seq)) continue
      const bytes = Buffer.byteLength(JSON.stringify(event), "utf8")
      if (eventBytes + bytes > MAX_ENVELOPE_BYTES) {
        return failure("loom_workspace_output_limit", JSON.stringify({ requestId, state: page.state,
          recovery: "Output exceeds the bridge budget. Read workspace poll pages from afterSeq=0; do not rerun the command.",
          afterSeq: 0, nextAfterSeq: page.nextAfterSeq }), false)
      }
      events.push(event)
      eventBytes += bytes
      if (Number.isSafeInteger(event.seq)) seen.add(event.seq)
    }
    if (options.signal?.aborted) {
      const cancelled = await options.invoke("loom.workspace.cancel", { requestId }, ++sequence)
      return cancelled.isError ? cancelled : failure("loom_cancel_requested", "Cancellation requested; poll for Node termination evidence.", true)
    }
    if (["completed", "failed", "cancelled", "expired", "denied", "unknown"].includes(page.state)) {
      if (page.state !== "completed") return failure(`loom_workspace_${page.state}`, JSON.stringify({ ...page, events }), page.state === "unknown")
      if (page.hasMore) {
        const next = await options.invoke("loom.workspace.poll", { requestId, afterSeq: page.nextAfterSeq }, ++sequence, options.signal)
        result = next
        continue
      }
      const terminal = events.find((event: any) => event.body?.kind === "completed")?.body?.result
      const complete = { ...result, text: JSON.stringify({ ...page, events }) }
      return terminal?.exitCode === 0 ? complete : failure("loom_workspace_command_failed", complete.text, false)
    }
    if (!["awaitingApproval", "awaitingExecution", "queued", "dispatched", "running", "cancelRequested"].includes(page.state)) return failure("loom_workspace_unknown", result.text, true)
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", done); resolve() }
      const timer = setTimeout(done, 300)
      options.signal?.addEventListener("abort", done, { once: true })
      if (options.signal?.aborted) done()
    })
    if (options.signal?.aborted) continue
    result = await options.invoke("loom.workspace.poll", { requestId, afterSeq: 0 }, ++sequence, options.signal)
    if (result.isError && options.signal?.aborted) {
      await options.invoke("loom.workspace.cancel", { requestId }, ++sequence)
      return failure("loom_cancel_requested", "Cancellation requested; outcome unknown until Node confirms.", true)
    }
  }
  return result
}

export type RunResult = {
  isError: boolean
  code: string
  text: string
  /** `true` when Core may have committed the operation; the caller must never retry with a new id. */
  indeterminate: boolean
  /** Set only when an untruncated `loom.workspace.read` produced a durable local copy. */
  localFile?: MaterializedFile
}

function failure(code: string, text: string, indeterminate: boolean): RunResult {
  return { isError: true, code, text, indeterminate }
}

/** Pi 0.85 marks any fulfilled handler successful; a failed operation must throw. */
export function piToolResult(result: RunResult): { content: { type: string; text: string }[] } {
  if (result.isError) {
    const recovery = result.indeterminate ? " Outcome unknown; do not replay this call. Read LOOM status before recovery." : ""
    const error = new Error(`${result.code}: ${result.text}${recovery}`)
    Object.assign(error, { code: result.code, indeterminate: result.indeterminate })
    throw error
  }
  return { content: [{ type: "text", text: result.text }] }
}

function boundedText(value: unknown): string {
  let text: string
  try {
    text = typeof value === "string" ? value : JSON.stringify(value ?? null)
  } catch {
    text = "null"
  }
  if (typeof text !== "string") text = "null"
  return text.length > MAX_ENVELOPE_BYTES ? `${text.slice(0, MAX_ENVELOPE_BYTES)}\n[truncated]` : text
}

/**
 * Run one planned invocation.
 *
 * - no shell: `spawn(cliPath, argv, { shell: false })`, argv from Core's published `command` only;
 * - the model's parameters are written to stdin as one JSON object, then stdin is closed;
 * - stdout is bounded by its real UTF-8 byte length and decoded through a `StringDecoder`, so a
 *   multibyte character split across chunks is never corrupted and CJK output cannot pass as "small";
 * - stderr is counted but never surfaced, so a CLI diagnostic can never become model-visible content
 *   or leak an environment credential;
 * - a result only counts when it is THIS call's result: same operation, same request id, the contract
 *   envelope version Core currently emits, and the exit code the CLI contract requires;
 * - anything else is reported as an unknown outcome. Nothing here retries with a fresh request id.
 */
export async function runInvocation(options: {
  spawn: SpawnFn
  plan: InvocationPlan
  signal?: AbortSignal | undefined
  timeoutMs?: number
  /** How long a killed child gets to confirm its own close. Test seam; production uses KILL_CONFIRM_MS. */
  killConfirmMs?: number
}): Promise<RunResult> {
  const { spawn, plan } = options
  // Initial remote run must obtain its durable id once launched, but a cancellation
  // already observed before spawn must never start a command. Controls stay abortable.
  if (options.signal?.aborted) return failure("loom_cancelled", "LOOM tool call was cancelled before launch.", false)
  // A discovery answer is this bridge's own documentation of Core's contract: no child is started, no
  // request id is minted, and an unknown outcome is impossible because nothing was executed.
  if (typeof plan.answer === "string") {
    return { isError: false, code: "ok", text: plan.answer, indeterminate: false }
  }
  const signal = plan.operation === "loom.workspace.run" ? undefined : options.signal
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : invocationTimeoutMs(plan.operation)
  const killConfirmMs =
    typeof options.killConfirmMs === "number" && options.killConfirmMs > 0 ? options.killConfirmMs : KILL_CONFIRM_MS

  return await new Promise<RunResult>((settle) => {
    let settled = false
    let stdout = ""
    let stdoutBytes = 0
    let stderrBytes = 0
    let child: ChildProcess | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    // Set when this call has decided to stop the child. While it is set, the child's own output can no
    // longer be read as a result: the outcome is unknown until that child confirms its close.
    let pending: { code: string; text: string } | null = null
    const decoder = new StringDecoder("utf8")

    const detach = (): void => {
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener?.("abort", onAbort)
    }
    const finish = (result: RunResult): void => {
      if (settled) return
      settled = true
      detach()
      settle(result)
    }
    const killChild = (): void => {
      try {
        child?.kill("SIGKILL")
      } catch {
        // A child that already exited needs no kill.
      }
    }
    /**
     * Stop the child and WAIT for its own close before reporting.
     *
     * Settling immediately after `kill()` would let this Run return while an old CLI process is still
     * alive; a still-running child must never be treated as reusable state, so the outcome stays open
     * until the close is observed — or is declared unknown when it never comes.
     */
    const stop = (code: string, text: string): void => {
      if (settled || pending) return
      pending = { code, text }
      // Arm the confirmation timer FIRST: a child whose kill emits its close synchronously must not
      // leave a dangling timer behind after the outcome is already settled.
      killTimer = setTimeout(() => {
        finish(failure(
          "loom_kill_unconfirmed",
          `${text} The child did not confirm termination, so its outcome is unknown.`,
          true,
        ))
      }, killConfirmMs)
      killChild()
    }
    function onAbort(): void {
      stop("loom_cancelled", "LOOM tool call was cancelled.")
    }

    if (signal) {
      signal.addEventListener?.("abort", onAbort, { once: true })
    }
    timer = setTimeout(() => {
      stop("loom_timed_out", "LOOM tool call did not finish in time.")
    }, Math.min(timeoutMs, 10 * 60_000))

    try {
      // Recheck at the actual spawn boundary too, after any lazy setup above.
      if (options.signal?.aborted) {
        finish(failure("loom_cancelled", "LOOM tool call was cancelled before launch.", false))
        return
      }
      child = spawn(plan.cliPath, plan.argv, {
        // Never a shell: the argv is fixed and stdin carries the parameters.
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: plan.env,
      })
    } catch {
      finish(failure("loom_spawn_failed", "LOOM tool could not be started.", false))
      return
    }
    const bound = child

    /**
     * Classify the child's own close against the CLI contract.
     *
     * A determinate answer is only reachable for THIS call's envelope: the same operation, the same
     * request id, the contract version Core emits, and the exit code that matches the envelope. Every
     * other combination — including readable JSON on exit 0 that is not this call's result — is an
     * unknown outcome, because the operation may already have been committed in Core.
     */
    const classify = (exitCode: unknown): RunResult => {
      const code = typeof exitCode === "number" ? exitCode : null
      const exitText = code === null ? "" : ` (exit ${code})`
      const envelope = parseEnvelope(`${stdout}${decoder.end()}`)
      if (envelope.code === CODE_INVALID_OUTPUT) {
        // Unreadable output is never a determinate failure, even on a clean exit: Core may have run it.
        return failure(
          CODE_INVALID_OUTPUT,
          `LOOM tool returned no readable result${exitText}. It may have been executed.

Do not retry automatically; re-read LOOM status first.`,
          true,
        )
      }
      if (envelope.operation !== plan.operation) {
        return failure("loom_operation_mismatch", "LOOM tool returned another operation's result. The outcome is unknown.", true)
      }
      if (envelope.requestId !== plan.requestId) {
        return failure("loom_request_id_mismatch", "LOOM tool answered without this call's request id. The outcome is unknown.", true)
      }
      if (envelope.contractVersion !== ENVELOPE_VERSION) {
        return failure("loom_envelope_version_mismatch", "LOOM tool answered with an unexpected envelope version. The outcome is unknown.", true)
      }
      if (envelope.ok) {
        if (code !== EXIT_CODES.ok) {
          return failure("loom_exit_mismatch", "LOOM tool reported success without a clean exit. The outcome is unknown.", true)
        }
        if (envelope.hasError || envelope.result === null) {
          return failure("loom_result_missing", "LOOM tool reported success without a result. The outcome is unknown.", true)
        }
        return { isError: false, code: "ok", text: boundedText(envelope.result), indeterminate: false }
      }
      if (!envelope.hasError || envelope.code === null) {
        return failure("loom_rejection_malformed", "LOOM tool rejected without a Core error code. The outcome is unknown.", true)
      }
      const expectedExit = envelope.code === CODE_FEATURE_DISABLED
        ? EXIT_CODES.featureDisabled
        : envelope.code === CODE_OUTCOME_INDETERMINATE
          ? EXIT_CODES.outcomeIndeterminate
          : EXIT_CODES.rejection
      if (code !== expectedExit) {
        return failure(
          "loom_exit_mismatch",
          `LOOM tool exited ${code === null ? "without a code" : code} while reporting a rejection. The outcome is unknown.`,
          true,
        )
      }
      if (envelope.code === CODE_OUTCOME_INDETERMINATE) {
        return failure(envelope.code, envelope.message ?? "The outcome is unknown.", true)
      }
      return {
        isError: true,
        code: envelope.code,
        text: envelope.message ?? "LOOM operation was rejected.",
        indeterminate: false,
      }
    }

    bound.stdout.on("data", (chunk: unknown) => {
      let bytes: number
      let text: string
      if (typeof chunk === "string") {
        bytes = Buffer.byteLength(chunk, "utf8")
        text = chunk
      } else if (chunk instanceof Uint8Array) {
        bytes = chunk.length
        text = decoder.write(Buffer.from(chunk))
      } else {
        const other = String(chunk)
        bytes = Buffer.byteLength(other, "utf8")
        text = other
      }
      if (stdoutBytes + bytes > MAX_ENVELOPE_BYTES) {
        stop("loom_output_too_large", "LOOM tool output exceeded its limit.")
        return
      }
      stdoutBytes += bytes
      stdout += text
    })
    // stderr is counted in bytes, never decoded and never surfaced.
    bound.stderr.on("data", (chunk: unknown) => {
      const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk instanceof Uint8Array ? chunk.length : 0
      stderrBytes = Math.min(stderrBytes + bytes, MAX_CHILD_STREAM_BYTES)
    })
    bound.stdin.on("error", () => {
      // A write that failed part-way may already have reached the CLI, so this is not a clean failure.
      stop("loom_stdin_failed", "LOOM tool could not receive all of its parameters.")
    })
    bound.on("error", (error: unknown) => {
      const name = isRecord(error) && typeof error.code === "string" ? error.code : null
      if (name === "ENOENT") {
        // Nothing was started: no process exists, so this is a determinate pre-execution failure.
        finish(failure("loom_spawn_failed", "LOOM tool could not be started.", false))
        return
      }
      // Any other spawn error may arrive after the process exists, so the outcome stays unknown.
      stop("loom_spawn_failed", "LOOM tool could not be started cleanly.")
    })
    bound.on("close", (code: unknown) => {
      if (pending) {
        // The child confirmed it closed; the operation itself may still have been committed.
        finish(failure(pending.code, `${pending.text} The outcome is unknown; re-read LOOM status first.`, true))
        return
      }
      finish(classify(code))
    })

    try {
      bound.stdin.write(plan.stdin)
      bound.stdin.end()
    } catch {
      stop("loom_stdin_failed", "LOOM tool could not receive its parameters.")
    }
  })
}

/** Bounded, secret-free registration diagnostic for Core's stderr diagnostics channel. */
export function registrationFailureLine(code: string): string {
  return `[loom-pi-host] ${LOOM_TOOL_NAME} not registered: ${String(code).slice(0, 120)}\n`
}
