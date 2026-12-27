//! Optional virtual screen (`Shower`) for one trusted owner: transport only.
//!
//! The screen belongs to the Shower sidecar; this module is the JSONL transport
//! between the node's authenticated channel and that one sidecar, and it
//! implements no virtual screen of its own.
//!
//! * **Trusted configuration only** — Node binary, sidecar script, data root and
//!   the `(tenant, device, bot)` owner all come from the operator's environment
//!   (`LOOM_SHOWER_*`, all six required). No request, model output or connection
//!   can name a program, a path, an identity or a namespace, and the sidecar is
//!   spawned by absolute path, never through a shell.
//! * **Epoch fencing** — every operation carries the socket generation that
//!   admitted it and re-checks it after taking the operation gate, before a
//!   process exists and on every poll. A moved epoch returns `Cancelled` and the
//!   operation writes its single `cancel` from its own thread, so the session
//!   loop never blocks on a pipe.
//! * **Bounded reading and writes** — replies arrive on a bounded channel read
//!   from one capped line per reply; a longer line, a non-JSON line, EOF or a
//!   reader outrun retires the sidecar. One request is in flight at a time and a
//!   request line is bounded (a ≤ 2 048-codepoint text and small integers), so a
//!   write is well under a pipe's capacity; a sidecar that stops draining stdin
//!   altogether can only stall that single operation.
//! * **Bounded cleanup** — a timeout, an exit or a fence cancels, waits a bounded
//!   grace window, then closes, kills and reaps the child. A forced kill cannot
//!   reach descendants the sidecar started itself.
//! * **One budget, anchored at admission** — a virtual operation is bounded by a
//!   single deadline the caller anchors before its own queue, and every phase is
//!   clamped to what is left of it. Nothing this node does may outlive the answer
//!   it already owes: once the budget is spent the operation refuses instead of
//!   writing, spawning or waiting, and the cancel, close, kill and reap happen
//!   inside the same budget rather than after it.
//! * **No optimistic success** — `info`, `frame` and `input` succeed only on
//!   `phase:"ready"`; a sidecar that is still provisioning is reported as
//!   `virtual_screen_busy` instead of a fabricated result. `prepare` settles as
//!   `idle` (Linux) or `ready` (Windows) and `release` has no phase. A frame is
//!   checked for MIME, size and signature before it is reported.
//!
//! Sidecar contract spoken here (JSONL, one object per line; the sidecar worker
//! owns the implementation):
//!
//! * argv: `dataRoot tenantId deviceId botId`, stdin/stdout JSONL, stderr null.
//! * request: `{id, op:"prepare"|"info"|"frame"|"input"|"release"|"cancel"|"close"}`
//!   with flat `maxWidth`/`maxHeight` on `frame` and `input:<normalized Shower
//!   input>`. `cancel` is exactly `{id, op}`: it addresses the one operation the
//!   sidecar is running, and the adapter rejects unknown fields.
//! * reply: `{id, ok:true, phase:"ready"|"idle", device?, frame?}` or
//!   `{id, ok:false, code:"virtual_screen_unavailable"|"virtual_screen_busy"|"cancelled"}`.
//!   `info` is also the readiness probe: the sidecar worker provisions there, so
//!   a non-`ready` answer is `virtual_screen_busy`, never success.
//! * reply `frame`: `width`/`height` are the source screen (device geometry),
//!   `imageWidth`/`imageHeight` the encoded image (frame header), `mimeType`
//!   `image/jpeg` or `image/png`, `data` padded base64, `capturedAt` milliseconds
//!   (a non-numeric value falls back to the node's own clock).

use base64::{Engine as _, engine::general_purpose::STANDARD};
use loom_protocol::computer::{
    ComputerActionV1, ComputerBoundsV1, ComputerButtonV1, ComputerCodeV1, ComputerDeviceV1,
    ComputerFrameHeaderV1, ComputerInputV1, ComputerMimeTypeV1, ComputerOpV1, ComputerReplyV1,
    ComputerRequestV1, MAX_CHUNK_BYTES, MAX_DIMENSION, MAX_FRAME_BYTES, chunk_count,
    known_platform,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const ENV_NODE: &str = "LOOM_SHOWER_NODE";
const ENV_SIDECAR: &str = "LOOM_SHOWER_SIDECAR";
const ENV_DATA_ROOT: &str = "LOOM_SHOWER_DATA_ROOT";
const ENV_TENANT_ID: &str = "LOOM_SHOWER_TENANT_ID";
const ENV_DEVICE_ID: &str = "LOOM_SHOWER_DEVICE_ID";
const ENV_BOT_ID: &str = "LOOM_SHOWER_BOT_ID";

/// Linux prepares its virtual display quickly; Windows may have to provision a
/// session that needs operator authorization first.
const LINUX_PREPARE: Duration = Duration::from_secs(15);
const WINDOWS_PREPARE: Duration = Duration::from_secs(300);
/// One capture, input or release.
const OP_BUDGET: Duration = Duration::from_secs(30);
/// Seconds a sidecar gets to settle `info` after `prepare` on Windows, and the
/// separate READY deadline. Linux proves the device within [`LINUX_PREPARE`].
const READY_DEADLINE: Duration = Duration::from_secs(20);
/// Window for the sidecar to confirm an explicit `cancel`.
const CANCEL_GRACE: Duration = Duration::from_secs(2);
/// Window for a clean exit after `close` before the process is killed. Upstream
/// stops its Linux children with a 3 s grace each and its Windows host with 20 s.
const CLOSE_WAIT: Duration = Duration::from_secs(25);
/// How often a pending operation re-checks its epoch, its deadline and its exit.
const OP_POLL: Duration = Duration::from_millis(5);
/// The whole virtual operation: prepare, the one action, and the cancel, close,
/// kill and reap that a spent budget makes necessary. Measured from the instant
/// this node admits the request, before its own queue.
///
/// This is the number the Host's budgets are coordinated with. The physical
/// helper is bounded by 5 s per call, so the virtual screen may not be slower
/// than the device it stands in for, and the Host's own 14 s blocking section and
/// 7 s input gate keep their room around this call instead of being outlived by
/// it.
const CALL_TOTAL: Duration = Duration::from_secs(5);
/// Held back from device work so the cancel, close, kill and reap of an expired
/// budget happens inside the operation's budget instead of after it. An OS reap
/// is not perfectly boundable from here; that is the one residual.
const CLEANUP_RESERVE: Duration = Duration::from_secs(1);
/// One reply line, bounded before it is buffered. The largest legal frame is
/// 737_280 base64 bytes upstream, so this leaves room without being unbounded.
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
/// Replies buffered before the reader gives up on the sidecar. One operation is
/// in flight at a time, so anything beyond this is a sidecar that is not
/// answering the protocol.
const MAX_PENDING_REPLIES: usize = 8;
/// Longest trusted identity value, counted in bytes.
const MAX_IDENTITY_BYTES: usize = 128;
/// Upstream `normalizeShowerInput` wheel bound, in notches.
const MAX_SHOWER_WHEEL: i32 = 20;
/// Upstream `normalizeShowerInput` text bound, in characters.
const MAX_SHOWER_TEXT: usize = 1000;

/// One closed operation's budget. Injectable so tests prove which wait ends
/// which phase without sleeping through a real prepare.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Budgets {
    /// `prepare` on a fresh sidecar: provisioning may be slow on Windows.
    pub(crate) prepare: Duration,
    /// `info` proving the device after `prepare`, and the separate READY
    /// deadline. Deliberately not the prepare budget.
    pub(crate) ensure: Duration,
    pub(crate) op: Duration,
    pub(crate) cancel_grace: Duration,
    /// The whole operation, from admission. This is the one budget a caller hands
    /// over, and every phase above is clamped to what is left of it, so a
    /// platform's long provisioning window can never turn into work a caller has
    /// already stopped waiting for.
    pub(crate) total: Duration,
}

impl Budgets {
    pub(crate) fn for_platform(platform: &str) -> Self {
        let windows = loom_protocol::computer::is_windows_platform(platform);
        Self {
            prepare: if windows {
                WINDOWS_PREPARE
            } else {
                LINUX_PREPARE
            },
            ensure: if windows {
                READY_DEADLINE
            } else {
                LINUX_PREPARE
            },
            op: OP_BUDGET,
            cancel_grace: CANCEL_GRACE,
            total: CALL_TOTAL,
        }
    }
}

/// One admitted operation's single deadline.
///
/// Every wait in this module is clamped to it. The two instants are what keeps an
/// expired operation from earning more work: device work ends at `work`, and the
/// cancel, close, kill and reap that a spent budget makes necessary end at
/// `total`, so cleanup is paid for by the operation itself and never by the
/// caller that already stopped waiting.
#[derive(Clone, Copy, Debug)]
struct Call {
    work: Instant,
    total: Instant,
}

impl Call {
    /// A whole operation that ends `total` from now. Only a test uses this:
    /// production always anchors [`Call::at`] at admission.
    #[cfg(test)]
    fn new(total: Duration) -> Self {
        Self::at(Instant::now() + total)
    }

    /// A whole operation whose budget runs out at `total`.
    fn at(total: Instant) -> Self {
        let now = Instant::now();
        let remaining = total.saturating_duration_since(now);
        Self {
            // A budget shorter than the reserve has no reserve at all: only
            // hold back the reserve when the budget is strictly longer than it,
            // so a short call never starts with its work deadline in the past.
            work: if remaining > CLEANUP_RESERVE {
                total.checked_sub(CLEANUP_RESERVE).unwrap_or(total)
            } else {
                total
            },
            total,
        }
    }

    /// What one device-facing phase may actually use. A spent window is
    /// `Timeout` rather than a zero-length wait, so the refusal happens before a
    /// request is written or a sidecar is started.
    fn fit(&self, budget: Duration) -> Result<Duration, ComputerCodeV1> {
        let now = Instant::now();
        if now >= self.work {
            return Err(ComputerCodeV1::Timeout);
        }
        Ok(budget.min(self.work.saturating_duration_since(now)))
    }

    /// What is left for cleanup: never a fixed floor after the deadline.
    fn cleanup(&self) -> Duration {
        self.total.saturating_duration_since(Instant::now())
    }

