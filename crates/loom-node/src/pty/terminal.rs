//! Daemon-owned PTYs. Detaching a transport does not affect the terminal.

use std::collections::HashMap;
#[cfg(windows)]
use std::io::{Read, Write};
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
#[cfg(windows)]
use std::sync::mpsc as sync_mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
#[cfg(any(windows, test))]
use std::time::Duration;

use loom_process_boundary::{ProcessSpec, StdinPolicy};
#[cfg(windows)]
use portable_pty::{Child, MasterPty};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use tokio::runtime::Handle;
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};

const OUTPUT_CHUNK_BYTES: usize = 16 * 1024;
const OUTPUT_QUEUE_CHUNKS: usize = 64;
const MAX_INPUT_BYTES: usize = 64 * 1024;

// The copied modules keep their upstream file names and flat neighbour layout:
// a leaf file module would otherwise look for `terminal/unix.rs`.
#[cfg(unix)]
#[path = "unix.rs"]
mod unix;
#[cfg(unix)]
use unix::Handles;

#[cfg(windows)]
#[path = "windows.rs"]
mod windows;

#[cfg(any(windows, test))]
#[path = "cursor_query.rs"]
mod cursor_query;

#[derive(Debug, thiserror::Error)]
pub enum TerminalError {
    #[error("terminal dimensions must be positive")]
    InvalidSize,
    #[error("terminal cwd is not a directory: {0}")]
    InvalidDirectory(PathBuf),
    #[error("terminal is closed")]
    Closed,
    #[error("terminal input exceeds 64 KiB")]
    InputTooLarge,
    #[error("terminal events already have a consumer")]
    ConcurrentConsumer,
    #[error("terminal {operation}: {message}")]
    Backend {
        operation: &'static str,
        message: String,
    },
}

type Result<T> = std::result::Result<T, TerminalError>;

#[derive(Debug, Clone)]
pub struct TerminalConfig {
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
    /// Omission selects the user's default login shell.
    pub command: Option<String>,
    pub args: Vec<String>,
    /// Overrides are added to the inherited process environment.
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalEvent {
    Data(Vec<u8>),
    Exit { exit_code: u32 },
    Error(String),
}

#[cfg(windows)]
struct Handles {
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    closed: Arc<AtomicBool>,
    /// Captured at spawn so `process_id` never has to take the child mutex.
    pid: Option<u32>,
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn backend(operation: &'static str, error: impl std::fmt::Display) -> TerminalError {
    TerminalError::Backend {
        operation,
        message: error.to_string(),
    }
}

fn size(cols: u16, rows: u16) -> Result<PtySize> {
    if cols == 0 || rows == 0 {
        return Err(TerminalError::InvalidSize);
    }
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}

#[cfg(windows)]
impl Handles {
    fn process_id(&self) -> Option<u32> {
        self.pid
    }

