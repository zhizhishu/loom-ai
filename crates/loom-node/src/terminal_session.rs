//! Node-owned interactive terminals: one durable transcript per explicit user
//! terminal, independent of the viewer that opened it.
//!
//! Transplanted from DeskFleet (MIT), Copyright (c) 2026 DeskFleet contributors,
//! `apps/daemon/src/terminals.ts` (session table, attach/detach/input/resize/
//! stop and the output drain), `apps/daemon/src/terminal-history.ts`
//! (append-only transcript, private files, bounded read window) and
//! `apps/daemon/src/terminal-protocol.ts` (summary/status shape). See
//! `pty/UPSTREAM.md` and the repository third-party notices.
//!
//! Scope: this table exists **only** for a human-interactive shell. The Agent
//! CLI JSON stdio pipe keeps its own lifetime, framing and bounded transport in
//! `process_pipe`; nothing here can turn an agent run into a TTY, and no request
//! below can name a program, an argument or an environment variable.
//!
//! Invariants:
//!
//! * A working directory is admitted by the node's own workspace authority —
//!   `WorkspaceAuthority::admit` for a prepared Git worktree, else
//!   `admit_directory` for an explicitly authorized ordinary directory, and only
//!   when the worktree lookup said `Unauthorized` — then canonicalized again
//!   inside the authorized root. A missing enroll, an unsupported spelling, a
//!   relative escape or a symlink that leaves the root is refused before any PTY
//!   exists; a terminal is never the way to reach an unlisted directory.
//! * The transcript is append-only bytes (`output.bin`) plus one atomically
//!   published `session.json`, both private files in a private directory. The
//!   committed length (`end`) advances only after the bytes are durable, so a
//!   replay can never publish output that lives only in a process buffer.
//! * One writer owns a transcript (the drain task) and any number of readers may
//!   read it (`Read` reopens the file read-only), each within a 64 KiB window.
//! * A recovered entry that still claims `running` is downgraded to
//!   `interrupted`: a node restart never pretends a dead PTY is alive.
//! * `input`, `resize` and `close` are refused unless the caller is the attached
//!   controller. `detach` never stops the PTY; `close` is the only stop, and it
//!   keeps the transcript for replay.
//!
//! Wire shape: one request document (see [`Request`]) and one reply document
//! (see [`Reply`]) are carried as UTF-8 JSON. [`Sessions::handle_json`] answers a
//! request with the existing `ClientMessage::FsResult`: `request_id` is echoed
//! there, `code` mirrors the reply code, and `data` carries the reply document.
//! No Agent-CLI message, journal or cursor is touched by this path.

use crate::workspace_authority::WorkspaceAuthority;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loom_protocol::ClientMessage;
use loom_protocol::workspace_rpc::RpcErrorCode;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use super::{Terminal, TerminalConfig, TerminalEvent};

/// Largest transcript slice one `Read` may return (DeskFleet
/// `MAX_TERMINAL_HISTORY_READ_BYTES`).
const MAX_READ_BYTES: usize = 64 * 1024;
/// Matches the PTY primitive's own input bound.
const MAX_INPUT_BYTES: usize = 64 * 1024;
/// Base64 of [`MAX_INPUT_BYTES`] never exceeds this, so an oversized frame is
/// refused before it is decoded.
const MAX_ENCODED_INPUT: usize = (MAX_INPUT_BYTES / 3 + 1) * 4;
const MAX_REQUEST_BYTES: usize = 128 * 1024;
const MAX_METADATA_BYTES: u64 = 64 * 1024;
const MAX_ID_LEN: usize = 128;
const MAX_TITLE_CHARS: usize = 120;
const MAX_ERROR_CHARS: usize = 128;
/// DeskFleet bounds a reported shape at 1..=1000 per axis.
const MAX_DIMENSION: u16 = 1000;
/// Retained transcripts; a closed terminal keeps its bytes for replay. Reclaiming
/// a slot (DeskFleet `hangup`) is out of scope for this wave, so the table is
/// bounded here to keep a wire-reachable `open` loop from filling the disk.
const MAX_TERMINALS: usize = 32;
/// Concurrent live PTYs. A stopped terminal does not occupy a live slot.
const MAX_LIVE_TERMINALS: usize = 8;

const ROOT: &str = "terminals";
const OUTPUT: &str = "output.bin";
const METADATA: &str = "session.json";
/// Never published: a create or an explicit removal that did not finish.
const STAGING_PREFIX: &str = ".creating-";
const HUNGUP_PREFIX: &str = ".hungup-";

const CODE_IDENTITY: &str = "terminal_identity";
const CODE_PROTOCOL: &str = "terminal_protocol";
const CODE_SIZE: &str = "terminal_size";
const CODE_TITLE: &str = "terminal_title";
const CODE_CONFLICT: &str = "terminal_identity_conflict";
const CODE_CAPACITY: &str = "terminal_capacity";
const CODE_UNAUTHORIZED: &str = "terminal_unauthorized";
const CODE_DIRECTORY: &str = "terminal_directory";
const CODE_STORAGE: &str = "terminal_storage";
const CODE_SPAWN: &str = "terminal_spawn_failed";
const CODE_NOT_FOUND: &str = "terminal_not_found";
const CODE_NOT_RUNNING: &str = "terminal_not_running";
const CODE_ATTACHED: &str = "terminal_attached";
const CODE_NOT_ATTACHED: &str = "terminal_not_attached";
const CODE_INPUT: &str = "terminal_input";
const CODE_RESIZE: &str = "terminal_resize_failed";
const CODE_READ_RANGE: &str = "terminal_read_range";
const CODE_CLOSED: &str = "terminal_closed";
const CODE_UNAVAILABLE: &str = "terminal_unavailable";
const CODE_STREAM_ENDED: &str = "terminal_event_stream_ended";
const CODE_STREAM_FAILED: &str = "terminal_event_stream_failed";
const CODE_TRANSCRIPT: &str = "terminal_transcript_unavailable";

fn lock<T>(mutex: &StdMutex<T>) -> MutexGuard<'_, T> {
    // A poisoned lock must not turn one failed request into a dead node.
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// DeskFleet `sessionId`: `[A-Za-z0-9_-]{1,128}`. Also the on-disk leaf name, so
/// no separator, dot or traversal form can ever be part of a path here.
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn dimensions(cols: u16, rows: u16) -> Result<(), &'static str> {
    if !(1..=MAX_DIMENSION).contains(&cols) || !(1..=MAX_DIMENSION).contains(&rows) {
        return Err(CODE_SIZE);
    }
    Ok(())
}