    /// True once no device work may start or continue.
    fn spent(&self) -> bool {
        Instant::now() >= self.work
    }

    /// Pair this operation's deadline with the epoch fence that admitted it.
    fn admit(self, cancel: &AtomicU64, epoch: u64) -> Admission<'_> {
        Admission {
            cancel,
            epoch,
            call: self,
        }
    }
}

/// One admitted operation: the epoch fence it was admitted under and the single
/// deadline shared by every phase.
#[derive(Clone, Copy)]
struct Admission<'a> {
    cancel: &'a AtomicU64,
    epoch: u64,
    call: Call,
}

/// The trusted owner of one sidecar. Every field comes from the operator's
/// environment; nothing here can be named by a request or by a model.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Owner {
    tenant_id: String,
    device_id: String,
    bot_id: String,
}

impl Owner {
    fn new(tenant_id: &str, device_id: &str, bot_id: &str) -> Option<Self> {
        Some(Self {
            tenant_id: identity(tenant_id)?.to_owned(),
            device_id: identity(device_id)?.to_owned(),
            bot_id: identity(bot_id)?.to_owned(),
        })
    }

    /// Domain-separated digest of the whole tuple. A digest of a JSON array is
    /// unambiguous, where `tenant|device|bot` concatenation would let
    /// `("a","bc")` and `("ab","c")` share one namespace.
    fn namespace(&self, data_root: &std::path::Path) -> String {
        let scope = serde_json::to_vec(&(
            data_root.to_string_lossy(),
            &self.tenant_id,
            &self.device_id,
            &self.bot_id,
        ))
        .unwrap_or_default();
        let mut hash = Sha256::new();
        hash.update(b"loom-shower-owner-v1\0");
        hash.update(scope);
        format!("{:x}", hash.finalize())
    }
}

/// Trusted identity values: ASCII alphanumeric plus `.`, `_` and `-`, 1..=128
/// bytes. The adapter rejects anything else, so this refuses it first.
fn identity(value: &str) -> Option<&str> {
    let allowed = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-');
    (!value.is_empty() && value.len() <= MAX_IDENTITY_BYTES && value.bytes().all(allowed))
        .then_some(value)
}

/// Absolute interpreter, absolute sidecar script and the trusted owner.
#[derive(Clone, Debug)]
struct ShowerLaunch {
    node: PathBuf,
    sidecar: PathBuf,
    data_root: PathBuf,
    owner: Owner,
}

impl ShowerLaunch {
    /// Every value is required. A relative path is never resolved against this
    /// process's working directory and a missing one disables the provider.
    fn from_env() -> Option<Self> {
        let owner = Owner::new(
            &std::env::var(ENV_TENANT_ID).ok()?,
            &std::env::var(ENV_DEVICE_ID).ok()?,
            &std::env::var(ENV_BOT_ID).ok()?,
        )?;
        Some(Self {
            node: trusted_path(std::env::var_os(ENV_NODE)?, true)?,
            sidecar: trusted_path(std::env::var_os(ENV_SIDECAR)?, true)?,
            data_root: trusted_path(std::env::var_os(ENV_DATA_ROOT)?, false)?,
            owner,
        })
    }

    /// The sidecar worker's argv: the four trusted values, in contract order.
    fn argv(&self) -> Vec<&std::ffi::OsStr> {
        vec![
            self.sidecar.as_os_str(),
            self.data_root.as_os_str(),
            std::ffi::OsStr::new(self.owner.tenant_id.as_str()),
            std::ffi::OsStr::new(self.owner.device_id.as_str()),
            std::ffi::OsStr::new(self.owner.bot_id.as_str()),
        ]
    }

    fn namespace(&self) -> String {
        self.owner.namespace(&self.data_root)
    }
}

fn trusted_path(value: OsString, file: bool) -> Option<PathBuf> {
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return None;
    }
    let exists = if file { path.is_file() } else { path.is_dir() };
    exists.then_some(path)
}

/// One sidecar transport. Production is a child process; tests inject a
/// scripted in-memory link, so budgets, fencing and cleanup are provable without
/// executing anything.
pub(crate) trait Transport: Send + Sync + 'static {
    /// Write exactly one JSONL request line. The line is bounded (a request id
    /// plus one closed operation's small integers and at most 2 048 text
    /// codepoints), well under a pipe's capacity, and only one operation is in
    /// flight at a time.
    fn write(&self, line: String) -> Result<(), ComputerCodeV1>;
    /// Wait at most `wait` for one reply line.
    fn next(&self, wait: Duration) -> Option<Value>;
    /// True once this sidecar can never answer again.
    fn exited(&self) -> bool;
    /// Explicit close, then bounded kill and reap. Idempotent.
    fn shutdown(&self);
    /// The same close, bounded by what is left of an operation's own budget: a
    /// caller that already stopped waiting is not kept behind a close it cannot
    /// see, and a spent budget kills and reaps at once instead of waiting out a
    /// fixed floor. Links that own no process keep their plain close.
    fn shutdown_within(&self, _window: Option<Duration>) {
        self.shutdown();
    }
}

type Factory =
    Box<dyn Fn(&ShowerLaunch) -> Result<Arc<dyn Transport>, ComputerCodeV1> + Send + Sync>;

/// What a successful reply has to prove before it is reported as a success.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Settle {
    /// `prepare`: Linux settles as `idle`, Windows may settle as `ready`.
    Prepared,
    /// `info` / `frame` / `input`: the environment must be proven ready. The
    /// sidecar worker provisions inside `info`, so a settled `phase` is the only
    /// proof this node accepts.
    Ready,
    /// `release`: a closed answer carries no phase.
    Closed,
}

/// Optional virtual screen for exactly one trusted owner.
pub(crate) struct ShowerProvider {
    launch: ShowerLaunch,
    budgets: Budgets,
    factory: Factory,
    /// Serializes spawn and close: one owner, one sidecar, one reaper.
    lifecycle: StdMutex<()>,
    worker: StdMutex<Option<Arc<dyn Transport>>>,
    /// One JSONL request in flight, so a reply can never be attributed to the
    /// wrong operation and the pipe never holds more than one request.
    op: StdMutex<()>,
    /// Last device the sidecar proved, so a reconnecting client need not pay a
    /// second `info` for the same prepared process.
    device: StdMutex<Option<ComputerDeviceV1>>,
    ids: AtomicU64,
}

impl ShowerProvider {
    /// Trusted operator configuration from the environment, or nothing at all.
    /// A half-configured operator is disabled, never guessed at.
    pub(crate) fn open_from_env() -> Option<Arc<ShowerProvider>> {
        let configured = [
            ENV_NODE,
            ENV_SIDECAR,
            ENV_DATA_ROOT,
            ENV_TENANT_ID,
            ENV_DEVICE_ID,
            ENV_BOT_ID,
        ]
        .iter()
        .any(|name| std::env::var_os(name).is_some());
        if !configured {
            return None;
        }
        let Some(launch) = ShowerLaunch::from_env() else {
            eprintln!(
                "loom-node: virtual screen disabled; {ENV_NODE}, {ENV_SIDECAR} and {ENV_DATA_ROOT} must be absolute trusted paths and {ENV_TENANT_ID}, {ENV_DEVICE_ID} and {ENV_BOT_ID} must all be set"
            );
            return None;
        };
        eprintln!(
            "loom-node: virtual screen configured (owner namespace {})",
            launch.namespace()
        );
        Some(Self::build(
            launch,
            Box::new(
                |launch: &ShowerLaunch| -> Result<Arc<dyn Transport>, ComputerCodeV1> {
                    Ok(ProcessLink::spawn(launch)?)
                },
            ),
            Budgets::for_platform(std::env::consts::OS),
        ))
    }

    fn build(launch: ShowerLaunch, factory: Factory, budgets: Budgets) -> Arc<Self> {
        Arc::new(Self {
            launch,
            budgets,
            factory,
            lifecycle: StdMutex::new(()),
            worker: StdMutex::new(None),
            op: StdMutex::new(()),
            device: StdMutex::new(None),
            ids: AtomicU64::new(0),
        })
    }

    /// One closed virtual request: the reply plus, for a capture, the id, header
    /// and bytes the caller must chunk onto the wire.
    #[allow(clippy::type_complexity)]
    pub(crate) fn execute(
        &self,
        cancel: &AtomicU64,
        epoch: u64,
        request: &ComputerRequestV1,
        admitted: Instant,
    ) -> (
        ComputerReplyV1,
        Option<(String, ComputerFrameHeaderV1, Vec<u8>)>,
    ) {
        self.run(cancel, epoch, request, Call::at(admitted))
    }

    /// The instant a caller must anchor at admission, before any queue this node
    /// owns, so waiting for that queue is charged to the operation instead of
    /// hiding outside its budget.
    pub(crate) fn admission_deadline(&self) -> Instant {
        Instant::now() + self.budgets.total
    }

    #[allow(clippy::type_complexity)]
    fn run(
        &self,
        cancel: &AtomicU64,
        epoch: u64,
        request: &ComputerRequestV1,
        call: Call,
    ) -> (
        ComputerReplyV1,
        Option<(String, ComputerFrameHeaderV1, Vec<u8>)>,
    ) {
        let request_id = request.request_id.clone();
        match &request.op {
            ComputerOpV1::Info {} => match self.info(cancel, epoch, call) {
                Ok(device) => {
                    let mut reply = ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok);
                    reply.device = Some(device);
                    (reply, None)
                }
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
            ComputerOpV1::Frame {
                max_width,
                max_height,
            } => match self.frame(cancel, epoch, *max_width, *max_height, call) {
                Ok((device, header, bytes)) => {
                    let mut reply = ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok);
                    reply.device = Some(device);
                    reply.frame = Some(header);
                    (reply, Some((request_id, header, bytes)))
                }
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
            ComputerOpV1::Input { input } => match self.apply_input(cancel, epoch, input, call) {
                Ok(()) => (
                    ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok),
                    None,
                ),
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
            ComputerOpV1::Release {} => match self.release(cancel, epoch, call) {
                Ok(()) => (
                    ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok),
                    None,
                ),
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
        }
    }

