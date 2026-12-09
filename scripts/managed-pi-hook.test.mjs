// Node fake-Pi acceptance for `crates/loom-core/src/pi/managed-pi-hook.ts`.
//
// The bridge is exercised the way the Host loads it: a fake `pi` registry that records the
// handlers the module registers, real files in a real HOST-private directory, and a real
// workspace directory that receipts must never enter. No Pi process, no workspace write,
// no cordis: `node --test scripts/managed-pi-hook.test.mjs`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import managedPiHook, {
  HOOK_RECEIPTS_NAME,
  HOOK_SHA256_ENV,
  HOOK_SNAPSHOT_ENV,
  HOOK_SNAPSHOT_NAME,
  createManagedPiHook,
  loadHookHost,
  matchDenyRule,
  normalizeWorkspacePath,
  pathPrefixMatches,
  POST_TOOL_NAMES,
} from "../crates/loom-core/src/pi/managed-pi-hook.ts";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const RUN_ID = "agent_run_01";
const EPOCH = 4;
const HOOK_ID = "hook_catalog_07";
const DIGEST = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "loom-pi-hook-"));
  roots.push(root);
  const workspaceRoot = join(root, "workspace");
  const hostDirectory = join(root, "host-config", "instance-1");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(hostDirectory, { recursive: true });
  return { workspaceRoot, hostDirectory, snapshotPath: join(hostDirectory, HOOK_SNAPSHOT_NAME), receiptsPath: join(hostDirectory, HOOK_RECEIPTS_NAME) };
}

function snapshotBody(box, rules) {
  return {
    schemaVersion: 1,
    agentRunId: RUN_ID,
    executionEpoch: EPOCH,
    snapshotDigest: DIGEST,
    hookId: HOOK_ID,
    workspaceRoot: box.workspaceRoot,
    rules,
  };
}

/** Write the frozen snapshot exactly as Core does and return the load environment. */
function install(box, rules) {
  const body = snapshotBody(box, rules);
  const bytes = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
  writeFileSync(box.snapshotPath, bytes);
  return {
    [HOOK_SNAPSHOT_ENV]: box.snapshotPath,
    [HOOK_SHA256_ENV]: createHash("sha256").update(bytes).digest("hex"),
  };
}

function loaded(box, rules) {
  const result = loadHookHost(install(box, rules));
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  return result.host;
}