/// DeskFleet names a terminal after the caller's title, else after its directory.
fn title(requested: &str, cwd: &Path) -> Result<String, &'static str> {
    let requested = requested.trim();
    let text = if requested.is_empty() {
        cwd.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| cwd.to_string_lossy().into_owned())
    } else {
        requested.to_owned()
    };
    if text.is_empty() || text.chars().any(char::is_control) {
        return Err(CODE_TITLE);
    }
    Ok(text.chars().take(MAX_TITLE_CHARS).collect())
}

fn decode_input(encoded: &str) -> Result<Vec<u8>, &'static str> {
    // UTF-8 transport, opaque bytes: escape sequences and split characters are
    // the caller's business, exactly like DeskFleet's `Buffer` input.
    if encoded.len() > MAX_ENCODED_INPUT {
        return Err(CODE_INPUT);
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| CODE_INPUT)?;
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(CODE_INPUT);
    }
    Ok(bytes)
}

/// `running`, `exited` or `interrupted`; DeskFleet `TerminalSummary.status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Running,
    Exited,
    Interrupted,
}

/// DeskFleet `TerminalSummary`, minus the worktree/ACP fields this wave does not
/// have. `cwd` is the canonical directory the PTY actually runs in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Summary {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

impl Summary {
    /// Recovery validates every field it did not write itself.
    fn validate(&self, id: &str) -> Result<(), &'static str> {
        if self.id != id || !valid_id(&self.id) {
            return Err(CODE_STORAGE);
        }
        if self.title.is_empty()
            || self.title.chars().count() > MAX_TITLE_CHARS
            || self.title.chars().any(char::is_control)
        {
            return Err(CODE_STORAGE);
        }
        if self.cwd.is_empty() || self.cwd.contains('\0') || !Path::new(&self.cwd).is_absolute() {
            return Err(CODE_STORAGE);
        }
        dimensions(self.cols, self.rows).map_err(|_| CODE_STORAGE)?;
        // A workspace id is the authority's own token (it may contain `.`), so it
        // is bounded here rather than re-spelled.
        if self.workspace_id.as_ref().is_some_and(|id| {
            id.is_empty() || id.len() > MAX_ID_LEN || id.chars().any(char::is_control)
        }) {
            return Err(CODE_STORAGE);
        }
        Ok(())
    }
}

/// `session.json` is exactly the summary plus one bounded failure code; the
/// transcript bytes never enter it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    terminal: Summary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// One request document. `terminalId` is unused by `list`; every other op needs
/// a valid one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    pub request_id: String,
    pub terminal_id: String,
    pub op: Op,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Op {
    /// Start the user's default shell in an already authorized directory.
    Open {
        workspace_id: String,
        cwd: String,
        cols: u16,
        rows: u16,
        #[serde(default)]
        title: String,
        controller_id: String,
    },
    Attach {
        controller_id: String,
    },
    Detach {
        controller_id: String,
    },
    Input {
        controller_id: String,
        /// Base64 of the raw bytes; never decoded as text here.
        data: String,
    },
    Resize {
        controller_id: String,
        cols: u16,
        rows: u16,
    },
    /// Stop the PTY and keep the transcript for replay.
    Close {
        controller_id: String,
    },
    Read {
        offset: u64,
        length: u32,
    },
    List,
}

impl Request {
    fn parse(document: &str) -> Result<Self, &'static str> {
        if document.len() > MAX_REQUEST_BYTES {
            return Err(CODE_PROTOCOL);
        }
        let request: Self = serde_json::from_str(document).map_err(|_| CODE_PROTOCOL)?;
        request.validate()?;
        Ok(request)
    }

    fn validate(&self) -> Result<(), &'static str> {
        if !valid_id(&self.request_id) {
            return Err(CODE_PROTOCOL);
        }
        if !matches!(&self.op, Op::List) && !valid_id(&self.terminal_id) {
            return Err(CODE_IDENTITY);
        }
        Ok(())
    }
}

/// One reply document. `code` is empty exactly when the op succeeded.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Reply {
    pub request_id: String,
    #[serde(default)]
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<Summary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub terminals: Vec<Summary>,
    /// Committed transcript length, so a reader can page and know the end.
    #[serde(default)]
    pub end: u64,
    /// Base64 output bytes for `read`; empty otherwise.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub data: String,
}

impl Reply {
    fn refused(request_id: String, code: &'static str) -> Self {
        Self {
            request_id,
            code: code.to_owned(),
            ..Self::default()
        }
    }

    fn session(request_id: String, summary: Summary, end: u64) -> Self {
        Self {
            request_id,
            terminal: Some(summary),
            end,
            ..Self::default()
        }
    }

    fn sessions(request_id: String, terminals: Vec<Summary>) -> Self {
        Self {
            request_id,
            terminals,
            ..Self::default()
        }
    }

    /// The existing `ClientMessage::FsResult` is the reply envelope: the Hub
    /// already correlates it by `request_id`, so no new top-level client frame
    /// and no change to the Agent-CLI match arms are needed.
    fn into_message(self) -> ClientMessage {
        let request_id = self.request_id.clone();
        let code = self.code.clone();
        let (code, data) = match serde_json::to_string(&self) {
            Ok(document) => (code, document),
            Err(_) => (CODE_PROTOCOL.to_owned(), String::new()),
        };
        ClientMessage::FsResult {
            request_id,
            code,
            entries: Vec::new(),
            data,
            truncated: false,
            worktree: String::new(),
            source: String::new(),
            common_dir: String::new(),
            base_sha: String::new(),
            branch: String::new(),
        }
    }
}

/// Terminal state the manager, the viewer and the drain task share. Never held
/// across an `.await`.
struct State {
    summary: Summary,
    error: Option<String>,
    /// Committed transcript bytes: durable, therefore replayable.
    end: u64,
    controller: Option<String>,
    terminal: Option<Arc<Terminal>>,
    /// Set by `close`, shutdown or a transcript failure: the final status must
    /// stay `interrupted` and no later event may overwrite it.
    stopping: bool,
}

impl State {
    fn running(&self) -> bool {
        self.summary.status == Status::Running && self.terminal.is_some() && !self.stopping
    }
}

fn attached_controller(state: &State, controller_id: &str) -> Result<Arc<Terminal>, &'static str> {
    if !state.running() {
        return Err(CODE_NOT_RUNNING);
    }
    if state.controller.as_deref() != Some(controller_id) {
        // An unattached terminal accepts no input either: silence would look
        // like a write that reached the shell.
        return Err(CODE_NOT_ATTACHED);
    }
    state.terminal.clone().ok_or(CODE_NOT_RUNNING)
}

