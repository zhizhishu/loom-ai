//! Bounded local diagnostics. Never write raw panic payloads to captured stderr.
use std::{
    backtrace::Backtrace,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use crate::{
    diagnostics::{DiagnosticCheck, DiagnosticGroup, DiagnosticStatus},
    platform::private_storage::{
        open_private_append_file, open_private_read_file, prepare_private_directory,
    },
    runtime_failure::{RuntimeFailureView, mask_runtime_text},
};

const MAX_FILE: u64 = 512 * 1024;
const CURRENT: &str = "crash.jsonl";
const PREVIOUS: &str = "crash.prev.jsonl";
static WRITER: Mutex<()> = Mutex::new(());

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct CrashLogEntry {
    pub timestamp: String,
    pub component: String,
    pub kind: String,
    pub message: String,
    pub detail: Option<String>,
}

pub fn install_panic_hook(data_dir: PathBuf, component: &'static str) {
    std::panic::set_hook(Box::new(move |info| {
        let location = info.location().map(|v| v.to_string()).unwrap_or_default();
        let payload = info.payload();
        let message = payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("panic");
        let message = format!("{location} · {message}");
        let trace = Backtrace::force_capture().to_string();
        let frames = trace
            .lines()
            .skip(2)
            .filter(|line| !line.contains("std::panicking") && !line.contains("std/src/panicking"))
            .take(10)
            .collect::<Vec<_>>()
            .join("\n");
        record_error_event(&data_dir, component, "panic", &message, Some(&frames));
        let _ = writeln!(
            std::io::stderr(),
            "{component} panic: {}",
            clean(&message, 300)
        );
    }));
}

// Mask first, then clip. Also cover short credentials below the shared detector's
// confidence thresholds; never copy the rest of a suspect header into a log.
fn clean(raw: &str, max: usize) -> String {
    let masked = mask_runtime_text(raw);
    let mut out = String::new();
    for line in masked.lines() {
        let lower = line.to_ascii_lowercase();
        let cut = [
            "sk-",
            "ghp_",
            "bearer ",
            "bearer\t",
            "basic ",
            "token=",
            "api_key=",
            "api-key:",
            "cookie:",
            "cookie=",
            "authorization:",
            "password=",
            "secret=",
        ]
        .iter()
        .filter_map(|key| {
            lower.match_indices(*key).find_map(|(pos, _)| {
                let embedded =
                    *key == "sk-" && lower[..pos].ends_with(|c: char| c.is_ascii_alphanumeric());
                (!embedded).then_some(pos)
            })
        })
        .min();
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line[..cut.unwrap_or(line.len())].trim());
        if cut.is_some() {
            out.push_str("[REDACTED]");
        }
        if out.len() >= max {
            while out.len() > max {
                out.pop();
            }
            break;
        }
    }
    out
}

pub(crate) fn record_runtime_failure(data_dir: &Path, failure: &RuntimeFailureView) {
    let detail = failure.detail.as_deref().map(|text| {
        let safe = clean(text, text.len().saturating_add(256));
        let start = safe
            .char_indices()
            .rev()
            .take_while(|(i, _)| safe.len() - i <= 1100)
            .last()
            .map_or(0, |(i, _)| i);
        let mut tail = safe[start..].lines().rev().take(3).collect::<Vec<_>>();
        tail.reverse();
        tail.join("\n")
    });
    record_error_event(
        data_dir,
        failure.runtime_kind.as_str(),
        &failure.code,
        &failure.summary,
        detail.as_deref(),
    );
}

pub fn record_error_event(
    data_dir: &Path,
    component: &str,
    kind: &str,
    message: &str,
    detail: Option<&str>,
) {
    let mut entry = CrashLogEntry {
        timestamp: chrono::Utc::now().to_rfc3339(),
        component: clean(component, 64),
        kind: clean(kind, 96),
        message: clean(message, 512),
        detail: detail.map(|s| clean(s, 1280)),
    };
    // JSON escaping changes the byte count, even for ASCII.
    while let Ok(mut bytes) = serde_json::to_vec(&entry) {
        if bytes.len() < 2048 {
            bytes.push(b'\n');
            let _ = append(data_dir, &bytes);
            break;
        }
        let field = match entry.detail.as_mut() {
            Some(s) if !s.is_empty() => s,
            _ if !entry.message.is_empty() => &mut entry.message,
            _ => break,
        };
        let target = field.len() * 3 / 4;
        while field.len() > target {
            field.pop();
        }
    }
}

