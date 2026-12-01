//! Compatibility surface; native local IPC semantics live in the shared owner.
pub use loom_local_ipc::{
    LocalIpcAcceptError, LocalIpcClientStream, LocalIpcListener, LocalIpcStream,
};
