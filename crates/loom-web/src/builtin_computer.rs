//! Per-listener, opt-in desktop. Only the ticket issuer can open its browser socket.
//! No public port, request-selected command/host, machine-global DISPLAY or bearer in a URL.
use super::{Session, UserRole, WebState, error, new_token, session_role};
use crate::computer::{
    Bounds, Computer, DeviceInfo, Failure as ComputerFailure, Frame, InputCommand, KeyName,
    MAX_DIMENSION, MAX_FRAME_BYTES, PointerAction, PointerButton, Provider,
};
use axum::{
    Extension, Json,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use flate2::{Compression, write::ZlibEncoder};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::Write as _,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpSocket, TcpStream},
};

pub(crate) const BUILTIN_DEVICE_ID: &str = "builtin:desktop";
const DESKTOP_WIDTH: u32 = 1280;
const DESKTOP_HEIGHT: u32 = 800;
const WS_PATH: &str = "/api/v1/computer/builtin/vnc";
const TICKET_TTL: Duration = Duration::from_secs(60);
const IO_DEADLINE: Duration = Duration::from_secs(5);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn ticket_query<'a>(method: &Method, uri: &'a Uri) -> Option<&'a str> {
    let key = uri.query()?.strip_prefix("ticket=")?;
    (*method == Method::GET
        && uri.path() == WS_PATH
        && key.len() == 64
        && key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some(key)
}

#[derive(Clone)]
struct Target {
    port: u16,
    listener_pid: u32,
    #[allow(dead_code)]
    pgid: Option<i32>,
    // Created by the owner process in a private per-boot directory. The child
    // accepts only connections from a source port already bound by this bridge.
    permits: PathBuf,
    #[allow(dead_code)]
    auth: PathBuf,
    #[allow(dead_code)]
    home: PathBuf,
}

struct Running {
    _children: Box<dyn Send>,
    target: Target,
    computer: Arc<Computer>,
    generation: u64,
    started_ms: u64,
    last_ms: u64,
    activity: Instant,
    operations: usize,
}

struct OperationGuard {
    service: Weak<BuiltinComputer>,
    generation: u64,
}

impl Drop for OperationGuard {
    fn drop(&mut self) {
        let Some(service) = self.service.upgrade() else {
            return;
        };
        let mut inner = service.lock();
        if let Some(run) = inner
            .running
            .as_mut()
            .filter(|run| run.generation == self.generation)
        {
            run.operations = run.operations.saturating_sub(1);
        }
    }
}

fn touch_running(run: &mut Running) {
    run.last_ms = now_ms();
    run.activity = Instant::now();
}

#[derive(Clone)]
pub(super) struct Admission {
    pub(super) session: Arc<Session>,
    generation: u64,
}

struct Ticket {
    admission: Admission,
    browser: String,
    expires: Instant,
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    tickets: HashMap<String, Ticket>,
    generation: u64,
}

pub(crate) struct BuiltinComputer {
    root: PathBuf,
    available: bool,
    idle: Duration,
    starting: AtomicBool,
    closed: AtomicBool,
    epoch: Arc<AtomicU64>,
    // Serializes stop with launch and cleanup, but never blocks an HTTP executor.
    lifecycle: Mutex<()>,
    inner: Mutex<Inner>,
}

impl BuiltinComputer {
    pub(crate) fn new(data: &Path) -> Self {
        let idle = std::env::var("LOOM_BUILTIN_COMPUTER_IDLE_SECONDS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|s| *s > 0)
            .unwrap_or(900);
        Self {
            root: data.join("builtin-computer"),
            available: std::env::var("LOOM_BUILTIN_COMPUTER").as_deref() == Ok("1")
                && cfg!(target_os = "linux")
                && ["Xvfb", "fluxbox", "x11vnc", "xdotool", "kill"]
                    .iter()
                    .all(|tool| Path::new("/usr/bin").join(tool).is_file())
                && ["falkon", "xterm"]
                    .iter()
                    .any(|tool| Path::new("/usr/bin").join(tool).is_file()),
            idle: Duration::from_secs(idle),
            starting: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            epoch: Arc::new(AtomicU64::new(0)),
            lifecycle: Mutex::new(()),
            inner: Mutex::new(Inner::default()),
        }
    }

    pub(crate) fn computer_handle(&self) -> Option<Arc<Computer>> {
        if !self.available || self.closed.load(Ordering::Acquire) {
            return None;
        }
        self.lock().running.as_ref().map(|r| r.computer.clone())
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn status(&self) -> Value {
        let inner = self.lock();
        let running = inner.running.as_ref();
        let available = self.available && !self.closed.load(Ordering::Acquire);
        let state = if !available {
            "unavailable"
        } else if running.is_some() {
            "running"
        } else if self.starting.load(Ordering::Acquire) {
            "starting"
        } else {
            "stopped"
        };
        json!({"available":available, "running":running.is_some(), "state":state,
               "reason":(!available).then_some("builtin_unavailable"), "display":":99",
               "resolution":{"width":1280,"height":800}, "startedAt":running.map(|r| r.started_ms),
               "lastActivityAt":running.map(|r| r.last_ms), "idleTimeoutSeconds":self.idle.as_secs(),
               "canControl":available})
    }

    fn start(self: &Arc<Self>) -> Result<(u64, bool), &'static str> {
        let _serial = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        if !self.available || self.closed.load(Ordering::Acquire) {
            return Err("builtin_unavailable");
        }
        {
            let mut inner = self.lock();
            if let Some(run) = inner.running.as_mut() {
                touch_running(run);
                return Ok((run.generation, false));
            }
        }
        self.starting.store(true, Ordering::Release);
        let launched = launch(&self.root);
        self.starting.store(false, Ordering::Release);
        let (target, children) = launched.map_err(|_| "builtin_start_failed")?;
        let mut inner = self.lock();
        if self.closed.load(Ordering::Acquire) {
            return Err("builtin_unavailable");
        }
        inner.generation = inner.generation.wrapping_add(1);
        let generation = inner.generation;
        let provider: Arc<dyn Provider> = Arc::new(BuiltinProvider {
            service: Arc::downgrade(self),
            generation,
        });
        let computer = Arc::new(Computer::with_provider(provider, self.epoch.clone()));
        let time = now_ms();
        inner.running = Some(Running {
            _children: children,
            target,
            computer,
            generation,
            started_ms: time,
            last_ms: time,
            activity: Instant::now(),
            operations: 0,
        });
        Ok((generation, true))
    }

    fn stop(&self, idle_generation: Option<u64>) -> bool {
        let _serial = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        let mut inner = self.lock();
        if let Some(generation) = idle_generation {
            if !inner.running.as_ref().is_some_and(|r| {
                r.generation == generation
                    && ((r.activity.elapsed() >= self.idle && r.operations == 0)
                        || !owns_listener(&r.target))
            }) {
                return false;
            }
        }
        inner.tickets.clear();
        let old = inner.running.take();
        drop(inner);
        if let Some(old) = old {
            old.computer.retire();
            drop(old);
        }
        true
    }

    pub(super) fn close(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.stop(None);
        }
    }