fn append(data_dir: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let _guard = if std::thread::panicking() {
        WRITER
            .try_lock()
            .ok()
            .ok_or_else(|| anyhow::anyhow!("busy"))?
    } else {
        WRITER.lock().unwrap_or_else(|e| e.into_inner())
    };
    let dir = data_dir.join("logs");
    anyhow::ensure!(data_dir.is_dir() && !dir.is_symlink());
    let path = prepare_private_directory(&dir)?.join(CURRENT);
    let mut file = open_private_append_file(&path)?;
    if file.metadata()?.len().saturating_add(bytes.len() as u64) > MAX_FILE {
        drop(file);
        fs::rename(&path, path.with_file_name(PREVIOUS))?;
        file = open_private_append_file(&path)?;
    }
    Ok(file.write_all(bytes)?)
}

fn recent(data_dir: &Path, limit: usize) -> anyhow::Result<Vec<CrashLogEntry>> {
    let dir = data_dir.join("logs");
    anyhow::ensure!(!dir.is_symlink());
    let mut entries = Vec::new();
    for name in [CURRENT, PREVIOUS] {
        let path = dir.join(name);
        if entries.len() == limit || !path.try_exists()? {
            continue;
        }
        let mut bytes = Vec::new();
        open_private_read_file(&path)?
            .take(MAX_FILE)
            .read_to_end(&mut bytes)?;
        entries.extend(
            bytes
                .split(|&b| b == b'\n')
                .rev()
                .filter_map(|line| serde_json::from_slice::<CrashLogEntry>(line).ok())
                .take(limit - entries.len()),
        );
    }
    Ok(entries)
}

pub fn read_recent_events(data_dir: &Path, limit: usize) -> Vec<CrashLogEntry> {
    recent(data_dir, limit).unwrap_or_default()
}

pub fn crash_log_diagnostic_check(data_dir: &Path, checked_at: &str) -> DiagnosticCheck {
    let events = recent(data_dir, 5);
    let (status, code, detail) = match &events {
        Ok(v) if v.is_empty() => (
            DiagnosticStatus::Ok,
            "no_recent_errors",
            "近期无崩溃或致命错误",
        ),
        Ok(_) => (
            DiagnosticStatus::Attention,
            "recent_errors",
            "最近错误与崩溃日志",
        ),
        Err(_) => (
            DiagnosticStatus::Unknown,
            "log_unavailable",
            "暂时无法读取错误日志",
        ),
    };
    let mut check = DiagnosticCheck::new(
        "recent-errors",
        DiagnosticGroup::LocalDependencies,
        "crash_log",
        "最近错误与崩溃日志",
        status,
        code,
        detail,
    )
    .with_observed_at(checked_at);
    for event in events.unwrap_or_default() {
        let reason = format!("{} · {} · {}", event.component, event.kind, event.message);
        let mut value = clean(&reason, 700);
        let timestamp = clean(&event.timestamp, 64);
        if let Some(extra) = event.detail {
            value.push('\n');
            value.push_str(&clean(&extra, 1280));
        }
        check.detail.push_str(&format!("\n{timestamp} · {value}"));
        check = check.with_fact(timestamp, value);
    }
    check
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_before_clipping_rotates_and_reads_latest_first() {
        let root = std::env::temp_dir().join(format!("loom-log-{}", uuid::Uuid::new_v4()));
        let root = prepare_private_directory(&root).unwrap();
        let dir = prepare_private_directory(&root.join("logs")).unwrap();
        assert_eq!(
            crash_log_diagnostic_check(&root, "now").status,
            DiagnosticStatus::Ok
        );
        record_error_event(
            &root,
            "pi",
            "exit",
            "exit 9",
            Some("sk-test\nBearer tiny\nghp_demo\ntoken=oops"),
        );
        let path = dir.join(CURRENT);
        let raw = fs::read_to_string(&path).unwrap();
        for secret in ["sk-test", "tiny", "ghp_demo", "oops"] {
            assert!(!raw.contains(secret));
        }
        assert!(raw.contains("[REDACTED]"));
        crate::platform::private_storage::open_private_read_write_file(&path)
            .unwrap()
            .set_len(MAX_FILE)
            .unwrap();
        record_error_event(
            &root,
            "host",
            "panic",
            "main.rs:5:4",
            Some(&"中文\"".repeat(900)),
        );
        assert!(path.metadata().unwrap().len() <= 2048);
        let events = read_recent_events(&root, 2);
        assert_eq!(events[0].kind, "panic");
        assert_eq!(events[1].message, "exit 9");
        for n in 0..6 {
            record_error_event(&root, "pi", "exit", &format!("exit {n}"), None);
        }
        let check = crash_log_diagnostic_check(&root, "now");
        assert_eq!(check.status, DiagnosticStatus::Attention);
        assert_eq!(check.facts.len(), 5);
        assert!(check.facts[0].value.ends_with("exit 5"));
        assert!(!check.detail.contains("exit 0"));
        fs::remove_dir_all(root).unwrap();
    }
}
