//! Single-effective-state Memory lifecycle and provenance domain for v0.21.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    error::Error,
    fmt::{self, Display},
};

use anyhow::{Context, Result};
use chrono::{Duration, Utc};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    collaboration::append_domain_event,
    command::{
        ActorRef, CommandEnvelope, CommandExecution, CommandHandlerResult, DomainCommand,
        DomainCommandGateway, EntityReference, canonical_json_digest, sealed,
    },
    db::Database,
    memory_secret,
};

pub const MEMORY_BODY_MAX_BYTES: usize = 2_048;
pub const MEMORY_RETRIEVAL_KEY_MIN_BYTES: usize = 2;
pub const MEMORY_RETRIEVAL_KEY_MAX_BYTES: usize = 24;
pub const MEMORY_RETRIEVAL_KEYS_TOTAL_MAX_BYTES: usize = 48;
pub const MEMORY_AGENT_MUTATIONS_PER_RUN: i64 = 4;
pub const HEARTH_MAX_COUNT: i64 = 32;
pub const COMPANION_MAX_COUNT: i64 = 32;
pub const RELATIONSHIP_PAIR_MAX_COUNT: i64 = 12;
pub const HEARTH_ACTIVE_BODY_MAX_BYTES: i64 = 16 * 1_024;
pub const COMPANION_ACTIVE_BODY_MAX_BYTES: i64 = 16 * 1_024;
pub const RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES: i64 = 12 * 1_024;
pub const RELATIONSHIP_APPLICABLE_MAX_COUNT: i64 = 48;
pub const AGENT_COMPANION_MAX_COUNT: i64 = COMPANION_MAX_COUNT;
const PRIVATE_PENDING_MAX_COUNT: i64 = 12;
pub const AGENT_RELATIONSHIP_PAIR_MAX_COUNT: i64 = 4;
pub const AGENT_RELATIONSHIP_APPLICABLE_MAX_COUNT: i64 = 16;

#[derive(Debug)]
struct MemoryRuleViolation {
    code: &'static str,
    message: String,
}