    fn issue(&self, session: Arc<Session>) -> Option<(String, String)> {
        let mut inner = self.lock();
        let generation = inner.running.as_ref()?.generation;
        let now = Instant::now();
        inner.tickets.retain(|_, v| v.expires > now);
        if inner.tickets.len() >= 32 {
            return None;
        }
        let key = new_token().ok()?;
        let browser = new_token().ok()?;
        inner.tickets.insert(
            key.clone(),
            Ticket {
                admission: Admission {
                    session,
                    generation,
                },
                browser: browser.clone(),
                expires: now + TICKET_TTL,
            },
        );
        if let Some(run) = inner
            .running
            .as_mut()
            .filter(|run| run.generation == generation)
        {
            touch_running(run);
        }
        Some((key, browser))
    }

    pub(super) fn consume(
        &self,
        state: &WebState,
        headers: &HeaderMap,
        key: &str,
        bearer: Option<&str>,
    ) -> Option<Admission> {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        let origin = origins.next()?.to_str().ok()?;
        let host = headers.get(header::HOST)?.to_str().ok()?;
        if origins.next().is_some() || !state.network.allows(Some(host), Some(origin)) {
            return None;
        }
        let cookie = format!("loom_bc_{}", &key[..16]);
        let mut values = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|v| v.trim().split_once('='))
            .filter(|(name, _)| *name == cookie);
        let browser = values.next()?.1;
        if values.next().is_some() {
            return None;
        }
        let mut inner = self.lock();
        let saved = inner.tickets.get(key)?;
        let session = &saved.admission.session;
        if saved.browser != browser
            || saved.expires <= Instant::now()
            || !state.sessions.is_live(session)
            || session_role(state, session) != Some(UserRole::Owner)
            || !inner
                .running
                .as_ref()
                .is_some_and(|r| r.generation == saved.admission.generation)
            || (headers.contains_key(header::AUTHORIZATION)
                && !bearer
                    .and_then(|v| state.sessions.authenticate(v))
                    .is_some_and(|s| Arc::ptr_eq(&s, session)))
        {
            return None;
        }
        let ticket = inner.tickets.remove(key)?;
        let generation = ticket.admission.generation;
        if let Some(run) = inner
            .running
            .as_mut()
            .filter(|run| run.generation == generation)
        {
            touch_running(run);
        }
        Some(ticket.admission)
    }

    fn target(&self, generation: u64) -> Option<Target> {
        self.lock()
            .running
            .as_ref()
            .filter(|r| r.generation == generation)
            .map(|r| r.target.clone())
    }

    fn touch(&self, generation: u64) -> bool {
        let mut inner = self.lock();
        let Some(run) = inner
            .running
            .as_mut()
            .filter(|r| r.generation == generation)
        else {
            return false;
        };
        touch_running(run);
        true
    }

    fn begin_operation(
        self: &Arc<Self>,
        generation: u64,
        refresh: bool,
    ) -> Option<(Target, OperationGuard)> {
        let mut inner = self.lock();
        let run = inner
            .running
            .as_mut()
            .filter(|run| run.generation == generation)?;
        let target = run.target.clone();
        run.operations = run.operations.saturating_add(1);
        let guard = OperationGuard {
            service: Arc::downgrade(self),
            generation,
        };
        drop(inner);
        if !owns_listener(&target) || (refresh && !self.touch(generation)) {
            return None;
        }
        Some((target, guard))
    }
}

pub(super) async fn status(Extension(s): Extension<Arc<BuiltinComputer>>) -> Response {
    Json(s.status()).into_response()
}

pub(super) async fn start(
    State(state): State<WebState>,
    Extension(s): Extension<Arc<BuiltinComputer>>,
) -> Response {
    let worker = s.clone();
    // The supervisor is owned by the start job, not by the browser request. A
    // disconnected POST cannot leave a successful launch without its idle timer.
    let job = tokio::spawn(async move {
        let manager = worker.clone();
        let (generation, new) = tokio::task::spawn_blocking(move || manager.start())
            .await
            .map_err(|_| "builtin_start_failed")??;
        if new {
            let weak = Arc::downgrade(&worker);
            let idle_state = state.clone();
            tokio::spawn(async move {
                let mut ticks = 0_u8;
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let Some(s) = weak.upgrade() else { break };
                    let (expired, alive_listener) = {
                        let inner = s.lock();
                        let Some(run) = &inner.running else { break };
                        if run.generation != generation {
                            break;
                        }
                        let exp = run.activity.elapsed() >= s.idle && run.operations == 0;
                        let alive = if ticks == 9 {
                            owns_listener(&run.target)
                        } else {
                            true
                        };
                        (exp, alive)
                    };
                    ticks = (ticks + 1) % 10;
                    if expired || !alive_listener {
                        let _ = crate::computer_agent::invalidate_for_builtin(&idle_state).await;
                        if tokio::task::spawn_blocking(move || s.stop(Some(generation)))
                            .await
                            .unwrap_or(true)
                        {
                            break;
                        }
                    }
                }
            });
        }
        Ok::<_, &'static str>(())
    });
    match job.await {
        Ok(Ok(())) => Json(s.status()).into_response(),
        Ok(Err(code)) => error(StatusCode::SERVICE_UNAVAILABLE, code),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "builtin_start_failed"),
    }
}

pub(super) async fn stop(
    State(state): State<WebState>,
    Extension(s): Extension<Arc<BuiltinComputer>>,
) -> Response {
    // Fence and clean up any active assistant grant for this sandbox before
    // terminating its desktop processes so release/cleanup can complete cleanly.
    let _ = crate::computer_agent::invalidate_for_builtin(&state).await;
    let worker = s.clone();
    match tokio::task::spawn_blocking(move || worker.stop(None)).await {
        Ok(_) => Json(s.status()).into_response(),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "builtin_stop_failed"),
    }
}

pub(super) async fn ticket(
    State(state): State<WebState>,
    Extension(s): Extension<Arc<BuiltinComputer>>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    if !state.sessions.is_live(&session) || session_role(&state, &session) != Some(UserRole::Owner)
    {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let Some((key, browser)) = s.issue(session) else {
        return error(StatusCode::CONFLICT, "builtin_ticket_unavailable");
    };
    let secure = if state
        .network
        .public_origin()
        .is_some_and(|o| o.starts_with("https://"))
    {
        "; Secure"
    } else {
        ""
    };
    let value = format!(
        "loom_bc_{}={browser}; Path={WS_PATH}; HttpOnly; SameSite=Strict; Max-Age=60{secure}",
        &key[..16]
    );
    let mut response =
        Json(json!({"ticket":key,"expiresAt":now_ms()+60_000,"wsPath":WS_PATH})).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&value).expect("hex-only cookie"),
    );
    response
}