function receipts(box) {
  if (!existsSync(box.receiptsPath)) return [];
  return readFileSync(box.receiptsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function fakePi() {
  const handlers = new Map();
  return {
    handlers,
    on(name, handler) {
      handlers.set(name, handler);
      return handler;
    },
  };
}

const DENY_BASH = { event: "PreToolUse", action: "deny_tool", toolName: "bash" };
const READY = { event: "SessionStart", action: "audit_log" };

describe("managed Pi Hook", () => {
  it("denies an exact tool name and writes one paired PreToolUse receipt", () => {
    const box = sandbox();
    const handlers = createManagedPiHook(loaded(box, [READY, DENY_BASH]));
    handlers.sessionStart({ reason: "new", sessionId: "session-1" });

    assert.deepEqual(handlers.toolCall({ toolName: "bash", input: { command: "rm -rf /" } }), {
      block: true,
      reason: "LOOM managed Hook denied this tool call",
    });

    const rows = receipts(box);
    const pre = rows.filter((row) => row.point === "PreToolUse");
    assert.equal(pre.length, 2);
    const [invoked, result] = pre;
    assert.deepEqual(invoked, {
      schemaVersion: 1,
      agentRunId: RUN_ID,
      executionEpoch: EPOCH,
      snapshotDigest: DIGEST,
      hookId: HOOK_ID,
      sessionId: "session-1",
      seq: pre[0].seq,
      turn: 0,
      handlerId: `pi-${pre[0].seq}`,
      point: "PreToolUse",
      kind: "invoked",
      toolName: "bash",
    });
    assert.equal(result.kind, "result");
    assert.equal(result.seq, invoked.seq + 1);
    assert.equal(result.handlerId, invoked.handlerId);
    assert.equal(result.decision, "denied");
    assert.equal(result.status, "denied");
    assert.equal(result.summary, "denied");
    assert.equal(result.durationMs, 0);
    // No raw tool input and no raw output anywhere in the journal.
    const text = readFileSync(box.receiptsPath, "utf8");
    assert.ok(!text.includes("rm -rf"));
    assert.ok(!text.includes('"input"'));
    assert.ok(!text.includes('"output"'));
  });

  it("returns no verdict for a non-matching tool and writes nothing", () => {
    const box = sandbox();
    const handlers = createManagedPiHook(loaded(box, [READY, DENY_BASH]));
    handlers.sessionStart({ reason: "new", sessionId: "session-1" });
    const before = receipts(box).length;

    assert.equal(handlers.toolCall({ toolName: "read", input: { path: "src/app.ts" } }), undefined);
    assert.equal(receipts(box).length, before);
  });

  it("matches a path prefix by whole component and fails closed on an ambiguous path", () => {
    const box = sandbox();
    const handlers = createManagedPiHook(
      loaded(box, [READY, { event: "PreToolUse", action: "deny_tool", toolName: "write", pathPrefix: "src/gen" }]),
    );
    handlers.sessionStart({ reason: "new", sessionId: "session-1" });

    // Same component: denied.
    assert.equal(handlers.toolCall({ toolName: "write", input: { path: "src/gen/a.ts" } })?.block, true);
    // Prefix of a longer component name is not a component match: not this rule.
    assert.equal(handlers.toolCall({ toolName: "write", input: { path: "src/generator/a.ts" } }), undefined);
    // Outside the workspace cannot be normalized: denied.
    assert.equal(handlers.toolCall({ toolName: "write", input: { path: "/etc/passwd" } })?.block, true);
    // Two disagreeing path arguments: denied.
    assert.equal(
      handlers.toolCall({ toolName: "write", input: { path: "src/gen/a.ts", filePath: "../../escape.ts" } })?.block,
      true,
    );
    // A path-scoped rule with no path at all cannot be evaluated: denied.
    assert.equal(handlers.toolCall({ toolName: "write", input: {} })?.block, true);
  });

  it("redacts PostToolUse tool names and bounds the parts count", () => {
    const box = sandbox();
    const handlers = createManagedPiHook(loaded(box, [READY, { event: "PostToolUse", action: "audit_log" }]));
    handlers.sessionStart({ reason: "new", sessionId: "session-1" });

    handlers.toolResult({ toolName: "read", content: [{ type: "text" }] });
    handlers.toolResult({ toolName: "webfetch", content: new Array(12).fill({ type: "text" }) });
    handlers.toolResult({ toolName: "bash", isError: true, content: [] });

    const post = receipts(box).filter((row) => row.point === "PostToolUse" && row.kind === "result");
    assert.deepEqual(
      post.map((row) => row.toolName),
      ["read", "other", "bash"],
    );
    assert.deepEqual(
      post.map((row) => row.summary),
      ["ok:parts=1", "ok:parts=8+", "error:parts=0"],
    );
    assert.deepEqual(
      post.map((row) => row.status),
      ["ok", "ok", "error"],
    );
    for (const row of post) assert.ok(POST_TOOL_NAMES.includes(row.toolName));
  });

  it("audits every frozen event and ends SessionStart with the exact ready line", () => {
    const box = sandbox();
    const handlers = createManagedPiHook(
      loaded(box, [
        READY,
        { event: "PostToolUse", action: "audit_log" },
        { event: "PreToolUse", action: "deny_tool", toolName: "bash" },
        { event: "Stop", action: "audit_log" },
      ]),
    );
    // The process startup of an existing session is not a new/switch session: no ready line.
    handlers.sessionStart({ reason: "startup", sessionId: "session-0" });
    assert.equal(receipts(box).length, 0);

    handlers.sessionStart({ reason: "switch", sessionId: "session-1" });
    handlers.toolResult({ toolName: "grep", content: [] });
    handlers.agentEnd({});

    const rows = receipts(box);
    const readyIndex = rows.findIndex((row) => row.kind === "ready");
    assert.ok(readyIndex > 0, "a new/switch session must end its SessionStart audit with the ready line");
    // The ready line is the fence immediately after the SessionStart receipt pair.
    assert.equal(rows[readyIndex - 1].point, "SessionStart");
    assert.equal(rows[readyIndex - 1].kind, "result");
    assert.deepEqual(rows[readyIndex], {
      kind: "ready",
      sessionId: "session-1",
      agentRunId: RUN_ID,
      executionEpoch: EPOCH,
      snapshotDigest: DIGEST,
    });
    const receiptsOnly = rows.filter((row) => row.kind !== "ready");
    assert.deepEqual(
      receiptsOnly.map((row) => row.seq),
      receiptsOnly.map((_, index) => index + 1),
    );
    assert.deepEqual(
      [...new Set(receiptsOnly.map((row) => row.point))].sort(),
      ["PostToolUse", "SessionStart", "Stop"],
    );
    // Every row carries the same frozen identity; `turn` is always 0.
    for (const row of receiptsOnly) {
      assert.equal(row.agentRunId, RUN_ID);
      assert.equal(row.executionEpoch, EPOCH);
      assert.equal(row.snapshotDigest, DIGEST);
      assert.equal(row.hookId, HOOK_ID);
      assert.equal(row.turn, 0);
      assert.equal(row.schemaVersion, 1);
    }
  });

  it("blocks every tool call when the snapshot is malformed or the hash does not match", () => {
    const cases = [
      { name: "unknown field", rules: [READY, { ...DENY_BASH, shell: "sh -c" }] },
      { name: "five rules", rules: [READY, DENY_BASH, { event: "PostToolUse", action: "audit_log" }, { event: "Stop", action: "audit_log" }, { event: "Stop", action: "audit_log" }] },
      { name: "duplicate event", rules: [READY, READY] },
      { name: "deny on PostToolUse", rules: [{ event: "PostToolUse", action: "deny_tool", toolName: "bash" }] },
      { name: "audit on PreToolUse", rules: [{ event: "PreToolUse", action: "audit_log" }] },
      { name: "un-normalized prefix", rules: [{ event: "PreToolUse", action: "deny_tool", toolName: "bash", pathPrefix: "src/../etc" }] },
      { name: "audit rule with a target", rules: [{ event: "Stop", action: "audit_log", toolName: "bash" }] },
      { name: "no rules", rules: [] },
    ];
    for (const entry of cases) {
      const box = sandbox();
      const env = install(box, entry.rules);
      const result = loadHookHost(env);
      assert.equal(result.ok, false, `${entry.name} must fail closed`);

      const pi = fakePi();
      const saved = { ...process.env };
      process.env[HOOK_SNAPSHOT_ENV] = env[HOOK_SNAPSHOT_ENV];
      process.env[HOOK_SHA256_ENV] = env[HOOK_SHA256_ENV];
      try {
        managedPiHook(pi);
      } finally {
        for (const key of [HOOK_SNAPSHOT_ENV, HOOK_SHA256_ENV]) delete process.env[key];
        Object.assign(process.env, saved);
      }
      const toolCall = pi.handlers.get("tool_call");
      assert.ok(typeof toolCall === "function", `${entry.name} must still register a fail-closed tool_call`);
      assert.equal(toolCall({ toolName: "read" })?.block, true);
      assert.equal(existsSync(box.receiptsPath), false, `${entry.name} must not create a journal`);
    }

    const box = sandbox();
    const env = install(box, [READY, DENY_BASH]);
    const tampered = { ...env, [HOOK_SHA256_ENV]: "f".repeat(64) };
    assert.deepEqual(loadHookHost(tampered), { ok: false, reason: "snapshot_hash_mismatch" });
    // A snapshot inside the workspace is not a Host-private directory.
    const inWorkspace = sandbox();
    const wsSnapshot = join(inWorkspace.workspaceRoot, HOOK_SNAPSHOT_NAME);
    const bytes = Buffer.from(`${JSON.stringify(snapshotBody(inWorkspace, [READY]))}\n`, "utf8");
    writeFileSync(wsSnapshot, bytes);
    assert.deepEqual(
      loadHookHost({
        [HOOK_SNAPSHOT_ENV]: wsSnapshot,
        [HOOK_SHA256_ENV]: createHash("sha256").update(bytes).digest("hex"),
      }),
      { ok: false, reason: "snapshot_directory_not_private" },
    );
  });

  it("normalizes workspace-relative paths and matches whole components only", () => {
    const box = sandbox();
    assert.equal(normalizeWorkspacePath("src/gen/a.ts", box.workspaceRoot), "src/gen/a.ts");
    assert.equal(normalizeWorkspacePath(join(box.workspaceRoot, "src", "gen"), box.workspaceRoot), "src/gen");
    assert.equal(normalizeWorkspacePath("../outside", box.workspaceRoot), null);
    assert.equal(normalizeWorkspacePath(box.workspaceRoot, box.workspaceRoot), "");
    assert.equal(pathPrefixMatches("src/gen", "src/gen/a.ts"), true);
    assert.equal(pathPrefixMatches("src/gen", "src/generator/a.ts"), false);
    assert.equal(pathPrefixMatches("src/gen", "src"), false);
    assert.equal(
      matchDenyRule([{ event: "PreToolUse", action: "deny_tool", toolName: "bash" }], "bash", null)?.toolName,
      "bash",
    );
    assert.equal(matchDenyRule([{ event: "PreToolUse", action: "deny_tool", toolName: "bash" }], "read", null), null);
  });

  it("fences session_start via context and preserves exact frozen toolName without a SessionStart rule", () => {
    const box = sandbox();
    const env = install(box, [{ event: "PreToolUse", action: "deny_tool", toolName: "mcp__abcd__screenshot" }]);
    const pi = fakePi();
    const saved = { ...process.env };
    process.env[HOOK_SNAPSHOT_ENV] = env[HOOK_SNAPSHOT_ENV];
    process.env[HOOK_SHA256_ENV] = env[HOOK_SHA256_ENV];
    try {
      managedPiHook(pi);
    } finally {
      for (const key of [HOOK_SNAPSHOT_ENV, HOOK_SHA256_ENV]) delete process.env[key];
      Object.assign(process.env, saved);
    }
    const onSessionStart = pi.handlers.get("session_start");
    const onToolCall = pi.handlers.get("tool_call");
    assert.equal(typeof onSessionStart, "function");
    assert.equal(typeof onToolCall, "function");
    assert.equal(pi.handlers.has("tool_result"), false);
    assert.equal(pi.handlers.has("agent_end"), false);

    onSessionStart({ reason: "resume" }, { sessionManager: { getSessionId: () => "session-ctx-1" } });
    assert.equal(onToolCall({ toolName: "mcp__abcd__screenshot", input: {} })?.block, true);

    const rows = receipts(box);
    assert.equal(rows[0].kind, "ready");
    assert.equal(rows[0].sessionId, "session-ctx-1");
    assert.equal(rows.filter((row) => row.point === "SessionStart").length, 0);
    const pre = rows.filter((row) => row.point === "PreToolUse");
    assert.equal(pre.length, 2);
    assert.equal(pre[0].seq, 1);
    assert.equal(pre[0].toolName, "mcp__abcd__screenshot");
    assert.equal(pre[1].seq, 2);
    assert.equal(pre[1].toolName, "mcp__abcd__screenshot");

    // Reloading a journal that contains a ready line preserves contiguous sequence numbers.
    const reloaded = loadHookHost(env);
    assert.equal(reloaded.ok, true, reloaded.ok ? "" : reloaded.reason);
    assert.equal(reloaded.host.nextSeq, 3);
  });
});