    fn info(
        &self,
        cancel: &AtomicU64,
        epoch: u64,
        call: Call,
    ) -> Result<ComputerDeviceV1, ComputerCodeV1> {
        let _gate = self
            .op
            .lock()
            .map_err(|_| ComputerCodeV1::VirtualScreenUnavailable)?;
        // Fenced again now that the gate is held.
        if cancel.load(Ordering::SeqCst) != epoch {
            return Err(ComputerCodeV1::Cancelled);
        }
        let admission = call.admit(cancel, epoch);
        let (link, prepared) = self.worker(admission)?;
        if prepared {
            // The `info` that just proved this fresh sidecar *is* this
            // operation's answer: no second probe is sent, and the device is
            // never reported twice for one preparation.
            if let Some(device) = self.device.lock().ok().and_then(|device| device.clone()) {
                return Ok(device);
            }
        }
        // A repeat probe is bounded by what is left of the caller's own budget.
        let budget = admission.call.fit(self.budgets.ensure)?;
        let reply = self.exchange(&*link, admission, budget, "info", Map::new(), Settle::Ready)?;
        let device = device_from(&reply)?;
        if let Ok(mut cached) = self.device.lock() {
            *cached = Some(device.clone());
        }
        Ok(device)
    }

    fn frame(
        &self,
        cancel: &AtomicU64,
        epoch: u64,
        max_width: u32,
        max_height: u32,
        call: Call,
    ) -> Result<(ComputerDeviceV1, ComputerFrameHeaderV1, Vec<u8>), ComputerCodeV1> {
        // Flat limits: the adapter's frame request has no nested object.
        let mut extra = Map::new();
        extra.insert("maxWidth".to_owned(), json!(max_width));
        extra.insert("maxHeight".to_owned(), json!(max_height));
        let reply = self.call(
            call.admit(cancel, epoch),
            self.budgets.op,
            "frame",
            extra,
            Settle::Ready,
        )?;
        let body = reply.get("frame").ok_or(ComputerCodeV1::CaptureFailed)?;
        let (mime, bytes) = frame_bytes(body)?;
        // The encoded size is the frame; the source size stays the device's.
        let width = dimension(body, "imageWidth").ok_or(ComputerCodeV1::CaptureFailed)?;
        let height = dimension(body, "imageHeight").ok_or(ComputerCodeV1::CaptureFailed)?;
        let scale_millis = match dimension(body, "width") {
            // A physical helper's scale is encoded/source: a 1280 wide screen
            // resized to 640 reports 500. The inverse would double every input
            // coordinate the Host maps back.
            Some(source) => (f64::from(width) / f64::from(source) * 1000.0)
                .round()
                .clamp(1.0, 16_000.0) as u32,
            None => 1000,
        };
        // A frame reply may repeat the device or not; either way the geometry it
        // reported is the one the caller sees.
        let mut device = device_from(&reply).or_else(|_| {
            self.device
                .lock()
                .ok()
                .and_then(|cached| cached.clone())
                .ok_or(ComputerCodeV1::VirtualScreenUnavailable)
        })?;
        if let (Some(source_width), Some(source_height)) =
            (dimension(body, "width"), dimension(body, "height"))
        {
            device.bounds.width = source_width;
            device.bounds.height = source_height;
        }
        let chunk_bytes = MAX_CHUNK_BYTES;
        let total_bytes = u32::try_from(bytes.len()).map_err(|_| ComputerCodeV1::CaptureFailed)?;
        let header = ComputerFrameHeaderV1 {
            width,
            height,
            scale_millis,
            captured_at: captured_at(body),
            chunk_bytes,
            chunk_count: u32::try_from(chunk_count(total_bytes, chunk_bytes)?)
                .map_err(|_| ComputerCodeV1::CaptureFailed)?,
            total_bytes,
            mime_type: Some(mime),
        };
        header.validate()?;
        Ok((device, header, bytes))
    }

    fn apply_input(
        &self,
        cancel: &AtomicU64,
        epoch: u64,
        input: &ComputerInputV1,
        call: Call,
    ) -> Result<(), ComputerCodeV1> {
        // Refused before anything is written when the Shower contract has no
        // exact equivalent: nothing is ever approximated into a click or a key.
        let normalized = shower_input(input)?;
        let mut extra = Map::new();
        extra.insert("input".to_owned(), normalized);
        self.call(
            call.admit(cancel, epoch),
            self.budgets.op,
            "input",
            extra,
            Settle::Ready,
        )
        .map(|_| ())
    }

    fn release(&self, cancel: &AtomicU64, epoch: u64, call: Call) -> Result<(), ComputerCodeV1> {
        self.call(
            call.admit(cancel, epoch),
            self.budgets.op,
            "release",
            Map::new(),
            Settle::Closed,
        )
        .map(|_| ())
    }

    fn call(
        &self,
        admission: Admission<'_>,
        budget: Duration,
        op: &str,
        extra: Map<String, Value>,
        settle: Settle,
    ) -> Result<Value, ComputerCodeV1> {
        let _gate = self
            .op
            .lock()
            .map_err(|_| ComputerCodeV1::VirtualScreenUnavailable)?;
        // Fenced again now that the gate is held: a request that waited here
        // must not start, write or spawn for a socket that has been replaced.
        if admission.cancel.load(Ordering::SeqCst) != admission.epoch {
            return Err(ComputerCodeV1::Cancelled);
        }
        // Waiting for this gate, and everything before it, is charged to the
        // caller's own budget: a spent budget refuses here, before a write or a
        // spawn, instead of producing a late operation.
        if admission.call.spent() {
            return Err(ComputerCodeV1::Timeout);
        }
        let (link, _) = self.worker(admission)?;
        // Fitted again now that the sidecar is ready: a cold start may consume most
        // of the window, and the action must never be handed a budget that outlives
        // the operation as a whole.
        let budget = admission.call.fit(budget)?;
        self.exchange(&*link, admission, budget, op, extra, settle)
    }

    /// The prepared sidecar for this owner, spawning and preparing it once. The
    /// flag tells a caller that the `info` inside this preparation already proved
    /// the device, so no redundant probe is sent for the same operation.
    fn worker(
        &self,
        admission: Admission<'_>,
    ) -> Result<(Arc<dyn Transport>, bool), ComputerCodeV1> {
        let _lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| ComputerCodeV1::VirtualScreenUnavailable)?;
        let live = self
            .worker
            .lock()
            .map_err(|_| ComputerCodeV1::VirtualScreenUnavailable)?
            .clone();
        if let Some(link) = live {
            if !link.exited() {
                return Ok((link, false));
            }
            // An exited sidecar can never answer again: reap it before a
            // replacement is prepared, so two processes never share one owner.
            self.take_worker();
            self.close(&*link, admission.call);
        }
        // Last check before a process exists: a replaced socket must not spawn a
        // sidecar at all, and neither may a budget that is already spent — the
        // caller stopped waiting, so nothing may start on its behalf.
        if admission.cancel.load(Ordering::SeqCst) != admission.epoch {
            return Err(ComputerCodeV1::Cancelled);
        }
        if admission.call.spent() {
            return Err(ComputerCodeV1::Timeout);
        }
        let link = (self.factory)(&self.launch)?;
        if let Err(code) = self.prepare(&link, admission) {
            self.close(&*link, admission.call);
            return Err(code);
        }
        *self
            .worker
            .lock()
            .map_err(|_| ComputerCodeV1::VirtualScreenUnavailable)? = Some(link.clone());
        Ok((link, true))
    }

    /// On a fresh process: `prepare`, then `info`. Linux prepares lazily and
    /// answers `idle`, Windows may answer `ready` after provisioning, and a
    /// settlement of either kind is accepted here. The device is reported only
    /// once `info` has proved it, within its own ensure budget — the probe runs
    /// exactly once, so no retry can replay it.
    ///
    /// The platform windows above are semantics; what this operation may actually
    /// wait is what is left of the caller's budget. A cold Windows session (300 s)
    /// therefore answers honestly at its own deadline instead of provisioning for
    /// a caller that already gave up.
    fn prepare(
        &self,
        link: &Arc<dyn Transport>,
        admission: Admission<'_>,
    ) -> Result<(), ComputerCodeV1> {
        let prepare = admission.call.fit(self.budgets.prepare)?;
        let prepared = self.exchange(
            &**link,
            admission,
            prepare,
            "prepare",
            Map::new(),
            Settle::Prepared,
        )?;
        let ensure = admission.call.fit(self.budgets.ensure)?;
        let info = self.exchange(
            &**link,
            admission,
            ensure,
            "info",
            Map::new(),
            Settle::Ready,
        )?;
        let device = device_from(&info).or_else(|_| device_from(&prepared))?;
        if let Ok(mut cached) = self.device.lock() {
            *cached = Some(device);
        }
        Ok(())
    }

    /// Write one request and wait for its own reply, fenced by epoch.
    fn exchange(
        &self,
        link: &dyn Transport,
        admission: Admission<'_>,
        budget: Duration,
        op: &str,
        extra: Map<String, Value>,
        settle: Settle,
    ) -> Result<Value, ComputerCodeV1> {
        let id = format!("n{}", self.ids.fetch_add(1, Ordering::SeqCst) + 1);
        let mut request = extra;
        request.insert("id".to_owned(), Value::String(id.clone()));
        request.insert("op".to_owned(), Value::String(op.to_owned()));
        let line = serde_json::to_string(&Value::Object(request))
            .map_err(|_| ComputerCodeV1::InvalidRequest)?;
        // `confirmed` separates a sidecar's own answer from an operation whose
        // outcome this node never learned.
        let mut confirmed = false;
        let outcome = match link.write(line) {
            Ok(()) => self.await_reply(link, admission, budget, &id, settle, &mut confirmed),
            Err(code) => Err(code),
        };
        match outcome {
            Ok(reply) => Ok(reply),
            // The sidecar answered in its own closed vocabulary: final, and the
            // process stays up.
            Err(code) if confirmed => Err(code),
            // The epoch moved, no answer came, or the sidecar is gone. The
            // operation cancels itself while the sidecar may still be working,
            // waits a bounded grace window and then closes: a replacement socket
            // must not inherit work that could still be running. Both the grace
            // and the close are paid for out of the operation's own budget.
            Err(code) => {
                self.cancel(link);
                self.await_grace(link, &id, admission.call);
                self.retire(link, admission.call);
                Err(code)
            }
        }
    }

    fn await_reply(
        &self,
        link: &dyn Transport,
        admission: Admission<'_>,
        budget: Duration,
        id: &str,
        settle: Settle,
        confirmed: &mut bool,
    ) -> Result<Value, ComputerCodeV1> {
        let deadline = Instant::now() + budget;
        loop {
            if admission.cancel.load(Ordering::SeqCst) != admission.epoch {
                return Err(ComputerCodeV1::Cancelled);
            }
            if link.exited() {
                return Err(ComputerCodeV1::VirtualScreenUnavailable);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(ComputerCodeV1::Timeout);
            }
            let wait = (deadline - now).min(OP_POLL);
            let Some(reply) = link.next(wait) else {
                continue;
            };
            if reply.get("id").and_then(Value::as_str) != Some(id) {
                // A late answer to a cancelled operation is never read as this
                // operation's outcome.
                continue;
            }
            match reply.get("ok").and_then(Value::as_bool) {
                Some(true) => match settle {
                    // `prepare` settles as `idle` on Linux and may settle as
                    // `ready` on Windows; both are real settlements.
                    Settle::Prepared => return Ok(reply),
                    // A release is closed and carries no phase.
                    Settle::Closed => return Ok(reply),
                    // Anything that touches the environment must be proven ready.
                    // The sidecar worker provisions inside `info`, so an unsettled
                    // answer is refused rather than turned into a fake success.
                    Settle::Ready => match reply.get("phase").and_then(Value::as_str) {
                        Some("ready") => return Ok(reply),
                        _ => {
                            *confirmed = true;
                            return Err(ComputerCodeV1::VirtualScreenBusy);
                        }
                    },
                },
                Some(false) => {
                    *confirmed = true;
                    return Err(sidecar_code(&reply));
                }
                // Strict: a reply without a boolean `ok` proves nothing, and an
                // unanswered local state is cleaned up like a timeout.
                None => return Err(ComputerCodeV1::VirtualScreenUnavailable),
            }
        }
    }

    /// Cancel the one operation the sidecar is running.
    fn cancel(&self, link: &dyn Transport) {
        let id = format!("c{}", self.ids.fetch_add(1, Ordering::SeqCst) + 1);
        // Exactly `{id, op}`: no target, because the adapter rejects unknown
        // fields and owns the single in-flight operation itself.
        let _ = link.write(json!({"id": id, "op": "cancel"}).to_string());
    }

    /// Bounded window for the sidecar to answer the cancelled operation. It is
    /// clamped to what is left of the caller's budget, so a caller that already
    /// stopped waiting is not kept behind a grace window it cannot see.
    fn await_grace(&self, link: &dyn Transport, id: &str, call: Call) {
        let deadline = Instant::now() + self.budgets.cancel_grace.min(call.cleanup());
        loop {
            let now = Instant::now();
            if now >= deadline || link.exited() {
                return;
            }
            let wait = (deadline - now).min(OP_POLL);
            let Some(reply) = link.next(wait) else {
                continue;
            };
            if reply.get("id").and_then(Value::as_str) == Some(id) {
                return;
            }
        }
    }

    /// Close and reap this sidecar if it is still the current one. Deliberately
    /// takes no lifecycle lock: it is called from an operation that already
    /// holds it on the startup path, and nested acquisition would deadlock.
    fn retire(&self, link: &dyn Transport, call: Call) {
        let current = self
            .worker
            .lock()
            .map(|worker| {
                worker
                    .as_ref()
                    .is_some_and(|current| std::ptr::eq(&**current, link))
            })
            .unwrap_or(false);
        if !current {
            return;
        }
        self.take_worker();
        self.close(link, call);
    }

    /// Close and reap inside what is left of the operation's own budget. After an
    /// expired budget there is no fixed floor: the bounded kill and reap below is
    /// the honest end, and an OS reap is the one step this module cannot promise a
    /// hard bound on.
    fn close(&self, link: &dyn Transport, call: Call) {
        link.shutdown_within(Some(call.cleanup()));
    }

    fn take_worker(&self) -> Option<Arc<dyn Transport>> {
        self.worker.lock().ok().and_then(|mut worker| worker.take())
    }
}

