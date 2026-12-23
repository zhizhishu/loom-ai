use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::{
    db::Database,
    memory::{
        COMPANION_ACTIVE_BODY_MAX_BYTES, COMPANION_MAX_COUNT, HEARTH_ACTIVE_BODY_MAX_BYTES,
        HEARTH_MAX_COUNT, MEMORY_BODY_MAX_BYTES, MemoryKind, MemoryScopeKind, MemoryService,
        MemoryTarget, MemoryView as StoredMemoryView, RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES,
        RELATIONSHIP_PAIR_MAX_COUNT, RelationshipDirection, canonicalize_memory_body,
        load_retrieval_keys, normalize_retrieval_keys,
    },
    team_tool::{AuthenticatedTeamToolRun, TeamToolInvocationError, TeamToolService},
};

pub const MEMORY_SEARCH_TOOL_NAME: &str = "memory.search";
pub const MEMORY_READ_TOOL_NAME: &str = "memory.read";
pub const MEMORY_VIEW_TOOL_NAME: &str = "memory.view";
pub const MEMORY_SEARCH_QUERY_MAX_BYTES: usize = 512;
pub const MEMORY_SEARCH_MAX_RESULTS: i64 = 6;
pub const MEMORY_SEARCH_SNIPPET_MAX_BYTES: usize = 256;
pub const MEMORY_SEARCH_ALL_SNIPPETS_MAX_BYTES: usize = 2_048;
const MEMORY_SEARCH_SNIPPET_LEAD_CHARS: usize = 24;
pub const MEMORY_READ_MAX_IDS: usize = 4;
pub const MEMORY_READ_BODY_MAX_BYTES: usize = 8_192;
pub const MEMORY_VIEW_OUTPUT_MAX_BYTES: usize = 64 * 1_024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySearchInput {
    pub query: String,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchResult {
    pub memory_id: String,
    pub revision_id: String,
    pub kind: MemoryKind,
    pub scope: MemoryScopeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counterparty_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<RelationshipDirection>,
    pub retrieval_keys: Vec<String>,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchOutput {
    pub results: Vec<MemorySearchResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryReadInput {
    pub memory_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryCacheState {
    Current,
    RevisionChanged,
    Inactive,
    Deleted,
    AccessChanged,
    Unavailable,
}

impl MemoryCacheState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::RevisionChanged => "revision_changed",
            Self::Inactive => "inactive",
            Self::Deleted => "deleted",
            Self::AccessChanged => "access_changed",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryReadResult {
    pub memory_id: String,
    pub cache_state: MemoryCacheState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<MemoryTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<MemoryKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_can_revise: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub retrieval_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryReadOutput {
    pub memories: Vec<MemoryReadResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryViewInput {
    pub scope: MemoryScopeKind,
    pub counterparty_agent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryViewItem {
    pub target: MemoryTarget,
    pub kind: MemoryKind,
    pub retrieval_keys: Vec<String>,
    pub body: String,
    pub agent_can_revise: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryViewOutput {
    pub scope: MemoryScopeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counterparty_agent_id: Option<String>,
    pub complete: bool,
    pub item_count: usize,
    pub total_body_bytes: usize,
    pub items: Vec<MemoryViewItem>,
}

#[derive(Debug, Clone)]
pub struct MemoryRetrievalInvocation<T> {
    pub native_binding_id: String,
    pub binding_credential: String,
    pub runtime_tool_call_id: String,
    pub input: T,
}

#[derive(Debug, Clone)]
struct ReadIdentity {
    run: AuthenticatedTeamToolRun,
    native_binding_id: String,
    native_binding_generation: i64,
}

#[derive(Debug, Default)]
pub struct MemoryRetrievalService;

impl MemoryRetrievalService {
    pub fn search_input_schema() -> Value {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["query"],
            "properties": {
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": MEMORY_SEARCH_QUERY_MAX_BYTES,
                    "description": "Specific text or Retrieval Keys to search in currently accessible active Memory."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MEMORY_SEARCH_MAX_RESULTS,
                    "default": MEMORY_SEARCH_MAX_RESULTS
                }
            }
        })
    }

    pub fn read_input_schema() -> Value {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["memoryIds"],
            "properties": {
                "memoryIds": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MEMORY_READ_MAX_IDS,
                    "uniqueItems": true,
                    "items": {"type": "string", "minLength": 1},
                    "description": "Stable Memory IDs from the Entrypoint, memory.search, or an earlier memory.read."
                }
            }
        })
    }

    pub fn view_input_schema() -> Value {
        json!({
            "oneOf": [
                {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["scope"],
                    "properties": {"scope": {"const": "hearth"}}
                },
                {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["scope"],
                    "properties": {"scope": {"const": "companion"}}
                },
                {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["scope", "counterpartyAgentId"],
                    "properties": {
                        "scope": {"const": "relationship"},
                        "counterpartyAgentId": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Another present member of the current Thread."
                        }
                    }
                }
            ]
        })
    }

    pub fn search(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemorySearchInput>,
    ) -> Result<MemorySearchOutput> {
        self.search_authorized(database, invocation, None)
    }

    pub fn search_attested(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemorySearchInput>,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Result<MemorySearchOutput> {
        self.search_authorized(database, invocation, Some((agent_run_id, execution_epoch)))
    }

    fn search_authorized(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemorySearchInput>,
        attested_run: Option<(&str, i64)>,
    ) -> Result<MemorySearchOutput> {
        let identity = authenticate(database, invocation, attested_run)?;
        Self::search_for_identity(database, &identity, &invocation.input)
    }

    fn search_for_identity(
        database: &Database,
        identity: &ReadIdentity,
        input: &MemorySearchInput,
    ) -> Result<MemorySearchOutput> {
        Self::search_with_candidates(database, identity, input, accessible_active_memories)
    }

    fn search_with_candidates(
        database: &Database,
        identity: &ReadIdentity,
        input: &MemorySearchInput,
        candidates: impl FnOnce(
            &Database,
            &AuthenticatedTeamToolRun,
        ) -> Result<Vec<ScopedCurrentMemory>>,
    ) -> Result<MemorySearchOutput> {
        let query = input.query.trim();
        if query.is_empty() || query.len() > MEMORY_SEARCH_QUERY_MAX_BYTES {
            return Err(tool_error(
                "memory.invalid_input",
                "query must contain 1 to 512 UTF-8 bytes",
            ));
        }
        let limit = input.limit.unwrap_or(MEMORY_SEARCH_MAX_RESULTS);
        if !(1..=MEMORY_SEARCH_MAX_RESULTS).contains(&limit) {
            return Err(tool_error(
                "memory.invalid_input",
                "limit must be between 1 and 6",
            ));
        }
        let search_status: String = database.connection().query_row(
            "SELECT status FROM memory_search_state WHERE singleton = 1",
            [],
            |row| row.get(0),
        )?;
        if search_status != "ready" {
            return Err(tool_error(
                "memory.search_unavailable",
                "Memory search index is unavailable and requires rebuild",
            ));
        }

        let accessible = candidates(database, &identity.run)?;
        if accessible.is_empty() {
            return Ok(MemorySearchOutput {
                results: Vec::new(),
            });
        }
        let query_digest = sha256(query.as_bytes());
        let pair = cjk_pair_query(query);
        let matches = if let Some(pair) = pair.as_deref() {
            authorized_pair_matches(accessible, pair, limit)
        } else {
            let ids: Vec<_> = accessible.iter().map(|memory| &memory.id).collect();
            let mut exact = indexed_matches(database, query, &serde_json::to_string(&ids)?, limit)?;
            if exact.len() < limit as usize && query.chars().take(3).count() == 3 {
                let remaining = limit as usize - exact.len();
                let extra = lexical_matches(query, &accessible, &exact, remaining);
                exact.extend(extra);
            }
            exact
        };
        let mut results = Vec::new();
        let mut snippet_budget = MEMORY_SEARCH_ALL_SNIPPETS_MAX_BYTES;
        for SearchMatch {
            memory_id,
            revision_id,
            snippet: raw_snippet,
            from_index,
        } in matches
        {
            let memory = match MemoryService::default().get(database, &memory_id)? {
                Some(memory)
                    if memory.lifecycle == "active"
                        && memory.current_revision_id.as_deref() == Some(revision_id.as_str()) =>
                {
                    memory
                }
                // A concurrent write can invalidate a candidate read from current state.
                // Only a mismatch from the independent FTS index is an integrity error.
                _ if !from_index => continue,
                stale => {
                    let diagnostic = if stale.is_some() {
                        "memory_fts_stale_revision"
                    } else {
                        "memory_fts_orphan"
                    };
                    mark_search_unavailable(database, diagnostic)?;
                    return Err(tool_error(
                        "memory.search_unavailable",
                        "Memory search index integrity check failed",
                    ));
                }
            };
            // Membership or assignment can change without changing the revision ID.
            if !memory_accessible(database, &identity.run, &memory)? {
                continue;
            }
            let snippet_limit = snippet_budget.min(MEMORY_SEARCH_SNIPPET_MAX_BYTES);
            let snippet = if raw_snippet.len() > snippet_limit && snippet_limit >= '…'.len_utf8()
            {
                let mut excerpt = truncate_utf8(&raw_snippet, snippet_limit - '…'.len_utf8());
                excerpt.push('…');
                excerpt
            } else {
                truncate_utf8(&raw_snippet, snippet_limit)
            };
            snippet_budget = snippet_budget.saturating_sub(snippet.len());
            let kind = memory.kind.context("active Memory has no Kind")?;
            let scope_identity = authorized_scope_identity(&memory, &identity.run.agent_id)?;
            record_evidence(
                database.connection(),
                identity,
                "search",
                Some(&query_digest),
                &memory_id,
                Some(&revision_id),
                MemoryCacheState::Current,
            )?;
            results.push(MemorySearchResult {
                memory_id,
                revision_id,
                kind,
                scope: scope_identity.scope,
                counterparty_agent_id: scope_identity.counterparty_agent_id,
                direction: scope_identity.direction,
                retrieval_keys: memory.current_retrieval_keys,
                snippet,
            });
        }
        Ok(MemorySearchOutput { results })
    }

    pub fn read(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemoryReadInput>,
    ) -> Result<MemoryReadOutput> {
        self.read_authorized(database, invocation, None)
    }

    pub fn read_attested(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemoryReadInput>,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Result<MemoryReadOutput> {
        self.read_authorized(database, invocation, Some((agent_run_id, execution_epoch)))
    }

    fn read_authorized(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemoryReadInput>,
        attested_run: Option<(&str, i64)>,
    ) -> Result<MemoryReadOutput> {
        let identity = authenticate(database, invocation, attested_run)?;
        if invocation.input.memory_ids.is_empty()
            || invocation.input.memory_ids.len() > MEMORY_READ_MAX_IDS
        {
            return Err(tool_error(
                "memory.invalid_input",
                "memory.read requires one to four Memory IDs",
            ));
        }
        let unique = invocation.input.memory_ids.iter().collect::<BTreeSet<_>>();
        if unique.len() != invocation.input.memory_ids.len()
            || invocation
                .input
                .memory_ids
                .iter()
                .any(|id| id.trim().is_empty())
        {
            return Err(tool_error(
                "memory.invalid_input",
                "Memory IDs must be unique and non-empty",
            ));
        }
        let mut results = Vec::new();
        let mut body_bytes = 0usize;
        for memory_id in &invocation.input.memory_ids {
            let evidence_revision = previous_authorized_revision(database, &identity, memory_id)?;
            let current = MemoryService::default().get(database, memory_id)?;
            let mut result = if let Some(memory) = current {
                let authorized = memory.lifecycle == "active"
                    && memory_accessible(database, &identity.run, &memory)?;
                if authorized {
                    let revision_id = memory
                        .current_revision_id
                        .clone()
                        .context("active Memory has no current Revision")?;
                    let body = memory
                        .current_body
                        .clone()
                        .context("active Memory has no current body")?;
                    body_bytes += body.len();
                    if body_bytes > MEMORY_READ_BODY_MAX_BYTES {
                        return Err(tool_error(
                            "memory.response_too_large",
                            "memory.read response exceeds 8 KiB",
                        ));
                    }
                    let state = if evidence_revision
                        .as_deref()
                        .is_some_and(|previous| previous != revision_id)
                    {
                        MemoryCacheState::RevisionChanged
                    } else {
                        MemoryCacheState::Current
                    };
                    let target = authorized_target(&memory, &identity.run.agent_id)?;
                    let agent_can_revise = target.direction != Some(RelationshipDirection::Mutual);
                    MemoryReadResult {
                        memory_id: memory_id.clone(),
                        cache_state: state,
                        target: Some(target),
                        kind: memory.kind,
                        agent_can_revise: Some(agent_can_revise),
                        retrieval_keys: memory.current_retrieval_keys,
                        body: Some(body),
                    }
                } else if evidence_revision.is_some() {
                    let state = match memory.lifecycle.as_str() {
                        "retired" => MemoryCacheState::Inactive,
                        "forgotten" => MemoryCacheState::Deleted,
                        _ => MemoryCacheState::AccessChanged,
                    };
                    unavailable_result(memory_id, state)
                } else {
                    unavailable_result(memory_id, MemoryCacheState::Unavailable)
                }
            } else {
                unavailable_result(memory_id, MemoryCacheState::Unavailable)
            };
            record_evidence(
                database.connection(),
                &identity,
                "read",
                None,
                memory_id,
                result
                    .target
                    .as_ref()
                    .map(|target| target.revision_id.as_str()),
                result.cache_state,
            )?;
            if result.body.is_none() {
                result.retrieval_keys.clear();
                result.kind = None;
                result.target = None;
                result.agent_can_revise = None;
            }
            results.push(result);
        }
        Ok(MemoryReadOutput { memories: results })
    }

    pub fn view(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemoryViewInput>,
    ) -> Result<MemoryViewOutput> {
        self.view_authorized(database, invocation, None)
    }

    pub fn view_attested(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemoryViewInput>,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Result<MemoryViewOutput> {
        self.view_authorized(database, invocation, Some((agent_run_id, execution_epoch)))
    }

    fn view_authorized(
        &self,
        database: &mut Database,
        invocation: &MemoryRetrievalInvocation<MemoryViewInput>,
        attested_run: Option<(&str, i64)>,
    ) -> Result<MemoryViewOutput> {
        validate_view_input(&invocation.input)?;
        let transaction = database
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let identity = authenticate_on_connection(&transaction, invocation, attested_run)?;
        let counterparty = match invocation.input.scope {
            MemoryScopeKind::Relationship => {
                let counterparty = invocation
                    .input
                    .counterparty_agent_id
                    .as_deref()
                    .context("validated Relationship View has no counterparty")?;
                if counterparty == identity.run.agent_id
                    || !is_present_current_camp_member(
                        &transaction,
                        &identity.run.camp_id,
                        counterparty,
                    )?
                {
                    return Err(view_unavailable());
                }
                Some(counterparty)
            }
            MemoryScopeKind::Hearth | MemoryScopeKind::Companion => None,
        };
        let items = load_view_items(
            &transaction,
            invocation.input.scope,
            &identity.run.agent_id,
            &identity.run.camp_id,
            counterparty,
        )?;
        let (max_items, max_body_bytes) = match invocation.input.scope {
            MemoryScopeKind::Hearth => (HEARTH_MAX_COUNT as usize, HEARTH_ACTIVE_BODY_MAX_BYTES),
            MemoryScopeKind::Companion => (
                COMPANION_MAX_COUNT as usize,
                COMPANION_ACTIVE_BODY_MAX_BYTES,
            ),
            MemoryScopeKind::Relationship => (
                RELATIONSHIP_PAIR_MAX_COUNT as usize,
                RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES,
            ),
        };
        let total_body_bytes = items.iter().try_fold(0usize, |total, item| {
            total
                .checked_add(item.body.len())
                .context("Memory View body byte total overflowed")
        })?;
        if items.len() > max_items || total_body_bytes > max_body_bytes as usize {
            return Err(view_unavailable());
        }
        let output = MemoryViewOutput {
            scope: invocation.input.scope,
            counterparty_agent_id: counterparty.map(str::to_string),
            complete: true,
            item_count: items.len(),
            total_body_bytes,
            items,
        };
        let serialized = serde_json::to_vec(&output)?;
        if serialized.len() > MEMORY_VIEW_OUTPUT_MAX_BYTES {
            return Err(view_unavailable());
        }
        for item in &output.items {
            record_evidence(
                &transaction,
                &identity,
                "view",
                None,
                &item.target.memory_id,
                Some(&item.target.revision_id),
                MemoryCacheState::Current,
            )?;
        }
        transaction.commit()?;
        Ok(output)
    }
}

fn validate_view_input(input: &MemoryViewInput) -> Result<()> {
    match input.scope {
        MemoryScopeKind::Hearth | MemoryScopeKind::Companion => {
            if input.counterparty_agent_id.is_some() {
                return Err(tool_error(
                    "memory.invalid_input",
                    "Hearth and Companion View do not accept counterpartyAgentId",
                ));
            }
        }
        MemoryScopeKind::Relationship => {
            if input
                .counterparty_agent_id
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
            {
                return Err(tool_error(
                    "memory.invalid_input",
                    "Relationship View requires counterpartyAgentId",
                ));
            }
        }
    }
    Ok(())
}

// Every retrieval statement binds the current Thread at ?2 and aliases its source revision as r.
// Splice the same predicate into the batch selectors so authorization stays inside SQLite.
macro_rules! workspace_scoped_sql {
    ($before:literal, $after:literal) => {
        concat!($before, r#"
            (r.source_camp_id IS NULL OR r.source_camp_id = ?2 OR EXISTS (
                SELECT 1 FROM camp current_camp JOIN camp source ON source.id = r.source_camp_id
                 WHERE current_camp.id = ?2
                   AND current_camp.project_binding_kind = 'directory' AND source.project_binding_kind = 'directory'
                   AND trim(current_camp.project_path) <> '' AND trim(source.project_path) <> ''
                   AND current_camp.project_path COLLATE BINARY = source.project_path
            ))
        "#, $after)
    };
}

fn load_view_items(
    connection: &Connection,
    scope: MemoryScopeKind,
    agent_id: &str,
    camp_id: &str,
    counterparty_agent_id: Option<&str>,
) -> Result<Vec<MemoryViewItem>> {
    let (sql, parameters): (&str, Vec<&str>) = match scope {
        MemoryScopeKind::Hearth => (
            r#"
            SELECT memory.id, memory.current_revision_id, memory.kind,
                   memory.relationship_direction, revision.body,
                   revision.body_utf8_bytes
            FROM memory
            JOIN memory_revision AS revision
              ON revision.id = memory.current_revision_id
            WHERE memory.lifecycle_status = 'active'
              AND memory.scope_kind = 'hearth'
              AND 0 -- legacy shared Memory is unassigned, never Agent-visible
            ORDER BY CASE memory.kind
                         WHEN 'agreement' THEN 0
                         WHEN 'preference' THEN 1
                         WHEN 'lesson' THEN 2
                         ELSE 3
                     END,
                     memory.id
            "#,
            Vec::new(),
        ),
        MemoryScopeKind::Companion => (
            workspace_scoped_sql!(
                r#"
            SELECT memory.id, memory.current_revision_id, memory.kind,
                   memory.relationship_direction, r.body,
                   r.body_utf8_bytes
            FROM memory
            JOIN memory_revision AS r
              ON r.id = memory.current_revision_id
            WHERE memory.lifecycle_status = 'active'
              AND memory.scope_kind = 'companion'
              AND memory.companion_agent_id = ?1
              AND "#,
                r#"
            ORDER BY CASE memory.kind
                         WHEN 'agreement' THEN 0
                         WHEN 'preference' THEN 1
                         WHEN 'lesson' THEN 2
                         ELSE 3
                     END,
                     memory.id
            "#
            ),
            vec![agent_id, camp_id],
        ),
        MemoryScopeKind::Relationship => {
            let counterparty =
                counterparty_agent_id.context("Relationship View query has no counterparty")?;
            let (low, high) = if agent_id < counterparty {
                (agent_id, counterparty)
            } else {
                (counterparty, agent_id)
            };
            (
                workspace_scoped_sql!(
                    r#"
                SELECT memory.id, memory.current_revision_id, memory.kind,
                       memory.relationship_direction, r.body,
                       r.body_utf8_bytes
                FROM memory
                JOIN memory_revision AS r
                  ON r.id = memory.current_revision_id
                WHERE memory.lifecycle_status = 'active'
                  AND memory.scope_kind = 'relationship'
                  AND memory.relationship_agent_low_id = ?3
                  AND memory.relationship_agent_high_id = ?4
                  AND "#,
                    r#"
                  AND memory.relationship_direction = 'directed'
                  AND memory.directed_actor_agent_id = ?1
                ORDER BY CASE memory.relationship_direction
                             WHEN 'directed' THEN 0
                             WHEN 'mutual' THEN 1
                             ELSE 2
                         END,
                         CASE memory.kind
                             WHEN 'agreement' THEN 0
                             WHEN 'lesson' THEN 1
                             ELSE 2
                         END,
                         memory.id
                "#
                ),
                vec![agent_id, camp_id, low, high],
            )
        }
    };
    let rows = {
        let mut statement = connection.prepare(sql)?;
        statement
            .query_map(rusqlite::params_from_iter(parameters), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    rows.into_iter()
        .map(
            |(memory_id, revision_id, kind, direction, body, stored_body_bytes)| {
                if stored_body_bytes != body.len() as i64
                    || !(1..=MEMORY_BODY_MAX_BYTES as i64).contains(&stored_body_bytes)
                    || canonicalize_memory_body(&body)
                        .map(|canonical| canonical != body)
                        .unwrap_or(true)
                {
                    return Err(view_unavailable());
                }
                let kind = MemoryKind::parse(&kind).map_err(|_| view_unavailable())?;
                let direction = direction
                    .as_deref()
                    .map(RelationshipDirection::parse)
                    .transpose()
                    .map_err(|_| view_unavailable())?;
                if (scope == MemoryScopeKind::Relationship) != direction.is_some()
                    || (scope == MemoryScopeKind::Relationship && kind == MemoryKind::Preference)
                {
                    return Err(view_unavailable());
                }
                let retrieval_keys = load_retrieval_keys(connection, &revision_id)?;
                if normalize_retrieval_keys(&retrieval_keys)
                    .map(|canonical| canonical != retrieval_keys)
                    .unwrap_or(true)
                {
                    return Err(view_unavailable());
                }
                Ok(MemoryViewItem {
                    target: MemoryTarget {
                        memory_id,
                        revision_id,
                        scope,
                        counterparty_agent_id: counterparty_agent_id.map(str::to_string),
                        direction,
                    },
                    kind,
                    retrieval_keys,
                    body,
                    agent_can_revise: direction != Some(RelationshipDirection::Mutual),
                })
            },
        )
        .collect()
}

fn is_present_current_camp_member(
    connection: &Connection,
    camp_id: &str,
    agent_id: &str,
) -> Result<bool> {
    connection
        .query_row(
            r#"
            SELECT COUNT(*) = 1
            FROM camp_member
            JOIN agent_profile ON agent_profile.id = camp_member.agent_id
            WHERE camp_member.camp_id = ?1
              AND camp_member.agent_id = ?2
              AND camp_member.status = 'active'
              AND camp_member.leave_requested_at IS NULL
              AND agent_profile.profile_status = 'present'
            "#,
            params![camp_id, agent_id],
            |row| row.get(0),
        )
        .map_err(Into::into)
}

fn view_unavailable() -> anyhow::Error {
    tool_error("memory.view_unavailable", "Memory View is unavailable")
}

#[derive(Debug)]
struct AuthorizedScopeIdentity {
    scope: MemoryScopeKind,
    counterparty_agent_id: Option<String>,
    direction: Option<RelationshipDirection>,
}

fn authorized_scope_identity(
    memory: &StoredMemoryView,
    agent_id: &str,
) -> Result<AuthorizedScopeIdentity> {
    let scope = memory.scope.context("active Memory has no Scope")?;
    match scope {
        MemoryScopeKind::Hearth | MemoryScopeKind::Companion => Ok(AuthorizedScopeIdentity {
            scope,
            counterparty_agent_id: None,
            direction: None,
        }),
        MemoryScopeKind::Relationship => {
            let counterparty_agent_id = memory
                .relationship_agent_ids
                .iter()
                .find(|candidate| candidate.as_str() != agent_id)
                .cloned()
                .context("authorized Relationship Memory has no counterparty")?;
            Ok(AuthorizedScopeIdentity {
                scope,
                counterparty_agent_id: Some(counterparty_agent_id),
                direction: memory.direction,
            })
        }
    }
}

fn authorized_target(memory: &StoredMemoryView, agent_id: &str) -> Result<MemoryTarget> {
    let scope_identity = authorized_scope_identity(memory, agent_id)?;
    Ok(MemoryTarget {
        memory_id: memory.id.clone(),
        revision_id: memory
            .current_revision_id
            .clone()
            .context("active Memory has no current Revision")?,
        scope: scope_identity.scope,
        counterparty_agent_id: scope_identity.counterparty_agent_id,
        direction: scope_identity.direction,
    })
}

fn authenticate<T>(
    database: &Database,
    invocation: &MemoryRetrievalInvocation<T>,
    attested_run: Option<(&str, i64)>,
) -> Result<ReadIdentity> {
    authenticate_on_connection(database.connection(), invocation, attested_run)
}

fn authenticate_on_connection<T>(
    connection: &Connection,
    invocation: &MemoryRetrievalInvocation<T>,
    attested_run: Option<(&str, i64)>,
) -> Result<ReadIdentity> {
    let team_tool = TeamToolService::default();
    let run = if let Some((agent_run_id, execution_epoch)) = attested_run {
        team_tool.authenticate_attested_binding_on_connection(
            connection,
            &invocation.native_binding_id,
            &invocation.binding_credential,
            &invocation.runtime_tool_call_id,
            agent_run_id,
            execution_epoch,
        )
    } else {
        team_tool.authenticate_read_binding_on_connection(
            connection,
            &invocation.native_binding_id,
            &invocation.binding_credential,
            &invocation.runtime_tool_call_id,
        )
    }
    .map_err(map_read_error)?;
    let generation: i64 = connection.query_row(
        r#"
        SELECT conversation.native_binding_generation
        FROM agent_run
        JOIN conversation ON conversation.id = agent_run.conversation_id
        WHERE agent_run.id = ?1
          AND conversation.native_binding_id = ?2
        "#,
        params![run.agent_run_id, invocation.native_binding_id],
        |row| row.get(0),
    )?;
    if generation < 1 {
        return Err(tool_error(
            "memory.run_not_current",
            "Native Binding generation is unavailable",
        ));
    }
    Ok(ReadIdentity {
        run,
        native_binding_id: invocation.native_binding_id.clone(),
        native_binding_generation: generation,
    })
}

/// Only currently assigned companion and directed relationship memories can be visible.
/// In particular, an active counterparty does not make a mutual/shared record visible.
/// No authorization decisions are cached across statements or across identities.
#[derive(Debug, PartialEq)]
pub(crate) struct ScopedCurrentMemory {
    pub(crate) id: String,
    pub(crate) revision_id: String,
    pub(crate) kind: Option<MemoryKind>,
    pub(crate) counterparty: Option<String>,
    pub(crate) body: Option<String>,
    pub(crate) keys: Vec<String>,
    pub(crate) revision_created_at: Option<String>,
}

/// Global structural checks performed by baseline boot even on unrelated active
/// records. Keep them streaming: no historical revisions or retained edge lists.
pub(crate) fn entrypoint_record_shapes(connection: &Connection, camp_id: &str) -> Result<()> {
    crate::memory::validate_entrypoint_record_shapes(connection)?;
    // The original domain was the active INNER JOIN. Adjacent IDs and keys were
    // decoded as UTF-8 strings, even when not eventually used for this viewer.
    let mut ancillary = connection.prepare_cached(r#"
        WITH active(id,rev) AS MATERIALIZED (
            SELECT m.id,r.id FROM memory m JOIN memory_revision r ON r.id=m.current_revision_id
             WHERE m.lifecycle_status='active'
        )
        SELECT k.normalized_key FROM active a JOIN memory_revision_retrieval_key k ON k.revision_id=a.rev
        UNION ALL
        SELECT e.successor_memory_id FROM active a JOIN memory_supersession e ON e.predecessor_memory_id=a.id
        UNION ALL
        SELECT e.predecessor_memory_id FROM active a JOIN memory_supersession e ON e.successor_memory_id=a.id
    "#)?;
    let mut rows = ancillary.query([])?;
    while let Some(row) = rows.next()? {
        row.get_ref(0)?.as_str()?;
    }

    // The old per-origin directory checks also decoded nonempty bound paths,
    // including for memories ultimately found to belong to another assistant.
    let mut bindings = connection.prepare_cached(r#"
        WITH origins(id) AS MATERIALIZED (
            SELECT DISTINCT r.source_camp_id FROM memory m JOIN memory_revision r ON r.id=m.current_revision_id
             WHERE m.lifecycle_status='active' AND m.scope_kind IS NOT 'hearth'
               AND (m.scope_kind IS NULL OR m.relationship_direction IS NOT 'mutual')
               AND r.source_camp_id IS NOT NULL AND r.source_camp_id<>?1
        ), here(path) AS (
            SELECT project_path FROM camp WHERE id=?1 AND project_binding_kind='directory' AND trim(project_path)<>''
        )
        SELECT path FROM here WHERE EXISTS(SELECT 1 FROM origins)
        UNION ALL
        SELECT c.project_path FROM origins JOIN camp c ON c.id=origins.id CROSS JOIN here
         WHERE c.project_binding_kind='directory' AND trim(c.project_path)<>''
    "#)?;
    let mut rows = bindings.query([camp_id])?;
    while let Some(row) = rows.next()? {
        row.get_ref(0)?.as_str()?;
    }
    Ok(())
}

pub(crate) fn scoped_current_memories(
    connection: &Connection,
    agent_id: &str,
    camp_id: &str,
) -> Result<Vec<ScopedCurrentMemory>> {
    let mut statement = connection.prepare_cached(workspace_scoped_sql!(
        r#"
        WITH candidates(id, counterparty) AS MATERIALIZED (
            SELECT m.id, NULL
              FROM memory m INDEXED BY memory_scope_lifecycle_idx
             WHERE m.scope_kind = 'companion' AND m.companion_agent_id = ?1
               AND m.lifecycle_status = 'active'
            UNION ALL
            SELECT m.id, cm.agent_id
              FROM camp_member cm
              JOIN agent_profile p ON p.id = cm.agent_id AND p.profile_status = 'present'
              CROSS JOIN memory m INDEXED BY memory_scope_lifecycle_idx
             WHERE cm.camp_id = ?2 AND cm.agent_id <> ?1 AND cm.status = 'active'
               AND cm.leave_requested_at IS NULL
               AND m.scope_kind = 'relationship' AND m.companion_agent_id IS NULL
               AND m.relationship_agent_low_id = min(?1, cm.agent_id)
               AND m.relationship_agent_high_id = max(?1, cm.agent_id)
               AND m.lifecycle_status = 'active'
               AND m.relationship_direction = 'directed' AND m.directed_actor_agent_id = ?1
        )
        SELECT m.id, r.id, m.kind, c.counterparty, r.body, r.created_at, k.normalized_key
          FROM candidates c
          JOIN memory m ON m.id = c.id
          JOIN memory_revision r ON r.id = m.current_revision_id
          LEFT JOIN memory_revision_retrieval_key k ON k.revision_id = r.id
         WHERE "#,
        r#"
         ORDER BY m.created_at DESC, m.id, k.position
        "#
    ))?;
    let mut rows = statement.query(params![agent_id, camp_id])?;
    let mut result = Vec::<ScopedCurrentMemory>::new();
    while let Some(row) = rows.next()? {
        let id = row.get_ref(0)?.as_str()?;
        if result.last().is_none_or(|m| m.id != id) {
            let kind: Option<String> = row.get(2)?;
            result.push(ScopedCurrentMemory {
                id: id.to_owned(),
                revision_id: row.get(1)?,
                kind: kind.as_deref().map(MemoryKind::parse).transpose()?,
                counterparty: row.get(3)?,
                body: row.get(4)?,
                keys: Vec::new(),
                // Only selected companion timestamps were decoded by baseline boot.
                revision_created_at: row.get::<_, String>(5).ok(),
            });
        }
        if let Some(key) = row.get::<_, Option<String>>(6)? {
            result
                .last_mut()
                .expect("just inserted or matched")
                .keys
                .push(key);
        }
    }
    Ok(result)
}

fn accessible_active_memories(
    database: &Database,
    run: &AuthenticatedTeamToolRun,
) -> Result<Vec<ScopedCurrentMemory>> {
    // Baseline list() also checks integrity outside the caller's scope, including
    // canonical byte counts. A ready FTS status is NOT proof of that invariant.
    // Until there is a writer-maintained validation generation, keep the complete
    // batched integrity pass. Never reuse its contents as an authorization cache.
    let connection = database.connection();
    let snapshot = connection
        .is_autocommit()
        .then(|| connection.unchecked_transaction())
        .transpose()?;
    drop(MemoryService::default().list(database)?);
    let result = scoped_current_memories(connection, &run.agent_id, &run.camp_id)?;
    if let Some(tx) = snapshot {
        tx.commit()?;
    }
    Ok(result)
}

struct SearchMatch {
    memory_id: String,
    revision_id: String,
    snippet: String,
    from_index: bool,
}

fn indexed_matches(
    database: &Database,
    query: &str,
    accessible_json: &str,
    limit: i64,
) -> Result<Vec<SearchMatch>> {
    let fts_query = format!("\"{}\"", query.replace('"', "\"\""));
    let mut statement = database.connection().prepare(
        r#"
        SELECT memory_id, revision_id,
               snippet(memory_fts, 3, '', '', '…', 32),
               bm25(memory_fts, 0.0, 0.0, 6.0, 1.0)
        FROM memory_fts
        WHERE memory_fts MATCH ?1
          AND memory_id IN (SELECT value FROM json_each(?2))
        ORDER BY 4, memory_id
        LIMIT ?3
        "#,
    )?;
    let rows = statement
        .query_map(params![fts_query, accessible_json, limit], |row| {
            Ok(SearchMatch {
                memory_id: row.get(0)?,
                revision_id: row.get(1)?,
                snippet: row.get(2)?,
                from_index: true,
            })
        })
        .map_err(|error| {
            tool_error(
                "memory.search_unavailable",
                &format!("Memory search failed closed: {error}"),
            )
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Adapted from AgenTeam's KnowledgeSearchTerms.pairs (see THIRD_PARTY_NOTICES.md).
/// Only a single CJK-containing pair needs this path. Count the original code points
/// first: a 3+ character FTS phrase must not change paths even if NFC shortens it.
fn cjk_pair_query(query: &str) -> Option<String> {
    if query.chars().take(3).count() != 2 {
        return None;
    }
    let pair: String = query.nfc().collect();
    let mut chars = pair.chars();
    let first = chars.next()?;
    let second = chars.next()?;
    let eligible = |ch: char| ch.is_ascii_alphanumeric() || is_cjk_letter(ch);
    (chars.next().is_none()
        && eligible(first)
        && eligible(second)
        && (is_cjk_letter(first) || is_cjk_letter(second)))
    .then_some(pair)
}

fn is_cjk_letter(ch: char) -> bool {
    // Han (including the supplementary ideographic planes), kana, Hangul and Bopomofo.
    // Exclude punctuation and unassigned code points within the block ranges.
    ch.is_alphabetic()
        && matches!(ch as u32,
        0x1100..=0x11ff | 0x3005..=0x3007 | 0x3031..=0x3035 | 0x303b |
        0x3040..=0x318f | 0x31a0..=0x31bf | 0x31f0..=0x31ff |
        0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xa960..=0xa97f | 0xac00..=0xd7ff |
        0xf900..=0xfaff | 0xff66..=0xffdc | 0x1aff0..=0x1afff | 0x1b000..=0x1b16f |
        0x20000..=0x3ffff)
}

fn authorized_pair_matches(
    accessible: Vec<ScopedCurrentMemory>,
    pair: &str,
    limit: i64,
) -> Vec<SearchMatch> {
    accessible
        .into_iter()
        .filter_map(|memory| {
            // Each field is independent. Never join keys or search historical revisions.
            let snippet = memory
                .body
                .as_deref()
                .and_then(|body| pair_snippet(body, pair))
                .or_else(|| memory.keys.iter().find_map(|key| pair_snippet(key, pair)))?;
            Some(SearchMatch {
                memory_id: memory.id,
                revision_id: memory.revision_id,
                snippet,
                from_index: false,
            })
        })
        .take(limit as usize)
        .collect()
}

fn pair_snippet(text: &str, pair: &str) -> Option<String> {
    // Stored bodies and keys need not be NFC. Match whole adjacent code points;
    // ASCII case folding preserves byte offsets and the case of the excerpt.
    let text: String = text.nfc().collect();
    let offset = text
        .as_bytes()
        .windows(pair.len())
        .position(|window| window.eq_ignore_ascii_case(pair.as_bytes()))?;
    Some(snippet_at(&text, offset))
}

fn snippet_at(text: &str, offset: usize) -> String {
    let start = text[..offset]
        .char_indices()
        .rev()
        .nth(MEMORY_SEARCH_SNIPPET_LEAD_CHARS - 1)
        .map_or(0, |(index, _)| index);
    let mut snippet = if start == 0 {
        String::new()
    } else {
        String::from("…")
    };
    let rest = &text[start..];
    let budget = MEMORY_SEARCH_SNIPPET_MAX_BYTES - snippet.len();
    if rest.len() > budget {
        snippet.push_str(&truncate_utf8(rest, budget - '…'.len_utf8()));
        snippet.push('…');
    } else {
        snippet.push_str(rest);
    }
    snippet
}

// Whole ASCII words and adjacent CJK pairs. Neither punctuation nor field
// boundaries can create a pair. Offsets refer to the normalized source text.
fn lexical_tokens(text: &str) -> impl Iterator<Item = (usize, &str)> {
    let mut chars = text.char_indices().peekable();
    let mut previous_cjk = None;
    std::iter::from_fn(move || {
        while let Some((start, ch)) = chars.next() {
            if is_cjk_letter(ch) {
                if let Some(previous) = previous_cjk.replace(start) {
                    return Some((previous, &text[previous..start + ch.len_utf8()]));
                }
                continue;
            }
            previous_cjk = None;
            if ch.is_ascii_alphanumeric() {
                while chars.next_if(|(_, c)| c.is_ascii_alphanumeric()).is_some() {}
                let end = chars.peek().map_or(text.len(), |(index, _)| *index);
                if end - start >= 2 {
                    return Some((start, &text[start..end]));
                }
            }
        }
        None
    })
}

fn lexical_matches(
    query: &str,
    accessible: &[ScopedCurrentMemory],
    exact: &[SearchMatch],
    remaining: usize,
) -> Vec<SearchMatch> {
    let mut terms = BTreeMap::new();
    for (_, token) in lexical_tokens(&query.nfc().collect::<String>()) {
        let order = terms.len();
        terms.entry(token.to_ascii_lowercase()).or_insert(order);
    }
    if terms.is_empty() {
        return Vec::new();
    }
    let field_text: Vec<String> = accessible
        .iter()
        .map(|m| {
            std::iter::once(m.body.as_deref().unwrap_or(""))
                .chain(m.keys.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .collect();
    let corpus: Vec<_> = field_text.iter().map(String::as_str).collect();
    let rarity = crate::muse_memory::idf_scores(query, &corpus);
    let mut ranked = Vec::new();
    for (memory, idf) in accessible.iter().zip(rarity) {
        if exact.iter().any(|hit| hit.memory_id == memory.id) {
            continue;
        }
        let fields: Vec<String> = std::iter::once(memory.body.as_deref().unwrap_or(""))
            .chain(memory.keys.iter().map(String::as_str))
            .map(|text| text.nfc().collect())
            .collect();
        let mut credited = BTreeSet::new();
        let mut score = 0;
        let mut first = None;
        for (field, text) in fields.iter().enumerate() {
            for (offset, token) in lexical_tokens(text) {
                let Some(&order) = terms.get(&token.to_ascii_lowercase()) else {
                    continue;
                };
                if credited.insert((order, field != 0)) {
                    score += if field == 0 { 1 } else { 3 };
                }
                // First matching query term; prefer the body, then the earliest
                // occurrence. Repeated words and overlapping keys do not inflate rank.
                let anchor = (order, field, offset);
                if first.is_none_or(|old| anchor < old) {
                    first = Some(anchor);
                }
            }
        }
        if let Some((_, field, offset)) = first {
            ranked.push((
                idf,
                score,
                SearchMatch {
                    memory_id: memory.id.clone(),
                    revision_id: memory.revision_id.clone(),
                    snippet: snippet_at(&fields[field], offset),
                    from_index: false,
                },
            ));
        }
    }
    ranked.sort_by(|(li, ls, left), (ri, rs, right)| {
        ri.total_cmp(li)
            .then_with(|| rs.cmp(ls))
            .then_with(|| left.memory_id.cmp(&right.memory_id))
    });
    ranked
        .into_iter()
        .take(remaining)
        .map(|(_, _, hit)| hit)
        .collect()
}

fn source_in_read_workspace(
    connection: &Connection,
    camp_id: &str,
    source_camp_id: Option<&str>,
) -> Result<bool> {
    let mut statement = connection.prepare_cached(workspace_scoped_sql!(
        "WITH r(source_camp_id) AS (VALUES (?1)) SELECT ",
        " FROM r"
    ))?;
    Ok(statement.query_row(params![source_camp_id, camp_id], |row| row.get(0))?)
}

fn memory_accessible(
    database: &Database,
    run: &AuthenticatedTeamToolRun,
    memory: &StoredMemoryView,
) -> Result<bool> {
    match memory.scope {
        Some(MemoryScopeKind::Hearth) => Ok(false),
        Some(MemoryScopeKind::Companion) => Ok(memory.companion_agent_id.as_deref()
            == Some(run.agent_id.as_str())
            && source_in_read_workspace(
                database.connection(),
                &run.camp_id,
                memory.current_source_camp_id.as_deref(),
            )?),
        Some(MemoryScopeKind::Relationship) => {
            if memory.direction != Some(RelationshipDirection::Directed)
                || memory.directed_actor_agent_id.as_deref() != Some(run.agent_id.as_str())
            {
                return Ok(false);
            }
            if !memory
                .relationship_agent_ids
                .iter()
                .any(|id| id == &run.agent_id)
            {
                return Ok(false);
            }
            let counterparty = memory
                .relationship_agent_ids
                .iter()
                .find(|id| *id != &run.agent_id)
                .context("Relationship Memory has no counterparty")?;
            let present: bool = database.connection().query_row(
                r#"
                SELECT COUNT(*) = 1
                FROM camp_member
                JOIN agent_profile ON agent_profile.id = camp_member.agent_id
                WHERE camp_member.camp_id = ?1
                  AND camp_member.agent_id = ?2
                  AND camp_member.status = 'active'
                  AND camp_member.leave_requested_at IS NULL
                  AND agent_profile.profile_status = 'present'
                "#,
                params![run.camp_id, counterparty],
                |row| row.get(0),
            )?;
            Ok(present
                && source_in_read_workspace(
                    database.connection(),
                    &run.camp_id,
                    memory.current_source_camp_id.as_deref(),
                )?
                && memory.direction == Some(RelationshipDirection::Directed)
                && memory.directed_actor_agent_id.as_deref() == Some(run.agent_id.as_str()))
        }
        None => Ok(false),
    }
}

fn previous_authorized_revision(
    database: &Database,
    identity: &ReadIdentity,
    memory_id: &str,
) -> Result<Option<String>> {
    database
        .connection()
        .query_row(
            r#"
            SELECT observed_revision_id
            FROM memory_access_evidence
            WHERE native_binding_id = ?1
              AND native_binding_generation = ?2
              AND memory_id = ?3
              AND observed_revision_id IS NOT NULL
              AND outcome IN ('current', 'revision_changed')
            ORDER BY created_at DESC, id DESC
            LIMIT 1
            "#,
            params![
                identity.native_binding_id,
                identity.native_binding_generation,
                memory_id
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
}

fn record_evidence(
    connection: &Connection,
    identity: &ReadIdentity,
    evidence_kind: &str,
    query_digest: Option<&str>,
    memory_id: &str,
    revision_id: Option<&str>,
    outcome: MemoryCacheState,
) -> Result<()> {
    let authorization_basis_digest = sha256(
        format!(
            "{}\n{}\n{}\n{}",
            identity.run.agent_id,
            identity.run.camp_id,
            identity.native_binding_id,
            identity.native_binding_generation
        )
        .as_bytes(),
    );
    connection.execute(
        r#"
        INSERT INTO memory_access_evidence(
            id, native_binding_id, native_binding_generation,
            agent_id, camp_id, evidence_kind, query_digest,
            memory_id, observed_revision_id, authorization_basis_digest,
            outcome, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
        "#,
        params![
            Uuid::new_v4().to_string(),
            identity.native_binding_id,
            identity.native_binding_generation,
            identity.run.agent_id,
            identity.run.camp_id,
            evidence_kind,
            query_digest,
            memory_id,
            revision_id,
            authorization_basis_digest,
            outcome.as_str(),
            Utc::now().to_rfc3339(),
        ],
    )?;
    Ok(())
}

fn unavailable_result(memory_id: &str, state: MemoryCacheState) -> MemoryReadResult {
    MemoryReadResult {
        memory_id: memory_id.to_string(),
        cache_state: state,
        target: None,
        kind: None,
        agent_can_revise: None,
        retrieval_keys: Vec::new(),
        body: None,
    }
}

fn mark_search_unavailable(database: &Database, diagnostic_code: &str) -> Result<()> {
    database.connection().execute(
        r#"
        UPDATE memory_search_state
        SET status = 'unavailable', diagnostic_code = ?1
        WHERE singleton = 1
        "#,
        [diagnostic_code],
    )?;
    Ok(())
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut boundary = max_bytes;
    while !value.is_char_boundary(boundary) {
        boundary -= 1;
    }
    value[..boundary].to_string()
}

fn map_read_error(error: anyhow::Error) -> anyhow::Error {
    if let Some(invocation) = error.downcast_ref::<TeamToolInvocationError>() {
        return TeamToolInvocationError {
            code: invocation.code.clone(),
            message: invocation.message.clone(),
        }
        .into();
    }
    error
}

fn tool_error(code: &str, message: &str) -> anyhow::Error {
    TeamToolInvocationError {
        code: code.to_string(),
        message: message.to_string(),
    }
    .into()
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        collaboration::{CollaborationService, CreateThreadCommand, ProjectBindingKind},
        command::CommandResultStatus,
        memory::{
            CreateMemoryCommand, MemoryVersionRef, RetireMemoryCommand, ReviseMemoryCommand,
            SupersedeMemoriesCommand, SupersessionSuccessor, canonicalize_memory_body,
            normalize_retrieval_keys,
        },
        test_support::seeded_runtime_database_owned,
    };

    fn legal_extreme_view(
        scope: MemoryScopeKind,
        item_count: usize,
        body_bytes_per_item: usize,
        counterparty_agent_id: Option<&str>,
        direction: Option<RelationshipDirection>,
    ) -> MemoryViewOutput {
        let retrieval_keys =
            normalize_retrieval_keys(&["\"".repeat(16), "\\".repeat(16), "\"\\".repeat(8)])
                .unwrap();
        let identity_bits = usize::BITS as usize - (item_count - 1).leading_zeros() as usize;
        let items = (0..item_count)
            .map(|index| {
                let mut body = String::with_capacity(body_bytes_per_item);
                for bit in 0..identity_bits {
                    body.push(if index & (1 << bit) == 0 { '\\' } else { '"' });
                }
                body.push_str(&"\\".repeat(body_bytes_per_item - identity_bits));
                let body = canonicalize_memory_body(&body).unwrap();
                MemoryViewItem {
                    target: MemoryTarget {
                        memory_id: Uuid::from_u128(index as u128 + 1).to_string(),
                        revision_id: Uuid::from_u128(index as u128 + 101).to_string(),
                        scope,
                        counterparty_agent_id: counterparty_agent_id.map(str::to_string),
                        direction,
                    },
                    kind: if scope == MemoryScopeKind::Relationship {
                        MemoryKind::Agreement
                    } else {
                        MemoryKind::Preference
                    },
                    retrieval_keys: retrieval_keys.clone(),
                    body,
                    agent_can_revise: direction != Some(RelationshipDirection::Mutual),
                }
            })
            .collect::<Vec<_>>();
        MemoryViewOutput {
            scope,
            counterparty_agent_id: counterparty_agent_id.map(str::to_string),
            complete: true,
            item_count: items.len(),
            total_body_bytes: items.iter().map(|item| item.body.len()).sum(),
            items,
        }
    }

    fn companion_stored_memory(source_camp_id: Option<&str>) -> StoredMemoryView {
        StoredMemoryView {
            id: "memory-1".to_string(),
            scope: Some(MemoryScopeKind::Companion),
            kind: Some(MemoryKind::Preference),
            creation_origin: Some(crate::memory::MemoryCreationOrigin::Agent),
            companion_agent_id: Some("agent_1".to_string()),
            relationship_agent_ids: Vec::new(),
            direction: None,
            directed_actor_agent_id: None,
            lifecycle: "active".to_string(),
            current_revision_id: Some("revision-1".to_string()),
            current_source_camp_id: source_camp_id.map(str::to_string),
            current_body: Some("workspace fact".to_string()),
            current_body_utf8_bytes: Some(14),
            current_retrieval_keys: vec!["workspace fact".to_string()],
            review_after: None,
            review_due: false,
            outgoing_successor_ids: Vec::new(),
            incoming_predecessor_ids: Vec::new(),
            version: 1,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            retired_at: None,
            forgotten_at: None,
            revisions: Vec::new(),
        }
    }

    fn authenticated_run(camp_id: &str) -> AuthenticatedTeamToolRun {
        AuthenticatedTeamToolRun {
            camp_id: camp_id.to_string(),
            agent_id: "agent_1".to_string(),
            agent_run_id: "run-1".to_string(),
            execution_epoch: 1,
        }
    }

    fn user_command<P>(payload: P) -> crate::command::CommandEnvelope<P> {
        crate::command::CommandEnvelope {
            command_id: Uuid::new_v4().to_string(),
            actor: crate::command::ActorRef::User {
                user_id: "local_user".into(),
            },
            camp_id: None,
            expected_versions: Vec::new(),
            execution_epoch: None,
            payload,
        }
    }

    fn create_companion(
        db: &mut Database,
        agent_id: &str,
        body: &str,
        keys: &[&str],
    ) -> Result<(String, String)> {
        let created = MemoryService::default()
            .create(
                db,
                &user_command(CreateMemoryCommand {
                    scope: MemoryScopeKind::Companion,
                    kind: MemoryKind::Agreement,
                    body: body.into(),
                    retrieval_keys: keys.iter().map(|key| (*key).into()).collect(),
                    companion_agent_id: Some(agent_id.into()),
                    relationship_agent_ids: Vec::new(),
                    direction: None,
                    directed_actor_agent_id: None,
                    review_after: None,
                }),
            )?
            .result;
        assert_eq!(created.status, CommandResultStatus::Applied);
        Ok((
            created.payload["memoryId"].as_str().unwrap().into(),
            created.payload["revisionId"].as_str().unwrap().into(),
        ))
    }

    fn search(
        db: &Database,
        agent_id: &str,
        query: &str,
        limit: Option<i64>,
    ) -> Result<Vec<MemorySearchResult>> {
        let identity = ReadIdentity {
            run: AuthenticatedTeamToolRun {
                agent_id: agent_id.into(),
                ..authenticated_run("camp-w1")
            },
            native_binding_id: format!("binding-{agent_id}"),
            native_binding_generation: 1,
        };
        Ok(MemoryRetrievalService::search_for_identity(
            db,
            &identity,
            &MemorySearchInput {
                query: query.into(),
                limit,
            },
        )?
        .results)
    }

    // Slow selector oracle: enumerate the full baseline list and use the existing
    // independent per-row policy function, not the production scoped SQL.
    fn reference_candidates(
        db: &Database,
        run: &AuthenticatedTeamToolRun,
    ) -> Result<Vec<ScopedCurrentMemory>> {
        MemoryService::default()
            .list(db)?
            .memories
            .into_iter()
            .filter(|m| {
                let source = m.current_source_camp_id.as_deref();
                assert_eq!(
                    source_in_read_workspace(db.connection(), &run.camp_id, source).unwrap(),
                    crate::memory::memory_source_matches_workspace(
                        db.connection(),
                        &run.camp_id,
                        source
                    )
                    .unwrap(),
                );
                m.lifecycle == "active" && memory_accessible(db, run, m).unwrap_or(false)
            })
            .map(|m| {
                let revision_id = m.current_revision_id.context("no current revision")?;
                let revision_created_at = db.connection().query_row(
                    "SELECT created_at FROM memory_revision WHERE id=?1",
                    [&revision_id],
                    |r| r.get(0),
                )?;
                let counterparty = m
                    .relationship_agent_ids
                    .into_iter()
                    .find(|id| id != &run.agent_id);
                Ok(ScopedCurrentMemory {
                    id: m.id,
                    revision_id,
                    kind: m.kind,
                    counterparty,
                    body: m.current_body,
                    keys: m.current_retrieval_keys,
                    revision_created_at,
                })
            })
            .collect()
    }

    fn search_receipts(db: &Database, agent: &str) -> Result<Vec<String>> {
        let mut stmt = db.connection().prepare("SELECT json_array(native_binding_id,native_binding_generation,agent_id,camp_id,evidence_kind,query_digest,memory_id,observed_revision_id,authorization_basis_digest,outcome) FROM memory_access_evidence WHERE agent_id=?1 ORDER BY rowid")?;
        Ok(stmt
            .query_map([agent], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    #[test]
    #[ignore = "offline release benchmark; production-like 1000 x 10, 2 revisions"]
    fn s0a2_scope_search() -> Result<()> {
        let mut guard = seeded_runtime_database_owned();
        crate::memory::s0a2_seed_memories(&mut guard, 1_000, 10)?;
        let identity = ReadIdentity {
            run: AuthenticatedTeamToolRun {
                agent_id: "bench-agent-0000".into(),
                ..authenticated_run("camp-w1")
            },
            native_binding_id: "s0a2-fixture".into(),
            native_binding_generation: 1,
        };
        let agent = &identity.run.agent_id;
        assert_eq!(reference_candidates(&guard, &identity.run)?.len(), 10);
        for (label, query, count) in [
            ("cjk", "计划", 6),
            ("fts", "notebook", 6),
            ("lexical", "where is notebook", 6),
            ("miss", "xxxxxxxxxxxx", 0),
        ] {
            let input = MemorySearchInput {
                query: query.into(),
                limit: None,
            };
            let (expected, evidence) = {
                let tx = guard.connection().unchecked_transaction()?;
                let output = MemoryRetrievalService::search_with_candidates(
                    &guard,
                    &identity,
                    &input,
                    reference_candidates,
                )?;
                let receipts = search_receipts(&guard, agent)?;
                tx.rollback()?;
                assert_eq!(output.results.len(), count);
                assert_eq!(receipts.len(), count);
                (serde_json::to_value(output)?, receipts)
            };
            for cold in [false, true] {
                let mut raw_ns = Vec::with_capacity(31);
                for i in 0..34 {
                    // Fresh connection, not cold OS pages. Time real autocommit evidence;
                    // clean only fixture receipts after checking them, outside the timer.
                    let fresh = cold
                        .then(|| Database::open(guard.directory()))
                        .transpose()?;
                    let db = fresh.as_ref().unwrap_or(&guard);
                    let start = std::time::Instant::now();
                    let output = std::hint::black_box(MemoryRetrievalService::search_for_identity(
                        db, &identity, &input,
                    )?);
                    let ns = start.elapsed().as_nanos();
                    assert_eq!(serde_json::to_value(output)?, expected);
                    assert_eq!(search_receipts(db, agent)?, evidence);
                    db.connection().execute(
                        "DELETE FROM memory_access_evidence WHERE agent_id=?1",
                        [agent],
                    )?;
                    if i >= 3 {
                        raw_ns.push(ns);
                    }
                }
                eprintln!("s0a2_scope_search {label} cold_connection={cold} raw_ns={raw_ns:?}");
                raw_ns.sort_unstable();
                eprintln!(
                    "s0a2_scope_search {label} cold_connection={cold} p50_ns={} p95_ns={}",
                    raw_ns[15], raw_ns[29]
                );
            }
        }
        Ok(())
    }

    #[test]
    fn scoped_search_keeps_global_active_body_integrity_gate() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        create_companion(&mut db, "agent_1", "计划 entry", &["计划"])?;
        let (_, revision) = create_companion(&mut db, "agent_2", "unrelated entry", &["other"])?;
        db.connection().execute(
            "UPDATE memory_revision SET body_utf8_bytes=1 WHERE id=?1",
            [&revision],
        )?;
        assert!(search(&db, "agent_1", "计划", None).is_err());
        assert!(search_receipts(&db, "agent_1")?.is_empty());
        // Boot did not apply search's canonical byte-count check, but it DID
        // decode every active record. Keep these two contracts distinct.
        assert!(crate::memory::entrypoint_memories(db.connection()).is_ok());
        assert!(entrypoint_record_shapes(db.connection(), "camp-w1").is_ok());
        db.connection().execute(
            "UPDATE memory_revision SET body=x'ff' WHERE id=?1",
            [&revision],
        )?;
        assert!(crate::memory::entrypoint_memories(db.connection()).is_err());
        assert!(entrypoint_record_shapes(db.connection(), "camp-w1").is_err());
        Ok(())
    }

    #[test]
    fn two_character_query_finds_body_and_key_with_bounded_snippets() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let long_body = format!("{}计划{}", "🌲".repeat(90), "🌿".repeat(90));
        let (body, rev) = create_companion(&mut db, "agent_1", &long_body, &["方案"])?;
        let (key, _) = create_companion(&mut db, "agent_1", "plain body", &["计划索引"])?;
        create_companion(&mut db, "agent_1", "计-划", &["标计", "划分"])?;

        let hits = search(&db, "agent_1", " 计划 ", None)?;
        assert_eq!(hits.len(), 2);
        let hit = hits.iter().find(|hit| hit.memory_id == body).unwrap();
        assert_eq!(hit.revision_id, rev);
        assert!(hit.snippet.contains("🌲计划🌿"));
        assert!(hit.snippet.starts_with('…') && hit.snippet.ends_with('…'));
        assert!(hit.snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES);
        assert_eq!(
            hits.iter()
                .find(|hit| hit.memory_id == key)
                .unwrap()
                .snippet,
            "计划索引"
        );
        assert_eq!(search(&db, "agent_1", "计划", Some(1))?.len(), 1);
        Ok(())
    }

    #[test]
    fn a6_f05_0() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let long_body = format!("{}计划{}", "🌲".repeat(89), "🌿".repeat(90));
        let (body, rev) = create_companion(&mut db, "agent_1", &long_body, &["方案"])?;
        let (key, _) = create_companion(&mut db, "agent_1", "plain body", &["计划索引"])?;
        create_companion(&mut db, "agent_1", "计-划", &["标计", "划分"])?;

        let hits = search(&db, "agent_1", " 计划 ", None)?;
        assert_eq!(hits.len(), 2);
        let hit = hits.iter().find(|hit| hit.memory_id == body).unwrap();
        assert_eq!(hit.revision_id, rev);
        assert!(hit.snippet.contains("🌲计划🌿"));
        assert!(hit.snippet.starts_with('…') && hit.snippet.ends_with('…'));
        assert!(hit.snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES);
        assert_eq!(
            hits.iter()
                .find(|hit| hit.memory_id == key)
                .unwrap()
                .snippet,
            "计划索引"
        );
        assert_eq!(search(&db, "agent_1", "计划", Some(1))?.len(), 1);
        Ok(())
    }

    #[test]
    fn a6_f05_1() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let long_body = format!("{}计划{}", "🌲".repeat(96), "🌿".repeat(90));
        let (body, rev) = create_companion(&mut db, "agent_1", &long_body, &["方案"])?;
        let (key, _) = create_companion(&mut db, "agent_1", "plain body", &["计划索引"])?;
        create_companion(&mut db, "agent_1", "计-划", &["标计", "划分"])?;

        let hits = search(&db, "agent_1", " 计划 ", None)?;
        assert_eq!(hits.len(), 2);
        let hit = hits.iter().find(|hit| hit.memory_id == body).unwrap();
        assert_eq!(hit.revision_id, rev);
        assert!(hit.snippet.contains("🌲计划🌿"));
        assert!(hit.snippet.starts_with('…') && hit.snippet.ends_with('…'));
        assert!(hit.snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES);
        assert_eq!(
            hits.iter()
                .find(|hit| hit.memory_id == key)
                .unwrap()
                .snippet,
            "计划索引"
        );
        assert_eq!(search(&db, "agent_1", "计划", Some(1))?.len(), 1);
        Ok(())
    }

    #[test]
    fn a6_f05_3() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let long_body = format!("{}计划{}", "🌲".repeat(192), "🌿".repeat(90));
        let (body, rev) = create_companion(&mut db, "agent_1", &long_body, &["方案"])?;
        let (key, _) = create_companion(&mut db, "agent_1", "plain body", &["计划索引"])?;
        create_companion(&mut db, "agent_1", "计-划", &["标计", "划分"])?;

        let hits = search(&db, "agent_1", " 计划 ", None)?;
        assert_eq!(hits.len(), 2);
        let hit = hits.iter().find(|hit| hit.memory_id == body).unwrap();
        assert_eq!(hit.revision_id, rev);
        assert!(hit.snippet.contains("🌲计划🌿"));
        assert!(hit.snippet.starts_with('…') && hit.snippet.ends_with('…'));
        assert!(hit.snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES);
        assert_eq!(
            hits.iter()
                .find(|hit| hit.memory_id == key)
                .unwrap()
                .snippet,
            "计划索引"
        );
        assert_eq!(search(&db, "agent_1", "计划", Some(1))?.len(), 1);
        Ok(())
    }

    #[test]
    fn a6_f05_2() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let long_body = format!("{}计划{}", "🌲".repeat(128), "🌿".repeat(90));
        let (body, rev) = create_companion(&mut db, "agent_1", &long_body, &["方案"])?;
        let (key, _) = create_companion(&mut db, "agent_1", "plain body", &["计划索引"])?;
        create_companion(&mut db, "agent_1", "计-划", &["标计", "划分"])?;

        let hits = search(&db, "agent_1", " 计划 ", None)?;
        assert_eq!(hits.len(), 2);
        let hit = hits.iter().find(|hit| hit.memory_id == body).unwrap();
        assert_eq!(hit.revision_id, rev);
        assert!(hit.snippet.contains("🌲计划🌿"));
        assert!(hit.snippet.starts_with('…') && hit.snippet.ends_with('…'));
        assert!(hit.snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES);
        assert_eq!(
            hits.iter()
                .find(|hit| hit.memory_id == key)
                .unwrap()
                .snippet,
            "计划索引"
        );
        assert_eq!(search(&db, "agent_1", "计划", Some(1))?.len(), 1);
        Ok(())
    }

    #[test]
    fn short_pairs_use_nfc_on_both_sides_without_rerouting_longer_queries() {
        for (query, text) in [
            ("がく", "か\u{3099}く"),
            ("한글", "한글"),
            ("𠮷野", "𠮷野"),
            ("神社", "神社"),
        ] {
            let pair = cjk_pair_query(query).unwrap();
            assert!(pair_snippet(text, &pair).is_some(), "{query}");
        }
        for query in ["计", "ab", "计!", "计划书", "か\u{3099}く"] {
            assert!(cjk_pair_query(query).is_none(), "{query}");
        }
    }

    #[test]
    fn short_query_excludes_old_revisions_retired_and_superseded_memories() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let service = MemoryService::default();
        let (revised, old_rev) = create_companion(&mut db, "agent_1", "旧版说明", &["旧版索引"])?;
        let (retired, _) = create_companion(&mut db, "agent_1", "退休说明", &["旧版索引"])?;
        let (predecessor, _) = create_companion(&mut db, "agent_1", "旧版前身", &["前身"])?;
        let (successor, successor_rev) =
            create_companion(&mut db, "agent_1", "旧版迁移指南", &["迁移"])?;
        assert_eq!(search(&db, "agent_1", "旧版", None)?.len(), 4);
        let revision = service
            .revise(
                &mut db,
                &user_command(ReviseMemoryCommand {
                    memory_id: revised.clone(),
                    expected_version: 1,
                    base_revision_id: old_rev,
                    body: "新版说明".into(),
                    retrieval_keys: vec!["新版索引".into()],
                    review_after: None,
                }),
            )?
            .result;
        assert_eq!(revision.status, CommandResultStatus::Applied);
        let retired = service.retire(
            &mut db,
            &user_command(RetireMemoryCommand {
                memory_id: retired,
                expected_version: 1,
            }),
        )?;
        assert_eq!(retired.result.status, CommandResultStatus::Applied);
        let superseded = service.supersede(
            &mut db,
            &user_command(SupersedeMemoriesCommand {
                predecessors: vec![MemoryVersionRef {
                    memory_id: predecessor,
                    expected_version: 1,
                }],
                successor: SupersessionSuccessor::Existing {
                    memory_id: successor.clone(),
                    expected_version: 1,
                },
            }),
        )?;
        assert_eq!(superseded.result.status, CommandResultStatus::Applied);

        let hits = search(&db, "agent_1", "旧版", None)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].memory_id, successor);
        assert_eq!(hits[0].revision_id, successor_rev);
        let natural = search(&db, "agent_1", "旧版在哪里", None)?;
        assert_eq!(natural.len(), 1);
        assert_eq!(natural[0].memory_id, successor);
        let hits = search(&db, "agent_1", "新版", None)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].memory_id, revised);
        assert_eq!(
            hits[0].revision_id,
            revision.payload["revisionId"].as_str().unwrap()
        );
        Ok(())
    }

    #[test]
    fn short_query_scopes_results_and_evidence_to_the_calling_assistant() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let (mine, rev) = create_companion(&mut db, "agent_1", "我的排期", &["日程"])?;
        let (peer, _) = create_companion(&mut db, "agent_2", "peer private body", &["排期"])?;
        for (agent, expected) in [("agent_1", &mine), ("agent_2", &peer)] {
            let hits = search(&db, agent, "排期", None)?;
            assert_eq!(hits.len(), 1);
            assert_eq!(&hits[0].memory_id, expected);
        }
        let evidence: Vec<(String, String)> = db
            .connection()
            .prepare(
                "SELECT memory_id, observed_revision_id FROM memory_access_evidence
             WHERE agent_id = 'agent_1' AND evidence_kind = 'search'",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        assert_eq!(evidence, vec![(mine, rev)]);
        Ok(())
    }

    #[test]
    fn mixed_cjk_ascii_query_keeps_whole_phrase_first_and_short_pair_exact() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let (expected, _) = create_companion(&mut db, "agent_1", "排期API", &["接口"])?;
        let (spaced, _) = create_companion(&mut db, "agent_1", "排期 / API", &["接口说明"])?;
        let pair = search(&db, "agent_1", "期a", None)?;
        assert_eq!(pair.len(), 1);
        assert_eq!(pair[0].memory_id, expected);
        let hits = search(&db, "agent_1", "排期Api", None)?;
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].memory_id, expected);
        assert_eq!(hits[0].snippet, "排期API");
        assert_eq!(hits[1].memory_id, spaced);
        assert_eq!(hits[1].snippet, "排期 / API");
        Ok(())
    }

    #[test]
    fn natural_query_ranks_only_current_authorized_fields_after_exact_hits() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let query = "平时喜欢什么注释语言";
        let (exact, _) = create_companion(&mut db, "agent_1", query, &["问题"])?;
        let (both, _) = create_companion(&mut db, "agent_1", "统一注释", &["注释"])?;
        let (key, _) = create_companion(&mut db, "agent_1", "统一用词", &["注释", "注释规范"])?;
        let long = format!(
            "{}代码注释一律使用简体中文{}",
            "🌲".repeat(90),
            "🌿".repeat(90)
        );
        let (body, _) = create_companion(&mut db, "agent_1", &long, &["编码"])?;
        let (tie, _) = create_companion(&mut db, "agent_1", "写注释", &["编码"])?;
        let (peer, _) = create_companion(&mut db, "agent_2", query, &["注释"])?;
        create_companion(&mut db, "agent_1", "注/释", &["只注", "释义"])?;

        let hits = search(&db, "agent_1", query, None)?;
        let mut tail = [body.as_str(), tie.as_str()];
        tail.sort();
        assert_eq!(
            hits.iter()
                .map(|hit| hit.memory_id.as_str())
                .collect::<Vec<_>>(),
            [
                exact.as_str(),
                both.as_str(),
                key.as_str(),
                tail[0],
                tail[1]
            ]
        );
        assert_eq!(hits[2].snippet, "注释");
        let excerpt = &hits
            .iter()
            .find(|hit| hit.memory_id == body)
            .unwrap()
            .snippet;
        assert!(excerpt.starts_with('…') && excerpt.ends_with('…'));
        assert!(excerpt.contains("代码注释一律使用简体中文"));
        assert!(excerpt.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES);
        let short = search(&db, "agent_1", query, Some(2))?;
        assert_eq!(short.len(), 2);
        assert_eq!(short[0].memory_id, exact);
        assert_eq!(short[1].memory_id, both);
        let recorded: i64 = db.connection().query_row(
            "SELECT COUNT(*) FROM memory_access_evidence WHERE evidence_kind='search' AND memory_id=?1",
            [&peer],
            |row| row.get(0),
        )?;
        assert_eq!(recorded, 0);
        Ok(())
    }

    #[test]
    fn multiword_ascii_recall_is_case_insensitive_and_matches_whole_words() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let (rust, _) = create_companion(&mut db, "agent_1", "Rust builds", &["工具"])?;
        create_companion(&mut db, "agent_1", "Trust buildup", &["工具"])?;
        let hits = search(&db, "agent_1", "which RUST tools", None)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].memory_id, rust);
        assert_eq!(hits[0].snippet, "Rust builds");
        Ok(())
    }

    #[test]
    fn trigram_search_preserves_key_ranking_quoted_phrases_and_index_guard() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let (key, _) = create_companion(&mut db, "agent_1", "发布计划书", &["sql"])?;
        let (body, _) = create_companion(&mut db, "agent_1", "SQL 计划 a\"b", &["代码"])?;
        let hits = search(&db, "agent_1", "sQl", None)?;
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].memory_id, key);
        assert_eq!(hits[0].snippet, "发布计划书");
        assert_eq!(hits[1].memory_id, body);
        for (query, expected) in [("计划书", &key), ("a\"b", &body)] {
            let hits = search(&db, "agent_1", query, Some(1))?;
            assert_eq!(hits.len(), 1);
            assert_eq!(&hits[0].memory_id, expected);
        }
        db.connection().execute(
            "UPDATE memory_fts SET revision_id = 'stale' WHERE memory_id = ?1",
            [&key],
        )?;
        let err = search(&db, "agent_1", "计划书", None).unwrap_err();
        assert_eq!(
            err.downcast_ref::<TeamToolInvocationError>().unwrap().code,
            "memory.search_unavailable"
        );
        let diagnostic: String = db.connection().query_row(
            "SELECT diagnostic_code FROM memory_search_state WHERE singleton = 1",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(diagnostic, "memory_fts_stale_revision");
        assert!(search(&db, "agent_1", "计划", None).is_err());
        Ok(())
    }

    #[test]
    fn companion_memory_is_scoped_to_the_source_workspace() {
        let (database, _directory) = crate::test_support::seeded_runtime_database_fast();
        let memory = companion_stored_memory(Some("camp-w1"));
        assert!(memory_accessible(&database, &authenticated_run("camp-w1"), &memory).unwrap());
        assert!(!memory_accessible(&database, &authenticated_run("camp-w2"), &memory).unwrap());
        let legacy_user_unscoped = companion_stored_memory(None);
        assert!(
            memory_accessible(
                &database,
                &authenticated_run("camp-w1"),
                &legacy_user_unscoped
            )
            .unwrap()
        );
        for agent in ["agent_2", "pi"] {
            let mut peer = authenticated_run("camp-w1");
            peer.agent_id = agent.to_string();
            assert!(!memory_accessible(&database, &peer, &legacy_user_unscoped).unwrap());
        }
        let mut shared = legacy_user_unscoped;
        shared.scope = Some(MemoryScopeKind::Hearth);
        shared.companion_agent_id = None;
        assert!(!memory_accessible(&database, &authenticated_run("camp-w1"), &shared).unwrap());
        shared.scope = Some(MemoryScopeKind::Relationship);
        shared.relationship_agent_ids = vec!["agent_1".into(), "agent_2".into()];
        shared.direction = Some(RelationshipDirection::Mutual);
        assert!(!memory_accessible(&database, &authenticated_run("camp-w1"), &shared).unwrap());
        assert!(
            load_view_items(
                database.connection(),
                MemoryScopeKind::Hearth,
                "agent_1",
                "camp-w1",
                None
            )
            .unwrap()
            .is_empty()
        );
    }

    fn assert_workspace_retrieval(scope: MemoryScopeKind) -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        let agent = "agent_1";
        let peer = (scope == MemoryScopeKind::Relationship).then_some("agent_2");
        let mut camps = BTreeMap::new();
        for (label, binding, path) in [
            ("quick-a", ProjectBindingKind::QuickChat, "quick-chat"),
            ("quick-b", ProjectBindingKind::QuickChat, "quick-chat"),
            ("dir-a", ProjectBindingKind::Directory, "quick-chat"),
            ("dir-b", ProjectBindingKind::Directory, "quick-chat"),
            ("dir-c", ProjectBindingKind::Directory, "elsewhere"),
        ] {
            let mut command = CreateThreadCommand::for_test_with_members(
                db.directory().join(path).to_string_lossy().into_owned(),
                &[agent, "agent_2"],
                agent,
            );
            command.name = Some(label.into());
            command.project_binding_kind = binding;
            let result = CollaborationService::default()
                .create_camp(&mut db, &user_command(command))?
                .result;
            assert_eq!(result.status, CommandResultStatus::Applied);
            camps.insert(
                label,
                result.payload["threadId"].as_str().unwrap().to_owned(),
            );
        }
        let mut records = BTreeMap::new();
        for source in [None, Some("quick-a"), Some("quick-b"), Some("dir-a")] {
            let label = source.unwrap_or("global");
            let result = MemoryService::default()
                .create(
                    &mut db,
                    &user_command(CreateMemoryCommand {
                        scope,
                        kind: MemoryKind::Agreement,
                        body: format!("Workspace note for {label}."),
                        retrieval_keys: vec!["workspace".into(), label.into()],
                        companion_agent_id: peer.is_none().then(|| agent.into()),
                        relationship_agent_ids: peer
                            .map_or_else(Vec::new, |p| vec![agent.into(), p.into()]),
                        direction: peer.map(|_| RelationshipDirection::Directed),
                        directed_actor_agent_id: peer.map(|_| agent.into()),
                        review_after: None,
                    }),
                )?
                .result;
            assert_eq!(result.status, CommandResultStatus::Applied);
            let id = result.payload["memoryId"].as_str().unwrap().to_owned();
            if let Some(source) = source {
                db.connection().execute(
                    "UPDATE memory_revision SET actor_kind='agent', actor_id=?1,
                     source_camp_id=?2, source_agent_run_id='fixture-run', source_execution_epoch=1
                     WHERE memory_id=?3",
                    params![agent, camps[source], id],
                )?;
            }
            records.insert(label, MemoryService::default().get(&db, &id)?.unwrap());
        }

        for (label, local) in [
            ("quick-a", Some("quick-a")),
            ("quick-b", Some("quick-b")),
            ("dir-a", Some("dir-a")),
            ("dir-b", Some("dir-a")),
            ("dir-c", None),
        ] {
            let camp = camps[label].as_str();
            let run = authenticated_run(camp);
            let expected: BTreeSet<_> = std::iter::once("global")
                .chain(local)
                .map(|label| records[label].id.clone())
                .collect();
            let view = load_view_items(db.connection(), scope, agent, camp, peer)?;
            let view_ids: BTreeSet<_> = view.iter().map(|v| v.target.memory_id.clone()).collect();
            assert_eq!(view_ids, expected, "{scope:?} view in {camp}");
            for item in view {
                let original = records
                    .values()
                    .find(|m| m.id == item.target.memory_id)
                    .unwrap();
                assert_eq!(Some(&item.body), original.current_body.as_ref());
                assert_eq!(item.retrieval_keys, original.current_retrieval_keys);
            }
            let recalled: BTreeSet<_> = scoped_current_memories(db.connection(), agent, camp)?
                .into_iter()
                .map(|m| m.id)
                .collect();
            assert_eq!(recalled, expected, "{scope:?} recall in {camp}");
            for m in records.values() {
                let readable = memory_accessible(&db, &run, m)?;
                assert_eq!(
                    readable,
                    expected.contains(&m.id),
                    "{scope:?} read in {camp}"
                );
                assert_eq!(
                    readable,
                    crate::memory::memory_source_matches_workspace(
                        db.connection(),
                        camp,
                        m.current_source_camp_id.as_deref(),
                    )?
                );
            }
            let identity = ReadIdentity {
                run,
                native_binding_id: "fixture-binding".into(),
                native_binding_generation: 1,
            };
            let found: BTreeSet<_> = MemoryRetrievalService::search_for_identity(
                &db,
                &identity,
                &MemorySearchInput {
                    query: "workspace".into(),
                    limit: None,
                },
            )?
            .results
            .into_iter()
            .map(|m| m.memory_id)
            .collect();
            assert_eq!(found, expected, "{scope:?} search in {camp}");
        }
        Ok(())
    }

    #[test]
    fn companion_retrieval_uses_thread_or_bound_directory() -> Result<()> {
        assert_workspace_retrieval(MemoryScopeKind::Companion)
    }

    #[test]
    fn relationship_retrieval_uses_thread_or_bound_directory() -> Result<()> {
        assert_workspace_retrieval(MemoryScopeKind::Relationship)
    }

    #[test]
    fn every_legal_extreme_view_fits_the_production_minified_json_limit() {
        let cases = [
            legal_extreme_view(MemoryScopeKind::Hearth, 32, 512, None, None),
            legal_extreme_view(MemoryScopeKind::Companion, 32, 512, None, None),
            legal_extreme_view(
                MemoryScopeKind::Relationship,
                12,
                MEMORY_BODY_MAX_BYTES.min(1_024),
                Some("agent_9223372036854775807"),
                Some(RelationshipDirection::Directed),
            ),
        ];
        let expected_body_bytes = [
            HEARTH_ACTIVE_BODY_MAX_BYTES as usize,
            COMPANION_ACTIVE_BODY_MAX_BYTES as usize,
            RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES as usize,
        ];
        for (output, expected_body_bytes) in cases.into_iter().zip(expected_body_bytes) {
            assert_eq!(output.total_body_bytes, expected_body_bytes);
            let encoded = serde_json::to_vec(&output).unwrap();
            assert!(
                encoded.len() <= MEMORY_VIEW_OUTPUT_MAX_BYTES,
                "legal extreme {:?} Memory View encoded to {} bytes, above {}",
                output.scope,
                encoded.len(),
                MEMORY_VIEW_OUTPUT_MAX_BYTES
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&encoded).unwrap()["complete"],
                true
            );
        }
    }
}