struct Entry {
    directory: PathBuf,
    state: StdMutex<State>,
}

impl Entry {
    fn snapshot(&self) -> (Summary, u64) {
        let state = lock(&self.state);
        (state.summary.clone(), state.end)
    }
}

struct Inner {
    root: PathBuf,
    authority: WorkspaceAuthority,
    entries: StdMutex<BTreeMap<String, Arc<Entry>>>,
    /// Serializes `open` so one terminal id can never be published twice.
    open_gate: AsyncMutex<()>,
    closed: AtomicBool,
}

/// One table per node process; viewers may come and go, terminals do not.
#[derive(Clone)]
pub(crate) struct Sessions {
    inner: Arc<Inner>,
}

impl Sessions {
    /// Open (and recover) the transcript root. A node restart downgrades every
    /// leftover `running` entry to `interrupted` before this returns.
    ///
    /// # Errors
    /// Returns a closed storage code for an unusable root, an unexpected entry,
    /// unreadable metadata or a full table. Never guesses past a bad record.
    pub(crate) fn open(
        data_dir: &Path,
        node_id: &str,
        authority: WorkspaceAuthority,
    ) -> Result<Self, &'static str> {
        if !valid_id(node_id) {
            return Err(CODE_IDENTITY);
        }
        let root = loom_private_storage::prepare_private_directory(&data_dir.join(ROOT))
            .map_err(|_| CODE_STORAGE)?;
        let mut entries = BTreeMap::new();
        for recovered in recover(&root)? {
            let entry = Arc::new(Entry {
                directory: recovered.directory,
                state: StdMutex::new(State {
                    summary: recovered.summary.clone(),
                    error: recovered.error,
                    // A recovered PTY is gone; its transcript still replays.
                    terminal: None,
                    controller: None,
                    stopping: true,
                    end: recovered.end,
                }),
            });
            entries.insert(recovered.summary.id.clone(), entry);
        }
        Ok(Self {
            inner: Arc::new(Inner {
                root,
                authority,
                entries: StdMutex::new(entries),
                open_gate: AsyncMutex::new(()),
                closed: AtomicBool::new(false),
            }),
        })
    }

    /// Answer one request document with the `FsResult` envelope that carries the
    /// reply. The caller only forwards the returned frame on the control lane.
    pub(crate) async fn handle_json(&self, request_id: &str, document: &str) -> ClientMessage {
        let reply = match Request::parse(document) {
            Ok(request) => {
                if request.request_id != request_id {
                    // The envelope identity and the document identity must agree
                    // or a reply could retire another waiter.
                    Reply::refused(request_id.to_owned(), CODE_PROTOCOL)
                } else {
                    self.handle(request).await
                }
            }
            Err(code) => Reply::refused(request_id.to_owned(), code),
        };
        reply.into_message()
    }

    fn entry(&self, terminal_id: &str) -> Option<Arc<Entry>> {
        if !valid_id(terminal_id) {
            return None;
        }
        lock(&self.inner.entries).get(terminal_id).cloned()
    }

    async fn handle(&self, request: Request) -> Reply {
        let request_id = request.request_id.clone();
        let terminal_id = request.terminal_id.clone();
        if self.inner.closed.load(Ordering::Acquire) {
            return Reply::refused(request_id, CODE_CLOSED);
        }
        match request.op {
            Op::List => Reply::sessions(request_id, self.summaries()),
            Op::Read { offset, length } => {
                self.read(request_id, &terminal_id, offset, length).await
            }
            Op::Open {
                workspace_id,
                cwd,
                cols,
                rows,
                title,
                controller_id,
            } => {
                self.open_terminal(
                    request_id,
                    terminal_id,
                    workspace_id,
                    cwd,
                    cols,
                    rows,
                    title,
                    controller_id,
                )
                .await
            }
            Op::Attach { controller_id } => self.attach(request_id, &terminal_id, &controller_id),
            Op::Detach { controller_id } => self.detach(request_id, &terminal_id, &controller_id),
            Op::Input {
                controller_id,
                data,
            } => {
                self.input(request_id, &terminal_id, &controller_id, &data)
                    .await
            }
            Op::Resize {
                controller_id,
                cols,
                rows,
            } => {
                self.resize(request_id, &terminal_id, &controller_id, cols, rows)
                    .await
            }
            Op::Close { controller_id } => {
                self.close(request_id, &terminal_id, &controller_id).await
            }
        }
    }

    fn summaries(&self) -> Vec<Summary> {
        let entries: Vec<Arc<Entry>> = lock(&self.inner.entries).values().cloned().collect();
        entries
            .iter()
            .map(|entry| lock(&entry.state).summary.clone())
            .collect()
    }

    async fn read(&self, request_id: String, terminal_id: &str, offset: u64, length: u32) -> Reply {
        let Ok(length) = usize::try_from(length) else {
            return Reply::refused(request_id, CODE_READ_RANGE);
        };
        let Some(entry) = self.entry(terminal_id) else {
            return Reply::refused(request_id, CODE_NOT_FOUND);
        };
        let (summary, end) = entry.snapshot();
        let directory = entry.directory.clone();
        // Bounded window, checked before the file is touched: a reader can never
        // ask for the whole transcript in one frame.
        if length == 0 || length > MAX_READ_BYTES || offset > end {
            return Reply::refused(request_id, CODE_READ_RANGE);
        }
        let read =
            tokio::task::spawn_blocking(move || read_transcript(&directory, offset, length, end))
                .await;
        match read {
            Ok(Ok(bytes)) => Reply {
                request_id,
                data: STANDARD.encode(bytes),
                terminal: Some(summary),
                end,
                ..Reply::default()
            },
            Ok(Err(code)) => Reply::refused(request_id, code),
            Err(_) => Reply::refused(request_id, CODE_UNAVAILABLE),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn open_terminal(
        &self,
        request_id: String,
        terminal_id: String,
        workspace_id: String,
        cwd: String,
        cols: u16,
        rows: u16,
        requested_title: String,
        controller_id: String,
    ) -> Reply {
        if !valid_id(&controller_id) {
            return Reply::refused(request_id, CODE_IDENTITY);
        }
        if let Err(code) = dimensions(cols, rows) {
            return Reply::refused(request_id, code);
        }
        let _open = self.inner.open_gate.lock().await;
        if let Some(entry) = self.entry(&terminal_id) {
            // DeskFleet returns the existing session for a repeated create. The
            // authorized workspace is part of the identity, so a different one
            // is a conflict rather than a silent reuse.
            let (summary, end) = entry.snapshot();
            if summary.workspace_id.as_deref() != Some(workspace_id.as_str()) {
                return Reply::refused(request_id, CODE_CONFLICT);
            }
            return Reply::session(request_id, summary, end);
        }
        {
            let entries = lock(&self.inner.entries);
            if entries.len() >= MAX_TERMINALS {
                return Reply::refused(request_id, CODE_CAPACITY);
            }
            let live = entries
                .values()
                .filter(|entry| lock(&entry.state).running())
                .count();
            if live >= MAX_LIVE_TERMINALS {
                return Reply::refused(request_id, CODE_CAPACITY);
            }
        }
        // Admission is the authority's own decision; this module never invents
        // one and never accepts a bare path from the wire. A missing Git record
        // (`Unauthorized`) may fall back to an explicitly authorized ordinary
        // directory; every other refusal is final and is never retried through
        // the looser record kind.
        let authority = self.inner.authority.clone();
        let requested = PathBuf::from(&cwd);
        let workspace = workspace_id.clone();
        let admitted =
            tokio::task::spawn_blocking(move || match authority.admit(&workspace, &requested) {
                Ok(prepared) => session_directory(prepared.root(), prepared.working_directory()),
                Err(RpcErrorCode::Unauthorized) => {
                    match authority.admit_directory(&workspace, &requested) {
                        Ok(directory) => {
                            session_directory(directory.root(), directory.working_directory())
                        }
                        Err(code) => {
                            tracing::warn!(
                                code = code.code(),
                                "terminal directory admission refused"
                            );
                            Err(CODE_UNAUTHORIZED)
                        }
                    }
                }
                Err(code) => {
                    tracing::warn!(code = code.code(), "terminal workspace admission refused");
                    Err(CODE_UNAUTHORIZED)
                }
            })
            .await;
        let directory = match admitted {
            Ok(Ok(cwd)) => cwd,
            Ok(Err(code)) => return Reply::refused(request_id, code),
            Err(_) => return Reply::refused(request_id, CODE_UNAVAILABLE),
        };
        let Ok(title) = title(&requested_title, &directory) else {
            return Reply::refused(request_id, CODE_TITLE);
        };
        let summary = Summary {
            id: terminal_id.clone(),
            title,
            cwd: directory.to_string_lossy().into_owned(),
            cols,
            rows,
            status: Status::Running,
            exit_code: None,
            workspace_id: Some(workspace_id),
        };
        // Durable intent first, exactly like DeskFleet: a crash between the
        // publish and the spawn leaves an `interrupted` entry, never a ghost
        // `running` one.
        let root = self.inner.root.clone();
        let published = summary.clone();
        let created = tokio::task::spawn_blocking(move || {
            publish_transcript(&root, &published.id, &published)
        })
        .await;
        let transcript = match created {
            Ok(Ok(path)) => path,
            Ok(Err(code)) => return Reply::refused(request_id, code),
            Err(_) => return Reply::refused(request_id, CODE_UNAVAILABLE),
        };
        let config = TerminalConfig {
            cwd: directory,
            cols,
            rows,
            // The user's own default login shell. Callers cannot choose a
            // program, an argument or an environment override.
            command: None,
            args: Vec::new(),
            env: HashMap::new(),
        };
        let terminal = match Terminal::spawn(config).await {
            Ok(terminal) => Arc::new(terminal),
            Err(error) => {
                tracing::warn!(%error, "terminal spawn failed");
                let _ = fs::remove_dir_all(&transcript);
                return Reply::refused(request_id, CODE_SPAWN);
            }
        };
        let entry = Arc::new(Entry {
            directory: transcript,
            state: StdMutex::new(State {
                summary: summary.clone(),
                error: None,
                end: 0,
                controller: Some(controller_id),
                terminal: Some(Arc::clone(&terminal)),
                stopping: false,
            }),
        });
        lock(&self.inner.entries).insert(terminal_id, Arc::clone(&entry));
        tokio::spawn(drain(entry, terminal));
        Reply::session(request_id, summary, 0)
    }

    fn attach(&self, request_id: String, terminal_id: &str, controller_id: &str) -> Reply {
        if !valid_id(controller_id) {
            return Reply::refused(request_id, CODE_IDENTITY);
        }
        let Some(entry) = self.entry(terminal_id) else {
            return Reply::refused(request_id, CODE_NOT_FOUND);
        };
        let mut state = lock(&entry.state);
        if !state.running() {
            return Reply::refused(request_id, CODE_NOT_RUNNING);
        }
        if let Some(current) = state.controller.as_deref() {
            if current != controller_id {
                return Reply::refused(request_id, CODE_ATTACHED);
            }
        }
        state.controller = Some(controller_id.to_owned());
        Reply::session(request_id, state.summary.clone(), state.end)
    }

    fn detach(&self, request_id: String, terminal_id: &str, controller_id: &str) -> Reply {
        if !valid_id(controller_id) {
            return Reply::refused(request_id, CODE_IDENTITY);
        }
        let Some(entry) = self.entry(terminal_id) else {
            return Reply::refused(request_id, CODE_NOT_FOUND);
        };
        let mut state = lock(&entry.state);
        // A stale detach must not steal the attachment of a newer viewer, and a
        // viewer leaving never stops the PTY.
        if state.controller.as_deref() == Some(controller_id) {
            state.controller = None;
        }
        Reply::session(request_id, state.summary.clone(), state.end)
    }

    async fn input(
        &self,
        request_id: String,
        terminal_id: &str,
        controller_id: &str,
        data: &str,
    ) -> Reply {
        let bytes = match decode_input(data) {
            Ok(bytes) => bytes,
            Err(code) => return Reply::refused(request_id, code),
        };
        let Some(entry) = self.entry(terminal_id) else {
            return Reply::refused(request_id, CODE_NOT_FOUND);
        };
        let terminal = {
            let state = lock(&entry.state);
            match attached_controller(&state, controller_id) {
                Ok(terminal) => terminal,
                Err(code) => return Reply::refused(request_id, code),
            }
        };
        if bytes.is_empty() {
            let (summary, end) = entry.snapshot();
            return Reply::session(request_id, summary, end);
        }
        match terminal.write(bytes).await {
            Ok(()) => {
                let (summary, end) = entry.snapshot();
                Reply::session(request_id, summary, end)
            }
            Err(error) => {
                // A failed write is not proof the bytes reached the shell.
                tracing::warn!(%error, "terminal input failed");
                Reply::refused(request_id, CODE_INPUT)
            }
        }
    }

    async fn resize(
        &self,
        request_id: String,
        terminal_id: &str,
        controller_id: &str,
        cols: u16,
        rows: u16,
    ) -> Reply {
        if let Err(code) = dimensions(cols, rows) {
            return Reply::refused(request_id, code);
        }
        let Some(entry) = self.entry(terminal_id) else {
            return Reply::refused(request_id, CODE_NOT_FOUND);
        };
        let terminal = {
            let state = lock(&entry.state);
            match attached_controller(&state, controller_id) {
                Ok(terminal) => terminal,
                Err(code) => return Reply::refused(request_id, code),
            }
        };
        if let Err(error) = terminal.resize(cols, rows).await {
            tracing::warn!(%error, "terminal resize failed");
            return Reply::refused(request_id, CODE_RESIZE);
        }
        let (summary, error) = {
            let mut state = lock(&entry.state);
            state.summary.cols = cols;
            state.summary.rows = rows;
            (state.summary.clone(), state.error.clone())
        };
        if let Err(code) = write_record(&entry.directory, &summary, error.as_deref()) {
            // The live PTY already has the new shape; the transcript entry keeps
            // the old one instead of pretending it was published.
            tracing::warn!(code, "terminal transcript metadata is unavailable");
        }
        Reply::session(request_id, summary, entry.snapshot().1)
    }

    async fn close(&self, request_id: String, terminal_id: &str, controller_id: &str) -> Reply {
        if !valid_id(controller_id) {
            return Reply::refused(request_id, CODE_IDENTITY);
        }
        let Some(entry) = self.entry(terminal_id) else {
            return Reply::refused(request_id, CODE_NOT_FOUND);
        };
        let (terminal, summary, error, end) = {
            let mut state = lock(&entry.state);
            if let Some(current) = state.controller.as_deref() {
                if current != controller_id {
                    // Never let a bystander kill another viewer's shell.
                    return Reply::refused(request_id, CODE_NOT_ATTACHED);
                }
            }
            let Some(terminal) = state.terminal.clone() else {
                // Already settled: closing twice is not an error and stops
                // nothing else.
                return Reply::session(request_id, state.summary.clone(), state.end);
            };
            if state.summary.status == Status::Running {
                state.summary.status = Status::Interrupted;
            }
            state.stopping = true;
            (
                terminal,
                state.summary.clone(),
                state.error.clone(),
                state.end,
            )
        };
        // Publish `interrupted` before the kill so a crash during the stop can
        // never leave a `running` claim behind.
        if let Err(code) = write_record(&entry.directory, &summary, error.as_deref()) {
            tracing::warn!(code, "terminal transcript metadata is unavailable");
        }
        if let Err(error) = terminal.close().await {
            tracing::warn!(%error, "terminal close failed");
        }
        Reply::session(request_id, summary, end)
    }

    /// Explicit operator stop. The transcript stays on disk for replay.
    pub(crate) fn shutdown(&self) {
        self.inner.closed.store(true, Ordering::Release);
        let entries: Vec<Arc<Entry>> = lock(&self.inner.entries).values().cloned().collect();
        for entry in entries {
            let (summary, error, terminal) = {
                let mut state = lock(&entry.state);
                if state.summary.status == Status::Running {
                    state.summary.status = Status::Interrupted;
                }
                state.stopping = true;
                (
                    state.summary.clone(),
                    state.error.clone(),
                    state.terminal.take(),
                )
            };
            if let Err(code) = write_record(&entry.directory, &summary, error.as_deref()) {
                tracing::warn!(code, "terminal transcript metadata is unavailable");
            }
            if let Some(terminal) = terminal {
                // Non-blocking, like the pipe manager's own Drop: the kill/reap
                // ordering runs on its own thread.
                let _ = terminal.request_close();
            }
        }
    }
}

/// DeskFleet `#drain`: one consumer owns the PTY event stream and appends every
/// slice to the transcript before the next event is considered.
async fn drain(entry: Arc<Entry>, terminal: Arc<Terminal>) {
    loop {
        match terminal.next_event().await {
            Ok(Some(TerminalEvent::Data(bytes))) => {
                if bytes.is_empty() {
                    continue;
                }
                let directory = entry.directory.clone();
                let appended =
                    tokio::task::spawn_blocking(move || append_transcript(&directory, &bytes))
                        .await;
                match appended {
                    Ok(Ok(end)) => {
                        // Output-before-exit ordering: the slice is durable
                        // before its length is published.
                        let mut state = lock(&entry.state);
                        state.end = state.end.max(end);
                    }
                    // A transcript that cannot be written must not keep a live
                    // shell whose output would be silently lost.
                    _ => {
                        settle(&entry, Outcome::Interrupted(CODE_TRANSCRIPT));
                        let _ = terminal.request_close();
                        return;
                    }
                }
            }
            Ok(Some(TerminalEvent::Exit { exit_code })) => {
                settle(&entry, Outcome::Exited(exit_code));
                return;
            }
            Ok(Some(TerminalEvent::Error(_))) | Err(_) => {
                // The backend message can name a path or a command line, so it is
                // logged and never promoted into the transcript.
                tracing::warn!("terminal event stream failed");
                settle(&entry, Outcome::Interrupted(CODE_STREAM_FAILED));
                let _ = terminal.request_close();
                return;
            }
            Ok(None) => {
                settle(&entry, Outcome::Interrupted(CODE_STREAM_ENDED));
                return;
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Outcome {
    Exited(u32),
    Interrupted(&'static str),
}

/// Final state of one terminal. A stop that was explicitly requested keeps the
/// `interrupted` label its `close` already published.
fn settle(entry: &Entry, outcome: Outcome) {
    let (summary, error) = {
        let mut state = lock(&entry.state);
        state.terminal = None;
        if !state.stopping {
            match outcome {
                Outcome::Exited(exit_code) => {
                    state.summary.status = Status::Exited;
                    state.summary.exit_code = Some(exit_code);
                }
                Outcome::Interrupted(code) => {
                    state.summary.status = Status::Interrupted;
                    state.error = Some(code.to_owned());
                }
            }
        }
        (state.summary.clone(), state.error.clone())
    };
    if let Err(code) = write_record(&entry.directory, &summary, error.as_deref()) {
        tracing::warn!(code, "terminal transcript metadata is unavailable");
    }
}

fn directory_of(root: &Path, id: &str) -> PathBuf {
    root.join(id)
}

/// Publish one transcript directory atomically: private staging directory, both
/// files private, then a single rename so a half-created terminal is never
/// listed.
fn publish_transcript(root: &Path, id: &str, summary: &Summary) -> Result<PathBuf, &'static str> {
    let staging = root.join(format!("{STAGING_PREFIX}{}", Uuid::new_v4().simple()));
    loom_private_storage::prepare_private_directory(&staging).map_err(|_| CODE_STORAGE)?;
    let published = directory_of(root, id);
    let result = (|| {
        // 0600 and created-new: `output.bin` can never be a pre-planted file.
        let output = loom_private_storage::create_private_new_file(&staging.join(OUTPUT))
            .map_err(|_| CODE_STORAGE)?;
        output.sync_all().map_err(|_| CODE_STORAGE)?;
        drop(output);
        write_record(&staging, summary, None)?;
        // Windows refuses to rename a directory that still holds an open file,
        // so both handles are closed above.
        fs::rename(&staging, &published).map_err(|_| CODE_STORAGE)?;
        Ok(())
    })();
    if let Err(code) = result {
        let _ = fs::remove_dir_all(&staging);
        return Err(code);
    }
    Ok(published)
}

fn write_record(
    directory: &Path,
    summary: &Summary,
    error: Option<&str>,
) -> Result<(), &'static str> {
    let record = Record {
        terminal: summary.clone(),
        error: error.map(str::to_owned),
    };
    let bytes = serde_json::to_vec(&record).map_err(|_| CODE_STORAGE)?;
    if bytes.len() as u64 > MAX_METADATA_BYTES {
        return Err(CODE_STORAGE);
    }
    loom_private_storage::atomic_write_private_bytes(&directory.join(METADATA), &bytes)
        .map_err(|_| CODE_STORAGE)
}

fn read_record(directory: &Path) -> Result<Record, &'static str> {
    let file = loom_private_storage::open_private_read_file(&directory.join(METADATA))
        .map_err(|_| CODE_STORAGE)?;
    let mut bytes = Vec::new();
    file.take(MAX_METADATA_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| CODE_STORAGE)?;
    if bytes.len() as u64 > MAX_METADATA_BYTES {
        return Err(CODE_STORAGE);
    }
    serde_json::from_slice(&bytes).map_err(|_| CODE_STORAGE)
}

/// The single writer appends and makes the bytes durable before their length is
/// published as [`State::end`].
fn append_transcript(directory: &Path, bytes: &[u8]) -> Result<u64, &'static str> {
    let mut file = loom_private_storage::open_private_append_file(&directory.join(OUTPUT))
        .map_err(|_| CODE_TRANSCRIPT)?;
    file.write_all(bytes).map_err(|_| CODE_TRANSCRIPT)?;
    file.sync_data().map_err(|_| CODE_TRANSCRIPT)?;
    file.metadata()
        .map(|metadata| metadata.len())
        .map_err(|_| CODE_TRANSCRIPT)
}

/// Positional read of bytes that are already durable (`offset + length <= end`).
/// Never extends, never truncates and never creates the file.
fn read_transcript(
    directory: &Path,
    offset: u64,
    length: usize,
    end: u64,
) -> Result<Vec<u8>, &'static str> {
    if length == 0 || length > MAX_READ_BYTES || offset > end {
        return Err(CODE_READ_RANGE);
    }
    let available =
        usize::try_from((end - offset).min(length as u64)).map_err(|_| CODE_READ_RANGE)?;
    let mut file = loom_private_storage::open_private_read_file(&directory.join(OUTPUT))
        .map_err(|_| CODE_TRANSCRIPT)?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| CODE_TRANSCRIPT)?;
    let mut bytes = vec![0u8; available];
    file.read_exact(&mut bytes).map_err(|_| CODE_TRANSCRIPT)?;
    Ok(bytes)
}

