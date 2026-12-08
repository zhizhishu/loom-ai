//! Node-side computer device: the only place a physical desktop is touched.
//!
//! Opt-in is a Host-owned fact: both the interpreter and the helper script must
//! be absolute existing files passed as `--computer-python` / `--computer-helper`.
//! Without them nothing is advertised and every request is refused. Nothing in a
//! request can name a program, a path or an environment value.
//!
//! The wire contract is deliberately narrow (see `loom_protocol::computer`): the
//! node has no views, leases or consent state. The Host owns those. What the node
//! owns, and must own alone, is:
//!
//! * **serialization** — one `input` mutex spans admission, the request-identity
//!   commit and the OS call, so two events can never interleave;
//! * **identity before effect** — a request id is consumed *before* the helper
//!   runs, so a duplicate or replayed frame can never be applied twice;
//! * **drain on release** — `Release` takes the same mutex, so it cannot answer
//!   until every input this node accepted has finished;
//! * **bounded kill/reap** — every helper invocation is deadline-bounded and is
//!   killed and reaped on expiry, so a wedged helper cannot outlive the call;
//! * **epoch fencing, enforced not advisory** — a disconnect moves the epoch, and
//!   every call compares it (a) before it starts, (b) after it acquires the input
//!   gate, (c) immediately before it spawns a helper, and (d) on every poll while
//!   the helper runs. A cancelled helper is killed *and reaped* before the call
//!   returns, so a replaced socket can neither start a new injection nor leave an
//!   old one running;
//! * **no optimistic success** — an input whose outcome is unknown (timeout,
//!   cancellation, refusal) leaves the device *unproven*, and all further input is
//!   refused until a release from the current epoch proves cleanup.
//! * **an honest diagnosis** — the node keeps the exact reason a device refused
//!   (no display, a Wayland session, a missing backend library, a missing encoder,
//!   a failed capture) and answers `Info` from it. The wire can only carry one
//!   closed code, so the cause is never smuggled into a device id, a platform
//!   string or an advertisement the node cannot prove.
use crate::shower_provider::ShowerProvider;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loom_protocol::ClientMessage;
use loom_protocol::computer::{
    COMPUTER_VERSION, ComputerBoundsV1, ComputerCodeV1, ComputerDeviceV1, ComputerFrameChunkV1,
    ComputerFrameHeaderV1, ComputerInputV1, ComputerOpV1, ComputerReplyV1, ComputerRequestV1,
    ComputerSurfaceV1, MAX_CHUNK_BYTES, MAX_FRAME_BYTES, chunk_count, is_linux_platform,
    known_platform, platform_accepts_text,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Semaphore, mpsc};

/// One helper invocation, including its own kill/reap deadline.
const HELPER_DEADLINE: Duration = Duration::from_secs(5);
/// How often a live helper is polled against its deadline and its epoch.
const POLL_INTERVAL: Duration = Duration::from_millis(5);
/// Helper stdout bound: one JSON header plus one capture.
const MAX_STDOUT_BYTES: usize = 4 * 1024 + MAX_FRAME_BYTES as usize + 64;
/// Concurrent helper invocations this node will run.
const MAX_JOBS: usize = 4;
/// Request identities remembered for duplicate suppression.
const MAX_SEEN: usize = 64;
/// How long a capture-phase cause is remembered. A repeated `Info` then answers
/// the real reason instead of claiming a device whose every frame fails, and the
/// memory expires so a fixed environment recovers without restarting the node.
const CAPTURE_RETRY: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------
// Capability diagnosis
// ---------------------------------------------------------------------------
//
// A diagnosis travels on `Info` only, as the optional
// `loom_protocol::computer::ComputerDiagnosticsV1` field the protocol worker owns.
// Nothing here is smuggled into a device id, a platform string or an advertised
// version, and the closed [`ComputerCodeV1`] of the reply stays exactly what it
// already was for each failure.

/// Which desktop session this machine actually runs. Read from the ambient
/// environment at startup — never from a request — and used only to choose
/// between two honest refusals; it never grants anything.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SessionKind {
    X11,
    Wayland,
    Unknown,
}

/// `XDG_SESSION_TYPE` is the display manager's own statement and wins. A
/// `WAYLAND_DISPLAY` is a Wayland session even when XWayland also exported a
/// `DISPLAY`, because an X11 capture of XWayland sees only X11 clients: reporting
/// that root window as the user's desktop would be a fabricated capability.
fn session_kind(
    display: Option<&str>,
    wayland: Option<&str>,
    session_type: Option<&str>,
) -> SessionKind {
    let declared = session_type.map(str::trim).map(str::to_ascii_lowercase);
    if declared.as_deref() == Some("wayland") || wayland.is_some_and(|value| !value.is_empty()) {
        return SessionKind::Wayland;
    }
    if declared.as_deref() == Some("x11") || display.is_some_and(|value| !value.is_empty()) {
        return SessionKind::X11;
    }
    SessionKind::Unknown
}

fn ambient_session() -> SessionKind {
    let display = std::env::var("DISPLAY").ok();
    let wayland = std::env::var("WAYLAND_DISPLAY").ok();
    let session_type = std::env::var("XDG_SESSION_TYPE").ok();
    session_kind(
        display.as_deref(),
        wayland.as_deref(),
        session_type.as_deref(),
    )
}

/// The helper's own closed refusal tokens (`resources/computer/host_desktop.py`).
/// Matched here, never echoed, so no helper text can reach a log or a reply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HelperError {
    NoDisplay,
    UnsupportedBackend,
    EncoderUnavailable,
    CaptureFailed,
    SessionLocked,
    UnsupportedInput,
    InvalidRequest,
    /// Anything else proves nothing about the cause.
    Unknown,
}

impl HelperError {
    fn parse(value: Option<&str>) -> Self {
        match value {
            Some("no_display") => Self::NoDisplay,
            Some("unsupported_backend") => Self::UnsupportedBackend,
            Some("encoder_unavailable") => Self::EncoderUnavailable,
            Some("capture_failed") => Self::CaptureFailed,
            Some("session_locked") => Self::SessionLocked,
            Some("unsupported_input") => Self::UnsupportedInput,
            Some("invalid_request") => Self::InvalidRequest,
            _ => Self::Unknown,
        }
    }
}

/// One helper refusal: the closed wire code this node answers with, plus the
/// helper's own token. Nothing carries the token across the wire, so it only ever
/// decides this node's own diagnosis — never the code, which stays exactly what
/// the closed set already spelled for the same failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HelperRefusal {
    code: ComputerCodeV1,
    error: HelperError,
}

impl From<ComputerCodeV1> for HelperRefusal {
    fn from(code: ComputerCodeV1) -> Self {
        Self {
            code,
            error: HelperError::Unknown,
        }
    }
}

/// One closed diagnosis of the physical device, in this node's own vocabulary.
///
/// It keeps two promises: it names the exact cause this node observed, and it
/// maps that cause onto the most truthful code the closed wire set allows, so a
/// headless box, a Wayland session, a missing `libX11`, a missing Pillow and a
/// failed capture are not one indistinguishable refusal.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Capability {
    /// The device answered and its last capture succeeded.
    Ready,
    /// The operator configured no interpreter and helper.
    NotConfigured,
    /// No X11 display and no Wayland session: a headless machine.
    NoDisplay,
    /// A Wayland session. This node has no Wayland capture backend and never
    /// reports an X11/XWayland root as the user's desktop.
    WaylandSession,
    /// The backend cannot run here: no libX11/libXtst, or an unusable pixel
    /// format.
    UnsupportedBackend,
    /// Pillow is not importable, so no PNG can be encoded.
    MissingEncoder,
    /// The display answered but the capture itself failed.
    CaptureFailed,
    /// The Windows session has no drawable virtual screen.
    SessionLocked,
    /// The requested input has no exact backend equivalent.
    UnsupportedInput,
    /// The helper did not answer inside its deadline.
    Timeout,
    /// The helper could not be started, or answered outside its contract.
    HelperUnavailable,
}

impl Capability {
    /// The one code this cause answers with, or `None` when it is not a refusal.
    pub(crate) fn code(self) -> Option<ComputerCodeV1> {
        match self {
            Self::Ready => None,
            Self::NotConfigured => Some(ComputerCodeV1::Unsupported),
            // The closed code set cannot spell "headless" apart from "Wayland" or
            // "libX11 missing"; all three mean this node has no usable backend,
            // which is exactly `computer_backend_unavailable`.
            Self::NoDisplay | Self::WaylandSession | Self::UnsupportedBackend => {
                Some(ComputerCodeV1::BackendUnavailable)
            }
            Self::MissingEncoder => Some(ComputerCodeV1::EncoderUnavailable),
            Self::CaptureFailed => Some(ComputerCodeV1::CaptureFailed),
            Self::SessionLocked => Some(ComputerCodeV1::SessionLocked),
            Self::UnsupportedInput => Some(ComputerCodeV1::InputUnsupported),
            Self::Timeout => Some(ComputerCodeV1::Timeout),
            Self::HelperUnavailable => Some(ComputerCodeV1::BackendUnavailable),
        }
    }

    /// The refusal code, or `Ok` when the device is proven.
    pub(crate) fn refusal(self) -> ComputerCodeV1 {
        self.code().unwrap_or(ComputerCodeV1::Ok)
    }

    /// Stable operator token: closed, non-empty, never taken from a request.
    pub(crate) fn token(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::NotConfigured => "not_configured",
            Self::NoDisplay => "no_display",
            Self::WaylandSession => "wayland_session",
            Self::UnsupportedBackend => "unsupported_backend",
            Self::MissingEncoder => "encoder_unavailable",
            Self::CaptureFailed => "capture_failed",
            Self::SessionLocked => "session_locked",
            Self::UnsupportedInput => "unsupported_input",
            Self::Timeout => "helper_timeout",
            Self::HelperUnavailable => "helper_unavailable",
        }
    }
}

/// A Wayland session is its own answer: the helper's missing X11 backend is a
/// consequence of it, not a separate finding.
fn no_backend(session: SessionKind, fallback: Capability) -> Capability {
    if session == SessionKind::Wayland {
        Capability::WaylandSession
    } else {
        fallback
    }
}