impl Drop for ShowerProvider {
    fn drop(&mut self) {
        // The last owner: no other thread can hold this worker, so no lifecycle
        // lock is needed and the bounded close below cannot deadlock.
        let worker = self.worker.lock().ok().and_then(|mut worker| worker.take());
        if let Some(link) = worker {
            link.shutdown();
        }
    }
}

/// The sidecar's own closed error vocabulary. Anything else proves nothing.
fn sidecar_code(reply: &Value) -> ComputerCodeV1 {
    match reply.get("code").and_then(Value::as_str) {
        Some("virtual_screen_unavailable") => ComputerCodeV1::VirtualScreenUnavailable,
        Some("virtual_screen_busy") => ComputerCodeV1::VirtualScreenBusy,
        Some("cancelled") => ComputerCodeV1::Cancelled,
        _ => ComputerCodeV1::VirtualScreenUnavailable,
    }
}

fn device_from(reply: &Value) -> Result<ComputerDeviceV1, ComputerCodeV1> {
    device_object(reply.get("device").unwrap_or(reply))
}

fn device_object(value: &Value) -> Result<ComputerDeviceV1, ComputerCodeV1> {
    let platform = value
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !known_platform(platform) {
        return Err(ComputerCodeV1::VirtualScreenUnavailable);
    }
    let device_id = value
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 256)
        .ok_or(ComputerCodeV1::VirtualScreenUnavailable)?;
    let bounds = value
        .get("bounds")
        .ok_or(ComputerCodeV1::VirtualScreenUnavailable)?;
    let device = ComputerDeviceV1 {
        device_id: device_id.to_owned(),
        platform: platform.to_owned(),
        bounds: ComputerBoundsV1 {
            x: int_field(bounds, "x")?,
            y: int_field(bounds, "y")?,
            width: dimension(bounds, "width").ok_or(ComputerCodeV1::VirtualScreenUnavailable)?,
            height: dimension(bounds, "height").ok_or(ComputerCodeV1::VirtualScreenUnavailable)?,
        },
    };
    Ok(device)
}

fn int_field(value: &Value, name: &str) -> Result<i32, ComputerCodeV1> {
    value
        .get(name)
        .and_then(Value::as_i64)
        .and_then(|number| i32::try_from(number).ok())
        .ok_or(ComputerCodeV1::VirtualScreenUnavailable)
}

fn dimension(value: &Value, name: &str) -> Option<u32> {
    value
        .get(name)
        .and_then(Value::as_u64)
        .and_then(|number| u32::try_from(number).ok())
        .filter(|size| (1..=MAX_DIMENSION).contains(size))
}

/// MIME and the exact bytes it describes. Every bound is checked before the
/// payload is decoded or chunked, and the signature is checked before the bytes
/// are reported as a frame at all.
fn frame_bytes(body: &Value) -> Result<(ComputerMimeTypeV1, Vec<u8>), ComputerCodeV1> {
    let mime = match body.get("mimeType").and_then(Value::as_str) {
        Some("image/png") => ComputerMimeTypeV1::Png,
        // Only the two exact spellings the protocol owns: no `image/jpg` alias.
        Some("image/jpeg") => ComputerMimeTypeV1::Jpeg,
        _ => return Err(ComputerCodeV1::CaptureFailed),
    };
    let data = body
        .get("data")
        .and_then(Value::as_str)
        .filter(|data| !data.is_empty())
        .ok_or(ComputerCodeV1::CaptureFailed)?;
    // Encoded length first: an oversized payload is refused, never allocated.
    let encoded_max = u64::from(MAX_FRAME_BYTES).div_ceil(3) * 4;
    if data.len() as u64 > encoded_max {
        return Err(ComputerCodeV1::CaptureFailed);
    }
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| ComputerCodeV1::CaptureFailed)?;
    if bytes.is_empty() || bytes.len() > MAX_FRAME_BYTES as usize {
        return Err(ComputerCodeV1::CaptureFailed);
    }
    let signed = match mime {
        ComputerMimeTypeV1::Png => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        ComputerMimeTypeV1::Jpeg => bytes.starts_with(&[0xff, 0xd8, 0xff]),
    };
    if !signed {
        return Err(ComputerCodeV1::CaptureFailed);
    }
    Ok((mime, bytes))
}

/// `capturedAt` is a millisecond number in the wrapper; anything else falls back
/// to this node's clock rather than reporting a time that was never measured.
fn captured_at(body: &Value) -> u64 {
    body.get("capturedAt")
        .and_then(Value::as_u64)
        .filter(|millis| *millis > 0)
        .unwrap_or_else(now_ms)
}

/// One closed `ComputerInputV1` mapped onto the Shower input union. A shape the
/// union cannot express exactly is refused with `InputUnsupported`.
fn shower_input(input: &ComputerInputV1) -> Result<Value, ComputerCodeV1> {
    match input {
        ComputerInputV1::Pointer {
            x,
            y,
            button: Some(button),
            action: ComputerActionV1::Click,
        } => {
            let (x, y) = source_point(*x, *y)?;
            Ok(json!({
                "type": "click",
                "x": x,
                "y": y,
                "button": match button {
                    ComputerButtonV1::Left => "left",
                    ComputerButtonV1::Right => "right",
                    ComputerButtonV1::Middle => "middle",
                },
                "count": 1,
            }))
        }
        // A Shower environment has no hover, and a move is not a click.
        ComputerInputV1::Pointer {
            action: ComputerActionV1::Move,
            ..
        } => Err(ComputerCodeV1::InputUnsupported),
        ComputerInputV1::Pointer { button: None, .. } => Err(ComputerCodeV1::InputUnsupported),
        ComputerInputV1::Wheel { x, y, delta } => {
            let (x, y) = source_point(*x, *y)?;
            // Upstream bounds a scroll to ±20 notches. Clamping would silently
            // change what the caller asked for, so it is refused instead.
            if *delta == 0 || delta.unsigned_abs() > MAX_SHOWER_WHEEL.unsigned_abs() {
                return Err(ComputerCodeV1::InputUnsupported);
            }
            Ok(json!({"type": "scroll", "x": x, "y": y, "deltaX": 0, "deltaY": delta}))
        }
        ComputerInputV1::Key { key } => {
            let name = key.wire().to_ascii_uppercase();
            // Standalone modifiers are not a Shower key: they are a tap of a key
            // name the environment does not have.
            if matches!(name.as_str(), "SHIFT" | "CTRL" | "ALT" | "META") {
                return Err(ComputerCodeV1::InputUnsupported);
            }
            Ok(json!({"type": "key", "key": name}))
        }
        ComputerInputV1::Text { text } => {
            if text.chars().count() > MAX_SHOWER_TEXT {
                return Err(ComputerCodeV1::InputUnsupported);
            }
            Ok(json!({"type": "text", "text": text}))
        }
    }
}