    // Kill before taking the writer lock: a pending write can be blocked on
    // the child reading input, and terminating the child releases that write.
    fn close(&self) -> Result<()> {
        self.closed.store(true, Ordering::Release);
        let mut child = lock(&self.child);
        #[cfg(unix)]
        if child
            .try_wait()
            .map_err(|error| backend("wait", error))?
            .is_none()
        {
            // Interactive shells put the foreground job in a separate group.
            // Hang up that job too, as closing a terminal emulator does.
            if let Some(group) = lock(&self.master)
                .as_ref()
                .and_then(|master| master.process_group_leader())
            {
                let _ = nix::sys::signal::killpg(
                    nix::unistd::Pid::from_raw(group),
                    nix::sys::signal::Signal::SIGHUP,
                );
            }
        }
        let result = match child.try_wait().map_err(|error| backend("wait", error)) {
            Ok(None) => child.kill().map_err(|error| backend("terminate", error)),
            Ok(Some(_)) => Ok(()),
            Err(error) => Err(error),
        };
        // A killed process can wait for PTY output to drain on macOS. Release
        // master handles before wait(), including after a saturated reader.
        lock(&self.writer).take();
        lock(&self.master).take();
        result?;
        #[cfg(windows)]
        windows::wait_for_termination(&**child)?;
        child.wait().map_err(|error| backend("wait", error))?;
        Ok(())
    }
}

/// Keep this object in the daemon's session registry, independently of peers.
pub struct Terminal {
    handles: Arc<Handles>,
    events: AsyncMutex<mpsc::Receiver<TerminalEvent>>,
    shutdown: watch::Sender<bool>,
}

impl Terminal {
    /// Spawn a command or the user's default shell in a PTY.
    /// Default Unix shells are login shells; explicit commands receive argv directly.
    ///
    /// # Errors
    /// Returns an error for an invalid directory or size, or OS spawn failure.
    pub async fn spawn(config: TerminalConfig) -> Result<Self> {
        let mut command = match &config.command {
            Some(program) => {
                let mut command = CommandBuilder::new(program);
                command.args(&config.args);
                command
            }
            None if config.args.is_empty() => CommandBuilder::new_default_prog(),
            None => {
                return Err(backend(
                    "configure",
                    "arguments require an explicit command",
                ));
            }
        };
        for (key, value) in &config.env {
            command.env(key, value);
        }
        Self::spawn_command(config, command).await
    }

    async fn spawn_command(config: TerminalConfig, command: CommandBuilder) -> Result<Self> {
        let runtime = Handle::current();
        tokio::task::spawn_blocking(move || Self::spawn_inline(config, command, &runtime))
            .await
            .map_err(|error| backend("spawn worker", error))?
    }