/// One observed refusal, from the helper's token when it reported one and from
/// the closed code otherwise.
fn capability_of(
    error: Option<HelperError>,
    code: ComputerCodeV1,
    session: SessionKind,
) -> Capability {
    match error {
        Some(HelperError::NoDisplay) => no_backend(session, Capability::NoDisplay),
        Some(HelperError::UnsupportedBackend) => {
            no_backend(session, Capability::UnsupportedBackend)
        }
        Some(HelperError::EncoderUnavailable) => Capability::MissingEncoder,
        Some(HelperError::CaptureFailed) => Capability::CaptureFailed,
        Some(HelperError::SessionLocked) => Capability::SessionLocked,
        Some(HelperError::UnsupportedInput) => Capability::UnsupportedInput,
        Some(HelperError::InvalidRequest) => Capability::HelperUnavailable,
        Some(HelperError::Unknown) | None => {
            if code == ComputerCodeV1::BackendUnavailable {
                no_backend(session, Capability::HelperUnavailable)
            } else {
                capability_of_code(code)
            }
        }
    }
}

fn capability_of_code(code: ComputerCodeV1) -> Capability {
    match code {
        ComputerCodeV1::Ok => Capability::Ready,
        ComputerCodeV1::Unsupported => Capability::NotConfigured,
        ComputerCodeV1::EncoderUnavailable => Capability::MissingEncoder,
        ComputerCodeV1::CaptureFailed => Capability::CaptureFailed,
        ComputerCodeV1::SessionLocked => Capability::SessionLocked,
        ComputerCodeV1::InputUnsupported => Capability::UnsupportedInput,
        ComputerCodeV1::Timeout => Capability::Timeout,
        // Nothing else proves *which* backend gap it was, so it is reported as
        // a backend that is not available rather than guessed at.
        _ => Capability::HelperUnavailable,
    }
}

/// The node's own structured answer to "what can this device really do right now".
///
/// `Info` carries it across the wire as
/// [`loom_protocol::computer::ComputerDiagnosticsV1`] (the protocol worker owns
/// that type and its constructors). It is what the node logs for its operator and
/// what every `Info` refusal is derived from; nothing here is smuggled into a
/// device id, a platform string or a version.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CapabilityDiagnostics {
    /// What this node can prove about its physical device.
    pub(crate) physical: Capability,
    /// The wire code an `Info` answers with for that state (`ok` when ready).
    pub(crate) code: &'static str,
    /// Exactly what `Hello` advertises: empty means no computer at all.
    pub(crate) advertised: Vec<u32>,
    /// True when a trusted virtual screen is configured. It is a second,
    /// independent device and is never advertised on the physical one's behalf.
    pub(crate) virtual_screen: bool,
}

impl CapabilityDiagnostics {
    /// The wire shape. Tokens are the closed, stable spellings of [`Capability`]
    /// and [`loom_protocol::computer::ComputerCodeV1`]; no request value, path or
    /// device id can appear in either.
    pub(crate) fn wire(&self) -> loom_protocol::computer::ComputerDiagnosticsV1 {
        loom_protocol::computer::ComputerDiagnosticsV1 {
            physical: self.physical.token().to_owned(),
            code: self.code.to_owned(),
            advertised: self.advertised.clone(),
            virtual_screen: self.virtual_screen,
        }
    }
}

/// The last thing this node proved about its physical device. Only
/// [`Capability::Ready`] is a capability claim; every other variant is a refusal
/// this node observed itself.
#[derive(Clone, Copy, Debug)]
struct Diagnosis {
    /// The device itself. A capture-phase cause is deliberately *not* stored here:
    /// it is a fact about one frame, and it expires.
    device: Capability,
    /// A capture-phase cause and when it was seen. A timeout or an input refusal
    /// never lands here: it proves nothing about the device.
    capture: Option<(Capability, Instant)>,
}

impl Diagnosis {
    #[cfg(test)]
    fn ready() -> Self {
        Self {
            device: Capability::Ready,
            capture: None,
        }
    }

    fn observe(&mut self, capability: Capability, at: Instant) {
        match capability {
            // A capture-phase cause is a memory of why the last frame failed. It
            // never overwrites what the device itself proved, so an expired
            // memory cannot leave a stale cause in the report.
            Capability::MissingEncoder | Capability::CaptureFailed => {
                self.capture = Some((capability, at));
            }
            Capability::Ready => {
                self.device = Capability::Ready;
                self.capture = None;
            }
            // These prove nothing about the device itself.
            Capability::Timeout | Capability::HelperUnavailable | Capability::UnsupportedInput => {}
            other => {
                self.device = other;
                self.capture = None;
            }
        }
    }

    /// The current state: a live capture-phase cause is the honest answer, and an
    /// expired one is simply not part of the diagnosis any more.
    fn physical(&self, now: Instant) -> Capability {
        self.capture_cause(now).unwrap_or(self.device)
    }

    fn capture_cause(&self, now: Instant) -> Option<Capability> {
        let (capability, seen) = self.capture?;
        capture_is_current(seen, CAPTURE_RETRY, now).then_some(capability)
    }
}

/// Pure, so a test proves the window without waiting for it.
fn capture_is_current(seen: Instant, window: Duration, now: Instant) -> bool {
    now.saturating_duration_since(seen) < window
}

/// The one request that is pure cleanup: it presses nothing and is therefore never
/// refused by a capability decision.
fn is_cleanup_request(request: &Value) -> bool {
    request.get("op").and_then(Value::as_str) == Some("release")
}

/// Absolute interpreter plus absolute script. Owned by the operator's command
/// line; a request can never change either field.
#[derive(Clone, Debug)]
struct HelperLaunch {
    python: PathBuf,
    script: PathBuf,
}

/// One helper invocation. Injectable so the safety invariants — cancellation,
/// kill/reap, single injection — are provable without a display; production
/// always uses [`ProcessHelper`]. Every implementation must honour `cancel`:
/// it is not advisory.
trait HelperRunner: Send + Sync {
    /// The one invocation shape. The refusal carries this call's own closed code and
    /// the helper's own token beside it, so no cause is ever kept in state a
    /// concurrent invocation could overwrite.
    fn run(
        &self,
        request: &Value,
        cancel: &AtomicU64,
        epoch: u64,
        deadline: Duration,
    ) -> Result<(Value, Vec<u8>), HelperRefusal>;
}

struct ProcessHelper {
    launch: HelperLaunch,
}

impl HelperRunner for ProcessHelper {
    fn run(
        &self,
        request: &Value,
        cancel: &AtomicU64,
        epoch: u64,
        deadline: Duration,
    ) -> Result<(Value, Vec<u8>), HelperRefusal> {
        run_helper(&self.launch, request, cancel, epoch, deadline)
    }
}

pub(crate) struct ComputerHost {
    helper: Option<Arc<dyn HelperRunner>>,
    /// The optional virtual screen, configured from the operator's environment
    /// alone. It is a second, independent device: a virtual request never falls
    /// back to the physical helper, and a physical request never reaches it.
    shower: Option<Arc<ShowerProvider>>,
    /// Empty unless the startup metadata probe succeeded on a known backend.
    advertised: Vec<u32>,
    platform: String,
    /// Held across admission, identity commit and the OS call.
    input: StdMutex<()>,
    /// Request ids already applied. Bounded; never persisted.
    seen: StdMutex<VecDeque<String>>,
    /// The current socket generation. Every helper call compares it before it
    /// starts, after it takes the input gate, immediately before it spawns and
    /// on every poll while it runs.
    epoch: AtomicU64,
    /// True while the device may hold physical state from an input whose outcome
    /// was never confirmed. Input stays refused until a release clears it.
    unproven: AtomicBool,
    jobs: Arc<Semaphore>,
    /// The desktop session observed at startup. A Wayland session is refused as
    /// itself instead of being reported as an X11 device.
    session: SessionKind,
    /// What this node last proved about the physical device. The wire cannot
    /// carry it; the log reports it and `Info` answers from it.
    diagnosis: StdMutex<Diagnosis>,
}

impl ComputerHost {
    /// Build the host from the operator's flags. The metadata probe runs once
    /// here: a node only advertises the transport after its own device answered,
    /// so a headless Linux box reports no screen instead of inventing one.
    pub(crate) fn open(helper: Option<PathBuf>, python: Option<PathBuf>) -> Arc<Self> {
        // Trusted operator configuration only: this reads the six
        // `LOOM_SHOWER_*` values and never anything from a request.
        let shower = ShowerProvider::open_from_env();
        let launch = match (helper, python) {
            (Some(script), Some(python))
                if script.is_absolute()
                    && script.is_file()
                    && python.is_absolute()
                    && python.is_file() =>
            {
                Some(HelperLaunch { python, script })
            }
            (None, None) => None,
            _ => {
                eprintln!(
                    "loom-node: computer disabled; --computer-helper and --computer-python must both be absolute existing files"
                );
                None
            }
        };
        let mut platform = String::new();
        let mut advertised = Vec::new();
        let configured = shower.is_some();
        // Read once, from the operator's environment: a Wayland session is never
        // reported as an X11 desktop, and nothing here is taken from a request.
        let session = ambient_session();
        let helper: Option<Arc<dyn HelperRunner>> =
            launch.map(|launch| Arc::new(ProcessHelper { launch }) as Arc<dyn HelperRunner>);
        let mut physical = if helper.is_some() {
            Capability::HelperUnavailable
        } else {
            Capability::NotConfigured
        };
        if let Some(runner) = helper.as_ref() {
            // Startup has no socket yet, so the probe runs against a token that
            // never moves; it is still bounded by its own deadline.
            let token = AtomicU64::new(0);
            match probe(runner.as_ref(), &token, 0) {
                // An X11 metadata answer is not a desktop claim on a Wayland
                // session: an X11 capture of XWayland sees only X11 clients, so
                // reporting it would be a fabricated capability.
                Ok(device)
                    if is_linux_platform(&device.platform) && session == SessionKind::Wayland =>
                {
                    physical = Capability::WaylandSession;
                }
                Ok(device) => {
                    platform = device.platform;
                    advertised.push(COMPUTER_VERSION);
                    physical = Capability::Ready;
                }
                Err(refusal) => {
                    physical = capability_of(Some(refusal.error), refusal.code, session);
                }
            }
        }
        let host = Arc::new(Self {
            helper,
            shower,
            // A configured virtual screen is advertised on its own: a node with
            // no physical helper still offers it, and neither device is ever
            // advertised on the other's behalf.
            advertised: advertisement(!advertised.is_empty(), configured),
            platform,
            input: StdMutex::new(()),
            seen: StdMutex::new(VecDeque::new()),
            epoch: AtomicU64::new(0),
            unproven: AtomicBool::new(false),
            jobs: Arc::new(Semaphore::new(MAX_JOBS)),
            session,
            diagnosis: StdMutex::new(Diagnosis {
                device: physical,
                capture: None,
            }),
        });
        // The one place the node states what it can really do. The wire has no
        // field for it, so the operator gets the exact cause instead of an empty
        // advertisement with no reason attached.
        let diagnostics = host.capability_diagnostics();
        let report = serde_json::to_string(&diagnostics).unwrap_or_default();
        if diagnostics.physical == Capability::Ready {
            eprintln!("loom-node: computer {report}");
        } else if diagnostics.advertised.is_empty() {
            eprintln!(
                "loom-node: computer unavailable ({}: {}); not advertised; {report}",
                diagnostics.code,
                diagnostics.physical.token()
            );
        } else {
            // The physical device is refused while a configured virtual screen is
            // still offered on its own: one device is never advertised on the
            // other's behalf.
            eprintln!(
                "loom-node: computer unavailable ({}: {}); virtual screen advertised separately; {report}",
                diagnostics.code,
                diagnostics.physical.token()
            );
        }
        host
    }

