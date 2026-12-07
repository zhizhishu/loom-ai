# PiBot Shower upstream record (LOOM Wave3B)

This directory vendors PiBot's virtual-screen ("Shower") session manager and its Windows /
Linux backends, plus a minimal, explicitly marked LOOM adapter layer and a JSONL sidecar.
Nothing else from PiBot is vendored: no Host, no Harness, no Center, no Bot runtime and no
Android bridge.

## 1. Source record and how it was obtained

- Project: PiBot (`FireSpoonYZ/PiBot`), MIT.
- Pinned upstream revision named by the Wave3B handoff: `790d566291ad95c94bc42b6463063a9d98eef97b`.
- **Verification status: not locally verified.** The eight supplied files (seven upstream
  sources plus `LICENSE`) were copied into `resources/shower/upstream/` by the dispatching
  supervisor/user, and they are recorded here with that provenance. This change ran no `git`, no
  checksum command and no network access (command execution was not available or permitted for
  this task), so the commit id, the per-file blob ids and the licence checksums below are
  **handoff claims, not locally measured facts**. Re-verify them before publishing this tree:
  `git -C <pibot> cat-file -p 790d566291ad95c94bc42b6463063a9d98eef97b:host-core/<file>` and
  compare with `resources/shower/upstream/<file>`.
- Upstream → local mapping: PiBot `host-core/<name>` → `resources/shower/upstream/<name>` for
  `shower-manager.js`, `shower-windows.js`, `shower-linux.js`, `shower-protocol.js`,
  `shower-protocol.d.ts`, `cua-protocol.js` and `cua-tools.js`; the project `LICENSE` →
  `upstream/LICENSE`. PiBot `host-core/shower-android.js`, `message-protocol.js`, `cua-driver.js`,
  `cua-mcp.js` and `shower-tools.js` were **not** supplied and are not vendored (see §3, §4).
- Licence: the copied `upstream/LICENSE` is the PiBot MIT text ("Copyright (c) 2026 FireSpoonYZ
  and PiBot contributors"); LOOM keeps it verbatim next to the sources. The same PiBot MIT
  notice is already recorded for another reference at `legal/licenses/pibot/LICENSE`, with the
  SHA-256 stated in `THIRD_PARTY_NOTICES.md` §10 — that hash was not recomputed here.

## 2. File inventory

| File | Origin | State |
| --- | --- | --- |
| `upstream/LICENSE` | PiBot | verbatim copy |
| `upstream/shower-manager.js` | PiBot | **patched**: Android import/factory removed (see §6) |
| `upstream/shower-windows.js` | PiBot | no LOOM edit (§6: byte identity unverified) |
| `upstream/shower-linux.js` | PiBot | no LOOM edit (§6: byte identity unverified) |
| `upstream/shower-protocol.js` | PiBot | no LOOM edit (§6: byte identity unverified) |
| `upstream/shower-protocol.d.ts` | PiBot | verbatim copy |
| `upstream/cua-protocol.js` | PiBot | no LOOM edit; imported by the manager only for `normalizeCuaRequest` |
| `upstream/cua-tools.js` | PiBot upstream file **not vendored** | **replaced** by a comment-only exclusion marker (§4) |
| `upstream/message-protocol.js` | LOOM-written shim | stands in for PiBot's Host module (§3) |
| `upstream/cua-driver.js` | LOOM-written shim | fail-closed for the optional CUA path (§4) |
| `upstream/cua-mcp.js` | LOOM-written shim | fail-closed for the optional CUA path (§4) |
| `loom-shower-sidecar.mjs` | LOOM | JSONL adapter over `createShowerManager` (§5) |
| `loom-shower-sidecar.test.mjs` | LOOM | unit tests, mock backend injection (§7) |
| `package.json` | LOOM | `"type": "module"` for this sub-tree |

The Windows and Linux backends are the virtual-screen core: frame capture, input injection,
launch, private-Xvnc environment setup/teardown, the native Windows JSONL client and the 300 s
idle release are upstream code and carry no LOOM edit. **Byte identity with the supplied copies
is not proven by this change**: both files were edited during development and then restored by
hand, and no external comparison (`git diff`, `sha256sum`) was run. Re-verify before publishing.

## 3. `message-protocol.js` compatibility shim

The copied modules import `{ assertId, messageError }` from PiBot's `host-core/message-protocol.js`,
which belongs to the Host layer and is not vendored. Rather than edit five import lines in core
files, `upstream/message-protocol.js` provides exactly those two helpers with the same observable
contract and nothing else:

- `messageError(code, message)` returns an `Error` carrying a stable string `code` (the same shape
  the manager/backends already re-throw and map).
- `assertId(value, label)` refuses empty/non-string/oversized (≤ 512 chars) identifiers with
  control characters or lone surrogates, throwing `INVALID_ARGUMENT`.

Deliberately absent: JSON-RPC ids/envelopes, Host sessions, storage paths, Center links. The
shim performs no I/O and holds no state.

## 4. Optional CUA path: excluded, fail-closed

PiBot's optional CUA surface (the `cua-driver-rs` MCP binary, its tool inventory and the
per-inventory tool registration) is out of scope for Wave3B. It is also the only part of the
copied tree that needs PiBot's Harness (`@earendil-works/pi-durable`, `getHarness`) and
third-party packages (`typebox`, `@earendil-works/pi-mcp`).

