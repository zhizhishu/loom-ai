//! Node-owned PTY primitive transplanted from DeskFleet (MIT). See `UPSTREAM.md`.
//!
//! The layout is deliberately flat and keeps the upstream file names.
//! `terminal.rs` binds `unix.rs`, `windows.rs`, `cursor_query.rs` and `tests.rs`
//! with `#[path]`, so every copied module stays byte-comparable with upstream
//! and the Unix child module keeps its own `unix/process.rs` layout.

// The retained upstream surface (`Terminal::spawn` and its default-login-shell
// path, the Windows-only workers on a Unix build, and the test-only accessors)
// is kept for provenance and for the platform that is not being compiled right
// now; nothing in loom-node calls all of it yet. Remove this allow once the lead
// finishes the `PipeManager::open` integration.
#![allow(dead_code)]

mod terminal;

// Explicit user terminals: a durable, replayable transcript per interactive
// shell. `terminal.rs` above is the PTY primitive; this table is the session
// registry that survives a viewer detaching. Registered with `#[path]` from here
// so the copied upstream files and `lib.rs` stay byte-identical.
#[path = "../terminal_session.rs"]
pub(crate) mod terminal_session;

#[allow(unused_imports)]
pub use terminal::{Terminal, TerminalConfig, TerminalError, TerminalEvent};