struct Permit(PathBuf);
impl Drop for Permit {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn connect(target: Target) -> std::io::Result<(TcpStream, Permit)> {
    if !owns_listener(&target) {
        return Err(std::io::Error::other("not the managed RFB listener"));
    }
    let socket = TcpSocket::new_v4()?;
    socket.bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))?;
    let permit = permit(&target.permits, socket.local_addr()?.port())?;
    let socket = tokio::time::timeout(
        IO_DEADLINE,
        socket.connect(SocketAddr::from((Ipv4Addr::LOCALHOST, target.port))),
    )
    .await??;
    if !owns_listener(&target) {
        return Err(std::io::Error::other("RFB listener changed"));
    }
    Ok((socket, permit))
}

fn permit(dir: &Path, port: u16) -> std::io::Result<Permit> {
    let path = dir.join(port.to_string());
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    Ok(Permit(path))
}

pub(super) async fn vnc(
    State(state): State<WebState>,
    Extension(s): Extension<Arc<BuiltinComputer>>,
    Extension(a): Extension<Admission>,
    ws: WebSocketUpgrade,
) -> Response {
    let Ok(permit) = a.session.vnc_streams.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "subscription_capacity");
    };
    let Some(target) = s.target(a.generation) else {
        return error(StatusCode::CONFLICT, "builtin_stopped");
    };
    let Ok((tcp, peer)) = connect(target).await else {
        return error(StatusCode::BAD_GATEWAY, "builtin_connect_failed");
    };
    let generation = a.generation;
    let activity = s.clone();
    let live = move || {
        state.sessions.is_live(&a.session)
            && session_role(&state, &a.session) == Some(UserRole::Owner)
            && s.target(a.generation).is_some()
    };

    ws.max_message_size(1024 * 1024)
        .max_frame_size(1024 * 1024)
        .on_upgrade(move |socket| async move {
            let (_permit, _peer) = (permit, peer);
            bridge(socket, tcp, live, move || {
                activity.touch(generation);
            })
            .await;
        })
        .into_response()
}

async fn bridge(mut ws: WebSocket, mut tcp: TcpStream, live: impl Fn() -> bool, touch: impl Fn()) {
    let mut buf = [0_u8; 16 * 1024];
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        if !live() {
            break;
        }
        tokio::select! {
            _ = tick.tick() => {},
            msg = ws.recv() => match msg {
                Some(Ok(Message::Binary(data))) if !data.is_empty() && live() => {
                    if !matches!(tokio::time::timeout(IO_DEADLINE,tcp.write_all(&data)).await,Ok(Ok(()))) { break; }
                    touch();
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                _ => break,
            },
            read = tcp.read(&mut buf) => match read {
                Ok(n) if n > 0 && live() => {
                    if !matches!(tokio::time::timeout(IO_DEADLINE,ws.send(Message::Binary(buf[..n].to_vec().into()))).await,Ok(Ok(()))) { break; }
                    touch();
                }
                _ => break,
            },
        }
    }
}

// Verify a listener belongs to the child we started, not merely to a guessed
// loopback port. In particular a bind race can never redirect an Owner socket.
fn owns_listener(target: &Target) -> bool {
    let Ok(table) = std::fs::read_to_string("/proc/net/tcp") else {
        return false;
    };
    let address = format!("0100007F:{:04X}", target.port);
    let Some(inode) = table.lines().find_map(|line| {
        let mut fields = line.split_ascii_whitespace();
        let local = fields.nth(1)?;
        let state = fields.nth(1)?;
        let inode = fields.nth(5)?;
        (local == address && state == "0A").then_some(inode)
    }) else {
        return false;
    };
    let fd = format!("socket:[{inode}]");
    std::fs::read_dir(format!("/proc/{}/fd", target.listener_pid)).is_ok_and(|entries| {
        entries
            .flatten()
            .filter_map(|e| std::fs::read_link(e.path()).ok())
            .any(|p| p == Path::new(&fd))
    })
}

#[cfg(not(target_os = "linux"))]
fn launch(_: &Path) -> std::io::Result<(Target, Box<dyn Send>)> {
    Err(std::io::Error::other(
        "only available in a Linux desktop container",
    ))
}

