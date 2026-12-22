// SPDX-License-Identifier: MIT
// Copyright (c) 2026 mikka-current contributors
// Worker protocol port: Mikka, docs/mcp.md (attribution in THIRD_PARTY_NOTICES.md).
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const WORKER_TOOLS: [&str; 4] = ["report", "ask", "blocked", "submit_artifact"];
const DAY: u64 = 86_400;
const MIB: usize = 1024 * 1024;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct WorkerScope {
    pub run_id: String,
    pub thread_id: String,
    pub agent_id: String,
}

struct Entry {
    scope: WorkerScope,
    expires: Instant,
}

#[derive(Default)]
pub struct WorkerTokens {
    entries: Mutex<HashMap<[u8; 32], Entry>>,
}

pub fn worker_tokens() -> &'static WorkerTokens {
    static TOKENS: OnceLock<WorkerTokens> = OnceLock::new();
    TOKENS.get_or_init(WorkerTokens::new)
}

fn digest(bearer: &str) -> [u8; 32] {
    Sha256::digest(bearer.as_bytes()).into()
}

impl WorkerTokens {
    pub fn new() -> Self {
        Self::default()
    }

    /// The trusted run launcher supplies all three ids. Only the issuer sees the bearer.
    pub fn issue(
        &self,
        run_id: &str,
        thread_id: &str,
        agent_id: &str,
        ttl_secs: u64,
    ) -> Result<String, &'static str> {
        if [run_id, thread_id, agent_id]
            .iter()
            .any(|s| s.trim().is_empty() || s.len() > 512)
            || ttl_secs == 0
        {
            return Err("invalid worker scope or lifetime");
        }
        let scope = WorkerScope {
            run_id: run_id.into(),
            thread_id: thread_id.into(),
            agent_id: agent_id.into(),
        };
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "worker registry unavailable")?;
        let now = Instant::now();
        entries.retain(|_, e| e.expires > now);
        if entries
            .values()
            .any(|e| e.scope.run_id == run_id && e.scope != scope)
        {
            return Err("run already belongs to a different worker");
        }
        // Rotation invalidates the previous handoff even if the worker never received it.
        entries.retain(|_, e| e.scope.run_id != run_id);
        let token = format!("mkw_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        entries.insert(
            digest(&token),
            Entry {
                scope,
                expires: now + Duration::from_secs(ttl_secs.min(DAY)),
            },
        );
        Ok(token)
    }

    pub fn verify(&self, bearer: &str) -> Option<WorkerScope> {
        if bearer.len() != 68 || !bearer.starts_with("mkw_") {
            return None;
        }
        let mut entries = self.entries.lock().ok()?;
        let key = digest(bearer);
        let entry = entries.get(&key)?;
        if Instant::now() >= entry.expires {
            entries.remove(&key);
            return None;
        }
        Some(entry.scope.clone())
    }

    /// Call from the trusted run terminal/cancel path, never from worker arguments.
    pub fn revoke_run(&self, run_id: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.retain(|_, entry| entry.scope.run_id != run_id);
        }
    }

    pub fn dispatch(
        &self,
        bearer: &str,
        name: &str,
        args: Value,
    ) -> Result<WorkerEvent, &'static str> {
        let scope = self.verify(bearer).ok_or("invalid worker token")?;
        let signal = WorkerSignal::parse(name, args)?;
        let event = signal.event_name();
        let mut tagged = serde_json::to_value(signal).map_err(|_| "invalid worker payload")?;
        let payload = tagged
            .get_mut(name)
            .map(Value::take)
            .ok_or("invalid worker payload")?;
        Ok(WorkerEvent {
            scope,
            event,
            payload,
        })
    }
}