- `upstream/cua-tools.js` upstream content was **removed** and replaced with a comment-only
  marker (`export {};`). Had it stayed, the deliverable would have carried Harness registration
  code and unresolvable imports.
- `upstream/cua-driver.js` keeps the two upstream exports (`resolveCuaDriverPath`,
  `loadCuaToolInventory`) and `upstream/cua-mcp.js` keeps `validateCuaRequest` and `CuaMcpClient`;
  every one of them throws `SHOWER_UNSUPPORTED` immediately. No native binary, MCP client,
  process spawn or fallback to the physical desktop is written here.
- Effect: `backend.cua()` fails closed (`shower-manager.js` also reports `SHOWER_UNSUPPORTED`
  for any backend without a `cua` method). The backends do import the two stub modules statically
  (`shower-linux.js` imports `cua-mcp.js`/`cua-driver.js`, `shower-windows.js` imports
  `cua-driver.js`), so those imports must stay resolvable — they are real modules, not dangling
  paths — but the optional CUA methods are never invoked: LOOM's sidecar exposes no `cua` op and
  the manager exposes no CUA tool surface.
- Restoring CUA later is a vendoring change: replace the two shim files with the real upstream
  modules, add the pinned driver binary, and restore a Harness-free tool surface. No other file
  in this directory needs to change.

## 5. Sidecar contract (`loom-shower-sidecar.mjs`)

Process model: one long-lived child process per trusted owner. It runs the upstream manager with
`createShowerManager({ dataRoot, backend })`; a real platform backend is selected by the manager
(Windows native host, or a private Xvnc on Linux).

### Launch configuration (trusted, never wire data)

```
node loom-shower-sidecar.mjs <dataRoot> <tenantId> <deviceId> <botId>
```

All four are required. `tenantId`/`deviceId`/`botId` must match `[A-Za-z0-9._-]{1,128}` so they
are safe as identity components and as a path segment; `dataRoot` must be non-empty and is
resolved to an absolute path. The owner namespace is the **JSON tuple**
`JSON.stringify([tenantId, deviceId, botId])` — never a `:`-joined string, so `["a:b","c","d"]`
cannot collide with `["a","b:c","d"]`. That tuple is the manager actor's `conversationId`, and its
SHA-256 (full 64 hex characters, no truncation) names the state sub-directory below `dataRoot`,
so two owners can never share the manager's `shower-windows/` or `shower-linux/` state. No wire
request can carry, add or override `tenantId`/`deviceId`/`botId`/`sessionId`: unknown request
fields are rejected. `device.deviceId` is the trusted launch argument, i.e. the owner-scoped
device id, which is correct because one sidecar process serves exactly one owner.