#[cfg(target_os = "linux")]
fn launch(root: &Path) -> std::io::Result<(Target, Box<dyn Send>)> {
    use std::{
        fs,
        io::{self, Write},
        os::unix::{
            fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
            net::UnixStream,
            process::CommandExt,
        },
        process::{Child, Command, Stdio},
        thread,
    };
    let fail = || io::Error::other("builtin desktop did not become ready");
    fn private_dir(path: &Path) -> io::Result<()> {
        match fs::DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e),
        }
        if !fs::symlink_metadata(path)?.is_dir() {
            return Err(io::Error::other("not a private directory"));
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
    }
    if UnixStream::connect("/tmp/.X11-unix/X99").is_ok() {
        return Err(io::Error::other("display already in use"));
    }
    private_dir(root)?;
    let home = root.join("home");
    private_dir(&home)?;
    let downloads = root.join("downloads");
    private_dir(&downloads)?;
    // On first use point the browser's ordinary download folder at the durable directory.
    match std::os::unix::fs::symlink(&downloads, home.join("Downloads")) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e),
    }
    let runtime = root.join(format!("run-{}", new_token().map_err(|_| fail())?));
    fs::DirBuilder::new().mode(0o700).create(&runtime)?;

    // One group for this launch only. Never reap the group leader before the
    // final signal: an exited but unreaped child still reserves its PID.
    struct Group {
        dir: PathBuf,
        children: Vec<Child>,
        pgid: Option<i32>,
    }
    impl Drop for Group {
        fn drop(&mut self) {
            if let Some(pgid) = self.pgid {
                let signal = |kind| {
                    let _ = Command::new("/usr/bin/kill")
                        .args([kind, "--", &format!("-{pgid}")])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                };
                signal("-TERM");
                // Give Xvfb a chance to unlink its own socket. Do not unlink an
                // X socket ourselves: a later process might already own it.
                thread::sleep(Duration::from_millis(200));
                signal("-KILL");
            }
            for child in &mut self.children {
                let _ = child.kill();
                let _ = child.wait();
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
    let mut group = Group {
        dir: runtime.clone(),
        children: Vec::new(),
        pgid: None,
    };
    let permits = runtime.join("peers");
    private_dir(&permits)?;
    let auth = runtime.join("Xauthority");
    // Binary Xauthority record (FamilyWild, display 99). Clients never receive it.
    let mut cookie = [0u8; 16];
    getrandom::fill(&mut cookie).map_err(|_| fail())?;
    let mut record = Vec::from(0xffff_u16.to_be_bytes());
    for field in [
        &b""[..],
        &b"99"[..],
        &b"MIT-MAGIC-COOKIE-1"[..],
        &cookie[..],
    ] {
        record.extend_from_slice(&(field.len() as u16).to_be_bytes());
        record.extend_from_slice(field);
    }
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&auth)?
        .write_all(&record)?;
    let command = |name: &str| {
        let mut cmd = Command::new(Path::new("/usr/bin").join(name));
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .env("HOME", &home)
            .env("DISPLAY", ":99")
            .env("XAUTHORITY", &auth)
            .env("XDG_RUNTIME_DIR", &runtime)
            .env("LOOM_RFB_PEERS", &permits)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    };
    let x = command("Xvfb")
        .args([
            ":99",
            "-screen",
            "0",
            "1280x800x24",
            "-nolisten",
            "tcp",
            "-auth",
        ])
        .arg(&auth)
        .process_group(0)
        .spawn()?;
    let pgid = x.id() as i32;
    group.pgid = Some(pgid);
    group.children.push(x);
    // Probe the new X server with the new cookie, not just existence of its socket.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut probe = command("xdotool")
            .arg("getdisplaygeometry")
            .process_group(pgid)
            .spawn()?;
        let until = Instant::now() + Duration::from_millis(350);
        let ready = loop {
            if let Some(status) = probe.try_wait()? {
                break status.success();
            }
            if Instant::now() >= until {
                let _ = probe.kill();
                let _ = probe.wait();
                break false;
            }
            thread::sleep(Duration::from_millis(10));
        };
        if ready {
            break;
        }
        if Instant::now() >= deadline {
            return Err(fail());
        }
        thread::sleep(Duration::from_millis(50));
    }
    group
        .children
        .push(command("fluxbox").process_group(pgid).spawn()?);
    let browser = command("falkon")
        .arg("about:blank")
        .process_group(pgid)
        .spawn();
    let browser = match browser {
        Ok(mut child) => {
            thread::sleep(Duration::from_millis(200));
            if child.try_wait()?.is_none() {
                child
            } else {
                command("xterm").process_group(pgid).spawn()?
            }
        }
        Err(_) => command("xterm").process_group(pgid).spawn()?,
    };
    group.children.push(browser);
    let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?
        .local_addr()?
        .port();
    let vnc = command("x11vnc")
        .args([
            "-display",
            ":99",
            "-localhost",
            "-listen",
            "127.0.0.1",
            "-no6",
            "-rfbport",
            &port.to_string(),
            "-forever",
            "-shared",
            "-nopw",
            "-noxdamage",
            "-ncache",
            "0",
            "-accept",
            r#"test "$RFB_CLIENT_IP" = 127.0.0.1 && test -f "$LOOM_RFB_PEERS/$RFB_CLIENT_PORT""#,
        ])
        .process_group(pgid)
        .spawn()?;
    let target = Target {
        port,
        permits,
        listener_pid: vnc.id(),
        pgid: Some(pgid),
        auth,
        home,
    };
    group.children.push(vnc);
    let probe_runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let target = target.clone();
        let ready = probe_runtime.block_on(async move {
            let Ok((mut tcp, _permit)) = connect(target).await else {
                return false;
            };
            let mut banner = [0_u8; 12];
            matches!(
                tokio::time::timeout(Duration::from_millis(400), tcp.read_exact(&mut banner)).await,
                Ok(Ok(_))
            ) && &banner == b"RFB 003.008\n"
        });
        if ready {
            break;
        }
        if Instant::now() >= deadline {
            return Err(fail());
        }
        thread::sleep(Duration::from_millis(60));
    }
    Ok((target, Box::new(group)))
}

struct BuiltinProvider {
    service: Weak<BuiltinComputer>,
    generation: u64,
}

impl BuiltinProvider {
    fn active_target(&self) -> Result<(Target, OperationGuard), ComputerFailure> {
        let Some(service) = self.service.upgrade() else {
            return Err(ComputerFailure::BackendUnavailable);
        };
        service
            .begin_operation(self.generation, true)
            .ok_or(ComputerFailure::BackendUnavailable)
    }
}

impl Provider for BuiltinProvider {
    fn info(&self) -> Result<DeviceInfo, ComputerFailure> {
        let (_target, _operation) = self.active_target()?;
        Ok(DeviceInfo {
            id: BUILTIN_DEVICE_ID.to_owned(),
            platform: "linux".to_owned(),
            bounds: Bounds {
                x: 0,
                y: 0,
                width: DESKTOP_WIDTH,
                height: DESKTOP_HEIGHT,
            },
        })
    }

    fn capture(&self, max_width: u32, max_height: u32) -> Result<Frame, ComputerFailure> {
        let (target, _operation) = self.active_target()?;
        capture_rfb_png(&target, max_width, max_height)
    }

    fn input(&self, command: &InputCommand) -> Result<(), ComputerFailure> {
        let (target, _operation) = self.active_target()?;
        inject_x11_input(&target, command)
    }

    fn release(&self) -> Result<(), ComputerFailure> {
        let Some(service) = self.service.upgrade() else {
            return Ok(());
        };
        // Release is often the cleanup that precedes an idle stop; count it as
        // an operation without refreshing the idle clock that selected it.
        let Some((target, _operation)) = service.begin_operation(self.generation, false) else {
            // Process group is already stopped; no held keys can remain.
            return Ok(());
        };
        release_x11_input(&target)
    }
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffff_u32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn push_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let checksum = crc32(&out[start..]);
    out.extend_from_slice(&checksum.to_be_bytes());
}

fn encode_rgb_png(width: u32, height: u32, rgb: &[u8]) -> Result<Vec<u8>, ComputerFailure> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(3))
        .ok_or(ComputerFailure::Invalid)?;
    if width == 0
        || height == 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || rgb.len() != expected
    {
        return Err(ComputerFailure::Invalid);
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    let stride = (width as usize) * 3;
    for y in 0..(height as usize) {
        encoder
            .write_all(&[0u8])
            .map_err(|_| ComputerFailure::EncoderUnavailable)?;
        encoder
            .write_all(&rgb[y * stride..(y + 1) * stride])
            .map_err(|_| ComputerFailure::EncoderUnavailable)?;
    }
    let compressed = encoder
        .finish()
        .map_err(|_| ComputerFailure::EncoderUnavailable)?;

    let mut png = Vec::with_capacity(64 + compressed.len());
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // 8-bit depth
    ihdr[9] = 2; // RGB truecolor
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &compressed);
    push_png_chunk(&mut png, b"IEND", &[]);
    if png.len() > MAX_FRAME_BYTES {
        return Err(ComputerFailure::Invalid);
    }
    Ok(png)
}