    /// Open the PTY and start its lifecycle workers on the calling thread.
    ///
    /// This is the synchronous core of [`Terminal::spawn`], so an admitted
    /// caller already inside the runtime never needs `block_on`. It registers
    /// the reactor I/O and both worker sets on `runtime` and returns without
    /// waiting for the child: `openpty` and the child spawn are bounded syscalls.
    fn spawn_inline(
        config: TerminalConfig,
        mut command: CommandBuilder,
        runtime: &Handle,
    ) -> Result<Self> {
        let dimensions = size(config.cols, config.rows)?;
        // portable-pty falls back to HOME for an invalid cwd. Reject it so
        // the reported terminal directory matches the process we launch.
        if !config.cwd.is_absolute() || !config.cwd.is_dir() {
            return Err(TerminalError::InvalidDirectory(config.cwd));
        }
        command.cwd(&config.cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        let pair = native_pty_system()
            .openpty(dimensions)
            .map_err(|error| backend("open PTY", error))?;
        #[cfg(unix)]
        return unix::spawn(pair, command, runtime);
        #[cfg(windows)]
        {
            let (shutdown, cancelled) = watch::channel(false);
            let closed = Arc::new(AtomicBool::new(false));
            let reader = pair
                .master
                .try_clone_reader()
                .map_err(|error| backend("open reader", error))?;
            let writer = pair
                .master
                .take_writer()
                .map_err(|error| backend("open writer", error))?;
            let child = pair
                .slave
                .spawn_command(command)
                .map_err(|error| backend("spawn", error))?;
            drop(pair.slave);

            let pid = child.process_id();
            let handles = Arc::new(Handles {
                master: Mutex::new(Some(pair.master)),
                writer: Mutex::new(Some(writer)),
                child: Mutex::new(child),
                closed,
                pid,
            });
            let (events, receiver) = mpsc::channel(OUTPUT_QUEUE_CHUNKS);
            let terminal = Self {
                handles: Arc::clone(&handles),
                events: AsyncMutex::new(receiver),
                shutdown,
            };
            let (read_done, read_finished) = sync_mpsc::channel();
            let reader_events = events.clone();
            let mut reader_cancelled = cancelled.clone();
            let reader_runtime = runtime.clone();
            let reader_handles = Arc::clone(&handles);
            std::thread::Builder::new()
                .name("deskfleet-pty-read".into())
                .spawn(move || {
                    if let Err(error) = read_output(
                        reader,
                        &reader_events,
                        &mut reader_cancelled,
                        &reader_runtime,
                        #[cfg(windows)]
                        &reader_handles,
                    ) {
                        send_event(
                            &reader_events,
                            TerminalEvent::Error(error.to_string()),
                            &mut reader_cancelled,
                            &reader_runtime,
                        );
                        // read_output has released its FD before kill/wait.
                        let _ = reader_handles.close();
                    }
                    let _ = read_done.send(());
                })
                .map_err(|error| backend("start reader", error))?;
            let wait_runtime = runtime.clone();
            std::thread::Builder::new()
                .name("deskfleet-pty-wait".into())
                .spawn(move || {
                    wait_for_exit(&handles, read_finished, &events, cancelled, &wait_runtime);
                })
                .map_err(|error| backend("start reaper", error))?;
            Ok(terminal)
        }
    }

    /// Spawn one already-admitted explicit command in a PTY.
    ///
    /// Synchronous so a caller that is already inside the Tokio runtime (for
    /// example `PipeManager::open`) never needs `block_on`.
    ///
    /// The child is always the spec's application with the spec's argv. There is
    /// no default login shell on this path: `CommandBuilder::new_default_prog`
    /// is unreachable from here. The CommandBuilder environment is cleared and
    /// then set to exactly the spec environment, so ambient daemon variables are
    /// never inherited; the terminal's own `TERM`/`COLORTERM` values are applied
    /// last by `Terminal::spawn_inline`.
    ///
    /// The application identity is re-inspected before the PTY is opened and the
    /// launch is refused unless it still matches the spec digest. Unlike the
    /// Linux NativeProcess fd-pinned exec, the upstream path-based spawn leaves
    /// a replacement window after inspection. The re-read hashes the whole
    /// executable on the calling thread. A Windows node-script spec hashes
    /// script, package manifest and shim, none of which this path can recompute,
    /// so such a spec fails closed instead of starting an unverified image.
    ///
    /// # Errors
    /// Returns an error outside a Tokio runtime instead of panicking, for a spec
    /// whose stdin policy is not [`StdinPolicy::Piped`], for an identity that no
    /// longer matches, and for any PTY or OS spawn failure.
    pub fn spawn_admitted(spec: &ProcessSpec, cols: u16, rows: u16) -> Result<Self> {
        // The PTY slave supplies the child's stdin, so a `Null` policy would be a
        // contradiction: refuse it instead of silently ignoring it.
        if spec.stdin_policy() != StdinPolicy::Piped {
            return Err(backend(
                "admit",
                "a PTY launch requires the piped stdin policy",
            ));
        }
        let identity = loom_process_boundary::inspect_application_identity(spec.application())
            .map_err(|error| backend("inspect application identity", error))?;
        if identity != spec.application_identity_digest() {
            return Err(backend(
                "verify application identity",
                "the spec identity is not the application digest; node-script and changed images are refused",
            ));
        }
        let runtime = Handle::try_current().map_err(|error| backend("spawn", error))?;
        let mut command = CommandBuilder::new(spec.application());
        command.args(spec.arguments());
        // Inherited daemon variables must never reach an admitted child.
        command.env_clear();
        command.env_remove("SHELL");
        for (key, value) in spec.environment() {
            command.env(key, value);
        }
        let config = TerminalConfig {
            cwd: spec.working_directory().to_path_buf(),
            cols,
            rows,
            command: Some(spec.application().to_string_lossy().into_owned()),
            args: Vec::new(),
            env: HashMap::new(),
        };
        Self::spawn_inline(config, command, &runtime)
    }

    /// The owned child's process id as the platform reported it at spawn.
    pub fn process_id(&self) -> Result<u32> {
        self.handles
            .process_id()
            .ok_or_else(|| backend("process id", "the child reported no process id"))
    }

    /// Non-blocking observation of the owned child's exit.
    ///
    /// `Ok(None)` means no exit has been observed yet; nothing waits here. The
    /// value describes the leader only and must never be read as tree emptiness.
    pub fn try_exit(&self) -> Result<Option<u32>> {
        #[cfg(unix)]
        return self.handles.exit_code();
        #[cfg(windows)]
        {
            // Never block the runtime behind close's kill/wait child lock.
            let mut child = match self.handles.child.try_lock() {
                Ok(child) => child,
                Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => return Ok(None),
            };
            child
                .try_wait()
                .map(|status| status.map(|status| status.exit_code()))
                .map_err(|error| backend("wait", error))
        }
    }

    /// Start the existing termination path on a dedicated thread and return.
    ///
    /// Ordering matches [`Terminal::close`] and [`Drop`]: the shutdown signal is
    /// published first so the reader and the input writer observe cancellation
    /// while `Handles::close` performs the platform kill/reap sequence. A caller
    /// that must keep ordering without awaiting `close` (a manager `Drop`) uses
    /// this. Calling it again after the child is gone is a no-op.
    pub fn request_close(&self) -> Result<()> {
        self.shutdown.send_replace(true);
        if self.handles.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        let handles = Arc::clone(&self.handles);
        std::thread::Builder::new()
            .name("deskfleet-pty-close".into())
            .spawn(move || {
                if let Err(error) = handles.close() {
                    tracing::warn!(%error, "terminal cleanup failed");
                }
            })
            .map_err(|error| backend("start close", error))?;
        Ok(())
    }

    /// Write input bytes without decoding UTF-8 or interpreting escape sequences.
    pub async fn write(&self, data: Vec<u8>) -> Result<()> {
        if data.len() > MAX_INPUT_BYTES {
            return Err(TerminalError::InputTooLarge);
        }
        #[cfg(unix)]
        return self.handles.write(data).await;
        #[cfg(windows)]
        {
            let handles = Arc::clone(&self.handles);
            tokio::task::spawn_blocking(move || {
                let mut writer = lock(&handles.writer);
                if handles.closed.load(Ordering::Acquire) {
                    return Err(TerminalError::Closed);
                }
                let writer = writer.as_mut().ok_or(TerminalError::Closed)?;
                writer
                    .write_all(&data)
                    .map_err(|error| backend("write", error))
            })
            .await
            .map_err(|error| backend("write worker", error))?
        }
    }

    pub async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let dimensions = size(cols, rows)?;
        let handles = Arc::clone(&self.handles);
        tokio::task::spawn_blocking(move || {
            let master = lock(&handles.master);
            if handles.closed.load(Ordering::Acquire) {
                return Err(TerminalError::Closed);
            }
            master
                .as_ref()
                .ok_or(TerminalError::Closed)?
                .resize(dimensions)
                .map_err(|error| backend("resize", error))
        })
        .await
        .map_err(|error| backend("resize worker", error))?
    }