    #[cfg(test)]
    fn with_runner(helper: Arc<dyn HelperRunner>, platform: &str) -> Arc<Self> {
        Self::with_runner_session(helper, platform, SessionKind::X11)
    }

    #[cfg(test)]
    fn with_runner_session(
        helper: Arc<dyn HelperRunner>,
        platform: &str,
        session: SessionKind,
    ) -> Arc<Self> {
        Arc::new(Self {
            helper: Some(helper),
            shower: None,
            advertised: vec![COMPUTER_VERSION],
            platform: platform.to_owned(),
            input: StdMutex::new(()),
            seen: StdMutex::new(VecDeque::new()),
            epoch: AtomicU64::new(0),
            unproven: AtomicBool::new(false),
            jobs: Arc::new(Semaphore::new(MAX_JOBS)),
            session,
            diagnosis: StdMutex::new(Diagnosis::ready()),
        })
    }

    /// A host with both devices, so the tests can prove the routing barrier in
    /// both directions without an operator environment or a real helper.
    #[cfg(test)]
    fn with_devices(
        helper: Option<Arc<dyn HelperRunner>>,
        shower: Option<Arc<ShowerProvider>>,
        platform: &str,
    ) -> Arc<Self> {
        let physical = helper.is_some();
        let virtual_screen = shower.is_some();
        Arc::new(Self {
            helper,
            shower,
            advertised: advertisement(physical, virtual_screen),
            platform: platform.to_owned(),
            input: StdMutex::new(()),
            seen: StdMutex::new(VecDeque::new()),
            epoch: AtomicU64::new(0),
            unproven: AtomicBool::new(false),
            jobs: Arc::new(Semaphore::new(MAX_JOBS)),
            session: SessionKind::X11,
            diagnosis: StdMutex::new(Diagnosis {
                device: if physical {
                    Capability::Ready
                } else {
                    Capability::NotConfigured
                },
                capture: None,
            }),
        })
    }

    /// Announced in `Hello`. Empty means "no computer", never "unknown".
    pub(crate) fn advertised_versions(&self) -> Vec<u32> {
        self.advertised.clone()
    }

    /// What this node can prove about its own device, as one structured value.
    ///
    /// The wire has no field for it (`Hello` carries the versions and the reply
    /// types are closed), so this is what the node logs and what an `Info`
    /// refusal code is derived from. A capture-phase cause this node proved is
    /// reported here rather than a capability it does not have.
    pub(crate) fn capability_diagnostics(&self) -> CapabilityDiagnostics {
        let physical = self
            .diagnosis
            .lock()
            .map(|state| state.physical(Instant::now()))
            .unwrap_or(Capability::HelperUnavailable);
        CapabilityDiagnostics {
            physical,
            code: physical.refusal().code(),
            advertised: self.advertised.clone(),
            virtual_screen: self.shower.is_some(),
        }
    }

    /// A capture-phase cause this node proved recently, if any.
    fn proved_capture_cause(&self) -> Option<Capability> {
        self.diagnosis
            .lock()
            .ok()
            .and_then(|state| state.capture_cause(Instant::now()))
    }

    /// Remember what one observation proved about the physical device.
    fn remember(&self, capability: Capability) {
        if let Ok(mut state) = self.diagnosis.lock() {
            state.observe(capability, Instant::now());
        }
    }

    /// The one place a physical `Info` reply carries this node's own structured
    /// diagnosis: success, refusal, or a refusal made before any helper ran.
    fn diagnose_reply(&self, reply: &mut ComputerReplyV1) {
        reply.diagnostics = Some(self.capability_diagnostics().wire());
    }

    /// Attach the diagnosis only for an `Info`, which is where this node states
    /// what it can prove. Other operations keep the `refusal`/`frame` shape.
    fn diagnose_info(&self, request: &ComputerRequestV1, reply: &mut ComputerReplyV1) {
        if matches!(request.op, ComputerOpV1::Info {}) {
            self.diagnose_reply(reply);
        }
    }

    /// A new socket owns a new epoch. Moving it is what cancels: every running
    /// helper polls it, and every queued request re-checks it before starting.
    /// The virtual screen is fenced by the same counter and cancels itself from
    /// its own operation thread, so this never blocks the session loop on a pipe.
    pub(crate) fn disconnect(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }

