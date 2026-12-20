//! Linux integration harness helpers. Each B target compiles its own copy.
#![allow(dead_code)]

use anyhow::{Context, Result, bail};
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) struct RemoveDir(pub(super) PathBuf);

impl Drop for RemoveDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
pub(super) struct Processes {
    pub(super) server: Option<std::process::Child>,
    pub(super) node: Option<std::process::Child>,
}

impl Processes {
    pub(super) fn stop(&mut self) {
        if let Some(mut node) = self.node.take() {
            let _ = node.kill();
            let _ = node.wait();
        }
        let Some(mut server) = self.server.take() else {
            return;
        };
        let _ = Command::new("kill")
            .args(["-TERM", &server.id().to_string()])
            .status();
        let started = Instant::now();
        loop {
            if server.try_wait().ok().flatten().is_some() {
                break;
            }
            if started.elapsed() > Duration::from_secs(15) {
                let _ = server.kill();
                let _ = server.wait();
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Processes {
    fn drop(&mut self) {
        self.stop();
    }
}

// B2 and B6 keep their own process guards; only the server field is inspected here.
pub(super) fn wait_listener(
    a: &Path,
    processes: &mut crate::Processes,
    server_err: &Path,
    limit: Duration,
) -> Result<String> {
    let listener = a.join("loom-node-listener.json");
    let started = Instant::now();
    while !listener.exists() {
        if processes
            .server
            .as_mut()
            .and_then(|server| server.try_wait().ok())
            .flatten()
            .is_some()
        {
            bail!(
                "loom-server exited before listening\n{}",
                fs::read_to_string(server_err).unwrap_or_default()
            );
        }
        if started.elapsed() > limit {
            bail!(
                "loom-server did not publish a listener\n{}",
                fs::read_to_string(server_err).unwrap_or_default()
            );
        }
        thread::sleep(Duration::from_millis(200));
    }
    let value: serde_json::Value = serde_json::from_slice(&fs::read(&listener)?)?;
    value["origin"]
        .as_str()
        .map(str::to_owned)
        .context("listener file has no origin")
}

pub(super) fn contains_sqlite(dir: &Path) -> bool {
    let mut pending = vec![dir.to_path_buf()];
    while let Some(path) = pending.pop() {
        let Ok(entries) = fs::read_dir(&path) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.contains("sqlite") {
                return true;
            }
            if entry.path().is_dir() {
                pending.push(entry.path());
            }
        }
    }
    false
}

pub(super) fn is_listening(pid: u32) -> bool {
    !listen_addresses(pid).is_empty()
}

pub(super) fn listen_addresses(pid: u32) -> Vec<String> {
    let inodes = process_socket_inodes(pid);
    let mut addresses = Vec::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        for line in text.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() > 9 && cols[3] == "0A" && inodes.iter().any(|inode| inode == cols[9]) {
                addresses.push(cols[1].to_owned());
            }
        }
    }
    addresses
}

fn process_socket_inodes(pid: u32) -> Vec<String> {
    let mut inodes = Vec::new();
    let Ok(entries) = fs::read_dir(format!("/proc/{pid}/fd")) else {
        return inodes;
    };
    for entry in entries.flatten() {
        if let Ok(target) = fs::read_link(entry.path()) {
            let text = target.to_string_lossy();
            if let Some(rest) = text.strip_prefix("socket:[")
                && let Some(inode) = rest.strip_suffix(']')
            {
                inodes.push(inode.to_owned());
            }
        }
    }
    inodes
}

pub(super) fn describe_sockets(pid: u32) -> String {
    let mut lines = Vec::new();
    if let Ok(entries) = fs::read_dir(format!("/proc/{pid}/fd")) {
        for entry in entries.flatten() {
            if let Ok(target) = fs::read_link(entry.path()) {
                lines.push(target.display().to_string());
            }
        }
    }
    lines.join(", ")
}

pub(super) fn spawn_node(
    data: &Path,
    bin: &Path,
    connect: &str,
    pair_code: Option<&str>,
    stderr: &Path,
) -> Result<std::process::Child> {
    let mut command = Command::new(env!("CARGO_BIN_EXE_loom-node"));
    command
        .env("PATH", bin)
        .arg("--data-dir")
        .arg(data)
        .arg("--server")
        .arg(connect);
    if let Some(code) = pair_code {
        command.arg("--pair-code").arg(code);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(fs::File::create(stderr)?))
        .spawn()
        .context("failed to start loom-node")
}

pub(super) fn node_with_role<'a>(
    list: &'a serde_json::Value,
    role: &str,
) -> Result<&'a serde_json::Value> {
    list["nodes"]
        .as_array()
        .context("nodes")?
        .iter()
        .find(|node| node["role"] == role)
        .with_context(|| format!("no {role} node in {list}"))
}

pub(super) fn spawn_count(path: &Path) -> Result<usize> {
    if !path.exists() {
        return Ok(0);
    }
    let text = fs::read_to_string(path)?;
    Ok(text.lines().filter(|line| !line.trim().is_empty()).count())
}