### Requests (stdin, one JSON object per line, LF-terminated, ≤ 1 MiB characters)

| `op` | Extra fields | Behaviour |
| --- | --- | --- |
| `prepare` | – | `manager.prepare()` (Windows admin/UAC authorization; no-op on Linux), then a side-effect-free `status`. Never creates a desktop. |
| `info` | – | `manager.ensure()` once (creates or reuses this owner's session), then polls `manager.status()` until `phase: "ready"`; `ensure` is never replayed. |
| `frame` | `maxWidth?`, `maxHeight?` | Requires a ready session; `manager.frame()` with upstream frame limits (defaults 1280×800, ≤ 737 280 base64 bytes). |
| `input` | `input` | Requires a ready session; `manager.input()` with an upstream normalized `ShowerInput` object (click/drag/scroll/key/text). |
| `release` | – | `manager.release()`; success only on a confirmed teardown (§ below), then the local session id is forgotten. |
| `cancel` | – | Aborts the shared cancellation signal immediately, then `manager.cancel()` when a session id is known. Answered at once, never queued behind the work it cancels. |
| `close` | – | `manager.close()`, then the process finishes cleanup and exits. |

### Responses (stdout, one JSON object per line)

- Success: `{"id", "ok": true, "phase", "device"?, "frame"?}`
- Failure: `{"id", "ok": false, "code", "message", "phase"?}` (`phase` only once a session id is
  known). `id` is echoed; `null` marks an unparseable/oversized/unknown request line.

`phase` is always the manager's own session phase (`idle`, `starting`, `authentication-required`,
`ready`, `closed`, `error`, `unavailable`). `ok: true` only means the operation completed: it is
never used to upgrade a non-ready environment to `ready`; `error`/`unavailable` snapshots and a
busy owner are reported as failures instead.

### Ready gate

`info` succeeds only on `ready`. Windows returns `starting`/`authentication-required` from
`ensure` while the native host logs in, so the sidecar polls `manager.status()` every 50 ms under
the operation's own captured `AbortSignal`, with independent deadlines of 15 s (Linux) and 20 s
(Windows); `readyDeadlineMs` exists only as a test override. Exceeding the deadline returns
`virtual_screen_busy`; an `error`/`unavailable`/`closed` snapshot returns `virtual_screen_unavailable`.
`frame`/`input` are refused with `virtual_screen_busy` until `info` has observed `ready`, so no
capture or injection is attempted on a half-started screen.

`release` reports success only for a confirmed teardown: a receipt carrying `forced: true`,
`nativeRelease: "unconfirmed"`, or `released: false` outside phase `closed` is answered with
`virtual_screen_unavailable`. The manager forgets its session record as soon as it returns a
receipt, so the sidecar drops its local id either way and the next `info` creates a fresh
environment (asserted by the tests); a `release` that throws keeps the manager's record, and the
next `info` re-ensures it.

Requests are capped at 1 MiB characters per line. The cap is checked on each newline-terminated
line **before** `JSON.parse`, and on the trailing remainder; either case fails closed (one error
line, then shutdown) so an oversized line is never fully parsed or buffered.

`device` is `{deviceId, platform, bounds: {x: 0, y: 0, width, height}}`, where `deviceId` is the
trusted launch argument, `platform` is the backend's platform and `bounds` is the session's source
dimension (always anchored at 0,0 because the virtual screen is the whole environment).

`frame` is the upstream `ShowerFrame` object **unchanged**: `sessionId`, `frameId`, `capturedAt`,
`width`/`height` (source input pixels), `imageWidth`/`imageHeight` (encoded image pixels),
`mimeType` (`image/png` or `image/jpeg`) and `data` (base64). Nothing is re-encoded, resized or
renamed by the sidecar; UI maps image pixels to source pixels.