struct Recovered {
    summary: Summary,
    error: Option<String>,
    end: u64,
    directory: PathBuf,
}

/// DeskFleet `TerminalHistory.recover` plus `TerminalSessions.init`: unpublished
/// and hung-up directories are swept, every leftover `running` entry is written
/// back as `interrupted`, and anything unexpected fails closed.
fn recover(root: &Path) -> Result<Vec<Recovered>, &'static str> {
    let mut found = Vec::new();
    let reader = fs::read_dir(root).map_err(|_| CODE_STORAGE)?;
    for entry in reader {
        let entry = entry.map_err(|_| CODE_STORAGE)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path).map_err(|_| CODE_STORAGE)?;
        if metadata.file_type().is_symlink() {
            // A planted link could point the transcript anywhere; never follow it.
            return Err(CODE_STORAGE);
        }
        if name.starts_with(STAGING_PREFIX) || name.starts_with(HUNGUP_PREFIX) {
            if metadata.is_dir() {
                let _ = fs::remove_dir_all(&path);
            }
            continue;
        }
        if !valid_id(&name) {
            continue;
        }
        if !metadata.is_dir() {
            return Err(CODE_STORAGE);
        }
        let record = read_record(&path)?;
        record.terminal.validate(&name)?;
        let end = fs::metadata(path.join(OUTPUT))
            .map_err(|_| CODE_STORAGE)?
            .len();
        let mut summary = record.terminal;
        let error = record.error.map(|text| {
            text.chars()
                .filter(|character| !character.is_control())
                .take(MAX_ERROR_CHARS)
                .collect::<String>()
        });
        if summary.status == Status::Running {
            summary.status = Status::Interrupted;
            write_record(&path, &summary, error.as_deref())?;
        }
        if found.len() >= MAX_TERMINALS {
            return Err(CODE_CAPACITY);
        }
        found.push(Recovered {
            summary,
            error,
            end,
            directory: path,
        });
    }
    Ok(found)
}