pub(super) fn node_token(data_dir: &Path) -> Result<String> {
    let value: serde_json::Value = serde_json::from_slice(&fs::read(data_dir.join("node.json"))?)?;
    value["token"]
        .as_str()
        .map(str::to_owned)
        .context("node credential has no token")
}

pub(super) fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
}

pub(super) mod strict_http {
    use super::{Context, Duration, Path, Read, Result, TcpStream, Write, bail};

    pub(crate) fn login(host: &str, data_dir: &Path) -> Result<String> {
        let admin = loom_web::stored_administrator_token(data_dir)?
            .context("administrator token was not stored")?;
        let body = serde_json::json!({
            "protocolVersion": loom_web::HOST_WEB_PROTOCOL_VERSION,
            "administratorToken": admin,
        })
        .to_string();
        let (status, text) = request("POST", host, "/api/v1/login", None, Some(&body))?;
        if status != 200 {
            bail!("login failed ({status}): {text}");
        }
        let value: serde_json::Value = serde_json::from_str(&text).context("login json")?;
        value["token"]
            .as_str()
            .map(str::to_owned)
            .context("login has no token")
    }

    pub(crate) fn api_json(
        method: &str,
        host: &str,
        path: &str,
        session: &str,
        body: Option<&str>,
    ) -> Result<serde_json::Value> {
        let (status, text) = request(method, host, path, Some(session), body)?;
        if status != 200 {
            bail!("{method} {path} failed ({status}): {text}");
        }
        serde_json::from_str(&text).with_context(|| format!("{method} {path} was not JSON: {text}"))
    }

    pub(crate) fn request(
        method: &str,
        host: &str,
        path: &str,
        session: Option<&str>,
        body: Option<&str>,
    ) -> Result<(u16, String)> {
        let mut stream = TcpStream::connect(host).with_context(|| format!("dial {host}"))?;
        stream.set_read_timeout(Some(Duration::from_secs(20)))?;
        let body = body.unwrap_or("");
        let mut request =
            format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
        if let Some(session) = session {
            request.push_str(&format!("Authorization: Bearer {session}\r\n"));
        }
        if !body.is_empty() || method == "POST" {
            request.push_str("Content-Type: application/json\r\n");
            request.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        request.push_str("\r\n");
        request.push_str(body);
        stream.write_all(request.as_bytes())?;
        let mut response = Vec::new();
        stream.read_to_end(&mut response)?;
        let text = String::from_utf8_lossy(&response).into_owned();
        let status = text
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse::<u16>()
            .unwrap_or(0);
        let body = text
            .split_once("\r\n\r\n")
            .map(|(_, body)| body.to_owned())
            .unwrap_or_default();
        Ok((status, body))
    }
}

pub(super) mod partial_read_http {
    use super::{Context, Duration, Path, Read, Result, TcpStream, Write, bail};

    pub(crate) fn login(host: &str, data_dir: &Path) -> Result<String> {
        let admin =
            loom_web::stored_administrator_token(data_dir)?.context("administrator token")?;
        let body = serde_json::json!({
            "protocolVersion": loom_web::HOST_WEB_PROTOCOL_VERSION,
            "administratorToken": admin,
        })
        .to_string();
        let (status, text) = request("POST", host, "/api/v1/login", None, Some(&body))?;
        if status != 200 {
            bail!("login failed ({status}): {text}");
        }
        let value: serde_json::Value = serde_json::from_str(&text)?;
        value["token"]
            .as_str()
            .map(str::to_owned)
            .context("login has no token")
    }

    pub(crate) fn api_json(
        method: &str,
        host: &str,
        path: &str,
        session: &str,
        body: Option<&str>,
    ) -> Result<serde_json::Value> {
        let (status, text) = request(method, host, path, Some(session), body)?;
        if status != 200 {
            bail!("{method} {path} failed ({status}): {text}");
        }
        serde_json::from_str(&text).with_context(|| format!("{method} {path} was not JSON: {text}"))
    }

    pub(crate) fn request(
        method: &str,
        host: &str,
        path: &str,
        bearer: Option<&str>,
        body: Option<&str>,
    ) -> Result<(u16, String)> {
        let mut stream = TcpStream::connect(host)?;
        stream.set_read_timeout(Some(Duration::from_secs(20)))?;
        let body = body.unwrap_or("");
        let mut request =
            format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
        if let Some(bearer) = bearer {
            request.push_str(&format!("Authorization: Bearer {bearer}\r\n"));
        }
        if !body.is_empty() || method == "POST" {
            request.push_str("Content-Type: application/json\r\n");
            request.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        request.push_str("\r\n");
        request.push_str(body);
        stream.write_all(request.as_bytes())?;
        let mut response = Vec::new();
        let _ = stream.read_to_end(&mut response);
        let text = String::from_utf8_lossy(&response).into_owned();
        let status = text
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse::<u16>()
            .unwrap_or(0);
        let raw = text
            .split_once("\r\n\r\n")
            .map(|(_, body)| body.to_owned())
            .unwrap_or_default();
        Ok((status, raw))
    }
}