impl MemoryRuleViolation {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl Display for MemoryRuleViolation {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl Error for MemoryRuleViolation {}

fn rule_violation(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    MemoryRuleViolation::new(code, message).into()
}

fn persist_memory_rule_rejection(
    result: Result<CommandHandlerResult>,
) -> Result<CommandHandlerResult> {
    match result {
        Ok(result) => Ok(result),
        Err(error) => {
            if let Some(violation) = error.downcast_ref::<MemoryRuleViolation>() {
                Ok(rejected(violation.code, &violation.message))
            } else {
                Err(error)
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScopeKind {
    Hearth,
    Companion,
    Relationship,
}

impl MemoryScopeKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Hearth => "hearth",
            Self::Companion => "companion",
            Self::Relationship => "relationship",
        }
    }

    pub(crate) fn parse(value: &str) -> Result<Self> {
        match value {
            "hearth" => Ok(Self::Hearth),
            "companion" => Ok(Self::Companion),
            "relationship" => Ok(Self::Relationship),
            _ => anyhow::bail!("unknown Memory scope: {value}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryKind {
    Preference,
    Agreement,
    Lesson,
}

impl MemoryKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Preference => "preference",
            Self::Agreement => "agreement",
            Self::Lesson => "lesson",
        }
    }

    pub(crate) fn parse(value: &str) -> Result<Self> {
        match value {
            "preference" => Ok(Self::Preference),
            "agreement" => Ok(Self::Agreement),
            "lesson" => Ok(Self::Lesson),
            _ => anyhow::bail!("unknown Memory kind: {value}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelationshipDirection {
    Mutual,
    Directed,
}

impl RelationshipDirection {
    fn as_str(self) -> &'static str {
        match self {
            Self::Mutual => "mutual",
            Self::Directed => "directed",
        }
    }

    pub(crate) fn parse(value: &str) -> Result<Self> {
        match value {
            "mutual" => Ok(Self::Mutual),
            "directed" => Ok(Self::Directed),
            _ => anyhow::bail!("unknown Relationship direction: {value}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTarget {
    pub memory_id: String,
    pub revision_id: String,
    pub scope: MemoryScopeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counterparty_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<RelationshipDirection>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryCreationOrigin {
    User,
    Agent,
    AcceptedHearthReview,
}

impl MemoryCreationOrigin {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
            Self::AcceptedHearthReview => "accepted_hearth_review",
        }
    }

    fn parse(value: &str) -> Result<Self> {
        match value {
            "user" => Ok(Self::User),
            "agent" => Ok(Self::Agent),
            "accepted_hearth_review" => Ok(Self::AcceptedHearthReview),
            _ => anyhow::bail!("unknown Memory creation origin: {value}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryRevisionActorKind {
    User,
    Agent,
}

impl MemoryRevisionActorKind {
    fn parse(value: &str) -> Result<Self> {
        match value {
            "user" => Ok(Self::User),
            "agent" => Ok(Self::Agent),
            _ => anyhow::bail!("unknown Memory Revision actor kind: {value}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryScope {
    pub kind: MemoryScopeKind,
    pub companion_agent_id: Option<String>,
    pub relationship_agent_low_id: Option<String>,
    pub relationship_agent_high_id: Option<String>,
    pub relationship_direction: Option<RelationshipDirection>,
    pub directed_actor_agent_id: Option<String>,
}

impl MemoryScope {
    fn hearth() -> Self {
        Self {
            kind: MemoryScopeKind::Hearth,
            companion_agent_id: None,
            relationship_agent_low_id: None,
            relationship_agent_high_id: None,
            relationship_direction: None,
            directed_actor_agent_id: None,
        }
    }

    fn companion(agent_id: String) -> Self {
        Self {
            kind: MemoryScopeKind::Companion,
            companion_agent_id: Some(agent_id),
            relationship_agent_low_id: None,
            relationship_agent_high_id: None,
            relationship_direction: None,
            directed_actor_agent_id: None,
        }
    }

    fn relationship(
        first: String,
        second: String,
        direction: RelationshipDirection,
        directed_actor: Option<String>,
    ) -> Result<Self> {
        if first.trim().is_empty() || second.trim().is_empty() || first == second {
            return Err(rule_violation(
                "memory.invalid_input",
                "Relationship requires two different Agents",
            ));
        }
        let (low, high) = if first < second {
            (first, second)
        } else {
            (second, first)
        };
        let directed_actor = match direction {
            RelationshipDirection::Mutual => {
                if directed_actor.is_some() {
                    return Err(rule_violation(
                        "memory.invalid_input",
                        "mutual Relationship has no actor",
                    ));
                }
                None
            }
            RelationshipDirection::Directed => {
                let actor = directed_actor.ok_or_else(|| {
                    rule_violation(
                        "memory.invalid_input",
                        "directed Relationship requires actor",
                    )
                })?;
                if actor != low && actor != high {
                    return Err(rule_violation(
                        "memory.invalid_input",
                        "directed actor must be in the pair",
                    ));
                }
                Some(actor)
            }
        };
        Ok(Self {
            kind: MemoryScopeKind::Relationship,
            companion_agent_id: None,
            relationship_agent_low_id: Some(low),
            relationship_agent_high_id: Some(high),
            relationship_direction: Some(direction),
            directed_actor_agent_id: directed_actor,
        })
    }

    fn same_identity(&self, other: &Self) -> bool {
        self == other
    }

    fn contains_agent(&self, agent_id: &str) -> bool {
        self.companion_agent_id.as_deref() == Some(agent_id)
            || self.relationship_agent_low_id.as_deref() == Some(agent_id)
            || self.relationship_agent_high_id.as_deref() == Some(agent_id)
    }

    fn counterparty(&self, agent_id: &str) -> Option<&str> {
        if self.relationship_agent_low_id.as_deref() == Some(agent_id) {
            self.relationship_agent_high_id.as_deref()
        } else if self.relationship_agent_high_id.as_deref() == Some(agent_id) {
            self.relationship_agent_low_id.as_deref()
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemoryCommand {
    pub scope: MemoryScopeKind,
    pub kind: MemoryKind,
    pub body: String,
    #[serde(default)]
    pub retrieval_keys: Vec<String>,
    pub companion_agent_id: Option<String>,
    #[serde(default)]
    pub relationship_agent_ids: Vec<String>,
    pub direction: Option<RelationshipDirection>,
    pub directed_actor_agent_id: Option<String>,
    pub review_after: Option<String>,
}

impl sealed::Sealed for CreateMemoryCommand {}
impl DomainCommand for CreateMemoryCommand {
    const TYPE: &'static str = "memory.create";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviseMemoryCommand {
    pub memory_id: String,
    pub expected_version: i64,
    pub base_revision_id: String,
    pub body: String,
    #[serde(default)]
    pub retrieval_keys: Vec<String>,
    pub review_after: Option<String>,
}

impl sealed::Sealed for ReviseMemoryCommand {}
impl DomainCommand for ReviseMemoryCommand {
    const TYPE: &'static str = "memory.revise";
}

macro_rules! memory_version_command {
    ($name:ident, $command_type:literal) => {
        #[derive(Debug, Clone, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct $name {
            pub memory_id: String,
            pub expected_version: i64,
        }
        impl sealed::Sealed for $name {}
        impl DomainCommand for $name {
            const TYPE: &'static str = $command_type;
        }
    };
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssignMemoryCommand {
    pub memory_id: String,
    pub expected_version: i64,
    pub companion_agent_id: String,
}

impl sealed::Sealed for AssignMemoryCommand {}
impl DomainCommand for AssignMemoryCommand {
    const TYPE: &'static str = "memory.assign";
}

memory_version_command!(RetireMemoryCommand, "memory.retire");
memory_version_command!(ReactivateMemoryCommand, "memory.reactivate");
memory_version_command!(ForgetMemoryCommand, "memory.forget");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleMemoryReviewCommand {
    pub memory_id: String,
    pub expected_version: i64,
    pub review_after: Option<String>,
}

impl sealed::Sealed for ScheduleMemoryReviewCommand {}
impl DomainCommand for ScheduleMemoryReviewCommand {
    const TYPE: &'static str = "memory.review.schedule";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SupersessionSuccessor {
    Existing {
        memory_id: String,
        expected_version: i64,
    },
    Create {
        candidate: CreateMemoryCommand,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryVersionRef {
    pub memory_id: String,
    pub expected_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupersedeMemoriesCommand {
    pub predecessors: Vec<MemoryVersionRef>,
    pub successor: SupersessionSuccessor,
}

impl sealed::Sealed for SupersedeMemoriesCommand {}
impl DomainCommand for SupersedeMemoriesCommand {
    const TYPE: &'static str = "memory.supersede";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentMemoryWriteCommand {
    pub action: String,
    pub scope: Option<MemoryScopeKind>,
    pub kind: Option<MemoryKind>,
    pub body: String,
    #[serde(default)]
    pub retrieval_keys: Vec<String>,
    pub counterparty_agent_id: Option<String>,
    pub direction: Option<RelationshipDirection>,
    pub target: Option<MemoryTarget>,
}

impl sealed::Sealed for AgentMemoryWriteCommand {}
impl DomainCommand for AgentMemoryWriteCommand {
    const TYPE: &'static str = "memory.write";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptHearthReviewItemCommand {
    pub review_item_id: String,
    pub expected_review_item_version: i64,
    pub final_body: Option<String>,
    pub final_retrieval_keys: Option<Vec<String>>,
}

impl sealed::Sealed for AcceptHearthReviewItemCommand {}
impl DomainCommand for AcceptHearthReviewItemCommand {
    const TYPE: &'static str = "memory.hearth_review.accept";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RejectHearthReviewItemCommand {
    pub review_item_id: String,
    pub expected_review_item_version: i64,
}

impl sealed::Sealed for RejectHearthReviewItemCommand {}
impl DomainCommand for RejectHearthReviewItemCommand {
    const TYPE: &'static str = "memory.hearth_review.reject";
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRevisionView {
    pub id: String,
    pub body: Option<String>,
    pub body_utf8_bytes: Option<i64>,
    pub retrieval_keys: Vec<String>,
    pub actor_kind: Option<MemoryRevisionActorKind>,
    pub actor_id: Option<String>,
    #[serde(rename = "sourceThreadId", alias = "sourceCampId")]
    pub source_camp_id: Option<String>,
    pub source_agent_run_id: Option<String>,
    pub source_execution_epoch: Option<i64>,
    pub created_from_hearth_review_item_id: Option<String>,
    pub created_at: String,
    pub cleared_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryView {
    pub id: String,
    pub scope: Option<MemoryScopeKind>,
    pub kind: Option<MemoryKind>,
    pub creation_origin: Option<MemoryCreationOrigin>,
    pub companion_agent_id: Option<String>,
    pub relationship_agent_ids: Vec<String>,
    pub direction: Option<RelationshipDirection>,
    pub directed_actor_agent_id: Option<String>,
    pub lifecycle: String,
    pub current_revision_id: Option<String>,
    #[serde(skip)]
    pub current_source_camp_id: Option<String>,
    pub current_body: Option<String>,
    pub current_body_utf8_bytes: Option<i64>,
    pub current_retrieval_keys: Vec<String>,
    pub review_after: Option<String>,
    pub review_due: bool,
    pub outgoing_successor_ids: Vec<String>,
    pub incoming_predecessor_ids: Vec<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub retired_at: Option<String>,
    pub forgotten_at: Option<String>,
    pub revisions: Vec<MemoryRevisionView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCapacityView {
    pub scope: MemoryScopeKind,
    pub scope_key: String,
    pub active_count: i64,
    pub max_count: i64,
    pub active_body_bytes: i64,
    pub max_body_bytes: Option<i64>,
    pub agent_origin_count: i64,
    pub agent_origin_max_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryListView {
    pub memories: Vec<MemoryView>,
    pub capacities: Vec<MemoryCapacityView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthReviewItemView {
    pub review_item_id: String,
    pub requested_action: String,
    pub status: String,
    pub candidate_kind: Option<MemoryKind>,
    pub candidate_body: Option<String>,
    pub candidate_retrieval_keys: Option<Vec<String>>,
    pub target_memory_id: Option<String>,
    pub base_revision_id: Option<String>,
    pub source_agent_id: String,
    #[serde(rename = "sourceThreadId", alias = "sourceCampId")]
    pub source_camp_id: String,
    pub source_agent_run_id: String,
    pub source_execution_epoch: i64,
    pub stale: bool,
    pub accepted_memory_id: Option<String>,
    pub accepted_revision_id: Option<String>,
    pub resolved_by_user_id: Option<String>,
    pub invalidation_reason: Option<String>,
    pub edited_before_acceptance: Option<bool>,
    pub version: i64,
    pub created_at: String,
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedMemoryEntry {
    pub memory_id: String,
    pub revision_id: String,
    pub kind: MemoryKind,
    pub direction: Option<RelationshipDirection>,
    pub retrieval_keys: Vec<String>,
    pub body: String,
}

#[derive(Debug, Clone)]
struct MemoryRecord {
    id: String,
    scope: Option<MemoryScope>,
    kind: Option<MemoryKind>,
    creation_origin: Option<MemoryCreationOrigin>,
    lifecycle: String,
    current_revision_id: Option<String>,
    current_source_camp_id: Option<String>,
    current_body: Option<String>,
    current_body_utf8_bytes: Option<i64>,
    review_after: Option<String>,
    version: i64,
    created_at: String,
    updated_at: String,
    retired_at: Option<String>,
    forgotten_at: Option<String>,
}

#[derive(Debug, Clone)]
struct Candidate {
    scope: MemoryScope,
    kind: MemoryKind,
    body: String,
    body_bytes: i64,
    retrieval_keys: Vec<String>,
    review_after: Option<String>,
}

#[derive(Debug, Clone)]
struct RevisionActor {
    kind: MemoryRevisionActorKind,
    actor_id: String,
    source_camp_id: Option<String>,
    source_agent_run_id: Option<String>,
    source_execution_epoch: Option<i64>,
}

#[derive(Debug, Clone)]
struct HearthReviewRecord {
    id: String,
    action: String,
    status: String,
    kind: Option<MemoryKind>,
    body: Option<String>,
    retrieval_keys: Option<Vec<String>>,
    target_memory_id: Option<String>,
    base_revision_id: Option<String>,
    source_agent_id: String,
    source_camp_id: String,
    source_agent_run_id: String,
    source_execution_epoch: i64,
    accepted_memory_id: Option<String>,
    accepted_revision_id: Option<String>,
    resolved_by_user_id: Option<String>,
    invalidation_reason: Option<String>,
    edited_before_acceptance: Option<bool>,
    version: i64,
    created_at: String,
    resolved_at: Option<String>,
}

#[derive(Debug, Default)]
pub struct MemoryService {
    gateway: DomainCommandGateway,
}

impl MemoryService {
    fn execute<C, F>(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<C>,
        handler: F,
    ) -> Result<CommandExecution>
    where
        C: DomainCommand,
        F: FnOnce(&Transaction<'_>) -> Result<CommandHandlerResult>,
    {
        self.gateway.execute(database, envelope, |transaction| {
            persist_memory_rule_rejection(handler(transaction))
        })
    }

    /// Historical fixture only: shared records predate the isolation cutover.
    #[cfg(all(test, feature = "extended-tests"))]
    pub(crate) fn seed_legacy(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<CreateMemoryCommand>,
    ) -> Result<CommandExecution> {
        let mut candidate = envelope.payload.clone();
        let original_scope = candidate.scope;
        let original_direction = candidate.direction;
        normalize_create_command(&mut candidate)?;
        self.execute(database, envelope, |tx| {
            let actor = user_revision_actor(&envelope.actor)?;
            let scope = match original_scope {
                MemoryScopeKind::Hearth => MemoryScope::hearth(),
                MemoryScopeKind::Relationship => MemoryScope::relationship(
                    envelope.payload.relationship_agent_ids[0].clone(),
                    envelope.payload.relationship_agent_ids[1].clone(),
                    original_direction.context("legacy direction")?,
                    envelope.payload.directed_actor_agent_id.clone(),
                )?,
                MemoryScopeKind::Companion => MemoryScope::companion(
                    envelope
                        .payload
                        .companion_agent_id
                        .clone()
                        .context("legacy companion")?,
                ),
            };
            let candidate = Candidate {
                scope,
                kind: candidate.kind,
                body_bytes: candidate.body.len() as i64,
                body: candidate.body,
                retrieval_keys: candidate.retrieval_keys,
                review_after: candidate.review_after,
            };
            let (id, revision) = insert_memory(
                tx,
                &candidate,
                MemoryCreationOrigin::User,
                &actor,
                None,
                &Utc::now().to_rfc3339(),
            )?;
            Ok(CommandHandlerResult::applied(
                "legacy_fixture",
                json!({
                    "memoryId": id, "revisionId": revision, "version": 1
                }),
                None,
            ))
        })
    }

    #[cfg(all(test, feature = "extended-tests"))]
    pub(crate) fn seed_legacy_review(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<AgentMemoryWriteCommand>,
    ) -> Result<CommandExecution> {
        self.execute(database, envelope, |tx| {
            let actor = validate_agent_mutation(tx, envelope)?;
            let input = &envelope.payload;
            let candidate = if let Some(target) = &input.target {
                HearthReviewCandidate::Revise {
                    memory_id: &target.memory_id,
                    base_revision_id: &target.revision_id,
                    body: &input.body,
                    retrieval_keys: &input.retrieval_keys,
                }
            } else {
                HearthReviewCandidate::Add {
                    kind: input.kind.context("legacy kind")?,
                    body: &input.body,
                    retrieval_keys: &input.retrieval_keys,
                }
            };
            save_hearth_review_item(tx, envelope, &actor, candidate)
        })
    }

    pub fn create(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<CreateMemoryCommand>,
    ) -> Result<CommandExecution> {
        let mut normalized = envelope.clone();
        if let Err(error) = normalize_create_command(&mut normalized.payload) {
            return self.execute(database, envelope, |_| Err(error));
        }
        self.execute(database, &normalized, |transaction| {
            let actor = user_revision_actor(&normalized.actor)?;
            let candidate = candidate_from_create(transaction, &normalized.payload)?;
            validate_candidate(transaction, &candidate)?;
            ensure_capacity(
                transaction,
                &candidate.scope,
                candidate.body_bytes,
                MemoryCreationOrigin::User,
                None,
            )?;
            let now = Utc::now().to_rfc3339();
            let (memory_id, revision_id) = insert_memory(
                transaction,
                &candidate,
                MemoryCreationOrigin::User,
                &actor,
                None,
                &now,
            )?;
            if candidate.scope.kind == MemoryScopeKind::Hearth {
                invalidate_matching_pending_hearth_adds(
                    transaction,
                    candidate.kind,
                    &candidate.body,
                    None,
                    &now,
                )?;
            }
            append_memory_event(
                transaction,
                "memory.created",
                &memory_id,
                &normalized,
                json!({
                    "memoryId": memory_id,
                    "revisionId": revision_id,
                    "scope": candidate.scope.kind,
                    "kind": candidate.kind,
                    "creationOrigin": MemoryCreationOrigin::User,
                    "version": 1,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "memory_created",
                json!({
                    "memoryId": memory_id,
                    "revisionId": revision_id,
                    "version": 1,
                }),
                Some(EntityReference {
                    entity_type: "memory".to_string(),
                    entity_id: memory_id,
                }),
            ))
        })
    }

    pub fn revise(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ReviseMemoryCommand>,
    ) -> Result<CommandExecution> {
        let mut normalized = envelope.clone();
        let normalization = (|| {
            normalized.payload.body = canonicalize_memory_body(&normalized.payload.body)?;
            normalized.payload.retrieval_keys =
                keys_for_body(&normalized.payload.body, &normalized.payload.retrieval_keys)?;
            normalized.payload.review_after =
                normalize_review_after(normalized.payload.review_after.as_deref())?;
            Ok(())
        })();
        if let Err(error) = normalization {
            return self.execute(database, envelope, |_| Err(error));
        }
        self.execute(database, &normalized, |transaction| {
            let actor = user_revision_actor(&normalized.actor)?;
            if memory_secret::contains_secret(&normalized.payload.body) {
                return Ok(rejected(
                    "memory.secret_rejected",
                    "Credential-like secrets cannot be stored in Memory",
                ));
            }
            let Some(record) = load_memory_record(transaction, &normalized.payload.memory_id)?
            else {
                return Ok(rejected("memory.not_found", "Memory does not exist"));
            };
            if record.lifecycle == "forgotten" {
                return Ok(rejected(
                    "memory.lifecycle_conflict",
                    "Forgotten Memory cannot be revised",
                ));
            }
            if record.version != normalized.payload.expected_version {
                return Ok(version_conflict(&record));
            }
            if record.current_revision_id.as_deref()
                != Some(normalized.payload.base_revision_id.as_str())
            {
                return Ok(rejected(
                    "memory.revision_conflict",
                    "Memory current Revision no longer matches baseRevisionId",
                ));
            }
            if revision_matches(
                transaction,
                &normalized.payload.base_revision_id,
                &normalized.payload.body,
                &normalized.payload.retrieval_keys,
            )? {
                return Ok(rejected(
                    "memory.no_change",
                    "Memory body and Retrieval Keys are unchanged",
                ));
            }
            ensure_revision_capacity(transaction, &record, normalized.payload.body.len() as i64)?;
            let kind = record.kind.context("non-forgotten Memory has no Kind")?;
            let now = Utc::now().to_rfc3339();
            let revision_id = Uuid::new_v4().to_string();
            insert_revision(
                transaction,
                NewRevision {
                    id: &revision_id,
                    memory_id: &record.id,
                    body: &normalized.payload.body,
                    retrieval_keys: &normalized.payload.retrieval_keys,
                    actor: &actor,
                    created_from_hearth_review_item_id: None,
                    created_at: &now,
                },
            )?;
            let review_after = normalized
                .payload
                .review_after
                .clone()
                .or_else(|| default_review_after(kind));
            transaction.execute(
                r#"
                UPDATE memory
                SET current_revision_id = ?2, review_after = ?3,
                    version = version + 1, updated_at = ?4
                WHERE id = ?1
                "#,
                params![record.id, revision_id, review_after, now],
            )?;
            refresh_memory_fts(transaction, &record.id)?;
            if record.scope.as_ref().map(|scope| scope.kind) == Some(MemoryScopeKind::Hearth) {
                invalidate_matching_pending_hearth_adds(
                    transaction,
                    kind,
                    &normalized.payload.body,
                    None,
                    &now,
                )?;
            }
            append_memory_event(
                transaction,
                "memory.revised",
                &record.id,
                &normalized,
                json!({
                    "memoryId": record.id,
                    "revisionId": revision_id,
                    "previousRevisionId": normalized.payload.base_revision_id,
                    "version": record.version + 1,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "memory_revised",
                json!({
                    "memoryId": record.id,
                    "revisionId": revision_id,
                    "version": record.version + 1,
                }),
                Some(EntityReference {
                    entity_type: "memory".to_string(),
                    entity_id: record.id,
                }),
            ))
        })
    }

    pub fn assign(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<AssignMemoryCommand>,
    ) -> Result<CommandExecution> {
        if let Some(replay) = self.gateway.replay_if_recorded(database, envelope)? {
            return Ok(replay);
        }
        let source_path = database.path().to_path_buf();
        self.execute(database, envelope, |transaction| {
            require_user(&envelope.actor)?;
            let Some(record) = load_memory_record(transaction, &envelope.payload.memory_id)? else {
                return Ok(rejected("memory.not_found", "Memory does not exist"));
            };
            if record.version != envelope.payload.expected_version {
                return Ok(version_conflict(&record));
            }
            if !matches!(record.lifecycle.as_str(), "active" | "retired") {
                return Ok(rejected(
                    "memory.lifecycle_conflict",
                    "Only active or retired Memory can be assigned",
                ));
            }
            let unassigned = record.scope.as_ref().is_some_and(|scope| {
                scope.kind == MemoryScopeKind::Hearth
                    || (scope.kind == MemoryScopeKind::Relationship
                        && scope.relationship_direction == Some(RelationshipDirection::Mutual))
            });
            if !unassigned {
                return Ok(rejected(
                    "memory.scope_forbidden",
                    "Only unassigned Memory can be assigned",
                ));
            }
            require_agent_profile(transaction, &envelope.payload.companion_agent_id)?;
            let scope = MemoryScope::companion(envelope.payload.companion_agent_id.clone());
            if record.lifecycle == "active" {
                ensure_capacity(
                    transaction,
                    &scope,
                    record
                        .current_body_utf8_bytes
                        .context("Memory has no body byte count")?,
                    record
                        .creation_origin
                        .context("Memory has no creation origin")?,
                    Some(&BTreeSet::from([record.id.clone()])),
                )?;
            }
            // The Gateway holds its existing IMMEDIATE write lock. A separate read-only
            // connection snapshots the committed pre-command state, including WAL pages.
            backup_before_assignment(&source_path)?;
            let now = Utc::now().to_rfc3339();
            let changed = transaction.execute(
                r#"
                UPDATE memory
                SET scope_kind = 'companion', companion_agent_id = ?2,
                    relationship_agent_low_id = NULL, relationship_agent_high_id = NULL,
                    relationship_direction = NULL, directed_actor_agent_id = NULL,
                    version = version + 1, updated_at = ?3
                WHERE id = ?1 AND version = ?4
                "#,
                params![
                    record.id,
                    envelope.payload.companion_agent_id,
                    now,
                    record.version
                ],
            )?;
            anyhow::ensure!(changed == 1, "Memory assignment CAS failed");
            refresh_memory_fts(transaction, &record.id)?;
            let payload = json!({
                "memoryId": record.id,
                "revisionId": record.current_revision_id,
                "version": record.version + 1,
            });
            append_memory_event(
                transaction,
                "memory.assigned",
                &record.id,
                envelope,
                payload.clone(),
            )?;
            Ok(CommandHandlerResult::applied(
                "memory_assigned",
                payload,
                Some(EntityReference {
                    entity_type: "memory".to_string(),
                    entity_id: record.id,
                }),
            ))
        })
    }

    pub fn retire(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<RetireMemoryCommand>,
    ) -> Result<CommandExecution> {
        self.execute(database, envelope, |transaction| {
            require_user(&envelope.actor)?;
            let Some(record) = load_memory_record(transaction, &envelope.payload.memory_id)? else {
                return Ok(rejected("memory.not_found", "Memory does not exist"));
            };
            if record.version != envelope.payload.expected_version {
                return Ok(version_conflict(&record));
            }
            if record.lifecycle != "active" {
                return Ok(rejected(
                    "memory.lifecycle_conflict",
                    "Only active Memory can be retired",
                ));
            }
            let now = Utc::now().to_rfc3339();
            transaction.execute(
                r#"
                UPDATE memory
                SET lifecycle_status = 'retired', retired_at = ?2,
                    version = version + 1, updated_at = ?2
                WHERE id = ?1
                "#,
                params![record.id, now],
            )?;
            refresh_memory_fts(transaction, &record.id)?;
            append_memory_event(
                transaction,
                "memory.retired",
                &record.id,
                envelope,
                json!({"memoryId": record.id, "version": record.version + 1}),
            )?;
            Ok(applied_memory_state(
                "memory_retired",
                &record.id,
                record.version + 1,
                "retired",
            ))
        })
    }

    pub fn reactivate(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ReactivateMemoryCommand>,
    ) -> Result<CommandExecution> {
        self.execute(database, envelope, |transaction| {
            require_user(&envelope.actor)?;
            let Some(record) = load_memory_record(transaction, &envelope.payload.memory_id)? else {
                return Ok(rejected("memory.not_found", "Memory does not exist"));
            };
            if record.version != envelope.payload.expected_version {
                return Ok(version_conflict(&record));
            }
            if record.lifecycle != "retired" {
                return Ok(rejected(
                    "memory.lifecycle_conflict",
                    "Only retired Memory can be reactivated",
                ));
            }
            let scope = record
                .scope
                .as_ref()
                .context("retired Memory has no Scope")?;
            let origin = record
                .creation_origin
                .context("retired Memory has no creation origin")?;
            let body_bytes = record
                .current_body_utf8_bytes
                .context("retired Memory has no current body byte count")?;
            ensure_capacity(transaction, scope, body_bytes, origin, None)?;
            let now = Utc::now().to_rfc3339();
            transaction.execute(
                r#"
                UPDATE memory
                SET lifecycle_status = 'active', retired_at = NULL,
                    version = version + 1, updated_at = ?2
                WHERE id = ?1
                "#,
                params![record.id, now],
            )?;
            refresh_memory_fts(transaction, &record.id)?;
            append_memory_event(
                transaction,
                "memory.reactivated",
                &record.id,
                envelope,
                json!({"memoryId": record.id, "version": record.version + 1}),
            )?;
            Ok(applied_memory_state(
                "memory_reactivated",
                &record.id,
                record.version + 1,
                "active",
            ))
        })
    }

    pub fn forget(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ForgetMemoryCommand>,
    ) -> Result<CommandExecution> {
        self.execute(database, envelope, |transaction| {
            require_user(&envelope.actor)?;
            let Some(record) = load_memory_record(transaction, &envelope.payload.memory_id)? else {
                return Ok(rejected("memory.not_found", "Memory does not exist"));
            };
            if record.version != envelope.payload.expected_version {
                return Ok(version_conflict(&record));
            }
            if record.lifecycle == "forgotten" {
                return Ok(rejected(
                    "memory.lifecycle_conflict",
                    "Memory is already forgotten",
                ));
            }
            let now = Utc::now().to_rfc3339();
            if record.scope.as_ref().map(|scope| scope.kind) == Some(MemoryScopeKind::Hearth) {
                let kind = record.kind.context("Hearth Memory has no Kind")?;
                let historical_bodies = {
                    let mut statement = transaction.prepare(
                        r#"
                        SELECT body FROM memory_revision
                        WHERE memory_id = ?1 AND body IS NOT NULL
                        ORDER BY created_at, id
                        "#,
                    )?;
                    statement
                        .query_map([&record.id], |row| row.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()?
                };
                for body in historical_bodies {
                    invalidate_matching_pending_hearth_adds(transaction, kind, &body, None, &now)?;
                }
            }
            transaction.execute(
                r#"
                UPDATE hearth_review_item
                SET status = 'invalidated',
                    candidate_kind = NULL, candidate_body = NULL,
                    candidate_body_utf8_bytes = NULL,
                    candidate_retrieval_keys_json = NULL,
                    pending_key_digest = NULL,
                    invalidation_reason = 'target_forgotten',
                    candidate_cleared_at = ?2, resolved_at = ?2,
                    version = version + 1
                WHERE target_memory_id = ?1 AND status = 'pending'
                "#,
                params![record.id, now],
            )?;
            transaction.execute("DELETE FROM memory_fts WHERE memory_id = ?1", [&record.id])?;
            transaction.execute(
                r#"
                DELETE FROM memory_revision_retrieval_key
                WHERE revision_id IN (
                    SELECT id FROM memory_revision WHERE memory_id = ?1
                )
                "#,
                [&record.id],
            )?;
            transaction.execute(
                r#"
                UPDATE memory_revision
                SET body = NULL, body_utf8_bytes = NULL, body_digest = NULL,
                    actor_kind = NULL, actor_id = NULL,
                    source_camp_id = NULL, source_agent_run_id = NULL,
                    source_execution_epoch = NULL,
                    created_from_hearth_review_item_id = NULL,
                    cleared_at = ?2
                WHERE memory_id = ?1
                "#,
                params![record.id, now],
            )?;
            transaction.execute(
                r#"
                UPDATE hearth_review_item
                SET candidate_kind = NULL, candidate_body = NULL,
                    candidate_body_utf8_bytes = NULL,
                    candidate_retrieval_keys_json = NULL,
                    pending_key_digest = NULL,
                    candidate_cleared_at = COALESCE(candidate_cleared_at, ?2)
                WHERE accepted_memory_id = ?1
                "#,
                params![record.id, now],
            )?;
            transaction.execute(
                r#"
                UPDATE memory
                SET scope_kind = NULL, kind = NULL, creation_origin = NULL,
                    companion_agent_id = NULL,
                    relationship_agent_low_id = NULL,
                    relationship_agent_high_id = NULL,
                    relationship_direction = NULL,
                    directed_actor_agent_id = NULL,
                    lifecycle_status = 'forgotten',
                    current_revision_id = NULL, review_after = NULL,
                    retired_at = NULL, forgotten_at = ?2,
                    version = version + 1, updated_at = ?2
                WHERE id = ?1
                "#,
                params![record.id, now],
            )?;
            append_memory_event(
                transaction,
                "memory.forgotten",
                &record.id,
                envelope,
                json!({"memoryId": record.id, "version": record.version + 1}),
            )?;
            Ok(applied_memory_state(
                "memory_forgotten",
                &record.id,
                record.version + 1,
                "forgotten",
            ))
        })
    }

    pub fn schedule_review(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ScheduleMemoryReviewCommand>,
    ) -> Result<CommandExecution> {
        let mut normalized = envelope.clone();
        match normalize_review_after(normalized.payload.review_after.as_deref()) {
            Ok(review_after) => normalized.payload.review_after = review_after,
            Err(error) => {
                return self.execute(database, envelope, |_| Err(error));
            }
        }
        self.execute(database, &normalized, |transaction| {
            require_user(&normalized.actor)?;
            let Some(record) = load_memory_record(transaction, &normalized.payload.memory_id)?
            else {
                return Ok(rejected("memory.not_found", "Memory does not exist"));
            };
            if record.version != normalized.payload.expected_version {
                return Ok(version_conflict(&record));
            }
            if record.lifecycle == "forgotten" {
                return Ok(rejected(
                    "memory.lifecycle_conflict",
                    "Forgotten Memory cannot be reviewed",
                ));
            }
            if record.review_after == normalized.payload.review_after {
                return Ok(rejected("memory.no_change", "Review schedule is unchanged"));
            }
            let now = Utc::now().to_rfc3339();
            transaction.execute(
                r#"
                UPDATE memory
                SET review_after = ?2, version = version + 1, updated_at = ?3
                WHERE id = ?1
                "#,
                params![record.id, normalized.payload.review_after, now],
            )?;
            append_memory_event(
                transaction,
                "memory.review_scheduled",
                &record.id,
                &normalized,
                json!({
                    "memoryId": record.id,
                    "reviewAfter": normalized.payload.review_after,
                    "version": record.version + 1,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "memory_review_scheduled",
                json!({
                    "memoryId": record.id,
                    "reviewAfter": normalized.payload.review_after,
                    "version": record.version + 1,
                }),
                Some(EntityReference {
                    entity_type: "memory".to_string(),
                    entity_id: record.id,
                }),
            ))
        })
    }
}

#[cfg(all(test, feature = "slow-tests"))]
// These focused storage tests stay beside the public validation helpers they exercise.
#[allow(clippy::items_after_test_module)]
mod slow_tests {
    use super::*;
    use crate::{agent_profile::configure_test_runtime, command::CommandResultStatus};

    fn user_envelope<P>(command_id: impl Into<String>, payload: P) -> CommandEnvelope<P> {
        CommandEnvelope {
            command_id: command_id.into(),
            actor: ActorRef::User {
                user_id: "local_user".to_string(),
            },
            camp_id: None,
            expected_versions: Vec::new(),
            execution_epoch: None,
            payload,
        }
    }

    fn companion_candidate(index: i64) -> CreateMemoryCommand {
        CreateMemoryCommand {
            scope: MemoryScopeKind::Companion,
            kind: MemoryKind::Agreement,
            body: format!("Durable Companion agreement number {index}."),
            retrieval_keys: vec![format!("agreement {index}")],
            companion_agent_id: Some("agent_1".to_string()),
            relationship_agent_ids: Vec::new(),
            direction: None,
            directed_actor_agent_id: None,
            review_after: None,
        }
    }

    fn sized_companion_candidate(index: usize, body_bytes: usize) -> CreateMemoryCommand {
        assert!(body_bytes >= 2);
        let prefix = format!("{index:02}");
        CreateMemoryCommand {
            scope: MemoryScopeKind::Companion,
            kind: MemoryKind::Agreement,
            body: format!("{prefix}{}", "x".repeat(body_bytes - prefix.len())),
            retrieval_keys: vec![format!("quota {index}")],
            companion_agent_id: Some("agent_1".to_string()),
            relationship_agent_ids: Vec::new(),
            direction: None,
            directed_actor_agent_id: None,
            review_after: None,
        }
    }

    #[test]
    fn retrieval_keys_are_normalized_bounded_and_not_generic() {
        assert_eq!(
            normalize_retrieval_keys(&[
                "  Status   Updates ".to_string(),
                "接口 契约".to_string(),
                "STATUS UPDATES".to_string(),
            ])
            .unwrap(),
            vec!["status updates".to_string(), "接口 契约".to_string()]
        );
        assert!(normalize_retrieval_keys(&["memory".to_string()]).is_err());
        assert!(normalize_retrieval_keys(&["bad|table".to_string()]).is_err());
        assert!(normalize_retrieval_keys(&["x".to_string()]).is_err());
        assert!(
            normalize_retrieval_keys(&[
                "first retrieval phrase".to_string(),
                "second retrieval phrase".to_string(),
                "third retrieval phrase".to_string(),
            ])
            .is_err()
        );
    }

    #[test]
    fn user_memory_has_single_effective_revision_with_actor_and_keys() {
        let directory = std::env::temp_dir().join(format!("loom-memory-v2-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1"]);
        let execution = MemoryService::default()
            .create(
                &mut database,
                &user_envelope("memory-create-v2", companion_candidate(1)),
            )
            .unwrap();
        assert_eq!(execution.result.code, "memory_created");
        let memory_id = execution.result.payload["memoryId"].as_str().unwrap();
        let memory = MemoryService::default()
            .get(&database, memory_id)
            .unwrap()
            .unwrap();
        assert_eq!(memory.creation_origin, Some(MemoryCreationOrigin::User));
        assert_eq!(memory.current_retrieval_keys, vec!["agreement 1"]);
        assert_eq!(memory.revisions.len(), 1);
        assert_eq!(
            memory.revisions[0].actor_kind,
            Some(MemoryRevisionActorKind::User)
        );
        assert_eq!(memory.revisions[0].actor_id.as_deref(), Some("local_user"));
        let fts_rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM memory_fts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fts_rows, 1);
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    // Assignment owns a new in-place transaction and file snapshot failure boundary;
    // lower-level normalization/capacity owners cannot prove rollback or provenance.
    #[test]
    fn assignment_preserves_history_and_counts_and_rolls_back_failures() {
        let directory = std::env::temp_dir().join(format!("loom-memory-assign-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        // This owner must exercise committed WAL pages, unlike ordinary fast fixtures.
        database
            .connection()
            .execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
            .unwrap();
        configure_test_runtime(&database, &["agent_1", "agent_2"]);
        let service = MemoryService::default();
        let legacy = |index| CreateMemoryCommand {
            scope: MemoryScopeKind::Hearth,
            companion_agent_id: None,
            ..companion_candidate(index)
        };
        let first = service
            .seed_legacy(&mut database, &user_envelope("legacy-active", legacy(1)))
            .unwrap();
        let id = first.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        let before = serde_json::to_value(service.get(&database, &id).unwrap().unwrap()).unwrap();
        let command = user_envelope(
            "assign-active",
            AssignMemoryCommand {
                memory_id: id.clone(),
                expected_version: 1,
                companion_agent_id: "agent_1".to_string(),
            },
        );
        let count = service.list(&database).unwrap().memories.len();
        let applied = service.assign(&mut database, &command).unwrap();
        assert_eq!(applied.result.status, CommandResultStatus::Applied);
        assert_eq!(
            applied.result.payload["revisionId"],
            before["currentRevisionId"]
        );
        assert_eq!(applied.result.payload["version"], 2);
        let after = serde_json::to_value(service.get(&database, &id).unwrap().unwrap()).unwrap();
        for field in [
            "id",
            "currentRevisionId",
            "revisions",
            "creationOrigin",
            "lifecycle",
            "currentSourceCampId",
            "createdAt",
        ] {
            assert_eq!(before[field], after[field], "{field}");
        }
        assert_eq!(service.list(&database).unwrap().memories.len(), count);
        let backups = directory.join("memory-assignment-backups");
        let paths = std::fs::read_dir(&backups)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(paths.len(), 1);
        let backup = Connection::open(&paths[0]).unwrap();
        assert_eq!(
            backup
                .query_row("SELECT scope_kind FROM memory WHERE id=?1", [&id], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap(),
            "hearth"
        );
        assert_eq!(
            backup
                .query_row("SELECT count(*) FROM memory", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            count as i64
        );
        drop(backup);
        assert!(service.assign(&mut database, &command).unwrap().replayed);
        assert_eq!(std::fs::read_dir(&backups).unwrap().count(), 1);
        let mut denied = command.clone();
        denied.command_id = "assign-agent-denied".into();
        denied.actor = ActorRef::Agent {
            agent_id: "agent_1".into(),
            source_agent_run_id: "run".into(),
        };
        denied.execution_epoch = Some(1);
        assert_eq!(
            service.assign(&mut database, &denied).unwrap().result.code,
            "memory.capability_denied"
        );
        let second = service
            .seed_legacy(&mut database, &user_envelope("legacy-retired", legacy(2)))
            .unwrap();
        let retired_id = second.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        service
            .retire(
                &mut database,
                &user_envelope(
                    "retire-legacy",
                    RetireMemoryCommand {
                        memory_id: retired_id.clone(),
                        expected_version: 1,
                    },
                ),
            )
            .unwrap();
        database.connection().execute(
            "UPDATE memory SET scope_kind='relationship',relationship_agent_low_id='agent_1',relationship_agent_high_id='agent_2',relationship_direction='mutual' WHERE id=?1",
            [&retired_id],
        ).unwrap();
        let retired = user_envelope(
            "assign-retired",
            AssignMemoryCommand {
                memory_id: retired_id.clone(),
                expected_version: 2,
                companion_agent_id: "agent_2".into(),
            },
        );
        let mut stale = retired.clone();
        stale.command_id = "assign-stale".into();
        stale.payload.expected_version = 1;
        assert_eq!(
            service.assign(&mut database, &stale).unwrap().result.status,
            CommandResultStatus::Rejected
        );
        let before_failure =
            serde_json::to_value(service.get(&database, &retired_id).unwrap()).unwrap();
        let total_before_failure = service.list(&database).unwrap().memories.len();
        // A filesystem obstruction must not consume the assignment or change any row.
        std::fs::rename(&backups, directory.join("saved-backups")).unwrap();
        std::fs::write(&backups, b"blocked").unwrap();
        assert!(service.assign(&mut database, &retired).is_err());
        assert_eq!(
            serde_json::to_value(service.get(&database, &retired_id).unwrap()).unwrap(),
            before_failure
        );
        assert_eq!(
            service.list(&database).unwrap().memories.len(),
            total_before_failure
        );
        std::fs::remove_file(&backups).unwrap();
        std::fs::rename(directory.join("saved-backups"), &backups).unwrap();
        database.connection().execute_batch("CREATE TEMP TRIGGER fail_assign BEFORE UPDATE OF scope_kind ON memory BEGIN SELECT RAISE(ABORT, 'fixture'); END;").unwrap();
        assert!(service.assign(&mut database, &retired).is_err());
        assert_eq!(
            serde_json::to_value(service.get(&database, &retired_id).unwrap()).unwrap(),
            before_failure
        );
        assert_eq!(
            service.list(&database).unwrap().memories.len(),
            total_before_failure
        );
        database
            .connection()
            .execute_batch("DROP TRIGGER fail_assign")
            .unwrap();
        assert_eq!(
            service
                .assign(&mut database, &retired)
                .unwrap()
                .result
                .status,
            CommandResultStatus::Applied
        );
        let assigned = service.get(&database, &retired_id).unwrap().unwrap();
        assert_eq!(assigned.lifecycle, "retired");
        assert_eq!(assigned.revisions.len(), 1);
        service
            .forget(
                &mut database,
                &user_envelope(
                    "forget-assigned",
                    ForgetMemoryCommand {
                        memory_id: retired_id.clone(),
                        expected_version: 3,
                    },
                ),
            )
            .unwrap();
        let mut forgotten = retired;
        forgotten.command_id = "assign-forgotten".into();
        forgotten.payload.expected_version = 4;
        assert_eq!(
            service
                .assign(&mut database, &forgotten)
                .unwrap()
                .result
                .code,
            "memory.lifecycle_conflict"
        );
        for candidate in [
            legacy(3),
            CreateMemoryCommand {
                scope: MemoryScopeKind::Relationship,
                companion_agent_id: None,
                relationship_agent_ids: vec!["agent_1".into(), "agent_2".into()],
                direction: Some(RelationshipDirection::Mutual),
                ..companion_candidate(4)
            },
        ] {
            let rejected = service
                .create(
                    &mut database,
                    &user_envelope(Uuid::new_v4().to_string(), candidate.clone()),
                )
                .unwrap();
            assert_eq!(rejected.result.code, "memory.scope_forbidden");
            let rejected = service
                .supersede(
                    &mut database,
                    &user_envelope(
                        Uuid::new_v4().to_string(),
                        SupersedeMemoriesCommand {
                            predecessors: vec![MemoryVersionRef {
                                memory_id: id.clone(),
                                expected_version: 2,
                            }],
                            successor: SupersessionSuccessor::Create { candidate },
                        },
                    ),
                )
                .unwrap();
            assert_eq!(rejected.result.code, "memory.scope_forbidden");
        }
        assert_eq!(service.list(&database).unwrap().memories.len(), count + 1);
        let capacity_source = service
            .seed_legacy(
                &mut database,
                &user_envelope("legacy-over-capacity", legacy(5)),
            )
            .unwrap();
        let capacity_id = capacity_source.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        for index in 0..8 {
            let mut candidate = sized_companion_candidate(index, MEMORY_BODY_MAX_BYTES);
            candidate.companion_agent_id = Some("agent_2".into());
            assert_eq!(
                service
                    .create(
                        &mut database,
                        &user_envelope(format!("fill-assignment-{index}"), candidate)
                    )
                    .unwrap()
                    .result
                    .status,
                CommandResultStatus::Applied
            );
        }
        let masquerade = service
            .supersede(
                &mut database,
                &user_envelope(
                    "not-assignment",
                    SupersedeMemoriesCommand {
                        predecessors: vec![MemoryVersionRef {
                            memory_id: capacity_id.clone(),
                            expected_version: 1,
                        }],
                        successor: SupersessionSuccessor::Create {
                            candidate: companion_candidate(50),
                        },
                    },
                ),
            )
            .unwrap();
        assert_eq!(masquerade.result.code, "memory.assignment_required");
        let before_capacity =
            serde_json::to_value(service.get(&database, &capacity_id).unwrap()).unwrap();
        let backup_count = std::fs::read_dir(&backups).unwrap().count();
        let over = service
            .assign(
                &mut database,
                &user_envelope(
                    "assign-over-capacity",
                    AssignMemoryCommand {
                        memory_id: capacity_id.clone(),
                        expected_version: 1,
                        companion_agent_id: "agent_2".into(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(over.result.code, "memory.capacity_exceeded");
        assert_eq!(
            serde_json::to_value(service.get(&database, &capacity_id).unwrap()).unwrap(),
            before_capacity
        );
        assert_eq!(std::fs::read_dir(&backups).unwrap().count(), backup_count);
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn companion_count_capacity_remains_32_and_rejections_are_durable() {
        let directory =
            std::env::temp_dir().join(format!("loom-memory-capacity-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1"]);
        let service = MemoryService::default();
        let mut memory_ids = Vec::new();
        for index in 0..COMPANION_MAX_COUNT {
            let created = service
                .create(
                    &mut database,
                    &user_envelope(
                        format!("memory-capacity-{index}"),
                        companion_candidate(index),
                    ),
                )
                .unwrap();
            memory_ids.push(
                created.result.payload["memoryId"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            );
        }
        let overflow_envelope = user_envelope("memory-capacity-overflow", companion_candidate(99));
        let first = service.create(&mut database, &overflow_envelope).unwrap();
        assert_eq!(first.result.status, CommandResultStatus::Rejected);
        assert_eq!(first.result.code, "memory.capacity_exceeded");
        assert!(!first.replayed);

        let replacement = service
            .supersede(
                &mut database,
                &user_envelope(
                    "replace-at-full-hearth-capacity",
                    SupersedeMemoriesCommand {
                        predecessors: vec![MemoryVersionRef {
                            memory_id: memory_ids[0].clone(),
                            expected_version: 1,
                        }],
                        successor: SupersessionSuccessor::Create {
                            candidate: companion_candidate(100),
                        },
                    },
                ),
            )
            .unwrap();
        assert_eq!(replacement.result.status, CommandResultStatus::Applied);
        assert_eq!(
            service
                .list(&database)
                .unwrap()
                .memories
                .iter()
                .filter(|memory| memory.lifecycle == "active")
                .count(),
            COMPANION_MAX_COUNT as usize
        );

        service
            .retire(
                &mut database,
                &user_envelope(
                    "free-hearth-capacity",
                    RetireMemoryCommand {
                        memory_id: memory_ids[1].clone(),
                        expected_version: 1,
                    },
                ),
            )
            .unwrap();
        let replay = service.create(&mut database, &overflow_envelope).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.result, first.result);
        assert!(
            service
                .list(&database)
                .unwrap()
                .memories
                .iter()
                .all(|memory| memory.current_body.as_deref()
                    != Some("Durable Companion agreement number 99."))
        );
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn companion_body_quota_checks_transaction_final_state_and_lifecycle_release() {
        let directory =
            std::env::temp_dir().join(format!("loom-memory-body-capacity-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1"]);
        let service = MemoryService::default();
        let mut memories = Vec::new();
        for index in 0..8 {
            let created = service
                .create(
                    &mut database,
                    &user_envelope(
                        format!("body-capacity-{index}"),
                        sized_companion_candidate(index, MEMORY_BODY_MAX_BYTES),
                    ),
                )
                .unwrap();
            memories.push((
                created.result.payload["memoryId"]
                    .as_str()
                    .unwrap()
                    .to_string(),
                created.result.payload["revisionId"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            ));
        }
        let capacity = service
            .list(&database)
            .unwrap()
            .capacities
            .into_iter()
            .find(|capacity| capacity.scope_key == "companion:agent_1")
            .unwrap();
        assert_eq!(capacity.active_count, 8);
        assert_eq!(capacity.active_body_bytes, COMPANION_ACTIVE_BODY_MAX_BYTES);
        assert_eq!(
            capacity.max_body_bytes,
            Some(COMPANION_ACTIVE_BODY_MAX_BYTES)
        );

        let overflow_envelope =
            user_envelope("body-capacity-overflow", sized_companion_candidate(90, 2));
        let overflow = service.create(&mut database, &overflow_envelope).unwrap();
        assert_eq!(overflow.result.status, CommandResultStatus::Rejected);
        assert_eq!(overflow.result.code, "memory.capacity_exceeded");
        assert_eq!(
            service
                .create(&mut database, &overflow_envelope)
                .unwrap()
                .result,
            overflow.result
        );

        let shrunk_body = format!("00{}", "s".repeat(MEMORY_BODY_MAX_BYTES - 3));
        let shrunk = service
            .revise(
                &mut database,
                &user_envelope(
                    "body-capacity-shrink",
                    ReviseMemoryCommand {
                        memory_id: memories[0].0.clone(),
                        expected_version: 1,
                        base_revision_id: memories[0].1.clone(),
                        body: shrunk_body,
                        retrieval_keys: vec!["quota shrink".to_string()],
                        review_after: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(shrunk.result.status, CommandResultStatus::Applied);
        let one_byte = CreateMemoryCommand {
            scope: MemoryScopeKind::Companion,
            kind: MemoryKind::Lesson,
            body: "z".to_string(),
            retrieval_keys: vec!["quota byte".to_string()],
            companion_agent_id: Some("agent_1".to_string()),
            relationship_agent_ids: Vec::new(),
            direction: None,
            directed_actor_agent_id: None,
            review_after: None,
        };
        let one_byte = service
            .create(
                &mut database,
                &user_envelope("body-capacity-exact", one_byte),
            )
            .unwrap();
        assert_eq!(one_byte.result.status, CommandResultStatus::Applied);
        let one_byte_id = one_byte.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        let one_byte_revision_id = one_byte.result.payload["revisionId"]
            .as_str()
            .unwrap()
            .to_string();

        let growth = service
            .revise(
                &mut database,
                &user_envelope(
                    "body-capacity-growth",
                    ReviseMemoryCommand {
                        memory_id: one_byte_id,
                        expected_version: 1,
                        base_revision_id: one_byte_revision_id,
                        body: "zz".to_string(),
                        retrieval_keys: vec!["quota growth".to_string()],
                        review_after: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(growth.result.status, CommandResultStatus::Rejected);
        assert_eq!(growth.result.code, "memory.capacity_exceeded");

        let retired = service
            .retire(
                &mut database,
                &user_envelope(
                    "body-capacity-retire",
                    RetireMemoryCommand {
                        memory_id: memories[1].0.clone(),
                        expected_version: 1,
                    },
                ),
            )
            .unwrap();
        assert_eq!(retired.result.status, CommandResultStatus::Applied);
        let filler = service
            .create(
                &mut database,
                &user_envelope(
                    "body-capacity-filler",
                    sized_companion_candidate(91, MEMORY_BODY_MAX_BYTES),
                ),
            )
            .unwrap();
        assert_eq!(filler.result.status, CommandResultStatus::Applied);
        let filler_id = filler.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();

        let blocked_reactivation = service
            .reactivate(
                &mut database,
                &user_envelope(
                    "body-capacity-reactivate-blocked",
                    ReactivateMemoryCommand {
                        memory_id: memories[1].0.clone(),
                        expected_version: 2,
                    },
                ),
            )
            .unwrap();
        assert_eq!(blocked_reactivation.result.code, "memory.capacity_exceeded");

        let forgotten = service
            .forget(
                &mut database,
                &user_envelope(
                    "body-capacity-forget",
                    ForgetMemoryCommand {
                        memory_id: filler_id,
                        expected_version: 1,
                    },
                ),
            )
            .unwrap();
        assert_eq!(forgotten.result.status, CommandResultStatus::Applied);
        let reactivated = service
            .reactivate(
                &mut database,
                &user_envelope(
                    "body-capacity-reactivate",
                    ReactivateMemoryCommand {
                        memory_id: memories[1].0.clone(),
                        expected_version: 2,
                    },
                ),
            )
            .unwrap();
        assert_eq!(reactivated.result.status, CommandResultStatus::Applied);

        let supersession = service
            .supersede(
                &mut database,
                &user_envelope(
                    "body-capacity-supersession-growth",
                    SupersedeMemoriesCommand {
                        predecessors: vec![MemoryVersionRef {
                            memory_id: memories[0].0.clone(),
                            expected_version: 2,
                        }],
                        successor: SupersessionSuccessor::Create {
                            candidate: sized_companion_candidate(92, MEMORY_BODY_MAX_BYTES),
                        },
                    },
                ),
            )
            .unwrap();
        assert_eq!(supersession.result.status, CommandResultStatus::Rejected);
        assert_eq!(supersession.result.code, "memory.capacity_exceeded");
        assert_eq!(
            service
                .get(&database, &memories[0].0)
                .unwrap()
                .unwrap()
                .lifecycle,
            "active"
        );

        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn companion_and_relationship_body_quotas_are_identity_scoped() {
        let directory = std::env::temp_dir().join(format!(
            "loom-memory-identity-body-capacity-{}",
            Uuid::new_v4()
        ));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1", "agent_2", "agent_3"]);
        let service = MemoryService::default();

        for index in 0..8 {
            let body = format!("c{index}{}", "c".repeat(MEMORY_BODY_MAX_BYTES - 2));
            let created = service
                .create(
                    &mut database,
                    &user_envelope(
                        format!("companion-body-{index}"),
                        CreateMemoryCommand {
                            scope: MemoryScopeKind::Companion,
                            kind: MemoryKind::Lesson,
                            body,
                            retrieval_keys: vec![format!("companion quota {index}")],
                            companion_agent_id: Some("agent_1".to_string()),
                            relationship_agent_ids: Vec::new(),
                            direction: None,
                            directed_actor_agent_id: None,
                            review_after: None,
                        },
                    ),
                )
                .unwrap();
            assert_eq!(created.result.status, CommandResultStatus::Applied);
        }
        let companion_overflow = service
            .create(
                &mut database,
                &user_envelope(
                    "companion-body-overflow",
                    CreateMemoryCommand {
                        scope: MemoryScopeKind::Companion,
                        kind: MemoryKind::Lesson,
                        body: "overflow".to_string(),
                        retrieval_keys: vec!["companion overflow".to_string()],
                        companion_agent_id: Some("agent_1".to_string()),
                        relationship_agent_ids: Vec::new(),
                        direction: None,
                        directed_actor_agent_id: None,
                        review_after: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(companion_overflow.result.code, "memory.capacity_exceeded");
        let other_companion = service
            .create(
                &mut database,
                &user_envelope(
                    "companion-other-agent",
                    CreateMemoryCommand {
                        scope: MemoryScopeKind::Companion,
                        kind: MemoryKind::Lesson,
                        body: "Agent two has an independent body quota.".to_string(),
                        retrieval_keys: vec!["independent quota".to_string()],
                        companion_agent_id: Some("agent_2".to_string()),
                        relationship_agent_ids: Vec::new(),
                        direction: None,
                        directed_actor_agent_id: None,
                        review_after: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(other_companion.result.status, CommandResultStatus::Applied);

        for index in 0..6 {
            let body = format!("r{index}{}", "r".repeat(MEMORY_BODY_MAX_BYTES - 2));
            let created = service
                .create(
                    &mut database,
                    &user_envelope(
                        format!("relationship-body-{index}"),
                        CreateMemoryCommand {
                            scope: MemoryScopeKind::Relationship,
                            kind: MemoryKind::Agreement,
                            body,
                            retrieval_keys: vec![format!("pair quota {index}")],
                            companion_agent_id: None,
                            relationship_agent_ids: vec![
                                "agent_1".to_string(),
                                "agent_2".to_string(),
                            ],
                            direction: Some(RelationshipDirection::Directed),
                            directed_actor_agent_id: Some("agent_1".to_string()),
                            review_after: None,
                        },
                    ),
                )
                .unwrap();
            assert_eq!(created.result.status, CommandResultStatus::Applied);
        }
        let relationship_overflow = service
            .create(
                &mut database,
                &user_envelope(
                    "relationship-body-overflow",
                    CreateMemoryCommand {
                        scope: MemoryScopeKind::Relationship,
                        kind: MemoryKind::Lesson,
                        body: "overflow".to_string(),
                        retrieval_keys: vec!["pair overflow".to_string()],
                        companion_agent_id: None,
                        relationship_agent_ids: vec!["agent_1".to_string(), "agent_2".to_string()],
                        direction: Some(RelationshipDirection::Directed),
                        directed_actor_agent_id: Some("agent_1".to_string()),
                        review_after: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(
            relationship_overflow.result.code,
            "memory.capacity_exceeded"
        );
        let other_pair = service
            .create(
                &mut database,
                &user_envelope(
                    "relationship-other-pair",
                    CreateMemoryCommand {
                        scope: MemoryScopeKind::Relationship,
                        kind: MemoryKind::Lesson,
                        body: "Agent one and three have an independent pair quota.".to_string(),
                        retrieval_keys: vec!["other pair quota".to_string()],
                        companion_agent_id: None,
                        relationship_agent_ids: vec!["agent_1".to_string(), "agent_3".to_string()],
                        direction: Some(RelationshipDirection::Directed),
                        directed_actor_agent_id: Some("agent_1".to_string()),
                        review_after: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(other_pair.result.status, CommandResultStatus::Applied);

        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn created_supersession_changes_scope_and_commits_one_complete_transition() {
        let directory = std::env::temp_dir().join(format!(
            "loom-memory-supersession-atomic-{}",
            Uuid::new_v4()
        ));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1", "agent_2"]);
        let service = MemoryService::default();
        let predecessor = service
            .create(
                &mut database,
                &user_envelope(
                    "supersession-predecessor",
                    CreateMemoryCommand {
                        companion_agent_id: Some("agent_2".to_string()),
                        ..companion_candidate(1)
                    },
                ),
            )
            .unwrap();
        let predecessor_id = predecessor.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        let counts_before = database
            .connection()
            .query_row(
                r#"
                SELECT
                    (SELECT COUNT(*) FROM memory),
                    (SELECT COUNT(*) FROM memory_revision),
                    (SELECT COUNT(*) FROM memory_revision_retrieval_key),
                    (SELECT COUNT(*) FROM memory_fts),
                    (SELECT COUNT(*) FROM memory_supersession)
                "#,
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .unwrap();
        let envelope = user_envelope(
            "supersession-cross-scope",
            SupersedeMemoriesCommand {
                predecessors: vec![MemoryVersionRef {
                    memory_id: predecessor_id.clone(),
                    expected_version: 1,
                }],
                successor: SupersessionSuccessor::Create {
                    candidate: CreateMemoryCommand {
                        scope: MemoryScopeKind::Companion,
                        kind: MemoryKind::Agreement,
                        body: "This successor moves the durable agreement to Companion scope."
                            .to_string(),
                        retrieval_keys: vec!["scope successor".to_string()],
                        companion_agent_id: Some("agent_1".to_string()),
                        relationship_agent_ids: Vec::new(),
                        direction: None,
                        directed_actor_agent_id: None,
                        review_after: None,
                    },
                },
            },
        );
        let applied = service.supersede(&mut database, &envelope).unwrap();
        assert_eq!(applied.result.status, CommandResultStatus::Applied);
        assert!(!applied.replayed);
        let replay = service.supersede(&mut database, &envelope).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.result, applied.result);

        let counts_after = database
            .connection()
            .query_row(
                r#"
                SELECT
                    (SELECT COUNT(*) FROM memory),
                    (SELECT COUNT(*) FROM memory_revision),
                    (SELECT COUNT(*) FROM memory_revision_retrieval_key),
                    (SELECT COUNT(*) FROM memory_fts),
                    (SELECT COUNT(*) FROM memory_supersession)
                "#,
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(counts_after.0, counts_before.0 + 1);
        assert_eq!(counts_after.1, counts_before.1 + 1);
        assert_eq!(counts_after.2, counts_before.2 + 1);
        assert_eq!(counts_after.3, counts_before.3);
        assert_eq!(counts_after.4, counts_before.4 + 1);
        let predecessor = service.get(&database, &predecessor_id).unwrap().unwrap();
        assert_eq!(predecessor.lifecycle, "retired");
        assert_eq!(predecessor.version, 2);
        let successor = service
            .get(
                &database,
                applied.result.payload["successorMemoryId"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(successor.lifecycle, "active");
        assert_eq!(successor.scope, Some(MemoryScopeKind::Companion));
        assert_eq!(
            successor.current_body.as_deref(),
            Some("This successor moves the durable agreement to Companion scope.")
        );
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejected_created_supersession_does_not_publish_before_final_capacity_check() {
        let directory = std::env::temp_dir().join(format!(
            "loom-memory-supersession-capacity-{}",
            Uuid::new_v4()
        ));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1", "agent_2"]);
        let service = MemoryService::default();
        let predecessor = service
            .create(
                &mut database,
                &user_envelope(
                    "capacity-predecessor",
                    CreateMemoryCommand {
                        companion_agent_id: Some("agent_2".to_string()),
                        ..companion_candidate(1)
                    },
                ),
            )
            .unwrap();
        let predecessor_id = predecessor.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        for index in 0..COMPANION_MAX_COUNT {
            service
                .create(
                    &mut database,
                    &user_envelope(
                        format!("full-companion-{index}"),
                        CreateMemoryCommand {
                            scope: MemoryScopeKind::Companion,
                            kind: MemoryKind::Agreement,
                            body: format!("Existing Companion capacity entry number {index}."),
                            retrieval_keys: vec![format!("companion {index}")],
                            companion_agent_id: Some("agent_1".to_string()),
                            relationship_agent_ids: Vec::new(),
                            direction: None,
                            directed_actor_agent_id: None,
                            review_after: None,
                        },
                    ),
                )
                .unwrap();
        }
        let counts_before: (i64, i64, i64, i64) = database
            .connection()
            .query_row(
                r#"
                SELECT
                    (SELECT COUNT(*) FROM memory),
                    (SELECT COUNT(*) FROM memory_revision),
                    (SELECT COUNT(*) FROM memory_fts),
                    (SELECT COUNT(*) FROM memory_supersession)
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        let envelope = user_envelope(
            "capacity-rejected-supersession",
            SupersedeMemoriesCommand {
                predecessors: vec![MemoryVersionRef {
                    memory_id: predecessor_id.clone(),
                    expected_version: 1,
                }],
                successor: SupersessionSuccessor::Create {
                    candidate: CreateMemoryCommand {
                        scope: MemoryScopeKind::Companion,
                        kind: MemoryKind::Lesson,
                        body: "Capacity rejection must not publish this successor.".to_string(),
                        retrieval_keys: vec!["capacity successor".to_string()],
                        companion_agent_id: Some("agent_1".to_string()),
                        relationship_agent_ids: Vec::new(),
                        direction: None,
                        directed_actor_agent_id: None,
                        review_after: None,
                    },
                },
            },
        );
        let rejected = service.supersede(&mut database, &envelope).unwrap();
        assert_eq!(rejected.result.status, CommandResultStatus::Rejected);
        assert_eq!(rejected.result.code, "memory.capacity_exceeded");
        let replay = service.supersede(&mut database, &envelope).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.result, rejected.result);
        let counts_after: (i64, i64, i64, i64) = database
            .connection()
            .query_row(
                r#"
                SELECT
                    (SELECT COUNT(*) FROM memory),
                    (SELECT COUNT(*) FROM memory_revision),
                    (SELECT COUNT(*) FROM memory_fts),
                    (SELECT COUNT(*) FROM memory_supersession)
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(counts_after, counts_before);
        assert_eq!(
            service
                .get(&database, &predecessor_id)
                .unwrap()
                .unwrap()
                .lifecycle,
            "active"
        );
        assert!(
            service
                .list(&database)
                .unwrap()
                .memories
                .iter()
                .all(|memory| memory.current_body.as_deref()
                    != Some("Capacity rejection must not publish this successor."))
        );
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn forget_clears_body_keys_and_search_index() {
        let directory = std::env::temp_dir().join(format!("loom-memory-forget-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        configure_test_runtime(&database, &["agent_1"]);
        let created = MemoryService::default()
            .create(
                &mut database,
                &user_envelope("memory-forget-create", companion_candidate(1)),
            )
            .unwrap();
        let memory_id = created.result.payload["memoryId"]
            .as_str()
            .unwrap()
            .to_string();
        MemoryService::default()
            .forget(
                &mut database,
                &user_envelope(
                    "memory-forget",
                    ForgetMemoryCommand {
                        memory_id: memory_id.clone(),
                        expected_version: 1,
                    },
                ),
            )
            .unwrap();
        let memory = MemoryService::default()
            .get(&database, &memory_id)
            .unwrap()
            .unwrap();
        assert_eq!(memory.lifecycle, "forgotten");
        assert!(memory.current_body.is_none());
        assert!(memory.revisions[0].body.is_none());
        assert!(memory.revisions[0].retrieval_keys.is_empty());
        let fts_rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM memory_fts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fts_rows, 0);
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }
}

pub fn canonicalize_memory_body(input: &str) -> Result<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let normalized = normalized.trim().to_string();
    if normalized.is_empty() {
        return Err(rule_violation(
            "memory.invalid_input",
            "Memory body must not be empty",
        ));
    }
    if normalized.chars().any(|character| {
        let code = character as u32;
        code <= 0x1f && character != '\t' && character != '\n'
    }) {
        return Err(rule_violation(
            "memory.invalid_input",
            "Memory body contains a forbidden control character",
        ));
    }
    if normalized.len() > MEMORY_BODY_MAX_BYTES {
        return Err(rule_violation(
            "memory.invalid_input",
            format!("Memory body exceeds {MEMORY_BODY_MAX_BYTES} UTF-8 bytes"),
        ));
    }
    Ok(normalized)
}

pub fn normalize_retrieval_keys(input: &[String]) -> Result<Vec<String>> {
    if input.is_empty() || input.len() > 3 {
        return Err(rule_violation(
            "memory.invalid_input",
            "Retrieval Keys require one to three values",
        ));
    }
    let reserved = [
        "memory",
        "remember",
        "important",
        "general",
        "note",
        "thing",
        "stuff",
        "记忆",
        "重要",
        "通用",
        "其他",
    ];
    let mut normalized = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in input {
        let key = raw
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .map(|character| {
                if character.is_ascii() {
                    character.to_ascii_lowercase()
                } else {
                    character
                }
            })
            .collect::<String>();
        let bytes = key.len();
        if !(MEMORY_RETRIEVAL_KEY_MIN_BYTES..=MEMORY_RETRIEVAL_KEY_MAX_BYTES).contains(&bytes) {
            return Err(rule_violation(
                "memory.invalid_input",
                "each Retrieval Key must contain 2 to 24 UTF-8 bytes",
            ));
        }
        if key.chars().any(|character| {
            character.is_control() || character == '\n' || character == '\r' || character == '|'
        }) {
            return Err(rule_violation(
                "memory.invalid_input",
                "Retrieval Keys cannot contain controls, newlines, or |",
            ));
        }
        if reserved.contains(&key.as_str()) {
            return Err(rule_violation(
                "memory.invalid_input",
                "Retrieval Key is too generic",
            ));
        }
        if seen.insert(key.clone()) {
            normalized.push(key);
        }
    }
    if normalized.is_empty() || normalized.len() > 3 {
        return Err(rule_violation(
            "memory.invalid_input",
            "Retrieval Keys require one to three unique values",
        ));
    }
    let total_bytes = normalized.iter().map(String::len).sum::<usize>();
    if total_bytes > MEMORY_RETRIEVAL_KEYS_TOTAL_MAX_BYTES {
        return Err(rule_violation(
            "memory.invalid_input",
            format!(
                "Retrieval Keys exceed {MEMORY_RETRIEVAL_KEYS_TOTAL_MAX_BYTES} total UTF-8 bytes"
            ),
        ));
    }
    Ok(normalized)
}

/// Deterministic discovery keys. Never split a UTF-8 character or join across punctuation.
pub fn derive_retrieval_keys_from_body(body: &str) -> Vec<String> {
    let mut keys = Vec::<String>::new();
    let mut chars = body.chars().peekable();
    let han = |ch: char| {
        matches!(ch as u32,
        0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af)
    };
    while let Some(ch) = chars.next() {
        let mut term = String::from(ch);
        if ch.is_ascii_alphanumeric() {
            while let Some(&next) = chars.peek().filter(|c| c.is_ascii_alphanumeric()) {
                term.push(next);
                chars.next();
            }
            term.make_ascii_lowercase();
        } else if han(ch) {
            for _ in 1..6 {
                let Some(&next) = chars.peek().filter(|&&c| han(c)) else {
                    break;
                };
                term.push(next);
                chars.next();
            }
            if term.chars().count() < 2 {
                continue;
            }
        } else {
            continue;
        }
        if matches!(
            term.as_str(),
            "user" | "lesson" | "preference" | "agreement" | "the" | "and" | "that" | "prefer"
        ) || normalize_retrieval_keys(std::slice::from_ref(&term)).is_err()
            || keys.contains(&term)
            || keys.iter().map(String::len).sum::<usize>() + term.len()
                > MEMORY_RETRIEVAL_KEYS_TOTAL_MAX_BYTES
        {
            continue;
        }
        keys.push(term);
        if keys.len() == 3 {
            break;
        }
    }
    if keys.is_empty() {
        keys.push("记录".to_owned())
    }
    keys
}

fn keys_for_body(body: &str, keys: &[String]) -> Result<Vec<String>> {
    if keys.is_empty() {
        Ok(derive_retrieval_keys_from_body(body))
    } else {
        normalize_retrieval_keys(keys)
    }
}

#[cfg(test)]
mod companion_key_tests {
    use super::*;

    #[test]
    fn derived_keys_always_pass_the_strict_normalizer() {
        for body in [
            "",
            "x。",
            "memory USER important note preference agreement lesson",
            "处理中英文混合标签。use SIMPLE defaults。",
            "abc_注意 xyz！xyz XYZ",
            "abcdefghijklmnopqrstuvwxyz",
            "𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋",
            "abcdefghijklmnopqrstuvwx abcdefghijklmnopqrstuvwz 中文",
        ] {
            let keys = derive_retrieval_keys_from_body(body);
            assert_eq!(normalize_retrieval_keys(&keys).unwrap(), keys);
        }
        assert_eq!(
            derive_retrieval_keys_from_body("User, memory; lesson!"),
            vec!["记录"]
        );
        assert_eq!(
            derive_retrieval_keys_from_body("标签 Rust，测试。"),
            vec!["标签", "rust", "测试"]
        );
        let mut command: CreateMemoryCommand = serde_json::from_value(json!({
            "scope":"companion","kind":"lesson","companionAgentId":"agent_1","body":"主题 CSS"
        }))
        .unwrap();
        normalize_create_command(&mut command).unwrap();
        assert_eq!(command.retrieval_keys, vec!["主题", "css"]);
        command.retrieval_keys = vec!["bad|key".to_owned()];
        assert!(normalize_create_command(&mut command).is_err());
    }

    #[test]
    fn a6_f01_3() {
        for body in [
            "",
            "便签 便签 便签",
            "memory USER important note preference agreement lesson",
            "处理中英文混合标签。use SIMPLE defaults。",
            "abc_注意 xyz！xyz XYZ",
            "abcdefghijklmnopqrstuvwxyz",
            "𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋",
            "abcdefghijklmnopqrstuvwx abcdefghijklmnopqrstuvwz 中文",
        ] {
            let keys = derive_retrieval_keys_from_body(body);
            assert_eq!(normalize_retrieval_keys(&keys).unwrap(), keys);
        }
        assert_eq!(
            derive_retrieval_keys_from_body("User, memory; lesson!"),
            vec!["记录"]
        );
        assert_eq!(
            derive_retrieval_keys_from_body("标签 Rust，测试。"),
            vec!["标签", "rust", "测试"]
        );
        let mut command: CreateMemoryCommand = serde_json::from_value(json!({
            "scope":"companion","kind":"lesson","companionAgentId":"agent_1","body":"主题 CSS"
        }))
        .unwrap();
        normalize_create_command(&mut command).unwrap();
        assert_eq!(command.retrieval_keys, vec!["主题", "css"]);
        command.retrieval_keys = vec!["bad|key".to_owned()];
        assert!(normalize_create_command(&mut command).is_err());
    }

    #[test]
    fn a6_f01_1() {
        for body in [
            "",
            "猫",
            "memory USER important note preference agreement lesson",
            "处理中英文混合标签。use SIMPLE defaults。",
            "abc_注意 xyz！xyz XYZ",
            "abcdefghijklmnopqrstuvwxyz",
            "𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋",
            "abcdefghijklmnopqrstuvwx abcdefghijklmnopqrstuvwz 中文",
        ] {
            let keys = derive_retrieval_keys_from_body(body);
            assert_eq!(normalize_retrieval_keys(&keys).unwrap(), keys);
        }
        assert_eq!(
            derive_retrieval_keys_from_body("User, memory; lesson!"),
            vec!["记录"]
        );
        assert_eq!(
            derive_retrieval_keys_from_body("标签 Rust，测试。"),
            vec!["标签", "rust", "测试"]
        );
        let mut command: CreateMemoryCommand = serde_json::from_value(json!({
            "scope":"companion","kind":"lesson","companionAgentId":"agent_1","body":"主题 CSS"
        }))
        .unwrap();
        normalize_create_command(&mut command).unwrap();
        assert_eq!(command.retrieval_keys, vec!["主题", "css"]);
        command.retrieval_keys = vec!["bad|key".to_owned()];
        assert!(normalize_create_command(&mut command).is_err());
    }

    #[test]
    fn a6_f01_2() {
        for body in [
            "",
            "提醒我开窗。 Rust RUST 🪴",
            "memory USER important note preference agreement lesson",
            "处理中英文混合标签。use SIMPLE defaults。",
            "abc_注意 xyz！xyz XYZ",
            "abcdefghijklmnopqrstuvwxyz",
            "𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋",
            "abcdefghijklmnopqrstuvwx abcdefghijklmnopqrstuvwz 中文",
        ] {
            let keys = derive_retrieval_keys_from_body(body);
            assert_eq!(normalize_retrieval_keys(&keys).unwrap(), keys);
        }
        assert_eq!(
            derive_retrieval_keys_from_body("User, memory; lesson!"),
            vec!["记录"]
        );
        assert_eq!(
            derive_retrieval_keys_from_body("标签 Rust，测试。"),
            vec!["标签", "rust", "测试"]
        );
        let mut command: CreateMemoryCommand = serde_json::from_value(json!({
            "scope":"companion","kind":"lesson","companionAgentId":"agent_1","body":"主题 CSS"
        }))
        .unwrap();
        normalize_create_command(&mut command).unwrap();
        assert_eq!(command.retrieval_keys, vec!["主题", "css"]);
        command.retrieval_keys = vec!["bad|key".to_owned()];
        assert!(normalize_create_command(&mut command).is_err());
    }

    #[test]
    fn a6_f01_0() {
        for body in [
            "",
            "。",
            "memory USER important note preference agreement lesson",
            "处理中英文混合标签。use SIMPLE defaults。",
            "abc_注意 xyz！xyz XYZ",
            "abcdefghijklmnopqrstuvwxyz",
            "𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋",
            "abcdefghijklmnopqrstuvwx abcdefghijklmnopqrstuvwz 中文",
        ] {
            let keys = derive_retrieval_keys_from_body(body);
            assert_eq!(normalize_retrieval_keys(&keys).unwrap(), keys);
        }
        assert_eq!(
            derive_retrieval_keys_from_body("User, memory; lesson!"),
            vec!["记录"]
        );
        assert_eq!(
            derive_retrieval_keys_from_body("标签 Rust，测试。"),
            vec!["标签", "rust", "测试"]
        );
        let mut command: CreateMemoryCommand = serde_json::from_value(json!({
            "scope":"companion","kind":"lesson","companionAgentId":"agent_1","body":"主题 CSS"
        }))
        .unwrap();
        normalize_create_command(&mut command).unwrap();
        assert_eq!(command.retrieval_keys, vec!["主题", "css"]);
        command.retrieval_keys = vec!["bad|key".to_owned()];
        assert!(normalize_create_command(&mut command).is_err());
    }
}

fn normalize_create_command(command: &mut CreateMemoryCommand) -> Result<()> {
    command.body = canonicalize_memory_body(&command.body)?;
    command.retrieval_keys = keys_for_body(&command.body, &command.retrieval_keys)?;
    command.review_after = normalize_review_after(command.review_after.as_deref())?;
    command.relationship_agent_ids.sort();
    command.relationship_agent_ids.dedup();
    Ok(())
}

fn normalize_review_after(value: Option<&str>) -> Result<Option<String>> {
    value
        .map(|value| {
            chrono::DateTime::parse_from_rfc3339(value)
                .map_err(|_| rule_violation("memory.invalid_input", "reviewAfter must be RFC 3339"))
                .map(|date| date.to_utc().to_rfc3339())
        })
        .transpose()
}

fn default_review_after(kind: MemoryKind) -> Option<String> {
    (kind == MemoryKind::Lesson).then(|| (Utc::now() + Duration::days(90)).to_rfc3339())
}

fn candidate_from_create(
    transaction: &Transaction<'_>,
    command: &CreateMemoryCommand,
) -> Result<Candidate> {
    if command.scope == MemoryScopeKind::Hearth
        || command.direction == Some(RelationshipDirection::Mutual)
    {
        return Err(rule_violation(
            "memory.scope_forbidden",
            "Shared Memory writes are disabled; select an assistant",
        ));
    }
    let scope = match command.scope {
        MemoryScopeKind::Hearth => {
            if command.companion_agent_id.is_some()
                || !command.relationship_agent_ids.is_empty()
                || command.direction.is_some()
                || command.directed_actor_agent_id.is_some()
            {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Hearth Memory has no Agent target fields",
                ));
            }
            MemoryScope::hearth()
        }
        MemoryScopeKind::Companion => {
            if !command.relationship_agent_ids.is_empty()
                || command.direction.is_some()
                || command.directed_actor_agent_id.is_some()
            {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Companion Memory cannot have Relationship fields",
                ));
            }
            let agent = command.companion_agent_id.clone().ok_or_else(|| {
                rule_violation(
                    "memory.invalid_input",
                    "Companion Memory requires companionAgentId",
                )
            })?;
            require_agent_profile(transaction, &agent)?;
            MemoryScope::companion(agent)
        }
        MemoryScopeKind::Relationship => {
            if command.companion_agent_id.is_some() || command.relationship_agent_ids.len() != 2 {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Relationship Memory requires exactly two Agent IDs",
                ));
            }
            let first = command.relationship_agent_ids[0].clone();
            let second = command.relationship_agent_ids[1].clone();
            require_agent_profile(transaction, &first)?;
            require_agent_profile(transaction, &second)?;
            MemoryScope::relationship(
                first,
                second,
                command.direction.ok_or_else(|| {
                    rule_violation(
                        "memory.invalid_input",
                        "Relationship Memory requires direction",
                    )
                })?,
                command.directed_actor_agent_id.clone(),
            )?
        }
    };
    validate_kind_for_scope(command.kind, &scope)?;
    Ok(Candidate {
        scope,
        kind: command.kind,
        body: command.body.clone(),
        body_bytes: command.body.len() as i64,
        retrieval_keys: command.retrieval_keys.clone(),
        review_after: command
            .review_after
            .clone()
            .or_else(|| default_review_after(command.kind)),
    })
}

fn validate_kind_for_scope(kind: MemoryKind, scope: &MemoryScope) -> Result<()> {
    if scope.kind == MemoryScopeKind::Relationship && kind == MemoryKind::Preference {
        return Err(rule_violation(
            "memory.invalid_input",
            "Relationship allows only agreement or lesson",
        ));
    }
    Ok(())
}

fn validate_candidate(transaction: &Transaction<'_>, candidate: &Candidate) -> Result<()> {
    if memory_secret::contains_secret(&candidate.body) {
        return Err(rule_violation(
            "memory.secret_rejected",
            "Credential-like secrets cannot be stored",
        ));
    }
    if active_exact_memory_exists(transaction, candidate)? {
        return Err(rule_violation(
            "memory.duplicate",
            "An identical active Memory already exists",
        ));
    }
    Ok(())
}

fn backup_before_assignment(source: &std::path::Path) -> Result<()> {
    use crate::platform::private_storage::{create_private_new_file, prepare_private_directory};
    let directory = source
        .parent()
        .context("Core data directory is unavailable")?
        .join("memory-assignment-backups");
    prepare_private_directory(&directory)?;
    let destination = directory.join(format!("{}.sqlite3", Uuid::new_v4()));
    drop(create_private_new_file(&destination)?);
    let result = (|| -> Result<()> {
        let source_connection = Connection::open_with_flags(
            source,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
                | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        let mut destination_connection = Connection::open_with_flags(
            &destination,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
                | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        let backup =
            rusqlite::backup::Backup::new(&source_connection, &mut destination_connection)?;
        // The application already owns the writer; fail rather than retrying an
        // incomplete snapshot or copying the live main/WAL files separately.
        anyhow::ensure!(
            matches!(backup.step(-1)?, rusqlite::backup::StepResult::Done),
            "Memory assignment snapshot is incomplete"
        );
        drop(backup);
        let integrity: String =
            destination_connection.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        anyhow::ensure!(
            integrity == "ok",
            "Memory assignment snapshot failed integrity check"
        );
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&destination)?
            .sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&destination);
    }
    result.context("Memory assignment backup failed; Memory was not updated")
}

fn require_agent_profile(transaction: &Transaction<'_>, agent_id: &str) -> Result<()> {
    let exists: i64 = transaction.query_row(
        "SELECT COUNT(*) FROM agent_profile WHERE id = ?1",
        [agent_id],
        |row| row.get(0),
    )?;
    if exists != 1 {
        return Err(rule_violation(
            "memory.invalid_input",
            "AgentProfile does not exist",
        ));
    }
    Ok(())
}

fn user_revision_actor(actor: &ActorRef) -> Result<RevisionActor> {
    let ActorRef::User { user_id } = actor else {
        return Err(rule_violation(
            "memory.capability_denied",
            "only the user can perform this mutation",
        ));
    };
    Ok(RevisionActor {
        kind: MemoryRevisionActorKind::User,
        actor_id: user_id.clone(),
        source_camp_id: None,
        source_agent_run_id: None,
        source_execution_epoch: None,
    })
}

fn require_user(actor: &ActorRef) -> Result<&str> {
    let ActorRef::User { user_id } = actor else {
        return Err(rule_violation(
            "memory.capability_denied",
            "only the user can govern Memory",
        ));
    };
    Ok(user_id)
}

fn insert_memory(
    transaction: &Transaction<'_>,
    candidate: &Candidate,
    origin: MemoryCreationOrigin,
    actor: &RevisionActor,
    hearth_review_item_id: Option<&str>,
    now: &str,
) -> Result<(String, String)> {
    let memory_id = Uuid::new_v4().to_string();
    let revision_id = Uuid::new_v4().to_string();
    insert_revision(
        transaction,
        NewRevision {
            id: &revision_id,
            memory_id: &memory_id,
            body: &candidate.body,
            retrieval_keys: &candidate.retrieval_keys,
            actor,
            created_from_hearth_review_item_id: hearth_review_item_id,
            created_at: now,
        },
    )?;
    transaction.execute(
        r#"
        INSERT INTO memory(
            id, scope_kind, kind, creation_origin,
            companion_agent_id,
            relationship_agent_low_id, relationship_agent_high_id,
            relationship_direction, directed_actor_agent_id,
            lifecycle_status, current_revision_id, review_after,
            version, created_at, updated_at
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
            'active', ?10, ?11, 1, ?12, ?12
        )
        "#,
        params![
            memory_id,
            candidate.scope.kind.as_str(),
            candidate.kind.as_str(),
            origin.as_str(),
            candidate.scope.companion_agent_id,
            candidate.scope.relationship_agent_low_id,
            candidate.scope.relationship_agent_high_id,
            candidate
                .scope
                .relationship_direction
                .map(RelationshipDirection::as_str),
            candidate.scope.directed_actor_agent_id,
            revision_id,
            candidate.review_after,
            now,
        ],
    )?;
    refresh_memory_fts(transaction, &memory_id)?;
    Ok((memory_id, revision_id))
}

struct NewRevision<'a> {
    id: &'a str,
    memory_id: &'a str,
    body: &'a str,
    retrieval_keys: &'a [String],
    actor: &'a RevisionActor,
    created_from_hearth_review_item_id: Option<&'a str>,
    created_at: &'a str,
}

fn insert_revision(transaction: &Transaction<'_>, revision: NewRevision<'_>) -> Result<()> {
    transaction.execute(
        r#"
        INSERT INTO memory_revision(
            id, memory_id, body, body_utf8_bytes, body_digest,
            actor_kind, actor_id, source_camp_id, source_agent_run_id,
            source_execution_epoch, created_from_hearth_review_item_id, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
        "#,
        params![
            revision.id,
            revision.memory_id,
            revision.body,
            revision.body.len() as i64,
            sha256(revision.body.as_bytes()),
            match revision.actor.kind {
                MemoryRevisionActorKind::User => "user",
                MemoryRevisionActorKind::Agent => "agent",
            },
            revision.actor.actor_id,
            revision.actor.source_camp_id,
            revision.actor.source_agent_run_id,
            revision.actor.source_execution_epoch,
            revision.created_from_hearth_review_item_id,
            revision.created_at,
        ],
    )?;
    for (position, key) in revision.retrieval_keys.iter().enumerate() {
        transaction.execute(
            r#"
            INSERT INTO memory_revision_retrieval_key(
                revision_id, position, normalized_key
            ) VALUES (?1, ?2, ?3)
            "#,
            params![revision.id, position as i64, key],
        )?;
    }
    Ok(())
}

fn refresh_memory_fts(transaction: &Transaction<'_>, memory_id: &str) -> Result<()> {
    transaction.execute("DELETE FROM memory_fts WHERE memory_id = ?1", [memory_id])?;
    let row: Option<(String, String)> = transaction
        .query_row(
            r#"
            SELECT memory.current_revision_id, revision.body
            FROM memory
            JOIN memory_revision AS revision
              ON revision.id = memory.current_revision_id
            WHERE memory.id = ?1 AND memory.lifecycle_status = 'active'
            "#,
            [memory_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((revision_id, body)) = row {
        let keys = load_retrieval_keys(transaction, &revision_id)?;
        transaction.execute(
            r#"
            INSERT INTO memory_fts(memory_id, revision_id, retrieval_keys, body)
            VALUES (?1, ?2, ?3, ?4)
            "#,
            params![memory_id, revision_id, keys.join(" "), body],
        )?;
    }
    Ok(())
}

// Called only immediately after the full FTS clear, inside the same transaction.
// One ordered cursor (including memories without keys), one cached INSERT.
fn insert_current_fts(transaction: &Transaction<'_>) -> Result<()> {
    let mut scan = transaction.prepare(
        "SELECT m.id, r.id, r.body, k.normalized_key, k.position
         FROM memory AS m JOIN memory_revision AS r ON r.id = m.current_revision_id
         LEFT JOIN memory_revision_retrieval_key AS k ON k.revision_id = r.id
         WHERE m.lifecycle_status = 'active' ORDER BY m.id, k.position",
    )?;
    let mut insert = transaction.prepare_cached(
        "INSERT INTO memory_fts(memory_id, revision_id, retrieval_keys, body)
         VALUES (?1, ?2, ?3, ?4)",
    )?;
    let mut rows = scan.query([])?;
    let mut current: Option<(String, String, String)> = None;
    let mut keys = Vec::<String>::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if current.as_ref().is_none_or(|(prev, _, _)| *prev != id) {
            if let Some((prev, rev, body)) = current.take() {
                insert.execute(params![prev, rev, keys.join(" "), body])?;
                keys.clear();
            }
            current = Some((id, row.get(1)?, row.get(2)?));
        }
        if row.get::<_, Option<i64>>(4)?.is_some() {
            keys.push(row.get(3)?);
        }
    }
    if let Some((id, rev, body)) = current {
        insert.execute(params![id, rev, keys.join(" "), body])?;
    }
    Ok(())
}

pub fn rebuild_memory_search_index(database: &mut Database) -> Result<()> {
    let transaction = database.connection_mut().transaction()?;
    transaction.execute("DELETE FROM memory_fts", [])?;
    insert_current_fts(&transaction)?;
    transaction.execute(
        r#"
        UPDATE memory_search_state
        SET status = 'ready', index_version = index_version + 1,
            diagnostic_code = NULL, rebuilt_at = ?1
        WHERE singleton = 1
        "#,
        [Utc::now().to_rfc3339()],
    )?;
    transaction.commit()?;
    Ok(())
}

macro_rules! memory_record_select {
    ($tail:literal) => {
        concat!(
            r#"
SELECT memory.id, memory.scope_kind, memory.kind, memory.creation_origin,
       memory.companion_agent_id,
       memory.relationship_agent_low_id,
       memory.relationship_agent_high_id,
       memory.relationship_direction,
       memory.directed_actor_agent_id,
       memory.lifecycle_status, memory.current_revision_id,
       revision.body, revision.body_utf8_bytes,
       revision.source_camp_id,
       memory.review_after, memory.version,
       memory.created_at, memory.updated_at,
       memory.retired_at, memory.forgotten_at
FROM memory
LEFT JOIN memory_revision AS revision
  ON revision.id = memory.current_revision_id
"#,
            $tail
        )
    };
}

fn load_memory_record(connection: &Connection, memory_id: &str) -> Result<Option<MemoryRecord>> {
    connection
        .query_row(
            memory_record_select!(" WHERE memory.id = ?1"),
            [memory_id],
            memory_record_from_row,
        )
        .optional()
        .map_err(Into::into)
}

fn memory_record_from_row(row: &Row<'_>) -> rusqlite::Result<MemoryRecord> {
    let scope_kind = row.get::<_, Option<String>>(1)?;
    let scope = scope_kind
        .as_deref()
        .map(|value| {
            let kind = MemoryScopeKind::parse(value).map_err(anyhow_to_sqlite)?;
            let direction = row
                .get::<_, Option<String>>(7)?
                .as_deref()
                .map(RelationshipDirection::parse)
                .transpose()
                .map_err(anyhow_to_sqlite)?;
            Ok::<_, rusqlite::Error>(MemoryScope {
                kind,
                companion_agent_id: row.get(4)?,
                relationship_agent_low_id: row.get(5)?,
                relationship_agent_high_id: row.get(6)?,
                relationship_direction: direction,
                directed_actor_agent_id: row.get(8)?,
            })
        })
        .transpose()?;
    let kind = row
        .get::<_, Option<String>>(2)?
        .as_deref()
        .map(MemoryKind::parse)
        .transpose()
        .map_err(anyhow_to_sqlite)?;
    let creation_origin = row
        .get::<_, Option<String>>(3)?
        .as_deref()
        .map(MemoryCreationOrigin::parse)
        .transpose()
        .map_err(anyhow_to_sqlite)?;
    Ok(MemoryRecord {
        id: row.get(0)?,
        scope,
        kind,
        creation_origin,
        lifecycle: row.get(9)?,
        current_revision_id: row.get(10)?,
        current_body: row.get(11)?,
        current_body_utf8_bytes: row.get(12)?,
        current_source_camp_id: row.get(13)?,
        review_after: row.get(14)?,
        version: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
        retired_at: row.get(18)?,
        forgotten_at: row.get(19)?,
    })
}

const ACTIVE_MEMORY_RECORDS_SELECT: &str = r#"
        SELECT memory.id, memory.scope_kind, memory.kind, memory.creation_origin,
               memory.companion_agent_id,
               memory.relationship_agent_low_id,
               memory.relationship_agent_high_id,
               memory.relationship_direction,
               memory.directed_actor_agent_id,
               memory.lifecycle_status, memory.current_revision_id,
               revision.body, revision.body_utf8_bytes,
               revision.source_camp_id,
               memory.review_after, memory.version,
               memory.created_at, memory.updated_at,
               memory.retired_at, memory.forgotten_at
        FROM memory
        JOIN memory_revision AS revision ON revision.id = memory.current_revision_id
        WHERE memory.lifecycle_status = 'active'
        ORDER BY memory.id
        "#;

fn load_active_memory_records(connection: &Connection) -> Result<Vec<MemoryRecord>> {
    let mut statement = connection.prepare(ACTIVE_MEMORY_RECORDS_SELECT)?;
    statement
        .query_map([], memory_record_from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

// Startup used to decode every structurally active record before filtering
// by scope. Preserve those decode failures without retaining unrelated rows.
pub(crate) fn validate_entrypoint_record_shapes(connection: &Connection) -> Result<()> {
    let mut statement = connection.prepare(ACTIVE_MEMORY_RECORDS_SELECT)?;
    for record in statement.query_map([], memory_record_from_row)? {
        let _: MemoryRecord = record?;
    }
    Ok(())
}

fn directory_binding(connection: &Connection, camp_id: &str) -> Result<Option<String>> {
    Ok(connection
        .query_row(
            "SELECT project_path FROM camp
             WHERE id = ?1 AND project_binding_kind = 'directory' AND trim(project_path) <> ''",
            [camp_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// User-authored revisions have no Camp provenance and remain explicit user-global memory.
/// Agent revisions are visible in their own Thread, or in another Thread bound to the same
/// nonempty directory. A synthetic quick-chat path is not a workspace identity.
pub(crate) fn memory_source_matches_workspace(
    connection: &Connection,
    current_camp_id: &str,
    source_camp_id: Option<&str>,
) -> Result<bool> {
    let Some(source_camp_id) = source_camp_id else {
        return Ok(true);
    };
    if source_camp_id == current_camp_id {
        return Ok(true);
    }
    let Some(directory) = directory_binding(connection, current_camp_id)? else {
        return Ok(false);
    };
    Ok(directory_binding(connection, source_camp_id)?.as_ref() == Some(&directory))
}

#[cfg(test)]
mod workspace_memory_tests {
    use super::*;

    #[test]
    fn quick_chat_reuse_requires_thread_identity_not_synthetic_path() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE camp (id TEXT PRIMARY KEY, project_binding_kind TEXT, project_path TEXT);
             INSERT INTO camp VALUES ('quick-a', 'quick_chat', 'shared-path'),
                ('quick-b', 'quick_chat', 'shared-path'),
                ('directory-a', 'directory', 'shared-path'),
                ('directory-b', 'directory', 'shared-path'),
                ('directory-c', 'directory', 'other-path'),
                ('blank-a', 'directory', ''), ('blank-b', 'directory', '');
             CREATE TABLE memory (id TEXT, current_revision_id TEXT, scope_kind TEXT,
                companion_agent_id TEXT, lifecycle_status TEXT);
             CREATE TABLE memory_revision (id TEXT, body TEXT, source_camp_id TEXT);
             INSERT INTO memory VALUES
                ('quick-memory', 'quick-revision', 'companion', 'agent-1', 'active'),
                ('dir-memory', 'dir-revision', 'companion', 'agent-1', 'active'),
                ('explicit-memory', 'explicit-revision', 'companion', 'agent-1', 'active');
             INSERT INTO memory_revision VALUES
                ('quick-revision', 'Quick preference.', 'quick-a'),
                ('dir-revision', 'Directory preference.', 'directory-a'),
                ('explicit-revision', 'Explicit preference.', NULL);",
        ).unwrap();
        let tx = connection.transaction().unwrap();
        for (current, source, expected) in [
            ("quick-a", Some("quick-a"), true),
            ("quick-b", Some("quick-a"), false),
            ("directory-a", Some("quick-a"), false),
            ("quick-a", Some("directory-a"), false),
            ("directory-b", Some("directory-a"), true),
            ("directory-c", Some("directory-a"), false),
            ("blank-b", Some("blank-a"), false),
            ("quick-b", None, true),
        ] {
            assert_eq!(
                memory_source_matches_workspace(&tx, current, source).unwrap(),
                expected,
            );
        }
        for (thread, body, present) in [
            ("quick-a", "Quick preference.", true),
            ("quick-b", "Quick preference.", false),
            ("directory-b", "Quick preference.", false),
            ("directory-b", "Directory preference.", true),
            ("quick-b", "Directory preference.", false),
            ("quick-b", "Explicit preference.", true),
        ] {
            assert_eq!(
                active_companion(&tx, "agent-1", thread, body)
                    .unwrap()
                    .is_some(),
                present
            );
        }
        let digest = |thread| private_pending_digest(&tx, "agent-1", thread, "Same body.").unwrap();
        assert_eq!(digest("directory-a"), digest("directory-b"));
        assert_ne!(digest("directory-a"), digest("directory-c"));
        assert_ne!(digest("directory-a"), digest("quick-a"));
        assert_ne!(digest("quick-a"), digest("quick-b"));
        assert_ne!(digest("blank-a"), digest("blank-b"));
    }
}

/// Startup discovery needs current metadata, not every historical Memory body.
#[cfg(test)]
pub(crate) fn entrypoint_memories(connection: &Connection) -> Result<Vec<MemoryView>> {
    load_active_memory_records(connection)?
        .into_iter()
        .map(|record| {
            let keys = load_retrieval_keys(
                connection,
                record
                    .current_revision_id
                    .as_deref()
                    .context("active Memory has no current Revision")?,
            )?;
            memory_view_from_record(connection, record, Vec::new(), keys)
        })
        .collect()
}

pub(crate) fn load_retrieval_keys(
    connection: &Connection,
    revision_id: &str,
) -> Result<Vec<String>> {
    let mut statement = connection.prepare(
        r#"
        SELECT normalized_key
        FROM memory_revision_retrieval_key
        WHERE revision_id = ?1
        ORDER BY position
        "#,
    )?;
    statement
        .query_map([revision_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

fn revision_matches(
    transaction: &Transaction<'_>,
    revision_id: &str,
    body: &str,
    retrieval_keys: &[String],
) -> Result<bool> {
    let existing_body: Option<String> = transaction
        .query_row(
            "SELECT body FROM memory_revision WHERE id = ?1",
            [revision_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(existing_body.as_deref() == Some(body)
        && load_retrieval_keys(transaction, revision_id)? == retrieval_keys)
}

fn active_exact_memory_exists(
    transaction: &Transaction<'_>,
    candidate: &Candidate,
) -> Result<bool> {
    Ok(load_active_memory_records(transaction)?
        .into_iter()
        .any(|record| {
            record.kind == Some(candidate.kind)
                && record.current_body.as_deref() == Some(candidate.body.as_str())
                && record
                    .scope
                    .as_ref()
                    .is_some_and(|scope| scope.same_identity(&candidate.scope))
        }))
}

/// A source-scoped lookup must never return a locator from a different workspace.
fn active_companion(
    tx: &Connection,
    agent_id: &str,
    camp_id: &str,
    body: &str,
) -> Result<Option<(String, String)>> {
    let mut statement = tx.prepare(
        "SELECT m.id, r.id, r.source_camp_id FROM memory m
         JOIN memory_revision r ON r.id = m.current_revision_id
         WHERE m.scope_kind = 'companion' AND m.companion_agent_id = ?1
           AND m.lifecycle_status = 'active' AND r.body = ?2 ORDER BY m.id",
    )?;
    let mut rows = statement.query(params![agent_id, body])?;
    while let Some(row) = rows.next()? {
        let source: Option<String> = row.get(2)?;
        if memory_source_matches_workspace(tx, camp_id, source.as_deref())? {
            return Ok(Some((row.get(0)?, row.get(1)?)));
        }
    }
    Ok(None)
}

fn companion_candidate_for(
    agent_id: &str,
    kind: MemoryKind,
    body: String,
    keys: Vec<String>,
) -> Candidate {
    Candidate {
        scope: MemoryScope::companion(agent_id.to_owned()),
        kind,
        body_bytes: body.len() as i64,
        body,
        retrieval_keys: keys,
        review_after: default_review_after(kind),
    }
}

fn private_pending_digest(tx: &Connection, agent: &str, camp: &str, body: &str) -> Result<String> {
    let directory = directory_binding(tx, camp)?;
    let scope = match directory.as_deref() {
        Some(path) => json!({"directory": path}),
        None => json!({"thread": camp}),
    };
    canonical_json_digest(&json!({"domain":"loom.memory.companion.pending.v1",
        "agent":agent, "scope":scope, "canonicalBody":body}))
}

// Both existing cards and new inference must still have the named run, thread and assistant.
const PRIVATE_SOURCES: &str = "SELECT r.id AS run, r.execution_epoch AS epoch,
    c.agent_id AS agent, c.camp_id AS camp, r.status, r.invocation_kind, r.a2a_parent_agent_run_id,
    CASE WHEN src.project_binding_kind='directory' THEN src.project_path END AS directory
    FROM agent_run r JOIN conversation c ON c.id=r.conversation_id
    JOIN camp src ON src.id=c.camp_id AND src.deletion_operation_id IS NULL
    LEFT JOIN camp_turn t ON t.id=r.camp_turn_id
    JOIN camp_member m ON m.camp_id=c.camp_id AND m.agent_id=c.agent_id
    JOIN agent_profile a ON a.id=c.agent_id
    WHERE r.execution_epoch>=1 AND c.kind='camp_member' AND COALESCE(r.camp_id,t.camp_id)=c.camp_id
      AND m.status='active' AND m.leave_requested_at IS NULL
      AND a.profile_status='present' AND a.removed_at IS NULL";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CompanionCandidateState {
    New,
    Pending {
        review_item_id: String,
        source_camp_id: String,
        source_agent_run_id: String,
        source_execution_epoch: i64,
    },
    Effective {
        memory_id: String,
        revision_id: String,
    },
    Full,
}

pub(crate) fn companion_candidate_state(
    db: &Connection,
    agent: &str,
    camp: &str,
    body: &str,
) -> Result<CompanionCandidateState> {
    if let Some((memory_id, revision_id)) = active_companion(db, agent, camp, body)? {
        return Ok(CompanionCandidateState::Effective {
            memory_id,
            revision_id,
        });
    }
    let digest = private_pending_digest(db, agent, camp, body)?;
    let mut query = db.prepare(&format!(
        "SELECT h.id,h.source_camp_id,h.source_agent_run_id,h.source_execution_epoch,
                h.pending_key_digest=?2 AND h.candidate_body=?3
         FROM hearth_review_item h JOIN ({PRIVATE_SOURCES}) s
           ON (s.agent,s.camp,s.run,s.epoch) =
              (h.source_agent_id,h.source_camp_id,h.source_agent_run_id,h.source_execution_epoch)
         WHERE h.status='pending' AND h.requested_action='add' AND h.source_agent_id=?1
         ORDER BY h.created_at,h.id"
    ))?;
    let mut rows = query.query(params![agent, digest, body])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        count += 1;
        if row.get::<_, bool>(4)? {
            let source_camp_id: String = row.get(1)?;
            if memory_source_matches_workspace(db, camp, Some(&source_camp_id))? {
                return Ok(CompanionCandidateState::Pending {
                    review_item_id: row.get(0)?,
                    source_camp_id,
                    source_agent_run_id: row.get(2)?,
                    source_execution_epoch: row.get(3)?,
                });
            }
        }
    }
    Ok(if count >= PRIVATE_PENDING_MAX_COUNT {
        CompanionCandidateState::Full
    } else {
        CompanionCandidateState::New
    })
}

enum Proposal {
    New(String),
    Pending(String),
    Effective(String, String),
    Full,
}

fn private_proposal(
    tx: &Transaction<'_>,
    actor: &RevisionActor,
    candidate: &Candidate,
) -> Result<Proposal> {
    let agent = &actor.actor_id;
    let camp = actor
        .source_camp_id
        .as_deref()
        .context("missing source Thread")?;
    let run = actor
        .source_agent_run_id
        .as_deref()
        .context("missing source Run")?;
    match companion_candidate_state(tx, agent, camp, &candidate.body)? {
        CompanionCandidateState::Effective {
            memory_id,
            revision_id,
        } => {
            return Ok(Proposal::Effective(memory_id, revision_id));
        }
        CompanionCandidateState::Pending { review_item_id, .. } => {
            return Ok(Proposal::Pending(review_item_id));
        }
        CompanionCandidateState::Full => return Ok(Proposal::Full),
        CompanionCandidateState::New => {}
    }
    let digest = private_pending_digest(tx, agent, camp, &candidate.body)?;
    enforce_agent_mutation_quota(tx, run)?;
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO hearth_review_item(id,requested_action,status,candidate_kind,candidate_body,
            candidate_body_utf8_bytes,candidate_retrieval_keys_json,pending_key_digest,source_agent_id,
            source_camp_id,source_agent_run_id,source_execution_epoch,version,created_at)
         VALUES (?1,'add','pending',?2,?3,?4,?5,?6,?7,?8,?9,?10,1,?11)",
        params![id,candidate.kind.as_str(),candidate.body,candidate.body_bytes,
            serde_json::to_string(&candidate.retrieval_keys)?,digest,agent,camp,run,
            actor.source_execution_epoch,Utc::now().to_rfc3339()]
    )?;
    append_domain_event(
        tx,
        "memory.hearth_review_created",
        Some(camp),
        Some(("hearth_review_item", &id)),
        &ActorRef::Agent {
            agent_id: agent.clone(),
            source_agent_run_id: run.to_owned(),
        },
        actor.source_execution_epoch,
        &json!({"reviewItemId":id,"requestedAction":"add"}),
    )?;
    Ok(Proposal::New(id))
}

fn clear_matching_private_pending(
    tx: &Transaction<'_>,
    agent: &str,
    camp: &str,
    body: &str,
    now: &str,
) -> Result<()> {
    let digest = private_pending_digest(tx, agent, camp, body)?;
    tx.execute(
        &format!("UPDATE hearth_review_item SET status='invalidated',candidate_kind=NULL,candidate_body=NULL,
            candidate_body_utf8_bytes=NULL,candidate_retrieval_keys_json=NULL,pending_key_digest=NULL,
            invalidation_reason='exact_candidate_published',candidate_cleared_at=?3,resolved_at=?3,version=version+1
         WHERE status='pending' AND requested_action='add' AND source_agent_id=?1
           AND pending_key_digest=?2 AND candidate_body=?6
           AND EXISTS (SELECT 1 FROM ({PRIVATE_SOURCES}) s
               WHERE (s.agent,s.camp,s.run,s.epoch) =
                 (source_agent_id,source_camp_id,source_agent_run_id,source_execution_epoch)
                 AND (s.camp=?4 OR s.directory=?5))"),
        params![agent, digest, now, camp, directory_binding(tx, camp)?, body],
    )?;
    Ok(())
}

fn private_source_matches(
    tx: &Connection,
    agent: &str,
    camp: &str,
    run: &str,
    epoch: i64,
    finished_only: bool,
) -> Result<bool> {
    Ok(tx.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM ({PRIVATE_SOURCES}) s
            WHERE (s.run,s.epoch,s.agent,s.camp)=(?1,?2,?3,?4)
              AND (?5=0 OR (s.status='succeeded' AND s.invocation_kind IN ('direct','batch')
                            AND s.a2a_parent_agent_run_id IS NULL)))"
        ),
        params![run, epoch, agent, camp, finished_only],
        |r| r.get(0),
    )?)
}

fn source_revision_actor(agent: &str, camp: &str, run: &str, epoch: i64) -> RevisionActor {
    RevisionActor {
        kind: MemoryRevisionActorKind::Agent,
        actor_id: agent.to_owned(),
        source_camp_id: Some(camp.to_owned()),
        source_agent_run_id: Some(run.to_owned()),
        source_execution_epoch: Some(epoch),
    }
}

fn write_effective(id: String, revision: String) -> CommandHandlerResult {
    CommandHandlerResult::applied(
        "memory_write_applied",
        json!({
            "outcome":"effective","memoryId":id,"revisionId":revision
        }),
        Some(EntityReference {
            entity_type: "memory".to_owned(),
            entity_id: id,
        }),
    )
}

fn hearth_add_digest(kind: MemoryKind, body: &str) -> Result<String> {
    canonical_json_digest(&json!({
        "domain": "loom.memory.hearth-review.v1",
        "action": "add",
        "scope": "hearth",
        "kind": kind,
        "canonicalBody": body,
    }))
}

#[cfg(all(test, feature = "extended-tests"))]
fn hearth_revise_digest(
    target_memory_id: &str,
    base_revision_id: &str,
    body: &str,
    retrieval_keys: &[String],
) -> Result<String> {
    canonical_json_digest(&json!({
        "domain": "loom.memory.hearth-review.v1",
        "action": "revise",
        "targetMemoryId": target_memory_id,
        "baseRevisionId": base_revision_id,
        "canonicalBody": body,
        "normalizedRetrievalKeys": retrieval_keys,
    }))
}

fn invalidate_matching_pending_hearth_adds(
    transaction: &Transaction<'_>,
    kind: MemoryKind,
    body: &str,
    except_review_item_id: Option<&str>,
    now: &str,
) -> Result<usize> {
    let digest = hearth_add_digest(kind, body)?;
    Ok(transaction.execute(
        r#"
        UPDATE hearth_review_item
        SET status = 'invalidated',
            candidate_kind = NULL, candidate_body = NULL,
            candidate_body_utf8_bytes = NULL,
            candidate_retrieval_keys_json = NULL,
            pending_key_digest = NULL,
            invalidation_reason = 'exact_candidate_published',
            candidate_cleared_at = ?3, resolved_at = ?3,
            version = version + 1
        WHERE status = 'pending'
          AND requested_action = 'add'
          AND pending_key_digest = ?1
          AND (?2 IS NULL OR id <> ?2)
        "#,
        params![digest, except_review_item_id, now],
    )?)
}

fn ensure_capacity(
    transaction: &Transaction<'_>,
    candidate_scope: &MemoryScope,
    candidate_body_bytes: i64,
    origin: MemoryCreationOrigin,
    exclude_memory_ids: Option<&BTreeSet<String>>,
) -> Result<()> {
    if !(1..=MEMORY_BODY_MAX_BYTES as i64).contains(&candidate_body_bytes) {
        return Err(rule_violation(
            "memory.invalid_input",
            "Memory body byte count is outside the legal range",
        ));
    }
    let records = load_active_memory_records(transaction)?
        .into_iter()
        .filter(|record| {
            !exclude_memory_ids.is_some_and(|excluded| excluded.contains(record.id.as_str()))
        })
        .collect::<Vec<_>>();
    let pair_count = |agent_only: bool| -> i64 {
        records
            .iter()
            .filter(|record| {
                (!agent_only || record.creation_origin == Some(MemoryCreationOrigin::Agent))
                    && record.scope.as_ref().is_some_and(|scope| {
                        scope.kind == MemoryScopeKind::Relationship
                            && scope.relationship_agent_low_id
                                == candidate_scope.relationship_agent_low_id
                            && scope.relationship_agent_high_id
                                == candidate_scope.relationship_agent_high_id
                    })
            })
            .count() as i64
    };
    let applicable_count = |agent_id: &str, agent_only: bool| -> i64 {
        records
            .iter()
            .filter(|record| {
                (!agent_only || record.creation_origin == Some(MemoryCreationOrigin::Agent))
                    && record.scope.as_ref().is_some_and(|scope| {
                        scope.kind == MemoryScopeKind::Relationship
                            && scope.contains_agent(agent_id)
                            && (scope.relationship_direction == Some(RelationshipDirection::Mutual)
                                || scope.directed_actor_agent_id.as_deref() == Some(agent_id))
                    })
            })
            .count() as i64
    };
    match candidate_scope.kind {
        MemoryScopeKind::Hearth => {
            let matching = records
                .iter()
                .filter(|record| {
                    record.scope.as_ref().map(|scope| scope.kind) == Some(MemoryScopeKind::Hearth)
                })
                .collect::<Vec<_>>();
            let count = matching.len() as i64;
            if count >= HEARTH_MAX_COUNT {
                return Err(rule_violation(
                    "memory.capacity_exceeded",
                    format!("Hearth already has {count}/{HEARTH_MAX_COUNT} active Memories"),
                ));
            }
            if origin == MemoryCreationOrigin::Agent {
                return Err(rule_violation(
                    "memory.scope_forbidden",
                    "Agent cannot directly create Hearth Memory",
                ));
            }
            ensure_body_capacity(
                matching.into_iter(),
                candidate_body_bytes,
                HEARTH_ACTIVE_BODY_MAX_BYTES,
                "Hearth",
            )?;
        }
        MemoryScopeKind::Companion => {
            let agent = candidate_scope
                .companion_agent_id
                .as_deref()
                .context("Companion Scope has no Agent")?;
            let matching = records
                .iter()
                .filter(|record| {
                    record.scope.as_ref().is_some_and(|scope| {
                        scope.kind == MemoryScopeKind::Companion
                            && scope.companion_agent_id.as_deref() == Some(agent)
                    })
                })
                .collect::<Vec<_>>();
            let count = matching.len() as i64;
            if count >= COMPANION_MAX_COUNT {
                return Err(rule_violation(
                    "memory.capacity_exceeded",
                    format!("Companion already has {count}/{COMPANION_MAX_COUNT} active Memories"),
                ));
            }
            if origin == MemoryCreationOrigin::Agent {
                let agent_count = records
                    .iter()
                    .filter(|record| {
                        record.creation_origin == Some(MemoryCreationOrigin::Agent)
                            && record.scope.as_ref().is_some_and(|scope| {
                                scope.kind == MemoryScopeKind::Companion
                                    && scope.companion_agent_id.as_deref() == Some(agent)
                            })
                    })
                    .count() as i64;
                if agent_count >= AGENT_COMPANION_MAX_COUNT {
                    return Err(rule_violation(
                        "memory.agent_origin_capacity_exceeded",
                        format!(
                            "Companion already has {agent_count}/{AGENT_COMPANION_MAX_COUNT} Agent-origin Memories"
                        ),
                    ));
                }
            }
            ensure_body_capacity(
                matching.into_iter(),
                candidate_body_bytes,
                COMPANION_ACTIVE_BODY_MAX_BYTES,
                "Companion",
            )?;
        }
        MemoryScopeKind::Relationship => {
            let pair = pair_count(false);
            if pair >= RELATIONSHIP_PAIR_MAX_COUNT {
                return Err(rule_violation(
                    "memory.capacity_exceeded",
                    format!(
                        "Relationship pair already has {pair}/{RELATIONSHIP_PAIR_MAX_COUNT} active Memories"
                    ),
                ));
            }
            let applicable_agents = match candidate_scope.relationship_direction {
                Some(RelationshipDirection::Mutual) => vec![
                    candidate_scope
                        .relationship_agent_low_id
                        .as_deref()
                        .context("Relationship has no low Agent")?,
                    candidate_scope
                        .relationship_agent_high_id
                        .as_deref()
                        .context("Relationship has no high Agent")?,
                ],
                Some(RelationshipDirection::Directed) => vec![
                    candidate_scope
                        .directed_actor_agent_id
                        .as_deref()
                        .context("Directed Relationship has no actor")?,
                ],
                None => {
                    return Err(rule_violation(
                        "memory.invalid_input",
                        "Relationship has no direction",
                    ));
                }
            };
            for agent in applicable_agents {
                let applicable = applicable_count(agent, false);
                if applicable >= RELATIONSHIP_APPLICABLE_MAX_COUNT {
                    return Err(rule_violation(
                        "memory.capacity_exceeded",
                        format!(
                            "Agent already has {applicable}/{RELATIONSHIP_APPLICABLE_MAX_COUNT} applicable Relationship Memories"
                        ),
                    ));
                }
                if origin == MemoryCreationOrigin::Agent {
                    let agent_applicable = applicable_count(agent, true);
                    if agent_applicable >= AGENT_RELATIONSHIP_APPLICABLE_MAX_COUNT {
                        return Err(rule_violation(
                            "memory.agent_origin_capacity_exceeded",
                            format!(
                                "Agent already has {agent_applicable}/{AGENT_RELATIONSHIP_APPLICABLE_MAX_COUNT} applicable Agent-origin Relationship Memories"
                            ),
                        ));
                    }
                }
            }
            if origin == MemoryCreationOrigin::Agent {
                let agent_pair = pair_count(true);
                if agent_pair >= AGENT_RELATIONSHIP_PAIR_MAX_COUNT {
                    return Err(rule_violation(
                        "memory.agent_origin_capacity_exceeded",
                        format!(
                            "Relationship pair already has {agent_pair}/{AGENT_RELATIONSHIP_PAIR_MAX_COUNT} Agent-origin Memories"
                        ),
                    ));
                }
            }
            let matching = records.iter().filter(|record| {
                record.scope.as_ref().is_some_and(|scope| {
                    scope.kind == MemoryScopeKind::Relationship
                        && scope.relationship_agent_low_id
                            == candidate_scope.relationship_agent_low_id
                        && scope.relationship_agent_high_id
                            == candidate_scope.relationship_agent_high_id
                })
            });
            ensure_body_capacity(
                matching,
                candidate_body_bytes,
                RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES,
                "Relationship pair",
            )?;
        }
    }
    Ok(())
}

fn ensure_body_capacity<'a>(
    mut records: impl Iterator<Item = &'a MemoryRecord>,
    candidate_body_bytes: i64,
    max_body_bytes: i64,
    scope_label: &str,
) -> Result<()> {
    let active_body_bytes = records.try_fold(0_i64, |total, record| {
        let body_bytes = validated_active_body_bytes(record)?;
        total
            .checked_add(body_bytes)
            .context("active Memory body byte total overflowed")
    })?;
    let final_body_bytes = active_body_bytes
        .checked_add(candidate_body_bytes)
        .context("final active Memory body byte total overflowed")?;
    if final_body_bytes > max_body_bytes {
        return Err(rule_violation(
            "memory.capacity_exceeded",
            format!(
                "{scope_label} active bodies would use {final_body_bytes}/{max_body_bytes} UTF-8 bytes"
            ),
        ));
    }
    Ok(())
}

fn ensure_revision_capacity(
    transaction: &Transaction<'_>,
    record: &MemoryRecord,
    candidate_body_bytes: i64,
) -> Result<()> {
    if record.lifecycle != "active" {
        return Ok(());
    }
    let scope = record
        .scope
        .as_ref()
        .context("active Memory has no Scope")?;
    let origin = record
        .creation_origin
        .context("active Memory has no creation origin")?;
    let excluded = BTreeSet::from([record.id.clone()]);
    ensure_capacity(
        transaction,
        scope,
        candidate_body_bytes,
        origin,
        Some(&excluded),
    )
}

fn validate_agent_mutation<C: DomainCommand>(
    transaction: &Transaction<'_>,
    envelope: &CommandEnvelope<C>,
) -> Result<RevisionActor> {
    let ActorRef::Agent {
        agent_id,
        source_agent_run_id,
    } = &envelope.actor
    else {
        return Err(rule_violation(
            "memory.actor_not_allowed",
            "Agent Memory mutation requires an AgentRun",
        ));
    };
    let camp_id = envelope.camp_id.as_deref().ok_or_else(|| {
        rule_violation(
            "memory.run_not_current",
            "Agent Memory mutation has no Camp",
        )
    })?;
    let execution_epoch = envelope.execution_epoch.ok_or_else(|| {
        rule_violation(
            "memory.run_not_current",
            "Agent Memory mutation has no Epoch",
        )
    })?;
    let row: Option<(String, String, i64)> = transaction
        .query_row(
            r#"
            SELECT COALESCE(agent_run.camp_id, camp_turn.camp_id), conversation.agent_id,
                   agent_run.execution_epoch
            FROM agent_run
            LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
            JOIN conversation ON conversation.id = agent_run.conversation_id
            WHERE agent_run.id = ?1
              AND agent_run.status IN ('running', 'waiting')
            "#,
            [source_agent_run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((run_camp, run_agent, run_epoch)) = row else {
        return Err(rule_violation(
            "memory.run_not_current",
            "AgentRun is no longer current",
        ));
    };
    if run_camp != camp_id || run_agent != *agent_id || run_epoch != execution_epoch {
        return Err(rule_violation(
            "memory.run_not_current",
            "AgentRun identity or fence does not match",
        ));
    }
    if !is_current_camp_member(transaction, camp_id, agent_id)? {
        return Err(rule_violation(
            "memory.run_not_current",
            "Agent is not a present current Camp member",
        ));
    }
    Ok(RevisionActor {
        kind: MemoryRevisionActorKind::Agent,
        actor_id: agent_id.clone(),
        source_camp_id: Some(camp_id.to_string()),
        source_agent_run_id: Some(source_agent_run_id.clone()),
        source_execution_epoch: Some(execution_epoch),
    })
}

fn agent_identity<C>(envelope: &CommandEnvelope<C>) -> Result<(&str, &str)> {
    let ActorRef::Agent { agent_id, .. } = &envelope.actor else {
        return Err(rule_violation(
            "memory.actor_not_allowed",
            "Agent identity is required",
        ));
    };
    Ok((
        agent_id,
        envelope.camp_id.as_deref().ok_or_else(|| {
            rule_violation("memory.run_not_current", "Agent mutation has no Camp")
        })?,
    ))
}

fn enforce_agent_mutation_quota(
    transaction: &Transaction<'_>,
    source_agent_run_id: &str,
) -> Result<()> {
    let revision_count: i64 = transaction.query_row(
        r#"
        SELECT COUNT(*) FROM memory_revision
        WHERE source_agent_run_id = ?1 AND created_from_hearth_review_item_id IS NULL
        "#,
        [source_agent_run_id],
        |row| row.get(0),
    )?;
    let review_count: i64 = transaction.query_row(
        r#"
        SELECT COUNT(*) FROM hearth_review_item
        WHERE source_agent_run_id = ?1
        "#,
        [source_agent_run_id],
        |row| row.get(0),
    )?;
    if revision_count + review_count >= MEMORY_AGENT_MUTATIONS_PER_RUN {
        return Err(rule_violation(
            "memory.run_quota_exceeded",
            format!("AgentRun already persisted {MEMORY_AGENT_MUTATIONS_PER_RUN} Memory mutations"),
        ));
    }
    Ok(())
}

fn agent_add_scope(
    transaction: &Transaction<'_>,
    input: &AgentMemoryWriteCommand,
    agent_id: &str,
    camp_id: &str,
) -> Result<MemoryScope> {
    let scope = input
        .scope
        .ok_or_else(|| rule_violation("memory.invalid_input", "add requires scope"))?;
    match scope {
        MemoryScopeKind::Hearth => {
            if input.counterparty_agent_id.is_some() || input.direction.is_some() {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Hearth add has no Relationship fields",
                ));
            }
            Err(rule_violation(
                "memory.scope_forbidden",
                "Shared Memory writes are disabled; use Companion",
            ))
        }
        MemoryScopeKind::Companion => {
            if input.counterparty_agent_id.is_some() || input.direction.is_some() {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Companion add has no Relationship fields",
                ));
            }
            Ok(MemoryScope::companion(agent_id.to_string()))
        }
        MemoryScopeKind::Relationship => {
            let counterparty = input.counterparty_agent_id.clone().ok_or_else(|| {
                rule_violation(
                    "memory.invalid_input",
                    "Relationship add requires counterpartyAgentId",
                )
            })?;
            if counterparty == agent_id
                || !is_current_camp_member(transaction, camp_id, &counterparty)?
            {
                return Err(rule_violation(
                    "memory.direction_forbidden",
                    "counterparty must be another present Camp member",
                ));
            }
            let direction = input.direction.ok_or_else(|| {
                rule_violation(
                    "memory.invalid_input",
                    "Relationship add requires direction",
                )
            })?;
            if direction != RelationshipDirection::Directed {
                return Err(rule_violation(
                    "memory.scope_forbidden",
                    "Agent Relationship writes must be directed",
                ));
            }
            MemoryScope::relationship(
                agent_id.to_string(),
                counterparty,
                direction,
                (direction == RelationshipDirection::Directed).then(|| agent_id.to_string()),
            )
        }
    }
}

fn memory_mutable_by_agent(
    transaction: &Transaction<'_>,
    record: &MemoryRecord,
    agent_id: &str,
    camp_id: &str,
) -> Result<bool> {
    let Some(scope) = &record.scope else {
        return Ok(false);
    };
    match scope.kind {
        MemoryScopeKind::Hearth => Ok(false),
        MemoryScopeKind::Companion => Ok(scope.companion_agent_id.as_deref() == Some(agent_id)),
        MemoryScopeKind::Relationship => {
            if scope.relationship_direction != Some(RelationshipDirection::Directed)
                || scope.directed_actor_agent_id.as_deref() != Some(agent_id)
            {
                return Ok(false);
            }
            let Some(counterparty) = scope.counterparty(agent_id) else {
                return Ok(false);
            };
            is_current_camp_member(transaction, camp_id, counterparty)
        }
    }
}

fn validate_agent_revise_target(input: &AgentMemoryWriteCommand) -> Result<()> {
    if input.scope.is_some()
        || input.kind.is_some()
        || input.counterparty_agent_id.is_some()
        || input.direction.is_some()
    {
        return Err(rule_violation(
            "memory.invalid_input",
            "revise accepts identity only inside target",
        ));
    }
    let target = input.target.as_ref().ok_or_else(|| {
        rule_violation(
            "memory.invalid_input",
            "revise requires the target returned by memory.view or memory.read",
        )
    })?;
    if target.memory_id.trim().is_empty() || target.revision_id.trim().is_empty() {
        return Err(rule_violation(
            "memory.invalid_input",
            "target memoryId and revisionId must not be empty",
        ));
    }
    match target.scope {
        MemoryScopeKind::Hearth | MemoryScopeKind::Companion => {
            if target.counterparty_agent_id.is_some() || target.direction.is_some() {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Hearth and Companion targets have no Relationship identity fields",
                ));
            }
        }
        MemoryScopeKind::Relationship => {
            if target
                .counterparty_agent_id
                .as_deref()
                .is_none_or(str::is_empty)
                || target.direction != Some(RelationshipDirection::Directed)
            {
                return Err(rule_violation(
                    "memory.invalid_input",
                    "Relationship target requires counterpartyAgentId and directed direction",
                ));
            }
        }
    }
    Ok(())
}

fn agent_revise_target_matches(
    record: &MemoryRecord,
    input: &AgentMemoryWriteCommand,
    agent_id: &str,
) -> bool {
    let Some(actual) = record.scope.as_ref() else {
        return false;
    };
    let Some(target) = input.target.as_ref() else {
        return false;
    };
    match target.scope {
        MemoryScopeKind::Hearth => actual.kind == MemoryScopeKind::Hearth,
        MemoryScopeKind::Companion => {
            actual.kind == MemoryScopeKind::Companion
                && actual.companion_agent_id.as_deref() == Some(agent_id)
        }
        MemoryScopeKind::Relationship => {
            actual.kind == MemoryScopeKind::Relationship
                && actual.relationship_direction == target.direction
                && actual.counterparty(agent_id) == target.counterparty_agent_id.as_deref()
        }
    }
}

pub(crate) fn is_current_camp_member(
    transaction: &Connection,
    camp_id: &str,
    agent_id: &str,
) -> Result<bool> {
    let count: i64 = transaction.query_row(
        r#"
        SELECT COUNT(*)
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
    )?;
    Ok(count == 1)
}

fn load_hearth_review_record(
    connection: &Connection,
    review_item_id: &str,
) -> Result<Option<HearthReviewRecord>> {
    connection
        .query_row(
            r#"
            SELECT id, requested_action, status, candidate_kind, candidate_body,
                   candidate_retrieval_keys_json,
                   target_memory_id, base_revision_id,
                   source_agent_id, source_camp_id,
                   source_agent_run_id, source_execution_epoch,
                   accepted_memory_id, accepted_revision_id,
                   resolved_by_user_id, invalidation_reason,
                   edited_before_acceptance, version, created_at, resolved_at
            FROM hearth_review_item WHERE id = ?1
            "#,
            [review_item_id],
            |row| {
                let kind = row
                    .get::<_, Option<String>>(3)?
                    .as_deref()
                    .map(MemoryKind::parse)
                    .transpose()
                    .map_err(anyhow_to_sqlite)?;
                let keys_json = row.get::<_, Option<String>>(5)?;
                let retrieval_keys = keys_json
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|error| {
                        rusqlite::Error::FromSqlConversionFailure(
                            5,
                            rusqlite::types::Type::Text,
                            error.into(),
                        )
                    })?;
                Ok(HearthReviewRecord {
                    id: row.get(0)?,
                    action: row.get(1)?,
                    status: row.get(2)?,
                    kind,
                    body: row.get(4)?,
                    retrieval_keys,
                    target_memory_id: row.get(6)?,
                    base_revision_id: row.get(7)?,
                    source_agent_id: row.get(8)?,
                    source_camp_id: row.get(9)?,
                    source_agent_run_id: row.get(10)?,
                    source_execution_epoch: row.get(11)?,
                    accepted_memory_id: row.get(12)?,
                    accepted_revision_id: row.get(13)?,
                    resolved_by_user_id: row.get(14)?,
                    invalidation_reason: row.get(15)?,
                    edited_before_acceptance: row.get(16)?,
                    version: row.get(17)?,
                    created_at: row.get(18)?,
                    resolved_at: row.get(19)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
}

fn reject_hearth_review_row(
    transaction: &Transaction<'_>,
    review_item_id: &str,
    user_id: &str,
) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    transaction.execute(
        r#"
        UPDATE hearth_review_item
        SET status = 'rejected', candidate_kind = NULL,
            candidate_body = NULL, candidate_body_utf8_bytes = NULL,
            candidate_retrieval_keys_json = NULL,
            pending_key_digest = NULL, resolved_by_user_id = ?2,
            candidate_cleared_at = ?3, resolved_at = ?3,
            version = version + 1
        WHERE id = ?1 AND status = 'pending'
        "#,
        params![review_item_id, user_id, now],
    )?;
    Ok(())
}

#[cfg(all(test, feature = "extended-tests"))]
enum HearthReviewCandidate<'a> {
    Add {
        kind: MemoryKind,
        body: &'a str,
        retrieval_keys: &'a [String],
    },
    Revise {
        memory_id: &'a str,
        base_revision_id: &'a str,
        body: &'a str,
        retrieval_keys: &'a [String],
    },
}

#[cfg(all(test, feature = "extended-tests"))]
fn save_hearth_review_item<C: DomainCommand>(
    transaction: &Transaction<'_>,
    envelope: &CommandEnvelope<C>,
    actor: &RevisionActor,
    candidate: HearthReviewCandidate<'_>,
) -> Result<CommandHandlerResult> {
    let (action, kind, target_memory_id, base_revision_id, body, retrieval_keys, pending_key) =
        match candidate {
            HearthReviewCandidate::Add {
                kind,
                body,
                retrieval_keys,
            } => (
                "add",
                Some(kind),
                None,
                None,
                body,
                retrieval_keys,
                hearth_add_digest(kind, body)?,
            ),
            HearthReviewCandidate::Revise {
                memory_id,
                base_revision_id,
                body,
                retrieval_keys,
            } => (
                "revise",
                None,
                Some(memory_id),
                Some(base_revision_id),
                body,
                retrieval_keys,
                hearth_revise_digest(memory_id, base_revision_id, body, retrieval_keys)?,
            ),
        };
    let duplicate_exists: bool = transaction.query_row(
        r#"
        SELECT EXISTS(
            SELECT 1 FROM hearth_review_item
            WHERE status = 'pending' AND pending_key_digest = ?1
        )
        "#,
        [&pending_key],
        |row| row.get(0),
    )?;
    if duplicate_exists {
        return Ok(rejected(
            "memory.duplicate_pending",
            "An identical pending Hearth Review Item already exists",
        ));
    }

    let review_item_id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let (agent_id, camp_id) = agent_identity(envelope)?;
    let source_agent_run_id = actor
        .source_agent_run_id
        .as_deref()
        .context("Agent Revision actor has no source Run")?;
    transaction.execute(
        r#"
        INSERT INTO hearth_review_item(
            id, requested_action, status, candidate_kind,
            candidate_body, candidate_body_utf8_bytes,
            candidate_retrieval_keys_json,
            target_memory_id, base_revision_id, pending_key_digest,
            source_agent_id, source_camp_id,
            source_agent_run_id, source_execution_epoch,
            version, created_at
        ) VALUES (
            ?1, ?2, 'pending', ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10, ?11, ?12, ?13, 1, ?14
        )
        "#,
        params![
            review_item_id,
            action,
            kind.map(MemoryKind::as_str),
            body,
            body.len() as i64,
            serde_json::to_string(retrieval_keys)?,
            target_memory_id,
            base_revision_id,
            pending_key,
            agent_id,
            camp_id,
            source_agent_run_id,
            actor.source_execution_epoch,
            now,
        ],
    )?;
    append_memory_event(
        transaction,
        "memory.hearth_review_created",
        &review_item_id,
        envelope,
        json!({
            "reviewItemId": review_item_id,
            "requestedAction": action,
        }),
    )?;
    Ok(CommandHandlerResult::accepted(
        "hearth_review_item_saved",
        json!({
            "outcome": "review_pending",
            "reviewItemId": review_item_id,
        }),
        Some(EntityReference {
            entity_type: "hearth_review_item".to_string(),
            entity_id: review_item_id,
        }),
    ))
}

fn memory_view_from_record(
    connection: &Connection,
    record: MemoryRecord,
    revisions: Vec<MemoryRevisionView>,
    current_retrieval_keys: Vec<String>,
) -> Result<MemoryView> {
    let outgoing = load_edge_ids(connection, &record.id, true)?;
    let incoming = load_edge_ids(connection, &record.id, false)?;
    Ok(assemble_memory_view(
        record,
        revisions,
        current_retrieval_keys,
        outgoing,
        incoming,
    ))
}

fn assemble_memory_view(
    record: MemoryRecord,
    revisions: Vec<MemoryRevisionView>,
    current_retrieval_keys: Vec<String>,
    outgoing_successor_ids: Vec<String>,
    incoming_predecessor_ids: Vec<String>,
) -> MemoryView {
    let relationship_agent_ids = record
        .scope
        .as_ref()
        .map(|scope| {
            [
                scope.relationship_agent_low_id.clone(),
                scope.relationship_agent_high_id.clone(),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let review_due = record
        .review_after
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .is_some_and(|value| value <= Utc::now());
    MemoryView {
        id: record.id,
        scope: record.scope.as_ref().map(|scope| scope.kind),
        kind: record.kind,
        creation_origin: record.creation_origin,
        companion_agent_id: record
            .scope
            .as_ref()
            .and_then(|scope| scope.companion_agent_id.clone()),
        relationship_agent_ids,
        direction: record
            .scope
            .as_ref()
            .and_then(|scope| scope.relationship_direction),
        directed_actor_agent_id: record
            .scope
            .as_ref()
            .and_then(|scope| scope.directed_actor_agent_id.clone()),
        lifecycle: record.lifecycle,
        current_revision_id: record.current_revision_id,
        current_source_camp_id: record.current_source_camp_id,
        current_body: record.current_body,
        current_body_utf8_bytes: record.current_body_utf8_bytes,
        current_retrieval_keys,
        review_after: record.review_after,
        review_due,
        outgoing_successor_ids,
        incoming_predecessor_ids,
        version: record.version,
        created_at: record.created_at,
        updated_at: record.updated_at,
        retired_at: record.retired_at,
        forgotten_at: record.forgotten_at,
        revisions,
    }
}

fn hearth_review_view(
    connection: &Connection,
    record: HearthReviewRecord,
) -> Result<HearthReviewItemView> {
    let stale = if record.status == "pending" && record.action == "revise" {
        match (
            record.target_memory_id.as_deref(),
            record.base_revision_id.as_deref(),
        ) {
            (Some(memory_id), Some(base_revision_id)) => load_memory_record(connection, memory_id)?
                .is_none_or(|memory| {
                    memory.lifecycle != "active"
                        || memory.scope.as_ref().map(|scope| scope.kind)
                            != Some(MemoryScopeKind::Hearth)
                        || memory.current_revision_id.as_deref() != Some(base_revision_id)
                }),
            _ => true,
        }
    } else if record.status == "pending" && record.action == "add" {
        !private_source_matches(
            connection,
            &record.source_agent_id,
            &record.source_camp_id,
            &record.source_agent_run_id,
            record.source_execution_epoch,
            false,
        )?
    } else {
        false
    };
    Ok(HearthReviewItemView {
        review_item_id: record.id,
        requested_action: record.action,
        status: record.status,
        candidate_kind: record.kind,
        candidate_body: record.body,
        candidate_retrieval_keys: record.retrieval_keys,
        target_memory_id: record.target_memory_id,
        base_revision_id: record.base_revision_id,
        source_agent_id: record.source_agent_id,
        source_camp_id: record.source_camp_id,
        source_agent_run_id: record.source_agent_run_id,
        source_execution_epoch: record.source_execution_epoch,
        stale,
        accepted_memory_id: record.accepted_memory_id,
        accepted_revision_id: record.accepted_revision_id,
        resolved_by_user_id: record.resolved_by_user_id,
        invalidation_reason: record.invalidation_reason,
        edited_before_acceptance: record.edited_before_acceptance,
        version: record.version,
        created_at: record.created_at,
        resolved_at: record.resolved_at,
    })
}

// Variant order matches the old validation order, before the final view sort.
// Structured keys also avoid colliding pairs whose IDs contain colons.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum CapacityBucket<'a> {
    Hearth,
    Companion(&'a str),
    Pair(&'a str, &'a str),
    Applicable(&'a str),
}

struct CapacityTotals {
    count: i64,
    bytes: Result<i64>,
    agent: i64,
}

impl Default for CapacityTotals {
    fn default() -> Self {
        Self {
            count: 0,
            bytes: Ok(0),
            agent: 0,
        }
    }
}

impl CapacityTotals {
    fn add(&mut self, bytes: &Result<i64>, agent: bool) {
        self.count += 1;
        self.agent += i64::from(agent);
        // Save the first failing row within a bucket, then propagate in the
        // original bucket order even when multiple unrelated bodies are bad.
        if let Ok(total) = self.bytes.as_ref() {
            self.bytes = match bytes {
                Ok(bytes) => total
                    .checked_add(*bytes)
                    .context("active Memory body byte total overflowed"),
                Err(err) => Err(anyhow::anyhow!("{err}")),
            };
        }
    }
}

fn capacity_views(connection: &Connection) -> Result<Vec<MemoryCapacityView>> {
    let records = load_active_memory_records(connection)?;
    capacity_for_records(&records)
}

fn capacity_for_records(records: &[MemoryRecord]) -> Result<Vec<MemoryCapacityView>> {
    use CapacityBucket::*;
    let mut buckets = BTreeMap::from([(Hearth, CapacityTotals::default())]);
    let mut applicable = BTreeSet::new();
    for rec in records {
        let Some(scope) = &rec.scope else { continue };
        let bytes = validated_active_body_bytes(rec);
        let agent = rec.creation_origin == Some(MemoryCreationOrigin::Agent);
        match scope.kind {
            MemoryScopeKind::Hearth => buckets.entry(Hearth).or_default().add(&bytes, false),
            MemoryScopeKind::Companion => {
                if let Some(id) = scope.companion_agent_id.as_deref() {
                    buckets.entry(Companion(id)).or_default().add(&bytes, agent);
                }
            }
            MemoryScopeKind::Relationship => {
                let low = scope.relationship_agent_low_id.as_deref();
                let high = scope.relationship_agent_high_id.as_deref();
                if let (Some(l), Some(h)) = (low, high) {
                    buckets.entry(Pair(l, h)).or_default().add(&bytes, agent);
                    for id in [l, h] {
                        applicable.insert(id);
                        buckets.entry(Applicable(id)).or_default();
                    }
                }
                // contains_agent also considers the companion field; the schema
                // normally makes that NULL on relationship rows.
                let ids = [low, high, scope.companion_agent_id.as_deref()];
                for (i, &id) in ids.iter().enumerate() {
                    if let Some(id) = id
                        && !ids[..i].contains(&Some(id))
                        && (scope.relationship_direction == Some(RelationshipDirection::Mutual)
                            || scope.directed_actor_agent_id.as_deref() == Some(id))
                    {
                        buckets
                            .entry(Applicable(id))
                            .or_default()
                            .add(&bytes, agent);
                    }
                }
            }
        }
    }
    let mut views = Vec::with_capacity(buckets.len());
    for (bucket, totals) in buckets {
        let (scope, scope_key, max_count, max_body_bytes, agent_origin_max_count) = match bucket {
            Hearth => (
                MemoryScopeKind::Hearth,
                "hearth".into(),
                HEARTH_MAX_COUNT,
                Some(HEARTH_ACTIVE_BODY_MAX_BYTES),
                0,
            ),
            Companion(id) => (
                MemoryScopeKind::Companion,
                format!("companion:{id}"),
                COMPANION_MAX_COUNT,
                Some(COMPANION_ACTIVE_BODY_MAX_BYTES),
                AGENT_COMPANION_MAX_COUNT,
            ),
            Pair(low, high) => (
                MemoryScopeKind::Relationship,
                format!("relationship:{low}:{high}"),
                RELATIONSHIP_PAIR_MAX_COUNT,
                Some(RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES),
                AGENT_RELATIONSHIP_PAIR_MAX_COUNT,
            ),
            Applicable(id) if applicable.contains(id) => (
                MemoryScopeKind::Relationship,
                format!("relationship-applicable:{id}"),
                RELATIONSHIP_APPLICABLE_MAX_COUNT,
                None,
                AGENT_RELATIONSHIP_APPLICABLE_MAX_COUNT,
            ),
            Applicable(_) => continue,
        };
        views.push(MemoryCapacityView {
            scope,
            scope_key,
            active_count: totals.count,
            max_count,
            active_body_bytes: totals.bytes?,
            max_body_bytes,
            agent_origin_count: totals.agent,
            agent_origin_max_count,
        });
    }
    views.sort_by(|left, right| left.scope_key.cmp(&right.scope_key));
    Ok(views)
}

#[cfg(test)]
fn reference_capacity_views(connection: &Connection) -> Result<Vec<MemoryCapacityView>> {
    let records = load_active_memory_records(connection)?;
    let hearth = records
        .iter()
        .filter(|record| {
            record.scope.as_ref().map(|scope| scope.kind) == Some(MemoryScopeKind::Hearth)
        })
        .collect::<Vec<_>>();
    let mut views = vec![MemoryCapacityView {
        scope: MemoryScopeKind::Hearth,
        scope_key: "hearth".to_string(),
        active_count: hearth.len() as i64,
        max_count: HEARTH_MAX_COUNT,
        active_body_bytes: summed_body_bytes(&hearth)?,
        max_body_bytes: Some(HEARTH_ACTIVE_BODY_MAX_BYTES),
        agent_origin_count: 0,
        agent_origin_max_count: 0,
    }];
    let mut companions = BTreeSet::new();
    let mut pairs = BTreeSet::new();
    let mut agents = BTreeSet::new();
    for record in &records {
        if let Some(scope) = &record.scope {
            match scope.kind {
                MemoryScopeKind::Hearth => {}
                MemoryScopeKind::Companion => {
                    if let Some(agent) = &scope.companion_agent_id {
                        companions.insert(agent.clone());
                    }
                }
                MemoryScopeKind::Relationship => {
                    if let (Some(low), Some(high)) = (
                        &scope.relationship_agent_low_id,
                        &scope.relationship_agent_high_id,
                    ) {
                        pairs.insert((low.clone(), high.clone()));
                        agents.insert(low.clone());
                        agents.insert(high.clone());
                    }
                }
            }
        }
    }
    for agent in companions {
        let matching = records.iter().filter(|record| {
            record.scope.as_ref().is_some_and(|scope| {
                scope.kind == MemoryScopeKind::Companion
                    && scope.companion_agent_id.as_deref() == Some(agent.as_str())
            })
        });
        let matching = matching.collect::<Vec<_>>();
        views.push(MemoryCapacityView {
            scope: MemoryScopeKind::Companion,
            scope_key: format!("companion:{agent}"),
            active_count: matching.len() as i64,
            max_count: COMPANION_MAX_COUNT,
            active_body_bytes: summed_body_bytes(&matching)?,
            max_body_bytes: Some(COMPANION_ACTIVE_BODY_MAX_BYTES),
            agent_origin_count: matching
                .iter()
                .filter(|record| record.creation_origin == Some(MemoryCreationOrigin::Agent))
                .count() as i64,
            agent_origin_max_count: AGENT_COMPANION_MAX_COUNT,
        });
    }
    for (low, high) in pairs {
        let matching = records
            .iter()
            .filter(|record| {
                record.scope.as_ref().is_some_and(|scope| {
                    scope.kind == MemoryScopeKind::Relationship
                        && scope.relationship_agent_low_id.as_deref() == Some(low.as_str())
                        && scope.relationship_agent_high_id.as_deref() == Some(high.as_str())
                })
            })
            .collect::<Vec<_>>();
        views.push(MemoryCapacityView {
            scope: MemoryScopeKind::Relationship,
            scope_key: format!("relationship:{low}:{high}"),
            active_count: matching.len() as i64,
            max_count: RELATIONSHIP_PAIR_MAX_COUNT,
            active_body_bytes: summed_body_bytes(&matching)?,
            max_body_bytes: Some(RELATIONSHIP_PAIR_ACTIVE_BODY_MAX_BYTES),
            agent_origin_count: matching
                .iter()
                .filter(|record| record.creation_origin == Some(MemoryCreationOrigin::Agent))
                .count() as i64,
            agent_origin_max_count: AGENT_RELATIONSHIP_PAIR_MAX_COUNT,
        });
    }
    for agent in agents {
        let matching = records
            .iter()
            .filter(|record| {
                record.scope.as_ref().is_some_and(|scope| {
                    scope.kind == MemoryScopeKind::Relationship
                        && scope.contains_agent(&agent)
                        && (scope.relationship_direction == Some(RelationshipDirection::Mutual)
                            || scope.directed_actor_agent_id.as_deref() == Some(agent.as_str()))
                })
            })
            .collect::<Vec<_>>();
        views.push(MemoryCapacityView {
            scope: MemoryScopeKind::Relationship,
            scope_key: format!("relationship-applicable:{agent}"),
            active_count: matching.len() as i64,
            max_count: RELATIONSHIP_APPLICABLE_MAX_COUNT,
            active_body_bytes: summed_body_bytes(&matching)?,
            max_body_bytes: None,
            agent_origin_count: matching
                .iter()
                .filter(|record| record.creation_origin == Some(MemoryCreationOrigin::Agent))
                .count() as i64,
            agent_origin_max_count: AGENT_RELATIONSHIP_APPLICABLE_MAX_COUNT,
        });
    }
    views.sort_by(|left, right| left.scope_key.cmp(&right.scope_key));
    Ok(views)
}

#[cfg(test)]
fn summed_body_bytes(records: &[&MemoryRecord]) -> Result<i64> {
    records.iter().try_fold(0_i64, |total, record| {
        total
            .checked_add(validated_active_body_bytes(record)?)
            .context("active Memory body byte total overflowed")
    })
}

fn validated_active_body_bytes(record: &MemoryRecord) -> Result<i64> {
    let body = record
        .current_body
        .as_deref()
        .context("active Memory has no current body")?;
    let body_bytes = record
        .current_body_utf8_bytes
        .context("active Memory has no current body byte count")?;
    let is_canonical = canonicalize_memory_body(body).is_ok_and(|value| value == body);
    if body_bytes != body.len() as i64
        || !(1..=MEMORY_BODY_MAX_BYTES as i64).contains(&body_bytes)
        || !is_canonical
    {
        anyhow::bail!("active Memory current body invariant is invalid");
    }
    Ok(body_bytes)
}

fn load_edge_ids(connection: &Connection, memory_id: &str, outgoing: bool) -> Result<Vec<String>> {
    let sql = if outgoing {
        r#"
        SELECT successor_memory_id FROM memory_supersession
        WHERE predecessor_memory_id = ?1 ORDER BY successor_memory_id
        "#
    } else {
        r#"
        SELECT predecessor_memory_id FROM memory_supersession
        WHERE successor_memory_id = ?1 ORDER BY predecessor_memory_id
        "#
    };
    let mut statement = connection.prepare(sql)?;
    statement
        .query_map([memory_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

fn supersession_path_exists(
    transaction: &Transaction<'_>,
    start_memory_id: &str,
    target_memory_id: &str,
) -> Result<bool> {
    let count: i64 = transaction.query_row(
        r#"
        WITH RECURSIVE reachable(id) AS (
            SELECT successor_memory_id
            FROM memory_supersession
            WHERE predecessor_memory_id = ?1
            UNION
            SELECT edge.successor_memory_id
            FROM memory_supersession AS edge
            JOIN reachable ON edge.predecessor_memory_id = reachable.id
        )
        SELECT COUNT(*) FROM reachable WHERE id = ?2
        "#,
        params![start_memory_id, target_memory_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn memory_kind_order(kind: MemoryKind) -> u8 {
    match kind {
        MemoryKind::Agreement => 0,
        MemoryKind::Preference => 1,
        MemoryKind::Lesson => 2,
    }
}

fn version_conflict(record: &MemoryRecord) -> CommandHandlerResult {
    CommandHandlerResult::rejected(
        "memory.version_conflict",
        json!({
            "message": "Memory version no longer matches",
            "memoryId": record.id,
            "currentVersion": record.version,
        }),
    )
}

fn rejected(code: &str, message: &str) -> CommandHandlerResult {
    CommandHandlerResult::rejected(code, json!({"message": message}))
}

fn applied_memory_state(
    code: &str,
    memory_id: &str,
    version: i64,
    lifecycle: &str,
) -> CommandHandlerResult {
    CommandHandlerResult::applied(
        code,
        json!({
            "memoryId": memory_id,
            "version": version,
            "lifecycle": lifecycle,
        }),
        Some(EntityReference {
            entity_type: "memory".to_string(),
            entity_id: memory_id.to_string(),
        }),
    )
}

fn append_memory_event<C: DomainCommand>(
    transaction: &Transaction<'_>,
    event_type: &str,
    entity_id: &str,
    envelope: &CommandEnvelope<C>,
    payload: Value,
) -> Result<()> {
    append_domain_event(
        transaction,
        event_type,
        envelope.camp_id.as_deref(),
        Some((
            if event_type.contains("hearth_review") {
                "hearth_review_item"
            } else {
                "memory"
            },
            entity_id,
        )),
        &envelope.actor,
        envelope.execution_epoch,
        &payload,
    )
}

fn anyhow_to_sqlite(error: anyhow::Error) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(error.into())
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

macro_rules! memory_revision_select {
    ($tail:literal) => {
        concat!(
            "SELECT id, body, body_utf8_bytes, actor_kind, actor_id,
    source_camp_id, source_agent_run_id, source_execution_epoch,
    created_from_hearth_review_item_id, created_at, cleared_at",
            $tail
        )
    };
}

fn memory_revision_from_row(row: &Row<'_>) -> rusqlite::Result<MemoryRevisionView> {
    let actor_kind = row
        .get::<_, Option<String>>(3)?
        .as_deref()
        .map(MemoryRevisionActorKind::parse)
        .transpose()
        .map_err(anyhow_to_sqlite)?;
    Ok(MemoryRevisionView {
        id: row.get(0)?,
        body: row.get(1)?,
        body_utf8_bytes: row.get(2)?,
        retrieval_keys: Vec::new(),
        actor_kind,
        actor_id: row.get(4)?,
        source_camp_id: row.get(5)?,
        source_agent_run_id: row.get(6)?,
        source_execution_epoch: row.get(7)?,
        created_from_hearth_review_item_id: row.get(8)?,
        created_at: row.get(9)?,
        cleared_at: row.get(10)?,
    })
}

// Five content SELECTs within one snapshot, independent of the number of
// memories/revisions. Keep capacity's active INNER JOIN distinct from the
// all-lifecycle LEFT JOIN used for list/get (including forgotten tombstones).
fn batch_memory_list(connection: &Connection) -> Result<MemoryListView> {
    let records = connection
        .prepare(memory_record_select!(
            " ORDER BY memory.created_at DESC, memory.id"
        ))?
        .query_map([], memory_record_from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut keys: HashMap<String, Vec<String>> = HashMap::new();
    let mut stmt = connection.prepare("SELECT revision_id, normalized_key FROM memory_revision_retrieval_key ORDER BY revision_id, position")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        keys.entry(row.get(0)?).or_default().push(row.get(1)?);
    }
    // Keep current keys before transferring their sole backing arrays to history.
    let current_keys: Vec<_> = records
        .iter()
        .map(|r| {
            r.current_revision_id
                .as_ref()
                .and_then(|id| keys.get(id))
                .cloned()
                .unwrap_or_default()
        })
        .collect();

    let mut revisions: HashMap<String, Vec<MemoryRevisionView>> = HashMap::new();
    let mut stmt = connection.prepare(memory_revision_select!(
        ", memory_id FROM memory_revision
        ORDER BY memory_id, created_at DESC, id DESC"
    ))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let mut rev = memory_revision_from_row(row)?;
        rev.retrieval_keys = keys.remove(&rev.id).unwrap_or_default();
        revisions.entry(row.get(11)?).or_default().push(rev);
    }
    let mut outgoing: HashMap<String, Vec<String>> = HashMap::new();
    let mut incoming: HashMap<String, Vec<String>> = HashMap::new();
    // Lexicographic (predecessor,successor) order yields sorted adjacency
    // lists in *both* directions, also when either row has several edges.
    let mut stmt = connection.prepare(
        "SELECT predecessor_memory_id, successor_memory_id
        FROM memory_supersession ORDER BY predecessor_memory_id, successor_memory_id",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let pred: String = row.get(0)?;
        let succ: String = row.get(1)?;
        outgoing.entry(pred.clone()).or_default().push(succ.clone());
        incoming.entry(succ).or_default().push(pred);
    }
    let memories = records
        .into_iter()
        .zip(current_keys)
        .map(|(record, current)| {
            let revs = revisions.remove(&record.id).unwrap_or_default();
            let out = outgoing.remove(&record.id).unwrap_or_default();
            let inc = incoming.remove(&record.id).unwrap_or_default();
            assemble_memory_view(record, revs, current, out, inc)
        })
        .collect();
    Ok(MemoryListView {
        memories,
        capacities: capacity_views(connection)?,
    })
}

impl MemoryService {
    pub fn list(&self, database: &Database) -> Result<MemoryListView> {
        let connection = database.connection();
        if !connection.is_autocommit() {
            return batch_memory_list(connection);
        }
        let tx = connection.unchecked_transaction()?;
        let list = batch_memory_list(&tx)?;
        tx.commit()?;
        Ok(list)
    }

    pub fn get(&self, database: &Database, memory_id: &str) -> Result<Option<MemoryView>> {
        let Some(record) = load_memory_record(database.connection(), memory_id)? else {
            return Ok(None);
        };
        let mut statement = database.connection().prepare(memory_revision_select!(
            " FROM memory_revision WHERE memory_id = ?1
             ORDER BY created_at DESC, id DESC"
        ))?;
        let revisions = statement
            .query_map([memory_id], memory_revision_from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(|mut revision| {
                revision.retrieval_keys = load_retrieval_keys(database.connection(), &revision.id)?;
                Ok(revision)
            })
            .collect::<Result<Vec<_>>>()?;
        let current_retrieval_keys = match record.current_revision_id.as_deref() {
            Some(revision_id) => load_retrieval_keys(database.connection(), revision_id)?,
            None => Vec::new(),
        };
        Ok(Some(memory_view_from_record(
            database.connection(),
            record,
            revisions,
            current_retrieval_keys,
        )?))
    }

    pub fn list_hearth_review_items(
        &self,
        database: &Database,
    ) -> Result<Vec<HearthReviewItemView>> {
        let mut statement = database
            .connection()
            .prepare("SELECT id FROM hearth_review_item ORDER BY created_at DESC, id DESC")?;
        let ids = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ids.into_iter()
            .map(|id| {
                let record =
                    load_hearth_review_record(database.connection(), &id)?.with_context(|| {
                        format!("Hearth Review Item {id} disappeared while listing")
                    })?;
                hearth_review_view(database.connection(), record)
            })
            .collect()
    }

    pub fn projection_entries(
        &self,
        database: &Database,
        camp_id: &str,
        scope: MemoryScopeKind,
        agent_id: Option<&str>,
        counterparty_agent_id: Option<&str>,
    ) -> Result<Vec<ProjectedMemoryEntry>> {
        let records = load_active_memory_records(database.connection())?;
        let mut entries = Vec::new();
        for record in records {
            let Some(record_scope) = &record.scope else {
                continue;
            };
            let matches = match scope {
                MemoryScopeKind::Hearth => false,
                MemoryScopeKind::Companion => {
                    record_scope.kind == MemoryScopeKind::Companion
                        && record_scope.companion_agent_id.as_deref() == agent_id
                }
                MemoryScopeKind::Relationship => {
                    let Some(agent) = agent_id else {
                        continue;
                    };
                    let Some(counterparty) = counterparty_agent_id else {
                        continue;
                    };
                    record_scope.kind == MemoryScopeKind::Relationship
                        && record_scope.contains_agent(agent)
                        && record_scope.counterparty(agent) == Some(counterparty)
                        && record_scope.relationship_direction
                            == Some(RelationshipDirection::Directed)
                        && record_scope.directed_actor_agent_id.as_deref() == Some(agent)
                        && is_current_camp_member(database.connection(), camp_id, counterparty)?
                }
            };
            if !matches
                || !memory_source_matches_workspace(
                    database.connection(),
                    camp_id,
                    record.current_source_camp_id.as_deref(),
                )?
            {
                continue;
            }
            let revision_id = record
                .current_revision_id
                .as_deref()
                .context("active Memory has no current Revision")?;
            entries.push(ProjectedMemoryEntry {
                memory_id: record.id,
                revision_id: revision_id.to_string(),
                kind: record.kind.context("active Memory has no Kind")?,
                direction: record_scope.relationship_direction,
                retrieval_keys: load_retrieval_keys(database.connection(), revision_id)?,
                body: record.current_body.context("active Memory has no body")?,
            });
        }
        entries.sort_by(|left, right| {
            memory_kind_order(left.kind)
                .cmp(&memory_kind_order(right.kind))
                .then_with(|| left.memory_id.cmp(&right.memory_id))
        });
        Ok(entries)
    }

    pub fn export(&self, database: &Database) -> Result<Value> {
        let memories = self
            .list(database)?
            .memories
            .into_iter()
            .filter(|memory| memory.lifecycle != "forgotten")
            .map(|memory| {
                let mut exported = serde_json::to_value(memory)?;
                let revisions = exported
                    .get_mut("revisions")
                    .and_then(Value::as_array_mut)
                    .context("Memory export projection has no Revision array")?;
                for revision in revisions {
                    revision
                        .as_object_mut()
                        .context("Memory export Revision is not an object")?
                        .remove("createdFromHearthReviewItemId");
                }
                Ok(exported)
            })
            .collect::<Result<Vec<_>>>()?;
        let mut statement = database.connection().prepare(
            r#"
            SELECT predecessor_memory_id, successor_memory_id, created_at
            FROM memory_supersession
            ORDER BY created_at, predecessor_memory_id, successor_memory_id
            "#,
        )?;
        let supersessions = statement
            .query_map([], |row| {
                Ok(json!({
                    "predecessorMemoryId": row.get::<_, String>(0)?,
                    "successorMemoryId": row.get::<_, String>(1)?,
                    "createdAt": row.get::<_, String>(2)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({
            "format": "loom-memory-export-v3",
            "exportedAt": Utc::now().to_rfc3339(),
            "memories": memories,
            "supersessions": supersessions,
        }))
    }

    pub fn diagnostics(&self, database: &Database) -> Result<Value> {
        let memory_counts = database.connection().query_row(
            r#"
            SELECT
                SUM(CASE WHEN lifecycle_status = 'active' THEN 1 ELSE 0 END),
                SUM(CASE WHEN lifecycle_status = 'retired' THEN 1 ELSE 0 END),
                SUM(CASE WHEN lifecycle_status = 'forgotten' THEN 1 ELSE 0 END),
                SUM(CASE WHEN lifecycle_status = 'active'
                         AND creation_origin = 'agent' THEN 1 ELSE 0 END)
            FROM memory
            "#,
            [],
            |row| {
                Ok(json!({
                    "active": row.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    "retired": row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    "forgotten": row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    "activeAgentOrigin": row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                }))
            },
        )?;
        let review_counts = database.connection().query_row(
            r#"
            SELECT
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END),
                SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END),
                SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END),
                SUM(CASE WHEN status = 'invalidated' THEN 1 ELSE 0 END)
            FROM hearth_review_item
            "#,
            [],
            |row| {
                Ok(json!({
                    "pending": row.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    "accepted": row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    "rejected": row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    "invalidated": row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                }))
            },
        )?;
        let search_state = database.connection().query_row(
            r#"
            SELECT status, index_version, diagnostic_code, rebuilt_at
            FROM memory_search_state WHERE singleton = 1
            "#,
            [],
            |row| {
                Ok(json!({
                    "status": row.get::<_, String>(0)?,
                    "indexVersion": row.get::<_, i64>(1)?,
                    "diagnosticCode": row.get::<_, Option<String>>(2)?,
                    "rebuiltAt": row.get::<_, String>(3)?,
                }))
            },
        )?;
        Ok(json!({
            "counts": memory_counts,
            "hearthReviewCounts": review_counts,
            "search": search_state,
        }))
    }
}

impl MemoryService {
    #[allow(clippy::too_many_arguments)]
    pub fn propose_companion_candidate(
        &self,
        database: &mut Database,
        agent_id: &str,
        camp_id: &str,
        agent_run_id: &str,
        execution_epoch: i64,
        kind: MemoryKind,
        body: &str,
    ) -> Result<Option<String>> {
        self.store_inferred(
            database,
            agent_id,
            camp_id,
            agent_run_id,
            execution_epoch,
            kind,
            body,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_inferred_companion_memory(
        &self,
        database: &mut Database,
        agent_id: &str,
        camp_id: &str,
        agent_run_id: &str,
        execution_epoch: i64,
        kind: MemoryKind,
        body: &str,
    ) -> Result<Option<String>> {
        self.store_inferred(
            database,
            agent_id,
            camp_id,
            agent_run_id,
            execution_epoch,
            kind,
            body,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn store_inferred(
        &self,
        database: &mut Database,
        agent: &str,
        camp: &str,
        run: &str,
        epoch: i64,
        kind: MemoryKind,
        body: &str,
        apply: bool,
    ) -> Result<Option<String>> {
        let Ok(body) = canonicalize_memory_body(body) else {
            return Ok(None);
        };
        if memory_secret::contains_secret(&body) {
            return Ok(None);
        }
        let tx = database
            .connection_mut()
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if !private_source_matches(&tx, agent, camp, run, epoch, true)? {
            return Ok(None);
        }
        let actor = source_revision_actor(agent, camp, run, epoch);
        let keys = derive_retrieval_keys_from_body(&body);
        let candidate = companion_candidate_for(agent, kind, body, keys);
        let result: Result<Option<String>> = (|| {
            if !apply {
                return Ok(match private_proposal(&tx, &actor, &candidate)? {
                    Proposal::New(id) => Some(id),
                    _ => None,
                });
            }
            let now = Utc::now().to_rfc3339();
            let id = if let Some((id, _)) = active_companion(&tx, agent, camp, &candidate.body)? {
                id
            } else {
                enforce_agent_mutation_quota(&tx, run)?;
                ensure_capacity(
                    &tx,
                    &candidate.scope,
                    candidate.body_bytes,
                    MemoryCreationOrigin::Agent,
                    None,
                )?;
                let (id, rev) = insert_memory(
                    &tx,
                    &candidate,
                    MemoryCreationOrigin::Agent,
                    &actor,
                    None,
                    &now,
                )?;
                append_domain_event(
                    &tx,
                    "memory.agent_created",
                    Some(camp),
                    Some(("memory", &id)),
                    &ActorRef::Agent {
                        agent_id: agent.to_owned(),
                        source_agent_run_id: run.to_owned(),
                    },
                    Some(epoch),
                    &json!({"memoryId":id,"revisionId":rev,"scope":"companion","kind":kind,
                        "creationOrigin":"agent"}),
                )?;
                id
            };
            clear_matching_private_pending(&tx, agent, camp, &candidate.body, &now)?;
            Ok(Some(id))
        })();
        match result {
            Ok(id) => {
                tx.commit()?;
                Ok(id)
            }
            Err(error) if error.is::<MemoryRuleViolation>() => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn accept_hearth_review_item(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<AcceptHearthReviewItemCommand>,
    ) -> Result<CommandExecution> {
        // Keep the established command receipt digest for normalized edits; leave absent
        // fields absent so that a body-only edit derives its own discovery keys below.
        let mut normalized = envelope.clone();
        if let Some(body) = &mut normalized.payload.final_body {
            match canonicalize_memory_body(body) {
                Ok(value) => *body = value,
                Err(error) => return self.execute(database, envelope, |_| Err(error)),
            }
        }
        if let Some(keys) = &mut normalized.payload.final_retrieval_keys
            && !keys.is_empty()
        {
            match normalize_retrieval_keys(keys) {
                Ok(value) => *keys = value,
                Err(error) => return self.execute(database, envelope, |_| Err(error)),
            }
        }
        let envelope = &normalized;
        self.execute(database, envelope, |tx| {
            let user = require_user(&envelope.actor)?;
            if user != crate::current_user::CURRENT_USER_ID {
                return Ok(rejected("memory.capability_denied", "Only the workspace owner may accept suggestions"));
            }
            let input = &envelope.payload;
            let Some(item) = load_hearth_review_record(tx, &input.review_item_id)? else {
                return Ok(rejected("memory.review_not_found", "Suggestion not found"));
            };
            let agent = &item.source_agent_id;
            let camp = &item.source_camp_id;
            if envelope.camp_id.as_deref().is_some_and(|context| context != camp.as_str()) {
                return Ok(rejected("memory.review_not_found", "Suggestion not found"));
            }
            if item.version != input.expected_review_item_version {
                return Ok(CommandHandlerResult::rejected("memory.review_version_conflict",
                    json!({"reviewItemId": item.id, "currentVersion": item.version})));
            }
            if item.status != "pending" {
                return Ok(rejected("memory.review_conflict", "Only pending suggestions can be accepted"));
            }
            if item.action != "add" || item.target_memory_id.is_some() || item.base_revision_id.is_some() {
                return Ok(rejected("memory.scope_forbidden", "Targeted legacy suggestions cannot be accepted"));
            }
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_profile WHERE id=?1 AND removed_at IS NULL
                 AND profile_status <> 'removed')", [agent], |r| r.get(0)
            )?;
            if !exists { return Ok(rejected("memory.member_not_found", "Proposing assistant no longer exists")) }
            if !private_source_matches(tx, agent, camp, &item.source_agent_run_id, item.source_execution_epoch, false)? {
                return Ok(rejected("memory.unavailable", "Suggestion source is unavailable"));
            }
            let original = item.body.as_deref().context("pending suggestion has no body")?;
            let original_keys = item.retrieval_keys.as_deref().context("pending suggestion has no keys")?;
            let body = canonicalize_memory_body(input.final_body.as_deref().unwrap_or(original))?;
            if memory_secret::contains_secret(&body) {
                return Ok(rejected("memory.secret_rejected", "Credential-like secrets cannot be stored"));
            }
            let keys = match &input.final_retrieval_keys {
                Some(keys) => keys_for_body(&body, keys)?,
                None if input.final_body.is_some() => derive_retrieval_keys_from_body(&body),
                None => keys_for_body(&body, original_keys)?,
            };
            let edited = original != body || original_keys != keys.as_slice();
            let candidate = companion_candidate_for(agent, item.kind.context("pending add has no kind")?, body, keys);
            let now = Utc::now().to_rfc3339();
            let (id, rev) = if let Some(pair) = active_companion(tx, agent, camp, &candidate.body)? { pair } else {
                ensure_capacity(tx, &candidate.scope, candidate.body_bytes, MemoryCreationOrigin::AcceptedHearthReview, None)?;
                let actor = source_revision_actor(agent, camp, &item.source_agent_run_id, item.source_execution_epoch);
                insert_memory(tx, &candidate, MemoryCreationOrigin::AcceptedHearthReview, &actor, Some(&item.id), &now)?
            };
            let changed = tx.execute(
                "UPDATE hearth_review_item SET status='accepted',candidate_kind=NULL,candidate_body=NULL,
                    candidate_body_utf8_bytes=NULL,candidate_retrieval_keys_json=NULL,pending_key_digest=NULL,
                    accepted_memory_id=?2,accepted_revision_id=?3,resolved_by_user_id=?4,edited_before_acceptance=?5,
                    candidate_cleared_at=?6,resolved_at=?6,version=version+1
                 WHERE id=?1 AND status='pending' AND version=?7",
                params![item.id,id,rev,user,edited,now,item.version]
            )?;
            anyhow::ensure!(changed == 1, "Suggestion changed during settlement");
            clear_matching_private_pending(tx, agent, camp, &candidate.body, &now)?;
            let payload = json!({"reviewItemId":item.id,"status":"accepted","memoryId":id,"revisionId":rev,
                "companionAgentId":agent,"version":item.version+1});
            append_memory_event(tx, "memory.hearth_review_accepted", &item.id, envelope, payload.clone())?;
            Ok(CommandHandlerResult::applied("hearth_review_item_accepted", payload, Some(EntityReference {
                entity_type:"hearth_review_item".to_owned(),entity_id:item.id
            })))
        })
    }

    pub fn reject_hearth_review_item(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<RejectHearthReviewItemCommand>,
    ) -> Result<CommandExecution> {
        self.execute(database, envelope, |transaction| {
            let user_id = require_user(&envelope.actor)?;
            if user_id != crate::current_user::CURRENT_USER_ID {
                return Ok(rejected(
                    "memory.capability_denied",
                    "Only the workspace owner may dismiss suggestions",
                ));
            }
            let Some(review_item) =
                load_hearth_review_record(transaction, &envelope.payload.review_item_id)?.filter(
                    |item| {
                        envelope
                            .camp_id
                            .as_deref()
                            .is_none_or(|camp| camp == item.source_camp_id)
                    },
                )
            else {
                return Ok(rejected(
                    "memory.review_not_found",
                    "Hearth Review Item does not exist",
                ));
            };
            if review_item.version != envelope.payload.expected_review_item_version {
                return Ok(CommandHandlerResult::rejected(
                    "memory.review_version_conflict",
                    json!({
                        "reviewItemId": review_item.id,
                        "currentVersion": review_item.version,
                    }),
                ));
            }
            if review_item.status != "pending" {
                return Ok(rejected(
                    "memory.review_conflict",
                    "Only pending Hearth Review Items can be rejected",
                ));
            }
            reject_hearth_review_row(transaction, &review_item.id, user_id)?;
            append_memory_event(
                transaction,
                "memory.hearth_review_rejected",
                &review_item.id,
                envelope,
                json!({
                    "reviewItemId": review_item.id,
                    "version": review_item.version + 1
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "hearth_review_item_rejected",
                json!({
                    "reviewItemId": review_item.id,
                    "status": "rejected",
                    "version": review_item.version + 1,
                }),
                Some(EntityReference {
                    entity_type: "hearth_review_item".to_string(),
                    entity_id: review_item.id,
                }),
            ))
        })
    }
}

impl MemoryService {
    pub fn supersede(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<SupersedeMemoriesCommand>,
    ) -> Result<CommandExecution> {
        let mut normalized = envelope.clone();
        if let SupersessionSuccessor::Create { candidate } = &mut normalized.payload.successor
            && let Err(error) = normalize_create_command(candidate)
        {
            return self.execute(database, envelope, |_| Err(error));
        }
        self.execute(database, &normalized, |transaction| {
            enum PreparedSuccessor {
                Existing(MemoryRecord),
                Create(Candidate),
            }

            let actor = user_revision_actor(&normalized.actor)?;
            if normalized.payload.predecessors.is_empty()
                || normalized.payload.predecessors.len() > 8
            {
                return Ok(rejected(
                    "memory.invalid_input",
                    "Supersession requires one to eight predecessors",
                ));
            }
            let mut predecessor_ids = BTreeSet::new();
            let mut predecessors = Vec::new();
            for reference in &normalized.payload.predecessors {
                if !predecessor_ids.insert(reference.memory_id.clone()) {
                    return Ok(rejected(
                        "memory.invalid_input",
                        "Supersession predecessors must be unique",
                    ));
                }
                let Some(record) = load_memory_record(transaction, &reference.memory_id)? else {
                    return Ok(rejected(
                        "memory.not_found",
                        "Supersession predecessor does not exist",
                    ));
                };
                if record.version != reference.expected_version {
                    return Ok(version_conflict(&record));
                }
                if record.lifecycle != "active" {
                    return Ok(rejected(
                        "memory.lifecycle_conflict",
                        "Supersession predecessors must be active",
                    ));
                }
                predecessors.push(record);
            }
            let prepared = match &normalized.payload.successor {
                SupersessionSuccessor::Existing {
                    memory_id,
                    expected_version,
                } => {
                    let Some(successor) = load_memory_record(transaction, memory_id)? else {
                        return Ok(rejected(
                            "memory.not_found",
                            "Supersession successor does not exist",
                        ));
                    };
                    if successor.version != *expected_version {
                        return Ok(version_conflict(&successor));
                    }
                    if successor.lifecycle != "active" {
                        return Ok(rejected(
                            "memory.lifecycle_conflict",
                            "Supersession successor must be active",
                        ));
                    }
                    if predecessor_ids.contains(memory_id) {
                        return Ok(rejected(
                            "memory.invalid_input",
                            "A predecessor cannot be its own successor",
                        ));
                    }
                    PreparedSuccessor::Existing(successor)
                }
                SupersessionSuccessor::Create { candidate } => {
                    let candidate = candidate_from_create(transaction, candidate)?;
                    if predecessors.iter().any(|record| {
                        record.scope.as_ref().is_some_and(|scope| {
                            scope.kind == MemoryScopeKind::Hearth
                                || scope.relationship_direction
                                    == Some(RelationshipDirection::Mutual)
                        })
                    }) {
                        return Ok(rejected(
                            "memory.assignment_required",
                            "Use memory.assign to preserve unassigned Memory history",
                        ));
                    }
                    validate_candidate(transaction, &candidate)?;
                    PreparedSuccessor::Create(candidate)
                }
            };
            for predecessor in &predecessors {
                if let PreparedSuccessor::Existing(successor) = &prepared
                    && supersession_path_exists(transaction, &successor.id, &predecessor.id)?
                {
                    return Ok(rejected(
                        "memory.supersession_cycle",
                        "Supersession would create a cycle",
                    ));
                }
            }
            if let PreparedSuccessor::Create(candidate) = &prepared {
                ensure_capacity(
                    transaction,
                    &candidate.scope,
                    candidate.body_bytes,
                    MemoryCreationOrigin::User,
                    Some(&predecessor_ids),
                )?;
            }

            let now = Utc::now().to_rfc3339();
            let (successor_id, successor_revision_id) = match prepared {
                PreparedSuccessor::Existing(successor) => {
                    (successor.id, successor.current_revision_id)
                }
                PreparedSuccessor::Create(candidate) => {
                    let (memory_id, revision_id) = insert_memory(
                        transaction,
                        &candidate,
                        MemoryCreationOrigin::User,
                        &actor,
                        None,
                        &now,
                    )?;
                    if candidate.scope.kind == MemoryScopeKind::Hearth {
                        invalidate_matching_pending_hearth_adds(
                            transaction,
                            candidate.kind,
                            &candidate.body,
                            None,
                            &now,
                        )?;
                    }
                    (memory_id, Some(revision_id))
                }
            };
            for predecessor in &predecessors {
                transaction.execute(
                    r#"
                    UPDATE memory
                    SET lifecycle_status = 'retired', retired_at = ?2,
                        version = version + 1, updated_at = ?2
                    WHERE id = ?1
                    "#,
                    params![predecessor.id, now],
                )?;
                transaction.execute(
                    r#"
                    INSERT INTO memory_supersession(
                        predecessor_memory_id, successor_memory_id, created_at
                    ) VALUES (?1, ?2, ?3)
                    "#,
                    params![predecessor.id, successor_id, now],
                )?;
                refresh_memory_fts(transaction, &predecessor.id)?;
            }
            append_memory_event(
                transaction,
                "memory.superseded",
                &successor_id,
                &normalized,
                json!({
                    "successorMemoryId": successor_id,
                    "successorRevisionId": successor_revision_id,
                    "predecessorMemoryIds": predecessors.iter()
                        .map(|record| record.id.clone()).collect::<Vec<_>>(),
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "memories_superseded",
                json!({
                    "successorMemoryId": successor_id,
                    "successorRevisionId": successor_revision_id,
                    "predecessorMemoryIds": predecessors.iter()
                        .map(|record| record.id.clone()).collect::<Vec<_>>(),
                }),
                Some(EntityReference {
                    entity_type: "memory".to_string(),
                    entity_id: successor_id,
                }),
            ))
        })
    }

    pub fn write(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<AgentMemoryWriteCommand>,
    ) -> Result<CommandExecution> {
        let mut normalized = envelope.clone();
        let normalization = (|| {
            normalized.payload.body = canonicalize_memory_body(&normalized.payload.body)?;
            normalized.payload.retrieval_keys =
                keys_for_body(&normalized.payload.body, &normalized.payload.retrieval_keys)?;
            Ok(())
        })();
        if let Err(error) = normalization {
            return self.execute(database, envelope, |_| Err(error));
        }
        self.execute(database, &normalized, |transaction| {
            let actor = validate_agent_mutation(transaction, &normalized)?;
            let run = actor
                .source_agent_run_id
                .as_deref()
                .context("Agent has no source Run")?;
            if memory_secret::contains_secret(&normalized.payload.body) {
                return Ok(rejected(
                    "memory.secret_rejected",
                    "Credential-like secrets cannot be stored in Memory",
                ));
            }
            match normalized.payload.action.as_str() {
                "add" | "propose" => {
                    if normalized.payload.target.is_some() {
                        return Ok(rejected(
                            "memory.invalid_input",
                            "add cannot include target",
                        ));
                    }
                    let (agent_id, camp_id) = agent_identity(&normalized)?;
                    let scope =
                        agent_add_scope(transaction, &normalized.payload, agent_id, camp_id)?;
                    let kind = normalized.payload.kind.ok_or_else(|| {
                        rule_violation("memory.invalid_input", "add requires kind")
                    })?;
                    validate_kind_for_scope(kind, &scope)?;
                    let candidate = Candidate {
                        scope,
                        kind,
                        body: normalized.payload.body.clone(),
                        body_bytes: normalized.payload.body.len() as i64,
                        retrieval_keys: normalized.payload.retrieval_keys.clone(),
                        review_after: default_review_after(kind),
                    };
                    if normalized.payload.action == "propose" {
                        if candidate.scope.kind != MemoryScopeKind::Companion {
                            return Ok(rejected(
                                "memory.scope_forbidden",
                                "Suggestions must belong to the current assistant",
                            ));
                        }
                        return Ok(match private_proposal(transaction, &actor, &candidate)? {
                            Proposal::Effective(id, rev) => write_effective(id, rev),
                            Proposal::New(id) | Proposal::Pending(id) => {
                                CommandHandlerResult::accepted(
                                    "hearth_review_item_saved",
                                    json!({"outcome":"review_pending","reviewItemId":id}),
                                    Some(EntityReference {
                                        entity_type: "hearth_review_item".to_owned(),
                                        entity_id: id,
                                    }),
                                )
                            }
                            Proposal::Full => rejected(
                                "memory.pending_capacity_exceeded",
                                "This assistant already has 12 pending suggestions",
                            ),
                        });
                    }
                    if candidate.scope.kind == MemoryScopeKind::Companion {
                        if let Some((id, rev)) =
                            active_companion(transaction, agent_id, camp_id, &candidate.body)?
                        {
                            return Ok(write_effective(id, rev));
                        }
                    } else {
                        validate_candidate(transaction, &candidate)?;
                    }
                    enforce_agent_mutation_quota(transaction, run)?;
                    ensure_capacity(
                        transaction,
                        &candidate.scope,
                        candidate.body_bytes,
                        MemoryCreationOrigin::Agent,
                        None,
                    )?;
                    let now = Utc::now().to_rfc3339();
                    let (memory_id, revision_id) = insert_memory(
                        transaction,
                        &candidate,
                        MemoryCreationOrigin::Agent,
                        &actor,
                        None,
                        &now,
                    )?;
                    if candidate.scope.kind == MemoryScopeKind::Companion {
                        clear_matching_private_pending(
                            transaction,
                            agent_id,
                            camp_id,
                            &candidate.body,
                            &now,
                        )?;
                    }
                    append_memory_event(
                        transaction,
                        "memory.agent_created",
                        &memory_id,
                        &normalized,
                        json!({
                            "memoryId": memory_id,
                            "revisionId": revision_id,
                            "scope": candidate.scope.kind,
                            "kind": candidate.kind,
                            "creationOrigin": MemoryCreationOrigin::Agent,
                        }),
                    )?;
                    Ok(write_effective(memory_id, revision_id))
                }
                "revise" => {
                    enforce_agent_mutation_quota(transaction, run)?;
                    validate_agent_revise_target(&normalized.payload)?;
                    let (agent_id, camp_id) = agent_identity(&normalized)?;
                    let target = normalized
                        .payload
                        .target
                        .as_ref()
                        .context("validated revise has no target")?;
                    let memory_id = target.memory_id.as_str();
                    let base_revision_id = target.revision_id.as_str();
                    let Some(record) = load_memory_record(transaction, memory_id)? else {
                        return Ok(rejected("memory.unavailable", "Memory is unavailable"));
                    };
                    if record.lifecycle != "active"
                        || !memory_source_matches_workspace(
                            transaction,
                            camp_id,
                            record.current_source_camp_id.as_deref(),
                        )?
                    {
                        return Ok(rejected("memory.unavailable", "Memory is unavailable"));
                    }
                    if !memory_mutable_by_agent(transaction, &record, agent_id, camp_id)? {
                        return Ok(rejected("memory.unavailable", "Memory is unavailable"));
                    }
                    if !agent_revise_target_matches(&record, &normalized.payload, agent_id) {
                        return Ok(rejected("memory.unavailable", "Memory is unavailable"));
                    }
                    if record.current_revision_id.as_deref() != Some(base_revision_id) {
                        return Ok(rejected(
                            "memory.revision_conflict",
                            "baseRevisionId is not current",
                        ));
                    }
                    if revision_matches(
                        transaction,
                        base_revision_id,
                        &normalized.payload.body,
                        &normalized.payload.retrieval_keys,
                    )? {
                        return Ok(rejected(
                            "memory.no_change",
                            "Memory body and Retrieval Keys are unchanged",
                        ));
                    }
                    ensure_revision_capacity(
                        transaction,
                        &record,
                        normalized.payload.body.len() as i64,
                    )?;
                    let revision_id = Uuid::new_v4().to_string();
                    let now = Utc::now().to_rfc3339();
                    insert_revision(
                        transaction,
                        NewRevision {
                            id: &revision_id,
                            memory_id,
                            body: &normalized.payload.body,
                            retrieval_keys: &normalized.payload.retrieval_keys,
                            actor: &actor,
                            created_from_hearth_review_item_id: None,
                            created_at: &now,
                        },
                    )?;
                    let kind = record.kind.context("active Memory has no Kind")?;
                    transaction.execute(
                        r#"
                        UPDATE memory
                        SET current_revision_id = ?2, review_after = ?3,
                            version = version + 1, updated_at = ?4
                        WHERE id = ?1
                        "#,
                        params![memory_id, revision_id, default_review_after(kind), now],
                    )?;
                    refresh_memory_fts(transaction, memory_id)?;
                    append_memory_event(
                        transaction,
                        "memory.agent_revised",
                        memory_id,
                        &normalized,
                        json!({
                            "memoryId": memory_id,
                            "revisionId": revision_id,
                            "previousRevisionId": base_revision_id,
                        }),
                    )?;
                    Ok(CommandHandlerResult::applied(
                        "memory_write_applied",
                        json!({
                            "outcome": "effective",
                            "memoryId": memory_id,
                            "revisionId": revision_id,
                        }),
                        Some(EntityReference {
                            entity_type: "memory".to_string(),
                            entity_id: memory_id.to_string(),
                        }),
                    ))
                }
                _ => Ok(rejected(
                    "memory.invalid_input",
                    "action must be add, propose or revise",
                )),
            }
        })
    }
}

#[cfg(test)]
pub(crate) fn s0a2_seed_memories(db: &mut Database, agents: usize, per_agent: usize) -> Result<()> {
    // Deterministic synthetic bytes/IDs. Keep foreign keys and triggers enabled.
    assert!((1..=32).contains(&per_agent));
    let tx = db.connection_mut().transaction()?;
    {
        let now = "2023-01-01T00:00:00Z";
        let actor = RevisionActor {
            kind: MemoryRevisionActorKind::User,
            actor_id: crate::current_user::CURRENT_USER_ID.into(),
            source_camp_id: None,
            source_agent_run_id: None,
            source_execution_epoch: None,
        };
        let mut profile = tx.prepare("INSERT INTO agent_profile(uuid,id,slug,display_name,accent,created_at,updated_at,runtime_binding_revision)
            VALUES (?1,?1,?1,?1,'blue',?2,?2,?1)")?;
        let mut memory = tx.prepare("INSERT INTO memory(id,scope_kind,kind,creation_origin,companion_agent_id,lifecycle_status,current_revision_id,review_after,version,created_at,updated_at)
            VALUES (?1,'companion','lesson','user',?2,'active',?3,?4,2,?5,?5)")?;
        let mut fts = tx.prepare("INSERT INTO memory_fts(memory_id,revision_id,retrieval_keys,body) VALUES (?1,?2,?3,?4)")?;
        for a in 0..agents {
            let agent = format!("bench-agent-{a:04}");
            profile.execute(params![agent, now])?;
            for n in 0..per_agent {
                let id = format!("bench-m-{a:04}-{n:03}");
                let old = format!("{id}-r0");
                let rev = format!("{id}-r1");
                let body = format!("计划 planning notebook {a:04} topic {n:03}.");
                let keys = vec!["计划".to_owned(), format!("topic {n:03}")];
                insert_revision(
                    &tx,
                    NewRevision {
                        id: &old,
                        memory_id: &id,
                        body: "Previous notebook entry.",
                        retrieval_keys: &["earlier".into()],
                        actor: &actor,
                        created_from_hearth_review_item_id: None,
                        created_at: now,
                    },
                )?;
                insert_revision(
                    &tx,
                    NewRevision {
                        id: &rev,
                        memory_id: &id,
                        body: &body,
                        retrieval_keys: &keys,
                        actor: &actor,
                        created_from_hearth_review_item_id: None,
                        created_at: now,
                    },
                )?;
                let review = if n % 2 == 0 {
                    "2000-01-01T00:00:00Z"
                } else {
                    "2100-01-01T00:00:00Z"
                };
                memory.execute(params![id, agent, rev, review, now])?;
                fts.execute(params![id, rev, keys.join(" "), body])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod companion_suggestion_tests {
    use super::*;
    use crate::{application::user_command_envelope, test_support::seeded_runtime_database_owned};
    use CompanionCandidateState::{Effective, Full, New, Pending};

    const AGENT: &str = "agent_1";

    fn source(db: &Database, camp: &str) -> Result<()> {
        let c = db.connection();
        let t = "2026-01-01T00:00:00Z";
        c.execute(
            "INSERT INTO camp(id,title,project_binding_kind,project_path,created_at,updated_at)
            VALUES (?1,'Source','directory','/shared',?2,?2)",
            params![camp, t],
        )?;
        c.execute(
            "INSERT INTO camp_member(camp_id,agent_id,status,joined_at)
            VALUES (?1,?2,'active',?3)",
            params![camp, AGENT, t],
        )?;
        c.execute(
            "INSERT INTO conversation(id,camp_id,agent_id,created_at,updated_at)
            VALUES (?1,?1,?2,?3,?3)",
            params![camp, AGENT, t],
        )?;
        c.execute("INSERT INTO camp_turn(id,camp_id,trigger_type,trigger_id,status,created_at,updated_at,ended_at)
            VALUES (?1,?1,'system_event',?1,'completed',?2,?2,?2)", params![camp,t])?;
        c.execute("INSERT INTO agent_run(id,camp_turn_id,conversation_id,initial_camp_context_through_sequence,
            initial_conversation_context_through_sequence,responsibility_key,start_reason,purpose,completion_role,
            effective_config_json,status,idempotency_key,execution_epoch,created_at,updated_at,ended_at)
            VALUES (?1,?1,?1,0,0,?1,'initial','reply','required','{}','succeeded',?1,1,?2,?2,?2)",
            params![camp,t])?;
        Ok(())
    }

    fn state(db: &Database, camp: &str, body: &str) -> Result<CompanionCandidateState> {
        companion_candidate_state(db.connection(), AGENT, camp, body)
    }

    fn propose(db: &mut Database, camp: &str, body: &str) -> Result<Option<String>> {
        MemoryService::default().propose_companion_candidate(
            db,
            AGENT,
            camp,
            camp,
            1,
            MemoryKind::Preference,
            body,
        )
    }

    fn accept(db: &mut Database, id: &str, edit: Option<&str>) -> Result<String> {
        Ok(MemoryService::default()
            .accept_hearth_review_item(
                db,
                &user_command_envelope(
                    Uuid::new_v4().to_string(),
                    AcceptHearthReviewItemCommand {
                        review_item_id: id.to_owned(),
                        expected_review_item_version: 1,
                        final_body: edit.map(str::to_owned),
                        final_retrieval_keys: None,
                    },
                ),
            )?
            .result
            .code)
    }

    fn item(db: &Database, id: &str) -> Result<HearthReviewItemView> {
        MemoryService::default()
            .list_hearth_review_items(db)?
            .into_iter()
            .find(|item| item.review_item_id == id)
            .context("expected review item")
    }

    #[test]
    fn full_queue_distinguishes_first_repeat_and_effective_and_releases_orphan_slots() -> Result<()>
    {
        let mut db = seeded_runtime_database_owned();
        for camp in ["a", "b", "c", "d"] {
            source(&db, camp)?;
        }
        let effective = "I prefer amber";
        let published = propose(&mut db, "d", effective)?.unwrap();
        assert_eq!(
            accept(&mut db, &published, None)?,
            "hearth_review_item_accepted"
        );
        for camp in ["a", "b", "c"] {
            for n in 0..4 {
                let body = format!("Notebook {camp} entry {n}");
                assert!(propose(&mut db, camp, &body)?.is_some());
            }
        }
        assert_eq!(state(&db, "d", "Unseen candidate")?, Full);
        assert!(propose(&mut db, "d", "Unseen candidate")?.is_none());
        assert!(matches!(state(&db, "d", "Notebook a entry 0")?, Pending {
            source_camp_id, source_agent_run_id, source_execution_epoch: 1, ..
        } if source_camp_id == "a" && source_agent_run_id == "a"));
        assert!(propose(&mut db, "d", "Notebook a entry 0")?.is_none());
        assert!(matches!(state(&db, "d", effective)?, Effective { .. }));
        db.connection().execute(
            "UPDATE camp SET deletion_operation_id='delete-a' WHERE id='a'",
            [],
        )?;
        assert_eq!(state(&db, "d", "Unseen candidate")?, New);
        assert_eq!(state(&db, "d", "Notebook a entry 0")?, New);
        assert!(propose(&mut db, "d", "Unseen candidate")?.is_some());
        Ok(())
    }

    #[test]
    fn deleted_thread_orphan_stays_dismissible_after_reproposal_and_publication() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        source(&db, "old")?;
        source(&db, "new")?;
        let body = "I prefer cobalt";
        let orphan = propose(&mut db, "old", body)?.unwrap();
        // Review rows deliberately outlive their source objects.
        db.connection().execute_batch(
            "DELETE FROM agent_run WHERE id='old';
            DELETE FROM camp_turn WHERE id='old'; DELETE FROM conversation WHERE id='old';
            DELETE FROM camp_member WHERE camp_id='old'; DELETE FROM camp WHERE id='old';",
        )?;
        assert_eq!(state(&db, "new", body)?, New);
        let stale = item(&db, &orphan)?;
        assert!(stale.stale && stale.status == "pending" && stale.invalidation_reason.is_none());
        assert_eq!(accept(&mut db, &orphan, None)?, "memory.unavailable");
        let fresh = propose(&mut db, "new", body)?.unwrap();
        assert_ne!(fresh, orphan);
        assert!(!item(&db, &fresh)?.stale);
        assert_eq!(
            accept(&mut db, &fresh, None)?,
            "hearth_review_item_accepted"
        );
        assert_eq!(item(&db, &orphan)?.version, 1);
        let dismiss = MemoryService::default().reject_hearth_review_item(
            &mut db,
            &user_command_envelope(
                Uuid::new_v4().to_string(),
                RejectHearthReviewItemCommand {
                    review_item_id: orphan.clone(),
                    expected_review_item_version: 1,
                },
            ),
        )?;
        assert_eq!(dismiss.result.code, "hearth_review_item_rejected");
        assert_eq!(item(&db, &orphan)?.status, "rejected");
        Ok(())
    }

    #[test]
    fn removing_proposing_assistant_marks_card_stale_without_fabricating_rejection() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        source(&db, "source")?;
        let body = "I prefer green";
        let id = propose(&mut db, "source", body)?.unwrap();
        db.connection().execute(
            "UPDATE agent_profile SET profile_status='removed',removed_at=?1 WHERE id=?2",
            params!["2026-01-02T00:00:00Z", AGENT],
        )?;
        assert_eq!(state(&db, "source", body)?, New);
        assert_eq!(accept(&mut db, &id, None)?, "memory.member_not_found");
        let view = item(&db, &id)?;
        assert!(view.stale && view.status == "pending" && view.invalidation_reason.is_none());
        Ok(())
    }

    #[test]
    fn edited_approval_settles_only_edited_body_and_original_can_be_proposed_again() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        source(&db, "first")?;
        source(&db, "second")?;
        let original = "I prefer black tea";
        let edited = "I prefer green tea";
        let id = propose(&mut db, "first", original)?.unwrap();
        assert_eq!(
            accept(&mut db, &id, Some(edited))?,
            "hearth_review_item_accepted"
        );
        assert_eq!(item(&db, &id)?.edited_before_acceptance, Some(true));
        assert!(matches!(state(&db, "second", edited)?, Effective { .. }));
        assert_eq!(state(&db, "second", original)?, New);
        assert_ne!(propose(&mut db, "second", original)?.unwrap(), id);
        Ok(())
    }

    #[test]
    fn failed_approval_at_memory_capacity_keeps_original_pending_card_and_version() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        source(&db, "source")?;
        let body = "Keep project notes concise";
        let id = propose(&mut db, "source", body)?.unwrap();
        for n in 0..COMPANION_MAX_COUNT {
            let cmd = CreateMemoryCommand {
                scope: MemoryScopeKind::Companion,
                kind: MemoryKind::Agreement,
                body: format!("Saved agreement number {n}"),
                retrieval_keys: vec![format!("agreement {n}")],
                companion_agent_id: Some(AGENT.to_owned()),
                relationship_agent_ids: vec![],
                direction: None,
                directed_actor_agent_id: None,
                review_after: None,
            };
            assert_eq!(
                MemoryService::default()
                    .create(
                        &mut db,
                        &user_command_envelope(Uuid::new_v4().to_string(), cmd)
                    )?
                    .result
                    .code,
                "memory_created"
            );
        }
        assert_eq!(accept(&mut db, &id, None)?, "memory.capacity_exceeded");
        let card = item(&db, &id)?;
        assert!(!card.stale && card.status == "pending" && card.version == 1);
        assert_eq!(card.candidate_body.as_deref(), Some(body));
        assert!(
            matches!(state(&db, "source", body)?, Pending { review_item_id, .. } if review_item_id == id)
        );
        Ok(())
    }
}

#[cfg(test)]
mod memory_s0a2 {
    use super::*;
    use crate::test_support::{OwnedTestDatabase, seeded_runtime_database_owned};
    use std::{hint::black_box, path::PathBuf, time::Instant};

    // A closed, checkpointed template; each timed invocation gets its own
    // fresh production-like WAL/NORMAL connection. Not a cold OS-cache claim.
    struct Template {
        file: PathBuf,
        _guard: OwnedTestDatabase,
    }
    struct Copy {
        db: Database,
        _guard: OwnedTestDatabase,
    }

    impl Template {
        fn new(agents: usize, per_agent: usize, extras: bool) -> Result<Self> {
            let mut db = seeded_runtime_database_owned();
            s0a2_seed_memories(&mut db, agents, per_agent)?;
            if extras {
                add_edge_cases(&mut db)?;
            }
            db.connection()
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
            let file = db.path().to_owned();
            db.close();
            Ok(Self { file, _guard: db })
        }
        fn copy(&self) -> Result<Copy> {
            let mut guard = seeded_runtime_database_owned();
            let target = guard.path().to_owned();
            guard.close();
            std::fs::copy(&self.file, &target)?;
            let db = Database::open(guard.directory())?;
            Ok(Copy { db, _guard: guard })
        }
    }

    fn add_edge_cases(db: &mut Database) -> Result<()> {
        let tx = db.connection_mut().transaction()?;
        tx.execute_batch("UPDATE memory SET lifecycle_status='retired', retired_at='2023-01-02T00:00:00Z'
              WHERE id='bench-m-0000-000';
            UPDATE memory SET scope_kind=NULL,kind=NULL,creation_origin=NULL,companion_agent_id=NULL,
              lifecycle_status='forgotten',current_revision_id=NULL,review_after=NULL,forgotten_at='2023-01-02T00:00:00Z'
              WHERE id='bench-m-0000-001';
            DELETE FROM memory_revision_retrieval_key WHERE revision_id IN ('bench-m-0000-001-r0','bench-m-0000-001-r1');
            UPDATE memory_revision SET body=NULL,body_utf8_bytes=NULL,body_digest=NULL,actor_kind=NULL,actor_id=NULL,
              cleared_at='2023-01-02T00:00:00Z' WHERE memory_id='bench-m-0000-001';
            INSERT INTO memory_supersession VALUES
              ('bench-m-0000-000','bench-m-0001-002','2023-01-02T00:00:00Z'),
              ('bench-m-0000-000','bench-m-0000-002','2023-01-02T00:00:00Z'),
              ('bench-m-0001-000','bench-m-0001-002','2023-01-02T00:00:00Z');
            UPDATE memory SET scope_kind='relationship',companion_agent_id=NULL,
              relationship_agent_low_id='bench-agent-0000',relationship_agent_high_id='bench-agent-0001',
              relationship_direction='directed',directed_actor_agent_id='bench-agent-0000',
              creation_origin='agent' WHERE id='bench-m-0000-002';
            UPDATE memory SET scope_kind='relationship',companion_agent_id=NULL,
              relationship_agent_low_id='bench-agent-0000',relationship_agent_high_id='bench-agent-0002',
              relationship_direction='mutual' WHERE id='bench-m-0000-003';
            UPDATE memory SET scope_kind='hearth',companion_agent_id=NULL WHERE id='bench-m-0001-003';")?;
        for id in ["bench-m-0000-000", "bench-m-0000-001"] {
            refresh_memory_fts(&tx, id)?;
        }
        tx.commit()?;
        Ok(())
    }

    fn sample<O>(
        name: &str,
        template: &Template,
        mut warm: impl FnMut(&mut Database) -> Result<()>,
        mut work: impl FnMut(&mut Database) -> Result<O>,
        mut check: impl FnMut(&Database, O) -> Result<()>,
    ) -> Result<()> {
        let mut ns = Vec::with_capacity(31);
        for i in 0..34 {
            let mut input = template.copy()?;
            warm(&mut input.db)?;
            let start = Instant::now();
            let out = black_box(work(black_box(&mut input.db))?);
            let dt = start.elapsed().as_nanos();
            check(&input.db, out)?;
            if i >= 3 {
                ns.push(dt);
            }
        }
        eprintln!("{name} raw_ns={ns:?}");
        ns.sort_unstable();
        eprintln!("{name} p50_ns={} p95_ns={}", ns[15], ns[29]);
        Ok(())
    }

    fn legacy_list(db: &Database) -> Result<MemoryListView> {
        let mut stmt = db
            .connection()
            .prepare("SELECT id FROM memory ORDER BY created_at DESC,id")?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut memories = Vec::with_capacity(ids.len());
        for id in ids {
            memories.push(
                MemoryService::default()
                    .get(db, &id)?
                    .context("missing legacy memory")?,
            );
        }
        Ok(MemoryListView {
            memories,
            capacities: reference_capacity_views(db.connection())?,
        })
    }

    fn list_bytes(list: &MemoryListView) -> Result<Vec<u8>> {
        // current_source_camp_id is intentionally skipped by serde but belongs
        // to internal authorization. Check it as well as the entire public tree.
        let source: Vec<_> = list
            .memories
            .iter()
            .map(|m| m.current_source_camp_id.as_deref())
            .collect();
        Ok(serde_json::to_vec(&(list, source))?)
    }

    type Corpus = Vec<(String, String, String, String)>;
    fn fts_facts(c: &Connection) -> Result<(Corpus, Vec<String>, String, i64, Option<String>)> {
        let corpus = c.prepare("SELECT memory_id,revision_id,retrieval_keys,body FROM memory_fts ORDER BY memory_id,revision_id")?
            .query_map([], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let hits = c.prepare("SELECT memory_id FROM memory_fts WHERE memory_fts MATCH '\"planning\"' ORDER BY bm25(memory_fts),memory_id")?
            .query_map([],|r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        let (status,version,diagnostic) = c.query_row("SELECT status,index_version,diagnostic_code FROM memory_search_state WHERE singleton=1",[],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        Ok((corpus, hits, status, version, diagnostic))
    }

    #[test]
    #[ignore = "berobox release timing; no wall-clock CI threshold"]
    fn s0a2_fts_rebuild() -> Result<()> {
        for agents in [100, 300, 1000] {
            let t = Template::new(agents, 10, false)?;
            let (corpus, hits, _, version, _) = fts_facts(t.copy()?.db.connection())?;
            assert_eq!(hits.len(), agents * 10);
            sample(
                &format!("s0a2_fts_rebuild n={} fresh_connection", agents * 10),
                &t,
                |_| Ok(()),
                rebuild_memory_search_index,
                |db, ()| {
                    let got = fts_facts(db.connection())?;
                    assert!(got.0 == corpus, "full FTS corpus differs");
                    assert!(got.1 == hits, "quoted FTS ranking differs");
                    assert_eq!(got.2, "ready");
                    assert_eq!(got.3, version + 1);
                    assert!(got.4.is_none());
                    Ok(())
                },
            )?;
        }
        Ok(())
    }

    #[test]
    #[ignore = "berobox release timing; no wall-clock CI threshold"]
    fn s0a2_capacity() -> Result<()> {
        for (agents, per_agent) in [(1000, 10), (500, 20)] {
            let t = Template::new(agents, per_agent, false)?;
            let expected =
                serde_json::to_vec(&reference_capacity_views(t.copy()?.db.connection())?)?;
            for warm in [false, true] {
                sample(
                    &format!("s0a2_capacity scopes={agents} warm={warm}"),
                    &t,
                    |db| {
                        if warm {
                            black_box(capacity_views(db.connection())?);
                        }
                        Ok(())
                    },
                    |db| capacity_views(db.connection()),
                    |_, got| {
                        assert!(
                            serde_json::to_vec(&got)? == expected,
                            "capacity views differ"
                        );
                        Ok(())
                    },
                )?;
            }
        }
        Ok(())
    }

    #[test]
    #[ignore = "berobox release timing; no wall-clock CI threshold"]
    fn s0a2_full_memory_list() -> Result<()> {
        let t = Template::new(1000, 10, true)?;
        let expected = list_bytes(&legacy_list(&t.copy()?.db)?)?;
        for warm in [false, true] {
            sample(
                &format!("s0a2_full_memory_list n=10000 warm={warm}"),
                &t,
                |db| {
                    if warm {
                        black_box(MemoryService::default().list(db)?);
                    }
                    Ok(())
                },
                |db| MemoryService::default().list(db),
                |_, got| {
                    assert!(list_bytes(&got)? == expected, "batch/get list differs");
                    Ok(())
                },
            )?;
        }
        Ok(())
    }

    #[test]
    fn batch_parity_and_failed_rebuild_rollback() -> Result<()> {
        let mut db = seeded_runtime_database_owned();
        s0a2_seed_memories(&mut db, 3, 4)?;
        add_edge_cases(&mut db)?;
        let expected = legacy_list(&db)?;
        let got = MemoryService::default().list(&db)?;
        assert!(
            list_bytes(&got)? == list_bytes(&expected)?,
            "batch/get list differs"
        );
        let empty = got
            .capacities
            .iter()
            .find(|v| v.scope_key == "relationship-applicable:bench-agent-0001")
            .unwrap();
        assert_eq!(empty.active_count, 0);
        // Simulate a stale populated index and failure *after* repopulation.
        db.connection().execute_batch(
            "DELETE FROM memory_fts WHERE memory_id='bench-m-0002-000';
            CREATE TEMP TRIGGER injected_rebuild_failure BEFORE UPDATE ON memory_search_state
            BEGIN SELECT RAISE(ABORT,'injected rebuild failure'); END;",
        )?;
        let before = fts_facts(db.connection())?;
        assert!(rebuild_memory_search_index(&mut db).is_err());
        assert!(
            fts_facts(db.connection())? == before,
            "failed rebuild changed FTS or state"
        );
        // Structurally legal, but an invalid byte count for this active body.
        db.connection().execute(
            "UPDATE memory_revision SET body_utf8_bytes=1 WHERE id='bench-m-0002-000-r1'",
            [],
        )?;
        let err = reference_capacity_views(db.connection())
            .unwrap_err()
            .to_string();
        assert_eq!(
            capacity_views(db.connection()).unwrap_err().to_string(),
            err
        );
        assert_eq!(
            MemoryService::default().list(&db).unwrap_err().to_string(),
            err
        );
        Ok(())
    }
}