/// Scope comes from the bearer, never from params. The receiver must check the run is
/// still active when committing this event to that exact thread.
#[derive(Clone, Debug, Serialize)]
pub struct WorkerEvent {
    pub scope: WorkerScope,
    pub event: &'static str,
    pub payload: Value,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkerSignal {
    Report {
        text: String,
    },
    Ask {
        question: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        options: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context: Option<String>,
    },
    Blocked {
        reason: String,
    },
    SubmitArtifact {
        title: String,
        kind: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_path: Option<String>,
    },
}

fn short(s: &str, bytes: usize) -> bool {
    !s.trim().is_empty() && s.len() <= bytes
}

impl WorkerSignal {
    pub fn parse(name: &str, args: Value) -> Result<Self, &'static str> {
        if !WORKER_TOOLS.contains(&name) || !args.is_object() {
            return Err("unknown worker tool or invalid arguments");
        }
        let mut envelope = serde_json::Map::new();
        envelope.insert(name.to_owned(), args);
        let signal: Self = serde_json::from_value(Value::Object(envelope))
            .map_err(|_| "invalid worker signal fields")?;
        let valid = match &signal {
            Self::Report { text } => short(text, 16_384),
            Self::Ask {
                question,
                options,
                context,
            } => {
                short(question, 4096)
                    && options.len() <= 16
                    && options.iter().all(|s| short(s, 512))
                    && context.as_ref().map_or(true, |s| s.len() <= 16_384)
            }
            Self::Blocked { reason } => short(reason, 16_384),
            Self::SubmitArtifact {
                title,
                kind,
                content,
                file_path,
            } => {
                let max = match kind.as_str() {
                    "markdown" => MIB,
                    "html" => 2 * MIB,
                    _ => return Err("unsupported artifact kind"),
                };
                // Filename is display metadata ONLY. No machine-local reads or chosen destinations.
                let safe_name = file_path.as_ref().map_or(true, |s| {
                    short(s, 240)
                        && s != "."
                        && s != ".."
                        && !s.starts_with('.')
                        && !s
                            .chars()
                            .any(|c| c.is_control() || "/\\:<>\"|?*".contains(c))
                });
                !title.trim().is_empty()
                    && title.chars().count() <= 200
                    && short(content, max)
                    && safe_name
            }
        };
        valid
            .then_some(signal)
            .ok_or("invalid worker signal contents or size")
    }

    pub fn event_name(&self) -> &'static str {
        match self {
            Self::Report { .. } => "run_report",
            Self::Ask { .. } => "run_question",
            Self::Blocked { .. } => "run_blocked",
            Self::SubmitArtifact { .. } => "artifact_submitted",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tokens_bind_rotate_expire_and_revoke() {
        let store = WorkerTokens::new();
        let a = store.issue("r", "t", "a", u64::MAX).unwrap();
        assert!(a.starts_with("mkw_"));
        {
            let map = store.entries.lock().unwrap();
            assert_eq!(map.len(), 1);
            assert!(map[&digest(&a)].expires <= Instant::now() + Duration::from_secs(DAY));
        }
        assert!(store.issue("r", "other", "a", 90).is_err());
        let b = store.issue("r", "t", "a", 60).unwrap();
        assert_ne!(a, b);
        assert!(store.verify(&a).is_none());
        let evt = store
            .dispatch(&b, "report", json!({"text":"ready"}))
            .unwrap();
        assert_eq!(
            evt.scope,
            WorkerScope {
                run_id: "r".into(),
                thread_id: "t".into(),
                agent_id: "a".into(),
            }
        );
        assert_eq!(evt.payload, json!({"text":"ready"}));
        assert!(
            store
                .dispatch(&b, "report", json!({"text":"x","thread_id":"other"}))
                .is_err()
        );
        assert!(store.dispatch(&b, "memory_recall", json!({})).is_err());
        store
            .entries
            .lock()
            .unwrap()
            .get_mut(&digest(&b))
            .unwrap()
            .expires = Instant::now();
        assert!(store.verify(&b).is_none());
        let c = store.issue("r", "t", "a", 60).unwrap();
        store.revoke_run("r");
        assert!(store.verify(&c).is_none());
    }

    #[test]
    fn validates_four_tools_and_artifact_boundaries() {
        for (name, args, event) in [
            ("report", json!({"text":"ok"}), "run_report"),
            (
                "ask",
                json!({"question":"which?", "options":["A","B"],"context":"choose"}),
                "run_question",
            ),
            ("blocked", json!({"reason":"needs review"}), "run_blocked"),
        ] {
            assert_eq!(WorkerSignal::parse(name, args).unwrap().event_name(), event);
        }
        let artifact = |kind: &str, title: String, size, path: Option<&str>| {
            WorkerSignal::parse(
                "submit_artifact",
                json!({
                    "title":title, "kind":kind, "content":"a".repeat(size), "file_path":path
                }),
            )
        };
        assert_eq!(
            artifact("markdown", "文".repeat(200), MIB, Some("readme.md"))
                .unwrap()
                .event_name(),
            "artifact_submitted"
        );
        assert!(artifact("html", "网页".into(), 2 * MIB, None).is_ok());
        assert!(artifact("html", "网页".into(), 2 * MIB + 1, None).is_err());
        assert!(artifact("markdown", "x".into(), MIB + 1, None).is_err());
        assert!(artifact("markdown", "文".repeat(201), 1, None).is_err());
        assert!(artifact("html", "x".into(), 1, Some("../private")).is_err());
        assert!(
            WorkerSignal::parse(
                "submit_artifact",
                json!({
                    "title":"x","kind":"html","file_path":"a.html"
                })
            )
            .is_err()
        );
        assert!(WorkerSignal::parse("ask", json!({"question":"?" ,"options":[""]})).is_err());
    }
}
