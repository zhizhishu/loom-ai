//! Per-listener, opt-in desktop. Only the ticket issuer can open its browser socket.
//! No public port, request-selected command/host, machine-global DISPLAY or bearer in a URL.
use super::{Session, UserRole, WebState, error, new_token, session_role};
use axum::{
    Extension, Json,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpSocket, TcpStream},
};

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
    // Created by the owner process in a private per-boot directory. The child
    // accepts only connections from a source port already bound by this bridge.
    permits: PathBuf,
}

struct Running {
    _children: Box<dyn Send>,
    target: Target,
    generation: u64,
    started_ms: u64,
    last_ms: u64,
    activity: Instant,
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

pub(super) struct BuiltinComputer {
    root: PathBuf,
    available: bool,
    idle: Duration,
    starting: AtomicBool,
    closed: AtomicBool,
    // Serializes stop with launch and cleanup, but never blocks an HTTP executor.
    lifecycle: Mutex<()>,
    inner: Mutex<Inner>,
}

impl BuiltinComputer {
    pub(super) fn new(data: &Path) -> Self {
        let idle = std::env::var("LOOM_BUILTIN_COMPUTER_IDLE_SECONDS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|s| *s > 0)
            .unwrap_or(900);
        Self {
            root: data.join("builtin-computer"),
            available: std::env::var("LOOM_BUILTIN_COMPUTER").as_deref() == Ok("1")
                && cfg!(target_os = "linux")
                && ["Xvfb", "openbox", "x11vnc", "xdotool", "kill"]
                    .iter()
                    .all(|tool| Path::new("/usr/bin").join(tool).is_file())
                && ["falkon", "xterm"]
                    .iter()
                    .any(|tool| Path::new("/usr/bin").join(tool).is_file()),
            idle: Duration::from_secs(idle),
            starting: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            lifecycle: Mutex::new(()),
            inner: Mutex::new(Inner::default()),
        }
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

    fn start(&self) -> Result<(u64, bool), &'static str> {
        let _serial = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        if !self.available || self.closed.load(Ordering::Acquire) {
            return Err("builtin_unavailable");
        }
        if let Some(run) = &self.lock().running {
            return Ok((run.generation, false));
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
        let time = now_ms();
        inner.running = Some(Running {
            _children: children,
            target,
            generation,
            started_ms: time,
            last_ms: time,
            activity: Instant::now(),
        });
        Ok((generation, true))
    }

    fn stop(&self, idle_generation: Option<u64>) -> bool {
        let _serial = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        let mut inner = self.lock();
        if let Some(generation) = idle_generation {
            if !inner.running.as_ref().is_some_and(|r| {
                r.generation == generation
                    && (r.activity.elapsed() >= self.idle || !owns_listener(&r.target))
            }) {
                return false;
            }
        }
        inner.tickets.clear();
        let old = inner.running.take();
        drop(inner);
        drop(old);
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
        inner.tickets.remove(key).map(|t| t.admission)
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
        run.last_ms = now_ms();
        run.activity = Instant::now();
        true
    }
}

pub(super) async fn status(Extension(s): Extension<Arc<BuiltinComputer>>) -> Response {
    Json(s.status()).into_response()
}

pub(super) async fn start(Extension(s): Extension<Arc<BuiltinComputer>>) -> Response {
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
            tokio::spawn(async move {
                let mut ticks = 0_u8;
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let Some(s) = weak.upgrade() else { break };
                    let expired = {
                        let inner = s.lock();
                        let Some(run) = &inner.running else { break };
                        if run.generation != generation {
                            break;
                        }
                        run.activity.elapsed() >= s.idle
                    };
                    ticks = (ticks + 1) % 10;
                    if (expired || ticks == 0)
                        && tokio::task::spawn_blocking(move || s.stop(Some(generation)))
                            .await
                            .unwrap_or(true)
                    {
                        break;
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

pub(super) async fn stop(Extension(s): Extension<Arc<BuiltinComputer>>) -> Response {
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
    let Ok(permit) = a.session.streams.clone().try_acquire_owned() else {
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
        .push(command("openbox").process_group(pgid).spawn()?);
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
            permits: peers,
        };
        service.lock().running = Some(Running {
            _children: Box::new(()),
            target,
            generation: 1,
            started_ms: 1,
            last_ms: 1,
            activity: Instant::now(),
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
}