    /// Accept one closed operation. Work runs on the blocking pool so a capture
    /// never stalls the session loop, and no output crosses a replaced socket.
    pub(crate) fn handle(
        self: &Arc<Self>,
        request: ComputerRequestV1,
        output: mpsc::Sender<ClientMessage>,
    ) {
        // The epoch of the socket this request arrived on.
        let epoch = self.epoch.load(Ordering::SeqCst);
        // A virtual request is answered by the virtual screen alone: this runs
        // before the physical helper is even considered, so an unavailable
        // physical device never hides a configured virtual one. There is no
        // fallback in either direction.
        if matches!(request.surface.as_ref(), Some(ComputerSurfaceV1::Virtual)) {
            self.handle_virtual(request, epoch, output);
            return;
        }
        if self.helper.is_none() {
            let mut reply =
                ComputerReplyV1::refusal(&request.request_id, ComputerCodeV1::Unsupported);
            self.diagnose_info(&request, &mut reply);
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        }
        if request.validate().is_err() {
            let mut reply =
                ComputerReplyV1::refusal(&request.request_id, ComputerCodeV1::InvalidRequest);
            self.diagnose_info(&request, &mut reply);
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        }
        let Ok(permit) = self.jobs.clone().try_acquire_owned() else {
            let mut reply = ComputerReplyV1::refusal(&request.request_id, ComputerCodeV1::Busy);
            self.diagnose_info(&request, &mut reply);
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        };
        let host = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            // Never start work for a socket that was replaced while queued.
            if host.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            let result = host.execute(&request, epoch);
            host.deliver(output, epoch, result);
        });
    }

    /// The virtual route. Nothing here touches the physical helper, and a node
    /// with no configured virtual screen refuses instead of substituting one.
    fn handle_virtual(
        self: &Arc<Self>,
        request: ComputerRequestV1,
        epoch: u64,
        output: mpsc::Sender<ClientMessage>,
    ) {
        let Some(shower) = self.shower.clone() else {
            let reply = ComputerReplyV1::refusal(
                &request.request_id,
                ComputerCodeV1::VirtualScreenUnavailable,
            );
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        };
        if request.validate().is_err() {
            let reply =
                ComputerReplyV1::refusal(&request.request_id, ComputerCodeV1::InvalidRequest);
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        }
        // Anchored at admission, before the permit and the blocking pool: the
        // whole virtual operation — queue, prepare, the one action, cancel, close
        // and reap — has to fit in this one deadline.
        let admitted = shower.admission_deadline();
        // The node's own replay memory is shared with the physical path: an
        // input or release identity is consumed before the sidecar can act on
        // it, so a replayed frame can never be applied twice.
        let Ok(permit) = self.jobs.clone().try_acquire_owned() else {
            // The virtual screen has its own busy code: a saturated node must not
            // be reported as a physical-device refusal.
            let reply =
                ComputerReplyV1::refusal(&request.request_id, ComputerCodeV1::VirtualScreenBusy);
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        };
        let consumes_identity = matches!(
            &request.op,
            ComputerOpV1::Input { .. } | ComputerOpV1::Release {}
        );
        if consumes_identity && !self.consume(&request.request_id) {
            let reply =
                ComputerReplyV1::refusal(&request.request_id, ComputerCodeV1::InvalidRequest);
            let _ = output.try_send(ClientMessage::ComputerReply { reply });
            return;
        }
        let host = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            if host.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            // The single budget for this operation is anchored before the permit
            // and the blocking pool, so queueing here and every phase wait inside
            // the provider are charged to the caller's own deadline instead of
            // hiding outside it.
            let result = shower.execute(&host.epoch, epoch, &request, admitted);
            host.deliver(output, epoch, result);
        });
    }

    /// Send one reply and, for a capture, every chunk. The epoch is re-checked
    /// before the reply and before each frame, so a replaced socket never
    /// receives a capture that was admitted on the previous one.
    fn deliver(
        &self,
        output: mpsc::Sender<ClientMessage>,
        epoch: u64,
        result: (
            ComputerReplyV1,
            Option<(String, ComputerFrameHeaderV1, Vec<u8>)>,
        ),
    ) {
        if self.epoch.load(Ordering::SeqCst) != epoch {
            return;
        }
        let (reply, capture) = result;
        if output
            .blocking_send(ClientMessage::ComputerReply { reply })
            .is_err()
        {
            return;
        }
        let Some((request_id, header, bytes)) = capture else {
            return;
        };
        for (index, slice) in bytes.chunks(header.chunk_bytes as usize).enumerate() {
            if self.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            let chunk = ComputerFrameChunkV1 {
                version: COMPUTER_VERSION,
                request_id: request_id.clone(),
                seq: (index as u32).saturating_add(1),
                data: STANDARD.encode(slice),
            };
            if output
                .blocking_send(ClientMessage::ComputerFrameChunk { chunk })
                .is_err()
            {
                return;
            }
        }
    }

    /// Returns the reply plus, for a capture, the id, header and pixels.
    #[allow(clippy::type_complexity)]
    fn execute(
        &self,
        request: &ComputerRequestV1,
        epoch: u64,
    ) -> (
        ComputerReplyV1,
        Option<(String, ComputerFrameHeaderV1, Vec<u8>)>,
    ) {
        let request_id = request.request_id.clone();
        match &request.op {
            ComputerOpV1::Info {} => match self.info(epoch) {
                Ok(device) => {
                    let mut reply = ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok);
                    reply.device = Some(device);
                    self.diagnose_reply(&mut reply);
                    (reply, None)
                }
                Err(code) => {
                    let mut reply = ComputerReplyV1::refusal(&request_id, code);
                    self.diagnose_reply(&mut reply);
                    (reply, None)
                }
            },
            ComputerOpV1::Frame {
                max_width,
                max_height,
            } => match self.frame(epoch, *max_width, *max_height) {
                Ok((device, header, png)) => {
                    let mut reply = ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok);
                    reply.device = Some(device);
                    reply.frame = Some(header);
                    (reply, Some((request_id, header, png)))
                }
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
            ComputerOpV1::Input { input } => match self.apply_input(epoch, &request_id, input) {
                Ok(()) => (
                    ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok),
                    None,
                ),
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
            ComputerOpV1::Release {} => match self.release(epoch, &request_id) {
                Ok(()) => (
                    ComputerReplyV1::refusal(&request_id, ComputerCodeV1::Ok),
                    None,
                ),
                Err(code) => (ComputerReplyV1::refusal(&request_id, code), None),
            },
        }
    }

    fn run(
        &self,
        request: &Value,
        epoch: u64,
        deadline: Duration,
    ) -> Result<(Value, Vec<u8>), HelperRefusal> {
        // Fail closed on a session this backend cannot see, at the one place every
        // device operation goes through: an X11 metadata answer or capture of
        // XWayland is not the user's desktop, and nothing may be injected into it.
        // `release` is the single exception — a held button or key outlives every
        // capability decision, so cleanup always reaches the backend.
        if self.session == SessionKind::Wayland && !is_cleanup_request(request) {
            return Err(HelperRefusal {
                code: ComputerCodeV1::BackendUnavailable,
                error: HelperError::UnsupportedBackend,
            });
        }
        let runner = self
            .helper
            .clone()
            .ok_or(HelperRefusal::from(ComputerCodeV1::Unsupported))?;
        runner.run(request, &self.epoch, epoch, deadline)
    }

    fn info(&self, epoch: u64) -> Result<ComputerDeviceV1, ComputerCodeV1> {
        // A capture-phase cause this node already proved is the honest answer. A
        // device whose every frame fails is not a working device, and saying so
        // here is the only place this node can say *why* before a capture is
        // attempted. It expires, so a fixed environment recovers by itself.
        if let Some(capture) = self.proved_capture_cause() {
            return Err(capture.refusal());
        }
        let (header, body) = match self.run(&json!({"op": "info"}), epoch, HELPER_DEADLINE) {
            Ok(answer) => answer,
            Err(refusal) => {
                // The code is what goes on the wire; this call's own token is what
                // names the exact cause. Nothing is kept in shared state.
                self.remember(capability_of(
                    Some(refusal.error),
                    refusal.code,
                    self.session,
                ));
                return Err(refusal.code);
            }
        };
        if !body.is_empty() {
            return Err(ComputerCodeV1::InvalidRequest);
        }
        let device = device_from(&header)?;
        // An X11 metadata answer is not a desktop claim on a Wayland session:
        // an X11 capture sees only X11 clients, so it is refused as Wayland
        // instead of being reported as a capability this node does not have.
        if is_linux_platform(&device.platform) && self.session == SessionKind::Wayland {
            let capability = Capability::WaylandSession;
            self.remember(capability);
            return Err(capability.refusal());
        }
        self.remember(Capability::Ready);
        Ok(device)
    }

    fn frame(
        &self,
        epoch: u64,
        max_width: u32,
        max_height: u32,
    ) -> Result<(ComputerDeviceV1, ComputerFrameHeaderV1, Vec<u8>), ComputerCodeV1> {
        let outcome = self.capture(epoch, max_width, max_height);
        match outcome {
            Ok(frame) => {
                // A real frame is the only proof that clears a remembered
                // capture-phase cause.
                self.remember(Capability::Ready);
                Ok(frame)
            }
            Err(refusal) => {
                self.remember(capability_of(
                    Some(refusal.error),
                    refusal.code,
                    self.session,
                ));
                Err(refusal.code)
            }
        }
    }

    fn capture(
        &self,
        epoch: u64,
        max_width: u32,
        max_height: u32,
    ) -> Result<(ComputerDeviceV1, ComputerFrameHeaderV1, Vec<u8>), HelperRefusal> {
        let (header, png) = self.run(
            &json!({"op":"capture","consent":true,"maxWidth":max_width,"maxHeight":max_height}),
            epoch,
            HELPER_DEADLINE,
        )?;
        if png.is_empty() || png.len() > MAX_FRAME_BYTES as usize {
            return Err(ComputerCodeV1::CaptureFailed.into());
        }
        let device = device_from(&header)?;
        let width = header
            .get("width")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .ok_or(ComputerCodeV1::CaptureFailed)?;
        let height = header
            .get("height")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .ok_or(ComputerCodeV1::CaptureFailed)?;
        let scale_millis = header
            .get("scale")
            .and_then(Value::as_f64)
            .map(|scale| (scale * 1000.0).round().clamp(1.0, 16_000.0) as u32)
            .unwrap_or(1000);
        let captured_at = header
            .get("capturedAt")
            .and_then(Value::as_u64)
            .filter(|value| *value > 0)
            .unwrap_or_else(now_ms);
        let total_bytes = png.len() as u32;
        let chunk_bytes = MAX_CHUNK_BYTES;
        let count = chunk_count(total_bytes, chunk_bytes)?;
        let frame = ComputerFrameHeaderV1 {
            width,
            height,
            scale_millis,
            captured_at,
            chunk_bytes,
            chunk_count: u32::try_from(count).map_err(|_| ComputerCodeV1::CaptureFailed)?,
            total_bytes,
            // Absent means PNG, which is exactly what the physical helper
            // emits; the virtual screen declares its own encoding.
            mime_type: None,
        };
        frame.validate()?;
        Ok((device, frame, png))
    }

    fn apply_input(
        &self,
        epoch: u64,
        request_id: &str,
        input: &ComputerInputV1,
    ) -> Result<(), ComputerCodeV1> {
        // The mutex spans admission, identity and the OS call: input is
        // serialized and a concurrent `Release` cannot answer in between.
        let _gate = self.input.lock().map_err(|_| ComputerCodeV1::Busy)?;
        // (b) A request that waited here while the socket was replaced must never
        // start an injection on the new socket's device.
        if self.epoch.load(Ordering::SeqCst) != epoch {
            return Err(ComputerCodeV1::Cancelled);
        }
        // Prior physical state must be proven clean before new input is admitted.
        if self.unproven.load(Ordering::SeqCst) {
            return Err(ComputerCodeV1::ReleaseUnconfirmed);
        }
        // A text the backend cannot encode is refused before anything is sent.
        if let ComputerInputV1::Text { text } = input {
            platform_accepts_text(&self.platform, text)?;
        }
        // Consume the identity BEFORE the effect: a replay cannot apply twice,
        // even if the reply for the first attempt was lost.
        if !self.consume(request_id) {
            return Err(ComputerCodeV1::InvalidRequest);
        }
        // Pessimistic: from here on the device may hold state, so only a
        // confirmed helper answer clears this flag again.
        self.unproven.store(true, Ordering::SeqCst);
        // (c) `run_helper` re-checks the epoch immediately before spawning, and
        // (d) polls it while the helper runs.
        match self.run(&input_wire(input), epoch, HELPER_DEADLINE) {
            Ok((header, body))
                if body.is_empty() && header.get("ok").and_then(Value::as_bool) == Some(true) =>
            {
                self.unproven.store(false, Ordering::SeqCst);
                Ok(())
            }
            // Any other outcome — refusal, timeout, cancellation — leaves the
            // device unproven, so no later input is admitted on a guess.
            Ok(_) => Err(ComputerCodeV1::InputFailed),
            Err(refusal) => Err(refusal.code),
        }
    }

    fn release(&self, epoch: u64, request_id: &str) -> Result<(), ComputerCodeV1> {
        // Taking the input mutex *is* the drain: no input this node accepted can
        // still be mid-call, so a successful helper release is real evidence.
        let _gate = self.input.lock().map_err(|_| ComputerCodeV1::Busy)?;
        if self.epoch.load(Ordering::SeqCst) != epoch {
            return Err(ComputerCodeV1::Cancelled);
        }
        if !self.consume(request_id) {
            return Err(ComputerCodeV1::InvalidRequest);
        }
        let (header, body) = self
            .run(&json!({"op": "release"}), epoch, HELPER_DEADLINE)
            .map_err(|refusal| refusal.code)?;
        if !body.is_empty() || header.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(ComputerCodeV1::ReleaseUnconfirmed);
        }
        // Only a confirmed release proves the device is clean again.
        self.unproven.store(false, Ordering::SeqCst);
        Ok(())
    }

    fn consume(&self, request_id: &str) -> bool {
        let Ok(mut seen) = self.seen.lock() else {
            return false;
        };
        if seen.iter().any(|id| id == request_id) {
            return false;
        }
        seen.push_back(request_id.to_owned());
        while seen.len() > MAX_SEEN {
            seen.pop_front();
        }
        true
    }
}

/// What `Hello` advertises. Each device stands on its own: a configured virtual
/// screen is offered even when the physical helper is absent, and nothing is
/// announced twice.
pub(crate) fn advertisement(physical: bool, virtual_screen: bool) -> Vec<u32> {
    if physical || virtual_screen {
        vec![COMPUTER_VERSION]
    } else {
        Vec::new()
    }
}