Code table (`code` on failure):

| Sidecar code | Upstream source |
| --- | --- |
| `virtual_screen_unavailable` | `SHOWER_UNAVAILABLE`, `SHOWER_SESSION_NOT_FOUND`, `SHOWER_BACKEND_FAILED`, unconfirmed `release`, `unavailable`/`error`/`closed` snapshot |
| `virtual_screen_busy` | `SHOWER_BUSY`, `RUNTIME_BUSY` |
| `virtual_screen_not_ready` | `SHOWER_NOT_READY`, `SHOWER_AUTH_REQUIRED`, `SHOWER_PERMISSION_REQUIRED` |
| `virtual_screen_frame_too_large` | `SHOWER_FRAME_TOO_LARGE` |
| `virtual_screen_unsupported` | `SHOWER_UNSUPPORTED` (includes every CUA call, §4) |
| `cancelled` | `CANCELLED`, `AbortError` |
| `invalid_request` | `INVALID_ARGUMENT`, `SHOWER_SESSION_MISMATCH`, unknown `op`/field, bad JSON |
| `virtual_screen_error` | anything else (e.g. `SHOWER_INPUT_FAILED`, `SHOWER_CAPTURE_*`) |

### Cancellation

One `AbortController` per owner generation is captured into a `const signal` by every operation
and passed to `manager.prepare/ensure/frame/input` and to every `status` poll and inter-poll delay,
so a cancellation reaches whichever step is pending. `cancel` aborts it synchronously, replaces it
with a fresh controller (later requests are unaffected), and additionally calls
`manager.cancel(actor, sessionId)` when a session id is already known — that is what drops
*queued* owner work and aborts in-flight session work. Because the signal is shared, `cancel` also
stops a `prepare`, an `info`/`ensure` and ready polling that have not yet produced a session id
(the manager's `cancel` cannot: it requires a valid session id). No request is ever replayed; each
aborted operation reports `cancelled` under its own id, and the poll delay rejects with
`AbortError` instead of waiting out the deadline. `release` is intentionally not abortable
(upstream ignores the signal so an owned desktop is never leaked).

Consequences worth knowing: after a cancelled `prepare` on Windows the native authorization is
gone, so `prepare` must run again before `info`; after a cancelled `info` the manager may keep the
session id it reserved internally, and the next `info` re-ensures it (Linux re-creates the
environment under that same id) so the sidecar re-learns it from the reply. A `release` that
returns a receipt ends the local id whether or not the receipt was confirmed; a `release` that
throws keeps it, and `info` re-establishes and re-tracks it.

### Shutdown and cleanup

- stdin EOF, `SIGINT`, `SIGTERM` and the `close` op all end in `manager.close()`. Disposal first
  sets the sidecar `closed` and aborts the shared signal **synchronously**, then awaits
  `manager.close()`: a request that arrives while closing is refused, and an in-flight `prepare`
  is aborted, which `manager.close()` alone would miss (its `cancelAll` only drains owner gates).
  The sidecar never calls `process.exit()`, so an in-flight `ensure`/`frame` is never cut short;
  the wait is then bounded by the upstream backend teardown and Node exits by itself.
- What `manager.close()` waits on: cancel of all owner gates → wait for accepted operations →
  backend `close()`. Linux stops only the process groups this backend spawned (SIGTERM, 3 s, then
  SIGKILL) and removes only its own private dirs; the Windows adapter sends stdin EOF to its own
  native host, which releases the child session, and force-kills it only after its 20 s grace.
  These bounds come from upstream and are not shortened here.
- `SIGKILL` cannot be caught: a hard-killed sidecar runs no cleanup, leaving only the upstream
  guardian / process-group teardown of the native host and Xvnc. This is an inherent limit, not a
  claimed guarantee.

### Native prerequisites (no optimistic readiness)

- Windows: `upstream/native/windows/build/shower-windows.exe` is **not** part of this tree. Build
  it from PiBot's `host-core/native/windows` (.NET Framework 4.8 x64, MSTSCLib interop) and either
  place it at that relative path or point the trusted `E_LAUNCHER_SHOWER_WINDOWS_EXE` environment
  variable at an absolute path. If it is missing, `prepare`/`info` fail with
  `virtual_screen_unavailable`; nothing reports `ready`. `prepare` additionally needs the
  interactive UAC authorization the native host performs.
- Linux: the session needs `Xtigervnc`/`Xvnc`, `xfwm4`/`openbox`, `xfdesktop`, `xfce4-panel`,
  `xfce4-terminal`, `xauth`, `dbus-daemon`, `xdotool` and `ffmpeg` already installed (nothing is
  installed automatically). Missing programs surface as `phase: "unavailable"` /
  `virtual_screen_unavailable`.
- CUA: not available at all (§4).
- Known omissions in this wave: the wire has no session id (one owner per process), no create
  dimensions (upstream defaults 1280×800 apply), and no `launch`/`secretInput`/`preview` ops even
  though the backends implement them.

## 6. Local diffs to copied upstream files

`shower-windows.js`, `shower-linux.js`, `shower-protocol.js`, `shower-protocol.d.ts` and
`cua-protocol.js` carry no LOOM edit. **Byte identity with the supplied copies is not proven
here**: `shower-windows.js` and `shower-linux.js` were edited during development (optional CUA
block removal) and restored by hand; no `git diff`, checksum or outside comparison was run in
this change. The reviewable evidence is that every anchor line number matches the pre-edit copy
(windows: import 19, `cuaRequestParam` 241, `cuaDriverPath` 657, `pinnedCuaDriver` 943, `cua`
950, `cua,` 1061; linux: imports 28-29, `CUA_RELEASE_KEYSYMS` 56, `stopCuaDriver` call 786,
`cua: null` 835, `releaseCuaInput` call 1200, `cua,` 1384, 1386 lines). Re-verify with
`git diff` before publishing. `shower-manager.js` carries only the Android surgery plus one
comment line, because the Android bridge is excluded from this vendoring:

1. `shower-manager.js:2-3` — header comment now says "one trusted backend per process (Windows or
   Linux)" instead of naming the Android `nativeBridge`.