/// A terminal directory must be a real directory that still canonicalizes inside
/// the authorized root, so neither `..` nor a symlink can leave it.
fn session_directory(root: &Path, cwd: &Path) -> Result<PathBuf, &'static str> {
    let root = fs::canonicalize(root).map_err(|_| CODE_DIRECTORY)?;
    let cwd = fs::canonicalize(cwd).map_err(|_| CODE_DIRECTORY)?;
    if !cwd.is_absolute() || !cwd.starts_with(&root) || !cwd.is_dir() {
        return Err(CODE_DIRECTORY);
    }
    Ok(cwd)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(label: &str) -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("loom-terminal-{label}-{}", Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&path);
        loom_private_storage::prepare_private_directory(&path).expect("fixture root");
        path
    }

    fn summary(id: &str, status: Status) -> Summary {
        Summary {
            id: id.to_owned(),
            title: "shell".to_owned(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
            status,
            exit_code: None,
            workspace_id: Some("workspace-1".to_owned()),
        }
    }

    #[test]
    fn identifiers_and_dimensions_are_bounded() {
        assert!(valid_id("terminal-1_A"));
        let oversized = "a".repeat(MAX_ID_LEN + 1);
        for rejected in ["", "a/b", "../x", "a.b", "\u{fc}", oversized.as_str()] {
            assert!(!valid_id(rejected), "{rejected:?} must be refused");
        }
        assert!(dimensions(1, 1).is_ok());
        assert!(dimensions(1000, 1000).is_ok());
        assert_eq!(dimensions(0, 24), Err(CODE_SIZE));
        assert_eq!(dimensions(80, 0), Err(CODE_SIZE));
        assert_eq!(dimensions(1001, 24), Err(CODE_SIZE));
    }

    #[test]
    fn input_is_opaque_and_capped_before_it_is_decoded() {
        assert_eq!(decode_input("aGk=").unwrap(), b"hi".to_vec());
        assert_eq!(decode_input(""), Ok(Vec::new()));
        assert_eq!(decode_input("not base64!"), Err(CODE_INPUT));
        // A frame wider than the base64 form of 64 KiB is refused unread.
        let oversized = "A".repeat(MAX_ENCODED_INPUT + 4);
        assert_eq!(decode_input(&oversized), Err(CODE_INPUT));
        let too_much = STANDARD.encode(vec![b'x'; MAX_INPUT_BYTES + 1]);
        assert_eq!(decode_input(&too_much), Err(CODE_INPUT));
    }

    #[test]
    fn a_title_falls_back_to_the_directory_and_is_bounded() {
        let directory = Path::new("/work/loom-project");
        assert_eq!(title("", directory), Ok("loom-project".to_owned()));
        assert_eq!(title("  build  ", directory), Ok("build".to_owned()));
        assert_eq!(title("bad\nname", directory), Err(CODE_TITLE));
        let long = title(&"t".repeat(MAX_TITLE_CHARS + 40), directory).unwrap();
        assert_eq!(long.chars().count(), MAX_TITLE_CHARS);
    }

    #[test]
    fn a_request_document_round_trips_and_refuses_unknown_fields() {
        let request = Request {
            request_id: "req-1".into(),
            terminal_id: "tty-1".into(),
            op: Op::Open {
                workspace_id: "workspace-1".into(),
                cwd: "/work".into(),
                cols: 80,
                rows: 24,
                title: String::new(),
                controller_id: "controller-1".into(),
            },
        };
        let document = serde_json::to_string(&request).expect("request serializes");
        let parsed = Request::parse(&document).expect("request parses");
        assert_eq!(parsed.terminal_id, "tty-1");
        // A trailing unknown field must not be silently ignored.
        let widened = document.replace("\"op\"", "\"extra\":1,\"op\"");
        assert_eq!(Request::parse(&widened).err(), Some(CODE_PROTOCOL));
        // A unit variant keeps the tagged shape.
        let list = r#"{"requestId":"req-2","terminalId":"","op":{"kind":"list"}}"#;
        assert!(matches!(
            Request::parse(list).map(|request| request.op),
            Ok(Op::List)
        ));
        // A separator or traversal form is never a terminal id.
        let escape = r#"{"requestId":"req-3","terminalId":"../x","op":{"kind":"list"}}"#;
        assert!(Request::parse(escape).is_ok());
        let escape = r#"{"requestId":"req-3","terminalId":"../x","op":{"kind":"read","offset":0,"length":1}}"#;
        assert_eq!(Request::parse(escape).err(), Some(CODE_IDENTITY));
    }

    #[test]
    fn a_published_transcript_replays_within_the_read_window() {
        let root = root("history");
        let directory = publish_transcript(&root, "tty-1", &summary("tty-1", Status::Running))
            .expect("publish");
        assert_eq!(directory, directory_of(&root, "tty-1"));
        assert_eq!(append_transcript(&directory, b"hello ").unwrap(), 6);
        assert_eq!(append_transcript(&directory, b"world").unwrap(), 11);

        assert_eq!(
            read_transcript(&directory, 0, 11, 11).unwrap(),
            b"hello world".to_vec()
        );
        // A short window reports exactly the bytes it committed.
        assert_eq!(
            read_transcript(&directory, 6, 64, 11).unwrap(),
            b"world".to_vec()
        );
        assert_eq!(
            read_transcript(&directory, 11, 64, 11).unwrap(),
            Vec::<u8>::new()
        );
        // Bounds: no zero-length read, no window above 64 KiB, no read past `end`.
        assert_eq!(read_transcript(&directory, 0, 0, 11), Err(CODE_READ_RANGE));
        assert_eq!(
            read_transcript(&directory, 0, MAX_READ_BYTES + 1, 11),
            Err(CODE_READ_RANGE)
        );
        assert_eq!(read_transcript(&directory, 12, 4, 11), Err(CODE_READ_RANGE));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn transcripts_are_private_files_in_a_private_directory() {
        let root = root("private");
        let directory = publish_transcript(&root, "tty-1", &summary("tty-1", Status::Running))
            .expect("publish");
        let record = read_record(&directory).expect("record");
        assert_eq!(record.terminal.id, "tty-1");
        assert!(record.error.is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| fs::metadata(path).expect("metadata").permissions().mode();
            assert_eq!(
                mode(&directory) & 0o077,
                0,
                "transcript directory is private"
            );
            for name in [OUTPUT, METADATA] {
                let path = directory.join(name);
                assert_eq!(mode(&path) & 0o077, 0, "{name} is private");
            }
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recovery_downgrades_a_running_entry_and_sweeps_staging() {
        let root = root("recover");
        let published = publish_transcript(&root, "tty-1", &summary("tty-1", Status::Running))
            .expect("publish");
        append_transcript(&published, b"tail").expect("append");
        let staging = root.join(format!("{STAGING_PREFIX}unfinished"));
        loom_private_storage::prepare_private_directory(&staging).expect("staging");

        let recovered = recover(&root).expect("recover");
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].summary.status, Status::Interrupted);
        assert_eq!(recovered[0].end, 4);
        // The downgrade is durable, not just in memory.
        let record = read_record(&published).expect("record");
        assert_eq!(record.terminal.status, Status::Interrupted);
        assert!(!staging.exists(), "an unpublished directory is swept");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recovery_refuses_a_planted_link_or_a_foreign_id() {
        let foreign = root("recover-refuse");
        let published = publish_transcript(&foreign, "tty-1", &summary("tty-1", Status::Running))
            .expect("publish");
        // The record must still describe the directory it was found in.
        write_record(&published, &summary("tty-2", Status::Interrupted), None).expect("record");
        assert_eq!(recover(&foreign).err(), Some(CODE_STORAGE));
        let _ = fs::remove_dir_all(&foreign);

        #[cfg(unix)]
        {
            let outside = root("recover-outside");
            let linked = root("recover-link");
            std::os::unix::fs::symlink(&outside, linked.join("tty-9")).expect("symlink");
            assert_eq!(recover(&linked).err(), Some(CODE_STORAGE));
            let _ = fs::remove_dir_all(&linked);
            let _ = fs::remove_dir_all(&outside);
        }
    }

    #[test]
    fn a_terminal_directory_must_stay_inside_the_authorized_root() {
        let authorized = root("contained");
        let outside = root("contained-outside");
        let inside = authorized.join("work");
        fs::create_dir(&inside).expect("inside directory");
        assert_eq!(
            session_directory(&authorized, &inside).unwrap(),
            fs::canonicalize(&inside).unwrap()
        );
        assert_eq!(
            session_directory(&authorized, &authorized).unwrap(),
            fs::canonicalize(&authorized).unwrap()
        );
        // `..` and an absolute outside path are refused.
        assert_eq!(
            session_directory(&authorized, &inside.join("..").join("..")).err(),
            Some(CODE_DIRECTORY)
        );
        assert_eq!(
            session_directory(&authorized, &outside).err(),
            Some(CODE_DIRECTORY)
        );
        // A file is not a working directory.
        fs::write(authorized.join("file"), b"x").expect("file");
        assert_eq!(
            session_directory(&authorized, &authorized.join("file")).err(),
            Some(CODE_DIRECTORY)
        );
        #[cfg(unix)]
        {
            // A symlink that leaves the root resolves outside and is refused even
            // though its own path looks contained.
            std::os::unix::fs::symlink(&outside, authorized.join("escape")).expect("symlink");
            assert_eq!(
                session_directory(&authorized, &authorized.join("escape")).err(),
                Some(CODE_DIRECTORY)
            );
        }
        let _ = fs::remove_dir_all(&authorized);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn an_unattached_or_foreign_controller_is_fenced_out() {
        let state = State {
            summary: summary("tty-1", Status::Running),
            error: None,
            end: 0,
            controller: Some("controller-1".to_owned()),
            // No PTY is needed to prove the fence refuses before any wait.
            terminal: None,
            stopping: false,
        };
        // Without a live PTY nothing is accepted, whatever the controller is.
        assert_eq!(
            attached_controller(&state, "controller-1").err(),
            Some(CODE_NOT_RUNNING)
        );
        let detached = State {
            summary: summary("tty-1", Status::Running),
            error: None,
            end: 0,
            controller: None,
            terminal: None,
            stopping: false,
        };
        assert_eq!(
            attached_controller(&detached, "controller-1").err(),
            Some(CODE_NOT_RUNNING)
        );
        // A settled terminal is not running even with an attachment.
        let settled = State {
            summary: summary("tty-1", Status::Interrupted),
            error: None,
            end: 0,
            controller: Some("controller-1".to_owned()),
            terminal: None,
            stopping: false,
        };
        assert!(!settled.running());
    }

    #[test]
    fn a_reply_reaches_the_existing_fs_envelope() {
        let reply = Reply::session("req-1".to_owned(), summary("tty-1", Status::Running), 11);
        let ClientMessage::FsResult {
            request_id,
            code,
            data,
            truncated,
            ..
        } = reply.into_message()
        else {
            panic!("terminal replies travel in the existing FsResult envelope");
        };
        assert_eq!(request_id, "req-1");
        assert!(code.is_empty());
        assert!(!truncated);
        let decoded: Reply = serde_json::from_str(&data).expect("reply parses");
        assert_eq!(decoded.terminal.expect("summary").id, "tty-1");
        assert_eq!(decoded.end, 11);

        let refused = Reply::refused("req-2".to_owned(), CODE_NOT_FOUND).into_message();
        let ClientMessage::FsResult {
            request_id, code, ..
        } = refused
        else {
            panic!("refusals travel in the same envelope");
        };
        assert_eq!(request_id, "req-2");
        assert_eq!(code, CODE_NOT_FOUND);
    }

    #[test]
    fn a_recovered_summary_is_validated_before_it_is_trusted() {
        let mut record = summary("tty-1", Status::Running);
        assert!(record.validate("tty-1").is_ok());
        // A relative, empty or control-bearing record is not a usable summary.
        record.cwd = "relative".to_owned();
        assert_eq!(record.validate("tty-1").err(), Some(CODE_STORAGE));
        let mut record = summary("tty-1", Status::Running);
        record.title = "a\u{7}b".to_owned();
        assert_eq!(record.validate("tty-1").err(), Some(CODE_STORAGE));
        let mut record = summary("tty-1", Status::Running);
        record.cols = 0;
        assert_eq!(record.validate("tty-1").err(), Some(CODE_STORAGE));
        let record = summary("tty-1", Status::Running);
        assert_eq!(record.validate("tty-2").err(), Some(CODE_STORAGE));
    }

    #[tokio::test]
    async fn a_reopened_table_replays_a_previous_terminal_as_interrupted() {
        let data_dir = root("sessions");
        let entries = data_dir.join(ROOT);
        loom_private_storage::prepare_private_directory(&entries).expect("transcript root");
        let directory = publish_transcript(&entries, "tty-1", &summary("tty-1", Status::Running))
            .expect("publish");
        append_transcript(&directory, b"prompt$ ").expect("append");

        let authority =
            WorkspaceAuthority::open(&data_dir, "node-1".to_owned()).expect("authority");
        let sessions = Sessions::open(&data_dir, "node-1", authority).expect("reopen");
        let listing = sessions.summaries();
        assert_eq!(listing.len(), 1, "the transcript survived the restart");
        assert_eq!(listing[0].id, "tty-1");
        // A restart never pretends the dead PTY is still running.
        assert_eq!(listing[0].status, Status::Interrupted);

        // A viewer that reconnects after the restart still pages the bytes.
        let reply = sessions
            .handle_json(
                "terminal_1",
                r#"{"requestId":"terminal_1","terminalId":"tty-1","op":{"kind":"read","offset":0,"length":64}}"#,
            )
            .await;
        let ClientMessage::FsResult {
            request_id,
            code,
            data,
            ..
        } = reply
        else {
            panic!("terminal replies use the existing FsResult envelope");
        };
        assert_eq!(request_id, "terminal_1");
        assert!(code.is_empty(), "{code}");
        let reply: Reply = serde_json::from_str(&data).expect("reply parses");
        assert_eq!(reply.end, 8);
        assert_eq!(STANDARD.decode(&reply.data).unwrap(), b"prompt$ ".to_vec());

        drop(sessions);
        let _ = fs::remove_dir_all(&data_dir);
    }
}