/// Shower coordinates are non-negative source pixels.
fn source_point(x: i32, y: i32) -> Result<(i32, i32), ComputerCodeV1> {
    let bound = i32::try_from(MAX_DIMENSION).unwrap_or(i32::MAX);
    if !(0..=bound).contains(&x) || !(0..=bound).contains(&y) {
        return Err(ComputerCodeV1::InputUnsupported);
    }
    Ok((x, y))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

/// The production transport: one persistent `node` process, JSONL on stdio.
struct ProcessLink {
    stdin: StdMutex<Option<ChildStdin>>,
    child: StdMutex<Option<Child>>,
    replies: StdMutex<mpsc::Receiver<Value>>,
    reader: StdMutex<Option<thread::JoinHandle<()>>>,
    /// Shared with the reader thread, which must not keep this link alive:
    /// otherwise the last owner could never run the close/kill path below.
    dead: Arc<AtomicBool>,
    close_wait: Duration,
}

impl ProcessLink {
    fn spawn(launch: &ShowerLaunch) -> Result<Arc<ProcessLink>, ComputerCodeV1> {
        let mut child = Command::new(&launch.node)
            // No shell, no relative lookup, and the four trusted identity values
            // travel as argv exactly as the sidecar contract specifies.
            .args(launch.argv())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Diagnostics are discarded: a chatty sidecar can never grow this
            // process's memory or land in a log.
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ComputerCodeV1::VirtualScreenUnavailable)?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ComputerCodeV1::VirtualScreenUnavailable);
        };
        let (sink, replies) = mpsc::sync_channel(MAX_PENDING_REPLIES);
        let dead = Arc::new(AtomicBool::new(false));
        let link = Arc::new(Self {
            stdin: StdMutex::new(Some(stdin)),
            child: StdMutex::new(Some(child)),
            replies: StdMutex::new(replies),
            reader: StdMutex::new(None),
            dead: Arc::clone(&dead),
            close_wait: CLOSE_WAIT,
        });
        let handle = thread::spawn(move || read_lines(stdout, sink, dead));
        if let Ok(mut reader) = link.reader.lock() {
            *reader = Some(handle);
        }
        Ok(link)
    }

    /// Explicit close and a bounded wait for a clean exit, then kill and reap.
    /// `wait` is the caller's own window: zero means kill now, which is still a
    /// bounded kill and reap and never a child left behind.
    fn close(&self, wait: Duration) {
        // Explicit close while the pipe is still open, so the sidecar releases
        // the environment it owns instead of being killed while holding it.
        if let Ok(mut stdin) = self.stdin.lock() {
            if let Some(pipe) = stdin.as_mut() {
                let _ = pipe.write_all(b"{\"id\":\"close\",\"op\":\"close\"}\n");
                let _ = pipe.flush();
            }
            // EOF: no further request can be written.
            stdin.take();
        }
        self.dead.store(true, Ordering::SeqCst);
        let child = self.child.lock().ok().and_then(|mut child| child.take());
        if let Some(mut child) = child {
            // Bounded wait for a clean exit, then kill, then reap. There is no
            // path out of here that leaves the sidecar running.
            let started = Instant::now();
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if started.elapsed() < wait => thread::sleep(OP_POLL),
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                }
            }
        }
        if let Some(handle) = self.reader.lock().ok().and_then(|mut reader| reader.take()) {
            // The child is reaped, so stdout is at EOF and the reader ends.
            let _ = handle.join();
        }
    }
}

/// Drain stdout line by line into the bounded reply channel. EOF, an oversized
/// line, a non-JSON line, a full channel or a dropped receiver all retire this
/// sidecar: it can no longer prove anything, so every pending request fails
/// closed. `try_send` never blocks this thread on a consumer that is not reading.
fn read_lines(stdout: ChildStdout, sink: mpsc::SyncSender<Value>, dead: Arc<AtomicBool>) {
    let mut reader = BufReader::new(stdout);
    while let Some(line) = read_line_capped(&mut reader, MAX_LINE_BYTES) {
        let Ok(reply) = serde_json::from_slice::<Value>(&line) else {
            break;
        };
        if sink.try_send(reply).is_err() {
            break;
        }
    }
    dead.store(true, Ordering::SeqCst);
}

/// One line without its terminator, at most `cap` bytes. `None` at EOF or as
/// soon as the cap is exceeded, so an endless writer cannot grow memory.
fn read_line_capped(reader: &mut impl BufRead, cap: usize) -> Option<Vec<u8>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().ok()?;
        if available.is_empty() {
            return None;
        }
        let split = available.iter().position(|byte| *byte == b'\n');
        let take = split.unwrap_or(available.len());
        if line.len() + take > cap {
            return None;
        }
        line.extend_from_slice(&available[..take]);
        match split {
            Some(split) => {
                reader.consume(split + 1);
                return Some(line);
            }
            None => reader.consume(take),
        }
    }
}

impl Transport for ProcessLink {
    fn write(&self, line: String) -> Result<(), ComputerCodeV1> {
        let Ok(mut stdin) = self.stdin.lock() else {
            return Err(ComputerCodeV1::VirtualScreenUnavailable);
        };
        let Some(stdin) = stdin.as_mut() else {
            return Err(ComputerCodeV1::VirtualScreenUnavailable);
        };
        if stdin
            .write_all(line.as_bytes())
            .and_then(|()| stdin.write_all(b"\n"))
            .and_then(|()| stdin.flush())
            .is_err()
        {
            self.dead.store(true, Ordering::SeqCst);
            return Err(ComputerCodeV1::VirtualScreenUnavailable);
        }
        Ok(())
    }

    fn next(&self, wait: Duration) -> Option<Value> {
        let Ok(replies) = self.replies.lock() else {
            return None;
        };
        replies.recv_timeout(wait).ok()
    }

    fn exited(&self) -> bool {
        self.dead.load(Ordering::SeqCst)
    }

    fn shutdown(&self) {
        self.close(self.close_wait);
    }

    fn shutdown_within(&self, window: Option<Duration>) {
        // Never longer than this link's own close window, and never a fixed floor
        // after the operation's deadline: a spent budget kills and reaps now.
        self.close(window.map_or(self.close_wait, |window| window.min(self.close_wait)));
    }
}

impl Drop for ProcessLink {
    fn drop(&mut self) {
        // A link dropped without an explicit close still never orphans a child.
        self.shutdown();
    }
}

#[cfg(test)]
impl ShowerLaunch {
    fn fixture() -> Self {
        Self {
            node: PathBuf::from("/trusted/shower/node"),
            sidecar: PathBuf::from("/trusted/shower/sidecar.mjs"),
            data_root: PathBuf::from("/trusted/shower/data"),
            owner: Owner::new("tenant_fixture", "device_fixture", "bot_fixture")
                .expect("fixture owner"),
        }
    }
}

