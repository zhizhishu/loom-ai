//! Shared native runtime entrypoint resolution.
//! Extracted without changing the existing Core discovery semantics or owner tests.
//! Windows npm/pnpm batch shims and the Unix official Codex npm install are resolved
//! as bounded data; no shim, script or package hook is ever executed.
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::{CodexUnixEntrypoint, inspect_codex_npm_entrypoint};
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;
