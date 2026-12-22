// SPDX-License-Identifier: MIT
// Copyright (c) 2026 OpenMuse Contributors
// Port of OpenMuse/openmuse/sentinel/grants.py. See THIRD_PARTY_NOTICES.md.
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const DAY: i64 = 24 * 60 * 60;
// Core owns one authority per data directory. Only session grants stay in process memory.
static SESSIONS: LazyLock<Mutex<HashMap<PathBuf, Vec<Grant>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    pub thread_id: Option<String>,
    pub action_kind: String,
    pub target: Option<String>,
    // Limits even a whole-kind grant to the frozen agent, workspace and approval adapter.
    boundary: String,
    pub scope: String,
    pub granted_at: i64,
    pub expires_at: Option<i64>,
}

impl Grant {
    fn active(&self, now: i64) -> bool {
        !self.id.is_empty()
            && !self.boundary.is_empty()
            && !self.action_kind.is_empty()
            && self.thread_id.as_ref().is_none_or(|t| !t.is_empty())
            && self.target.as_ref().is_none_or(|t| !t.is_empty())
            && self.granted_at <= now
            && match self.scope.as_str() {
                "session" => self.thread_id.is_some() && self.expires_at.is_none(),
                "always" => self.expires_at.is_none(),
                "24h" => self.expires_at.is_some_and(|until| {
                    now < until && self.granted_at.checked_add(DAY) == Some(until)
                }),
                _ => false,
            }
    }

    fn visible_in(&self, thread: &str) -> bool {
        self.thread_id
            .as_deref()
            .is_none_or(|bound| bound == thread)
    }
}

#[derive(Serialize, Deserialize)]
struct Ledger {
    version: u32,
    grants: Vec<Grant>,
}

pub struct GrantStore {
    path: PathBuf,
}

impl GrantStore {
    pub(crate) fn open(data_dir: &Path) -> Result<Self> {
        Ok(Self {
            path: data_dir
                .canonicalize()?
                .join("loom-sidecar")
                .join("grants.json"),
        })
    }