/// Test-only injection points: a scripted in-memory sidecar, so no test ever
/// executes a process or depends on the operator's environment.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// Small budgets so a timeout test costs milliseconds, not the real ones.
    /// `total` is generous here so each test's own phase budget is what ends a
    /// wait; the clamping itself is proved by its own test.
    pub(crate) fn budgets() -> Budgets {
        Budgets {
            prepare: Duration::from_millis(300),
            ensure: Duration::from_millis(300),
            op: Duration::from_millis(300),
            cancel_grace: Duration::from_millis(20),
            total: Duration::from_secs(60),
        }
    }

    /// One scripted sidecar link. Every scripted operation answers exactly as
    /// many times as it has entries, so an exhausted operation stays silent and a
    /// test can produce a real timeout instead of one fabricated from a reply.
    pub(crate) struct MockLink {
        sent: StdMutex<Vec<Value>>,
        script: StdMutex<Script>,
        replies: StdMutex<mpsc::Receiver<Value>>,
        sink: mpsc::Sender<Value>,
        exited: AtomicBool,
        shutdowns: AtomicU64,
    }

    type Script = std::collections::HashMap<String, std::collections::VecDeque<Value>>;

    impl MockLink {
        fn new(script: Script) -> Arc<Self> {
            let (sink, replies) = mpsc::channel();
            Arc::new(Self {
                sent: StdMutex::new(Vec::new()),
                script: StdMutex::new(script),
                replies: StdMutex::new(replies),
                sink,
                exited: AtomicBool::new(false),
                shutdowns: AtomicU64::new(0),
            })
        }

        /// Every request line this sidecar received, in order.
        pub(crate) fn sent(&self) -> Vec<Value> {
            self.sent
                .lock()
                .map(|sent| sent.clone())
                .unwrap_or_default()
        }

        /// The operations this sidecar received, in order.
        pub(crate) fn ops(&self) -> Vec<String> {
            self.sent()
                .iter()
                .filter_map(|line| line.get("op").and_then(Value::as_str))
                .map(str::to_owned)
                .collect()
        }

        pub(crate) fn mark_exited(&self) {
            self.exited.store(true, Ordering::SeqCst);
        }

        pub(crate) fn shutdowns(&self) -> u64 {
            self.shutdowns.load(Ordering::SeqCst)
        }
    }

    impl Transport for MockLink {
        fn write(&self, line: String) -> Result<(), ComputerCodeV1> {
            let request: Value =
                serde_json::from_str(&line).map_err(|_| ComputerCodeV1::InvalidRequest)?;
            let op = request
                .get("op")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = request.get("id").cloned().unwrap_or(Value::Null);
            if let Ok(mut sent) = self.sent.lock() {
                sent.push(request);
            }
            let body = self
                .script
                .lock()
                .ok()
                .and_then(|mut script| script.get_mut(&op)?.pop_front());
            if let Some(mut reply) = body {
                if let Value::Object(fields) = &mut reply {
                    fields.insert("id".to_owned(), id);
                }
                let _ = self.sink.send(reply);
            }
            Ok(())
        }

        fn next(&self, wait: Duration) -> Option<Value> {
            self.replies.lock().ok()?.recv_timeout(wait).ok()
        }

        fn exited(&self) -> bool {
            self.exited.load(Ordering::SeqCst)
        }

        fn shutdown(&self) {
            self.exited.store(true, Ordering::SeqCst);
            self.shutdowns.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// A sidecar whose replies are scripted per operation. Every spawn gets a
    /// fresh copy of the script, so a replacement after an exit is observable.
    pub(crate) struct MockSidecar {
        script: Arc<Script>,
        links: StdMutex<Vec<Arc<MockLink>>>,
    }

    pub(crate) fn mock(script: &[(&str, Value)]) -> Arc<MockSidecar> {
        Arc::new(MockSidecar {
            script: Arc::new(
                script
                    .iter()
                    .map(|(op, body)| {
                        (
                            (*op).to_owned(),
                            std::collections::VecDeque::from([body.clone()]),
                        )
                    })
                    .collect(),
            ),
            links: StdMutex::new(Vec::new()),
        })
    }

    /// A sidecar that settles `prepare` the way Linux does and then proves
    /// readiness for `info`, so any operation can start. Each entry answers once.
    pub(crate) fn ready_script() -> Vec<(&'static str, Value)> {
        vec![
            ("prepare", json!({"ok": true, "phase": "idle"})),
            (
                "info",
                json!({"ok": true, "phase": "ready", "device": device()}),
            ),
        ]
    }

    pub(crate) fn device() -> Value {
        json!({
            "deviceId": "shower-owner-device",
            "platform": "linux-x11",
            "bounds": {"x": 0, "y": 0, "width": 1280, "height": 800},
        })
    }

    impl MockSidecar {
        pub(crate) fn current(&self) -> Option<Arc<MockLink>> {
            self.links.lock().ok()?.first().cloned()
        }

        pub(crate) fn first(&self) -> Arc<MockLink> {
            self.links
                .lock()
                .expect("mock sidecar links")
                .first()
                .cloned()
                .expect("a sidecar was spawned")
        }

        pub(crate) fn spawns(&self) -> usize {
            self.links.lock().map(|links| links.len()).unwrap_or(0)
        }

        pub(crate) fn provider(self: &Arc<Self>, budgets: Budgets) -> Arc<ShowerProvider> {
            let sidecar = Arc::clone(self);
            ShowerProvider::build(
                ShowerLaunch::fixture(),
                Box::new(
                    move |_launch: &ShowerLaunch| -> Result<Arc<dyn Transport>, ComputerCodeV1> {
                        let link = MockLink::new((*sidecar.script).clone());
                        if let Ok(mut links) = sidecar.links.lock() {
                            links.push(Arc::clone(&link));
                        }
                        let link: Arc<dyn Transport> = link;
                        Ok(link)
                    },
                ),
                budgets,
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{self, MockSidecar};
    use super::*;

    fn provider(sidecar: &Arc<MockSidecar>) -> Arc<ShowerProvider> {
        sidecar.provider(testing::budgets())
    }

    fn epoch() -> AtomicU64 {
        AtomicU64::new(0)
    }

    /// One operation's whole budget. Generous here, so a test asserts the phase it
    /// cares about rather than this ceiling; the ceiling has its own test.
    fn call() -> Call {
        Call::new(Duration::from_secs(60))
    }

    fn enter() -> ComputerInputV1 {
        ComputerInputV1::Key {
            key: loom_protocol::computer::ComputerKeyV1::Enter,
        }
    }

    /// Wait until the sidecar has received `op`, so a test never races a spawn.
    fn wait_for_op(sidecar: &Arc<MockSidecar>, op: &str) -> Arc<testing::MockLink> {
        let started = Instant::now();
        loop {
            if let Some(link) = sidecar.current() {
                if link.ops().iter().any(|sent| sent == op) {
                    return link;
                }
            }
            assert!(started.elapsed() < Duration::from_secs(10), "no {op} sent");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn trusted_configuration_needs_every_value_and_never_resolves_a_relative_path() {
        // A relative path is never resolved against the working directory.
        assert_eq!(trusted_path(OsString::from("node"), true), None);
        assert_eq!(trusted_path(OsString::from("data"), false), None);
        // Absolute but missing: the provider stays off rather than inventing one.
        assert_eq!(
            trusted_path(OsString::from("/nonexistent/loom/shower/node"), true),
            None
        );
        // Identity values are bounded, printable and never empty.
        assert!(Owner::new("tenant", "device", "bot").is_some());
        // Exactly ASCII alphanumeric plus `.`, `_` and `-`: an id the adapter
        // would reject is refused here first.
        assert!(Owner::new("a.b_c-d", "device", "bot").is_some());
        assert!(Owner::new("tenant:1", "device", "bot").is_none());
        assert!(Owner::new("tenant/1", "device", "bot").is_none());
        assert!(Owner::new("tenant 1", "device", "bot").is_none());
        assert!(Owner::new("", "device", "bot").is_none());
        assert!(Owner::new("tenant", "", "bot").is_none());
        assert!(Owner::new("tenant", "device", "").is_none());
        assert!(Owner::new("tenant", "device\t", "bot").is_none());
        assert!(Owner::new("t\"", "device", "bot").is_none());
        let long = "a".repeat(MAX_IDENTITY_BYTES + 1);
        assert!(Owner::new(&long, "device", "bot").is_none());
    }

    #[test]
    fn an_owner_namespace_cannot_collide_by_concatenation() {
        let data_root = PathBuf::from("/trusted/shower/data");
        let first = Owner::new("a", "bc", "d").expect("owner");
        let second = Owner::new("ab", "c", "d").expect("owner");
        assert_ne!(
            first.namespace(&data_root),
            second.namespace(&data_root),
            "two different owners shared one namespace"
        );
        // Stable for the same trusted tuple ...
        assert_eq!(
            first.namespace(&data_root),
            Owner::new("a", "bc", "d")
                .expect("owner")
                .namespace(&data_root)
        );
        // ... and separate for a different data root, because the state root is
        // part of the identity the sidecar keys on.
        assert_ne!(
            first.namespace(&data_root),
            first.namespace(&PathBuf::from("/trusted/shower/other"))
        );
        // Nothing about the namespace is a request value: it is a digest only.
        assert_eq!(first.namespace(&data_root).len(), 64);
        assert!(!first.namespace(&data_root).contains('/'));
    }

    #[test]
    fn the_sidecar_argv_carries_only_the_trusted_owner() {
        let launch = ShowerLaunch::fixture();
        let argv = launch
            .argv()
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            argv,
            vec![
                "/trusted/shower/sidecar.mjs",
                "/trusted/shower/data",
                "tenant_fixture",
                "device_fixture",
                "bot_fixture",
            ]
        );
    }

    #[test]
    fn prepare_budgets_follow_the_platform_and_ensuring_is_its_own_budget() {
        let linux = Budgets::for_platform("linux");
        let windows = Budgets::for_platform("windows");
        assert_eq!(linux.prepare, Duration::from_secs(15));
        assert_eq!(windows.prepare, Duration::from_secs(300));
        // The device is proven with the separate READY deadline, never by
        // demanding a second prepare.
        assert_eq!(linux.ensure, Duration::from_secs(15));
        assert_eq!(windows.ensure, Duration::from_secs(20));
        assert_ne!(windows.prepare, windows.ensure);
        assert_ne!(linux.op, linux.prepare);
        assert_ne!(windows.op, windows.prepare);
        assert_ne!(linux.ensure, linux.op);
    }

    #[test]
    fn one_call_budget_is_what_the_host_deadline_leaves_room_for() {
        // One virtual operation, end to end: prepare, the one action, and the
        // cancel, close, kill and reap an expired budget makes necessary.
        assert_eq!(CALL_TOTAL, Duration::from_secs(5));
        // Cleanup is paid out of the same budget, never after it.
        assert!(CLEANUP_RESERVE < CALL_TOTAL);
        // The Host's own outer bounds (a 14 s blocking section and a 7 s input
        // gate in loom-web) still hold around a 5 s call with room to spare.
        assert!(CALL_TOTAL + Duration::from_secs(7) <= Duration::from_secs(14));
        // A platform's long provisioning window stays semantics; it is never the
        // budget one operation may spend.
        for platform in ["linux", "windows"] {
            let budgets = Budgets::for_platform(platform);
            assert_eq!(budgets.total, CALL_TOTAL, "{platform}");
            assert!(budgets.prepare > budgets.total, "{platform}");
            assert!(budgets.op > budgets.total, "{platform}");
        }
    }

    #[test]
    fn a_fit_budget_is_never_longer_than_what_is_left_of_the_call() {
        let short = Call::at(Instant::now() + Duration::from_millis(50));
        // The reserve is longer than this budget, so no work window is invented
        // past the operation itself.
        let fitted = short
            .fit(Duration::from_secs(30))
            .expect("the budget is still open");
        assert!(fitted <= Duration::from_millis(50));

        // A spent window refuses instead of becoming a zero-length wait, and it
        // leaves nothing for cleanup that a caller could be kept behind.
        let spent = Call::at(Instant::now());
        std::thread::sleep(Duration::from_millis(2));
        assert_eq!(
            spent.fit(Duration::from_secs(30)),
            Err(ComputerCodeV1::Timeout)
        );
        assert_eq!(spent.cleanup(), Duration::ZERO);
        assert!(spent.spent());
    }

    #[test]
    fn a_phase_budget_is_clamped_to_what_is_left_of_the_call() {
        // The sidecar answers `prepare` and `info` and never this `input`, so the
        // 30 s op budget would be a real 30 s wait without the clamp.
        let sidecar = testing::mock(&testing::ready_script());
        let shower = sidecar.provider(Budgets {
            op: Duration::from_secs(30),
            cancel_grace: Duration::from_secs(30),
            total: Duration::from_millis(120),
            ..testing::budgets()
        });
        let started = Instant::now();
        assert_eq!(
            shower.apply_input(&epoch(), 0, &enter(), Call::new(Duration::from_millis(120))),
            Err(ComputerCodeV1::Timeout)
        );
        // Both the wait and the cancel grace were clamped: a spent budget does
        // not open a 30 s grace window it cannot pay for.
        assert!(started.elapsed() < Duration::from_secs(2));
        let link = sidecar.first();
        assert!(link.ops().iter().any(|op| op == "input"));
        assert!(link.ops().iter().any(|op| op == "cancel"));
        // Bounded close and reap, still inside the operation's own budget.
        assert_eq!(link.shutdowns(), 1);
    }

    #[test]
    fn a_spent_budget_spawns_nothing_and_writes_nothing() {
        let sidecar = testing::mock(&testing::ready_script());
        let shower = sidecar.provider(testing::budgets());
        let spent = Call::new(Duration::ZERO);
        // Let the clock move past the instant this budget names.
        std::thread::sleep(Duration::from_millis(2));
        assert_eq!(
            shower.info(&epoch(), 0, spent),
            Err(ComputerCodeV1::Timeout)
        );
        assert_eq!(sidecar.spawns(), 0, "a spent budget started a sidecar");
        assert!(sidecar.current().is_none());
        // The same holds for an action: no request line at all for a caller that
        // already stopped waiting.
        assert_eq!(
            shower.apply_input(&epoch(), 0, &enter(), spent),
            Err(ComputerCodeV1::Timeout)
        );
        assert_eq!(sidecar.spawns(), 0);
        assert!(spent.spent());
    }

    #[test]
    fn the_call_is_anchored_at_admission_before_any_queue() {
        let sidecar = testing::mock(&testing::ready_script());
        let shower = sidecar.provider(Budgets {
            total: Duration::from_millis(300),
            ..testing::budgets()
        });
        let before = Instant::now();
        let admitted = shower.admission_deadline();
        // The deadline a caller anchors covers the whole budget and is taken
        // before the node's own queue, so queueing is charged to the operation
        // instead of hiding outside it.
        let budget = admitted.saturating_duration_since(before);
        assert!(budget >= Duration::from_millis(300));
        assert!(budget <= Duration::from_secs(1));
    }

    #[test]
    fn a_refused_sidecar_maps_to_the_virtual_screen_codes_and_unknown_codes_fail_closed() {
        for (code, expected) in [
            (
                "virtual_screen_unavailable",
                ComputerCodeV1::VirtualScreenUnavailable,
            ),
            ("virtual_screen_busy", ComputerCodeV1::VirtualScreenBusy),
            ("cancelled", ComputerCodeV1::Cancelled),
        ] {
            let mut script = testing::ready_script();
            script.push(("input", json!({"ok": false, "code": code})));
            let sidecar = testing::mock(&script);
            let shower = provider(&sidecar);
            assert_eq!(
                shower.apply_input(&epoch(), 0, &enter(), call()),
                Err(expected),
                "code {code} was not mapped"
            );
            // A refusal the sidecar itself made is final: it stays up, and the
            // next operation finds the same prepared process.
            assert_eq!(sidecar.first().shutdowns(), 0);
            assert_eq!(sidecar.spawns(), 1);
            drop(shower);
        }
        // A device that cannot be proven is not reported either, and an unknown
        // code, a missing code or a missing `ok` all prove nothing.
        for body in [
            json!({"ok": false, "code": "shower_backend_failed"}),
            json!({"ok": false}),
            json!({"phase": "ready", "device": testing::device()}),
        ] {
            let sidecar = testing::mock(&[("prepare", json!({"ok": true})), ("info", body)]);
            assert_eq!(
                provider(&sidecar).info(&epoch(), 0, call()),
                Err(ComputerCodeV1::VirtualScreenUnavailable)
            );
        }
    }

    #[test]
    fn an_unanswered_operation_times_out_and_the_sidecar_is_cancelled_and_reaped() {
        // `input` has no scripted answer at all, so this timeout is real: the
        // sidecar never replies to it.
        let sidecar = testing::mock(&testing::ready_script());
        let shower = provider(&sidecar);
        let epoch = epoch();
        assert_eq!(
            shower.apply_input(&epoch, 0, &enter(), call()),
            Err(ComputerCodeV1::Timeout)
        );
        let link = sidecar.first();
        // Explicit cancel on the way out, then close and reap.
        assert_eq!(link.ops(), vec!["prepare", "info", "input", "cancel"]);
        assert_eq!(link.shutdowns(), 1);
        // The worker is gone, so the next call prepares a fresh process instead
        // of trusting one that never answered.
        let _ = shower.apply_input(&epoch, 0, &enter(), call());
        assert_eq!(sidecar.spawns(), 2);
    }

    #[test]
    fn prepare_settles_idle_or_ready_and_info_proves_readiness_once() {
        // Linux settles `prepare` as `idle`; the `info` that follows proves the
        // device, and this operation is answered from that proof — no second probe
        // is sent for the same preparation.
        let sidecar = testing::mock(&testing::ready_script());
        let device = provider(&sidecar)
            .info(&epoch(), 0, call())
            .expect("idle prepare");
        assert_eq!(device.platform, "linux-x11");
        assert_eq!(sidecar.first().ops(), vec!["prepare", "info"]);

        // A settlement without a phase field is accepted: `info` is the proof.
        let sidecar = testing::mock(&[
            ("prepare", json!({"ok": true})),
            (
                "info",
                json!({"ok": true, "phase": "ready", "device": testing::device()}),
            ),
        ]);
        assert!(provider(&sidecar).info(&epoch(), 0, call()).is_ok());

        // A later `info` costs exactly one more probe, bounded by the ensure
        // budget — not by the prepare budget and not by a replayed probe.
        let sidecar = testing::mock(&testing::ready_script());
        let shower = sidecar.provider(Budgets {
            prepare: Duration::from_secs(5),
            ensure: Duration::from_millis(40),
            op: Duration::from_secs(5),
            ..testing::budgets()
        });
        assert!(shower.info(&epoch(), 0, call()).is_ok());
        assert_eq!(
            shower.info(&epoch(), 0, call()),
            Err(ComputerCodeV1::Timeout)
        );
        assert_eq!(
            sidecar.first().ops(),
            vec!["prepare", "info", "info", "cancel"]
        );

        // With no settlement at all, the prepare budget is what ends it.
        let sidecar = testing::mock(&[]);
        let shower = sidecar.provider(Budgets {
            prepare: Duration::from_millis(40),
            ensure: Duration::from_secs(5),
            ..testing::budgets()
        });
        let started = Instant::now();
        assert_eq!(
            shower.info(&epoch(), 0, call()),
            Err(ComputerCodeV1::Timeout)
        );
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_sidecar_that_is_not_ready_is_busy_never_a_success() {
        // Anything that touches the environment must be proven ready: a
        // provisioning sidecar gets no success invented for it.
        let mut script = testing::ready_script();
        script.push(("input", json!({"ok": true, "phase": "starting"})));
        let sidecar = testing::mock(&script);
        let shower = provider(&sidecar);
        assert_eq!(
            shower.apply_input(&epoch(), 0, &enter(), call()),
            Err(ComputerCodeV1::VirtualScreenBusy)
        );
        // The sidecar answered, so this is its own verdict and it stays up.
        assert_eq!(sidecar.first().shutdowns(), 0);
        drop(shower);

        // The same rule refuses a frame and a startup `info` that is not ready.
        let mut script = testing::ready_script();
        script.push(("frame", json!({"ok": true, "phase": "starting"})));
        let sidecar = testing::mock(&script);
        assert_eq!(
            provider(&sidecar).frame(&epoch(), 0, 640, 400, call()),
            Err(ComputerCodeV1::VirtualScreenBusy)
        );
        let sidecar = testing::mock(&[
            ("prepare", json!({"ok": true, "phase": "idle"})),
            (
                "info",
                json!({"ok": true, "phase": "starting", "device": testing::device()}),
            ),
        ]);
        assert_eq!(
            provider(&sidecar).info(&epoch(), 0, call()),
            Err(ComputerCodeV1::VirtualScreenBusy)
        );
    }

    #[test]
    fn a_moved_epoch_cancels_a_pending_operation_without_waiting_for_it() {
        let sidecar = testing::mock(&testing::ready_script());
        let shower = sidecar.provider(Budgets {
            // Long enough that only the epoch can end this wait in time.
            op: Duration::from_secs(30),
            ..testing::budgets()
        });
        let cancel = Arc::new(epoch());
        let worker = {
            let shower = Arc::clone(&shower);
            let cancel = Arc::clone(&cancel);
            std::thread::spawn(move || shower.apply_input(&cancel, 0, &enter(), call()))
        };
        // The sidecar is really holding the unanswered operation.
        let link = wait_for_op(&sidecar, "input");
        // The socket is replaced; the fenced operation cancels itself.
        cancel.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            worker.join().expect("operation thread"),
            Err(ComputerCodeV1::Cancelled)
        );
        assert!(link.ops().iter().any(|op| op == "cancel"));
        // `cancel` is exactly `{id, op}`: the adapter rejects unknown fields and
        // addresses its own single in-flight operation.
        for cancel in link.sent().iter().filter(|line| line["op"] == "cancel") {
            let mut keys: Vec<String> = cancel
                .as_object()
                .expect("cancel object")
                .keys()
                .cloned()
                .collect();
            keys.sort();
            assert_eq!(keys, vec!["id".to_owned(), "op".to_owned()]);
        }
        // A fenced operation is closed and reaped: a replacement socket must not
        // inherit work that may still be running on the old one.
        assert_eq!(link.shutdowns(), 1);
    }

    #[test]
    fn an_exit_mid_operation_fails_closed_and_leaves_no_sidecar() {
        let sidecar = testing::mock(&testing::ready_script());
        let shower = sidecar.provider(Budgets {
            op: Duration::from_secs(30),
            ..testing::budgets()
        });
        let worker = {
            let shower = Arc::clone(&shower);
            std::thread::spawn(move || {
                let epoch = epoch();
                shower.apply_input(&epoch, 0, &enter(), call())
            })
        };
        let link = wait_for_op(&sidecar, "input");
        link.mark_exited();
        assert_eq!(
            worker.join().expect("operation thread"),
            Err(ComputerCodeV1::VirtualScreenUnavailable),
            "an exited sidecar reported something other than a failure"
        );
        assert_eq!(link.shutdowns(), 1, "the exited sidecar was not reaped");
    }

    #[test]
    fn a_frame_keeps_the_source_geometry_and_the_encoded_size_apart() {
        let jpeg = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3];
        let sidecar = testing::mock(&[
            ("prepare", json!({"ok": true, "phase": "idle"})),
            (
                "info",
                json!({"ok": true, "phase": "ready", "device": testing::device()}),
            ),
            (
                "frame",
                json!({"ok": true, "phase": "ready", "frame": {
                    "width": 1280,
                    "height": 800,
                    "imageWidth": 640,
                    "imageHeight": 400,
                    "mimeType": "image/jpeg",
                    "data": STANDARD.encode(jpeg),
                    "capturedAt": 1_700_000_000_000u64,
                }}),
            ),
        ]);
        let (device, header, bytes) = provider(&sidecar)
            .frame(&epoch(), 0, 640, 400, call())
            .expect("frame");
        // The header is the encoded image; the device keeps the source screen.
        assert_eq!((header.width, header.height), (640, 400));
        assert_eq!((device.bounds.width, device.bounds.height), (1280, 800));
        assert_eq!(header.mime_type, Some(ComputerMimeTypeV1::Jpeg));
        // Scale is encoded/source, exactly as a physical helper reports it.
        assert_eq!(header.scale_millis, 500);
        assert_eq!(header.captured_at, 1_700_000_000_000);
        assert_eq!(header.total_bytes as usize, bytes.len());
        assert_eq!(bytes, jpeg);
        // The sidecar was asked for the exact bounded geometry, flat.
        let asked = sidecar
            .first()
            .sent()
            .into_iter()
            .find(|line| line["op"] == "frame")
            .expect("frame request");
        assert_eq!(asked["maxWidth"], 640);
        assert_eq!(asked["maxHeight"], 400);
        assert!(
            asked.get("frame").is_none(),
            "the frame request must be flat"
        );
    }

    #[test]
    fn a_bad_frame_is_refused_before_any_chunk_could_be_built() {
        let jpeg = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3];
        let png = b"\x89PNG\r\n\x1a\n\0\0".to_vec();
        for (case, frame) in [
            (
                "bad base64",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/jpeg", "data": "!!!not-base64!!!"}),
            ),
            (
                "wrong signature",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/jpeg", "data": STANDARD.encode(&png)}),
            ),
            (
                "unknown mime",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/webp", "data": STANDARD.encode(jpeg)}),
            ),
            (
                "short jpeg mime alias",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/jpg", "data": STANDARD.encode(jpeg)}),
            ),
            (
                "jpeg bytes declared as png",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/png", "data": STANDARD.encode(jpeg)}),
            ),
            (
                "png bytes declared as jpeg",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/jpeg", "data": STANDARD.encode(&png)}),
            ),
            (
                "jpeg trivial prefix only",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/jpeg", "data": STANDARD.encode([0xff, 0xd8])}),
            ),
            (
                "zero encoded width",
                json!({"imageWidth": 0, "imageHeight": 64, "mimeType": "image/jpeg", "data": STANDARD.encode(jpeg)}),
            ),
            (
                "oversized encoded payload",
                json!({
                    "imageWidth": 64,
                    "imageHeight": 64,
                    "mimeType": "image/jpeg",
                    "data": "A".repeat((u64::from(MAX_FRAME_BYTES).div_ceil(3) * 4 + 4) as usize),
                }),
            ),
            (
                "empty payload",
                json!({"imageWidth": 64, "imageHeight": 64, "mimeType": "image/jpeg", "data": ""}),
            ),
        ] {
            let sidecar = testing::mock(&[
                ("prepare", json!({"ok": true, "phase": "ready"})),
                (
                    "info",
                    json!({"ok": true, "phase": "ready", "device": testing::device()}),
                ),
                (
                    "frame",
                    json!({"ok": true, "phase": "ready", "frame": frame}),
                ),
            ]);
            assert_eq!(
                provider(&sidecar).frame(&epoch(), 0, 640, 400, call()),
                Err(ComputerCodeV1::CaptureFailed),
                "a frame with {case} was accepted"
            );
        }
    }

    #[test]
    fn a_png_frame_is_accepted_with_its_own_mime_type() {
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        let sidecar = testing::mock(&[
            ("prepare", json!({"ok": true, "phase": "ready"})),
            (
                "info",
                json!({"ok": true, "phase": "ready", "device": testing::device()}),
            ),
            (
                "frame",
                json!({"ok": true, "phase": "ready", "frame": {
                    "width": 1280, "height": 800, "imageWidth": 1280, "imageHeight": 800,
                    "mimeType": "image/png", "data": STANDARD.encode(&png), "capturedAt": 1_700_000_000_000u64,
                }}),
            ),
        ]);
        let (_, header, bytes) = provider(&sidecar)
            .frame(&epoch(), 0, 1280, 800, call())
            .expect("frame");
        assert_eq!(header.mime_type, Some(ComputerMimeTypeV1::Png));
        assert_eq!(header.scale_millis, 1000);
        assert_eq!(header.captured_at, 1_700_000_000_000);
        assert_eq!(bytes, png);
    }

    #[test]
    fn virtual_input_is_mapped_exactly_or_refused_never_approximated() {
        assert_eq!(
            shower_input(&ComputerInputV1::Pointer {
                x: 10,
                y: 20,
                button: Some(ComputerButtonV1::Left),
                action: ComputerActionV1::Click,
            }),
            Ok(json!({"type": "click", "x": 10, "y": 20, "button": "left", "count": 1}))
        );
        assert_eq!(
            shower_input(&ComputerInputV1::Wheel {
                x: 1,
                y: 2,
                delta: -3,
            }),
            Ok(json!({"type": "scroll", "x": 1, "y": 2, "deltaX": 0, "deltaY": -3}))
        );
        assert_eq!(
            shower_input(&ComputerInputV1::Key {
                key: loom_protocol::computer::ComputerKeyV1::Pageup,
            }),
            Ok(json!({"type": "key", "key": "PAGEUP"}))
        );
        assert_eq!(
            shower_input(&ComputerInputV1::Text {
                text: "hello".to_owned(),
            }),
            Ok(json!({"type": "text", "text": "hello"}))
        );

        // No hover exists, so a move is refused instead of becoming a click.
        assert_eq!(
            shower_input(&ComputerInputV1::Pointer {
                x: 1,
                y: 1,
                button: None,
                action: ComputerActionV1::Move,
            }),
            Err(ComputerCodeV1::InputUnsupported)
        );
        // A click without a button would have to invent one.
        assert_eq!(
            shower_input(&ComputerInputV1::Pointer {
                x: 1,
                y: 1,
                button: None,
                action: ComputerActionV1::Click,
            }),
            Err(ComputerCodeV1::InputUnsupported)
        );
        // Source pixels are non-negative; nothing is clamped into range.
        for (x, y) in [(-1, 0), (0, -1), (4097, 0)] {
            assert_eq!(
                shower_input(&ComputerInputV1::Pointer {
                    x,
                    y,
                    button: Some(ComputerButtonV1::Left),
                    action: ComputerActionV1::Click,
                }),
                Err(ComputerCodeV1::InputUnsupported),
                "{x},{y} was accepted"
            );
        }
        // Upstream allows 20 notches; 21 is refused, not clamped to 20.
        for delta in [21, -21] {
            assert_eq!(
                shower_input(&ComputerInputV1::Wheel { x: 0, y: 0, delta }),
                Err(ComputerCodeV1::InputUnsupported),
                "delta {delta} was accepted"
            );
        }
        assert_eq!(
            shower_input(&ComputerInputV1::Wheel {
                x: 0,
                y: 0,
                delta: 20,
            }),
            Ok(json!({"type": "scroll", "x": 0, "y": 0, "deltaX": 0, "deltaY": 20}))
        );
        // A standalone modifier is not a Shower key name.
        for key in [
            loom_protocol::computer::ComputerKeyV1::Shift,
            loom_protocol::computer::ComputerKeyV1::Ctrl,
            loom_protocol::computer::ComputerKeyV1::Alt,
            loom_protocol::computer::ComputerKeyV1::Meta,
        ] {
            assert_eq!(
                shower_input(&ComputerInputV1::Key { key }),
                Err(ComputerCodeV1::InputUnsupported)
            );
        }
        // Upstream types at most 1000 characters.
        assert_eq!(
            shower_input(&ComputerInputV1::Text {
                text: "a".repeat(MAX_SHOWER_TEXT + 1),
            }),
            Err(ComputerCodeV1::InputUnsupported)
        );
    }

    #[test]
    fn an_input_operation_sends_the_normalized_shape_and_a_release_drains_it() {
        let mut script = testing::ready_script();
        script.push(("input", json!({"ok": true, "phase": "ready"})));
        // A release is closed and carries no phase at all.
        script.push(("release", json!({"ok": true})));
        let sidecar = testing::mock(&script);
        let shower = provider(&sidecar);
        let epoch = epoch();
        shower
            .apply_input(&epoch, 0, &enter(), call())
            .expect("input");
        shower.release(&epoch, 0, call()).expect("release");
        let sent = sidecar.first().sent();
        let input = sent
            .iter()
            .find(|line| line["op"] == "input")
            .expect("input request");
        assert_eq!(input["input"], json!({"type": "key", "key": "ENTER"}));
        assert!(sent.iter().any(|line| line["op"] == "release"));
    }

    #[test]
    fn one_bounded_line_is_read_without_growing_past_the_cap() {
        let mut reader = BufReader::new(&b"{\"ok\":true}\n{\"ok\":false}\n"[..]);
        assert_eq!(
            read_line_capped(&mut reader, 64).as_deref(),
            Some(&b"{\"ok\":true}"[..])
        );
        assert_eq!(
            read_line_capped(&mut reader, 64).as_deref(),
            Some(&b"{\"ok\":false}"[..])
        );
        assert_eq!(read_line_capped(&mut reader, 64), None);
        // A line over the cap ends the link instead of being buffered.
        let mut oversized = BufReader::new(&b"aaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"[..]);
        assert_eq!(read_line_capped(&mut oversized, 8), None);
    }
}
