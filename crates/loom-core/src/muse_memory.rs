// SPDX-License-Identifier: MIT
// Copyright (c) 2026 OpenMuse Contributors
// Port of OpenMuseAgent/OpenMuse memory/{store,embeddings,consolidate}.py; see THIRD_PARTY_NOTICES.md.
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    time::Duration,
};

use crate::memory_secret::contains_secret;
use rusqlite::{Connection, OptionalExtension, Result, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryItem {
    pub id: String,
    pub text: String,
    pub source: String,
    pub pinned: bool,
    pub created_at: i64,
}
impl MemoryItem {
    fn contains_credential(&self) -> bool {
        contains_secret(&self.text) || contains_secret(&self.source)
    }
}

#[derive(Serialize, Deserialize)]
pub struct MemoryChange {
    pub id: String,
    pub op: String,
    pub before: Vec<MemoryItem>,
    pub after: Option<MemoryItem>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TidyOp {
    pub op: String,
    pub ids: Vec<String>,
    #[serde(default, alias = "content")]
    pub text: String,
}
pub struct MemoryStore {
    db: Connection,
}

// Owner-approved credential storage. Refuse the private row unless SQLite really is
// the dedicated private sidecar, including its directory and any existing journals.
fn verify_private_store(db: &Connection) -> Result<()> {
    #[cfg(test)]
    if db.path().unwrap_or("").is_empty() {
        return Ok(());
    } // process-local fixture
    let file = Path::new(db.path().ok_or_else(invalid)?);
    let dir = file.parent().ok_or_else(invalid)?;
    if file.file_name().and_then(|s| s.to_str()) != Some("muse-memory.sqlite")
        || dir.file_name().and_then(|s| s.to_str()) != Some("loom-sidecar")
    {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let d = std::fs::symlink_metadata(dir).map_err(|_| invalid())?;
        if !d.is_dir() || d.mode() & 0o777 != 0o700 {
            return Err(invalid());
        }
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let path = dir.join(format!("muse-memory.sqlite{suffix}"));
            let m = match std::fs::symlink_metadata(path) {
                Ok(m) => m,
                Err(e) if !suffix.is_empty() && e.kind() == std::io::ErrorKind::NotFound => {
                    continue;
                }
                Err(_) => return Err(invalid()),
            };
            if !m.is_file() || m.uid() != d.uid() || m.nlink() != 1 || m.mode() & 0o777 != 0o600 {
                return Err(invalid());
            }
        }
    }
    #[cfg(windows)]
    {
        let m = std::fs::symlink_metadata(file).map_err(|_| invalid())?;
        if !m.is_file() {
            return Err(invalid());
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        return Err(invalid());
    }
    Ok(())
}

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}
fn han(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af)
}

pub fn tokenize(text: &str) -> BTreeSet<String> {
    let mut terms: BTreeSet<_> = text
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|w| w.len() > 1)
        .map(str::to_ascii_lowercase)
        .collect();
    for run in text.split(|c| !han(c)).filter(|s| !s.is_empty()) {
        let mut chars = run.chars();
        let mut previous = chars.next().unwrap();
        if run.len() == previous.len_utf8() {
            terms.insert(run.to_owned());
        }
        for c in chars {
            terms.insert(format!("{previous}{c}"));
            previous = c;
        }
    }
    terms
}

pub fn idf_scores(query: &str, texts: &[&str]) -> Vec<f64> {
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() || texts.is_empty() {
        return vec![0.0; texts.len()];
    }
    let query = tokenize(&needle);
    let terms: Vec<_> = texts
        .iter()
        .map(|s| {
            tokenize(s)
                .intersection(&query)
                .cloned()
                .collect::<Vec<_>>()
        })
        .collect();
    let mut df = BTreeMap::new();
    for t in terms.iter().flatten() {
        *df.entry(t.as_str()).or_insert(0usize) += 1;
    }
    let n = (texts.len() + 1) as f64;
    terms
        .iter()
        .zip(texts)
        .map(|(tokens, s)| {
            let words: f64 = tokens
                .iter()
                .map(|t| (n / df[t.as_str()] as f64).ln())
                .sum();
            words
                + if !needle.is_empty() && s.to_ascii_lowercase().contains(&needle) {
                    1.0 + n.ln()
                } else {
                    0.0
                }
        })
        .collect()
}

pub fn no_new_words(merged: &str, sources: &[MemoryItem]) -> bool {
    // Check complete numbers as well as words. A new number is a new fact.
    fn words(s: &str) -> BTreeSet<String> {
        s.split(|c: char| !(c.is_alphanumeric() && !han(c)) && c != '_')
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase)
            .collect()
    }
    fn numbers(s: &str) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let mut it = s.char_indices().peekable();
        while let Some((i, c)) = it.next() {
            if !c.is_numeric()
                && !(matches!(c, '-' | '+') && it.peek().is_some_and(|(_, n)| n.is_numeric()))
            {
                continue;
            }
            let mut end = i + c.len_utf8();
            while let Some(&(j, n)) = it.peek() {
                let separator = matches!(n, '.' | ',' | '/' | ':' | '-' | '．' | '，')
                    && it
                        .clone()
                        .nth(1)
                        .is_some_and(|(_, after)| after.is_numeric());
                if !n.is_numeric() && !separator {
                    break;
                }
                it.next();
                end = j + n.len_utf8();
            }
            out.insert(s[i..end].to_owned());
        }
        out
    }
    let mut numeric = BTreeSet::new();
    let mut allowed = words("a an the and or with from to in at of for is are also");
    let mut chars: BTreeSet<_> = "的了在与和并且及于从".chars().collect();
    for item in sources {
        allowed.extend(words(&item.text));
        numeric.extend(numbers(&item.text));
        chars.extend(item.text.chars().filter(|c| han(*c)));
    }
    !merged.trim().is_empty()
        && words(merged).is_subset(&allowed)
        && numbers(merged).is_subset(&numeric)
        && merged
            .chars()
            .filter(|c| han(*c))
            .all(|c| chars.contains(&c))
}