fn downscale_rgb(
    width: u32,
    height: u32,
    rgb: &[u8],
    max_width: u32,
    max_height: u32,
) -> (u32, u32, Vec<u8>, f64) {
    let max_w = max_width.clamp(1, MAX_DIMENSION);
    let max_h = max_height.clamp(1, MAX_DIMENSION);
    if width <= max_w && height <= max_h {
        return (width, height, rgb.to_vec(), 1.0);
    }
    let scale = (f64::from(max_w) / f64::from(width)).min(f64::from(max_h) / f64::from(height));
    let out_w = ((f64::from(width) * scale).round() as u32).clamp(1, max_w);
    let out_h = ((f64::from(height) * scale).round() as u32).clamp(1, max_h);
    let mut out = vec![0u8; (out_w as usize) * (out_h as usize) * 3];
    for dy in 0..out_h {
        let sy = ((u64::from(dy) * u64::from(height)) / u64::from(out_h)).min(u64::from(height - 1))
            as usize;
        for dx in 0..out_w {
            let sx = ((u64::from(dx) * u64::from(width)) / u64::from(out_w))
                .min(u64::from(width - 1)) as usize;
            let src = (sy * (width as usize) + sx) * 3;
            let dst = ((dy as usize) * (out_w as usize) + (dx as usize)) * 3;
            out[dst..dst + 3].copy_from_slice(&rgb[src..src + 3]);
        }
    }
    (out_w, out_h, out, f64::from(out_w) / f64::from(width))
}

fn capture_rfb_png(
    target: &Target,
    max_width: u32,
    max_height: u32,
) -> Result<Frame, ComputerFailure> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| ComputerFailure::Failed)?;
    let target = target.clone();
    let (width, height, rgb) = runtime.block_on(async move {
        tokio::time::timeout(Duration::from_secs(4), capture_rfb_raw(target))
            .await
            .map_err(|_| ComputerFailure::Timeout)?
    })?;
    let (out_w, out_h, scaled_rgb, scale) =
        downscale_rgb(width, height, &rgb, max_width, max_height);
    let png = encode_rgb_png(out_w, out_h, &scaled_rgb)?;
    Ok(Frame {
        png,
        width: out_w,
        height: out_h,
        bounds: Bounds {
            x: 0,
            y: 0,
            width,
            height,
        },
        scale,
        captured_at: now_ms(),
    })
}

async fn capture_rfb_raw(target: Target) -> Result<(u32, u32, Vec<u8>), ComputerFailure> {
    let (mut tcp, _permit) = connect(target)
        .await
        .map_err(|_| ComputerFailure::BackendUnavailable)?;
    let mut banner = [0u8; 12];
    tcp.read_exact(&mut banner)
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    if &banner != b"RFB 003.008\n" {
        return Err(ComputerFailure::Invalid);
    }
    tcp.write_all(b"RFB 003.008\n")
        .await
        .map_err(|_| ComputerFailure::Failed)?;

    let mut sec_count = [0u8; 1];
    tcp.read_exact(&mut sec_count)
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    if sec_count[0] == 0 {
        return Err(ComputerFailure::Failed);
    }
    let mut sec_types = vec![0u8; sec_count[0] as usize];
    tcp.read_exact(&mut sec_types)
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    if !sec_types.contains(&1) {
        return Err(ComputerFailure::Failed);
    }
    tcp.write_all(&[1u8])
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    let mut sec_result = [0u8; 4];
    tcp.read_exact(&mut sec_result)
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    if u32::from_be_bytes(sec_result) != 0 {
        return Err(ComputerFailure::Failed);
    }

    // ClientInit: shared = 1 so existing browser viewers stay connected.
    tcp.write_all(&[1u8])
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    let mut init = [0u8; 24];
    tcp.read_exact(&mut init)
        .await
        .map_err(|_| ComputerFailure::Failed)?;
    let width = u32::from(u16::from_be_bytes([init[0], init[1]]));
    let height = u32::from(u16::from_be_bytes([init[2], init[3]]));
    let name_len = u32::from_be_bytes([init[20], init[21], init[22], init[23]]) as usize;
    if width == 0
        || height == 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || name_len > 65_536
    {
        return Err(ComputerFailure::Invalid);
    }
    if name_len > 0 {
        let mut name = vec![0u8; name_len];
        tcp.read_exact(&mut name)
            .await
            .map_err(|_| ComputerFailure::Failed)?;
    }

    // SetPixelFormat: 32bpp little-endian RGBX (R@0, G@8, B@16), SetEncodings: [Raw(0)],
    // FramebufferUpdateRequest(incremental=0, 0,0, width,height).
    let w_be = (width as u16).to_be_bytes();
    let h_be = (height as u16).to_be_bytes();
    let mut setup = Vec::with_capacity(38);
    setup.extend_from_slice(&[
        0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0,
    ]);
    setup.extend_from_slice(&[2, 0, 0, 1, 0, 0, 0, 0]);
    setup.extend_from_slice(&[3, 0, 0, 0, 0, 0, w_be[0], w_be[1], h_be[0], h_be[1]]);
    tcp.write_all(&setup)
        .await
        .map_err(|_| ComputerFailure::Failed)?;

    let mut rgb = vec![0u8; (width as usize) * (height as usize) * 3];
    for _ in 0..32 {
        let mut msg = [0u8; 1];
        tcp.read_exact(&mut msg)
            .await
            .map_err(|_| ComputerFailure::Failed)?;
        match msg[0] {
            0 => {
                let mut hdr = [0u8; 3];
                tcp.read_exact(&mut hdr)
                    .await
                    .map_err(|_| ComputerFailure::Failed)?;
                let rects = u16::from_be_bytes([hdr[1], hdr[2]]);
                let mut row_buf = Vec::new();
                for _ in 0..rects {
                    let mut rh = [0u8; 12];
                    tcp.read_exact(&mut rh)
                        .await
                        .map_err(|_| ComputerFailure::Failed)?;
                    let rx = u32::from(u16::from_be_bytes([rh[0], rh[1]]));
                    let ry = u32::from(u16::from_be_bytes([rh[2], rh[3]]));
                    let rw = u32::from(u16::from_be_bytes([rh[4], rh[5]]));
                    let rh_px = u32::from(u16::from_be_bytes([rh[6], rh[7]]));
                    let enc = i32::from_be_bytes([rh[8], rh[9], rh[10], rh[11]]);
                    if enc != 0 || rx + rw > width || ry + rh_px > height {
                        return Err(ComputerFailure::Invalid);
                    }
                    row_buf.resize((rw as usize) * 4, 0);
                    for dy in 0..rh_px {
                        tcp.read_exact(&mut row_buf)
                            .await
                            .map_err(|_| ComputerFailure::Failed)?;
                        let dst_row = ((ry + dy) as usize) * (width as usize) + (rx as usize);
                        for dx in 0..(rw as usize) {
                            let src = dx * 4;
                            let dst = (dst_row + dx) * 3;
                            rgb[dst] = row_buf[src];
                            rgb[dst + 1] = row_buf[src + 1];
                            rgb[dst + 2] = row_buf[src + 2];
                        }
                    }
                }
                return Ok((width, height, rgb));
            }
            1 => {
                let mut hdr = [0u8; 5];
                tcp.read_exact(&mut hdr)
                    .await
                    .map_err(|_| ComputerFailure::Failed)?;
                let count = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
                let mut skip = vec![0u8; count * 6];
                tcp.read_exact(&mut skip)
                    .await
                    .map_err(|_| ComputerFailure::Failed)?;
            }
            2 => {}
            3 => {
                let mut hdr = [0u8; 7];
                tcp.read_exact(&mut hdr)
                    .await
                    .map_err(|_| ComputerFailure::Failed)?;
                let len = u32::from_be_bytes([hdr[3], hdr[4], hdr[5], hdr[6]]) as usize;
                if len > 1024 * 1024 {
                    return Err(ComputerFailure::Invalid);
                }
                let mut skip = vec![0u8; len];
                tcp.read_exact(&mut skip)
                    .await
                    .map_err(|_| ComputerFailure::Failed)?;
            }
            _ => return Err(ComputerFailure::Invalid),
        }
    }
    Err(ComputerFailure::Failed)
}