    /// One daemon loop consumes output, including while no client is attached.
    pub async fn next_event(&self) -> Result<Option<TerminalEvent>> {
        let mut events = self
            .events
            .try_lock()
            .map_err(|_| TerminalError::ConcurrentConsumer)?;
        let mut shutdown = self.shutdown.subscribe();
        if *shutdown.borrow() {
            events.close();
            return Ok(events.recv().await);
        }
        Ok(tokio::select! {
            event = events.recv() => event,
            _ = shutdown.changed() => {
                events.close();
                events.recv().await
            }
        })
    }

    /// Explicit termination; peer disconnection must not call this method.
    pub async fn close(&self) -> Result<()> {
        self.shutdown.send_replace(true);
        let handles = Arc::clone(&self.handles);
        tokio::task::spawn_blocking(move || handles.close())
            .await
            .map_err(|error| backend("close worker", error))?
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
        if !self.handles.closed.load(Ordering::Acquire) {
            let handles = Arc::clone(&self.handles);
            // Finalization may run on Node's event loop, where kill/wait must
            // never block. Explicit close remains the normal shutdown path.
            let _ = std::thread::Builder::new()
                .name("deskfleet-pty-close".into())
                .spawn(move || {
                    if let Err(error) = handles.close() {
                        tracing::warn!(%error, "terminal cleanup failed");
                    }
                });
        }
    }
}

#[cfg(windows)]
fn send_event(
    events: &mpsc::Sender<TerminalEvent>,
    event: TerminalEvent,
    cancelled: &mut watch::Receiver<bool>,
    runtime: &Handle,
) -> bool {
    if *cancelled.borrow() {
        return false;
    }
    runtime.block_on(async {
        tokio::select! {
            result = events.send(event) => result.is_ok(),
            _ = cancelled.changed() => false,
        }
    })
}

#[cfg(windows)]
const STARTUP_CURSOR_REPORT: &[u8] = b"\x1b[1;1R";

/// Answer the startup cursor query once it has been read from ConPTY.
#[cfg(windows)]
fn reply_startup_cursor(writer: &Mutex<Option<Box<dyn Write + Send>>>) -> Result<()> {
    let mut writer = lock(writer);
    let writer = writer.as_mut().ok_or(TerminalError::Closed)?;
    writer
        .write_all(STARTUP_CURSOR_REPORT)
        .map_err(|error| backend("cursor report", error))?;
    writer
        .flush()
        .map_err(|error| backend("cursor report", error))?;
    Ok(())
}

#[cfg(windows)]
fn read_output(
    mut reader: Box<dyn Read + Send>,
    events: &mpsc::Sender<TerminalEvent>,
    cancelled: &mut watch::Receiver<bool>,
    runtime: &Handle,
    #[cfg(windows)] handles: &Handles,
) -> Result<()> {
    #[cfg(windows)]
    let mut startup_query = cursor_query::StartupCursorQuery::default();
    let mut buffer = [0_u8; OUTPUT_CHUNK_BYTES];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => {
                #[cfg(windows)]
                {
                    let pending = startup_query.finish();
                    if !pending.is_empty() {
                        send_event(events, TerminalEvent::Data(pending), cancelled, runtime);
                    }
                }
                break;
            }
            Ok(length) => {
                // Reply before queueing output. Queueing can wait on the consumer,
                // and ConPTY will not run the child until the cursor report is written.
                #[cfg(windows)]
                let forward = {
                    let observed = startup_query.observe(&buffer[..length]);
                    if observed.answer {
                        reply_startup_cursor(&handles.writer)?;
                    }
                    observed.forward
                };
                #[cfg(not(windows))]
                let forward = buffer[..length].to_vec();
                if forward.is_empty() {
                    continue;
                }
                if !send_event(events, TerminalEvent::Data(forward), cancelled, runtime) {
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(backend("read", error)),
        }
    }
    Ok(())
}

#[cfg(windows)]
fn wait_for_exit(
    handles: &Handles,
    read_finished: sync_mpsc::Receiver<()>,
    events: &mpsc::Sender<TerminalEvent>,
    mut cancelled: watch::Receiver<bool>,
    runtime: &Handle,
) {
    let status = loop {
        if *cancelled.borrow() {
            return;
        }
        let result = lock(&handles.child).try_wait();
        match result {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(error) => {
                send_event(
                    events,
                    TerminalEvent::Error(backend("wait", error).to_string()),
                    &mut cancelled,
                    runtime,
                );
                return;
            }
        }
    };
    handles.closed.store(true, Ordering::Release);
    #[cfg(windows)]
    {
        // Closing ConPTY terminates its client side and lets the active reader
        // finish draining output even if a child inherited a console handle.
        lock(&handles.writer).take();
        lock(&handles.master).take();
    }
    // Preserve output-before-exit ordering even if the bounded queue is full.
    loop {
        match read_finished.recv_timeout(Duration::from_millis(25)) {
            Ok(()) | Err(sync_mpsc::RecvTimeoutError::Disconnected) => break,
            Err(sync_mpsc::RecvTimeoutError::Timeout) if *cancelled.borrow() => return,
            Err(sync_mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    lock(&handles.writer).take();
    lock(&handles.master).take();
    send_event(
        events,
        TerminalEvent::Exit {
            exit_code: status.exit_code(),
        },
        &mut cancelled,
        runtime,
    );
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