fn row(r: &rusqlite::Row<'_>) -> Result<MemoryItem> {
    Ok(MemoryItem {
        id: r.get(0)?,
        text: r.get(1)?,
        source: r.get(2)?,
        pinned: r.get(3)?,
        created_at: r.get(4)?,
    })
}
fn new_item(text: &str, source: &str, pinned: bool) -> MemoryItem {
    MemoryItem {
        id: format!("m_{}", Uuid::new_v4().simple()),
        text: text.into(),
        source: source.into(),
        pinned,
        created_at: chrono::Utc::now().timestamp(),
    }
}
fn insert(db: &Connection, item: &MemoryItem) -> Result<()> {
    if item.contains_credential() {
        return Err(invalid());
    }
    db.execute(
        "INSERT INTO memories(id,text,source,pinned,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![
            item.id,
            item.text,
            item.source,
            item.pinned,
            item.created_at
        ],
    )?;
    Ok(())
}
fn all(db: &Connection) -> Result<Vec<MemoryItem>> {
    let mut stmt = db.prepare(
        "SELECT id,text,source,pinned,created_at FROM memories ORDER BY created_at DESC,rowid DESC",
    )?;
    let mut items = stmt.query_map([], row)?.collect::<Result<Vec<_>>>()?;
    items.retain(|m| !m.contains_credential());
    Ok(items)
}
fn get(db: &Connection, id: &str) -> Result<MemoryItem> {
    db.query_row(
        "SELECT id,text,source,pinned,created_at FROM memories WHERE id=?1",
        [id],
        row,
    )
}
fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
fn remove(db: &Connection, item: &MemoryItem) -> Result<()> {
    if db.execute("DELETE FROM memories WHERE id=?1", [&item.id])? != 1 {
        return Err(invalid());
    }
    db.execute(
        "DELETE FROM memory_vectors WHERE digest=?1",
        [hash(&item.text)],
    )?;
    Ok(())
}
fn record(
    db: &Connection,
    op: &str,
    before: &[MemoryItem],
    after: Option<&MemoryItem>,
) -> Result<String> {
    if before
        .iter()
        .chain(after)
        .any(MemoryItem::contains_credential)
    {
        return Err(invalid());
    }
    let id = format!("change_{}", Uuid::new_v4().simple());
    db.execute(
        "INSERT INTO memory_log(id,op,before,after) VALUES(?1,?2,?3,?4)",
        params![id, op, json!(before).to_string(), json!(after).to_string()],
    )?;
    Ok(id)
}
fn change(r: &rusqlite::Row<'_>) -> Result<MemoryChange> {
    Ok(MemoryChange {
        id: r.get(0)?,
        op: r.get(1)?,
        before: serde_json::from_str(&r.get::<_, String>(2)?).map_err(|_| invalid())?,
        after: serde_json::from_str(&r.get::<_, String>(3)?).map_err(|_| invalid())?,
    })
}