fn probe(
    runner: &dyn HelperRunner,
    cancel: &AtomicU64,
    epoch: u64,
) -> Result<ComputerDeviceV1, HelperRefusal> {
    let (header, body) = runner.run(&json!({"op": "info"}), cancel, epoch, HELPER_DEADLINE)?;
    if !body.is_empty() {
        return Err(ComputerCodeV1::InvalidRequest.into());
    }
    device_from(&header).map_err(HelperRefusal::from)
}

fn device_from(header: &Value) -> Result<ComputerDeviceV1, ComputerCodeV1> {
    let platform = header
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !known_platform(platform) {
        // No backend this contract can reason about: refuse rather than guess.
        return Err(ComputerCodeV1::InputUnsupported);
    }
    let device_id = header
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 256)
        .ok_or(ComputerCodeV1::DeviceUnavailable)?;
    let bounds = ComputerBoundsV1 {
        x: int_field(header, "originX")?,
        y: int_field(header, "originY")?,
        width: dim_field(header, "screenWidth")?,
        height: dim_field(header, "screenHeight")?,
    };
    if bounds.width == 0 || bounds.height == 0 {
        return Err(ComputerCodeV1::DeviceUnavailable);
    }
    Ok(ComputerDeviceV1 {
        device_id: device_id.to_owned(),
        platform: platform.to_owned(),
        bounds,
    })
}

fn int_field(header: &Value, name: &str) -> Result<i32, ComputerCodeV1> {
    header
        .get(name)
        .and_then(Value::as_i64)
        .and_then(|value| i32::try_from(value).ok())
        .ok_or(ComputerCodeV1::DeviceUnavailable)
}

fn dim_field(header: &Value, name: &str) -> Result<u32, ComputerCodeV1> {
    header
        .get(name)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or(ComputerCodeV1::DeviceUnavailable)
}

/// The helper's own closed request shape. No field here is chosen by a caller
/// beyond the already-validated coordinates, key, button and text.
fn input_wire(input: &ComputerInputV1) -> Value {
    match input {
        ComputerInputV1::Pointer {
            x,
            y,
            button,
            action,
        } => json!({
            "op": "pointer",
            "x": x,
            "y": y,
            "button": button.map(|button| match button {
                loom_protocol::computer::ComputerButtonV1::Left => "left",
                loom_protocol::computer::ComputerButtonV1::Right => "right",
                loom_protocol::computer::ComputerButtonV1::Middle => "middle",
            }),
            "action": match action {
                loom_protocol::computer::ComputerActionV1::Click => "click",
                loom_protocol::computer::ComputerActionV1::Move => "move",
            },
        }),
        ComputerInputV1::Wheel { x, y, delta } => {
            json!({"op": "wheel", "x": x, "y": y, "delta": delta})
        }
        ComputerInputV1::Key { key } => json!({"op": "key", "key": key.wire()}),
        ComputerInputV1::Text { text } => json!({"op": "text", "text": text}),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

/// One bounded helper invocation: request on stdin, one JSON header line plus
/// (for a capture) raw PNG on stdout, and a hard kill/reap deadline.
///
/// `cancel` is checked before the process is created, so a request that was
/// cancelled while it waited never starts; and on every poll, so a disconnect
/// terminates and reaps a helper that is already running. There is no path that
/// returns without reaping the child it created.
fn run_helper(
    launch: &HelperLaunch,
    request: &Value,
    cancel: &AtomicU64,
    epoch: u64,
    deadline: Duration,
) -> Result<(Value, Vec<u8>), HelperRefusal> {
    // (c) Immediately before the process is created.
    if cancel.load(Ordering::SeqCst) != epoch {
        return Err(ComputerCodeV1::Cancelled.into());
    }
    let body = serde_json::to_vec(request).map_err(|_| ComputerCodeV1::InvalidRequest)?;
    let mut child = Command::new(&launch.python)
        .arg(&launch.script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Diagnostics are discarded: a chatty or wedged helper can never grow
        // this process's memory or land in a log.
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ComputerCodeV1::BackendUnavailable)?;
    if let Some(mut stdin) = child.stdin.take() {
        // The request is bounded and travels on stdin only, so coordinates and
        // typed text never appear in an OS process list.
        let _ = stdin.write_all(&body);
        let _ = stdin.write_all(b"\n");
    }
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ComputerCodeV1::CaptureFailed.into());
        }
    };
    let reader = std::thread::spawn(move || read_capped(stdout, MAX_STDOUT_BYTES));
    let started = Instant::now();
    let status = loop {
        // (d) A replaced socket cancels an in-flight helper within one poll.
        if cancel.load(Ordering::SeqCst) != epoch {
            let _ = child.kill();
            let _ = child.wait();
            // The reader ends at EOF once the child is reaped; join it so no
            // thread of this call outlives it.
            let _ = reader.join();
            return Err(ComputerCodeV1::Cancelled.into());
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if started.elapsed() >= deadline {
            // Bounded kill and reap: nothing this call started outlives it.
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(POLL_INTERVAL);
    };
    let bytes = reader.join().unwrap_or_default();
    let Some(status) = status else {
        return Err(ComputerCodeV1::Timeout.into());
    };
    let (header, png) = parse_helper_output(&bytes)?;
    if !status.success() {
        // The closed code is unchanged; the helper's own token is kept beside it
        // so this node can name the exact cause it observed.
        return Err(HelperRefusal {
            code: helper_code(&header),
            error: HelperError::parse(header.get("error").and_then(Value::as_str)),
        });
    }
    Ok((header, png))
}

/// Drain to EOF but keep at most `cap` bytes, so an oversized or endless writer
/// neither blocks the child nor grows memory.
fn read_capped(mut reader: impl Read, cap: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                if kept.len() < cap {
                    let room = cap - kept.len();
                    let take = count.min(room);
                    kept.extend_from_slice(&buffer[..take]);
                }
            }
            Err(_) => break,
        }
    }
    kept
}

fn parse_helper_output(bytes: &[u8]) -> Result<(Value, Vec<u8>), ComputerCodeV1> {
    let split = bytes
        .iter()
        .position(|byte| *byte == b'\n')
        .ok_or(ComputerCodeV1::CaptureFailed)?;
    let header: Value =
        serde_json::from_slice(&bytes[..split]).map_err(|_| ComputerCodeV1::CaptureFailed)?;
    Ok((header, bytes[split + 1..].to_vec()))
}