#[cfg(not(target_os = "linux"))]
fn inject_x11_input(_: &Target, _: &InputCommand) -> Result<(), ComputerFailure> {
    Err(ComputerFailure::Unavailable)
}

#[cfg(not(target_os = "linux"))]
fn release_x11_input(_: &Target) -> Result<(), ComputerFailure> {
    Ok(())
}

#[cfg(target_os = "linux")]
fn run_x11_tool(
    target: &Target,
    tool: &str,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
) -> Result<(), ComputerFailure> {
    use std::{
        os::unix::process::CommandExt,
        process::{Command, Stdio},
        thread,
    };
    let mut cmd = Command::new(Path::new("/usr/bin").join(tool));
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("HOME", &target.home)
        .env("DISPLAY", ":99")
        .env("XAUTHORITY", &target.auth)
        .args(args)
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(pgid) = target.pgid {
        cmd.process_group(pgid);
    }
    let mut child = cmd.spawn().map_err(|_| ComputerFailure::InputFailed)?;
    if let Some(bytes) = stdin_bytes {
        if let Some(mut pipe) = child.stdin.take() {
            pipe.write_all(bytes)
                .map_err(|_| ComputerFailure::InputFailed)?;
        }
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return if status.success() {
                    Ok(())
                } else {
                    Err(ComputerFailure::InputFailed)
                };
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(ComputerFailure::Timeout);
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return Err(ComputerFailure::InputFailed),
        }
    }
}

#[cfg(target_os = "linux")]
fn x11_keysym(key: KeyName) -> &'static str {
    match key {
        KeyName::Enter => "Return",
        KeyName::Tab => "Tab",
        KeyName::Escape => "Escape",
        KeyName::Backspace => "BackSpace",
        KeyName::Delete => "Delete",
        KeyName::Space => "space",
        KeyName::Left => "Left",
        KeyName::Right => "Right",
        KeyName::Up => "Up",
        KeyName::Down => "Down",
        KeyName::Home => "Home",
        KeyName::End => "End",
        KeyName::PageUp => "Prior",
        KeyName::PageDown => "Next",
        KeyName::Shift => "Shift_L",
        KeyName::Ctrl => "Control_L",
        KeyName::Alt => "Alt_L",
        KeyName::Meta => "Super_L",
        KeyName::F1 => "F1",
        KeyName::F2 => "F2",
        KeyName::F3 => "F3",
        KeyName::F4 => "F4",
        KeyName::F5 => "F5",
        KeyName::F6 => "F6",
        KeyName::F7 => "F7",
        KeyName::F8 => "F8",
        KeyName::F9 => "F9",
        KeyName::F10 => "F10",
        KeyName::F11 => "F11",
        KeyName::F12 => "F12",
    }
}