impl MemoryStore {
    /// Owner-only sidecar. Never mix this corpus into company, member or chat-scoped recall.
    pub fn open(data_dir: &Path) -> Result<Self> {
        let dir = data_dir.join("loom-sidecar");
        let path = dir.join("muse-memory.sqlite");
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(&dir)
            .map_err(|_| invalid())?;
        let meta = std::fs::symlink_metadata(&dir).map_err(|_| invalid())?;
        if !meta.file_type().is_dir() {
            return Err(invalid());
        }
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if !meta.file_type().is_file() {
                return Err(invalid());
            }
        }
        let mut create = std::fs::OpenOptions::new();
        create.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| invalid())?;
            create.mode(0o600);
        }
        let file = create.open(&path).map_err(|_| invalid())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|_| invalid())?;
        }
        drop(file);
        let db = Connection::open(path)?;
        Self::init(db)
    }
    fn init(db: Connection) -> Result<Self> {
        db.execute_batch("CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY,text TEXT NOT NULL,source TEXT NOT NULL,pinned INTEGER NOT NULL,created_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS memory_log(id TEXT PRIMARY KEY,op TEXT NOT NULL,before TEXT NOT NULL,after TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS memory_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS memory_vectors(profile TEXT NOT NULL,digest TEXT NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(profile,digest));")?;
        Ok(Self { db })
    }
    pub fn remember(&self, text: &str, source: &str, pinned: bool) -> Result<MemoryItem> {
        let text = text.trim();
        if text.is_empty() || text.len() > 32_768 || source.is_empty() || source.len() > 64 {
            return Err(invalid());
        }
        let item = new_item(text, source, pinned);
        insert(&self.db, &item)?;
        Ok(item)
    }
    fn scores(items: &[MemoryItem], query: &str) -> Vec<usize> {
        let refs: Vec<_> = items.iter().map(|m| m.text.as_str()).collect();
        let scores = idf_scores(query, &refs);
        let mut order: Vec<_> = (0..items.len())
            .filter(|&i| query.trim().is_empty() || scores[i] > 0.0)
            .collect();
        order.sort_by(|&a, &b| scores[b].total_cmp(&scores[a]));
        order
    }
    pub fn search_idf(&self, query: &str, limit: usize) -> Result<Vec<MemoryItem>> {
        let items = all(&self.db)?;
        Ok(Self::scores(&items, query)
            .into_iter()
            .take(limit)
            .map(|i| items[i].clone())
            .collect())
    }
    pub fn changes(&self) -> Result<Vec<MemoryChange>> {
        let mut s = self
            .db
            .prepare("SELECT id,op,before,after FROM memory_log ORDER BY rowid DESC LIMIT 100")?;
        let mut rows = s.query_map([], change)?.collect::<Result<Vec<_>>>()?;
        // Keep the actual history head for confirmation without exposing a legacy credential.
        for c in &mut rows {
            for m in c.before.iter_mut().chain(c.after.iter_mut()) {
                if m.contains_credential() {
                    m.text = "[redacted]".into();
                    m.source = "[redacted]".into();
                }
            }
        }
        Ok(rows)
    }
    pub fn clear_log(&mut self, expected_latest_change_id: &str) -> Result<usize> {
        if expected_latest_change_id.is_empty()
            || expected_latest_change_id.len() > 128
            || expected_latest_change_id.trim() != expected_latest_change_id
            || expected_latest_change_id.contains(char::is_control)
        {
            return Err(invalid());
        }
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let latest: String = tx.query_row(
            "SELECT id FROM memory_log ORDER BY rowid DESC LIMIT 1",
            [],
            |r| r.get(0),
        )?;
        if latest != expected_latest_change_id {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        let cleared = tx.execute("DELETE FROM memory_log", [])?;
        tx.commit()?;
        Ok(cleared)
    }
    /// An explicit Owner request may forget a protected item. Automatic tidy may not.
    pub fn forget(&mut self, id: &str) -> Result<String> {
        let tx = self.db.transaction()?;
        let item = get(&tx, id)?;
        remove(&tx, &item)?;
        let id = record(&tx, "forget", &[item], None)?;
        tx.commit()?;
        Ok(id)
    }
    pub fn undo_change(&mut self, id: &str) -> Result<()> {
        let tx = self.db.transaction()?;
        let c = tx.query_row(
            "SELECT id,op,before,after FROM memory_log WHERE id=?1",
            [id],
            change,
        )?;
        if c.before
            .iter()
            .chain(c.after.as_ref())
            .any(MemoryItem::contains_credential)
        {
            return Err(invalid());
        }
        if let Some(item) = c.after {
            if get(&tx, &item.id)? != item {
                return Err(invalid());
            }
            remove(&tx, &item)?;
        }
        for item in c.before {
            insert(&tx, &item)?;
        }
        tx.execute("DELETE FROM memory_log WHERE id=?1", [id])?;
        tx.commit()
    }
    pub fn tidy_duplicates(&mut self) -> Result<Vec<String>> {
        let mut seen = BTreeSet::new();
        let mut ops = Vec::new();
        // Keep protected originals first; propose only literal duplicates.
        let mut items = all(&self.db)?;
        items.sort_by_key(|i| !(i.pinned || i.source == "user"));
        for m in items {
            if !seen.insert(m.text.clone()) && !m.pinned && m.source != "user" {
                ops.push(TidyOp {
                    op: "drop".into(),
                    ids: vec![m.id],
                    text: String::new(),
                });
            }
        }
        self.apply_tidy(&ops, true)
    }
    pub fn tidy(&mut self, ops: &[TidyOp]) -> Result<Vec<String>> {
        self.apply_tidy(ops, false)
    }
    fn apply_tidy(&mut self, ops: &[TidyOp], duplicates_only: bool) -> Result<Vec<String>> {
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let count = tx
            .query_row("SELECT count(*) FROM memories", [], |r| r.get::<_, i64>(0))?
            .max(0) as usize;
        let mut budget = (count / 5).max(4);
        let mut changes = Vec::new();
        for op in ops {
            let merge = op.op == "merge";
            if !(merge && op.ids.len() >= 2 || op.op == "drop" && op.ids.len() == 1)
                || op.ids.len() - usize::from(merge) > budget
                || op.ids.iter().collect::<BTreeSet<_>>().len() != op.ids.len()
            {
                continue;
            }
            let before = op
                .ids
                .iter()
                .map(|id| get(&tx, id).optional())
                .collect::<Result<Option<Vec<_>>>>()?;
            let Some(before) = before else { continue };
            if before
                .iter()
                .any(|m| m.pinned || m.source == "user" || m.contains_credential())
            {
                continue;
            }
            if duplicates_only
                && !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM memories WHERE text=?1 AND id!=?2)",
                    params![before[0].text, before[0].id],
                    |r| r.get::<_, bool>(0),
                )?
            {
                continue;
            }
            let after = if merge {
                if op.text.len() > 32_768
                    || contains_secret(&op.text)
                    || !no_new_words(&op.text, &before)
                {
                    continue;
                }
                Some(new_item(op.text.trim(), "tidy", false))
            } else {
                None
            };
            for m in &before {
                remove(&tx, m)?;
            }
            if let Some(item) = &after {
                insert(&tx, item)?;
            }
            changes.push(record(&tx, &op.op, &before, after.as_ref())?);
            budget -= before.len() - usize::from(merge);
        }
        tx.commit()?;
        Ok(changes)
    }
    fn settings(&self) -> Result<EmbeddingSettings> {
        let (raw,key): (Option<String>,Option<String>) = self.db.query_row(
            "SELECT (SELECT value FROM memory_meta WHERE key='embedding'),(SELECT value FROM memory_meta WHERE key='embedding_api_key')",
            [],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let mut cfg: EmbeddingSettings = raw
            .map(|s| serde_json::from_str(&s).map_err(|_| invalid()))
            .transpose()?
            .unwrap_or_default();
        cfg.api_key = key.unwrap_or_default();
        Ok(cfg)
    }
    pub fn embedding_config(&self) -> Result<Value> {
        Ok(self.settings()?.public())
    }
    pub fn set_embedding_config(&self, patch: &Value) -> Result<Value> {
        let obj = patch.as_object().ok_or_else(invalid)?;
        if obj.keys().any(|k| {
            !matches!(
                k.as_str(),
                "endpointUrl" | "enabled" | "apiKey" | "model" | "allowUnmatched"
            )
        }) {
            return Err(invalid());
        }
        // Bind the grant to the persisted endpoint under the same write lock as its update.
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let mut cfg = self.settings()?;
        let mut endpoint_changed = false;
        let previously_enabled = cfg.enabled;
        if let Some(val) = obj.get("endpointUrl") {
            let endpoint = val.as_str().ok_or_else(invalid)?.trim();
            if !endpoint.is_empty() && embedding_url(endpoint).is_none() {
                return Err(invalid());
            }
            if cfg.endpoint_url != endpoint {
                endpoint_changed = true;
                cfg.allow_unmatched = false;
                cfg.api_key.clear();
                cfg.enabled = false;
            }
            cfg.endpoint_url = endpoint.into();
        }
        if let Some(v) = obj.get("apiKey") {
            let k = v
                .as_str()
                .filter(|k| k.len() <= 4096 && k.bytes().all(|b| (33..127).contains(&b)))
                .ok_or_else(invalid)?;
            cfg.api_key = k.into();
        }
        if let Some(v) = obj.get("model") {
            cfg.model = v
                .as_str()
                .filter(|m| !m.trim().is_empty() && m.len() <= 256 && !m.contains(char::is_control))
                .ok_or_else(invalid)?
                .trim()
                .into();
        }
        if let Some(v) = obj.get("enabled") {
            cfg.enabled = v.as_bool().ok_or_else(invalid)?;
        }
        if let Some(v) = obj.get("allowUnmatched") {
            let grant = v.as_bool().ok_or_else(invalid)?;
            if grant && !obj.contains_key("endpointUrl") {
                return Err(invalid());
            }
            cfg.allow_unmatched = grant && previously_enabled && !endpoint_changed;
        }
        if cfg.endpoint_url.is_empty() {
            cfg.enabled = false;
            cfg.api_key.clear();
        }
        if !cfg.enabled {
            cfg.allow_unmatched = false;
        }
        if !cfg.api_key.is_empty() {
            verify_private_store(&self.db)?;
        }
        tx.execute("INSERT INTO memory_meta(key,value) VALUES('embedding',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(&cfg).map_err(|_|invalid())?])?;
        tx.execute("DELETE FROM memory_meta WHERE key='embedding_api_key'", [])?;
        if !cfg.api_key.is_empty() {
            tx.execute(
                "INSERT INTO memory_meta(key,value) VALUES('embedding_api_key',?1)",
                [&cfg.api_key],
            )?;
        }
        tx.commit()?;
        Ok(cfg.public())
    }
    /// Only the Owner sidecar is eligible, never core/team rows. A single bounded batch,
    /// no redirects/retries; every endpoint or decoding failure keeps the exact local order.
    pub async fn search_hybrid(self, query: &str, limit: usize) -> Result<Vec<MemoryItem>> {
        let items = all(&self.db)?;
        let lexical = Self::scores(&items, query);
        let mut ranks = lexical.clone();
        let cfg = self.settings()?;
        // Only the authenticated Owner can enable this endpoint and call Owner-sidecar recall.
        if cfg.enabled
            && embedding_url(&cfg.endpoint_url).is_some()
            && !items.is_empty()
            && !query.trim().is_empty()
            && query.len() <= 4096
            && !contains_secret(query)
            && limit > 0
        {
            let profile = hash(&format!("{}\n{}", cfg.endpoint_url, cfg.model));
            let mut batch = vec![query.to_owned()];
            let mut bytes = query.len();
            let mut slots = Vec::new();
            let mut vectors = BTreeMap::new();
            let mut visited = BTreeSet::new();
            let mut cached_digests = None;
            for (i, matched) in lexical
                .iter()
                .map(|&i| (i, true))
                .chain((0..items.len()).map(|i| (i, false)))
            {
                if !visited.insert(i) {
                    continue;
                }
                if slots.len() + vectors.len() >= 32 {
                    break;
                }
                let m = &items[i];
                let digest = hash(&m.text);
                if !matched && !cfg.allow_unmatched {
                    // Probe the profile index once, not once per unrelated local memory.
                    if cached_digests.is_none() {
                        let mut stmt = self
                            .db
                            .prepare("SELECT digest FROM memory_vectors WHERE profile=?1")?;
                        let keys = stmt
                            .query_map([&profile], |r| r.get(0))?
                            .collect::<Result<BTreeSet<String>>>()?;
                        if keys.is_empty() {
                            break;
                        }
                        cached_digests = Some(keys);
                    }
                    if !cached_digests
                        .as_ref()
                        .is_some_and(|keys| keys.contains(&digest))
                    {
                        continue;
                    }
                }
                let cached: Option<Vec<u8>> = self
                    .db
                    .query_row(
                        "SELECT vector FROM memory_vectors WHERE profile=?1 AND digest=?2",
                        params![profile, digest],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(v) = cached.and_then(|raw| decode_vector(&raw)) {
                    vectors.insert(i, v);
                } else if (matched || cfg.allow_unmatched) && bytes + m.text.len() <= 32_768 {
                    bytes += m.text.len();
                    batch.push(m.text.clone());
                    slots.push((i, digest));
                }
            }
            if (slots.is_empty() && vectors.is_empty()) || self.settings()? != cfg {
                return self.search_idf(query, limit);
            }
            if let Some(response) = fetch_vectors(&cfg, &batch).await {
                // Do not re-cache a concurrently forgotten item or a replaced configuration.
                let tx = self.db.unchecked_transaction()?;
                if self.settings()? == cfg {
                    for ((i, digest), v) in slots.into_iter().zip(response.iter().skip(1)) {
                        let raw: Vec<_> = v.iter().flat_map(|f| f.to_le_bytes()).collect();
                        tx.execute("INSERT OR REPLACE INTO memory_vectors(profile,digest,vector) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM memories WHERE id=?4 AND text=?5)",
                            params![profile,digest,raw,items[i].id,items[i].text])?;
                        vectors.insert(i, v.clone());
                    }
                    let mut semantic: Vec<_> = vectors
                        .into_iter()
                        .filter_map(|(i, v)| {
                            cosine(&response[0], &v)
                                .filter(|s| *s > 0.0)
                                .map(|s| (i, s))
                        })
                        .collect();
                    semantic.sort_by(|a, b| b.1.total_cmp(&a.1));
                    let mut fused = BTreeMap::new();
                    for order in [
                        &lexical[..],
                        &semantic.iter().map(|r| r.0).collect::<Vec<_>>()[..],
                    ] {
                        for (rank, i) in order.iter().enumerate() {
                            *fused.entry(*i).or_insert(0.0_f64) += 1.0 / (61 + rank) as f64;
                        }
                    }
                    ranks = fused.keys().copied().collect();
                    ranks.sort_by(|a, b| fused[b].total_cmp(&fused[a]));
                }
                tx.commit()?;
            }
        }
        let mut out = Vec::new();
        for i in ranks {
            if out.len() >= limit {
                break;
            }
            if let Some(current) = get(&self.db, &items[i].id).optional()?
                && !current.contains_credential()
            {
                out.push(current);
            }
        }
        Ok(out)
    }
}

#[derive(PartialEq, Serialize, Deserialize)]
struct EmbeddingSettings {
    enabled: bool,
    #[serde(default, rename = "allowUnmatched")]
    allow_unmatched: bool,
    endpoint_url: String,
    #[serde(skip)]
    api_key: String,
    model: String,
}
impl Default for EmbeddingSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            allow_unmatched: false,
            endpoint_url: String::new(),
            api_key: String::new(),
            model: "text-embedding-3-small".into(),
        }
    }
}
impl EmbeddingSettings {
    fn public(&self) -> Value {
        json!({"enabled":self.enabled,"allowUnmatched":self.allow_unmatched,"endpointUrl":self.endpoint_url,"hasApiKey":!self.api_key.is_empty(),"model":self.model})
    }
}
fn is_loopback(u: &reqwest::Url) -> bool {
    u.host_str().is_some_and(|s| {
        s.eq_ignore_ascii_case("localhost")
            || s.trim_matches(&['[', ']'][..])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    })
}
fn embedding_url(s: &str) -> Option<reqwest::Url> {
    if s.len() > 2048 {
        return None;
    }
    let mut u = reqwest::Url::parse(s).ok()?;
    u.host_str()?;
    let local = is_loopback(&u);
    if !(u.scheme() == "https" || u.scheme() == "http" && local)
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return None;
    }
    // HTTP localhost is always a literal loopback connection, regardless of DNS/proxy configuration.
    if u.scheme() == "http" && u.host_str() == Some("localhost") {
        u.set_host(Some("127.0.0.1")).ok()?;
    }
    let path = u.path().trim_end_matches('/');
    if !path.ends_with("/embeddings") {
        let path = format!("{path}/embeddings");
        u.set_path(&path);
    }
    Some(u)
}

