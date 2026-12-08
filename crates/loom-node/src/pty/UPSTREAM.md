# DeskFleet native PTY reuse

Source: https://github.com/yet-another-ai/deskfleet.git
Revision of record supplied by the supervisor: `fdc5d02476133b7b29f710f67aef8d7801e24dc5d`.

Directly copied `crates/native/src/terminal.rs`, `terminal/unix.rs`,
`terminal/unix/process.rs`, `terminal/windows.rs`, and `terminal/cursor_query.rs`.
The supervisor placed the five source files in this worktree. Original reference
reads used the main checkout's `reference/deskfleet` (the worktree reference
folder did not contain the checkout). The implementation remains DeskFleet's,
not a new portable-pty lifecycle.

## Minimal adaptations

- Flat module paths and `mod.rs`; removed crate-root `terminal` path assumptions.
  No napi macros were present in these source modules.
- Extracted the original spawn body to `spawn_inline`; the async upstream entry
  remains available for tests. Production `spawn_admitted` requires an explicit
  admitted ProcessSpec, validates its application digest and clears inherited
  environment before applying the admitted environment plus TERM/COLORTERM.
  Windows composite Node-script identities fail closed rather than bypass checks.
- Added process-id/exit observation and nonblocking close request accessors.
  Windows exit polling uses `try_lock`, not a blocking child lock.
- Windows termination wait uses existing `windows-sys` 0.61 constants and raw
  handle instead of the heavy `windows` crate. Kill-before-writer lock and
  WaitForSingleObject ordering are unchanged.
- Original Unix reactor reader/writer, bounded queues, waitid(WNOWAIT) reaper,
  foreground killpg and HUP/KILL escalation, writer synchronization, output drain,
  ConPTY startup cursor reply, and explicit close/Drop ordering are retained.
- Copied upstream tests; unique names use a counter instead of adding rand.

## Explicit interactive terminals (Wave III-2 T6)

Read from the main checkout at `C:/Users/echo/Downloads/claude/loom/reference/deskfleet`
(not present in this worktree's tracked `reference/`), same revision
`fdc5d02476133b7b29f10f67aef8d7801e24dc5d`:

- `apps/daemon/src/terminals.ts` — `TerminalSessions` table, `init()` recovery
  (leftover `running` becomes `interrupted`), `snapshot`/`read`, `claim`/`release`
  owner fence, `input`/`resize`, `#stop` (stop keeps the transcript), `#drain`
  (append before the next event, exit vs. stop labelling).
- `apps/daemon/src/terminal-history.ts` — `TerminalHistory`: staging directory +
  atomic publish, private directory and files, append-then-datasync before the
  committed end advances, `MAX_TERMINAL_HISTORY_READ_BYTES` (64 KiB) read window,
  recovery that sweeps `.creating-*`/`.hungup-*` and validates every record.
- `apps/daemon/src/terminal-protocol.ts` — `TerminalSummary`/status shape and the
  bounded message sizes (`TERMINAL_CHUNK_BYTES`, `MAX_TERMINAL_MESSAGE_BYTES`,
  `TERMINAL_OUTPUT_WINDOW_BYTES`) that set this module's bounds.
- `LICENSE` (MIT, `Copyright (c) 2026 DeskFleet contributors`) — reproduced
  verbatim at the end of this file.

Not a verbatim port: the table lives in
`crates/loom-node/src/terminal_session.rs` and is expressed in LOOM's own
vocabulary (one request document answered on the existing `ClientMessage::FsResult`
envelope, `WorkspaceAuthority` admission, `tokio` tasks instead of promises, no
WebRTC DataChannel, no ACK-per-chunk stream, no ACP/read-only terminal kind, no
worktree hangup cascade, no tmux/OSC-133/battery sampling). The PTY primitive
underneath is the copied `terminal.rs` above, used through its default login
shell entry: an Agent CLI stdio pipe is never converted into a TTY.
  Added admitted-command/environment/identity/close tests. Production manager
  tests cover Unicode input, resize, replay/owner fencing, ACK backpressure and
  cancellation with honest leader/handle receipts.

## Ownership facts and limitations

PTY leader reaping and handle closure are separate durable ledger facts;
`tree_stopped` stays false because this primitive does not prove that every
Unix descendant or Windows Job member is gone. Existing release therefore
refuses a PTY with an unconfirmed tree, and material guards remain retained.
No loom-process-boundary ownership internals were changed.

The admitted application digest is rechecked before spawn, but this adapter
uses the upstream path-based command launch, not NativeProcess's Linux
fd-pinned exec; replacement between inspection and exec is not excluded.
The retained upstream default-shell entry is not used by the production path.
PTY input half-close is refused; EOF control characters must be explicit input.
PTY output combines stdout/stderr and is transported as the stdout stream.

## Verification handoff

No local commands or compilation were run (Win11 shell prohibited).
Cargo.lock was intentionally not modified. Supervisor must run in Colab:

```text
cargo update -w
cargo build --locked -p loom-node -p loom-web
cargo test --locked -p loom-protocol process_pipe
cargo test --locked -p loom-node pty
cargo test --locked -p loom-node process_pipe
```

A Windows-target check is also pending. In particular, portable-pty 0.9 API
compatibility (including env_clear) and Unix nix/filedescriptor/Tokio interfaces
require the real compiler; no cached dependency sources were available locally.
The supervisor will consolidate notices into root THIRD_PARTY_NOTICES.md.

## MIT license (verbatim)

MIT License

Copyright (c) 2026 DeskFleet contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