2. Removed `import { createAndroidShowerBackend } from './shower-android.js';`.
3. `createShowerManager({ dataRoot, nativeBridge, backend })` → `createShowerManager({ dataRoot, backend })`.
4. Removed the factory line `if (typeof nativeBridge === 'function') return createAndroidShowerBackend({ nativeBridge });`
   from `createPlatformBackend()`; unsupported platforms still throw `SHOWER_UNAVAILABLE`.
5. A comment inside `prepare()` still mentions Android (no Android code path exists).

No Android or Operit source is shipped (`shower-android.js` was neither read, copied nor
adapted), and this record makes no claim about that bridge's licence. No `cua-driver-rs` binary
and no PiBot Host/Harness/Center module is shipped either.

## 7. Tests

`node --test resources/shower/loom-shower-sidecar.test.mjs` (not run in this task: no command
execution was available). Coverage: trusted-owner identity and JSON-tuple namespace, wire-field
rejection, ready-only `info` (device bounds; `ensure` called once and never replayed),
non-ready→ready status polling, ready-deadline failure as `virtual_screen_busy` with
`frame` refused before ready, unchanged upstream frame pass-through, `cancel` before/after a
session id exists and during ready polling, busy/error mapping, input normalization refusal before
the backend, confirmed vs forced/unconfirmed `release`, close disposal plus refusal of later
requests, EOF-awaiting cleanup, oversized **terminated and unterminated** line refusal, and a
source inventory asserting no Harness/Center/Android/CUA-tools imports.