async fn fetch_vectors(cfg: &EmbeddingSettings, batch: &[String]) -> Option<Vec<Vec<f32>>> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(2500))
        .build()
        .ok()?;
    let mut req = client
        .post(embedding_url(&cfg.endpoint_url)?)
        .json(&json!({"model":cfg.model,"input":batch}));
    if !cfg.api_key.is_empty() {
        req = req.bearer_auth(&cfg.api_key);
    }
    let mut resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 2_097_152 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    #[derive(Deserialize)]
    struct Entry {
        index: usize,
        embedding: Vec<f32>,
    }
    #[derive(Deserialize)]
    struct Reply {
        data: Vec<Entry>,
    }
    let mut rows = serde_json::from_slice::<Reply>(&bytes).ok()?.data;
    if rows.len() != batch.len() {
        return None;
    }
    rows.sort_by_key(|r| r.index);
    let dim = rows.first()?.embedding.len();
    if !(1..=4096).contains(&dim)
        || rows.iter().enumerate().any(|(i, r)| {
            r.index != i || r.embedding.len() != dim || r.embedding.iter().any(|v| !v.is_finite())
        })
    {
        return None;
    }
    Some(rows.into_iter().map(|r| r.embedding).collect())
}
fn decode_vector(raw: &[u8]) -> Option<Vec<f32>> {
    if raw.is_empty() || raw.len() % 4 != 0 || raw.len() > 16_384 {
        return None;
    }
    let v: Vec<_> = raw
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    v.iter().all(|f| f.is_finite()).then_some(v)
}
fn cosine(a: &[f32], b: &[f32]) -> Option<f64> {
    if a.len() != b.len() {
        return None;
    }
    let (mut dot, mut x, mut y) = (0.0, 0.0, 0.0);
    for (&a, &b) in a.iter().zip(b) {
        let (a, b) = (f64::from(a), f64::from(b));
        dot += a * b;
        x += a * a;
        y += b * b;
    }
    (x * y > 0.0).then(|| dot / (x * y).sqrt())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn store() -> MemoryStore {
        MemoryStore::init(Connection::open_in_memory().unwrap()).unwrap()
    }
    #[test]
    fn credentials_rejected_on_insert_merge_and_legacy_restore() -> Result<()> {
        let mut s = store();
        let fake = "password: synthetic placeholder sample";
        assert!(contains_secret(fake));
        assert!(s.remember(fake, "agent", false).is_err());
        assert!(s.remember("safe", fake, false).is_err());
        let a = s.remember("mentions password", "agent", false)?;
        let b = s.remember("synthetic placeholder sample", "agent", false)?;
        assert!(no_new_words(fake, &[a.clone(), b.clone()]));
        assert!(
            s.tidy(&[TidyOp {
                op: "merge".into(),
                ids: vec![a.id.clone(), b.id.clone()],
                text: fake.into(),
            }])?
            .is_empty()
        );
        assert_eq!(get(&s.db, &a.id)?, a);
        assert_eq!(get(&s.db, &b.id)?, b);
        assert!(s.changes()?.is_empty());

        let old = new_item(fake, "agent", false);
        s.db.execute(
            "INSERT INTO memories(id,text,source,pinned,created_at) VALUES(?1,?2,'agent',0,0)",
            params![old.id, old.text],
        )?;
        assert!(!s.search_idf("", 10)?.iter().any(|m| m.id == old.id));
        assert!(
            s.tidy(&[TidyOp {
                op: "drop".into(),
                ids: vec![old.id.clone()],
                text: String::new(),
            }])?
            .is_empty()
        );
        assert!(s.forget(&old.id).is_err());
        assert!(s.changes()?.is_empty());
        assert_eq!(get(&s.db, &old.id)?.text, fake);

        let good = new_item("old safe observation", "agent", false);
        let bad = new_item(fake, "agent", false);
        let before = json!([good, bad]);
        s.db.execute(
            "INSERT INTO memory_log(id,op,before,after) VALUES('legacy','merge',?1,?2)",
            params![before.to_string(), json!(a).to_string()],
        )?;
        let preview = s.changes()?;
        assert_eq!(preview[0].id, "legacy");
        assert!(!serde_json::to_string(&preview).unwrap().contains(fake));
        assert!(s.undo_change("legacy").is_err());
        assert_eq!(get(&s.db, &a.id)?, a);
        assert!(get(&s.db, &good.id).optional()?.is_none());
        assert!(get(&s.db, &bad.id).optional()?.is_none());
        assert_eq!(s.changes()?.len(), 1);
        Ok(())
    }

    #[test]
    fn old_configs_and_endpoint_switches_do_not_grant_unmatched() -> Result<()> {
        let s = store();
        let first = "https://first.invalid/v1";
        let second = "https://second.invalid/v1";
        let legacy = json!({"enabled":true,"endpoint_url":first,"model":"demo"});
        s.db.execute(
            "INSERT INTO memory_meta VALUES('embedding',?1)",
            [legacy.to_string()],
        )?;
        assert_eq!(s.embedding_config()?["allowUnmatched"], false);
        assert!(
            s.set_embedding_config(&json!({"allowUnmatched":true}))
                .is_err()
        );
        assert!(
            s.set_embedding_config(&json!({"allowUnmatched":1}))
                .is_err()
        );
        s.set_embedding_config(&json!({"endpointUrl":first,"allowUnmatched":true}))?;
        assert_eq!(s.embedding_config()?["allowUnmatched"], true);
        let changed = s.set_embedding_config(
            &json!({"endpointUrl":second,"enabled":true,"allowUnmatched":true}),
        )?;
        assert_eq!(changed["allowUnmatched"], false);
        assert_eq!(s.embedding_config()?["allowUnmatched"], false);
        s.set_embedding_config(&json!({"endpointUrl":second,"allowUnmatched":true}))?;
        assert_eq!(s.embedding_config()?["allowUnmatched"], true);
        s.set_embedding_config(&json!({"enabled":false}))?;
        s.set_embedding_config(&json!({"enabled":true}))?;
        assert_eq!(s.embedding_config()?["allowUnmatched"], false);
        Ok(())
    }

    #[test]
    fn clear_log_includes_unlisted_rows_but_preserves_current_data() -> Result<()> {
        let mut s = store();
        let current = s.remember("surviving note", "user", true)?;
        let cfg = s.set_embedding_config(
            &json!({"endpointUrl":"https://fixture.invalid","enabled":true,"apiKey":"fixture-only"}),
        )?;
        let vec = 1.0_f32.to_le_bytes().to_vec();
        s.db.execute(
            "INSERT INTO memory_vectors VALUES('fixture',?1,?2)",
            params![hash(&current.text), vec],
        )?;
        let mut head = String::new();
        for i in 0..105 {
            let item = s.remember(&format!("old note {i}"), "agent", false)?;
            head = s.forget(&item.id)?;
        }
        let preview = s.changes()?;
        assert_eq!(preview.len(), 100);
        assert_eq!(preview[0].id, head);
        assert_eq!(s.clear_log(&head)?, 105);
        assert!(s.changes()?.is_empty());
        assert_eq!(get(&s.db, &current.id)?, current);
        assert_eq!(s.embedding_config()?, cfg);
        assert_eq!(s.settings()?.api_key, "fixture-only");
        let saved: Vec<u8> = s.db.query_row(
            "SELECT vector FROM memory_vectors WHERE profile='fixture' AND digest=?1",
            [hash(&current.text)],
            |r| r.get(0),
        )?;
        assert_eq!(saved, vec);
        assert!(matches!(
            s.clear_log(&head),
            Err(rusqlite::Error::QueryReturnedNoRows)
        ));
        Ok(())
    }

    #[test]
    fn clear_log_rejects_another_connections_new_change() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("loom-clear-preview-{}", Uuid::new_v4()));
        let mut owner = MemoryStore::open(&dir)?;
        let mut writer = MemoryStore::open(&dir)?;
        let a = owner.remember("old note", "agent", false)?;
        owner.forget(&a.id)?;
        let preview = owner.changes()?.remove(0).id;
        let b = writer.remember("new note", "agent", false)?;
        let new_head = writer.forget(&b.id)?;
        assert!(matches!(
            owner.clear_log(" "),
            Err(rusqlite::Error::InvalidQuery)
        ));
        assert!(matches!(
            owner.clear_log(&preview),
            Err(rusqlite::Error::QueryReturnedNoRows)
        ));
        assert_eq!(writer.changes()?.len(), 2);
        assert_eq!(owner.clear_log(&new_head)?, 2);
        drop(writer);
        drop(owner);
        std::fs::remove_dir_all(dir).map_err(|_| invalid())
    }

    #[tokio::test]
    async fn sensitive_query_stays_local_even_after_an_explicit_grant() -> Result<()> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let s = store();
        s.set_embedding_config(&json!({"endpointUrl":endpoint,"enabled":true}))?;
        s.set_embedding_config(&json!({"endpointUrl":endpoint,"allowUnmatched":true}))?;
        let safe = s.remember("password rotation instructions", "agent", false)?;
        let hits = s.search_hybrid("password: synthetic test value", 1).await?;
        assert_eq!(hits, vec![safe]);
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        Ok(())
    }

    #[tokio::test]
    async fn cached_unmatched_item_ranks_without_transmitting_its_text() -> Result<()> {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let responder = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut io = BufReader::new(socket);
            let mut len = None;
            loop {
                let mut line = String::new();
                assert!(io.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((k, v)) = line.split_once(':')
                    && k.eq_ignore_ascii_case("content-length")
                {
                    len = Some(v.trim().parse::<usize>().unwrap());
                }
            }
            let mut bytes = vec![0; len.unwrap()];
            io.read_exact(&mut bytes).await.unwrap();
            let request: Value = serde_json::from_slice(&bytes).unwrap();
            let body = r#"{"data":[{"index":0,"embedding":[1,0]},{"index":1,"embedding":[0,1]}]}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            io.get_mut().write_all(reply.as_bytes()).await.unwrap();
            request
        });
        let s = store();
        s.set_embedding_config(&json!({"endpointUrl":endpoint,"enabled":true,"model":"demo"}))?;
        let lexical = s.remember("shuttle bulletin", "agent", false)?;
        let cached = s.remember("orbit commute", "agent", false)?;
        let unrelated = s.remember("orchard picnic", "agent", false)?;
        let vec: Vec<u8> = [1.0_f32, 0.0]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect();
        s.db.execute(
            "INSERT INTO memory_vectors VALUES(?1,?2,?3)",
            params![hash(&format!("{endpoint}\ndemo")), hash(&cached.text), vec],
        )?;
        let hits = s.search_hybrid("shuttle", 8).await?;
        assert!(hits.contains(&cached));
        assert!(hits.contains(&lexical));
        assert!(!hits.contains(&unrelated));
        let request = tokio::time::timeout(Duration::from_secs(3), responder)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(request["input"], json!(["shuttle", "shuttle bulletin"]));
        Ok(())
    }

    #[test]
    fn reopen_private_owner_settings() -> Result<()> {
        let data = std::env::temp_dir().join(format!("loom-memory-{}", Uuid::new_v4().simple()));
        let s = MemoryStore::open(&data)?;
        s.set_embedding_config(&json!({"endpointUrl":"http://localhost:11434/v1","enabled":true,"apiKey":"fixture-key"}))?;
        drop(s);
        let s = MemoryStore::open(&data)?;
        let public = s.embedding_config()?;
        assert_eq!(public["enabled"], true);
        assert_eq!(public["hasApiKey"], true);
        assert!(!public.to_string().contains("fixture-key"));
        assert!(s.settings()?.api_key == "fixture-key");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = data.join("loom-sidecar");
            assert_eq!(
                std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(dir.join("muse-memory.sqlite"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        drop(s);
        std::fs::remove_dir_all(data).map_err(|_| invalid())
    }
    #[test]
    fn rare_han_and_complete_sentences() -> Result<()> {
        let s = store();
        s.remember("项目进度顺利", "agent", false)?;
        s.remember("项目需要复核", "agent", false)?;
        let long = format!("琉璃{}终于完成。", "长记录".repeat(150));
        let rare = s.remember(&long, "agent", false)?;
        assert_eq!(s.search_idf("项目 琉璃", 1)?, vec![rare]);
        assert!(tokenize("界").contains("界"));
        assert!(!tokenize("北，京").contains("北京"));
        Ok(())
    }
    #[test]
    fn no_new_facts_including_digits() {
        let items = [
            new_item("April 7 在北京", "agent", false),
            new_item("Alice 在上海", "agent", false),
        ];
        let numbers = [new_item("pi 3.14 and 7", "agent", false)];
        assert!(!no_new_words("pi 14.3", &numbers));
        assert!(!no_new_words("pi -7", &numbers));
        assert!(no_new_words("Alice 在上海 and April 7 在北京", &items));
        for s in [
            "April 3 在北京",
            "April 77",
            "Alice 在南京",
            "Bob 在上海",
            "Alice 在上海 ９",
        ] {
            assert!(!no_new_words(s, &items));
        }
    }
    #[test]
    fn budget_protection_and_undo() -> Result<()> {
        let mut s = store();
        let user = s.remember("user note", "user", false)?;
        let pin = s.remember("pin", "agent", true)?;
        let mut items = vec![user.clone(), pin.clone()];
        for i in 0..23 {
            items.push(s.remember(&format!("note {i}"), "agent", false)?);
        }
        let ops: Vec<_> = items
            .iter()
            .map(|m| TidyOp {
                op: "drop".into(),
                ids: vec![m.id.clone()],
                text: String::new(),
            })
            .collect();
        let changes = s.tidy(&ops)?;
        assert_eq!(changes.len(), 5);
        assert_eq!(get(&s.db, &user.id)?, user);
        assert_eq!(get(&s.db, &pin.id)?, pin);
        for id in changes {
            s.undo_change(&id)?;
        }
        for m in &items {
            assert_eq!(&get(&s.db, &m.id)?, m);
        }
        let merge = TidyOp {
            op: "merge".into(),
            ids: vec![items[2].id.clone(), items[3].id.clone()],
            text: "note 0 and note 1".into(),
        };
        let id = s.tidy(&[merge])?.pop().unwrap();
        let merged = s.changes()?.remove(0).after.unwrap();
        s.undo_change(&id)?;
        assert!(get(&s.db, &merged.id).optional()?.is_none());
        assert_eq!(get(&s.db, &items[2].id)?, items[2]);
        assert_eq!(get(&s.db, &items[3].id)?, items[3]);
        Ok(())
    }
    #[test]
    fn embedding_key_never_leaves_settings_or_follows_a_new_endpoint() -> Result<()> {
        let s = store();
        assert_eq!(s.embedding_config()?["enabled"], false);
        let v = s.set_embedding_config(
            &json!({"endpointUrl":"https://example.com/v1","enabled":true,"apiKey":"test-only"}),
        )?;
        assert_eq!(v["hasApiKey"], true);
        assert!(!v.to_string().contains("test-only"));
        let saved: String = s.db.query_row(
            "SELECT value FROM memory_meta WHERE key='embedding'",
            [],
            |r| r.get(0),
        )?;
        assert!(!saved.contains("test-only") && !saved.contains("api_key"));
        let v = s.set_embedding_config(&json!({"endpointUrl":"https://other.example/v1"}))?;
        assert_eq!(v["hasApiKey"], false);
        assert_eq!(v["enabled"], false);
        assert!(embedding_url("http://public.example/v1").is_none());
        Ok(())
    }
}