fn helper_code(header: &Value) -> ComputerCodeV1 {
    match header.get("error").and_then(Value::as_str) {
        Some("no_display") | Some("unsupported_backend") => ComputerCodeV1::BackendUnavailable,
        Some("session_locked") => ComputerCodeV1::SessionLocked,
        Some("encoder_unavailable") => ComputerCodeV1::EncoderUnavailable,
        Some("unsupported_input") => ComputerCodeV1::InputUnsupported,
        Some("capture_failed") => ComputerCodeV1::CaptureFailed,
        Some("invalid_request") => ComputerCodeV1::InvalidRequest,
        _ => ComputerCodeV1::CaptureFailed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn pointer() -> ComputerInputV1 {
        ComputerInputV1::Pointer {
            x: 1,
            y: 2,
            button: Some(loom_protocol::computer::ComputerButtonV1::Left),
            action: loom_protocol::computer::ComputerActionV1::Click,
        }
    }

    /// Answers every call successfully and counts them.
    struct OkRunner {
        calls: AtomicU64,
    }

    impl HelperRunner for OkRunner {
        fn run(
            &self,
            _request: &Value,
            _cancel: &AtomicU64,
            _epoch: u64,
            _deadline: Duration,
        ) -> Result<(Value, Vec<u8>), HelperRefusal> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok((json!({"ok": true}), Vec::new()))
        }
    }

    /// Holds the device on the first pointer call until the test releases it, so
    /// a second request is provably queued on the input gate.
    struct BarrierRunner {
        calls: AtomicU64,
        entered: StdMutex<Option<mpsc::Sender<()>>>,
        proceed: StdMutex<Option<mpsc::Receiver<()>>>,
    }

    impl HelperRunner for BarrierRunner {
        fn run(
            &self,
            request: &Value,
            cancel: &AtomicU64,
            epoch: u64,
            _deadline: Duration,
        ) -> Result<(Value, Vec<u8>), HelperRefusal> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if request.get("op").and_then(Value::as_str) == Some("pointer") {
                if let Some(entered) = self.entered.lock().unwrap().as_ref() {
                    let _ = entered.send(());
                }
                let receiver = self.proceed.lock().unwrap().take();
                if let Some(receiver) = receiver {
                    let _ = receiver.recv();
                }
            }
            if cancel.load(Ordering::SeqCst) != epoch {
                return Err(ComputerCodeV1::Cancelled.into());
            }
            Ok((json!({"ok": true}), Vec::new()))
        }
    }

    #[test]
    fn a_queued_input_from_a_replaced_socket_never_reaches_the_device() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (proceed_tx, proceed_rx) = mpsc::channel();
        let runner = Arc::new(BarrierRunner {
            calls: AtomicU64::new(0),
            entered: StdMutex::new(Some(entered_tx)),
            proceed: StdMutex::new(Some(proceed_rx)),
        });
        let host = ComputerHost::with_runner(runner.clone(), "linux-x11");
        let epoch = host.epoch.load(Ordering::SeqCst);

        // A holds the physical gate inside the helper.
        let first = {
            let host = Arc::clone(&host);
            std::thread::spawn(move || host.apply_input(epoch, "req_a", &pointer()))
        };
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("first input reached the helper");

        // B queues behind A on the same gate, still carrying the old epoch.
        let second = {
            let host = Arc::clone(&host);
            std::thread::spawn(move || host.apply_input(epoch, "req_b", &pointer()))
        };
        std::thread::sleep(Duration::from_millis(50));

        // The socket is replaced while B is queued.
        host.disconnect();
        proceed_tx.send(()).expect("release the barrier");

        // A was already injecting, so it may finish; B must never start.
        let _ = first.join().expect("first input thread");
        assert_eq!(
            second.join().expect("second input thread"),
            Err(ComputerCodeV1::Cancelled),
            "a queued request from a replaced socket started an injection"
        );
        assert_eq!(
            runner.calls.load(Ordering::SeqCst),
            1,
            "the helper ran for a cancelled request"
        );
    }

    #[test]
    fn an_unconfirmed_input_blocks_new_input_until_a_release_confirms_cleanup() {
        struct FailOnce {
            fail: AtomicBool,
        }
        impl HelperRunner for FailOnce {
            fn run(
                &self,
                request: &Value,
                _cancel: &AtomicU64,
                _epoch: u64,
                _deadline: Duration,
            ) -> Result<(Value, Vec<u8>), HelperRefusal> {
                if request.get("op").and_then(Value::as_str) == Some("pointer")
                    && self.fail.swap(false, Ordering::SeqCst)
                {
                    // The OS call timed out: the device may or may not hold state.
                    return Err(ComputerCodeV1::Timeout.into());
                }
                Ok((json!({"ok": true}), Vec::new()))
            }
        }
        let host = ComputerHost::with_runner(
            Arc::new(FailOnce {
                fail: AtomicBool::new(true),
            }),
            "linux-x11",
        );
        let epoch = host.epoch.load(Ordering::SeqCst);
        assert_eq!(
            host.apply_input(epoch, "req_1", &pointer()),
            Err(ComputerCodeV1::Timeout)
        );
        // No success may be inferred from a timeout.
        assert_eq!(
            host.apply_input(epoch, "req_2", &pointer()),
            Err(ComputerCodeV1::ReleaseUnconfirmed)
        );
        // A release from the current epoch is the only thing that clears it.
        assert_eq!(host.release(epoch, "req_release"), Ok(()));
        assert_eq!(host.apply_input(epoch, "req_3", &pointer()), Ok(()));
    }

    #[test]
    fn a_release_from_a_replaced_socket_is_cancelled_and_never_claims_cleanup() {
        let runner = Arc::new(OkRunner {
            calls: AtomicU64::new(0),
        });
        let host = ComputerHost::with_runner(runner.clone(), "linux-x11");
        let epoch = host.epoch.load(Ordering::SeqCst);
        host.disconnect();
        assert_eq!(
            host.release(epoch, "req_release"),
            Err(ComputerCodeV1::Cancelled)
        );
        assert_eq!(
            runner.calls.load(Ordering::SeqCst),
            0,
            "a stale release invoked the helper"
        );
    }

    #[test]
    fn a_disconnect_kills_and_reaps_an_active_helper_and_nothing_keeps_injecting() {
        // A real child process: it publishes its pid, sleeps far past the test,
        // and only then writes the marker that stands for "injected".
        let Some(python) = test_python() else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "loom-b7-disconnect-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let pid_file = dir.join("pid");
        let marker = dir.join("injected");
        let script = dir.join("slow_helper.py");
        let source = format!(
            "import os, time\nopen({:?}, 'w').write(str(os.getpid()))\ntime.sleep(30)\nopen({:?}, 'w').write('injected')\n",
            pid_file.to_string_lossy(),
            marker.to_string_lossy()
        );
        std::fs::write(&script, source.as_bytes()).expect("write fixture helper");
        let host = Arc::new(ComputerHost {
            helper: Some(Arc::new(ProcessHelper {
                launch: HelperLaunch {
                    python,
                    script: script.clone(),
                },
            })),
            advertised: vec![COMPUTER_VERSION],
            platform: "linux-x11".to_owned(),
            input: StdMutex::new(()),
            seen: StdMutex::new(VecDeque::new()),
            epoch: AtomicU64::new(0),
            unproven: AtomicBool::new(false),
            jobs: Arc::new(Semaphore::new(MAX_JOBS)),
            shower: None,
            session: SessionKind::X11,
            diagnosis: StdMutex::new(Diagnosis::ready()),
        });
        let epoch = host.epoch.load(Ordering::SeqCst);
        let worker = {
            let host = Arc::clone(&host);
            std::thread::spawn(move || host.apply_input(epoch, "req_slow", &pointer()))
        };
        let pid = wait_for_pid(&pid_file).expect("helper published its pid");

        host.disconnect();

        assert_eq!(
            worker.join().expect("input thread"),
            Err(ComputerCodeV1::Cancelled),
            "a cancelled helper did not report cancellation"
        );
        // Reaped: the child is gone the moment the call returns.
        assert!(!process_running(pid), "helper {pid} was not reaped");
        // And it never reached the injection step.
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            !marker.exists(),
            "a cancelled helper kept running and injected input"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_request_identity_is_consumed_once_and_the_memory_is_bounded() {
        let host = ComputerHost::with_runner(
            Arc::new(OkRunner {
                calls: AtomicU64::new(0),
            }),
            "linux-x11",
        );
        assert!(host.consume("req_1"));
        // The same frame can never be applied twice, even after a lost reply.
        assert!(!host.consume("req_1"));
        assert!(host.consume("req_2"));
        for index in 0..(MAX_SEEN + 10) {
            assert!(host.consume(&format!("req_extra_{index}")));
        }
        assert!(host.seen.lock().unwrap().len() <= MAX_SEEN);
        // Bounded memory means the oldest identity is forgotten, not that a
        // recent one is: the most recent id is still refused.
        assert!(!host.consume(&format!("req_extra_{}", MAX_SEEN + 9)));
    }

    #[test]
    fn helper_output_is_split_into_one_header_and_a_bounded_body() {
        let (header, body) =
            parse_helper_output(b"{\"ok\":true,\"platform\":\"linux-x11\"}\nPNG").unwrap();
        assert_eq!(header["platform"], "linux-x11");
        assert_eq!(body, b"PNG");
        assert!(parse_helper_output(b"no newline").is_err());
        assert!(parse_helper_output(b"not json\n").is_err());
        assert_eq!(
            helper_code(&json!({"ok": false, "error": "no_display"})),
            ComputerCodeV1::BackendUnavailable
        );
        assert_eq!(
            helper_code(&json!({"ok": false, "error": "unsupported_input"})),
            ComputerCodeV1::InputUnsupported
        );
        assert_eq!(
            helper_code(&json!({"ok": false, "error": "anything else"})),
            ComputerCodeV1::CaptureFailed
        );
    }

    /// Answers `info` with a real device and `capture` with a bounded body, so a
    /// test can prove what a real frame clears without a display.
    struct DeviceRunner {
        captures: AtomicU64,
    }

    impl HelperRunner for DeviceRunner {
        fn run(
            &self,
            request: &Value,
            _cancel: &AtomicU64,
            _epoch: u64,
            _deadline: Duration,
        ) -> Result<(Value, Vec<u8>), HelperRefusal> {
            let device = json!({
                "ok": true,
                "platform": "linux-x11",
                "deviceId": "sha256:fixture",
                "originX": 0,
                "originY": 0,
                "screenWidth": 1280,
                "screenHeight": 800,
            });
            if request.get("op").and_then(Value::as_str) == Some("capture") {
                self.captures.fetch_add(1, Ordering::SeqCst);
                let mut header = device;
                header["width"] = json!(640);
                header["height"] = json!(400);
                header["scale"] = json!(0.5);
                return Ok((header, b"PNG".to_vec()));
            }
            Ok((device, Vec::new()))
        }
    }

    /// Refuses every call with one closed code and one helper token.
    struct Refuser {
        code: ComputerCodeV1,
        error: Option<HelperError>,
        calls: AtomicU64,
    }

    impl HelperRunner for Refuser {
        fn run(
            &self,
            _request: &Value,
            _cancel: &AtomicU64,
            _epoch: u64,
            _deadline: Duration,
        ) -> Result<(Value, Vec<u8>), HelperRefusal> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Err(HelperRefusal {
                code: self.code,
                error: self.error.unwrap_or(HelperError::Unknown),
            })
        }
    }

    #[test]
    fn a_wayland_session_is_its_own_answer_never_a_fake_x11_device() {
        // The display manager's own statement wins over anything else.
        assert_eq!(
            session_kind(Some(":0"), Some("wayland-0"), None),
            SessionKind::Wayland
        );
        assert_eq!(
            session_kind(Some(":0"), None, Some("wayland")),
            SessionKind::Wayland
        );
        assert_eq!(
            session_kind(Some(":0"), None, Some(" Wayland ")),
            SessionKind::Wayland
        );
        assert_eq!(
            session_kind(Some(":0"), None, Some("X11")),
            SessionKind::X11
        );
        // A plain X11 box, and a box with neither marker at all.
        assert_eq!(session_kind(Some(":0"), None, None), SessionKind::X11);
        assert_eq!(session_kind(None, None, None), SessionKind::Unknown);

        // A Wayland session is never reported as "headless" or as a missing
        // library, and it never claims an X11/XWayland root as the desktop.
        for error in [
            None,
            Some(HelperError::NoDisplay),
            Some(HelperError::UnsupportedBackend),
        ] {
            assert_eq!(
                capability_of(
                    error,
                    ComputerCodeV1::BackendUnavailable,
                    SessionKind::Wayland
                ),
                Capability::WaylandSession
            );
        }
        assert_eq!(
            Capability::WaylandSession.refusal(),
            ComputerCodeV1::BackendUnavailable
        );
        assert_eq!(Capability::WaylandSession.token(), "wayland_session");

        // A metadata probe that succeeded on a Wayland session is refused here:
        // the probe only proves that XWayland answers.
        let runner = Arc::new(DeviceRunner {
            captures: AtomicU64::new(0),
        });
        let host = ComputerHost::with_runner_session(runner, "linux-x11", SessionKind::Wayland);
        let epoch = host.epoch.load(Ordering::SeqCst);
        assert_eq!(host.info(epoch), Err(ComputerCodeV1::BackendUnavailable));
        let diagnostics = host.capability_diagnostics();
        assert_eq!(diagnostics.physical, Capability::WaylandSession);
        assert_eq!(diagnostics.code, "computer_backend_unavailable");
    }

    #[test]
    fn every_helper_refusal_keeps_its_cause_and_the_wire_stays_coarse() {
        for (token, code, session, expected, wire) in [
            (
                "no_display",
                ComputerCodeV1::BackendUnavailable,
                SessionKind::Unknown,
                Capability::NoDisplay,
                ComputerCodeV1::BackendUnavailable,
            ),
            (
                "unsupported_backend",
                ComputerCodeV1::BackendUnavailable,
                SessionKind::X11,
                Capability::UnsupportedBackend,
                ComputerCodeV1::BackendUnavailable,
            ),
            (
                "encoder_unavailable",
                ComputerCodeV1::EncoderUnavailable,
                SessionKind::X11,
                Capability::MissingEncoder,
                ComputerCodeV1::EncoderUnavailable,
            ),
            (
                "capture_failed",
                ComputerCodeV1::CaptureFailed,
                SessionKind::X11,
                Capability::CaptureFailed,
                ComputerCodeV1::CaptureFailed,
            ),
            (
                "session_locked",
                ComputerCodeV1::SessionLocked,
                SessionKind::X11,
                Capability::SessionLocked,
                ComputerCodeV1::SessionLocked,
            ),
            (
                "unsupported_input",
                ComputerCodeV1::InputUnsupported,
                SessionKind::X11,
                Capability::UnsupportedInput,
                ComputerCodeV1::InputUnsupported,
            ),
        ] {
            let observed = HelperError::parse(Some(token));
            assert_eq!(
                capability_of(Some(observed), code, session),
                expected,
                "{token}"
            );
            // The wire keeps exactly the closed code this failure already had.
            assert_eq!(expected.refusal(), wire, "{token}");
            assert_eq!(expected.token(), token, "{token}");
        }
        // A token this node does not know, or none at all, proves nothing beyond
        // the code, so nothing is invented for it.
        assert_eq!(
            HelperError::parse(Some("anything else")),
            HelperError::Unknown
        );
        assert_eq!(HelperError::parse(None), HelperError::Unknown);
        assert_eq!(
            capability_of(None, ComputerCodeV1::Timeout, SessionKind::X11),
            Capability::Timeout
        );
        assert_eq!(
            capability_of(None, ComputerCodeV1::DeviceUnavailable, SessionKind::X11),
            Capability::HelperUnavailable
        );
        assert_eq!(
            capability_of_code(ComputerCodeV1::Unsupported),
            Capability::NotConfigured
        );
        assert_eq!(Capability::Ready.refusal(), ComputerCodeV1::Ok);
        assert_eq!(Capability::Ready.refusal().code(), "ok");
    }

    /// Answers `release` and nothing else, so a test proves cleanup still reaches
    /// the backend on a session this node refuses to drive.
    struct ReleaseOnly {
        calls: AtomicU64,
    }

    impl HelperRunner for ReleaseOnly {
        fn run(
            &self,
            _request: &Value,
            _cancel: &AtomicU64,
            _epoch: u64,
            _deadline: Duration,
        ) -> Result<(Value, Vec<u8>), HelperRefusal> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok((json!({"ok": true}), Vec::new()))
        }
    }

    #[test]
    fn a_wayland_session_refuses_every_device_operation_but_still_releases() {
        // One runner behind both devices, so the count proves which operations
        // actually reached the backend.
        let runner = Arc::new(ReleaseOnly {
            calls: AtomicU64::new(0),
        });
        let host =
            ComputerHost::with_runner_session(runner.clone(), "linux-x11", SessionKind::Wayland);
        let epoch = host.epoch.load(Ordering::SeqCst);
        // Nothing that reads the screen or touches the desktop is sent: an X11
        // view of XWayland is not the user's desktop.
        assert_eq!(host.info(epoch), Err(ComputerCodeV1::BackendUnavailable));
        assert_eq!(
            host.frame(epoch, 640, 400),
            Err(ComputerCodeV1::BackendUnavailable)
        );
        assert_eq!(
            host.apply_input(epoch, "req_wl_input", &pointer()),
            Err(ComputerCodeV1::BackendUnavailable)
        );
        assert_eq!(runner.calls.load(Ordering::SeqCst), 0);
        // Release is cleanup: a held button outlives every capability decision, so
        // it is the one operation that still reaches the backend.
        assert_eq!(host.release(epoch, "req_wl_release"), Ok(()));
        assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            host.capability_diagnostics().physical,
            Capability::WaylandSession
        );
    }

    #[test]
    fn an_expired_capture_cause_is_not_part_of_the_diagnosis() {
        let mut state = Diagnosis::ready();
        let seen = Instant::now();
        state.observe(Capability::CaptureFailed, seen);
        // While it is current, the cause is the honest answer.
        assert_eq!(state.capture_cause(seen), Some(Capability::CaptureFailed));
        assert_eq!(state.physical(seen), Capability::CaptureFailed);
        // Past the window it is gone, and the device state is what remains: an
        // old frame failure must never be reported as the device's capability.
        let later = seen + CAPTURE_RETRY + Duration::from_millis(1);
        assert_eq!(state.capture_cause(later), None);
        assert_eq!(state.physical(later), Capability::Ready);
        assert!(!capture_is_current(seen, CAPTURE_RETRY, later));
    }

    #[test]
    fn an_info_reply_carries_the_structured_diagnosis() {
        let host = ComputerHost::with_runner(
            Arc::new(Refuser {
                code: ComputerCodeV1::BackendUnavailable,
                error: Some(HelperError::NoDisplay),
                calls: AtomicU64::new(0),
            }),
            "linux-x11",
        );
        let epoch = host.epoch.load(Ordering::SeqCst);
        // A refusal made after the helper ran still carries the diagnosis.
        assert_eq!(host.info(epoch), Err(ComputerCodeV1::BackendUnavailable));
        let mut reply = ComputerReplyV1::refusal("req_info", ComputerCodeV1::BackendUnavailable);
        host.diagnose_reply(&mut reply);
        let diagnostics = reply
            .diagnostics
            .expect("an Info reply carries the diagnosis");
        assert_eq!(diagnostics.physical, "no_display");
        assert_eq!(diagnostics.code, "computer_backend_unavailable");
        assert_eq!(diagnostics.advertised, vec![COMPUTER_VERSION]);
        assert!(!diagnostics.virtual_screen);
        // A node with nothing configured answers the same way rather than with an
        // empty claim: the diagnosis is present on every physical Info.
        let host = ComputerHost::with_devices(None, None, "linux-x11");
        let mut reply = ComputerReplyV1::refusal("req_info2", ComputerCodeV1::Unsupported);
        host.diagnose_info(
            &ComputerRequestV1 {
                version: COMPUTER_VERSION,
                request_id: "req_info2".to_owned(),
                op: ComputerOpV1::Info {},
                surface: None,
            },
            &mut reply,
        );
        let diagnostics = reply.diagnostics.expect("an early refusal still diagnoses");
        assert_eq!(diagnostics.physical, "not_configured");
        assert_eq!(diagnostics.code, "computer_unsupported");
        assert!(diagnostics.advertised.is_empty());
        let _ = epoch;
    }

    #[test]
    fn a_missing_encoder_or_a_failed_capture_is_reported_by_the_next_info() {
        // Pillow missing: the helper answered a capture with its own token, and
        // the node must not keep claiming a device whose every frame fails.
        let runner = Arc::new(Refuser {
            code: ComputerCodeV1::EncoderUnavailable,
            error: Some(HelperError::EncoderUnavailable),
            calls: AtomicU64::new(0),
        });
        let host = ComputerHost::with_runner(runner.clone(), "linux-x11");
        let epoch = host.epoch.load(Ordering::SeqCst);
        assert_eq!(
            host.frame(epoch, 640, 400),
            Err(ComputerCodeV1::EncoderUnavailable)
        );
        assert_eq!(host.info(epoch), Err(ComputerCodeV1::EncoderUnavailable));
        // The remembered cause answers `Info` without a second helper call.
        assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            host.capability_diagnostics().physical,
            Capability::MissingEncoder
        );
        assert_eq!(
            host.capability_diagnostics().code,
            "computer_encoder_unavailable"
        );

        // A failed capture is remembered the same way, and a real frame is the
        // only thing that clears either memory.
        let runner = Arc::new(Refuser {
            code: ComputerCodeV1::CaptureFailed,
            error: Some(HelperError::CaptureFailed),
            calls: AtomicU64::new(0),
        });
        let host = ComputerHost::with_runner(runner, "linux-x11");
        let epoch = host.epoch.load(Ordering::SeqCst);
        assert_eq!(
            host.frame(epoch, 640, 400),
            Err(ComputerCodeV1::CaptureFailed)
        );
        assert_eq!(host.info(epoch), Err(ComputerCodeV1::CaptureFailed));
        assert_eq!(
            host.capability_diagnostics().physical,
            Capability::CaptureFailed
        );

        let runner = Arc::new(DeviceRunner {
            captures: AtomicU64::new(0),
        });
        let host = ComputerHost::with_runner(runner.clone(), "linux-x11");
        let epoch = host.epoch.load(Ordering::SeqCst);
        assert!(host.frame(epoch, 640, 400).is_ok());
        assert!(host.info(epoch).is_ok());
        assert_eq!(host.capability_diagnostics().physical, Capability::Ready);
        assert_eq!(runner.captures.load(Ordering::SeqCst), 1);

        // The memory expires, so a fixed environment recovers without a restart.
        let seen = Instant::now();
        assert!(capture_is_current(seen, CAPTURE_RETRY, seen));
        assert!(!capture_is_current(
            seen,
            CAPTURE_RETRY,
            seen + CAPTURE_RETRY
        ));
    }

    #[test]
    fn the_structured_diagnosis_serializes_without_smuggling_a_capability() {
        let host = ComputerHost::with_runner(
            Arc::new(Refuser {
                code: ComputerCodeV1::BackendUnavailable,
                error: Some(HelperError::NoDisplay),
                calls: AtomicU64::new(0),
            }),
            "linux-x11",
        );
        let epoch = host.epoch.load(Ordering::SeqCst);
        assert_eq!(host.info(epoch), Err(ComputerCodeV1::BackendUnavailable));
        let diagnostics = host.capability_diagnostics();
        assert_eq!(diagnostics.physical, Capability::NoDisplay);
        assert_eq!(diagnostics.code, "computer_backend_unavailable");
        assert_eq!(diagnostics.advertised, vec![COMPUTER_VERSION]);
        assert!(!diagnostics.virtual_screen);
        let wire = serde_json::to_string(&diagnostics).expect("the diagnosis serializes");
        assert!(wire.contains(r#""physical":"no_display""#), "{wire}");
        assert!(
            wire.contains(r#""code":"computer_backend_unavailable""#),
            "{wire}"
        );
        // No path, device id or request value is part of it.
        assert!(!wire.contains('/'), "{wire}");
        // A headless box and a Wayland session keep separate causes even though
        // the closed wire code set cannot spell the difference.
        assert_ne!(
            Capability::NoDisplay.token(),
            Capability::WaylandSession.token()
        );
    }

    #[test]
    fn a_wedged_helper_is_killed_and_reaped_at_its_deadline() {
        let Some(python) = test_python() else {
            return;
        };
        let script =
            std::env::temp_dir().join(format!("loom-computer-sleep-{}.py", std::process::id()));
        std::fs::write(&script, b"import time\ntime.sleep(30)\n").unwrap();
        let launch = HelperLaunch {
            python,
            script: script.clone(),
        };
        let token = AtomicU64::new(0);
        let started = Instant::now();
        let result = run_helper(
            &launch,
            &json!({"op": "info"}),
            &token,
            0,
            Duration::from_millis(300),
        );
        assert_eq!(
            result.as_ref().err().map(|refusal| refusal.code),
            Some(ComputerCodeV1::Timeout)
        );
        // A timeout proves nothing about the device, so no cause is invented for it.
        assert_eq!(
            result.err().map(|refusal| refusal.error),
            Some(HelperError::Unknown)
        );
        assert!(started.elapsed() < Duration::from_secs(10));
        let _ = std::fs::remove_file(&script);
    }

    #[test]
    fn a_missing_interpreter_is_a_backend_refusal_not_a_hang() {
        let launch = HelperLaunch {
            python: PathBuf::from("/nonexistent/python3"),
            script: PathBuf::from("/nonexistent/host_desktop.py"),
        };
        let token = AtomicU64::new(0);
        assert_eq!(
            run_helper(
                &launch,
                &json!({"op": "info"}),
                &token,
                0,
                Duration::from_millis(200)
            )
            .err()
            .map(|refusal| refusal.code),
            Some(ComputerCodeV1::BackendUnavailable)
        );
    }

    #[test]
    fn computer_is_off_until_both_absolute_paths_exist() {
        // Default: disabled. Nothing is advertised, so nothing can be routed.
        assert!(
            ComputerHost::open(None, None)
                .advertised_versions()
                .is_empty()
        );
        // A relative path is never accepted, even beside a valid interpreter.
        assert!(
            ComputerHost::open(
                Some(PathBuf::from("relative/host_desktop.py")),
                Some(PathBuf::from("/usr/bin/python3")),
            )
            .advertised_versions()
            .is_empty()
        );
        // Both absolute but missing: still disabled, and nothing was spawned.
        assert!(
            ComputerHost::open(
                Some(PathBuf::from("/nonexistent/host_desktop.py")),
                Some(PathBuf::from("/nonexistent/python3")),
            )
            .advertised_versions()
            .is_empty()
        );
        // Only one of the two supplied: disabled rather than half-configured.
        assert!(
            ComputerHost::open(Some(PathBuf::from("/nonexistent/host_desktop.py")), None)
                .advertised_versions()
                .is_empty()
        );
    }

    fn virtual_request(id: &str, op: ComputerOpV1) -> ComputerRequestV1 {
        ComputerRequestV1 {
            version: COMPUTER_VERSION,
            request_id: id.to_owned(),
            op,
            surface: Some(ComputerSurfaceV1::Virtual),
        }
    }

    fn physical_request(id: &str, op: ComputerOpV1) -> ComputerRequestV1 {
        ComputerRequestV1 {
            version: COMPUTER_VERSION,
            request_id: id.to_owned(),
            op,
            surface: None,
        }
    }

    /// The one reply a request produces, within the test's own budget.
    async fn next_reply(rx: &mut tokio::sync::mpsc::Receiver<ClientMessage>) -> ComputerReplyV1 {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .expect("a reply within the test budget")
        {
            Some(ClientMessage::ComputerReply { reply }) => reply,
            Some(_) => panic!("the first message was not a reply"),
            None => panic!("the node closed without replying"),
        }
    }

    #[tokio::test]
    async fn a_virtual_request_never_reaches_the_physical_helper() {
        let runner = Arc::new(OkRunner {
            calls: AtomicU64::new(0),
        });
        // The sidecar refuses at prepare: the routing decision, not a fallback,
        // is what the caller must see.
        let sidecar = crate::shower_provider::testing::mock(&[(
            "prepare",
            json!({"ok": false, "code": "virtual_screen_unavailable"}),
        )]);
        let physical: Option<Arc<dyn HelperRunner>> = Some(runner.clone());
        let host = ComputerHost::with_devices(
            physical,
            Some(sidecar.provider(crate::shower_provider::testing::budgets())),
            "linux-x11",
        );
        let (output, mut replies) = tokio::sync::mpsc::channel(8);
        host.handle(
            virtual_request("req_virtual_1", ComputerOpV1::Info {}),
            output,
        );
        let answer = next_reply(&mut replies).await;
        assert_eq!(answer.request_id, "req_virtual_1");
        assert_eq!(answer.code, ComputerCodeV1::VirtualScreenUnavailable);
        assert_eq!(
            runner.calls.load(Ordering::SeqCst),
            0,
            "the physical helper ran for a virtual request"
        );
    }

    #[tokio::test]
    async fn a_virtual_request_without_a_configured_screen_fails_closed() {
        let runner = Arc::new(OkRunner {
            calls: AtomicU64::new(0),
        });
        // A physical device is configured; the request names the virtual one.
        let physical: Arc<dyn HelperRunner> = runner.clone();
        let host = ComputerHost::with_runner(physical, "linux-x11");
        let (output, mut replies) = tokio::sync::mpsc::channel(8);
        host.handle(
            virtual_request("req_virtual_2", ComputerOpV1::Info {}),
            output,
        );
        assert_eq!(
            next_reply(&mut replies).await.code,
            ComputerCodeV1::VirtualScreenUnavailable
        );
        assert_eq!(
            runner.calls.load(Ordering::SeqCst),
            0,
            "a virtual request was substituted with the physical device"
        );
    }

    #[tokio::test]
    async fn a_physical_request_never_reaches_the_virtual_screen() {
        let sidecar =
            crate::shower_provider::testing::mock(&crate::shower_provider::testing::ready_script());
        let host = ComputerHost::with_devices(
            None,
            Some(sidecar.provider(crate::shower_provider::testing::budgets())),
            "linux-x11",
        );
        let (output, mut replies) = tokio::sync::mpsc::channel(8);
        host.handle(
            physical_request("req_physical_1", ComputerOpV1::Info {}),
            output,
        );
        // No physical helper is configured, so this is refused instead of being
        // routed to the virtual screen.
        assert_eq!(
            next_reply(&mut replies).await.code,
            ComputerCodeV1::Unsupported
        );
        assert_eq!(
            sidecar.spawns(),
            0,
            "a physical request started the virtual sidecar"
        );
    }

    #[test]
    fn a_configured_virtual_screen_is_advertised_without_a_physical_helper() {
        assert!(advertisement(false, false).is_empty());
        assert_eq!(advertisement(true, false), vec![COMPUTER_VERSION]);
        assert_eq!(advertisement(false, true), vec![COMPUTER_VERSION]);
        assert_eq!(
            advertisement(true, true),
            vec![COMPUTER_VERSION],
            "the transport must not be announced twice"
        );
        let sidecar =
            crate::shower_provider::testing::mock(&crate::shower_provider::testing::ready_script());
        let host = ComputerHost::with_devices(
            None,
            Some(sidecar.provider(crate::shower_provider::testing::budgets())),
            "linux-x11",
        );
        assert!(host.helper.is_none());
        assert_eq!(host.advertised_versions(), vec![COMPUTER_VERSION]);
    }

    #[tokio::test]
    async fn a_virtual_input_identity_is_consumed_before_the_sidecar_acts() {
        let mut script = crate::shower_provider::testing::ready_script();
        script.push(("input", json!({"ok": true, "phase": "ready"})));
        let sidecar = crate::shower_provider::testing::mock(&script);
        let host = ComputerHost::with_devices(
            None,
            Some(sidecar.provider(crate::shower_provider::testing::budgets())),
            "linux-x11",
        );
        let input = ComputerInputV1::Pointer {
            x: 5,
            y: 6,
            button: Some(loom_protocol::computer::ComputerButtonV1::Left),
            action: loom_protocol::computer::ComputerActionV1::Click,
        };
        let (output, mut replies) = tokio::sync::mpsc::channel(8);
        let ask = virtual_request(
            "req_input_1",
            ComputerOpV1::Input {
                input: input.clone(),
            },
        );
        host.handle(ask, output.clone());
        assert_eq!(next_reply(&mut replies).await.code, ComputerCodeV1::Ok);
        // The same identity can never be applied twice on the virtual path
        // either, even though the sidecar would have accepted it.
        let replay = virtual_request("req_input_1", ComputerOpV1::Input { input });
        host.handle(replay, output);
        assert_eq!(
            next_reply(&mut replies).await.code,
            ComputerCodeV1::InvalidRequest
        );
        assert_eq!(
            sidecar.first().ops(),
            vec!["prepare", "info", "input"],
            "a replayed virtual input reached the sidecar"
        );
    }

    fn wait_for_pid(path: &std::path::Path) -> Option<u32> {
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(10) {
            if let Ok(text) = std::fs::read_to_string(path)
                && let Ok(pid) = text.trim().parse::<u32>()
            {
                return Some(pid);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        None
    }

    #[cfg(unix)]
    fn process_running(pid: u32) -> bool {
        let Ok(text) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return false;
        };
        let Some((_, rest)) = text.rsplit_once(')') else {
            return false;
        };
        matches!(rest.split_whitespace().next(), Some("R" | "S" | "D"))
    }

    #[cfg(not(unix))]
    fn process_running(_pid: u32) -> bool {
        false
    }

    fn test_python() -> Option<PathBuf> {
        for candidate in ["/usr/bin/python3", "/usr/local/bin/python3", "python3"] {
            let path = PathBuf::from(candidate);
            if path.is_absolute() {
                if path.is_file() {
                    return Some(path);
                }
                continue;
            }
            if Command::new(candidate)
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
            {
                return Some(path);
            }
        }
        None
    }
}