#[cfg(target_os = "linux")]
fn inject_x11_input(target: &Target, command: &InputCommand) -> Result<(), ComputerFailure> {
    match command {
        InputCommand::Pointer {
            x,
            y,
            button,
            action,
        } => {
            let xs = x.to_string();
            let ys = y.to_string();
            match action {
                PointerAction::Move => {
                    run_x11_tool(target, "xdotool", &["mousemove", &xs, &ys], None)
                }
                PointerAction::Click => {
                    let btn = match button.unwrap_or(PointerButton::Left) {
                        PointerButton::Left => "1",
                        PointerButton::Middle => "2",
                        PointerButton::Right => "3",
                    };
                    run_x11_tool(
                        target,
                        "xdotool",
                        &["mousemove", &xs, &ys, "click", btn],
                        None,
                    )
                }
            }
        }
        InputCommand::Wheel { x, y, delta } => {
            if *delta == 0 {
                return Err(ComputerFailure::Invalid);
            }
            let xs = x.to_string();
            let ys = y.to_string();
            let btn = if *delta > 0 { "4" } else { "5" };
            let repeat = delta.unsigned_abs().clamp(1, 20).to_string();
            run_x11_tool(
                target,
                "xdotool",
                &["mousemove", &xs, &ys, "click", "--repeat", &repeat, btn],
                None,
            )
        }
        InputCommand::Key { key } => run_x11_tool(
            target,
            "xdotool",
            &["key", "--clearmodifiers", x11_keysym(*key)],
            None,
        ),
        InputCommand::Text { text } => {
            if text.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
                run_x11_tool(
                    target,
                    "xdotool",
                    &["type", "--clearmodifiers", "--delay", "12", "--", text],
                    None,
                )
            } else {
                // Unicode / CJK text: stage via foreground `xclip -quiet` (no fork/setsid
                // daemon) and paste with Ctrl+V, then unconditionally reap xclip.
                paste_x11_text(target, text)
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn paste_x11_text(target: &Target, text: &str) -> Result<(), ComputerFailure> {
    use std::{
        os::unix::process::CommandExt,
        process::{Child, Command, Stdio},
        thread,
    };
    struct Reap(Child);
    impl Drop for Reap {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut cmd = Command::new("/usr/bin/xclip");
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("HOME", &target.home)
        .env("DISPLAY", ":99")
        .env("XAUTHORITY", &target.auth)
        .args(["-selection", "clipboard", "-in", "-quiet"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(pgid) = target.pgid {
        cmd.process_group(pgid);
    }
    let mut child = cmd.spawn().map_err(|_| ComputerFailure::InputFailed)?;
    let write_res = child
        .stdin
        .take()
        .ok_or(ComputerFailure::InputFailed)
        .and_then(|mut pipe| {
            pipe.write_all(text.as_bytes())
                .map_err(|_| ComputerFailure::InputFailed)
        });
    let _reap = Reap(child);
    write_res?;
    thread::sleep(Duration::from_millis(40));
    let paste_res = run_x11_tool(
        target,
        "xdotool",
        &["key", "--clearmodifiers", "ctrl+v"],
        None,
    );
    thread::sleep(Duration::from_millis(80));
    paste_res
}

#[cfg(target_os = "linux")]
fn release_x11_input(target: &Target) -> Result<(), ComputerFailure> {
    let _ = run_x11_tool(
        target,
        "xdotool",
        &[
            "keyup",
            "Shift_L",
            "Shift_R",
            "Control_L",
            "Control_R",
            "Alt_L",
            "Alt_R",
            "Super_L",
            "Super_R",
        ],
        None,
    );
    let _ = run_x11_tool(
        target,
        "xdotool",
        &["mouseup", "1", "mouseup", "2", "mouseup", "3"],
        None,
    );
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::{IdentityStore, WebConfig, WebServer, WebSessions};
    use loom_core::{
        application::{CoreConfig, embedded},
        runtime_discovery::RuntimeSearchEnvironment,
    };
    use reqwest::Client;
    use std::fs;
    use tokio::net::TcpListener;

    // Real routes, middleware, WebSocket upgrade and credential registry. Only
    // the local desktop process is replaced by a loopback echo endpoint.
    #[tokio::test]
    async fn owner_socket_requires_both_proofs_and_dies_on_revocation() {
        let root = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("loom-rfb-{}", uuid::Uuid::new_v4()));
        let data = root.join("data");
        let ui = root.join("ui");
        let peers = root.join("peers");
        for d in [&data, &ui, &peers] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(ui.join("index.html"), "test").unwrap();
        let (core, runner) = embedded(
            CoreConfig {
                data_dir: data.clone(),
                skill_library_root: root.join("skills"),
                runtime_camp_files_root: loom_core::storage_layout::server_runtime_root(&data)
                    .unwrap(),
                mcp_config_path: None,
                require_existing_authority: false,
                automation_scheduler_control: None,
                removed_skill_project_roots: Default::default(),
            },
            Arc::new(RuntimeSearchEnvironment::capture_initial()),
        )
        .unwrap();
        let core_task = tokio::spawn(runner.run());
        core.wait_ready().await.unwrap();
        let member = {
            let (store, code) = IdentityStore::open(&data, true, None, None).unwrap();
            store
                .claim_owner_github("42", "owner", None, None, code.as_deref())
                .unwrap();
            store.update_settings(true, "owner").unwrap();
            let invite = store
                .create_invite("owner", String::new(), 3600, None, None)
                .unwrap();
            store
                .redeem_invite_with_password(
                    &invite.token,
                    "Guest",
                    "guest",
                    "sample passphrase only",
                )
                .unwrap()
                .id
        };
        let admin = new_token().unwrap();
        let sessions = Arc::new(WebSessions::new(&admin).unwrap());
        let server = WebServer::start_with_sessions(
            core,
            WebConfig {
                listen: "127.0.0.1:0".parse().unwrap(),
                ui_directory: ui,
                public_origin: None,
                allow_insecure_lan: false,
            },
            sessions.clone(),
            None,
            &data,
        )
        .await
        .unwrap();
        let session_for = |id: &str| {
            let ticket = sessions.login_ticket_for_user(id).unwrap();
            let grant = sessions.authorize_ticket(&ticket).unwrap();
            sessions.issue_ticket(grant, new_token().unwrap()).unwrap()
        };
        let (owner, principal) = session_for("owner");
        let (another, _) = session_for("owner");
        let (member, _) = session_for(&member);
        let origin = format!("http://{}", server.status()["listen"].as_str().unwrap());
        let api = format!("{origin}/api/v1/computer/builtin");
        let client = Client::new();
        for (method, path) in [
            (Method::GET, "status"),
            (Method::POST, "start"),
            (Method::POST, "stop"),
            (Method::POST, "ticket"),
        ] {
            let reply = client
                .request(method, format!("{api}/{path}"))
                .bearer_auth(&member)
                .send()
                .await
                .unwrap();
            assert_eq!(reply.status(), 404);
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let service = &server.builtin_computer;
        let target = Target {
            listener_pid: std::process::id(),
            port: listener.local_addr().unwrap().port(),
            pgid: None,
            permits: peers,
            auth: root.join("Xauthority"),
            home: root.join("home"),
        };
        let provider: Arc<dyn Provider> = Arc::new(BuiltinProvider {
            service: Arc::downgrade(service),
            generation: 1,
        });
        let computer = Arc::new(Computer::with_provider(provider, service.epoch.clone()));
        service.lock().running = Some(Running {
            _children: Box::new(()),
            target,
            computer,
            generation: 1,
            started_ms: 1,
            last_ms: 1,
            activity: Instant::now(),
            operations: 0,
        });
        let issue = || async {
            let r = client
                .post(format!("{api}/ticket"))
                .bearer_auth(&owner)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            let cookie = r.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .to_owned();
            let response: Value = r.json().await.unwrap();
            assert_eq!(response["wsPath"], WS_PATH);
            (response["ticket"].as_str().unwrap().to_owned(), cookie)
        };
        let ws = |key: &str| {
            client
                .get(format!("{origin}{WS_PATH}?ticket={key}"))
                .header(header::CONNECTION, "Upgrade")
                .header(header::UPGRADE, "websocket")
                .header("Sec-WebSocket-Version", "13")
                .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        };
        let (expired, c) = issue().await;
        service.lock().tickets.get_mut(&expired).unwrap().expires = Instant::now();
        assert_eq!(
            ws(&expired)
                .header(header::COOKIE, c)
                .header(header::ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        let (key, c) = issue().await;
        assert_eq!(
            ws(&key)
                .header(header::ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            ws(&key)
                .header(header::COOKIE, &c)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            ws(&key)
                .header(header::COOKIE, &c)
                .header(header::ORIGIN, "https://unrelated.invalid")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            ws(&key)
                .bearer_auth(&another)
                .header(header::COOKIE, &c)
                .header(header::ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            ws(&key)
                .bearer_auth(&member)
                .header(header::COOKIE, &c)
                .header(header::ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        let echo = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 2];
            socket.read_exact(&mut bytes).await.unwrap();
            assert_eq!(&bytes, b"ok");
            socket.write_all(&bytes).await.unwrap();
            let mut end = [0; 1];
            socket.read(&mut end).await.unwrap_or(0)
        });
        let response = ws(&key)
            .header(header::COOKIE, &c)
            .header(header::ORIGIN, &origin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 101);
        let mut socket = response.upgrade().await.unwrap();
        assert_eq!(
            ws(&key)
                .header(header::COOKIE, &c)
                .header(header::ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        // Prove the forwarded bridge frame, not ticket issue/consume, refreshes activity.
        service.lock().running.as_mut().unwrap().last_ms = 1;
        // Two synthetic bytes in one complete masked client binary frame.
        socket
            .write_all(&[0x82, 0x82, 1, 2, 3, 4, b'o' ^ 1, b'k' ^ 2])
            .await
            .unwrap();
        let mut frame = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(3), socket.read_exact(&mut frame))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame, [0x82, 2, b'o', b'k']);
        assert!(service.lock().running.as_ref().unwrap().last_ms > 1);
        sessions.revoke(&principal).unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), echo)
                .await
                .unwrap()
                .unwrap(),
            0
        );
        server.shutdown().await;
        core_task.abort();
        let _ = core_task.await;
        let _ = fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn rfb_capture_produces_valid_png_frame_and_stop_retires_computer() {
        let root = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("loom-rfb-png-{}", uuid::Uuid::new_v4()));
        let peers = root.join("peers");
        fs::create_dir_all(&peers).unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Mock minimal RFB 3.8 server returning a 4x2 solid-color Raw frame.
        let rfb_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            sock.write_all(b"RFB 003.008\n").await.unwrap();
            let mut client_ver = [0u8; 12];
            sock.read_exact(&mut client_ver).await.unwrap();
            assert_eq!(&client_ver, b"RFB 003.008\n");
            sock.write_all(&[1, 1]).await.unwrap(); // 1 security type: None(1)
            let mut chosen = [0u8; 1];
            sock.read_exact(&mut chosen).await.unwrap();
            assert_eq!(chosen, [1]);
            sock.write_all(&0u32.to_be_bytes()).await.unwrap(); // OK
            let mut client_init = [0u8; 1];
            sock.read_exact(&mut client_init).await.unwrap();
            assert_eq!(client_init, [1]); // shared
            let mut server_init = [0u8; 24];
            server_init[0..2].copy_from_slice(&4u16.to_be_bytes());
            server_init[2..4].copy_from_slice(&2u16.to_be_bytes());
            sock.write_all(&server_init).await.unwrap();
            // Read SetPixelFormat (20) + SetEncodings (8) + FramebufferUpdateRequest (10).
            let mut setup = [0u8; 38];
            sock.read_exact(&mut setup).await.unwrap();
            assert_eq!(setup[0], 0);
            assert_eq!(setup[20], 2);
            assert_eq!(setup[28], 3);
            let mut update = Vec::new();
            update.extend_from_slice(&[0, 0, 0, 1]); // FramebufferUpdate, 1 rect
            update.extend_from_slice(&0u16.to_be_bytes()); // x
            update.extend_from_slice(&0u16.to_be_bytes()); // y
            update.extend_from_slice(&4u16.to_be_bytes()); // w
            update.extend_from_slice(&2u16.to_be_bytes()); // h
            update.extend_from_slice(&0i32.to_be_bytes()); // Raw encoding
            for i in 0..8u8 {
                update.extend_from_slice(&[10 + i, 100 + i, 200 + i, 0]);
            }
            sock.write_all(&update).await.unwrap();
        });
        let target = Target {
            port,
            listener_pid: std::process::id(),
            pgid: None,
            permits: peers,
            auth: root.join("Xauthority"),
            home: root.join("home"),
        };
        let frame = tokio::task::spawn_blocking(move || capture_rfb_png(&target, 1280, 800))
            .await
            .unwrap()
            .unwrap();
        rfb_task.await.unwrap();
        assert_eq!(frame.width, 4);
        assert_eq!(frame.height, 2);
        assert_eq!(
            &frame.png[..8],
            &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]
        );
        assert_eq!(&frame.png[12..16], b"IHDR");
        assert_eq!(u32::from_be_bytes(frame.png[16..20].try_into().unwrap()), 4);
        assert_eq!(u32::from_be_bytes(frame.png[20..24].try_into().unwrap()), 2);
        let _ = fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn idle_sleep_waits_for_active_operation_and_respects_generation() {
        let root = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("loom-rfb-idle-{}", uuid::Uuid::new_v4()));
        let peers = root.join("peers");
        fs::create_dir_all(&peers).unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut manager = BuiltinComputer::new(&root);
        manager.idle = Duration::from_millis(25);
        let service = Arc::new(manager);
        let target = Target {
            port,
            listener_pid: std::process::id(),
            pgid: None,
            permits: peers,
            auth: root.join("Xauthority"),
            home: root.join("home"),
        };
        let provider: Arc<dyn Provider> = Arc::new(BuiltinProvider {
            service: Arc::downgrade(&service),
            generation: 1,
        });
        let computer = Arc::new(Computer::with_provider(provider, service.epoch.clone()));
        service.lock().running = Some(Running {
            _children: Box::new(()),
            target,
            computer,
            generation: 1,
            started_ms: 1,
            last_ms: 1,
            activity: Instant::now(),
            operations: 0,
        });
        let stale = || Instant::now() - Duration::from_secs(1);
        service.lock().running.as_mut().unwrap().activity = stale();
        // Release-style guard counts as an operation without extending idle.
        let operation = service.begin_operation(1, false).unwrap();
        service.lock().running.as_mut().unwrap().activity = stale();
        assert!(
            !service.stop(Some(1)),
            "an active operation keeps the desktop awake"
        );
        drop(operation);
        service.lock().running.as_mut().unwrap().activity = stale();
        assert!(
            service.stop(Some(1)),
            "the idle desktop stops after the operation ends"
        );
        assert!(service.lock().running.is_none());
        // A late guard drop from an older generation must not decrement the new run.
        service.lock().running = Some(Running {
            _children: Box::new(()),
            target: Target {
                port,
                listener_pid: std::process::id(),
                pgid: None,
                permits: root.join("peers"),
                auth: root.join("Xauthority"),
                home: root.join("home"),
            },
            computer: Arc::new(Computer::with_provider(
                Arc::new(BuiltinProvider {
                    service: Arc::downgrade(&service),
                    generation: 2,
                }),
                service.epoch.clone(),
            )),
            generation: 2,
            started_ms: 1,
            last_ms: 1,
            activity: Instant::now(),
            operations: 1,
        });
        let stale_guard = OperationGuard {
            service: Arc::downgrade(&service),
            generation: 1,
        };
        drop(stale_guard);
        assert_eq!(service.lock().running.as_ref().unwrap().operations, 1);
        let _ = fs::remove_dir_all(root);
    }
}