    fn read(&self, now: i64) -> Result<Vec<Grant>> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let ledger: Ledger = serde_json::from_slice(&bytes).context("Invalid grants ledger")?;
        ensure!(ledger.version == 1, "Unsupported grants ledger version");
        Ok(ledger
            .grants
            .into_iter()
            .filter(|g| g.scope != "session" && g.active(now))
            .collect())
    }

    fn save(&self, grants: Vec<Grant>) -> Result<()> {
        let parent = self.path.parent().context("Missing grants directory")?;
        fs::create_dir_all(parent)?;
        let temp = parent.join(format!(".grants-{}.tmp", Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        let result = (|| -> Result<()> {
            serde_json::to_writer_pretty(&mut file, &Ledger { version: 1, grants })?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &self.path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    pub(crate) fn list_active_grants(&self, thread_id: &str) -> Result<Vec<Grant>> {
        let sessions = SESSIONS
            .lock()
            .map_err(|_| anyhow::anyhow!("Grants lock unavailable"))?;
        let now = chrono::Utc::now().timestamp();
        let mut rows = self.read(now)?;
        if let Some(local) = sessions.get(&self.path) {
            rows.extend(local.iter().filter(|g| g.active(now)).cloned());
        }
        rows.retain(|g| g.visible_in(thread_id));
        Ok(rows)
    }

    pub(crate) fn match_grant(
        &self,
        thread_id: &str,
        action_kind: &str,
        target: Option<&str>,
        boundary: &str,
        id: Option<&str>,
    ) -> Result<Option<Grant>> {
        // Explicitly granted None covers the whole kind inside this authority boundary.
        // Prefer an exact grant when both apply. A supplied ID must itself cover this call.
        Ok(self
            .list_active_grants(thread_id)?
            .into_iter()
            .filter(|g| {
                g.action_kind == action_kind
                    && g.boundary == boundary
                    && id.is_none_or(|wanted| wanted == g.id)
                    && (g.target.is_none() || g.target.as_deref() == target)
            })
            .max_by_key(|g| (g.thread_id.is_some(), g.target.is_some(), g.granted_at)))
    }

    pub(crate) fn add_grant(
        &self,
        thread_id: Option<&str>,
        action_kind: &str,
        target: Option<&str>,
        scope: &str,
        boundary: &str,
    ) -> Result<Grant> {
        let now = chrono::Utc::now().timestamp();
        let next = Grant {
            id: Uuid::new_v4().to_string(),
            thread_id: thread_id.map(str::to_owned),
            action_kind: action_kind.to_owned(),
            target: target.map(str::to_owned),
            scope: scope.to_owned(),
            boundary: boundary.to_owned(),
            granted_at: now,
            expires_at: (scope == "24h").then_some(now + DAY),
        };
        ensure!(next.active(now), "Invalid grant scope or identity");
        let same = |g: &Grant| {
            g.thread_id == next.thread_id
                && g.action_kind == next.action_kind
                && g.target == next.target
                && g.boundary == next.boundary
        };
        let mut sessions = SESSIONS
            .lock()
            .map_err(|_| anyhow::anyhow!("Grants lock unavailable"))?;
        let mut durable = self.read(now)?;
        let replaced = durable.iter().any(same);
        durable.retain(|g| !same(g));
        if scope != "session" {
            durable.push(next.clone());
        }
        if replaced || scope != "session" {
            self.save(durable)?;
        }
        if let Some(local) = sessions.get_mut(&self.path) {
            local.retain(|g| !same(g));
            if local.is_empty() {
                sessions.remove(&self.path);
            }
        }
        if scope == "session" {
            sessions
                .entry(self.path.clone())
                .or_default()
                .push(next.clone());
        }
        Ok(next)
    }

    pub(crate) fn revoke_grant(&self, thread_id: &str, grant_id: &str) -> Result<bool> {
        let mut sessions = SESSIONS
            .lock()
            .map_err(|_| anyhow::anyhow!("Grants lock unavailable"))?;
        let mut durable = self.read(chrono::Utc::now().timestamp())?;
        let matches = |g: &Grant| g.id == grant_id && g.visible_in(thread_id);
        let before = durable.len();
        durable.retain(|g| !matches(g));
        let mut revoked = before != durable.len();
        if revoked {
            self.save(durable)?;
        }
        if let Some(local) = sessions.get_mut(&self.path) {
            let before = local.len();
            local.retain(|g| !matches(g));
            revoked |= before != local.len();
            if local.is_empty() {
                sessions.remove(&self.path);
            }
        }
        Ok(revoked)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("loom-grants-{}", Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn store(&self) -> GrantStore {
            GrantStore::open(&self.0).unwrap()
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            if let Ok(mut map) = SESSIONS.lock() {
                map.remove(
                    &self
                        .0
                        .canonicalize()
                        .unwrap()
                        .join("loom-sidecar")
                        .join("grants.json"),
                );
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn session_is_local_to_authority_thread_kind_and_exact_target() {
        let a = Temp::new();
        let b = Temp::new();
        let s = a.store();
        let g = s
            .add_grant(Some("t"), "file_write", Some("a"), "session", "platform")
            .unwrap();
        assert!(!s.path.exists());
        assert_eq!(
            a.store()
                .match_grant("t", "file_write", Some("a"), "platform", None)
                .unwrap(),
            Some(g.clone())
        );
        for (thread, kind, target) in [
            ("other", "file_write", Some("a")),
            ("t", "file_delete", Some("a")),
            ("t", "file_write", Some("ab")),
            ("t", "file_write", None),
        ] {
            assert!(
                s.match_grant(thread, kind, target, "platform", None)
                    .unwrap()
                    .is_none()
            );
        }
        assert!(b.store().list_active_grants("t").unwrap().is_empty());
        assert!(!s.revoke_grant("other", &g.id).unwrap());
        assert!(s.revoke_grant("t", &g.id).unwrap());
    }

    #[test]
    fn whole_kind_requires_same_thread_kind_and_platform() {
        let dir = Temp::new();
        let s = dir.store();
        let g = s
            .add_grant(Some("t"), "file_write", None, "session", "p")
            .unwrap();
        for target in ["first", "second"] {
            assert_eq!(
                s.match_grant("t", "file_write", Some(target), "p", Some(&g.id))
                    .unwrap(),
                Some(g.clone())
            );
        }
        for (thread, kind, platform) in [
            ("other", "file_write", "p"),
            ("t", "file_delete", "p"),
            ("t", "file_write", "elsewhere"),
        ] {
            assert!(
                s.match_grant(thread, kind, Some("first"), platform, None)
                    .unwrap()
                    .is_none()
            );
        }
        assert!(
            s.match_grant("t", "file_write", Some("first"), "p", Some("wrong"))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn durable_grants_reload_expire_and_revoke() {
        let dir = Temp::new();
        let s = dir.store();
        let g = s
            .add_grant(None, "network_access", Some("one"), "24h", "platform")
            .unwrap();
        assert_eq!(g.expires_at, Some(g.granted_at + DAY));
        assert_eq!(
            dir.store().list_active_grants("another").unwrap(),
            vec![g.clone()]
        );
        let always = s
            .add_grant(Some("t"), "file_write", Some("two"), "always", "platform")
            .unwrap();
        let until = g.expires_at.unwrap();
        assert_eq!(s.read(until).unwrap(), vec![always.clone()]);
        assert_eq!(s.read(until - 1).unwrap().len(), 2);
        assert!(dir.store().revoke_grant("t", &always.id).unwrap());
        assert_eq!(dir.store().list_active_grants("t").unwrap(), vec![g]);
    }

    #[test]
    fn replacing_always_by_session_removes_old_disk_permission() {
        let dir = Temp::new();
        let s = dir.store();
        s.add_grant(
            Some("t"),
            "shell_command",
            Some("same"),
            "always",
            "platform",
        )
        .unwrap();
        let local = s
            .add_grant(
                Some("t"),
                "shell_command",
                Some("same"),
                "session",
                "platform",
            )
            .unwrap();
        assert!(s.read(chrono::Utc::now().timestamp()).unwrap().is_empty());
        assert_eq!(s.list_active_grants("t").unwrap(), vec![local]);
    }
}
