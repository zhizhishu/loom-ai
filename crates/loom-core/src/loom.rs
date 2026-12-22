//! LOOM orchestration. Plans, tasks and dependency edges are read-only facts for one
//! Mission; every query is scoped by `missionId`. The write paths are [`plan_import`],
//! [`task_release`], [`claim_acquire`] and [`candidate_record`], each one Mission, one
//! transaction.
/// The persistent automation authority of one Plan: the approved policy, the assistant stage
/// verdicts, and the dispatch/budget ledger. Split out of this module because nothing in it may
/// set the Owner's own `ACCEPTED` verdict — that stays in [`review_record`].
pub mod control;
#[cfg(all(test, feature = "extended-tests"))]
mod control_tests;
pub(crate) mod pptx_preview;
pub(crate) mod thread_workspace_files;
pub(crate) mod remote_artifact;
/// The bytes of a registered local artifact, archived so a later verification re-reads what was
/// registered instead of whatever the workspace file holds now.
pub(crate) mod snapshot;
/// The pure watchdog decision table ported from Mikka `lib/factory/watchdog.ts`: what a sweep
/// should do for one observed Task, judged against an explicit `now` and no I/O of its own.
pub(crate) mod watchdog;

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::db::Database;
use crate::managed_blob::{GC_OWNER_EXECUTION_LIFECYCLE, ManagedBlobStore, attach_gc_candidate};

/// LOOM control-plane task state machine: DRAFT → READY → BLOCKED → IN_REVIEW → DONE / CANCELED.
/// The persisted literals stay uppercase; the wire shape is the contract's lowercase one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomTaskStatus {
    Draft,
    Ready,
    Blocked,
    InReview,
    Done,
    Canceled,
}

impl LoomTaskStatus {
    fn parse(raw: &str) -> Result<Self> {
        match raw {
            "DRAFT" => Ok(Self::Draft),
            "READY" => Ok(Self::Ready),
            "BLOCKED" => Ok(Self::Blocked),
            "IN_REVIEW" => Ok(Self::InReview),
            "DONE" => Ok(Self::Done),
            "CANCELED" => Ok(Self::Canceled),
            other => anyhow::bail!("LOOM task has an unknown status {other}"),
        }
    }
}

/// Dependency release conditions: the upstream Task is done, or its artifact was accepted.
/// The persisted literals stay uppercase; the wire shape is the contract's lowercase one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomDependencyCondition {
    TaskDone,
    ArtifactAccepted,
}

impl LoomDependencyCondition {
    fn parse(raw: &str) -> Result<Self> {
        match raw {
            "TASK_DONE" => Ok(Self::TaskDone),
            "ARTIFACT_ACCEPTED" => Ok(Self::ArtifactAccepted),
            other => anyhow::bail!("LOOM dependency has an unknown condition {other}"),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::TaskDone => "TASK_DONE",
            Self::ArtifactAccepted => "ARTIFACT_ACCEPTED",
        }
    }
}

/// One acceptance criterion on the wire; `criterionId` is the stable identity every
/// verdict binds to, never the array position.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomAcceptanceCriterion {
    pub criterion_id: String,
    pub text: String,
}

/// Acceptance criteria snapshot: the Plan defines the version and every Task of the
/// Plan inherits the same one, so a verdict can be bound to a frozen version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomAcceptanceCriteriaSnapshot {
    pub version: String,
    pub criteria: Vec<LoomAcceptanceCriterion>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomPlan {
    pub plan_id: String,
    pub mission_id: String,
    pub goal: String,
    pub acceptance_criteria: LoomAcceptanceCriteriaSnapshot,
    pub created_at: String,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomTask {
    pub task_id: String,
    pub plan_id: String,
    pub title: String,
    pub description: String,
    pub assignee_agent_id: Option<String>,
    pub status: LoomTaskStatus,
    pub acceptance_criteria: LoomAcceptanceCriteriaSnapshot,
    pub blocked_reason: Option<String>,
    /// Node this task is pinned to. Empty means it is not pinned and must not
    /// be treated as assigned to a remote machine.
    #[serde(default)]
    pub execution_host_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub revision: i64,
}

/// Frozen release trace: written once when a dependency first resolves and never
/// upgraded afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomDependencyResolution {
    pub resolved_at: String,
    pub upstream_task_revision: i64,
    pub candidate_id: Option<String>,
    pub review_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomDependency {
    pub dependency_id: String,
    pub plan_id: String,
    pub upstream_task_id: String,
    pub downstream_task_id: String,
    pub condition: LoomDependencyCondition,
    pub resolved_artifact_id: Option<String>,
    pub resolution: Option<LoomDependencyResolution>,
    pub created_at: String,
}

/// Read input for every LOOM query; `missionId` is the only scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MissionScopeInput {
    pub mission_id: String,
}

fn scoped_mission(mission_id: &str) -> Result<&str> {
    anyhow::ensure!(
        !mission_id.trim().is_empty(),
        "LOOM queries require a missionId"
    );
    Ok(mission_id)
}

/// Persisted acceptance criteria are `{criterionId,text}` rows; the read model adds the
/// Plan-level version every Task inherits to form the snapshot.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredCriterion {
    criterion_id: String,
    text: String,
}

fn criteria_snapshot(
    raw: &str,
    version: &str,
    owner: &str,
) -> Result<LoomAcceptanceCriteriaSnapshot> {
    let stored: Vec<StoredCriterion> = serde_json::from_str(raw).with_context(|| {
        format!("{owner} acceptance criteria are not a list of {{criterionId,text}} rows")
    })?;
    Ok(LoomAcceptanceCriteriaSnapshot {
        version: version.to_string(),
        criteria: stored
            .into_iter()
            .map(|criterion| LoomAcceptanceCriterion {
                criterion_id: criterion.criterion_id,
                text: criterion.text,
            })
            .collect(),
    })
}

/// A frozen release trace exists only once the database recorded both the release
/// moment and the upstream revision; a half-written trace is not a release.
fn resolution(
    resolved_at: Option<String>,
    upstream_task_revision: Option<i64>,
    candidate_id: Option<String>,
    review_id: Option<String>,
) -> Option<LoomDependencyResolution> {
    let resolved_at = resolved_at?;
    let upstream_task_revision = upstream_task_revision?;
    Some(LoomDependencyResolution {
        resolved_at,
        upstream_task_revision,
        candidate_id,
        review_id,
    })
}

/// The authoritative plan for one Mission, if orchestration was configured.
pub fn plan_get(database: &Database, mission_id: &str) -> Result<Option<LoomPlan>> {
    let mission_id = scoped_mission(mission_id)?;
    let row: Option<(String, String, String, String, String, String, i64)> = database
        .connection()
        .query_row(
            "SELECT plan_id, mission_id, goal, acceptance_criteria_json,
                    acceptance_criteria_version, created_at, revision
             FROM loom_plan WHERE mission_id=?1",
            [mission_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    row.map(
        |(
            plan_id,
            mission_id,
            goal,
            acceptance_criteria_json,
            acceptance_criteria_version,
            created_at,
            revision,
        )| {
            Ok(LoomPlan {
                acceptance_criteria: criteria_snapshot(
                    &acceptance_criteria_json,
                    &acceptance_criteria_version,
                    &plan_id,
                )?,
                plan_id,
                mission_id,
                goal,
                created_at,
                revision,
            })
        },
    )
    .transpose()
}

/// Every Task of the Mission's plan, in creation order.
pub fn tasks_list(database: &Database, mission_id: &str) -> Result<Vec<LoomTask>> {
    let mission_id = scoped_mission(mission_id)?;
    let rows = database
        .connection()
        .prepare(
            "SELECT task.task_id, task.plan_id, task.title, task.description,
                    task.assignee_agent_id, task.status, task.acceptance_criteria_json,
                    plan.acceptance_criteria_version, task.blocked_reason, task.created_at,
                    task.updated_at, task.revision, task.execution_host_id
             FROM loom_task AS task
             JOIN loom_plan AS plan ON plan.plan_id=task.plan_id
             WHERE plan.mission_id=?1
             ORDER BY task.created_at, task.task_id",
        )?
        .query_map([mission_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, i64>(11)?,
                row.get::<_, Option<String>>(12)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(
            |(
                task_id,
                plan_id,
                title,
                description,
                assignee_agent_id,
                status,
                acceptance_criteria_json,
                acceptance_criteria_version,
                blocked_reason,
                created_at,
                updated_at,
                revision,
                execution_host_id,
            )| {
                Ok(LoomTask {
                    status: LoomTaskStatus::parse(&status)?,
                    acceptance_criteria: criteria_snapshot(
                        &acceptance_criteria_json,
                        &acceptance_criteria_version,
                        &task_id,
                    )?,
                    task_id,
                    plan_id,
                    title,
                    description,
                    assignee_agent_id,
                    blocked_reason,
                    execution_host_id,
                    created_at,
                    updated_at,
                    revision,
                })
            },
        )
        .collect()
}

/// Every dependency edge of the Mission's plan, in creation order.
pub fn dependencies_list(database: &Database, mission_id: &str) -> Result<Vec<LoomDependency>> {
    let mission_id = scoped_mission(mission_id)?;
    let rows = database
        .connection()
        .prepare(
            "SELECT dependency.dependency_id, dependency.plan_id, dependency.upstream_task_id,
                    dependency.downstream_task_id, dependency.condition,
                    dependency.resolved_artifact_id, dependency.resolved_at,
                    dependency.upstream_task_revision, dependency.candidate_id,
                    dependency.review_id, dependency.created_at
             FROM loom_dependency AS dependency
             JOIN loom_plan AS plan ON plan.plan_id=dependency.plan_id
             WHERE plan.mission_id=?1
             ORDER BY dependency.created_at, dependency.dependency_id",
        )?
        .query_map([mission_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<i64>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
                row.get::<_, String>(10)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(
            |(
                dependency_id,
                plan_id,
                upstream_task_id,
                downstream_task_id,
                condition,
                resolved_artifact_id,
                resolved_at,
                upstream_task_revision,
                candidate_id,
                review_id,
                created_at,
            )| {
                Ok(LoomDependency {
                    condition: LoomDependencyCondition::parse(&condition)?,
                    resolution: resolution(
                        resolved_at,
                        upstream_task_revision,
                        candidate_id,
                        review_id,
                    ),
                    dependency_id,
                    plan_id,
                    upstream_task_id,
                    downstream_task_id,
                    resolved_artifact_id,
                    created_at,
                })
            },
        )
        .collect()
}

/// Import input: one Mission gains exactly one Plan with its Task set and DAG edges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomPlanImportInput {
    pub mission_id: String,
    pub goal: String,
    pub acceptance_criteria_version: String,
    pub criteria: Vec<LoomPlanImportCriterion>,
    pub tasks: Vec<LoomPlanImportTask>,
    pub dependencies: Vec<LoomPlanImportDependency>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomPlanImportCriterion {
    pub criterion_id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomPlanImportTask {
    pub task_id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub assignee_agent_id: Option<String>,
    /// Task-scoped acceptance criteria. When absent, the plan-level snapshot is inherited for
    /// compatibility; multi-task plans should provide criteria that name only this task's outputs.
    #[serde(default)]
    pub acceptance_criteria: Option<Vec<LoomPlanImportCriterion>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomPlanImportDependency {
    pub upstream_task_id: String,
    pub downstream_task_id: String,
    /// Defaults to `TASK_DONE`.
    #[serde(default)]
    pub condition: Option<LoomDependencyCondition>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomPlanImportResult {
    pub plan_id: String,
    pub mission_id: String,
    pub acceptance_criteria_version: String,
    pub task_ids: Vec<String>,
    pub dependency_ids: Vec<String>,
}

/// Rejection of a LOOM plan import; `code` is the stable error code the Host returns.
#[derive(Debug)]
pub struct LoomPlanImportError {
    code: &'static str,
    message: String,
}

impl LoomPlanImportError {
    fn rejection(code: &'static str, message: impl Into<String>) -> anyhow::Error {
        anyhow::Error::new(Self {
            code,
            message: message.into(),
        })
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl std::fmt::Display for LoomPlanImportError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for LoomPlanImportError {}

const LOOM_INVALID_INPUT: &str = "LOOM_INVALID_INPUT";
const LOOM_MISSION_NOT_FOUND: &str = "LOOM_MISSION_NOT_FOUND";
const LOOM_PLAN_EXISTS: &str = "LOOM_PLAN_EXISTS";
const LOOM_TASK_DUPLICATE: &str = "LOOM_TASK_DUPLICATE";
const LOOM_TASK_EXISTS: &str = "LOOM_TASK_EXISTS";
const LOOM_CRITERION_DUPLICATE: &str = "LOOM_CRITERION_DUPLICATE";
const LOOM_DEPENDENCY_TASK_MISSING: &str = "LOOM_DEPENDENCY_TASK_MISSING";
const LOOM_DEPENDENCY_SELF: &str = "LOOM_DEPENDENCY_SELF";
const LOOM_DEPENDENCY_DUPLICATE: &str = "LOOM_DEPENDENCY_DUPLICATE";
const LOOM_DAG_CYCLE: &str = "LOOM_DAG_CYCLE";
const LOOM_PLAN_NOT_FOUND: &str = "LOOM_PLAN_NOT_FOUND";
const LOOM_TASK_NOT_FOUND: &str = "LOOM_TASK_NOT_FOUND";
const LOOM_TASK_NOT_DRAFT: &str = "LOOM_TASK_NOT_DRAFT";
const LOOM_TASK_RELEASE_NOT_AUTHORIZED: &str = "LOOM_TASK_RELEASE_NOT_AUTHORIZED";
const LOOM_TASK_NOT_READY: &str = "LOOM_TASK_NOT_READY";
const LOOM_DEPENDENCY_UNRELEASED: &str = "LOOM_DEPENDENCY_UNRELEASED";
const LOOM_CLAIM_HELD: &str = "LOOM_CLAIM_HELD";
const LOOM_CLAIM_ASSIGNEE: &str = "LOOM_CLAIM_ASSIGNEE";
const LOOM_CLAIM_COMMAND_REUSED: &str = "LOOM_CLAIM_COMMAND_REUSED";
const LOOM_REMOTE_TARGET_UNAVAILABLE: &str = "LOOM_REMOTE_TARGET_UNAVAILABLE";
const LOOM_CLAIM_ABSENT: &str = "LOOM_CLAIM_ABSENT";
const LOOM_CLAIM_EXPIRED: &str = "LOOM_CLAIM_EXPIRED";
const LOOM_CLAIM_AGENT_RUN_MISMATCH: &str = "LOOM_CLAIM_AGENT_RUN_MISMATCH";
const LOOM_CLAIM_FENCE_STALE: &str = "LOOM_CLAIM_FENCE_STALE";
const LOOM_ACCEPTANCE_CRITERIA_VERSION_MISMATCH: &str = "LOOM_ACCEPTANCE_CRITERIA_VERSION_MISMATCH";
const LOOM_CANDIDATE_COMMAND_REUSED: &str = "LOOM_CANDIDATE_COMMAND_REUSED";
const LOOM_CANDIDATE_PREVIOUS_INVALID: &str = "LOOM_CANDIDATE_PREVIOUS_INVALID";
const LOOM_CANDIDATE_NOT_FOUND: &str = "LOOM_CANDIDATE_NOT_FOUND";
/// A verdict — human or internal — can only judge the Task's newest Candidate. An older one was
/// already superseded by a rework, so finishing the Task on it would settle evidence that the
/// rework replaced.
const LOOM_CANDIDATE_STALE: &str = "LOOM_CANDIDATE_STALE";
const LOOM_TASK_NOT_IN_REVIEW: &str = "LOOM_TASK_NOT_IN_REVIEW";
const LOOM_REVIEW_EXISTS: &str = "LOOM_REVIEW_EXISTS";
const LOOM_REVIEW_CRITERIA_INCOMPLETE: &str = "LOOM_REVIEW_CRITERIA_INCOMPLETE";
const LOOM_VERIFICATION_EXISTS: &str = "LOOM_VERIFICATION_EXISTS";
const LOOM_REVIEW_REPLAY_CONFLICT: &str = "LOOM_REVIEW_REPLAY_CONFLICT";
const LOOM_VERIFICATION_REPLAY_CONFLICT: &str = "LOOM_VERIFICATION_REPLAY_CONFLICT";
const LOOM_ACCEPTANCE_CRITERIA_EMPTY: &str = "LOOM_ACCEPTANCE_CRITERIA_EMPTY";
const LOOM_ARTIFACT_PATH_REJECTED: &str = "LOOM_ARTIFACT_PATH_REJECTED";
const LOOM_ARTIFACT_CONTENT_CHANGED: &str = "LOOM_ARTIFACT_CONTENT_CHANGED";
const LOOM_EVIDENCE_NOT_FOUND: &str = "LOOM_EVIDENCE_NOT_FOUND";
const LOOM_EVIDENCE_HASH_MISMATCH: &str = "LOOM_EVIDENCE_HASH_MISMATCH";
/// The bytes behind a registered artifact could not be re-read at all: the path was refused or the
/// file was gone, so no comparison happened. Deliberately not `LOOM_EVIDENCE_HASH_MISMATCH`, which
/// means the bytes *were* read and they differ — a caller has to be able to tell "something moved"
/// from "something changed".
const LOOM_EVIDENCE_UNREADABLE: &str = "LOOM_EVIDENCE_UNREADABLE";

/// Rejection of a LOOM task release or claim; `code` is the stable error code the Host
/// returns, exactly like [`LoomPlanImportError`].
#[derive(Debug)]
pub struct LoomCommandError {
    code: &'static str,
    message: String,
}

impl LoomCommandError {
    fn rejection(code: &'static str, message: impl Into<String>) -> anyhow::Error {
        anyhow::Error::new(Self {
            code,
            message: message.into(),
        })
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl std::fmt::Display for LoomCommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for LoomCommandError {}

/// Persisted shape of one acceptance criterion; `criterionId` is the stable identity.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportedCriterion<'a> {
    criterion_id: &'a str,
    text: &'a str,
}

struct ImportedTask<'a> {
    task_id: &'a str,
    title: &'a str,
    description: &'a str,
    assignee_agent_id: Option<&'a str>,
    acceptance_criteria_json: String,
}

/// Three-colour DFS over the submitted edges (WHITE unvisited, GRAY on the current
/// path, BLACK finished). Returns the first cycle as a task path, if any.
fn find_plan_cycle<'a>(task_ids: &[&'a str], edges: &[(&'a str, &'a str)]) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Colour {
        White,
        Gray,
        Black,
    }

    fn visit<'a>(
        node: &'a str,
        adjacency: &HashMap<&'a str, Vec<&'a str>>,
        colour: &mut HashMap<&'a str, Colour>,
        path: &mut Vec<&'a str>,
    ) -> Option<Vec<String>> {
        colour.insert(node, Colour::Gray);
        path.push(node);
        if let Some(successors) = adjacency.get(node) {
            for successor in successors {
                let successor = *successor;
                match colour.get(successor).copied().unwrap_or(Colour::White) {
                    Colour::Gray => {
                        let start = path
                            .iter()
                            .position(|task_id| *task_id == successor)
                            .unwrap_or(0);
                        let mut cycle = path[start..]
                            .iter()
                            .map(|task_id| (*task_id).to_string())
                            .collect::<Vec<_>>();
                        cycle.push(successor.to_string());
                        return Some(cycle);
                    }
                    Colour::White => {
                        if let Some(cycle) = visit(successor, adjacency, colour, path) {
                            return Some(cycle);
                        }
                    }
                    Colour::Black => {}
                }
            }
        }
        path.pop();
        colour.insert(node, Colour::Black);
        None
    }

    let mut adjacency: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
    for (upstream, downstream) in edges {
        adjacency.entry(*upstream).or_default().push(*downstream);
    }
    let mut colour: HashMap<&'a str, Colour> = task_ids
        .iter()
        .map(|task_id| (*task_id, Colour::White))
        .collect();
    let mut path: Vec<&'a str> = Vec::new();
    for task_id in task_ids {
        if colour.get(*task_id).copied() != Some(Colour::White) {
            continue;
        }
        if let Some(cycle) = visit(task_id, &adjacency, &mut colour, &mut path) {
            return Some(cycle);
        }
    }
    None
}

/// LOOM write path. Importing a plan is the only way a Mission gains orchestration
/// facts: the whole graph is validated first, then the plan, its tasks and its
/// dependency edges are written in one transaction, so a rejected import leaves no
/// half graph behind.
pub fn plan_import(
    database: &mut Database,
    input: LoomPlanImportInput,
) -> Result<LoomPlanImportResult> {
    let mission_id = input.mission_id.trim();
    if mission_id.is_empty() {
        return Err(LoomPlanImportError::rejection(
            LOOM_INVALID_INPUT,
            "LOOM plan import requires a missionId",
        ));
    }
    let goal = input.goal.trim();
    if goal.is_empty() || goal.chars().count() > 4000 {
        return Err(LoomPlanImportError::rejection(
            LOOM_INVALID_INPUT,
            "LOOM plan goal must be 1 to 4000 characters",
        ));
    }
    let acceptance_criteria_version = input.acceptance_criteria_version.trim();
    if acceptance_criteria_version.is_empty() {
        return Err(LoomPlanImportError::rejection(
            LOOM_INVALID_INPUT,
            "LOOM plan import requires an acceptanceCriteriaVersion",
        ));
    }

    let mut criterion_ids: HashSet<&str> = HashSet::new();
    let mut criteria_rows: Vec<ImportedCriterion<'_>> = Vec::with_capacity(input.criteria.len());
    for criterion in &input.criteria {
        let criterion_id = criterion.criterion_id.trim();
        if criterion_id.is_empty() {
            return Err(LoomPlanImportError::rejection(
                LOOM_INVALID_INPUT,
                "every acceptance criterion requires a criterionId",
            ));
        }
        if !criterion_ids.insert(criterion_id) {
            return Err(LoomPlanImportError::rejection(
                LOOM_CRITERION_DUPLICATE,
                format!("criterionId {criterion_id} is submitted more than once"),
            ));
        }
        criteria_rows.push(ImportedCriterion {
            criterion_id,
            text: criterion.text.trim(),
        });
    }
    let acceptance_criteria_json = serde_json::to_string(&criteria_rows)?;

    let mut task_rows: Vec<ImportedTask<'_>> = Vec::with_capacity(input.tasks.len());
    for task in &input.tasks {
        let task_id = task.task_id.trim();
        if task_id.is_empty() {
            return Err(LoomPlanImportError::rejection(
                LOOM_INVALID_INPUT,
                "every LOOM task requires a taskId",
            ));
        }
        if task_rows.iter().any(|row| row.task_id == task_id) {
            return Err(LoomPlanImportError::rejection(
                LOOM_TASK_DUPLICATE,
                format!("taskId {task_id} is submitted more than once"),
            ));
        }
        let title = task.title.trim();
        if title.is_empty() || title.chars().count() > 200 {
            return Err(LoomPlanImportError::rejection(
                LOOM_INVALID_INPUT,
                format!("LOOM task {task_id} title must be 1 to 200 characters"),
            ));
        }
        if task.description.chars().count() > 16000 {
            return Err(LoomPlanImportError::rejection(
                LOOM_INVALID_INPUT,
                format!("LOOM task {task_id} description exceeds 16000 characters"),
            ));
        }
        let task_acceptance_criteria_json = if let Some(criteria) = &task.acceptance_criteria {
            if criteria.is_empty() {
                return Err(LoomPlanImportError::rejection(
                    LOOM_INVALID_INPUT,
                    format!(
                        "LOOM task {task_id} acceptanceCriteria must not be empty when present"
                    ),
                ));
            }
            let mut task_criterion_ids: HashSet<&str> = HashSet::new();
            let mut rows: Vec<ImportedCriterion<'_>> = Vec::with_capacity(criteria.len());
            for criterion in criteria {
                let criterion_id = criterion.criterion_id.trim();
                if criterion_id.is_empty() {
                    return Err(LoomPlanImportError::rejection(
                        LOOM_INVALID_INPUT,
                        format!(
                            "every acceptance criterion on LOOM task {task_id} requires a criterionId"
                        ),
                    ));
                }
                if !task_criterion_ids.insert(criterion_id) {
                    return Err(LoomPlanImportError::rejection(
                        LOOM_CRITERION_DUPLICATE,
                        format!(
                            "criterionId {criterion_id} is submitted more than once on task {task_id}"
                        ),
                    ));
                }
                rows.push(ImportedCriterion {
                    criterion_id,
                    text: criterion.text.trim(),
                });
            }
            serde_json::to_string(&rows)?
        } else {
            acceptance_criteria_json.clone()
        };
        task_rows.push(ImportedTask {
            task_id,
            title,
            description: task.description.trim(),
            assignee_agent_id: task
                .assignee_agent_id
                .as_deref()
                .map(str::trim)
                .filter(|agent_id| !agent_id.is_empty()),
            acceptance_criteria_json: task_acceptance_criteria_json,
        });
    }

    let plan_task_ids = task_rows
        .iter()
        .map(|task| task.task_id)
        .collect::<Vec<_>>();
    let mut edges: Vec<(&str, &str)> = Vec::with_capacity(input.dependencies.len());
    let mut conditioned_edges: Vec<(&str, &str, LoomDependencyCondition)> =
        Vec::with_capacity(input.dependencies.len());
    let mut seen_edges: HashSet<(&str, &str)> = HashSet::new();
    for dependency in &input.dependencies {
        let upstream = dependency.upstream_task_id.trim();
        let downstream = dependency.downstream_task_id.trim();
        if !plan_task_ids.contains(&upstream) || !plan_task_ids.contains(&downstream) {
            return Err(LoomPlanImportError::rejection(
                LOOM_DEPENDENCY_TASK_MISSING,
                format!(
                    "dependency {upstream} -> {downstream} does not resolve inside the imported plan"
                ),
            ));
        }
        if upstream == downstream {
            return Err(LoomPlanImportError::rejection(
                LOOM_DEPENDENCY_SELF,
                format!("task {upstream} cannot depend on itself"),
            ));
        }
        if !seen_edges.insert((upstream, downstream)) {
            return Err(LoomPlanImportError::rejection(
                LOOM_DEPENDENCY_DUPLICATE,
                format!("dependency {upstream} -> {downstream} is submitted more than once"),
            ));
        }
        edges.push((upstream, downstream));
        conditioned_edges.push((
            upstream,
            downstream,
            dependency
                .condition
                .unwrap_or(LoomDependencyCondition::TaskDone),
        ));
    }
    if let Some(cycle) = find_plan_cycle(&plan_task_ids, &edges) {
        return Err(LoomPlanImportError::rejection(
            LOOM_DAG_CYCLE,
            format!("LOOM dependency cycle: {}", cycle.join(" -> ")),
        ));
    }

    let plan_id = format!("plan_{}", uuid::Uuid::new_v4().simple());
    let now = chrono::Utc::now().to_rfc3339();
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mission_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM mission WHERE id=?1)",
        [mission_id],
        |row| row.get(0),
    )?;
    if !mission_exists {
        return Err(LoomPlanImportError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} does not exist"),
        ));
    }
    let existing_plan: Option<String> = transaction
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [mission_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(existing_plan) = existing_plan {
        return Err(LoomPlanImportError::rejection(
            LOOM_PLAN_EXISTS,
            format!("mission {mission_id} is already planned by {existing_plan}"),
        ));
    }
    for task_id in &plan_task_ids {
        let taken: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM loom_task WHERE task_id=?1)",
            [task_id],
            |row| row.get(0),
        )?;
        if taken {
            return Err(LoomPlanImportError::rejection(
                LOOM_TASK_EXISTS,
                format!("taskId {task_id} already belongs to another LOOM plan"),
            ));
        }
    }

    transaction.execute(
        "INSERT INTO loom_plan(plan_id,mission_id,goal,acceptance_criteria_json,
                              acceptance_criteria_version,created_at,revision)
         VALUES(?1,?2,?3,?4,?5,?6,1)",
        params![
            &plan_id,
            mission_id,
            goal,
            &acceptance_criteria_json,
            acceptance_criteria_version,
            &now
        ],
    )?;
    for task in &task_rows {
        transaction.execute(
            "INSERT INTO loom_task(task_id,plan_id,title,description,assignee_agent_id,status,
                                  acceptance_criteria_json,created_at,updated_at,revision)
             VALUES(?1,?2,?3,?4,?5,'DRAFT',?6,?7,?7,1)",
            params![
                task.task_id,
                &plan_id,
                task.title,
                task.description,
                task.assignee_agent_id,
                &task.acceptance_criteria_json,
                &now,
            ],
        )?;
    }
    let mut dependency_ids = Vec::with_capacity(conditioned_edges.len());
    for (ordinal, (upstream, downstream, condition)) in conditioned_edges.into_iter().enumerate() {
        // Task IDs are opaque and may contain the "->" separator itself, so an edge ID
        // composed from the endpoint names can collide (a -> b->c vs a->b -> c). The plan
        // allows exactly one import, so a submission-order ordinal is unique and stable.
        let dependency_id = format!("{plan_id}:dep-{ordinal}");
        transaction.execute(
            "INSERT INTO loom_dependency(dependency_id,plan_id,upstream_task_id,
                                        downstream_task_id,condition,created_at)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                &dependency_id,
                &plan_id,
                upstream,
                downstream,
                condition.as_str(),
                &now,
            ],
        )?;
        dependency_ids.push(dependency_id);
    }
    seed_default_control_policy(&transaction, mission_id, &plan_id, &task_rows, &now)?;
    transaction.commit()?;

    Ok(LoomPlanImportResult {
        plan_id,
        mission_id: mission_id.to_string(),
        acceptance_criteria_version: acceptance_criteria_version.to_string(),
        task_ids: plan_task_ids.into_iter().map(str::to_string).collect(),
        dependency_ids,
    })
}

/// Seed the personal-edition default automation grant when a Plan is first imported.
///
/// Mikka's factory does not make a person configure a second machine-readable permission after
/// they have already given the Goal; the Goal itself is the Owner's authorization to execute the
/// plan. LOOM keeps the durable control-plane table as the only authority, so that approval is
/// projected here without a migration: every imported Task is in scope, another active Bot is the
/// independent reviewer, and the initial budget is deliberately small. The Owner can still pause
/// or rewrite this standing grant through `loom.control.configure`/`pause`.
fn seed_default_control_policy(
    transaction: &Transaction<'_>,
    mission_id: &str,
    plan_id: &str,
    task_rows: &[ImportedTask<'_>],
    now: &str,
) -> Result<()> {
    if task_rows.is_empty()
        || task_rows
            .iter()
            .any(|task| task.assignee_agent_id.is_none())
    {
        // Automatic execution is only meaningful when every Task names its producer. A partially
        // assigned Plan keeps the historical manual flow instead of silently dropping the unassigned
        // remainder from the standing grant.
        return Ok(());
    }
    let control_schema_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='loom_control_policy')",
        [],
        |row| row.get(0),
    )?;
    if !control_schema_exists {
        // Legacy databases that predate the control migration must remain writable while they
        // upgrade; the default is a projection onto the control schema, not a new schema gate.
        return Ok(());
    }
    let (camp_id, lead_agent_id): (String, Option<String>) = transaction.query_row(
        "SELECT mission.camp_id, camp.default_lead_agent_id FROM mission
         JOIN camp ON camp.id = mission.camp_id WHERE mission.id=?1",
        [mission_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut statement = transaction.prepare(
        "SELECT member.agent_id FROM camp_member member
         JOIN agent_profile profile ON profile.id = member.agent_id
         WHERE member.camp_id=?1 AND member.status='active' AND member.leave_requested_at IS NULL
           AND profile.profile_status='present'
         ORDER BY member.agent_id",
    )?;
    let members: Vec<String> = statement
        .query_map([&camp_id], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if task_rows.iter().any(|task| {
        task.assignee_agent_id
            .is_some_and(|assignee| !members.iter().any(|member| member == assignee))
    }) {
        return Ok(());
    }
    let mut reviewers = Vec::with_capacity(task_rows.len());
    for task in task_rows {
        let assignee = task.assignee_agent_id.unwrap_or("");
        let reviewer = members
            .iter()
            .find(|agent| {
                agent.as_str() != assignee && Some(agent.as_str()) != lead_agent_id.as_deref()
            })
            .or_else(|| members.iter().find(|agent| agent.as_str() != assignee))
            .cloned();
        if let Some(reviewer_agent_id) = reviewer {
            reviewers.push(crate::loom::control::LoomReviewerAssignment {
                task_id: task.task_id.to_string(),
                reviewer_agent_id,
            });
        }
    }
    if reviewers.len() != task_rows.len() {
        // A one-Bot room cannot provide an independent reviewer. Leave automation off rather
        // than weakening the review invariant; the Owner can approve a corrected roster later.
        return Ok(());
    }
    let expires_at =
        (chrono::DateTime::parse_from_rfc3339(now)? + chrono::Duration::hours(24)).to_rfc3339();
    let task_ids: Vec<String> = task_rows
        .iter()
        .map(|task| task.task_id.to_string())
        .collect();
    transaction.execute(
        "INSERT INTO loom_control_policy(plan_id,mission_id,revision,authorization_revision,
                                        enabled,paused,task_ids_json,reviewers_json,
                                        max_dispatches,max_reworks_per_task,expires_at,
                                        approved_by,approved_at,updated_at)
         VALUES(?1,?2,1,1,1,0,?3,?4,32,2,?5,?6,?7,?7)",
        params![
            plan_id,
            mission_id,
            serde_json::to_string(&task_ids)?,
            serde_json::to_string(&reviewers)?,
            expires_at,
            crate::current_user::CURRENT_USER_ID,
            now,
        ],
    )?;
    Ok(())
}

/// Release input: the Mission-scoped Task that becomes `READY` for claiming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomTaskReleaseInput {
    pub mission_id: String,
    pub task_id: String,
}

/// Release receipt: the Task as it now stands, so the caller reads back the state change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomTaskReleaseResult {
    pub mission_id: String,
    pub plan_id: String,
    pub task: LoomTask,
}

/// Claim input. `commandId` is the idempotency key: replaying it returns the original
/// binding instead of writing a second claim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomClaimAcquireInput {
    pub mission_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    #[serde(default)]
    pub claimant_agent_id: Option<String>,
    pub command_id: String,
    /// Lease length in seconds; defaults to [`DEFAULT_CLAIM_LEASE_SECONDS`].
    #[serde(default)]
    pub lease_seconds: Option<i64>,
}

/// Claim receipt: the binding a Run holds on the Task, plus the fence it must present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomClaimAcquireResult {
    pub claim_id: String,
    pub mission_id: String,
    pub plan_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    pub claimant_agent_id: Option<String>,
    pub fence_generation: i64,
    pub claimed_at: String,
    pub lease_expires_at: String,
    pub released_at: Option<String>,
    /// True when the same `commandId` replayed and no new claim was written.
    pub replayed: bool,
}

/// Heartbeat input: the claim a Run believes it still holds, named by the identity the claim
/// receipt gave it.
///
/// There is deliberately no `commandId`: a heartbeat is not a replayable command, because
/// "renew once more" and "replay that one renewal" are not the same request. It is judged only
/// on the claim it names, the Run that presents it and the clock. `missionId` scopes the claim,
/// and the Task and Plan follow from the claim row itself, so a heartbeat cannot name a Task
/// that the claim does not hold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomClaimHeartbeatInput {
    pub mission_id: String,
    pub agent_run_id: String,
    pub claim_id: String,
    /// The fence generation the Run was handed when it took the claim; a later generation means
    /// somebody else (or a newer epoch of this Run) holds the Task now.
    pub fence_generation: i64,
}

/// Heartbeat receipt: the lease as it now stands, plus the lease it replaced and the single
/// server clock the extension was measured from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomClaimHeartbeatResult {
    pub claim_id: String,
    pub mission_id: String,
    pub plan_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    pub fence_generation: i64,
    pub claimed_at: String,
    /// The lease this heartbeat found. It is always still in the future: an expired lease is
    /// refused instead of being renewed.
    pub previous_lease_expires_at: String,
    /// The lease after the extension; strictly later than `previousLeaseExpiresAt`.
    pub lease_expires_at: String,
    /// The clock instant the extension was measured from, so a caller can tell a renewal that
    /// waited for the write lock from one that did not.
    pub heartbeat_at: String,
    /// How far the lease moved, in seconds.
    pub extended_seconds: i64,
}

const DEFAULT_CLAIM_LEASE_SECONDS: i64 = 300;
const MAX_CLAIM_LEASE_SECONDS: i64 = 3600;

/// Artefact registration input. The path is relative to the Mission workspace, and the bytes it
/// points at are hashed by the Host: a caller can never hand in a digest of its own choosing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomArtifactRegisterInput {
    pub mission_id: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub agent_run_id: Option<String>,
    pub relative_path: String,
    #[serde(default)]
    pub content_type: Option<String>,
}

/// The artefact a `evidenceId` finally points at: an immutable row carrying the digest the Host
/// computed when it registered the bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomArtifact {
    pub artifact_id: String,
    pub plan_id: String,
    pub task_id: Option<String>,
    pub agent_run_id: Option<String>,
    pub relative_path: String,
    pub sha256: String,
    pub size_bytes: i64,
    pub content_type: Option<String>,
    pub creator_id: String,
    pub created_at: String,
}

/// Registration receipt: the artifact row plus whether the same path replayed instead of writing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomArtifactRegisterResult {
    pub artifact: LoomArtifact,
    /// True when this path was already registered with the same digest, so nothing was written.
    pub replayed: bool,
}

/// Read projection of one lease claim: who holds the Task, until when, at which fence.
///
/// This is deliberately not [`LoomClaimAcquireResult`]: a receipt answers "what did my command
/// do", a projection answers "who holds this Task right now", so it carries the derived
/// `expired` verdict instead of making every reader re-implement the lease rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomClaim {
    pub claim_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    /// Null when the claim was taken without binding an Agent id; readers fall back to
    /// `agent_run_id` rather than inventing a claimant.
    pub claimant_agent_id: Option<String>,
    pub fence_generation: i64,
    pub claimed_at: String,
    pub lease_expires_at: String,
    pub released_at: Option<String>,
    /// True only for an unreleased claim whose lease is not in the future. A released claim is
    /// a conclusion, so it is never also reported as expired.
    pub expired: bool,
}

/// Claim projection plus the single server clock its `expired` verdicts were judged against.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomClaimsListResult {
    pub evaluated_at: String,
    pub claims: Vec<LoomClaim>,
}

/// Every artifact registered against the Mission's plan.
///
/// This is a read of the recorded rows only: it says what was registered and with which digest,
/// not that the bytes on disk still match. Only a verification re-reads the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomArtifactsListResult {
    pub artifacts: Vec<LoomArtifact>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomArtifactPreviewInput {
    pub mission_id: String,
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomArtifactPreviewUnavailableReason {
    TooLarge,
    Binary,
    NotArchived,
}

/// Bounded archive text or media for Owner inspection; reading it records no verification or review.
///
/// `text` is the only body a non-media file ever gets, and `bytesBase64` the only body a media
/// file gets: a media hit never falls back to text even when its bytes happen to be valid UTF-8,
/// and a text file is never handed out as bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomArtifactPreviewResult {
    /// PPTX page preview rendered on demand through system LibreOffice + pdftoppm; absent for every other file kind.
    pub pptx_preview: Option<pptx_preview::LoomArtifactPptxPreview>,
    pub artifact_id: String,
    pub relative_path: String,
    pub content_type: Option<String>,
    pub size_bytes: i64,
    pub sha256: String,
    pub text: Option<String>,
    /// Standard base64 of the body `media_type` names: the archived bytes for a media hit, and the
    /// rendered PDF for a DOCX hit (`media_type` is then `application/pdf`, never the source zip).
    pub bytes_base64: Option<String>,
    /// Canonical media type judged from the immutable `relative_path` extension, not from the
    /// recorded `content_type` (that stays display metadata, never a security boundary).
    ///
    /// A DOCX hit is judged from its own whitelisted MIME and then overwritten with
    /// `application/pdf` once the conversion succeeded; a failed conversion keeps the judged MIME
    /// so the field stays a pure function of the path, and `preview_error` says why there are no
    /// PDF bytes. XLSX keeps its spreadsheet MIME and its archived bytes.
    pub media_type: Option<String>,
    /// Standard base64 of the verified archived original, beside a rendered Office preview only:
    /// DOCX (real PDF bytes above) and PPTX (per-page images). The Owner can still download the
    /// source file when rendering is unavailable. `None` for every other kind, including XLSX,
    /// whose archived bytes already ride `bytes_base64`.
    pub original_bytes_base64: Option<String>,
    /// Why an Office preview could not be rendered (missing LibreOffice/poppler, invalid package,
    /// incomplete PDF, or a converter failure). `None` on success and for kinds that need no
    /// conversion; it never replaces the original bytes, which stay downloadable above.
    pub preview_error: Option<String>,
    pub unavailable_reason: Option<LoomArtifactPreviewUnavailableReason>,
}

/// Text previews stay bounded at 256 KiB.
const MAX_ARTIFACT_PREVIEW_BYTES: i64 = 256 * 1024;
/// Media previews reuse the chat attachment preview ceiling: the same 8 MiB the composer already
/// previews, so a screenshot, short recording or PDF report is viewable without a second, larger budget.
const MAX_ARTIFACT_MEDIA_PREVIEW_BYTES: i64 = 8 * 1024 * 1024;

/// The Office document kinds that render through the isolated LibreOffice profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArtifactPreviewOffice {
    Docx,
    Pptx,
}

/// Office kind judged from the immutable `relative_path` extension only, last segment first.
///
/// `docx` renders to real PDF bytes; `pptx` keeps the existing per-page image path.
fn artifact_preview_office(relative_path: &str) -> Option<ArtifactPreviewOffice> {
    // Judge the last segment only, so a directory named `report.docx/` cannot whitelist a text file.
    let file_name = relative_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(relative_path);
    let (_, extension) = file_name.rsplit_once('.')?;
    if extension.is_empty() || extension.len() > 5 {
        return None;
    }
    // ASCII-only folding: a non-ASCII "extension" is never one of these literals.
    match extension.to_ascii_lowercase().as_str() {
        "docx" => Some(ArtifactPreviewOffice::Docx),
        "pptx" => Some(ArtifactPreviewOffice::Pptx),
        _ => None,
    }
}

fn artifact_preview_media_type(relative_path: &str) -> Option<&'static str> {
    // Judge the last segment only, so a directory named `shot.png/` cannot whitelist a text file,
    // and accept both separators because a relative path is recorded verbatim.
    let file_name = relative_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(relative_path);
    let extension = file_name.rsplit_once('.').map(|(_, extension)| extension)?;
    if extension.is_empty() || extension.len() > 5 {
        return None;
    }
    // ASCII-only folding: a non-ASCII "extension" is never one of the whitelisted literals.
    let extension = extension.to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "pdf" => Some("application/pdf"),
        // The DOCX MIME is the recognition result; a successful conversion is reported as
        // `application/pdf` because that is what `bytesBase64` then holds.
        "docx" => Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "mp4" => Some("video/mp4"),
        "mov" => Some("video/quicktime"),
        "webm" => Some("video/webm"),
        "mkv" => Some("video/x-matroska"),
        _ => None,
    }
}

fn required_field(operation: &str, field: &str, value: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(LoomCommandError::rejection(
            LOOM_INVALID_INPUT,
            format!("LOOM {operation} requires a {field}"),
        ));
    }
    Ok(trimmed.to_string())
}

/// One persisted claim; the row keeps the fence so a late holder can be fenced off.
struct StoredClaim {
    claim_id: String,
    plan_id: String,
    task_id: String,
    agent_run_id: String,
    claimant_agent_id: Option<String>,
    fence_generation: i64,
    claimed_at: String,
    lease_expires_at: String,
    released_at: Option<String>,
}

impl StoredClaim {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            claim_id: row.get(0)?,
            plan_id: row.get(1)?,
            task_id: row.get(2)?,
            agent_run_id: row.get(3)?,
            claimant_agent_id: row.get(4)?,
            fence_generation: row.get(5)?,
            claimed_at: row.get(6)?,
            lease_expires_at: row.get(7)?,
            released_at: row.get(8)?,
        })
    }

    fn into_result(self, mission_id: &str, replayed: bool) -> LoomClaimAcquireResult {
        LoomClaimAcquireResult {
            claim_id: self.claim_id,
            mission_id: mission_id.to_string(),
            plan_id: self.plan_id,
            task_id: self.task_id,
            agent_run_id: self.agent_run_id,
            claimant_agent_id: self.claimant_agent_id,
            fence_generation: self.fence_generation,
            claimed_at: self.claimed_at,
            lease_expires_at: self.lease_expires_at,
            released_at: self.released_at,
            replayed,
        }
    }
}

/// A lease is live only while it parses and lies in the future; an unreadable value is not
/// proof of a live lease, so a takeover fences it instead of trusting it.
fn lease_expired(lease_expires_at: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
    match chrono::DateTime::parse_from_rfc3339(lease_expires_at) {
        Ok(expires) => expires.with_timezone(&chrono::Utc) <= now,
        Err(_) => true,
    }
}

/// LOOM 自有决定（P0 步骤 1）：本 Run 当前持有的活 claim（没有就是 `None`）。
///
/// 规则与提交侧的 fence（`candidate_record` 的 `released_at IS NULL` 查询）和
/// [`lease_expired`] 完全对齐：释放过的 claim 和过期/不可解析的 lease 都不算活。
/// 同一 Run 可能因为接管而有多代 fence，只报最大的那一代；它已经过期时不回退到
/// 更早的世代——过期就是没有活 claim。此函数不写库、不加锁，调用方自己持有连接与
/// 时钟，避免在这里偷偷读第二个时钟。
///
/// 消费方：`application::launch_pi_agent_run` 在发写授权（`pi::PiFileGrant`）前读它，
/// `application::handle_builtin_operation` 在 `loom.claim` / `loom.claim_heartbeat` 成功后重签同一份
/// 授权时读它，让 grant 携带的就是本 Run 当下真正持有的 claim/fence/租约。
pub(crate) fn live_claim_for_run(
    connection: &rusqlite::Connection,
    agent_run_id: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Option<LiveClaim>> {
    let claim: Option<LiveClaim> = connection
        .query_row(
            "SELECT claim_id, agent_run_id, fence_generation, lease_expires_at FROM loom_claim
             WHERE agent_run_id=?1 AND released_at IS NULL
             ORDER BY fence_generation DESC, rowid DESC LIMIT 1",
            params![agent_run_id],
            |row| {
                Ok(LiveClaim {
                    claim_id: row.get(0)?,
                    agent_run_id: row.get(1)?,
                    fence_generation: row.get(2)?,
                    lease_expires_at: row.get(3)?,
                })
            },
        )
        .optional()?;
    Ok(claim.filter(|claim| !lease_expired(&claim.lease_expires_at, now)))
}

/// 「这个 Run 是不是绑定了一个 LOOM 任务」+「它现在拿着哪个活 claim」（P0 步骤 3）。
///
/// 「先领后写」需要一个不依赖 claim 行是否存在的判据：r9 场景里 Run 先启动、6 秒后才
/// `loom.claim`，签发写授权时根本没有 claim 行，但「这个 Run 承担的是 LOOM 任务」这件事在它
/// 启动那一刻就已经是账本里的事实——它就是投递上的 `loom_control_dispatch`。因此：
///
/// - `requires_claim` = 这个 Run 关联的投递里有任意一条 dispatch，或者它已经持有活 claim；
/// - `claim` = [`live_claim_for_run`] 的结果（没有就是 `None`，过期/不可解析也不算活）。
///
/// 只读，不写库、不加锁；调用方自己持有连接与时钟。消费方：`application::launch_pi_agent_run`
/// 与 `application::handle_builtin_operation`（`loom.claim` 之后重签 grant）在发/改写授权前读它。
pub(crate) struct RunLoomBinding {
    /// 这个 Run 的写操作是否必须带一个活 claim。
    pub requires_claim: bool,
    /// 它此刻真正持有的 claim（open 且未过期）。
    pub claim: Option<LiveClaim>,
}

pub(crate) fn loom_binding_for_run(
    connection: &rusqlite::Connection,
    agent_run_id: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<RunLoomBinding> {
    let claim = live_claim_for_run(connection, agent_run_id, now)?;
    // 老库（还没有控制平面表）里不可能有 dispatch：读不到表就是「没有绑定」，不是偷偷放行也不
    // 是报错——与 `runtime::preclaim_loom_dispatch_tasks` 的表可用性判定同一个口径。
    let dispatched =
        if crate::remote_execution::authority_table_available(connection, "loom_control_dispatch")?
            && crate::remote_execution::authority_table_available(
                connection,
                "camp_message_delivery",
            )?
        {
            connection.query_row(
                "SELECT EXISTS(
                 SELECT 1 FROM camp_message_delivery AS delivery
                 JOIN loom_control_dispatch AS dispatch ON dispatch.delivery_id = delivery.id
                 WHERE delivery.claimed_agent_run_id = ?1)",
                [agent_run_id],
                |row| row.get::<_, bool>(0),
            )?
        } else {
            false
        };
    Ok(RunLoomBinding {
        // 已持有 claim 的 Run 无论如何都是绑定的：不让「账本里查不到 dispatch」变成关掉门禁的理由。
        requires_claim: dispatched || claim.is_some(),
        claim,
    })
}

/// The edges that still block a claim, using the same rule as the contract's
/// `loomEvaluateDependency`: a frozen release wins, otherwise a `TASK_DONE` edge needs its
/// upstream Task `DONE`. The `ARTIFACT_ACCEPTED` branch needs a candidate and an accepted
/// review, which this projection does not hold yet, so an unresolved artifact edge stays
/// unreleased.
fn blocking_dependencies(
    transaction: &rusqlite::Connection,
    plan_id: &str,
    task_id: &str,
) -> Result<Vec<String>> {
    let rows = transaction
        .prepare(
            "SELECT dependency.dependency_id, dependency.condition, dependency.resolved_at,
                    upstream.status
             FROM loom_dependency AS dependency
             JOIN loom_task AS upstream
               ON upstream.plan_id=dependency.plan_id
              AND upstream.task_id=dependency.upstream_task_id
             WHERE dependency.plan_id=?1 AND dependency.downstream_task_id=?2
             ORDER BY dependency.created_at, dependency.dependency_id",
        )?
        .query_map(params![plan_id, task_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut blocking = Vec::new();
    for (dependency_id, condition, resolved_at, upstream_status) in rows {
        if resolved_at.is_some() {
            continue;
        }
        if upstream_status != "DONE" {
            blocking.push(format!("{dependency_id}:upstream_task_not_done"));
        } else if condition != LoomDependencyCondition::TaskDone.as_str() {
            blocking.push(format!("{dependency_id}:artifact_not_accepted"));
        }
    }
    Ok(blocking)
}

/// The prefix [`crate::loom::control::stage_review_record`] writes into `loom_task.blocked_reason`
/// when a stage verdict parks a Task. The User can take that hold back by asking for a redo; every
/// other `BLOCKED` reason belongs to another owner (the watchdog, the rework budget) and is not the
/// User's to release here.
const STAGE_REVIEW_BLOCK_PREFIX: &str = "stage review: ";

/// The domain event one User release of a stage-blocked Task writes. It never rewrites the stage
/// verdict: it is the *later* fact the scheduler reads to hand the same delivery back to its
/// assignee (`loom::dispatch`).
const TASK_REWORK_REQUESTED_EVENT: &str = "loom.task_rework_requested";

/// LOOM release path: a Task the Plan already defines becomes `READY` inside the Mission that owns
/// its Plan, and nothing else about it moves.
///
/// The Owner identity is the one Core runs for. A caller that carries its own identity uses
/// [`task_release_as`], which is the path the Host uses to inject `CURRENT_USER_ID`.
pub fn task_release(
    database: &mut Database,
    input: LoomTaskReleaseInput,
) -> Result<LoomTaskReleaseResult> {
    task_release_as(database, crate::current_user::CURRENT_USER_ID, input)
}

/// The same release with the trusted Owner identity passed in, exactly like `loom::control`'s
/// writes: the Host injects the current user, so a payload can never nominate it. Releasing a
/// stage-blocked Task is an Owner decision — "redo this delivery" — and only the Owner may take it.
///
/// Two states are releasable, and both end `READY`:
///
/// - `DRAFT`, unchanged: the Task the Plan already defines becomes claimable work.
/// - `BLOCKED` by a stage review (the reason carries [`STAGE_REVIEW_BLOCK_PREFIX`]): the User sends
///   the delivery back to its assignee, which is recorded as one `loom.task_rework_requested`
///   domain event. The verdict stays exactly as it was — this is a new decision, not an edit of the
///   old one. `execution_authority_lost`, the rework budget and every other hold keep the Task
///   parked; releasing them would forge a decision their own owner has not made.
pub fn task_release_as(
    database: &mut Database,
    trusted_user_id: &str,
    input: LoomTaskReleaseInput,
) -> Result<LoomTaskReleaseResult> {
    let mission_id = required_field("task release", "missionId", &input.mission_id)?;
    let task_id = required_field("task release", "taskId", &input.task_id)?;
    let trusted_user_id = required_field("task release", "trustedUserId", trusted_user_id)?;
    // `control::ensure_owner`'s rule, applied to this write: the identity is injected by the Host
    // and compared here, never read back out of the request.
    if trusted_user_id != crate::current_user::CURRENT_USER_ID {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_RELEASE_NOT_AUTHORIZED,
            format!("only the Owner can release LOOM task {task_id}"),
        ));
    }
    let now = chrono::Utc::now().to_rfc3339();
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mission_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM mission WHERE id=?1)",
        [&mission_id],
        |row| row.get(0),
    )?;
    if !mission_exists {
        return Err(LoomCommandError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} does not exist"),
        ));
    }
    let plan_id: Option<String> = transaction
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [&mission_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(plan_id) = plan_id else {
        return Err(LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} has no LOOM plan"),
        ));
    };
    let task_state: Option<(String, Option<String>)> = transaction
        .query_row(
            "SELECT status, blocked_reason FROM loom_task WHERE plan_id=?1 AND task_id=?2",
            params![&plan_id, &task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((status, blocked_reason)) = task_state else {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_FOUND,
            format!("task {task_id} does not belong to the plan of mission {mission_id}"),
        ));
    };
    let stage_rework = match status.as_str() {
        // The Plan's own Task becoming claimable work: unchanged, and no rework decision is implied.
        "DRAFT" => false,
        "BLOCKED" => {
            let stage_review_parked = blocked_reason
                .as_deref()
                .is_some_and(|reason| reason.starts_with(STAGE_REVIEW_BLOCK_PREFIX));
            if !stage_review_parked {
                return Err(LoomCommandError::rejection(
                    LOOM_TASK_NOT_DRAFT,
                    format!(
                        "LOOM task {task_id} is BLOCKED for a reason its own owner must lift; only a stage-review block can be released for rework"
                    ),
                ));
            }
            true
        }
        _ => {
            return Err(LoomCommandError::rejection(
                LOOM_TASK_NOT_DRAFT,
                format!("LOOM task {task_id} is {status}; only a DRAFT task can be released"),
            ));
        }
    };
    // `blocked_reason` is the current-state mirror of whichever hold parked the Task; the release
    // is the end of that hold, so the reason goes with it. A DRAFT Task carries none anyway.
    transaction.execute(
        "UPDATE loom_task SET status='READY', blocked_reason=NULL, updated_at=?1,
                             revision=revision+1
         WHERE plan_id=?2 AND task_id=?3",
        params![&now, &plan_id, &task_id],
    )?;
    if stage_rework {
        record_task_rework_requested(
            &transaction,
            &mission_id,
            &plan_id,
            &task_id,
            blocked_reason.as_deref(),
            &trusted_user_id,
            &now,
        )?;
    }
    transaction.commit()?;
    let task = tasks_list(&*database, &mission_id)?
        .into_iter()
        .find(|task| task.task_id == task_id)
        .ok_or_else(|| {
            LoomCommandError::rejection(
                LOOM_TASK_NOT_FOUND,
                format!("released task {task_id} is not readable"),
            )
        })?;
    Ok(LoomTaskReleaseResult {
        mission_id,
        plan_id,
        task,
    })
}

/// The `User` decision that sends a stage-blocked delivery back to its assignee, written beside the
/// release itself so the two facts cannot disagree.
///
/// Nothing about the stage verdict is touched: the `BLOCKED` row stays the newest judgement of that
/// Candidate, and this is the *later* event the scheduler requires before it may hand the same
/// delivery out again. The Candidate and stage review ids name the exact context the decision is
/// about, so a request for one delivery can never release a different one; a Task with no Candidate
/// at all simply records neither.
fn record_task_rework_requested(
    transaction: &Transaction<'_>,
    mission_id: &str,
    plan_id: &str,
    task_id: &str,
    blocked_reason: Option<&str>,
    trusted_user_id: &str,
    now: &str,
) -> Result<()> {
    let camp_id: Option<String> = transaction
        .query_row(
            "SELECT camp_id FROM mission WHERE id=?1",
            [mission_id],
            |row| row.get(0),
        )
        .optional()?;
    let candidate_id: Option<String> = transaction
        .query_row(
            "SELECT candidate_id FROM loom_candidate
             WHERE plan_id=?1 AND task_id=?2 ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![plan_id, task_id],
            |row| row.get(0),
        )
        .optional()?;
    let stage_review_id: Option<String> = match candidate_id.as_deref() {
        Some(candidate_id) => transaction
            .query_row(
                "SELECT stage_review_id FROM loom_stage_review
                 WHERE plan_id=?1 AND candidate_id=?2 AND verdict='BLOCKED'
                 ORDER BY reviewed_at DESC, rowid DESC LIMIT 1",
                params![plan_id, candidate_id],
                |row| row.get(0),
            )
            .optional()?,
        None => None,
    };
    crate::collaboration::append_domain_event(
        transaction,
        TASK_REWORK_REQUESTED_EVENT,
        camp_id.as_deref(),
        Some(("loom_task", task_id)),
        &crate::command::ActorRef::User {
            user_id: trusted_user_id.to_string(),
        },
        None,
        &serde_json::json!({
            "missionId": mission_id,
            "planId": plan_id,
            "taskId": task_id,
            "candidateId": candidate_id,
            "stageReviewId": stage_review_id,
            "blockedReason": blocked_reason,
            "previousStatus": "BLOCKED",
            "taskStatus": "READY",
            "reason": "the User returned the stage-blocked delivery for rework",
            "requestedByUserId": trusted_user_id,
            "requestedAt": now,
        }),
    )
}

/// How a claim command treats an open, unexpired lease that the *same* Run already holds on the
/// Task. Every other Run keeps the one rule the claim path always had.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SameRunClaim {
    /// Any holder keeps the Task and the caller is refused (`LOOM_CLAIM_HELD`). This is the public
    /// claim path, unchanged for every Run including the one that already holds the lease.
    Refuse,
    /// The authenticated `loom.claim` tool asks for its own Task again after Core pre-claimed it for
    /// this very Run: the held claim *is* the answer. Nothing is renewed, nothing is granted to any
    /// other Run, and the receipt is the claim this Run already held rather than a replay of this
    /// command id. A direct continuation of the terminal holder may instead succeed that claim.
    ReturnHeld,
    /// Core's pre-execution admission of one execution epoch: the same Run's earlier lease is
    /// revoked and the fence advances, because the new epoch is a new holder of the same Task. A
    /// different Run's unexpired lease is never taken this way.
    RevokeOwnLease,
}

// upstream: Mikka d59c85cb lib/factory/claim.ts:createFactoryClaim; ACCP 77f05778 internal/controlplane/tasks_execution.go:claimRun
/// LOOM claim path: one Task, one Run, one lease. Everything the claim depends on
/// (Mission, Plan ownership, Task state, dependency release, the previous lease) is
/// checked and written in one immediate transaction, so a rejected or failed claim leaves
/// no half binding behind; `commandId` makes a replay return the original claim.
pub fn claim_acquire(
    database: &mut Database,
    input: LoomClaimAcquireInput,
) -> Result<LoomClaimAcquireResult> {
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = claim_acquire_in(&transaction, input, SameRunClaim::Refuse)?;
    transaction.commit()?;
    Ok(result)
}

/// The authenticated `loom.claim` tool. Core may already have claimed the Task for this very Run
/// when it admitted the Run to execution, so the Run's own live claim is returned instead of a
/// refusal; every other holder, and every expired lease, keeps the general rule. A Run admitted
/// from an authorized continuation of the terminal holder inherits that still-open claim.
pub fn claim_acquire_reusing_own_lease(
    database: &mut Database,
    input: LoomClaimAcquireInput,
) -> Result<LoomClaimAcquireResult> {
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = claim_acquire_in(&transaction, input, SameRunClaim::ReturnHeld)?;
    transaction.commit()?;
    Ok(result)
}

/// Whether `agent_run_id` is the Run the scheduler admitted from the immutable continuation of
/// `holder_run_id`. The Delivery that produced the successor is the ownership proof; the holder
/// must already be terminal, and the continuation must stay inside the same Camp and agent.
fn direct_continuation_claim_successor(
    connection: &rusqlite::Connection,
    holder_run_id: &str,
    agent_run_id: &str,
) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(
             SELECT 1
             FROM camp_run_continuation AS continuation
             JOIN camp_message_delivery AS delivery ON delivery.id=continuation.delivery_id
             JOIN agent_run AS source ON source.id=continuation.source_agent_run_id
             JOIN agent_run AS successor ON successor.id=?2
             JOIN conversation AS source_conversation
               ON source_conversation.id=source.conversation_id
             JOIN conversation AS successor_conversation
               ON successor_conversation.id=successor.conversation_id
             WHERE continuation.source_agent_run_id=?1
               AND delivery.claimed_agent_run_id=?2
               AND source.status IN ('succeeded','failed','cancelled')
               AND source_conversation.agent_id=successor_conversation.agent_id
               AND COALESCE(source.camp_id,source_conversation.camp_id)
                   = COALESCE(successor.camp_id,successor_conversation.camp_id)
               AND delivery.camp_id=COALESCE(source.camp_id,source_conversation.camp_id)
               AND delivery.recipient_agent_id=source_conversation.agent_id
         )",
        params![holder_run_id, agent_run_id],
        |row| row.get(0),
    )?)
}

/// The claim write itself, on a caller-owned transaction, so a Run's execution admission and the
/// claims it cannot start without commit together. The caller owns the write lock and the commit;
/// this function never commits, so a caller's own transaction stays in charge. The clock is still
/// read only after that lock is held.
pub(crate) fn claim_acquire_in(
    transaction: &rusqlite::Transaction<'_>,
    input: LoomClaimAcquireInput,
    same_run_claim: SameRunClaim,
) -> Result<LoomClaimAcquireResult> {
    let mission_id = required_field("claim acquire", "missionId", &input.mission_id)?;
    let task_id = required_field("claim acquire", "taskId", &input.task_id)?;
    let agent_run_id = required_field("claim acquire", "agentRunId", &input.agent_run_id)?;
    let command_id = required_field("claim acquire", "commandId", &input.command_id)?;
    let claimant_agent_id = input
        .claimant_agent_id
        .as_deref()
        .map(str::trim)
        .filter(|agent_id| !agent_id.is_empty())
        .map(str::to_string);
    let lease_seconds = input.lease_seconds.unwrap_or(DEFAULT_CLAIM_LEASE_SECONDS);
    if !(1..=MAX_CLAIM_LEASE_SECONDS).contains(&lease_seconds) {
        return Err(LoomCommandError::rejection(
            LOOM_INVALID_INPUT,
            format!("LOOM claim leaseSeconds must be 1 to {MAX_CLAIM_LEASE_SECONDS}"),
        ));
    }
    // The clock is read only after the write lock is held. Reading it before would let a
    // wait across the held claim's expiry judge a live lease as expired, and would stamp a
    // new lease from a stale instant that may already have run out.
    let now = chrono::Utc::now();
    let claimed_at = now.to_rfc3339();
    let mut lease_expires_at = (now + chrono::Duration::seconds(lease_seconds)).to_rfc3339();
    let mission_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM mission WHERE id=?1)",
        [&mission_id],
        |row| row.get(0),
    )?;
    if !mission_exists {
        return Err(LoomCommandError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} does not exist"),
        ));
    }
    let plan_id: Option<String> = transaction
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [&mission_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(plan_id) = plan_id else {
        return Err(LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} has no LOOM plan"),
        ));
    };
    let task_row: Option<(String, Option<String>)> = transaction
        .query_row(
            "SELECT status, assignee_agent_id FROM loom_task WHERE plan_id=?1 AND task_id=?2",
            params![&plan_id, &task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((status, assignee_agent_id)) = task_row else {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_FOUND,
            format!("task {task_id} does not belong to the plan of mission {mission_id}"),
        ));
    };

    // A replay must not depend on the current Task state: it returns the binding the
    // command already created, and only for the same Task and Run.
    let replay: Option<StoredClaim> = transaction
        .query_row(
            "SELECT claim_id, plan_id, task_id, agent_run_id, claimant_agent_id,
                    fence_generation, claimed_at, lease_expires_at, released_at
             FROM loom_claim WHERE command_id=?1",
            [&command_id],
            StoredClaim::read,
        )
        .optional()?;
    if let Some(claim) = replay {
        if claim.task_id != task_id || claim.agent_run_id != agent_run_id {
            return Err(LoomCommandError::rejection(
                LOOM_CLAIM_COMMAND_REUSED,
                format!(
                    "commandId {command_id} already bound task {} to agentRun {}",
                    claim.task_id, claim.agent_run_id
                ),
            ));
        }
        return Ok(claim.into_result(&mission_id, true));
    }

    if status != "READY" {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_READY,
            format!("LOOM task {task_id} is {status} and cannot be claimed"),
        ));
    }
    if let Some(assignee) = assignee_agent_id.as_deref()
        && claimant_agent_id.as_deref() != Some(assignee)
    {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_ASSIGNEE,
            format!("LOOM task {task_id} is assigned to {assignee}"),
        ));
    }
    let blocking = blocking_dependencies(transaction, &plan_id, &task_id)?;
    if !blocking.is_empty() {
        return Err(LoomCommandError::rejection(
            LOOM_DEPENDENCY_UNRELEASED,
            format!(
                "LOOM task {task_id} is still blocked by {}",
                blocking.join(", ")
            ),
        ));
    }

    // Freeze the same real Run/epoch/Task/Node authority as the claim itself.
    // Reject before releasing a previous lease; a failed binding rolls back all writes.
    let remote_admission = crate::remote_execution::validate_loom_claim(
        transaction,
        &agent_run_id,
        &mission_id,
        &task_id,
        claimant_agent_id.as_deref(),
    )
    .map_err(|_| {
        LoomCommandError::rejection(
            LOOM_REMOTE_TARGET_UNAVAILABLE,
            "The current Run, Task and frozen remote execution target do not authorize this claim",
        )
    })?;
    let open_claim: Option<(String, String, Option<String>, String)> = transaction
        .query_row(
            "SELECT claim_id, agent_run_id, claimant_agent_id, lease_expires_at
             FROM loom_claim
             WHERE task_id=?1 AND released_at IS NULL",
            [&task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    // Every claim on the Task, released or not, counts: the fence only ever advances.
    let fence_generation: i64 = transaction.query_row(
        "SELECT COALESCE(MAX(fence_generation),0) FROM loom_claim WHERE task_id=?1",
        [&task_id],
        |row| row.get::<_, i64>(0),
    )? + 1;
    if let Some((held_claim_id, held_run_id, held_claimant, held_lease_expires_at)) = open_claim {
        if !lease_expired(&held_lease_expires_at, now) {
            // A live lease belongs to its holder. Only the same Run, asking as the same claimant,
            // may read it back or revoke it, and only in the shape the caller declared; nothing
            // here renews a lease, and no other Run is ever handed somebody else's Task. The one
            // exception is the holder's direct continuation, whose claim row is replaced at a
            // higher fence instead of being read back under the old holder's identity.
            let same_holder = held_run_id == agent_run_id
                && held_claimant.as_deref() == claimant_agent_id.as_deref();
            let continues_holder = same_run_claim == SameRunClaim::ReturnHeld
                && held_claimant.as_deref() == claimant_agent_id.as_deref()
                && direct_continuation_claim_successor(transaction, &held_run_id, &agent_run_id)?;
            match same_run_claim {
                SameRunClaim::ReturnHeld if same_holder => {
                    let held = transaction.query_row(
                        "SELECT claim_id, plan_id, task_id, agent_run_id, claimant_agent_id,
                                fence_generation, claimed_at, lease_expires_at, released_at
                         FROM loom_claim WHERE claim_id=?1",
                        [&held_claim_id],
                        StoredClaim::read,
                    )?;
                    // Not a replay of this command id: this Run held the Task before the call and
                    // reads back the lease it took then, unrenewed and unextended.
                    return Ok(held.into_result(&mission_id, false));
                }
                SameRunClaim::ReturnHeld if continues_holder => {
                    // The continuation continues the same authorized work, so its claim may not
                    // expire earlier than the one it succeeds.
                    if let Ok(held_expiry) =
                        chrono::DateTime::parse_from_rfc3339(&held_lease_expires_at)
                        && held_expiry.with_timezone(&chrono::Utc) > now
                        && held_expiry.with_timezone(&chrono::Utc)
                            > now + chrono::Duration::seconds(lease_seconds)
                    {
                        lease_expires_at = held_expiry.with_timezone(&chrono::Utc).to_rfc3339();
                    }
                }
                SameRunClaim::RevokeOwnLease if same_holder => {}
                _ => {
                    return Err(LoomCommandError::rejection(
                        LOOM_CLAIM_HELD,
                        format!(
                            "task {task_id} is held by claim {held_claim_id} until {held_lease_expires_at}"
                        ),
                    ));
                }
            }
        }
        transaction.execute(
            "UPDATE loom_claim SET released_at=?1 WHERE claim_id=?2 AND released_at IS NULL",
            params![&claimed_at, &held_claim_id],
        )?;
    }
    let claim_id = format!("claim_{}", uuid::Uuid::new_v4().simple());
    transaction.execute(
        "INSERT INTO loom_claim(claim_id,plan_id,task_id,agent_run_id,claimant_agent_id,
                              command_id,lease_expires_at,fence_generation,claimed_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            &claim_id,
            &plan_id,
            &task_id,
            &agent_run_id,
            claimant_agent_id.as_deref(),
            &command_id,
            &lease_expires_at,
            fence_generation,
            &claimed_at,
        ],
    )?;
    if let Some(admission) = remote_admission.as_ref() {
        crate::remote_execution::record_loom_claim(&transaction, &claim_id, admission).map_err(
            |_| {
                LoomCommandError::rejection(
                    LOOM_REMOTE_TARGET_UNAVAILABLE,
                    "The remote claim binding could not be recorded",
                )
            },
        )?;
    }
    Ok(LoomClaimAcquireResult {
        claim_id,
        mission_id,
        plan_id,
        task_id,
        agent_run_id,
        claimant_agent_id,
        fence_generation,
        claimed_at,
        lease_expires_at,
        released_at: None,
        replayed: false,
    })
}

/// LOOM heartbeat path: a Run extends the lease it already holds, and nothing else.
///
/// One immediate transaction with the same write ordering as the claim itself: the clock is read
/// only after the write lock is held, so a lease that lapses while the heartbeat waits for the
/// lock is expired and is refused rather than renewed. The guards are the claim's own identity —
/// this Mission, this claim, this Run, this fence generation — plus `released_at IS NULL` and a
/// lease that has not yet run out:
///
/// * an expired lease is never renewed, so a late heartbeat cannot revive a dead lease;
/// * a claim released by a takeover (or by any other path) is no longer a claim and cannot be
///   renewed either;
/// * a stale fence generation, or a claim that belongs to another Run, is refused.
///
/// The lease moves forward by [`DEFAULT_CLAIM_LEASE_SECONDS`] — the same length a fresh claim
/// takes — measured from the lease the Run already holds, so a heartbeat can only ever lengthen a
/// lease and can never shorten the one it is extending.
///
/// The read of the claim and the write that extends it happen under one lock and therefore cannot
/// interleave with another writer; the `UPDATE` still names every guard again, so a row that no
/// longer matches can never be renewed by a stale decision made earlier in this transaction.
///
/// Consumer (P0 step 6): `application::handle_builtin_operation` re-issues this Run's Pi write
/// authorisation from [`live_claim_for_run`] after a successful heartbeat, exactly as it does after
/// `loom.claim`. The lease this function writes is what the shared guard compares, so a heartbeat
/// that moved only the ledger would turn a Run that is still beating into `claim_expired` once its
/// previous lease ran out.
pub fn claim_heartbeat(
    database: &mut Database,
    input: LoomClaimHeartbeatInput,
) -> Result<LoomClaimHeartbeatResult> {
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = claim_heartbeat_in(&transaction, input)?;
    transaction.commit()?;
    Ok(result)
}

/// The heartbeat write itself, on a caller-owned transaction, so a caller that already holds the
/// write lock does not open a second one. This function never commits.
fn claim_heartbeat_in(
    transaction: &rusqlite::Transaction<'_>,
    input: LoomClaimHeartbeatInput,
) -> Result<LoomClaimHeartbeatResult> {
    let mission_id = required_field("claim heartbeat", "missionId", &input.mission_id)?;
    let agent_run_id = required_field("claim heartbeat", "agentRunId", &input.agent_run_id)?;
    let claim_id = required_field("claim heartbeat", "claimId", &input.claim_id)?;
    if input.fence_generation < 1 {
        return Err(LoomCommandError::rejection(
            LOOM_INVALID_INPUT,
            "LOOM claim heartbeat requires a fenceGeneration of at least 1",
        ));
    }
    let fence_generation = input.fence_generation;
    // Read the clock only after the lock is held, exactly like the claim: a lease that lapses
    // while this call waits is expired, not live, and must not be extended from a stale instant.
    let now = chrono::Utc::now();
    let heartbeat_at = now.to_rfc3339();

    let mission_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM mission WHERE id=?1)",
        [&mission_id],
        |row| row.get(0),
    )?;
    if !mission_exists {
        return Err(LoomCommandError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} does not exist"),
        ));
    }

    // One read scoped through the Mission's own plan, so a claim of another Mission is not even
    // visible here. Released claims are read too: the refusal has to say "absent", not "expired".
    let claim: Option<StoredClaim> = transaction
        .query_row(
            "SELECT claim.claim_id, claim.plan_id, claim.task_id, claim.agent_run_id,
                    claim.claimant_agent_id, claim.fence_generation, claim.claimed_at,
                    claim.lease_expires_at, claim.released_at
             FROM loom_claim AS claim
             JOIN loom_plan AS plan ON plan.plan_id=claim.plan_id
             WHERE plan.mission_id=?1 AND claim.claim_id=?2",
            params![&mission_id, &claim_id],
            StoredClaim::read,
        )
        .optional()?;
    let Some(claim) = claim else {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_ABSENT,
            format!("mission {mission_id} carries no claim {claim_id} to renew"),
        ));
    };
    // A released claim is a finished lease: a takeover already closed it, so there is nothing left
    // to extend and reviving it would hand the Task's write authority back to a superseded holder.
    if claim.released_at.is_some() {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_ABSENT,
            format!(
                "claim {claim_id} on task {} is already released",
                claim.task_id
            ),
        ));
    }
    if lease_expired(&claim.lease_expires_at, now) {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_EXPIRED,
            format!(
                "claim {claim_id} on task {} expired at {}; an expired lease is never renewed",
                claim.task_id, claim.lease_expires_at
            ),
        ));
    }
    if claim.agent_run_id != agent_run_id {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_AGENT_RUN_MISMATCH,
            format!(
                "claim {claim_id} on task {} belongs to agentRun {}, not {agent_run_id}",
                claim.task_id, claim.agent_run_id
            ),
        ));
    }
    if claim.fence_generation != fence_generation {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_FENCE_STALE,
            format!(
                "claim {claim_id} on task {} is at fence generation {}, not the stale generation {fence_generation}",
                claim.task_id, claim.fence_generation
            ),
        ));
    }

    let previous_lease_expires_at = claim.lease_expires_at.clone();
    // `lease_expired` already refused anything that does not parse, so this cannot fail; it is
    // written as an explicit refusal rather than an `unwrap` because a lease is data from disk.
    let previous_expires = chrono::DateTime::parse_from_rfc3339(&previous_lease_expires_at)
        .map(|expires| expires.with_timezone(&chrono::Utc))
        .map_err(|_| {
            LoomCommandError::rejection(
                LOOM_CLAIM_EXPIRED,
                format!("claim {claim_id} carries an unreadable lease {previous_lease_expires_at}"),
            )
        })?;
    let lease_expires_at =
        (previous_expires + chrono::Duration::seconds(DEFAULT_CLAIM_LEASE_SECONDS)).to_rfc3339();

    // Every guard is repeated here, so the write itself is what decides: a claim released, taken
    // over or re-fenced after the read above matches no row and is refused instead of renewed.
    let updated = transaction.execute(
        "UPDATE loom_claim SET lease_expires_at=?1
         WHERE claim_id=?2 AND agent_run_id=?3 AND fence_generation=?4 AND released_at IS NULL",
        params![
            &lease_expires_at,
            &claim_id,
            &agent_run_id,
            fence_generation
        ],
    )?;
    if updated != 1 {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_FENCE_STALE,
            format!(
                "claim {claim_id} no longer matches agentRun {agent_run_id} at fence generation {fence_generation}"
            ),
        ));
    }

    Ok(LoomClaimHeartbeatResult {
        claim_id,
        mission_id,
        plan_id: claim.plan_id,
        task_id: claim.task_id,
        agent_run_id,
        fence_generation,
        claimed_at: claim.claimed_at,
        previous_lease_expires_at,
        lease_expires_at,
        heartbeat_at,
        extended_seconds: DEFAULT_CLAIM_LEASE_SECONDS,
    })
}

/// The `blockedReason` a reclaimed Task carries: its Run stopped proving it was still alive, so
/// execution authority is gone until somebody restores the executor and explicitly resumes.
/// The literal is the LOOM-facing name of ACCP's `EXECUTION_AUTHORITY_LOST` `error_code`.
const LOOM_EXECUTION_AUTHORITY_LOST: &str = "loom.execution_authority_lost";

/// One claim the sweep reclaimed: the lease that ran out, the Run that stopped proving it was
/// alive, and whether the Task was moved to `BLOCKED` for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomReclaimedClaim {
    pub claim_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    /// The fence the lost Run was holding. Reclaiming never advances it; the next takeover does.
    pub fence_generation: i64,
    /// The lease that was already in the past when the sweep judged it.
    pub lease_expires_at: String,
    /// The instant the sweep released the claim.
    pub released_at: String,
    /// True when this reclaim also moved the Task to `BLOCKED`. A Task that already reached a
    /// concluded state keeps it (see [`reclaim_lost_claims`]).
    pub task_blocked: bool,
}

/// Reclaim receipt: what one Mission's sweep found and closed, judged against one clock instant.
/// The list is empty when there was nothing to reclaim, which is also what a replay returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomReclaimLostClaimsResult {
    pub mission_id: String,
    pub evaluated_at: String,
    pub reclaimed: Vec<LoomReclaimedClaim>,
}

/// LOOM reclaim path: close the claims whose holder lost execution authority.
///
/// Ported from ACCP `internal/controlplane/reconcile.go` (`Reconcile` / `reconcileProject`,
/// `77f05778e194b3dca04cc14851c2b8e1aafdce65`): a Run whose lease ran out while it still held the
/// Task is `LOST`; the Task it was executing becomes `BLOCKED` and an event records the lost
/// authority. Like ACCP's pass this never authorizes a retry — that is a later decision.
///
/// The rules:
///
/// * only claims of this Mission that are unreleased *and* whose lease is already in the past are
///   touched, using the same [`lease_expired`] rule the claim, heartbeat and submit paths use, so
///   an unreadable lease is lost authority rather than proof of life;
/// * the claim is released by writing `released_at` — the fence generation is never advanced here,
///   because a released claim is a conclusion and the next takeover advances the fence itself;
/// * a Task that is still `READY` (it was claimed and never delivered) becomes `BLOCKED` with
///   `blockedReason = 'loom.execution_authority_lost'` and one domain event. A Task that already
///   reached a concluded state (`DONE`, `CANCELED`) or was delivered for review (`IN_REVIEW`) is
///   not rolled back: an accepted verdict and a delivered candidate are not a lost Run, exactly as
///   ACCP's reconcile only closes Runs that were still `RUNNING`. An already `BLOCKED` Task keeps
///   the reason that blocked it;
/// * the pass is idempotent: a released claim is never selected again, so a replay returns an empty
///   list and writes nothing.
///
/// The caller owns one Mission; the sweep is written to be repeated by a later scheduler (M5)
/// without any per-Task bookkeeping of its own.
pub fn reclaim_lost_claims(
    database: &mut Database,
    mission_id: &str,
) -> Result<LoomReclaimLostClaimsResult> {
    let mission_id = required_field("claim reclaim", "missionId", mission_id)?;
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Like every other LOOM write, the clock is read only after the write lock is held: a lease
    // that lapses while this sweep waits for the lock is expired, not live.
    let now = chrono::Utc::now();
    let reclaimed_at = now.to_rfc3339();
    let camp_id: Option<String> = transaction
        .query_row(
            "SELECT camp_id FROM mission WHERE id=?1",
            [&mission_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(camp_id) = camp_id else {
        return Err(LoomCommandError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} does not exist"),
        ));
    };
    let plan_id: Option<String> = transaction
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [&mission_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(plan_id) = plan_id else {
        // No plan means no claim: a Mission that never imported one has nothing to reclaim.
        transaction.commit()?;
        return Ok(LoomReclaimLostClaimsResult {
            mission_id,
            evaluated_at: reclaimed_at,
            reclaimed: Vec::new(),
        });
    };
    let open_claims: Vec<(String, String, String, i64, String)> = {
        let mut statement = transaction.prepare(
            "SELECT claim_id, task_id, agent_run_id, fence_generation, lease_expires_at
             FROM loom_claim
             WHERE plan_id=?1 AND released_at IS NULL
             ORDER BY task_id, fence_generation",
        )?;
        statement
            .query_map([&plan_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut reclaimed = Vec::new();
    for (claim_id, task_id, agent_run_id, fence_generation, lease_expires_at) in open_claims {
        // A live lease belongs to its holder and is never reclaimed by a sweep.
        if !lease_expired(&lease_expires_at, now) {
            continue;
        }
        let task_status: String = transaction.query_row(
            "SELECT status FROM loom_task WHERE plan_id=?1 AND task_id=?2",
            params![&plan_id, &task_id],
            |row| row.get(0),
        )?;
        let released = transaction.execute(
            "UPDATE loom_claim SET released_at=?1 WHERE claim_id=?2 AND released_at IS NULL",
            params![&reclaimed_at, &claim_id],
        )?;
        if released != 1 {
            continue;
        }
        // Only work that was still expected is blocked. `READY` means "claimed and not yet
        // delivered": its executor lost authority mid-flight, which is the ACCP `LOST` case.
        // `DONE`/`CANCELED` are concluded and `IN_REVIEW` has a delivered Candidate waiting for a
        // verdict; none of those is a Run that reconcile may close.
        let task_blocked = if task_status == "READY" {
            let updated = transaction.execute(
                "UPDATE loom_task SET status='BLOCKED', blocked_reason=?1, updated_at=?2,
                                     revision=revision+1
                 WHERE plan_id=?3 AND task_id=?4 AND status='READY'",
                params![
                    LOOM_EXECUTION_AUTHORITY_LOST,
                    &reclaimed_at,
                    &plan_id,
                    &task_id
                ],
            )?;
            updated == 1
        } else {
            false
        };
        crate::collaboration::append_domain_event(
            &transaction,
            LOOM_EXECUTION_AUTHORITY_LOST,
            Some(&camp_id),
            Some(("loom_task", &task_id)),
            &crate::command::ActorRef::System {
                component_id: "loom.watchdog".into(),
            },
            None,
            &serde_json::json!({
                "taskId": task_id,
                "claimId": claim_id,
                "agentRunId": agent_run_id,
                "fenceGeneration": fence_generation,
                "leaseExpiresAt": lease_expires_at,
                "releasedAt": reclaimed_at,
                "taskStatus": if task_blocked { "BLOCKED" } else { task_status.as_str() },
                "blockedReason": if task_blocked { Some(LOOM_EXECUTION_AUTHORITY_LOST) } else { None },
            }),
        )?;
        reclaimed.push(LoomReclaimedClaim {
            claim_id,
            task_id,
            agent_run_id,
            fence_generation,
            lease_expires_at,
            released_at: reclaimed_at.clone(),
            task_blocked,
        });
    }
    transaction.commit()?;
    Ok(LoomReclaimLostClaimsResult {
        mission_id,
        evaluated_at: reclaimed_at,
        reclaimed,
    })
}

/// What the producing side claims about its own delivery. The persisted literals stay
/// uppercase; the wire shape is the contract's lowercase one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomVerificationStatus {
    Unverified,
    Verified,
    Failed,
}

impl LoomVerificationStatus {
    fn parse(raw: &str) -> Result<Self> {
        match raw {
            "UNVERIFIED" => Ok(Self::Unverified),
            "VERIFIED" => Ok(Self::Verified),
            "FAILED" => Ok(Self::Failed),
            other => anyhow::bail!("LOOM candidate has an unknown verification status {other}"),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Unverified => "UNVERIFIED",
            Self::Verified => "VERIFIED",
            Self::Failed => "FAILED",
        }
    }
}

/// What the Owner later decided about the delivery. Independent of the verification axis,
/// so a candidate can be VERIFIED and still PENDING acceptance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomAcceptanceStatus {
    Pending,
    Accepted,
    Rejected,
}

impl LoomAcceptanceStatus {
    fn parse(raw: &str) -> Result<Self> {
        match raw {
            "PENDING" => Ok(Self::Pending),
            "ACCEPTED" => Ok(Self::Accepted),
            "REJECTED" => Ok(Self::Rejected),
            other => anyhow::bail!("LOOM candidate has an unknown acceptance status {other}"),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Accepted => "ACCEPTED",
            Self::Rejected => "REJECTED",
        }
    }
}

/// Candidate input: the delivery one Run submits for the Task it still holds. `commandId`
/// is the idempotency key, and the identity of the holding lease — `agentRunId`, `claimId`
/// and `fenceGeneration` — is the fence the Run presents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomCandidateRecordInput {
    pub mission_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    /// The claim the Run believes it holds; a takeover by a later generation replaces it.
    pub claim_id: String,
    /// The fence generation of that claim, so a stale lease cannot submit after a takeover.
    pub fence_generation: i64,
    pub command_id: String,
    pub content_hash: String,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    pub acceptance_criteria_version: String,
    #[serde(default)]
    pub previous_candidate_id: Option<String>,
}

/// Candidate receipt: the immutable row a submission created, plus the replay flag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomCandidateRecordResult {
    pub candidate_id: String,
    pub mission_id: String,
    pub plan_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    pub content_hash: String,
    pub evidence_ids: Vec<String>,
    pub acceptance_criteria_version: String,
    pub previous_candidate_id: Option<String>,
    pub verification_status: LoomVerificationStatus,
    pub acceptance_status: LoomAcceptanceStatus,
    pub created_at: String,
    /// True when the same `commandId` replayed and no new candidate was written.
    pub replayed: bool,
}

/// One persisted candidate; the row is read back whole because it is never rewritten.
struct StoredCandidate {
    candidate_id: String,
    plan_id: String,
    task_id: String,
    agent_run_id: String,
    content_hash: String,
    evidence_ids_json: String,
    acceptance_criteria_version: String,
    previous_candidate_id: Option<String>,
    verification_status: String,
    acceptance_status: String,
    created_at: String,
}

impl StoredCandidate {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            candidate_id: row.get(0)?,
            plan_id: row.get(1)?,
            task_id: row.get(2)?,
            agent_run_id: row.get(3)?,
            content_hash: row.get(4)?,
            evidence_ids_json: row.get(5)?,
            acceptance_criteria_version: row.get(6)?,
            previous_candidate_id: row.get(7)?,
            verification_status: row.get(8)?,
            acceptance_status: row.get(9)?,
            created_at: row.get(10)?,
        })
    }

    fn into_result(self, mission_id: &str, replayed: bool) -> Result<LoomCandidateRecordResult> {
        // Parse before the owning fields move, so the error context can still name the id.
        let evidence_ids: Vec<String> = serde_json::from_str(&self.evidence_ids_json)
            .with_context(|| {
                format!(
                    "candidate {} evidenceIds are not a list of references",
                    self.candidate_id
                )
            })?;
        Ok(LoomCandidateRecordResult {
            candidate_id: self.candidate_id,
            mission_id: mission_id.to_string(),
            plan_id: self.plan_id,
            task_id: self.task_id,
            agent_run_id: self.agent_run_id,
            content_hash: self.content_hash,
            evidence_ids,
            acceptance_criteria_version: self.acceptance_criteria_version,
            previous_candidate_id: self.previous_candidate_id,
            verification_status: LoomVerificationStatus::parse(&self.verification_status)?,
            acceptance_status: LoomAcceptanceStatus::parse(&self.acceptance_status)?,
            created_at: self.created_at,
            replayed,
        })
    }
}

/// The live claim a submitting Run must hold: the fence is the Run identity, the claim
/// identity, the fence generation and an unexpired lease, never a task state alone.
///
/// LOOM 自有决定：同一个类型既是提交侧的 fence，也是只读口
/// [`live_claim_for_run`] 的返回值，不再造平行的镜像类型。
pub(crate) struct LiveClaim {
    pub(crate) claim_id: String,
    pub(crate) agent_run_id: String,
    pub(crate) fence_generation: i64,
    pub(crate) lease_expires_at: String,
}

/// LOOM candidate path: a Run submits the delivery for the Task it holds, and the Task
/// moves `READY` → `IN_REVIEW`. The Run must still hold a live claim whose `agentRunId`,
/// `claimId` and `fenceGeneration` match the submission (the submit-side fence), the
/// acceptance criteria version must be the Plan's own, and everything is checked and
/// written in one immediate transaction so a rejected submission leaves neither a candidate
/// nor a moved Task behind. The clock is read after the write lock is held, because a lease
/// that lapses while the command waits for the lock is expired, not still live.
pub fn candidate_record(
    database: &mut Database,
    input: LoomCandidateRecordInput,
) -> Result<LoomCandidateRecordResult> {
    let mission_id = required_field("candidate record", "missionId", &input.mission_id)?;
    let task_id = required_field("candidate record", "taskId", &input.task_id)?;
    let agent_run_id = required_field("candidate record", "agentRunId", &input.agent_run_id)?;
    let claim_id = required_field("candidate record", "claimId", &input.claim_id)?;
    let fence_generation = input.fence_generation;
    let command_id = required_field("candidate record", "commandId", &input.command_id)?;
    let content_hash = required_field("candidate record", "contentHash", &input.content_hash)?;
    let acceptance_criteria_version = required_field(
        "candidate record",
        "acceptanceCriteriaVersion",
        &input.acceptance_criteria_version,
    )?;
    let mut evidence_ids = Vec::with_capacity(input.evidence_ids.len());
    for evidence_id in &input.evidence_ids {
        let evidence_id = evidence_id.trim();
        if evidence_id.is_empty() {
            return Err(LoomCommandError::rejection(
                LOOM_INVALID_INPUT,
                "every candidate evidenceId must be a non-empty reference",
            ));
        }
        evidence_ids.push(evidence_id.to_string());
    }
    let evidence_ids_json = serde_json::to_string(&evidence_ids)?;
    let previous_candidate_id = input
        .previous_candidate_id
        .as_deref()
        .map(str::trim)
        .filter(|candidate_id| !candidate_id.is_empty())
        .map(str::to_string);

    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Read the clock only once the write lock is held: the lease is judged against the time
    // inside the transaction, so a lease that lapsed while this command waited for the lock
    // is seen as expired. `created_at` reuses that same instant, so one transaction never
    // stamps two different times.
    let now = chrono::Utc::now();
    let created_at = now.to_rfc3339();
    let mission_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM mission WHERE id=?1)",
        [&mission_id],
        |row| row.get(0),
    )?;
    if !mission_exists {
        return Err(LoomCommandError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} does not exist"),
        ));
    }
    let plan: Option<(String, String)> = transaction
        .query_row(
            "SELECT plan_id, acceptance_criteria_version FROM loom_plan WHERE mission_id=?1",
            [&mission_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((plan_id, plan_criteria_version)) = plan else {
        return Err(LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} has no LOOM plan"),
        ));
    };
    // Evidence stopped being a bare string in migration 224: every id must name an artifact of
    // this plan, so a Candidate cannot cite something nobody can read back.
    ensure_evidence_artifacts(&transaction, &plan_id, &evidence_ids)?;
    let status: Option<String> = transaction
        .query_row(
            "SELECT status FROM loom_task WHERE plan_id=?1 AND task_id=?2",
            params![&plan_id, &task_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(status) = status else {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_FOUND,
            format!("task {task_id} does not belong to the plan of mission {mission_id}"),
        ));
    };

    // A replay returns the candidate the command already recorded; it must not depend on
    // the Task state the first submission moved, and only the same Task and Run may replay.
    let replay: Option<StoredCandidate> = transaction
        .query_row(
            "SELECT candidate_id, plan_id, task_id, agent_run_id, content_hash,
                    evidence_ids_json, acceptance_criteria_version, previous_candidate_id,
                    verification_status, acceptance_status, created_at
             FROM loom_candidate WHERE command_id=?1",
            [&command_id],
            StoredCandidate::read,
        )
        .optional()?;
    if let Some(candidate) = replay {
        if candidate.task_id != task_id || candidate.agent_run_id != agent_run_id {
            return Err(LoomCommandError::rejection(
                LOOM_CANDIDATE_COMMAND_REUSED,
                format!(
                    "commandId {command_id} already recorded candidate {} for task {} held by agentRun {}",
                    candidate.candidate_id, candidate.task_id, candidate.agent_run_id
                ),
            ));
        }
        return candidate.into_result(&mission_id, true);
    }

    // A verdict binds to a frozen snapshot, so the submission must name the Plan's version.
    if plan_criteria_version != acceptance_criteria_version {
        return Err(LoomCommandError::rejection(
            LOOM_ACCEPTANCE_CRITERIA_VERSION_MISMATCH,
            format!(
                "plan {plan_id} is pinned to acceptance criteria version {plan_criteria_version}, not {acceptance_criteria_version}"
            ),
        ));
    }
    if let Some(previous_candidate_id) = &previous_candidate_id {
        let owner: Option<String> = transaction
            .query_row(
                "SELECT task_id FROM loom_candidate WHERE candidate_id=?1",
                [previous_candidate_id],
                |row| row.get(0),
            )
            .optional()?;
        if owner.as_deref() != Some(task_id.as_str()) {
            return Err(LoomCommandError::rejection(
                LOOM_CANDIDATE_PREVIOUS_INVALID,
                format!(
                    "previousCandidateId {previous_candidate_id} is not an earlier candidate of task {task_id}"
                ),
            ));
        }
    }

    // Submit-side fence: the Task must still be held by this very Run on a live lease.
    let claim: Option<LiveClaim> = transaction
        .query_row(
            "SELECT claim_id, agent_run_id, fence_generation, lease_expires_at FROM loom_claim
             WHERE plan_id=?1 AND task_id=?2 AND released_at IS NULL",
            params![&plan_id, &task_id],
            |row| {
                Ok(LiveClaim {
                    claim_id: row.get(0)?,
                    agent_run_id: row.get(1)?,
                    fence_generation: row.get(2)?,
                    lease_expires_at: row.get(3)?,
                })
            },
        )
        .optional()?;
    let Some(claim) = claim else {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_ABSENT,
            format!("task {task_id} carries no unreleased claim to submit under"),
        ));
    };
    if lease_expired(&claim.lease_expires_at, now) {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_EXPIRED,
            format!(
                "claim {} on task {task_id} expired at {}",
                claim.claim_id, claim.lease_expires_at
            ),
        ));
    }
    if claim.agent_run_id != agent_run_id {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_AGENT_RUN_MISMATCH,
            format!(
                "task {task_id} is held by claim {} for agentRun {}, not {agent_run_id}",
                claim.claim_id, claim.agent_run_id
            ),
        ));
    }
    // The Run identity alone is not the fence: the same agentRun may take the Task over with
    // a new commandId after its old lease expired, which replaces the claim and advances the
    // generation. A submission carrying the previous pair is a stale lease and is refused.
    if claim.claim_id != claim_id {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_FENCE_STALE,
            format!(
                "task {task_id} is held by claim {}, not the stale claim {claim_id}",
                claim.claim_id
            ),
        ));
    }
    if claim.fence_generation != fence_generation {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_FENCE_STALE,
            format!(
                "claim {} on task {task_id} is at fence generation {}, not the stale generation {fence_generation}",
                claim.claim_id, claim.fence_generation
            ),
        ));
    }
    // Only a READY Task can receive its first delivery; `IN_REVIEW` already has one.
    if status != "READY" {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_READY,
            format!("LOOM task {task_id} is {status} and cannot submit a candidate"),
        ));
    }

    // A rework has to chain. Once a Task carries a Candidate, the next submission must name the
    // newest one as `previousCandidateId`: skipping the link (or pointing at an older version)
    // would let two deliveries both claim to be the current version, and a verdict could then be
    // attached to a lineage that never happened. This is judged after the Task-state fence, so a
    // Task that cannot take a delivery at all still reports its state rather than a chain error.
    let newest_candidate: Option<String> = transaction
        .query_row(
            "SELECT candidate_id FROM loom_candidate WHERE plan_id=?1 AND task_id=?2
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![&plan_id, &task_id],
            |row| row.get(0),
        )
        .optional()?;
    match (
        newest_candidate.as_deref(),
        previous_candidate_id.as_deref(),
    ) {
        (None, None) => {}
        (Some(newest), Some(previous)) if previous == newest => {}
        (Some(newest), Some(previous)) => {
            return Err(LoomCommandError::rejection(
                LOOM_CANDIDATE_PREVIOUS_INVALID,
                format!(
                    "task {task_id} is at candidate {newest}; previousCandidateId must name it, not {previous}"
                ),
            ));
        }
        (Some(newest), None) => {
            return Err(LoomCommandError::rejection(
                LOOM_CANDIDATE_PREVIOUS_INVALID,
                format!(
                    "task {task_id} already carries candidate {newest}; a rework must name it as previousCandidateId"
                ),
            ));
        }
        (None, Some(previous)) => {
            return Err(LoomCommandError::rejection(
                LOOM_CANDIDATE_PREVIOUS_INVALID,
                format!(
                    "task {task_id} carries no earlier candidate, so {previous} cannot be its previous version"
                ),
            ));
        }
    }

    let candidate_id = format!("candidate_{}", uuid::Uuid::new_v4().simple());
    transaction.execute(
        "INSERT INTO loom_candidate(candidate_id,plan_id,task_id,agent_run_id,command_id,
                                   content_hash,evidence_ids_json,acceptance_criteria_version,
                                   previous_candidate_id,verification_status,acceptance_status,
                                   created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![
            &candidate_id,
            &plan_id,
            &task_id,
            &agent_run_id,
            &command_id,
            &content_hash,
            &evidence_ids_json,
            &acceptance_criteria_version,
            previous_candidate_id.as_deref(),
            LoomVerificationStatus::Unverified.as_str(),
            LoomAcceptanceStatus::Pending.as_str(),
            &created_at,
        ],
    )?;
    transaction.execute(
        "UPDATE loom_task SET status='IN_REVIEW', updated_at=?1, revision=revision+1
         WHERE plan_id=?2 AND task_id=?3",
        params![&created_at, &plan_id, &task_id],
    )?;
    transaction.commit()?;

    Ok(LoomCandidateRecordResult {
        candidate_id,
        mission_id,
        plan_id,
        task_id,
        agent_run_id,
        content_hash,
        evidence_ids,
        acceptance_criteria_version,
        previous_candidate_id,
        verification_status: LoomVerificationStatus::Unverified,
        acceptance_status: LoomAcceptanceStatus::Pending,
        created_at,
        replayed: false,
    })
}
/// One per-criterion verdict the Owner recorded. The list is bound by `criterionId`, never by
/// array order, so a reordered submission cannot silently mark a different criterion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomAcceptanceCriterionResult {
    pub criterion_id: String,
    pub satisfied: bool,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default)]
    pub note: Option<String>,
}

/// The Owner's verdict on a Candidate. Accepted is the only value that can release an
/// `ARTIFACT_ACCEPTED` dependency.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomReviewVerdict {
    Accepted,
    Rejected,
}

impl LoomReviewVerdict {
    fn parse(raw: &str) -> Result<Self> {
        match raw {
            "ACCEPTED" => Ok(Self::Accepted),
            "REJECTED" => Ok(Self::Rejected),
            other => anyhow::bail!("LOOM review has an unknown verdict {other}"),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Accepted => "ACCEPTED",
            Self::Rejected => "REJECTED",
        }
    }
}

/// Read model of an immutable Review. `planId`/`taskId` stay in storage for referential
/// integrity; the wire shape is the contract's `LoomReview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomReview {
    pub review_id: String,
    pub candidate_id: String,
    pub acceptance_criteria_version: String,
    pub verdict: LoomReviewVerdict,
    pub reason: String,
    pub criteria_results: Vec<LoomAcceptanceCriterionResult>,
    pub reviewer_id: String,
    pub reviewed_at: String,
}

/// Read model of a recorded Candidate, carrying the acceptance criteria snapshot it was
/// pinned to rather than a bare version, so a Review can be checked against it without a
/// second read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomCandidate {
    pub candidate_id: String,
    pub task_id: String,
    pub agent_run_id: String,
    pub content_hash: String,
    pub evidence_ids: Vec<String>,
    pub acceptance_criteria: LoomAcceptanceCriteriaSnapshot,
    pub previous_candidate_id: Option<String>,
    pub verification_status: LoomVerificationStatus,
    pub acceptance_status: LoomAcceptanceStatus,
    pub created_at: String,
}

/// Review submission: the Owner's immutable verdict on one Candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomReviewRecordInput {
    pub mission_id: String,
    pub task_id: String,
    pub candidate_id: String,
    pub command_id: String,
    pub acceptance_criteria_version: String,
    pub verdict: LoomReviewVerdict,
    pub reason: String,
    pub criteria_results: Vec<LoomAcceptanceCriterionResult>,
    /// Injected by the Host from the trusted identity; clients must not send this field.
    /// The dispatch layer overwrites whatever the payload carries with CURRENT_USER_ID.
    #[serde(default)]
    pub reviewer_id: String,
}

/// Review receipt: the recorded verdict plus what it moved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomReviewRecordResult {
    pub review: LoomReview,
    pub mission_id: String,
    pub plan_id: String,
    pub task_id: String,
    pub task_status: LoomTaskStatus,
    pub candidate_acceptance_status: LoomAcceptanceStatus,
    /// Dependencies whose release this verdict froze, in dependency order.
    pub released_dependency_ids: Vec<String>,
    /// True when the same `commandId` replayed and nothing new was written.
    pub replayed: bool,
}

/// Every Candidate the Mission's plan produced, oldest first.
/// Filesystem digest of one artifact. The Host computes this; nothing here trusts a payload.
///
/// The bytes are read through a handle that refuses to follow a link at any component, because the
/// path was only proven to stay inside the workspace a moment earlier: between `resolve_artifact_path`
/// and a plain `std::fs::read` the file can be swapped for a symlink pointing outside the workspace,
/// and a by-path read would then hash bytes nobody validated.
fn artifact_digest(path: &std::path::Path) -> Result<(String, i64)> {
    use sha2::Digest;
    use std::io::Read;

    let mut file = crate::local_attachment_snapshot::open_resolved_file_without_following(path)
        .with_context(|| format!("LOOM artifact {} is not readable", path.to_string_lossy()))?;
    let mut hasher = sha2::Sha256::new();
    let mut size_bytes: i64 = 0;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .with_context(|| format!("LOOM artifact {} is not readable", path.to_string_lossy()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        size_bytes = size_bytes
            .checked_add(read as i64)
            .context("LOOM artifact size overflowed")?;
    }
    // The handle is not a snapshot: a file that was appended to or truncated while it was being
    // read would otherwise be recorded with a digest over a length nobody saw. Compare the bytes
    // actually read with the size the same handle reports now.
    let declared_len = file
        .metadata()
        .with_context(|| format!("LOOM artifact {} cannot be sized", path.to_string_lossy()))?
        .len();
    if declared_len != size_bytes as u64 {
        anyhow::bail!(
            "LOOM artifact {} changed while it was being read ({} of {declared_len} bytes)",
            path.to_string_lossy(),
            size_bytes
        );
    }
    let digest = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok((digest, size_bytes))
}

/// Test-only seam between resolving an artifact path and reading its bytes.
///
/// The swap this guards against happens inside that window, and no test can schedule it from the
/// outside: by the time the command is called, the file is already whatever the caller left behind.
/// A test installs a callback here and the next registration on the *same thread* takes it exactly
/// once — thread-local on purpose, because the test binary runs cases in parallel and a shared slot
/// would let one case steal another case's callback. Compiled out of every non-test build, so the
/// shipped path carries no hook.
#[cfg(test)]
mod artifact_swap_hook {
    use std::cell::RefCell;

    thread_local! {
        static PENDING: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
    }

    pub(super) fn install(callback: Box<dyn FnOnce()>) {
        PENDING.with(|slot| *slot.borrow_mut() = Some(callback));
    }

    pub(super) fn run() {
        let callback = PENDING.with(|slot| slot.borrow_mut().take());
        if let Some(callback) = callback {
            callback();
        }
    }
}

/// Resolve a Mission-relative artifact path, refusing anything that leaves the workspace.
fn resolve_artifact_path(
    workspace: &std::path::Path,
    relative_path: &str,
) -> Result<std::path::PathBuf> {
    let candidate = std::path::Path::new(relative_path);
    let leaves_workspace = candidate.is_absolute()
        || candidate.components().any(|part| {
            matches!(
                part,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        });
    if leaves_workspace {
        return Err(LoomCommandError::rejection(
            LOOM_ARTIFACT_PATH_REJECTED,
            format!("artifact path {relative_path} must stay inside the mission workspace"),
        ));
    }
    let joined = workspace.join(candidate);
    // A symlink inside the workspace can still point outside it, so the resolved path is what
    // has to stay contained, not the joined one.
    let resolved = std::fs::canonicalize(&joined).unwrap_or(joined);
    let root = std::fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    if !resolved.starts_with(&root) {
        return Err(LoomCommandError::rejection(
            LOOM_ARTIFACT_PATH_REJECTED,
            format!("artifact path {relative_path} resolves outside the mission workspace"),
        ));
    }
    if !resolved.is_file() {
        return Err(LoomCommandError::rejection(
            LOOM_ARTIFACT_PATH_REJECTED,
            format!("artifact path {relative_path} is not a readable file"),
        ));
    }
    Ok(resolved)
}

/// The workspace a Mission's artifacts live in. Read from the Camp binding rather than the
/// payload, so a caller cannot point registration at a directory of its choosing.
///
/// A Mission that has ever had its own Git worktree produces files there, so its newest
/// Mission workspace is the root for good: while that workspace is not `ready` (preparing,
/// cleaning up or cleaned) the evidence is unreadable rather than silently re-rooted at the
/// project path. Only a Mission that never had a worktree uses the Camp project path.
/// Registration and verification share this one function, so they always agree on the root.
fn mission_workspace(
    connection: &rusqlite::Connection,
    mission_id: &str,
) -> Result<std::path::PathBuf> {
    let isolated: Option<(String, String)> = connection
        .query_row(
            "SELECT working_directory, state FROM mission_workspace
             WHERE mission_id=?1
               AND execution_host_id=(SELECT id FROM mission_execution_host WHERE singleton=1)
             ORDER BY generation DESC, updated_at DESC LIMIT 1",
            [mission_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((path, state)) = isolated {
        if state == "ready" && !path.trim().is_empty() {
            return Ok(std::path::PathBuf::from(path));
        }
        return Err(LoomCommandError::rejection(
            LOOM_EVIDENCE_UNREADABLE,
            format!(
                "mission {mission_id} works in an isolated workspace that is {state}; its evidence cannot be read until the workspace is ready again"
            ),
        ));
    }
    let project_path: Option<String> = connection
        .query_row(
            "SELECT camp.project_path FROM mission JOIN camp ON camp.id=mission.camp_id
             WHERE mission.id=?1",
            [mission_id],
            |row| row.get(0),
        )
        .optional()?;
    match project_path {
        Some(path) if !path.trim().is_empty() => Ok(std::path::PathBuf::from(path)),
        _ => Err(LoomCommandError::rejection(
            LOOM_MISSION_NOT_FOUND,
            format!("mission {mission_id} has no workspace to register artifacts in"),
        )),
    }
}

/// Register one artifact for the Mission's plan and return the immutable row.
///
/// The bytes are archived in the Managed Blob store before the artifact row commits, so a later
/// verification re-reads what was registered instead of whatever the workspace file holds then.
///
/// Registering the same path, Task, producer and bytes replays that immutable version (and gives
/// a historical artifact its missing snapshot). Changed bytes or a new producer Run create a new
/// artifact id at the same logical path. Older candidates continue to read their own archives.
///
/// Local evidence is fenced exactly like remote evidence: a registration that names both a producer
/// Run and a Task is only written while that Run holds the Task's live claim, so an unclaimed or
/// taken-over Run can never deposit evidence under somebody else's Task.
pub fn artifact_register(
    database: &mut Database,
    creator_id: &str,
    input: LoomArtifactRegisterInput,
) -> Result<LoomArtifactRegisterResult> {
    let mission_id = required_field("artifact register", "missionId", &input.mission_id)?;
    let relative_path = required_field("artifact register", "relativePath", &input.relative_path)?;
    let creator_id = required_field("artifact register", "creatorId", creator_id)?;
    let task_id = input
        .task_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let agent_run_id = input
        .agent_run_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let content_type = input
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    // Phase one is read-only. Everything registration needs to know about the Mission, its plan,
    // the Task and the file is proven before a single byte leaves the workspace, because copying
    // those bytes happens outside the artifact transaction.
    let (workspace, plan_id) = {
        let connection = database.connection();
        refuse_remote_artifact_producer(connection, agent_run_id.as_deref())?;
        let workspace = mission_workspace(connection, &mission_id)?;
        let plan_id = artifact_plan(connection, &mission_id)?;
        ensure_artifact_task(connection, &plan_id, &mission_id, task_id.as_deref())?;
        ensure_artifact_claim(
            connection,
            agent_run_id.as_deref(),
            &plan_id,
            task_id.as_deref(),
            chrono::Utc::now(),
        )?;
        (workspace, plan_id)
    };
    let data_dir = snapshot::data_directory(database)?;

    let resolved = resolve_artifact_path(&workspace, &relative_path)?;
    #[cfg(test)]
    artifact_swap_hook::run();
    let (bytes, sha256, size_bytes) =
        snapshot::read_artifact_bytes(&resolved).map_err(|error| {
            LoomCommandError::rejection(
                LOOM_ARTIFACT_PATH_REJECTED,
                format!(
                    "artifact {relative_path} cannot be read without following links: {error:#}"
                ),
            )
        })?;

    // The bytes are frozen in the Managed Blob store before the artifact row exists. The candidate
    // marker makes that safe without a second transaction: a crash, or any refusal below, leaves a
    // Blob the GC collects instead of an artifact pointing at bytes nobody wrote down.
    let media_type = content_type
        .as_deref()
        .filter(|value| !value.is_empty() && value.len() <= 127 && value.contains('/'))
        .unwrap_or("application/octet-stream");
    let candidate = ManagedBlobStore::new(&data_dir).put_bytes_candidate(
        database,
        &bytes,
        media_type,
        "sensitive",
        // Archived artifact bytes are Run execution-lifecycle content: the historical managed_blob
        // owner CHECK admits only these owners, a candidate whose registration failed before its
        // artifact row committed stays collectable, and a committed snapshot protects the Blob
        // through its Foreign Key.
        GC_OWNER_EXECUTION_LIFECYCLE,
    )?;
    if candidate.sha256 != sha256 || candidate.byte_size != size_bytes as u64 {
        anyhow::bail!("Managed Blob candidate does not hold the bytes that were read");
    }

    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Every fact phase one proved is proved again under the write lock: the archive is only sound
    // while the Mission, its plan, the Task and the file are still the facts it was built from.
    refuse_remote_artifact_producer(&transaction, agent_run_id.as_deref())?;
    let plan_id_now = artifact_plan(&transaction, &mission_id)?;
    if plan_id_now != plan_id {
        return Err(LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} changed its LOOM plan while the artifact was archived"),
        ));
    }
    ensure_artifact_task(&transaction, &plan_id, &mission_id, task_id.as_deref())?;
    // The fence is judged again under the write lock, against a clock read inside it: a lease that
    // lapsed while this command waited for the lock is expired, not still live, so the archived
    // bytes can never be recorded under a claim the producer has already lost.
    ensure_artifact_claim(
        &transaction,
        agent_run_id.as_deref(),
        &plan_id,
        task_id.as_deref(),
        chrono::Utc::now(),
    )?;
    let workspace_now = mission_workspace(&transaction, &mission_id)?;
    let resolved_now = resolve_artifact_path(&workspace_now, &relative_path).map_err(|error| {
        LoomCommandError::rejection(
            LOOM_ARTIFACT_PATH_REJECTED,
            format!("artifact {relative_path} cannot be read without following links: {error:#}"),
        )
    })?;
    let (_, sha256_now, size_bytes_now) =
        snapshot::read_artifact_bytes(&resolved_now).map_err(|error| {
            LoomCommandError::rejection(
                LOOM_ARTIFACT_PATH_REJECTED,
                format!(
                    "artifact {relative_path} cannot be read without following links: {error:#}"
                ),
            )
        })?;
    if sha256_now != sha256 || size_bytes_now != size_bytes {
        return Err(LoomCommandError::rejection(
            LOOM_ARTIFACT_CONTENT_CHANGED,
            format!(
                "artifact {relative_path} changed while it was being archived; nothing was recorded"
            ),
        ));
    }

    // A path names a mutable workspace file, not an immutable artifact identity.
    // Keep the producer and bytes in the replay key so rework creates a new row
    // without borrowing another Run's evidence or changing any older snapshot.
    let existing: Option<String> = transaction
        .query_row(
            "SELECT artifact_id FROM loom_artifact
             WHERE plan_id=?1 AND origin_key='local' AND relative_path=?2
               AND task_id IS ?3 AND agent_run_id IS ?4 AND creator_id=?5 AND sha256=?6",
            params![
                &plan_id,
                &relative_path,
                &task_id,
                &agent_run_id,
                &creator_id,
                &sha256
            ],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(artifact_id) = existing {
        // Same bytes: replay the row. An artifact registered before archiving existed gets its
        // snapshot here, and only because the file still has the digest that row recorded.
        snapshot::record(
            &transaction,
            &artifact_id,
            &candidate.id,
            &sha256,
            size_bytes,
        )?;
        attach_gc_candidate(&transaction, &candidate.id)?;
        let artifact = read_stored_artifact(&transaction, &artifact_id)?;
        transaction.commit()?;
        return Ok(LoomArtifactRegisterResult {
            artifact,
            replayed: true,
        });
    }

    let artifact = LoomArtifact {
        artifact_id: format!("artifact_{}", uuid::Uuid::new_v4().simple()),
        plan_id: plan_id.clone(),
        task_id: task_id.clone(),
        agent_run_id: agent_run_id.clone(),
        relative_path: relative_path.clone(),
        sha256,
        size_bytes,
        content_type,
        creator_id,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    transaction.execute(
        "INSERT INTO loom_artifact(artifact_id,plan_id,task_id,agent_run_id,relative_path,sha256,
                                   size_bytes,content_type,creator_id,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            &artifact.artifact_id,
            &artifact.plan_id,
            &artifact.task_id,
            &artifact.agent_run_id,
            &artifact.relative_path,
            &artifact.sha256,
            artifact.size_bytes,
            &artifact.content_type,
            &artifact.creator_id,
            &artifact.created_at,
        ],
    )?;
    snapshot::record(
        &transaction,
        &artifact.artifact_id,
        &candidate.id,
        &artifact.sha256,
        artifact.size_bytes,
    )?;
    attach_gc_candidate(&transaction, &candidate.id)?;
    transaction.commit()?;
    Ok(LoomArtifactRegisterResult {
        artifact,
        replayed: false,
    })
}

/// Remote producers own their own archive path; a local registration may not stand in for one.
fn refuse_remote_artifact_producer(
    connection: &rusqlite::Connection,
    agent_run_id: Option<&str>,
) -> Result<()> {
    let Some(run_id) = agent_run_id else {
        return Ok(());
    };
    if crate::remote_execution::authority_table_available(connection, "agent_run_execution_target")?
        && crate::remote_execution::load_run_target(connection, run_id)?.is_some()
    {
        return Err(LoomCommandError::rejection(
            LOOM_ARTIFACT_PATH_REJECTED,
            "Remote producer evidence must use its authenticated archive registration path",
        ));
    }
    Ok(())
}

fn artifact_plan(connection: &rusqlite::Connection, mission_id: &str) -> Result<String> {
    let plan_id: Option<String> = connection
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [mission_id],
            |row| row.get(0),
        )
        .optional()?;
    plan_id.ok_or_else(|| {
        LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} has no LOOM plan"),
        )
    })
}

fn ensure_artifact_task(
    connection: &rusqlite::Connection,
    plan_id: &str,
    mission_id: &str,
    task_id: Option<&str>,
) -> Result<()> {
    let Some(task_id) = task_id else {
        return Ok(());
    };
    let known: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM loom_task WHERE plan_id=?1 AND task_id=?2)",
        params![plan_id, task_id],
        |row| row.get(0),
    )?;
    if !known {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_FOUND,
            format!("task {task_id} does not belong to the plan of mission {mission_id}"),
        ));
    }
    Ok(())
}

/// The local evidence fence, with the same rules as the remote one: a registration that names both a
/// producer Run and a Task may only be written by the Run that still holds that Task's claim.
///
/// The claim identity and its fence generation are read from the Task's open claim, never supplied by
/// the caller, so a local registration cannot present a fence it does not hold; only the Run's
/// identity is authenticated, exactly like `loom.submit`. Liveness is the same rule the submit-side
/// fence uses: a released claim, a lapsed lease and an unparsable lease are not a fence for new
/// evidence. `now` is the caller's clock because the artifact path re-judges the fence inside its
/// write transaction.
///
/// A registration that names no Run (a human or the main assistant) or no Task binds itself to no
/// Task, so it has no claim to hold and keeps the unfenced behaviour. Only a Run that names a Task is
/// gated here.
fn ensure_artifact_claim(
    connection: &rusqlite::Connection,
    agent_run_id: Option<&str>,
    plan_id: &str,
    task_id: Option<&str>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<()> {
    let (Some(agent_run_id), Some(task_id)) = (agent_run_id, task_id) else {
        return Ok(());
    };
    // `loom_claim_open_task_idx` keeps this at most one row per Task, so the fence this registration
    // is written under is never ambiguous.
    let holding: Option<(String, String, i64, String)> = connection
        .query_row(
            "SELECT claim_id, agent_run_id, fence_generation, lease_expires_at FROM loom_claim
             WHERE plan_id=?1 AND task_id=?2 AND released_at IS NULL",
            params![plan_id, task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((claim_id, holder_run_id, fence_generation, lease_expires_at)) = holding else {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_ABSENT,
            format!("task {task_id} carries no unreleased claim to register evidence under"),
        ));
    };
    // Same reading as the remote evidence path: a claim on the Task that does not name this Run is
    // not this Run's claim. A takeover releases the previous holder first, so a superseded producer
    // lands here too. (The local submit fence splits this case out as
    // `LOOM_CLAIM_AGENT_RUN_MISMATCH`; evidence registration keeps the remote path's code so both
    // evidence routes answer a lost Task identically.)
    if holder_run_id != agent_run_id {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_ABSENT,
            format!(
                "task {task_id} is held at fence generation {fence_generation} by claim {claim_id} for agentRun {holder_run_id}, not {agent_run_id}"
            ),
        ));
    }
    if lease_expired(&lease_expires_at, now) {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_EXPIRED,
            format!(
                "claim {claim_id} on task {task_id} expired at {lease_expires_at}; register evidence under a live claim"
            ),
        ));
    }
    // The Run's own live claim, read through the one reader the write authorisation also uses. A Run
    // whose newest generation already lapsed has no live fence left to present, even while a row of
    // its own is still open.
    if live_claim_for_run(connection, agent_run_id, now)?.is_none() {
        return Err(LoomCommandError::rejection(
            LOOM_CLAIM_EXPIRED,
            format!(
                "agentRun {agent_run_id} holds no live claim on task {task_id} to register evidence under"
            ),
        ));
    }
    Ok(())
}

fn read_stored_artifact(
    connection: &rusqlite::Connection,
    artifact_id: &str,
) -> Result<LoomArtifact> {
    connection
        .query_row(
            "SELECT artifact_id, plan_id, task_id, agent_run_id, relative_path, sha256,
                    size_bytes, content_type, creator_id, created_at
             FROM loom_artifact WHERE artifact_id=?1",
            [artifact_id],
            |row| {
                Ok(LoomArtifact {
                    artifact_id: row.get(0)?,
                    plan_id: row.get(1)?,
                    task_id: row.get(2)?,
                    agent_run_id: row.get(3)?,
                    relative_path: row.get(4)?,
                    sha256: row.get(5)?,
                    size_bytes: row.get(6)?,
                    content_type: row.get(7)?,
                    creator_id: row.get(8)?,
                    created_at: row.get(9)?,
                })
            },
        )
        .with_context(|| format!("LOOM artifact {artifact_id} is missing"))
}

/// Every evidence id must name an artifact of this plan. A bare string is no longer evidence:
/// the write is refused rather than storing a reference nobody can resolve.
fn ensure_evidence_artifacts(
    connection: &rusqlite::Connection,
    plan_id: &str,
    evidence_ids: &[String],
) -> Result<()> {
    if evidence_ids.is_empty() {
        return Ok(());
    }
    let mut statement = connection.prepare(
        "SELECT EXISTS(SELECT 1 FROM loom_artifact WHERE plan_id=?1 AND artifact_id=?2)",
    )?;
    for evidence_id in evidence_ids {
        let known: bool = statement.query_row(params![plan_id, evidence_id], |row| row.get(0))?;
        if !known {
            return Err(LoomCommandError::rejection(
                LOOM_EVIDENCE_NOT_FOUND,
                format!(
                    "evidence {evidence_id} is not a registered artifact of this plan; register it with loom.artifact.register first"
                ),
            ));
        }
    }
    Ok(())
}

/// One artifact whose re-read bytes no longer match the digest recorded at registration.
struct EvidenceMismatch {
    evidence_id: String,
    relative_path: String,
}

/// Re-read the bytes behind every referenced artifact and compare them with the digest recorded
/// at registration. A passing verification cannot be recorded over changed or missing bytes.
///
/// A local artifact whose registration archived its bytes is judged on those bytes; only an
/// artifact registered before archiving existed is re-read from the workspace file.
fn ensure_evidence_bytes_match(
    connection: &rusqlite::Connection,
    mission_id: &str,
    archive_root: Option<&std::path::Path>,
    snapshot_root: Option<&std::path::Path>,
    plan_id: &str,
    evidence_ids: &[String],
) -> Result<Option<EvidenceMismatch>> {
    use sha2::Digest;
    let mut local_workspace = None;
    for evidence_id in evidence_ids {
        let stored: Option<(String,String,String)> = connection.query_row(
            "SELECT relative_path,sha256,origin_key FROM loom_artifact WHERE plan_id=?1 AND artifact_id=?2",
            params![plan_id,evidence_id],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
        ).optional()?;
        let Some((relative_path, expected, origin)) = stored else {
            return Err(LoomCommandError::rejection(
                LOOM_EVIDENCE_NOT_FOUND,
                format!("evidence {evidence_id} is not a registered artifact of this plan"),
            ));
        };
        let actual = if origin == "local" {
            let remote_locator: bool = connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM loom_artifact_archive WHERE artifact_id=?1)",
                [evidence_id],
                |r| r.get(0),
            )?;
            if remote_locator {
                return Err(LoomCommandError::rejection(
                    LOOM_EVIDENCE_UNREADABLE,
                    "Local evidence cannot carry a remote archive locator",
                ));
            }
            let data_dir = snapshot_root.ok_or_else(|| {
                LoomCommandError::rejection(
                    LOOM_EVIDENCE_UNREADABLE,
                    "Local evidence snapshots require Core's data directory",
                )
            })?;
            // The archived bytes are what was registered. A row that names a Blob that is
            // missing, unreadable or no longer the recorded content fails here; it is never
            // answered with whatever the workspace file holds now.
            match snapshot::read_verified_bytes(connection, data_dir, plan_id, evidence_id)
                .map_err(|error| {
                    LoomCommandError::rejection(
                        LOOM_EVIDENCE_UNREADABLE,
                        format!("evidence {evidence_id} archived bytes cannot be read: {error:#}"),
                    )
                })? {
                Some(bytes) => format!("{:x}", sha2::Sha256::digest(&bytes)),
                None => {
                    // Artifacts registered before archiving existed keep their historical read.
                    if local_workspace.is_none() {
                        local_workspace = Some(mission_workspace(connection, mission_id)?);
                    }
                    let workspace = local_workspace
                        .as_deref()
                        .expect("local workspace was resolved");
                    let resolved =
                        resolve_artifact_path(workspace, &relative_path).map_err(|error| {
                            LoomCommandError::rejection(
                                LOOM_EVIDENCE_UNREADABLE,
                                format!(
                                    "evidence {evidence_id} at {relative_path} cannot be re-read: {error:#}"
                                ),
                            )
                        })?;
                    #[cfg(test)]
                    artifact_swap_hook::run();
                    artifact_digest(&resolved)
                        .map_err(|error| {
                            LoomCommandError::rejection(
                                LOOM_EVIDENCE_UNREADABLE,
                                format!(
                                    "evidence {evidence_id} at {relative_path} cannot be re-read: {error:#}"
                                ),
                            )
                        })?
                        .0
                }
            }
        } else {
            let root = archive_root.ok_or_else(|| {
                LoomCommandError::rejection(
                    LOOM_EVIDENCE_UNREADABLE,
                    "Remote evidence verification requires Core's private archive service",
                )
            })?;
            let bytes =
                remote_artifact::read_verified_bytes(connection, root, plan_id, evidence_id)?
                    .ok_or_else(|| {
                        LoomCommandError::rejection(
                            LOOM_EVIDENCE_UNREADABLE,
                            "Remote evidence cannot fall back to a local workspace path",
                        )
                    })?;
            format!("{:x}", sha2::Sha256::digest(&bytes))
        };
        if actual != expected {
            return Ok(Some(EvidenceMismatch {
                evidence_id: evidence_id.clone(),
                relative_path,
            }));
        }
    }
    Ok(None)
}

/// Project the leases of one Mission, released ones included.
///
/// Reads only: an expired lease is reported, never released here, because closing a lease is a
/// write and this is the read path. Every `expired` verdict in one page is judged against the
/// same server clock, so a reader cannot observe a snapshot that never existed.
pub fn claims_list(database: &Database, mission_id: &str) -> Result<LoomClaimsListResult> {
    let mission_id = scoped_mission(mission_id)?;
    let mut statement = database.connection().prepare(
        "SELECT claim.claim_id, claim.task_id, claim.agent_run_id, claim.claimant_agent_id,
                claim.fence_generation, claim.claimed_at, claim.lease_expires_at,
                claim.released_at
         FROM loom_claim AS claim
         JOIN loom_plan AS plan ON plan.plan_id=claim.plan_id
         WHERE plan.mission_id=?1
         ORDER BY claim.task_id, claim.fence_generation",
    )?;
    type ClaimRow = (
        String,
        String,
        String,
        Option<String>,
        i64,
        String,
        String,
        Option<String>,
    );
    let rows: Vec<ClaimRow> = statement
        .query_map([mission_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let now = chrono::Utc::now();
    let claims = rows
        .into_iter()
        .map(
            |(
                claim_id,
                task_id,
                agent_run_id,
                claimant_agent_id,
                fence_generation,
                claimed_at,
                lease_expires_at,
                released_at,
            )| {
                // Judged before the fields move into the projection: a released claim is a
                // conclusion, so it is never also reported as expired.
                let expired = released_at.is_none() && lease_expired(&lease_expires_at, now);
                LoomClaim {
                    claim_id,
                    task_id,
                    agent_run_id,
                    claimant_agent_id,
                    fence_generation,
                    claimed_at,
                    lease_expires_at,
                    released_at,
                    expired,
                }
            },
        )
        .collect();
    Ok(LoomClaimsListResult {
        evaluated_at: now.to_rfc3339(),
        claims,
    })
}

/// Every artifact registered against the Mission's plan, oldest first.
///
/// Listing an artifact is not a claim about its bytes: `sha256` and `size_bytes` are what the Host
/// computed when the artifact was registered, and only a verification re-reads the file. A reader
/// therefore shows "registered", never "verified".
pub fn artifacts_list(database: &Database, mission_id: &str) -> Result<LoomArtifactsListResult> {
    let mission_id = scoped_mission(mission_id)?;
    let mut statement = database.connection().prepare(
        "SELECT artifact.artifact_id, artifact.plan_id, artifact.task_id, artifact.agent_run_id,
                artifact.relative_path, artifact.sha256, artifact.size_bytes,
                artifact.content_type, artifact.creator_id, artifact.created_at
         FROM loom_artifact AS artifact
         JOIN loom_plan AS plan ON plan.plan_id=artifact.plan_id
         WHERE plan.mission_id=?1
         ORDER BY artifact.created_at, artifact.relative_path",
    )?;
    let artifacts = statement
        .query_map([mission_id], |row| {
            Ok(LoomArtifact {
                artifact_id: row.get(0)?,
                plan_id: row.get(1)?,
                task_id: row.get(2)?,
                agent_run_id: row.get(3)?,
                relative_path: row.get(4)?,
                sha256: row.get(5)?,
                size_bytes: row.get(6)?,
                content_type: row.get(7)?,
                creator_id: row.get(8)?,
                created_at: row.get(9)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(LoomArtifactsListResult { artifacts })
}

/// Preview only the immutable bytes registered for this Mission, never the mutable workspace.
pub fn artifact_preview(
    database: &Database,
    data_dir: &std::path::Path,
    input: LoomArtifactPreviewInput,
) -> Result<LoomArtifactPreviewResult> {
    let mission_id = scoped_mission(&input.mission_id)?;
    let artifact_id = required_field("artifact.preview", "artifactId", &input.artifact_id)?;
    let connection = database.connection();
    let stored = connection
        .query_row(
            "SELECT artifact.plan_id, artifact.origin_key, artifact.artifact_id,
                    artifact.relative_path, artifact.content_type, artifact.size_bytes,
                    artifact.sha256,
                    EXISTS(SELECT 1 FROM loom_artifact_archive WHERE artifact_id=artifact.artifact_id)
             FROM loom_artifact AS artifact
             JOIN loom_plan AS plan ON plan.plan_id=artifact.plan_id
             WHERE plan.mission_id=?1 AND artifact.artifact_id=?2",
            params![mission_id, artifact_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(7)?,
                    LoomArtifactPreviewResult {
                        artifact_id: row.get(2)?,
                        relative_path: row.get(3)?,
                        content_type: row.get(4)?,
                        size_bytes: row.get(5)?,
                        sha256: row.get(6)?,
                        text: None,
                        pptx_preview: None,
                        bytes_base64: None,
                        media_type: None,
                        original_bytes_base64: None,
                        preview_error: None,
                        unavailable_reason: None,
                    },
                ))
            },
        )
        .optional()?;
    let Some((plan_id, origin, remote_locator, mut preview)) = stored else {
        return Err(LoomCommandError::rejection(
            LOOM_EVIDENCE_NOT_FOUND,
            "The artifact does not belong to this Mission",
        ));
    };
    if origin == "local" && remote_locator {
        return Err(LoomCommandError::rejection(
            LOOM_EVIDENCE_UNREADABLE,
            "Local evidence cannot carry a remote archive locator",
        ));
    }
    // A whitelisted media file gets its own ceiling and its own body; everything else keeps the
    // text rules untouched. Judged from the recorded path, never from the recorded content type.
    let media_type = artifact_preview_media_type(&preview.relative_path);
    // DOCX/PPTX are Office documents, not media bodies: the same input ceiling applies, but their
    // bytes are rendered instead of handed out (DOCX) or paged (PPTX).
    let office = artifact_preview_office(&preview.relative_path);
    // The judged type is a pure function of the immutable path, so it is reported even when the
    // bytes turn out to be missing or oversized: the client still learns what the file is.
    preview.media_type = media_type.map(str::to_string);
    let size_limit = if media_type.is_some() || office.is_some() {
        MAX_ARTIFACT_MEDIA_PREVIEW_BYTES
    } else {
        MAX_ARTIFACT_PREVIEW_BYTES
    };
    // Refuse by recorded size before either store opens or allocates the archived content.
    if preview.size_bytes > size_limit {
        preview.unavailable_reason = Some(LoomArtifactPreviewUnavailableReason::TooLarge);
        return Ok(preview);
    }
    let bytes = if origin == "local" {
        snapshot::read_verified_bytes(connection, data_dir, &plan_id, &artifact_id).map_err(
            |error| {
                LoomCommandError::rejection(
                    LOOM_EVIDENCE_UNREADABLE,
                    format!("evidence {artifact_id} archived bytes cannot be read: {error:#}"),
                )
            },
        )?
    } else {
        Some(
            remote_artifact::read_verified_bytes(connection, data_dir, &plan_id, &artifact_id)?
                .ok_or_else(|| {
                    LoomCommandError::rejection(
                        LOOM_EVIDENCE_UNREADABLE,
                        "Remote evidence cannot fall back to a local workspace path",
                    )
                })?,
        )
    };
    match bytes {
        None => {
            preview.unavailable_reason = Some(LoomArtifactPreviewUnavailableReason::NotArchived);
        }
        Some(bytes) if office == Some(ArtifactPreviewOffice::Pptx) => {
            if bytes.len() as i64 != preview.size_bytes {
                return Err(LoomCommandError::rejection(
                    LOOM_EVIDENCE_UNREADABLE,
                    format!(
                        "evidence {artifact_id} archived bytes do not match the registered size"
                    ),
                ));
            }
            // The page path keeps the archived source downloadable beside the slide images.
            preview.original_bytes_base64 = Some(STANDARD.encode(&bytes));
            preview.pptx_preview = Some(pptx_preview::render_pptx_preview(&bytes));
        }
        // A DOCX hit answers with a real PDF: the judged MIME is replaced by `application/pdf`
        // only when the converter produced validated PDF bytes, and any failure keeps the source
        // downloadable instead of ever handing the archived zip over as "PDF".
        Some(bytes) if office == Some(ArtifactPreviewOffice::Docx) => {
            if bytes.len() as i64 != preview.size_bytes {
                return Err(LoomCommandError::rejection(
                    LOOM_EVIDENCE_UNREADABLE,
                    format!(
                        "evidence {artifact_id} archived bytes do not match the registered size"
                    ),
                ));
            }
            preview.original_bytes_base64 = Some(STANDARD.encode(&bytes));
            match pptx_preview::render_docx_pdf(&bytes) {
                pptx_preview::OfficePdfPreview::Ready(pdf) => {
                    preview.media_type = Some("application/pdf".into());
                    preview.bytes_base64 = Some(STANDARD.encode(&pdf));
                }
                pptx_preview::OfficePdfPreview::MissingDependency(missing) => {
                    preview.preview_error = Some(format!("missing dependency: {missing}"));
                }
                pptx_preview::OfficePdfPreview::Failed(error) => {
                    preview.preview_error = Some(format!("conversion failed: {error}"));
                }
            }
        }
        Some(bytes) => match media_type {
            // The verified channel already checked the digest; the length is checked again against
            // the registered size because that is the number the client displays and the ceiling
            // was chosen from.
            Some(_) => {
                if bytes.len() as i64 != preview.size_bytes {
                    return Err(LoomCommandError::rejection(
                        LOOM_EVIDENCE_UNREADABLE,
                        format!(
                            "evidence {artifact_id} archived bytes do not match the registered size"
                        ),
                    ));
                }
                preview.bytes_base64 = Some(STANDARD.encode(&bytes));
            }
            None => match String::from_utf8(bytes) {
                Ok(text) if !text.contains('\0') => preview.text = Some(text),
                _ => {
                    preview.unavailable_reason = Some(LoomArtifactPreviewUnavailableReason::Binary)
                }
            },
        },
    }
    Ok(preview)
}

pub fn candidates_list(database: &Database, mission_id: &str) -> Result<Vec<LoomCandidate>> {
    let mission_id = scoped_mission(mission_id)?;
    let mut statement = database.connection().prepare(
        "SELECT candidate.candidate_id, candidate.task_id, candidate.agent_run_id,
                candidate.content_hash, candidate.evidence_ids_json,
                candidate.acceptance_criteria_version, candidate.previous_candidate_id,
                candidate.verification_status, candidate.acceptance_status, candidate.created_at,
                task.acceptance_criteria_json
         FROM loom_candidate AS candidate
         JOIN loom_plan AS plan ON plan.plan_id=candidate.plan_id
         JOIN loom_task AS task
           ON task.plan_id=candidate.plan_id AND task.task_id=candidate.task_id
         WHERE plan.mission_id=?1
         ORDER BY candidate.created_at, candidate.candidate_id",
    )?;
    type CandidateRow = (
        String,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        String,
        String,
        String,
        String,
    );
    let rows: Vec<CandidateRow> = statement
        .query_map([mission_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(
            |(
                candidate_id,
                task_id,
                agent_run_id,
                content_hash,
                evidence_ids_json,
                acceptance_criteria_version,
                previous_candidate_id,
                verification_status,
                acceptance_status,
                created_at,
                acceptance_criteria_json,
            )| {
                let evidence_ids: Vec<String> = serde_json::from_str(&evidence_ids_json)
                    .with_context(|| {
                        format!("LOOM candidate {candidate_id} has unreadable evidence ids")
                    })?;
                let owner = format!("candidate {candidate_id}");
                Ok(LoomCandidate {
                    candidate_id,
                    task_id,
                    agent_run_id,
                    content_hash,
                    evidence_ids,
                    acceptance_criteria: criteria_snapshot(
                        &acceptance_criteria_json,
                        &acceptance_criteria_version,
                        &owner,
                    )?,
                    previous_candidate_id,
                    verification_status: LoomVerificationStatus::parse(&verification_status)?,
                    acceptance_status: LoomAcceptanceStatus::parse(&acceptance_status)?,
                    created_at,
                })
            },
        )
        .collect()
}

/// Every Review recorded under the Mission's plan, oldest first.
pub fn reviews_list(database: &Database, mission_id: &str) -> Result<Vec<LoomReview>> {
    let mission_id = scoped_mission(mission_id)?;
    let mut statement = database.connection().prepare(
        "SELECT review.review_id, review.candidate_id, review.acceptance_criteria_version,
                review.verdict, review.reason, review.criteria_results_json, review.reviewer_id,
                review.reviewed_at
         FROM loom_review AS review
         JOIN loom_plan AS plan ON plan.plan_id=review.plan_id
         WHERE plan.mission_id=?1
         ORDER BY review.reviewed_at, review.review_id",
    )?;
    type ReviewRow = (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
    );
    let rows: Vec<ReviewRow> = statement
        .query_map([mission_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(
            |(
                review_id,
                candidate_id,
                acceptance_criteria_version,
                verdict,
                reason,
                criteria_results_json,
                reviewer_id,
                reviewed_at,
            )| {
                let criteria_results: Vec<LoomAcceptanceCriterionResult> =
                    serde_json::from_str(&criteria_results_json).with_context(|| {
                        format!("LOOM review {review_id} has unreadable criterion results")
                    })?;
                Ok(LoomReview {
                    review_id,
                    candidate_id,
                    acceptance_criteria_version,
                    verdict: LoomReviewVerdict::parse(&verdict)?,
                    reason,
                    criteria_results,
                    reviewer_id,
                    reviewed_at,
                })
            },
        )
        .collect()
}

/// A `TASK_DONE` edge is released by the completion itself: the trace records when and at
/// which upstream revision, and names no candidate or review.
fn freeze_task_done_edges(
    transaction: &rusqlite::Transaction<'_>,
    plan_id: &str,
    task_id: &str,
    task_revision: i64,
    resolved_at: &str,
) -> Result<Vec<String>> {
    let pending: Vec<String> = transaction
        .prepare(
            "SELECT dependency_id FROM loom_dependency
             WHERE plan_id=?1 AND upstream_task_id=?2 AND resolved_at IS NULL AND condition=?3
             ORDER BY created_at, dependency_id",
        )?
        .query_map(
            params![plan_id, task_id, LoomDependencyCondition::TaskDone.as_str()],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for dependency_id in &pending {
        transaction.execute(
            "UPDATE loom_dependency
             SET resolved_at=?1, upstream_task_revision=?2
             WHERE plan_id=?3 AND dependency_id=?4 AND resolved_at IS NULL",
            params![resolved_at, task_revision, plan_id, dependency_id],
        )?;
    }
    Ok(pending)
}

/// An `ARTIFACT_ACCEPTED` edge is released only once the candidate is **verified and
/// accepted** and an accepting review exists — the same three conditions the TS evaluator
/// requires. Anything less must leave the edge frozen-free, or storage and wire disagree.
fn freeze_artifact_edges(
    transaction: &rusqlite::Transaction<'_>,
    plan_id: &str,
    task_id: &str,
    candidate_id: &str,
    resolved_at: &str,
) -> Result<Vec<String>> {
    let ready: bool = transaction.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM loom_candidate AS candidate
             JOIN loom_review AS review ON review.candidate_id=candidate.candidate_id
             WHERE candidate.candidate_id=?1
               AND candidate.verification_status='VERIFIED'
               AND candidate.acceptance_status='ACCEPTED'
               AND review.verdict='ACCEPTED')",
        [candidate_id],
        |row| row.get(0),
    )?;
    if !ready {
        return Ok(vec![]);
    }
    let review_id: String = transaction.query_row(
        "SELECT review_id FROM loom_review WHERE candidate_id=?1",
        [candidate_id],
        |row| row.get(0),
    )?;
    let task_revision: i64 = transaction.query_row(
        "SELECT revision FROM loom_task WHERE plan_id=?1 AND task_id=?2",
        params![plan_id, task_id],
        |row| row.get(0),
    )?;
    let pending: Vec<String> = transaction
        .prepare(
            "SELECT dependency_id FROM loom_dependency
             WHERE plan_id=?1 AND upstream_task_id=?2 AND resolved_at IS NULL AND condition=?3
             ORDER BY created_at, dependency_id",
        )?
        .query_map(
            params![
                plan_id,
                task_id,
                LoomDependencyCondition::ArtifactAccepted.as_str()
            ],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for dependency_id in &pending {
        transaction.execute(
            "UPDATE loom_dependency
             SET resolved_at=?1, upstream_task_revision=?2, candidate_id=?3, review_id=?4
             WHERE plan_id=?5 AND dependency_id=?6 AND resolved_at IS NULL",
            params![
                resolved_at,
                task_revision,
                candidate_id,
                review_id,
                plan_id,
                dependency_id
            ],
        )?;
    }
    Ok(pending)
}

fn read_stored_review(
    transaction: &rusqlite::Transaction<'_>,
    review_id: &str,
) -> Result<LoomReview> {
    let row = transaction.query_row(
        "SELECT candidate_id, acceptance_criteria_version, verdict, reason,
                criteria_results_json, reviewer_id, reviewed_at
         FROM loom_review WHERE review_id=?1",
        [review_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        },
    )?;
    let (candidate_id, version, verdict, reason, criteria_json, reviewer_id, reviewed_at) = row;
    Ok(LoomReview {
        review_id: review_id.to_string(),
        candidate_id,
        acceptance_criteria_version: version,
        verdict: LoomReviewVerdict::parse(&verdict)?,
        reason,
        criteria_results: serde_json::from_str(&criteria_json)
            .with_context(|| format!("LOOM review {review_id} has unreadable criterion results"))?,
        reviewer_id,
        reviewed_at,
    })
}

fn task_status_of(
    transaction: &rusqlite::Transaction<'_>,
    plan_id: &str,
    task_id: &str,
) -> Result<LoomTaskStatus> {
    let raw: String = transaction.query_row(
        "SELECT status FROM loom_task WHERE plan_id=?1 AND task_id=?2",
        params![plan_id, task_id],
        |row| row.get(0),
    )?;
    LoomTaskStatus::parse(&raw)
}

/// LOOM review path: the Owner's verdict on one Candidate. Accepting moves the Task to DONE
/// and freezes the release trace on its outgoing dependencies; rejecting returns the Task to
/// READY so the same Task can be delivered again under a new Candidate.
pub fn review_record(
    database: &mut Database,
    input: LoomReviewRecordInput,
) -> Result<LoomReviewRecordResult> {
    let mission_id = required_field("review record", "missionId", &input.mission_id)?;
    let task_id = required_field("review record", "taskId", &input.task_id)?;
    let candidate_id = required_field("review record", "candidateId", &input.candidate_id)?;
    let command_id = required_field("review record", "commandId", &input.command_id)?;
    let requested_version = required_field(
        "review record",
        "acceptanceCriteriaVersion",
        &input.acceptance_criteria_version,
    )?;
    let reason = required_field("review record", "reason", &input.reason)?;
    let reviewer_id = required_field("review record", "reviewerId", &input.reviewer_id)?;
    let verdict = input.verdict;

    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    // The clock is read after the write lock, so a verdict cannot be stamped with an instant
    // that predates the state it judged.
    let reviewed_at = chrono::Utc::now().to_rfc3339();

    // A retried submission replays the recorded verdict instead of stacking a second one.
    let replayed_review: Option<String> = transaction
        .query_row(
            "SELECT review_id FROM loom_review WHERE command_id=?1",
            [&command_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(review_id) = replayed_review {
        let review = read_stored_review(&transaction, &review_id)?;
        let plan_id: String = transaction.query_row(
            "SELECT plan_id FROM loom_review WHERE review_id=?1",
            [&review_id],
            |row| row.get(0),
        )?;
        // A replayed submission must target the same mission, task, and candidate.
        // Returning the original record against a different target would let a caller
        // silently substitute the review subject.
        let replay_task_id: String = transaction.query_row(
            "SELECT task_id FROM loom_review WHERE review_id=?1",
            [&review_id],
            |row| row.get(0),
        )?;
        let original_mission: Option<String> = transaction
            .query_row(
                "SELECT mission_id FROM loom_plan WHERE plan_id=?1",
                [&plan_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if original_mission.as_deref() != Some(mission_id.as_str())
            || replay_task_id != task_id
            || review.candidate_id != candidate_id
        {
            return Err(LoomCommandError::rejection(
                LOOM_REVIEW_REPLAY_CONFLICT,
                format!("command {command_id} was recorded for a different mission/task/candidate"),
            )
            .into());
        }
        let task_status = task_status_of(&transaction, &plan_id, &task_id)?;
        let acceptance_status: String = transaction.query_row(
            "SELECT acceptance_status FROM loom_candidate WHERE candidate_id=?1",
            [&review.candidate_id],
            |row| row.get(0),
        )?;
        let acceptance = LoomAcceptanceStatus::parse(&acceptance_status)?;
        transaction.commit()?;
        return Ok(LoomReviewRecordResult {
            review,
            mission_id,
            plan_id,
            task_id,
            task_status,
            candidate_acceptance_status: acceptance,
            released_dependency_ids: vec![],
            replayed: true,
        });
    }

    let plan = transaction
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [&mission_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(plan_id) = plan else {
        return Err(LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} has no LOOM plan"),
        )
        .into());
    };
    let task = transaction
        .query_row(
            "SELECT status, revision, acceptance_criteria_json FROM loom_task
             WHERE plan_id=?1 AND task_id=?2",
            params![&plan_id, &task_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((status, task_revision, acceptance_criteria_json)) = task else {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_FOUND,
            format!("task {task_id} is not in the plan for mission {mission_id}"),
        )
        .into());
    };
    let candidate = transaction
        .query_row(
            "SELECT task_id, acceptance_criteria_version FROM loom_candidate
             WHERE plan_id=?1 AND candidate_id=?2",
            params![&plan_id, &candidate_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((candidate_task_id, candidate_version)) = candidate else {
        return Err(LoomCommandError::rejection(
            LOOM_CANDIDATE_NOT_FOUND,
            format!(
                "candidate {candidate_id} is not recorded in the plan for mission {mission_id}"
            ),
        )
        .into());
    };
    if candidate_task_id != task_id {
        return Err(LoomCommandError::rejection(
            LOOM_CANDIDATE_NOT_FOUND,
            format!("candidate {candidate_id} belongs to task {candidate_task_id}, not {task_id}"),
        )
        .into());
    }
    if candidate_version != requested_version {
        return Err(LoomCommandError::rejection(
            LOOM_ACCEPTANCE_CRITERIA_VERSION_MISMATCH,
            format!(
                "candidate {candidate_id} is pinned to acceptance criteria version {candidate_version}, not {requested_version}"
            ),
        )
        .into());
    }
    // Only the newest Candidate of the Task can be judged. An older one was already replaced by a
    // rework, and accepting it would finish the Task on delivery evidence the rework superseded.
    let newest_candidate: Option<String> = transaction
        .query_row(
            "SELECT candidate_id FROM loom_candidate WHERE plan_id=?1 AND task_id=?2
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![&plan_id, &task_id],
            |row| row.get(0),
        )
        .optional()?;
    if newest_candidate.as_deref() != Some(candidate_id.as_str()) {
        return Err(LoomCommandError::rejection(
            LOOM_CANDIDATE_STALE,
            format!(
                "candidate {candidate_id} is not the newest candidate of task {task_id}; a superseded delivery cannot be accepted or rejected"
            ),
        )
        .into());
    }
    let reviewed: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM loom_review WHERE candidate_id=?1)",
        [&candidate_id],
        |row| row.get(0),
    )?;
    if reviewed {
        return Err(LoomCommandError::rejection(
            LOOM_REVIEW_EXISTS,
            format!(
                "candidate {candidate_id} already carries a review; a rework needs a new candidate"
            ),
        )
        .into());
    }
    if status != "IN_REVIEW" {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_IN_REVIEW,
            format!("LOOM task {task_id} is {status} and cannot be reviewed"),
        )
        .into());
    }

    // Every criterion of the pinned snapshot must carry exactly one verdict, and an accepted
    // review must have satisfied all of them. Order is irrelevant; identity is not.
    // Empty criteria sets must not be accepted — the TS evaluator rejects them outright
    // (loom.ts:400), and the Rust side must agree.
    //
    // The content comes from the Task row and the version from the Candidate row, which is only
    // sound because those two cannot diverge: a Mission accepts one plan import (`LOOM_PLAN_EXISTS`
    // above), and nothing updates `loom_task.acceptance_criteria_json` afterwards — the transitions
    // at :1170, :1769, :2942 and :2968 touch status/updated_at/revision only. A future "plan
    // revision" feature has to freeze this snapshot on the Candidate first, or a review would
    // start judging old submissions by new text.
    let snapshot = criteria_snapshot(&acceptance_criteria_json, &candidate_version, "task")?;
    if snapshot.criteria.is_empty() && verdict == LoomReviewVerdict::Accepted {
        return Err(LoomCommandError::rejection(
            LOOM_ACCEPTANCE_CRITERIA_EMPTY,
            format!(
                "candidate {candidate_id} has no acceptance criteria; an accepted review requires at least one criterion"
            ),
        )
        .into());
    }
    let mut expected: Vec<&str> = snapshot
        .criteria
        .iter()
        .map(|criterion| criterion.criterion_id.as_str())
        .collect();
    expected.sort_unstable();
    let mut recorded: Vec<&str> = input
        .criteria_results
        .iter()
        .map(|result| result.criterion_id.as_str())
        .collect();
    recorded.sort_unstable();
    let covered = recorded == expected;
    let all_satisfied = input.criteria_results.iter().all(|result| result.satisfied);
    if verdict == LoomReviewVerdict::Accepted && !covered {
        return Err(LoomCommandError::rejection(
            LOOM_REVIEW_CRITERIA_INCOMPLETE,
            format!(
                "an accepted review of candidate {candidate_id} must answer every criterion of version {candidate_version}"
            ),
        )
        .into());
    }
    if verdict == LoomReviewVerdict::Accepted && !all_satisfied {
        return Err(LoomCommandError::rejection(
            LOOM_REVIEW_CRITERIA_INCOMPLETE,
            format!(
                "an accepted review of candidate {candidate_id} must satisfy every criterion of version {candidate_version}"
            ),
        )
        .into());
    }

    let review_id = format!("review_{}", uuid::Uuid::new_v4().simple());
    let acceptance = match verdict {
        LoomReviewVerdict::Accepted => LoomAcceptanceStatus::Accepted,
        LoomReviewVerdict::Rejected => LoomAcceptanceStatus::Rejected,
    };
    transaction.execute(
        "INSERT INTO loom_review(review_id,plan_id,task_id,candidate_id,command_id,
                                 acceptance_criteria_version,verdict,reason,
                                 criteria_results_json,reviewer_id,reviewed_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![
            &review_id,
            &plan_id,
            &task_id,
            &candidate_id,
            &command_id,
            &candidate_version,
            verdict.as_str(),
            &reason,
            serde_json::to_string(&input.criteria_results)?,
            &reviewer_id,
            &reviewed_at,
        ],
    )?;
    transaction.execute(
        "UPDATE loom_candidate SET acceptance_status=?1 WHERE candidate_id=?2",
        params![acceptance.as_str(), &candidate_id],
    )?;

    let (next_status, released) = match verdict {
        LoomReviewVerdict::Accepted => {
            transaction.execute(
                "UPDATE loom_task SET status='DONE', updated_at=?1, revision=revision+1
                 WHERE plan_id=?2 AND task_id=?3",
                params![&reviewed_at, &plan_id, &task_id],
            )?;
            let mut released = freeze_task_done_edges(
                &transaction,
                &plan_id,
                &task_id,
                task_revision + 1,
                &reviewed_at,
            )?;
            // The artifact edges stay closed until a verification is recorded; whichever of
            // review and verification lands second is the one that releases them.
            released.extend(freeze_artifact_edges(
                &transaction,
                &plan_id,
                &task_id,
                &candidate_id,
                &reviewed_at,
            )?);
            (LoomTaskStatus::Done, released)
        }
        LoomReviewVerdict::Rejected => {
            // A rejection sends the Task back to READY: the same Task takes another delivery
            // under a new Candidate, and nothing was released.
            transaction.execute(
                "UPDATE loom_task SET status='READY', updated_at=?1, revision=revision+1
                 WHERE plan_id=?2 AND task_id=?3",
                params![&reviewed_at, &plan_id, &task_id],
            )?;
            (LoomTaskStatus::Ready, vec![])
        }
    };
    transaction.commit()?;
    if let Err(error) = acceptance_report_sync(database, &mission_id, &task_id, &candidate_id) {
        eprintln!(
            "LOOM acceptance report generation remains pending for {candidate_id}: {error:#}"
        );
    }

    Ok(LoomReviewRecordResult {
        review: LoomReview {
            review_id,
            candidate_id,
            acceptance_criteria_version: candidate_version,
            verdict,
            reason,
            criteria_results: input.criteria_results,
            reviewer_id,
            reviewed_at,
        },
        mission_id,
        plan_id,
        task_id,
        task_status: next_status,
        candidate_acceptance_status: acceptance,
        released_dependency_ids: released,
        replayed: false,
    })
}

/// Regenerate the Task's acceptance report as an ordinary immutable LOOM artifact. The artifact
/// chain already supplies the versioning and sha256 replay semantics Mikka implements in TS:
/// unchanged Markdown replays the existing registration, changed Markdown creates the next
/// artifact id at the same logical path.
fn acceptance_report_sync(
    database: &mut Database,
    mission_id: &str,
    task_id: &str,
    candidate_id: &str,
) -> Result<Option<LoomArtifactRegisterResult>> {
    let connection = database.connection();
    let workspace = mission_workspace(connection, mission_id)?;
    // A remote workspace root may use another OS's path syntax. Never write its report relative to this Host's CWD.
    if !workspace.is_absolute() {
        return Ok(None);
    }
    let (goal, task_title, criteria_json) = connection.query_row(
        "SELECT plan.goal, task.title, task.acceptance_criteria_json
         FROM loom_plan AS plan JOIN loom_task AS task ON task.plan_id=plan.plan_id
         WHERE plan.mission_id=?1 AND task.task_id=?2",
        params![mission_id, task_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )?;
    let Some((agent_run_id, content_hash, candidate_evidence_json)) = connection.query_row(
        "SELECT agent_run_id, content_hash, evidence_ids_json FROM loom_candidate WHERE candidate_id=?1",
        [candidate_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
    ).optional()? else {
        return Ok(None);
    };
    let criteria: Vec<LoomAcceptanceCriterion> = serde_json::from_str(&criteria_json)
        .with_context(|| format!("LOOM task {task_id} has unreadable acceptance criteria"))?;
    let candidate_evidence: Vec<String> = serde_json::from_str(&candidate_evidence_json)
        .with_context(|| format!("LOOM candidate {candidate_id} has unreadable evidence ids"))?;
    let review = connection
        .query_row(
            "SELECT verdict, reason, criteria_results_json, reviewer_id, reviewed_at
         FROM loom_review WHERE candidate_id=?1 ORDER BY reviewed_at DESC, review_id DESC LIMIT 1",
            [candidate_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?;
    let verification = connection.query_row(
        "SELECT verification_id, method, executor_id, result, evidence_ids_json, verified_at
         FROM loom_verification WHERE candidate_id=?1 ORDER BY verified_at DESC, verification_id DESC LIMIT 1",
        [candidate_id],
        |row| Ok((
            row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
            row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?,
        )),
    ).optional()?;
    let review_results: Vec<LoomAcceptanceCriterionResult> =
        review.as_ref().map_or_else(Vec::new, |row| {
            serde_json::from_str(&row.2).unwrap_or_default()
        });
    let mut evidence_rows = Vec::new();
    for evidence_id in &candidate_evidence {
        let row = connection
            .query_row(
                "SELECT relative_path, sha256, size_bytes FROM loom_artifact WHERE artifact_id=?1",
                [evidence_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        if let Some(row) = row {
            evidence_rows.push((evidence_id.clone(), row.0, row.1, row.2));
        }
    }
    let file_projection = connection
        .query_row(
            "SELECT file_count, additions, deletions, files_summary_json
         FROM agent_run_file_change_projection
         WHERE agent_run_id=?1 AND status='complete'
         ORDER BY execution_epoch DESC LIMIT 1",
            [&agent_run_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?;
    let changed_files: Vec<crate::agent_run_file_change::AgentRunChangedFileSummaryView> =
        file_projection
            .as_ref()
            .and_then(|row| serde_json::from_str(&row.3).ok())
            .unwrap_or_default();

    let mut markdown = String::new();
    markdown.push_str(&format!("# acceptance · {task_title}\n\n"));
    markdown.push_str("## Summary\n\n");
    markdown.push_str(&format!("- Mission goal: {goal}\n"));
    markdown.push_str(&format!("- Task: `{task_id}`\n"));
    markdown.push_str(&format!("- Candidate: `{candidate_id}`\n"));
    markdown.push_str(&format!("- Candidate SHA: `{content_hash}`\n"));
    if let Some((verification_id, method, executor_id, result, evidence_json, verified_at)) =
        &verification
    {
        let evidence_ids: Vec<String> = serde_json::from_str(evidence_json).unwrap_or_default();
        markdown.push_str(&format!("- Verification: {result} (`{method}`, `{executor_id}`, {verified_at}, `{verification_id}`)\n"));
        markdown.push_str(&format!(
            "- Verification evidence: {}\n",
            if evidence_ids.is_empty() {
                "candidate evidence".to_string()
            } else {
                evidence_ids
                    .iter()
                    .map(|id| format!("`{id}`"))
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        ));
    } else {
        markdown.push_str("- Verification: UNVERIFIED\n");
    }
    if let Some((verdict, reason, _, reviewer_id, reviewed_at)) = &review {
        markdown.push_str(&format!(
            "- Review: {verdict} (`{reviewer_id}`, {reviewed_at})\n- Review reason: {reason}\n"
        ));
    } else {
        markdown.push_str("- Review: UNVERIFIED\n");
    }
    markdown.push_str("\n## Acceptance criteria\n\n");
    for (index, criterion) in criteria.iter().enumerate() {
        let result = review_results
            .iter()
            .find(|item| item.criterion_id == criterion.criterion_id);
        let state = result.map_or(
            "UNVERIFIED",
            |item| if item.satisfied { "PASS" } else { "FAIL" },
        );
        markdown.push_str(&format!(
            "{}. **{state}** — {}\n",
            index + 1,
            criterion.text
        ));
        if let Some(result) = result {
            if !result.evidence_ids.is_empty() {
                markdown.push_str(&format!(
                    "   - evidence: {}\n",
                    result
                        .evidence_ids
                        .iter()
                        .map(|id| format!("`{id}`"))
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            if let Some(note) = result
                .note
                .as_deref()
                .filter(|note| !note.trim().is_empty())
            {
                markdown.push_str(&format!("   - note: {note}\n"));
            }
        }
    }
    markdown.push_str("\n## Evidence\n\n");
    if evidence_rows.is_empty() {
        markdown.push_str("- No registered candidate evidence.\n");
    } else {
        for (artifact_id, path, sha256, size) in &evidence_rows {
            markdown.push_str(&format!(
                "- `{artifact_id}` `{path}` — sha256 `{sha256}`, {size} bytes\n"
            ));
        }
    }
    markdown.push_str("\n## Changes\n\n");
    match file_projection {
        Some((file_count, additions, deletions, _)) => {
            markdown.push_str(&format!(
                "- Files changed: {file_count}; +{} / −{}\n",
                additions.map_or("unknown".into(), |value| value.to_string()),
                deletions.map_or("unknown".into(), |value| value.to_string())
            ));
            for file in &changed_files {
                markdown.push_str(&format!(
                    "- `{}` ({}, +{} / −{})\n",
                    file.path,
                    file.change_kind,
                    file.additions.map_or("?".into(), |value| value.to_string()),
                    file.deletions.map_or("?".into(), |value| value.to_string())
                ));
            }
        }
        None => markdown.push_str("- Files changed: no completed file-change projection.\n"),
    }
    let media: Vec<_> = evidence_rows
        .iter()
        .filter(|(_, path, _, _)| {
            let lower = path.to_ascii_lowercase();
            ["png", "jpg", "jpeg", "gif", "webp", "mp4", "webm", "mov"]
                .iter()
                .any(|extension| lower.ends_with(&format!(".{extension}")))
        })
        .collect();
    markdown.push_str("\n## Screenshots and recordings\n\n");
    if media.is_empty() {
        markdown.push_str("- No screenshot or recording evidence registered.\n");
    } else {
        for (artifact_id, path, _, _) in media {
            markdown.push_str(&format!("- `{artifact_id}` `{path}`\n"));
        }
    }
    markdown.push_str("\n## Provenance\n\n");
    markdown.push_str("- Versioning and sha256 dedupe are supplied by the immutable LOOM artifact chain: identical Markdown replays the existing artifact; changed Markdown creates the next artifact id at this path.\n");

    let relative_path = format!(".loom/acceptance/{task_id}.md");
    let target = workspace.join(&relative_path);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&target, markdown)?;
    artifact_register(
        database,
        crate::current_user::CURRENT_USER_ID,
        LoomArtifactRegisterInput {
            mission_id: mission_id.to_string(),
            task_id: Some(task_id.to_string()),
            agent_run_id: None,
            relative_path,
            content_type: Some("text/markdown".to_string()),
        },
    )
    .map(Some)
}

/// Evidence verification verdict: can the delivery be reproduced, independently of whether
/// the Owner accepts it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomVerificationResult {
    Passed,
    Failed,
}

impl LoomVerificationResult {
    fn parse(raw: &str) -> Result<Self> {
        match raw {
            "PASSED" => Ok(Self::Passed),
            "FAILED" => Ok(Self::Failed),
            other => anyhow::bail!("LOOM verification has an unknown result {other}"),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Passed => "PASSED",
            Self::Failed => "FAILED",
        }
    }
}

/// Read model of an immutable Verification. `planId`/`taskId` stay in storage for referential
/// integrity; the wire shape is the contract's `LoomVerification`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomVerification {
    pub verification_id: String,
    pub candidate_id: String,
    pub method: String,
    pub executor_id: String,
    pub result: LoomVerificationResult,
    pub evidence_ids: Vec<String>,
    pub verified_at: String,
}

/// Verification submission: how the delivery was re-checked and by what method.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomVerificationRecordInput {
    pub mission_id: String,
    pub task_id: String,
    pub candidate_id: String,
    pub command_id: String,
    pub method: String,
    /// Injected by the Host from the trusted identity; clients must not send this field.
    #[serde(default)]
    pub executor_id: String,
    pub result: LoomVerificationResult,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
}

/// Verification receipt: the recorded check plus what it moved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomVerificationRecordResult {
    pub verification: LoomVerification,
    pub mission_id: String,
    pub plan_id: String,
    pub task_id: String,
    pub candidate_verification_status: LoomVerificationStatus,
    /// Dependencies whose release this verification froze, in dependency order.
    pub released_dependency_ids: Vec<String>,
    /// True when the same `commandId` replayed and nothing new was written.
    pub replayed: bool,
}

/// Every Verification recorded under the Mission's plan, oldest first.
pub fn verifications_list(database: &Database, mission_id: &str) -> Result<Vec<LoomVerification>> {
    let mission_id = scoped_mission(mission_id)?;
    let mut statement = database.connection().prepare(
        "SELECT verification.verification_id, verification.candidate_id, verification.method,
                verification.executor_id, verification.result, verification.evidence_ids_json,
                verification.verified_at
         FROM loom_verification AS verification
         JOIN loom_plan AS plan ON plan.plan_id=verification.plan_id
         WHERE plan.mission_id=?1
         ORDER BY verification.verified_at, verification.verification_id",
    )?;
    type VerificationRow = (String, String, String, String, String, String, String);
    let rows: Vec<VerificationRow> = statement
        .query_map([mission_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(
            |(
                verification_id,
                candidate_id,
                method,
                executor_id,
                result,
                evidence_json,
                verified_at,
            )| {
                let evidence_ids: Vec<String> =
                    serde_json::from_str(&evidence_json).with_context(|| {
                        format!("LOOM verification {verification_id} has unreadable evidence ids")
                    })?;
                Ok(LoomVerification {
                    verification_id,
                    candidate_id,
                    method,
                    executor_id,
                    result: LoomVerificationResult::parse(&result)?,
                    evidence_ids,
                    verified_at,
                })
            },
        )
        .collect()
}

fn read_stored_verification(
    transaction: &rusqlite::Transaction<'_>,
    verification_id: &str,
) -> Result<LoomVerification> {
    let row = transaction.query_row(
        "SELECT candidate_id, method, executor_id, result, evidence_ids_json, verified_at
         FROM loom_verification WHERE verification_id=?1",
        [verification_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        },
    )?;
    let (candidate_id, method, executor_id, result, evidence_json, verified_at) = row;
    Ok(LoomVerification {
        verification_id: verification_id.to_string(),
        candidate_id,
        method,
        executor_id,
        result: LoomVerificationResult::parse(&result)?,
        evidence_ids: serde_json::from_str(&evidence_json).with_context(|| {
            format!("LOOM verification {verification_id} has unreadable evidence ids")
        })?,
        verified_at,
    })
}

/// LOOM verification path: an independent check of one Candidate. A passing check flips the
/// candidate's verification axis to VERIFIED and releases the artifact edges as soon as the
/// Owner has also accepted it; whichever of the two lands second does the releasing.
pub fn verification_record(
    database: &mut Database,
    input: LoomVerificationRecordInput,
) -> Result<LoomVerificationRecordResult> {
    let mut mismatch_receipt = false;
    verification_record_internal(database, None, input, &mut mismatch_receipt)
}

/// The application supplies its trusted data directory; no request field can
/// choose a local archive root or convert a Node filename into an A path.
pub fn verification_record_with_archives(
    database: &mut Database,
    data_dir: &std::path::Path,
    input: LoomVerificationRecordInput,
) -> Result<LoomVerificationRecordResult> {
    let mut mismatch_receipt = false;
    verification_record_internal(database, Some(data_dir), input, &mut mismatch_receipt)
}

/// The Host entry point, which also reports whether the trusted mismatch receipt was persisted.
/// The verification call still fails with its original typed error; the flag only lets the caller
/// wake the dispatch lanes after the write lock is released.
pub fn verification_record_with_archives_and_receipt(
    database: &mut Database,
    data_dir: &std::path::Path,
    input: LoomVerificationRecordInput,
) -> (Result<LoomVerificationRecordResult>, bool) {
    let mut mismatch_receipt = false;
    let result =
        verification_record_internal(database, Some(data_dir), input, &mut mismatch_receipt);
    (result, mismatch_receipt)
}

fn verification_record_internal(
    database: &mut Database,
    archive_root: Option<&std::path::Path>,
    input: LoomVerificationRecordInput,
    mismatch_receipt: &mut bool,
) -> Result<LoomVerificationRecordResult> {
    let mission_id = required_field("verification record", "missionId", &input.mission_id)?;
    let task_id = required_field("verification record", "taskId", &input.task_id)?;
    let candidate_id = required_field("verification record", "candidateId", &input.candidate_id)?;
    let command_id = required_field("verification record", "commandId", &input.command_id)?;
    let method = required_field("verification record", "method", &input.method)?;
    let executor_id = required_field("verification record", "executorId", &input.executor_id)?;
    let result = input.result;
    // Where the archived bytes live: the trusted data directory the caller supplied, or the
    // directory the open database itself sits in. A process working directory is never an answer
    // here, so an unknown root stays `None` rather than turning into a relative path.
    let snapshot_root = archive_root
        .map(std::path::Path::to_path_buf)
        .or_else(|| database.path().parent().map(std::path::Path::to_path_buf));

    let transaction = database
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let verified_at = chrono::Utc::now().to_rfc3339();

    let replayed: Option<String> = transaction
        .query_row(
            "SELECT verification_id FROM loom_verification WHERE command_id=?1",
            [&command_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(verification_id) = replayed {
        let verification = read_stored_verification(&transaction, &verification_id)?;
        let plan_id: String = transaction.query_row(
            "SELECT plan_id FROM loom_verification WHERE verification_id=?1",
            [&verification_id],
            |row| row.get(0),
        )?;
        // A replayed submission must target the same mission, task, and candidate.
        let replay_task_id: String = transaction.query_row(
            "SELECT task_id FROM loom_verification WHERE verification_id=?1",
            [&verification_id],
            |row| row.get(0),
        )?;
        let original_mission: Option<String> = transaction
            .query_row(
                "SELECT mission_id FROM loom_plan WHERE plan_id=?1",
                [&plan_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if original_mission.as_deref() != Some(mission_id.as_str())
            || replay_task_id != task_id
            || verification.candidate_id != candidate_id
        {
            return Err(LoomCommandError::rejection(
                LOOM_VERIFICATION_REPLAY_CONFLICT,
                format!("command {command_id} was recorded for a different mission/task/candidate"),
            )
            .into());
        }
        let status: String = transaction.query_row(
            "SELECT verification_status FROM loom_candidate WHERE candidate_id=?1",
            [&verification.candidate_id],
            |row| row.get(0),
        )?;
        let candidate_verification_status = LoomVerificationStatus::parse(&status)?;
        transaction.commit()?;
        return Ok(LoomVerificationRecordResult {
            verification,
            mission_id,
            plan_id,
            task_id,
            candidate_verification_status,
            released_dependency_ids: vec![],
            replayed: true,
        });
    }

    let plan = transaction
        .query_row(
            "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
            [&mission_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(plan_id) = plan else {
        return Err(LoomCommandError::rejection(
            LOOM_PLAN_NOT_FOUND,
            format!("mission {mission_id} has no LOOM plan"),
        )
        .into());
    };
    let task_exists: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM loom_task WHERE plan_id=?1 AND task_id=?2)",
        params![&plan_id, &task_id],
        |row| row.get(0),
    )?;
    if !task_exists {
        return Err(LoomCommandError::rejection(
            LOOM_TASK_NOT_FOUND,
            format!("task {task_id} is not in the plan for mission {mission_id}"),
        )
        .into());
    }
    let candidate = transaction
        .query_row(
            "SELECT task_id, evidence_ids_json FROM loom_candidate
             WHERE plan_id=?1 AND candidate_id=?2",
            params![&plan_id, &candidate_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((candidate_task_id, candidate_evidence_json)) = candidate else {
        return Err(LoomCommandError::rejection(
            LOOM_CANDIDATE_NOT_FOUND,
            format!(
                "candidate {candidate_id} is not recorded in the plan for mission {mission_id}"
            ),
        )
        .into());
    };
    if candidate_task_id != task_id {
        return Err(LoomCommandError::rejection(
            LOOM_CANDIDATE_NOT_FOUND,
            format!("candidate {candidate_id} belongs to task {candidate_task_id}, not {task_id}"),
        )
        .into());
    }
    let already: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM loom_verification WHERE candidate_id=?1)",
        [&candidate_id],
        |row| row.get(0),
    )?;
    if already {
        return Err(LoomCommandError::rejection(
            LOOM_VERIFICATION_EXISTS,
            format!("candidate {candidate_id} already carries a verification"),
        )
        .into());
    }
    // Citing an artifact is only half of verification: the other half is re-reading its bytes.
    // The Candidate's own evidence is always checked, not just whatever the request lists — the
    // desktop UI sends no evidenceIds at all, so trusting the payload alone would let a delivery
    // be verified over bytes that were rewritten after the Candidate froze them.
    // Both axes stay independent: a mismatch refuses the *passing* claim, it does not accept or
    // reject the delivery, and recording a failure is still allowed.
    let candidate_evidence: Vec<String> = serde_json::from_str(&candidate_evidence_json)
        .with_context(|| format!("LOOM candidate {candidate_id} has unreadable evidence ids"))?;
    let mut checked_evidence = candidate_evidence.clone();
    for evidence_id in &input.evidence_ids {
        if !checked_evidence.contains(evidence_id) {
            checked_evidence.push(evidence_id.clone());
        }
    }
    ensure_evidence_artifacts(&transaction, &plan_id, &checked_evidence)?;
    if result == LoomVerificationResult::Passed {
        if checked_evidence.is_empty() {
            return Err(LoomCommandError::rejection(
                LOOM_EVIDENCE_NOT_FOUND,
                "a passing verification needs at least one registered artifact to re-read",
            )
            .into());
        }
        // The Candidate's own evidence is the part the Host may turn into a repair fact. It is
        // always checked first, and only a mismatch here — never one on an evidence id the caller
        // merely added — can record the scoped receipt.
        if let Some(mismatch) = ensure_evidence_bytes_match(
            &transaction,
            &mission_id,
            archive_root,
            snapshot_root.as_deref(),
            &plan_id,
            &candidate_evidence,
        )? {
            let error = LoomCommandError::rejection(
                LOOM_EVIDENCE_HASH_MISMATCH,
                format!(
                    "evidence {} at {} no longer matches its recorded sha256",
                    mismatch.evidence_id, mismatch.relative_path
                ),
            );
            // Only the Host path that supplied Core's own data directory and the Host-injected
            // Owner identity may leave this fact behind. The receipt is committed before the
            // original typed error is returned, and it is the only evidence of a repair the
            // scheduler may consume later.
            if archive_root.is_some()
                && executor_id == crate::current_user::CURRENT_USER_ID
                && control::record_verification_mismatch(
                    &transaction,
                    &mission_id,
                    &plan_id,
                    &task_id,
                    &candidate_id,
                    &mismatch.evidence_id,
                    &verified_at,
                )?
                .is_some()
            {
                transaction.commit()?;
                *mismatch_receipt = true;
            }
            return Err(error);
        }
        let extra_evidence: Vec<String> = input
            .evidence_ids
            .iter()
            .filter(|evidence_id| !candidate_evidence.contains(evidence_id))
            .cloned()
            .collect();
        if let Some(mismatch) = ensure_evidence_bytes_match(
            &transaction,
            &mission_id,
            archive_root,
            snapshot_root.as_deref(),
            &plan_id,
            &extra_evidence,
        )? {
            return Err(LoomCommandError::rejection(
                LOOM_EVIDENCE_HASH_MISMATCH,
                format!(
                    "evidence {} at {} no longer matches its recorded sha256",
                    mismatch.evidence_id, mismatch.relative_path
                ),
            )
            .into());
        }
    }

    let verification_id = format!("verification_{}", uuid::Uuid::new_v4().simple());
    let verification_status = match result {
        LoomVerificationResult::Passed => LoomVerificationStatus::Verified,
        LoomVerificationResult::Failed => LoomVerificationStatus::Failed,
    };
    transaction.execute(
        "INSERT INTO loom_verification(verification_id,plan_id,task_id,candidate_id,command_id,
                                       method,executor_id,result,evidence_ids_json,verified_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            &verification_id,
            &plan_id,
            &task_id,
            &candidate_id,
            &command_id,
            &method,
            &executor_id,
            result.as_str(),
            serde_json::to_string(&input.evidence_ids)?,
            &verified_at,
        ],
    )?;
    transaction.execute(
        "UPDATE loom_candidate SET verification_status=?1 WHERE candidate_id=?2",
        params![verification_status.as_str(), &candidate_id],
    )?;
    // A failed check releases nothing; a passing one closes the artifact edges only if the
    // Owner has already accepted this candidate.
    let released = match result {
        LoomVerificationResult::Passed => freeze_artifact_edges(
            &transaction,
            &plan_id,
            &task_id,
            &candidate_id,
            &verified_at,
        )?,
        LoomVerificationResult::Failed => vec![],
    };
    transaction.commit()?;
    if let Err(error) = acceptance_report_sync(database, &mission_id, &task_id, &candidate_id) {
        eprintln!(
            "LOOM acceptance report generation remains pending for {candidate_id}: {error:#}"
        );
    }

    Ok(LoomVerificationRecordResult {
        verification: LoomVerification {
            verification_id,
            candidate_id,
            method,
            executor_id,
            result,
            evidence_ids: input.evidence_ids,
            verified_at,
        },
        mission_id,
        plan_id,
        task_id,
        candidate_verification_status: verification_status,
        released_dependency_ids: released,
        replayed: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collaboration::ProjectBindingKind;
    use crate::command::{ActorRef, CommandEnvelope};
    use crate::mission::{CreateMissionCommand, MissionService};
    use crate::test_support::OwnedTestDatabase;
    use serde_json::json;

    /// Reuse the existing db_* fixture: a seeded runtime clone plus the Mission owner's
    /// command, so LOOM keeps no second scaffolding of its own.
    fn fixture() -> OwnedTestDatabase {
        crate::test_support::seeded_runtime_database_owned()
    }

    fn command<P>(payload: P) -> CommandEnvelope<P> {
        CommandEnvelope {
            command_id: uuid::Uuid::new_v4().to_string(),
            actor: ActorRef::User {
                user_id: "local_user".into(),
            },
            camp_id: None,
            expected_versions: vec![],
            execution_epoch: None,
            payload,
        }
    }

    /// A real Mission through the product command, because `loom_plan` is keyed by `mission.id`.
    fn create_mission(database: &mut OwnedTestDatabase, title: &str) -> String {
        let workspace = database
            .directory()
            .join(format!("loom-workspace-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&workspace).unwrap();
        let created = MissionService::default()
            .create(
                database,
                &command(CreateMissionCommand {
                    team: None,
                    title: title.into(),
                    description: String::new(),
                    description_content: None,
                    project_path: workspace.to_string_lossy().into_owned(),
                    project_binding_kind: ProjectBindingKind::Directory,
                    member_agent_ids: vec!["agent_1".into()],
                    default_lead_agent_id: "agent_1".into(),
                    tags: vec![],
                    source_attachments: vec![],
                }),
            )
            .unwrap();
        created.result.payload["missionId"]
            .as_str()
            .expect("mission creation must return a missionId")
            .to_string()
    }

    fn create_mission_with_members(
        database: &mut OwnedTestDatabase,
        title: &str,
        members: &[&str],
    ) -> String {
        let workspace = database
            .directory()
            .join(format!("loom-workspace-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&workspace).unwrap();
        let created = MissionService::default()
            .create(
                database,
                &command(CreateMissionCommand {
                    team: None,
                    title: title.into(),
                    description: String::new(),
                    description_content: None,
                    project_path: workspace.to_string_lossy().into_owned(),
                    project_binding_kind: ProjectBindingKind::Directory,
                    member_agent_ids: members.iter().map(|member| (*member).to_string()).collect(),
                    default_lead_agent_id: members[0].into(),
                    tags: vec![],
                    source_attachments: vec![],
                }),
            )
            .unwrap();
        created.result.payload["missionId"]
            .as_str()
            .expect("mission creation must return a missionId")
            .to_string()
    }

    fn criterion(criterion_id: &str, text: &str) -> LoomPlanImportCriterion {
        LoomPlanImportCriterion {
            criterion_id: criterion_id.into(),
            text: text.into(),
        }
    }

    fn task(task_id: &str, title: &str) -> LoomPlanImportTask {
        LoomPlanImportTask {
            task_id: task_id.into(),
            title: title.into(),
            description: String::new(),
            assignee_agent_id: None,
            acceptance_criteria: None,
        }
    }

    fn edge(upstream_task_id: &str, downstream_task_id: &str) -> LoomPlanImportDependency {
        LoomPlanImportDependency {
            upstream_task_id: upstream_task_id.into(),
            downstream_task_id: downstream_task_id.into(),
            condition: None,
        }
    }

    fn plan_input(mission_id: &str) -> LoomPlanImportInput {
        LoomPlanImportInput {
            mission_id: mission_id.into(),
            goal: "Ship the LOOM plan".into(),
            acceptance_criteria_version: "ac-v1".into(),
            criteria: vec![
                criterion("criterion_one", "one"),
                criterion("criterion_two", "two"),
            ],
            tasks: vec![task("task_a", "Task A"), task("task_b", "Task B")],
            dependencies: vec![edge("task_a", "task_b")],
        }
    }

    fn rejection_code(error: &anyhow::Error) -> &'static str {
        error
            .downcast_ref::<LoomPlanImportError>()
            .unwrap_or_else(|| panic!("expected a LOOM plan import rejection, got: {error}"))
            .code()
    }

    /// (plan, task, dependency) row counts of the three LOOM tables.
    fn loom_rows(database: &Database) -> (i64, i64, i64) {
        let count = |table: &str| -> i64 {
            database
                .connection()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap()
        };
        (
            count("loom_plan"),
            count("loom_task"),
            count("loom_dependency"),
        )
    }

    #[test]
    fn import_reads_back_lowercase_status_criteria_snapshot_and_null_resolution() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM read back");

        let imported = plan_import(&mut database, plan_input(&mission_id)).unwrap();
        assert_eq!(
            imported.mission_id, mission_id,
            "assertion import_result_echoes_mission_id"
        );
        assert_eq!(
            imported.task_ids,
            vec!["task_a".to_string(), "task_b".to_string()],
            "assertion import_result_echoes_task_ids_in_submission_order"
        );
        assert_eq!(
            imported.acceptance_criteria_version, "ac-v1",
            "assertion import_result_echoes_criteria_version"
        );
        assert_eq!(
            imported.dependency_ids.len(),
            1,
            "assertion import_result_echoes_one_dependency_id"
        );

        let plan = plan_get(&database, &mission_id)
            .unwrap()
            .expect("plan_get must read back the imported plan");
        assert_eq!(
            plan.plan_id, imported.plan_id,
            "assertion plan_get_returns_the_imported_plan_id"
        );
        assert_eq!(
            plan.goal, "Ship the LOOM plan",
            "assertion plan_get_returns_the_imported_goal"
        );
        assert_eq!(
            plan.revision, 1,
            "assertion imported_plan_starts_at_revision_one"
        );
        assert_eq!(
            plan.acceptance_criteria.version, "ac-v1",
            "assertion plan_snapshot_carries_the_imported_version"
        );
        assert_eq!(
            plan.acceptance_criteria.criteria,
            vec![
                LoomAcceptanceCriterion {
                    criterion_id: "criterion_one".into(),
                    text: "one".into(),
                },
                LoomAcceptanceCriterion {
                    criterion_id: "criterion_two".into(),
                    text: "two".into(),
                },
            ],
            "assertion plan_snapshot_carries_the_imported_criteria_rows"
        );
        let plan_wire = serde_json::to_value(&plan).unwrap();
        assert_eq!(
            plan_wire["acceptanceCriteria"]["version"],
            json!("ac-v1"),
            "assertion plan_wire_snapshot_is_version_and_criteria"
        );
        assert_eq!(
            plan_wire["acceptanceCriteria"]["criteria"][0]["criterionId"],
            json!("criterion_one"),
            "assertion plan_wire_criteria_rows_are_criterion_id_facts"
        );

        let tasks = tasks_list(&database, &mission_id).unwrap();
        assert_eq!(
            tasks.len(),
            2,
            "assertion tasks_list_returns_every_imported_task"
        );
        assert_eq!(
            tasks
                .iter()
                .map(|task| task.task_id.as_str())
                .collect::<Vec<_>>(),
            vec!["task_a", "task_b"],
            "assertion tasks_list_is_plan_scoped_and_ordered"
        );
        for task in &tasks {
            assert_eq!(
                task.plan_id, imported.plan_id,
                "assertion task_belongs_to_the_imported_plan"
            );
            assert_eq!(
                task.status,
                LoomTaskStatus::Draft,
                "assertion imported_task_starts_draft"
            );
            assert_eq!(
                task.revision, 1,
                "assertion imported_task_starts_at_revision_one"
            );
            assert_eq!(
                task.blocked_reason, None,
                "assertion imported_draft_task_has_no_blocked_reason"
            );
            assert_eq!(
                task.execution_host_id, None,
                "assertion imported_task_starts_unpinned"
            );
            assert_eq!(
                task.acceptance_criteria, plan.acceptance_criteria,
                "assertion every_task_inherits_the_plan_criteria_snapshot"
            );
            let task_wire = serde_json::to_value(task).unwrap();
            assert_eq!(
                task_wire["status"],
                json!("draft"),
                "assertion task_status_wire_shape_is_lowercase"
            );
            assert_eq!(
                task_wire["acceptanceCriteria"],
                json!({
                    "version": "ac-v1",
                    "criteria": [
                        {"criterionId": "criterion_one", "text": "one"},
                        {"criterionId": "criterion_two", "text": "two"},
                    ],
                }),
                "assertion task_acceptance_criteria_wire_shape_is_version_and_criteria"
            );
        }
        database
            .connection()
            .execute(
                "UPDATE loom_task SET execution_host_id=?1 WHERE task_id='task_a'",
                ["node_desk"],
            )
            .unwrap();
        let pinned = tasks_list(&database, &mission_id).unwrap();
        assert_eq!(
            pinned
                .iter()
                .find(|task| task.task_id == "task_a")
                .unwrap()
                .execution_host_id
                .as_deref(),
            Some("node_desk"),
            "assertion tasks_list_returns_the_pinned_execution_host"
        );
        assert_eq!(
            pinned
                .iter()
                .find(|task| task.task_id == "task_b")
                .unwrap()
                .execution_host_id,
            None,
            "assertion an_unpinned_task_stays_unpinned"
        );

        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        assert_eq!(
            dependencies.len(),
            1,
            "assertion dependencies_list_returns_the_imported_edge"
        );
        let dependency = &dependencies[0];
        assert_eq!(
            dependency.dependency_id, imported.dependency_ids[0],
            "assertion dependency_id_matches_the_import_receipt"
        );
        assert_eq!(
            dependency.upstream_task_id, "task_a",
            "assertion dependency_keeps_the_imported_upstream_task"
        );
        assert_eq!(
            dependency.downstream_task_id, "task_b",
            "assertion dependency_keeps_the_imported_downstream_task"
        );
        assert_eq!(
            dependency.condition,
            LoomDependencyCondition::TaskDone,
            "assertion omitted_condition_defaults_to_task_done"
        );
        assert_eq!(
            dependency.resolved_artifact_id, None,
            "assertion fresh_dependency_has_no_resolved_artifact"
        );
        assert_eq!(
            dependency.resolution, None,
            "assertion fresh_dependency_resolution_is_absent"
        );
        let dependency_wire = serde_json::to_value(dependency).unwrap();
        assert_eq!(
            dependency_wire["condition"],
            json!("task_done"),
            "assertion dependency_condition_wire_shape_is_lowercase"
        );
        assert_eq!(
            dependency_wire["resolution"],
            serde_json::Value::Null,
            "assertion dependency_resolution_wire_shape_is_null"
        );
    }

    #[test]
    fn task_scoped_acceptance_criteria_replace_the_plan_snapshot() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM task scoped criteria");
        let mut input = plan_input(&mission_id);
        input.tasks[0].acceptance_criteria = Some(vec![criterion(
            "worker-file",
            "acceptance/worker-a.md contains exactly the worker lines",
        )]);

        plan_import(&mut database, input).unwrap();
        let tasks = tasks_list(&database, &mission_id).unwrap();
        let worker = tasks.iter().find(|task| task.task_id == "task_a").unwrap();
        let final_task = tasks.iter().find(|task| task.task_id == "task_b").unwrap();
        assert_eq!(worker.acceptance_criteria.criteria.len(), 1);
        assert_eq!(
            worker.acceptance_criteria.criteria[0].criterion_id,
            "worker-file"
        );
        assert_eq!(final_task.acceptance_criteria.criteria.len(), 2);
    }

    #[test]
    fn import_rejects_unknown_mission_without_writing_loom_rows() {
        let mut database = fixture();
        let missing_mission = "rvm_loom_missing_mission";

        let error = plan_import(&mut database, plan_input(missing_mission)).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_MISSION_NOT_FOUND,
            "assertion unknown_mission_is_rejected"
        );
        assert!(
            plan_get(&database, missing_mission).unwrap().is_none(),
            "assertion rejected_mission_gains_no_readable_plan"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion unknown_mission_import_writes_no_loom_rows"
        );
    }

    #[test]
    fn second_import_for_the_same_mission_is_rejected_as_plan_exists() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM one plan per mission");
        let first = plan_import(&mut database, plan_input(&mission_id)).unwrap();

        let mut second = plan_input(&mission_id);
        second.goal = "A second plan".into();
        second.tasks = vec![task("task_c", "Task C")];
        second.dependencies = vec![];
        let error = plan_import(&mut database, second).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_PLAN_EXISTS,
            "assertion second_plan_for_the_same_mission_is_rejected"
        );
        assert_eq!(
            plan_get(&database, &mission_id).unwrap().unwrap().plan_id,
            first.plan_id,
            "assertion rejected_second_import_keeps_the_first_plan"
        );
        assert_eq!(
            loom_rows(&database),
            (1, 2, 1),
            "assertion rejected_second_import_writes_no_loom_rows"
        );
    }

    #[test]
    fn duplicate_task_id_inside_one_batch_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM duplicate task");

        let mut input = plan_input(&mission_id);
        input.tasks = vec![task("task_a", "Task A"), task("task_a", "Task A again")];
        input.dependencies = vec![];
        let error = plan_import(&mut database, input).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_TASK_DUPLICATE,
            "assertion duplicate_task_id_in_one_batch_is_rejected"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion duplicate_task_id_writes_no_loom_rows"
        );
    }

    #[test]
    fn duplicate_criterion_id_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM duplicate criterion");

        let mut input = plan_input(&mission_id);
        input.criteria = vec![
            criterion("criterion_one", "one"),
            criterion("criterion_one", "one again"),
        ];
        let error = plan_import(&mut database, input).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_CRITERION_DUPLICATE,
            "assertion duplicate_criterion_id_is_rejected"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion duplicate_criterion_id_writes_no_loom_rows"
        );
    }

    #[test]
    fn dependency_on_a_task_outside_the_plan_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM dangling dependency");

        let mut input = plan_input(&mission_id);
        input.dependencies = vec![edge("task_a", "task_missing")];
        let error = plan_import(&mut database, input).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_DEPENDENCY_TASK_MISSING,
            "assertion dependency_outside_the_imported_plan_is_rejected"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion dangling_dependency_writes_no_loom_rows"
        );
    }

    #[test]
    fn self_dependency_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM self dependency");

        let mut input = plan_input(&mission_id);
        input.dependencies = vec![edge("task_a", "task_a")];
        let error = plan_import(&mut database, input).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_DEPENDENCY_SELF,
            "assertion task_cannot_depend_on_itself"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion self_dependency_writes_no_loom_rows"
        );
    }

    #[test]
    fn task_ids_containing_the_edge_separator_do_not_collide() {
        // Task IDs are opaque: a -> b->c and a->b -> c are both legal acyclic graphs.
        // Composing an edge ID from endpoint names made both produce "a->b->c".
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM separator task ids");
        let mut input = plan_input(&mission_id);
        input.tasks = vec![
            task("a", "Task A"),
            task("b->c", "Task B to C"),
            task("a->b", "Task A to B"),
            task("c", "Task C"),
        ];
        input.dependencies = vec![edge("a", "b->c"), edge("a->b", "c")];
        let receipt = plan_import(&mut database, input).expect("assertion legal graph imports");
        assert_eq!(
            receipt.dependency_ids.len(),
            2,
            "assertion both separator-shaped edges are recorded"
        );
        assert_ne!(
            receipt.dependency_ids[0], receipt.dependency_ids[1],
            "assertion separator-shaped edges keep distinct dependency ids"
        );
        let edges = dependencies_list(&database, &mission_id).expect("assertion edges read back");
        assert_eq!(edges.len(), 2, "assertion both edges persist");
        assert_eq!(
            loom_rows(&database),
            (1, 4, 2),
            "assertion separator-shaped plan writes one full graph"
        );
    }

    #[test]
    fn dependency_cycle_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM dependency cycle");

        let mut input = plan_input(&mission_id);
        input.tasks = vec![
            task("task_a", "Task A"),
            task("task_b", "Task B"),
            task("task_c", "Task C"),
        ];
        input.dependencies = vec![
            edge("task_a", "task_b"),
            edge("task_b", "task_c"),
            edge("task_c", "task_a"),
        ];
        let error = plan_import(&mut database, input).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_DAG_CYCLE,
            "assertion a_to_b_to_c_to_a_cycle_is_rejected"
        );
        assert!(
            error
                .to_string()
                .contains("task_a -> task_b -> task_c -> task_a"),
            "assertion cycle_rejection_names_the_task_path: {error}"
        );
        assert!(
            plan_get(&database, &mission_id).unwrap().is_none(),
            "assertion cyclic_plan_gains_no_readable_plan"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion cyclic_plan_writes_no_loom_rows"
        );
    }

    #[test]
    fn rejected_import_rolls_back_every_loom_table() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM rollback");

        // Fault inside the write transaction, after the plan row, so only the rollback
        // of the three inserts can keep the projection empty.
        database
            .connection()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_loom_task_insert BEFORE INSERT ON loom_task
                 BEGIN SELECT RAISE(ABORT,'loom task insert rejected'); END;",
            )
            .unwrap();
        let error = plan_import(&mut database, plan_input(&mission_id)).unwrap_err();
        database
            .connection()
            .execute_batch("DROP TRIGGER reject_loom_task_insert;")
            .unwrap();
        assert!(
            error.to_string().contains("loom task insert rejected"),
            "assertion mid_transaction_fault_surfaces_as_an_error: {error}"
        );
        assert_eq!(
            loom_rows(&database),
            (0, 0, 0),
            "assertion failed_transaction_leaves_no_plan_task_or_dependency_rows"
        );
        assert!(
            plan_get(&database, &mission_id).unwrap().is_none(),
            "assertion failed_transaction_leaves_no_readable_plan"
        );

        // The rejection does not poison the connection: the same input now commits whole.
        let imported = plan_import(&mut database, plan_input(&mission_id)).unwrap();
        assert_eq!(
            loom_rows(&database),
            (1, 2, 1),
            "assertion clean_retry_commits_the_whole_graph"
        );
        assert_eq!(
            plan_get(&database, &mission_id).unwrap().unwrap().plan_id,
            imported.plan_id,
            "assertion clean_retry_plan_is_the_readable_one"
        );
    }

    #[test]
    fn plans_are_isolated_per_mission() {
        let mut database = fixture();
        let first_mission = create_mission(&mut database, "LOOM isolation one");
        let second_mission = create_mission(&mut database, "LOOM isolation two");
        let unplanned_mission = create_mission(&mut database, "LOOM isolation unplanned");

        let first = plan_import(&mut database, plan_input(&first_mission)).unwrap();

        let mut second_input = plan_input(&second_mission);
        second_input.goal = "Ship the other LOOM plan".into();
        second_input.acceptance_criteria_version = "ac-v2".into();
        second_input.criteria = vec![criterion("criterion_other", "other")];
        second_input.tasks = vec![task("task_c", "Task C"), task("task_d", "Task D")];
        second_input.dependencies = vec![edge("task_c", "task_d")];
        let second = plan_import(&mut database, second_input).unwrap();

        let first_plan = plan_get(&database, &first_mission).unwrap().unwrap();
        assert_eq!(
            first_plan.plan_id, first.plan_id,
            "assertion first_mission_reads_only_its_own_plan"
        );
        assert_eq!(
            first_plan.goal, "Ship the LOOM plan",
            "assertion first_mission_keeps_its_own_goal"
        );
        assert_eq!(
            first_plan.acceptance_criteria.version, "ac-v1",
            "assertion criteria_versions_do_not_leak_across_missions"
        );
        assert_eq!(
            first_plan.acceptance_criteria.criteria.len(),
            2,
            "assertion first_mission_keeps_its_own_criteria_rows"
        );

        let second_plan = plan_get(&database, &second_mission).unwrap().unwrap();
        assert_eq!(
            second_plan.plan_id, second.plan_id,
            "assertion second_mission_reads_only_its_own_plan"
        );
        assert_eq!(
            second_plan.goal, "Ship the other LOOM plan",
            "assertion second_mission_keeps_its_own_goal"
        );
        assert_eq!(
            second_plan.acceptance_criteria.criteria,
            vec![LoomAcceptanceCriterion {
                criterion_id: "criterion_other".into(),
                text: "other".into(),
            }],
            "assertion second_mission_keeps_its_own_criteria_rows"
        );
        assert!(
            plan_get(&database, &unplanned_mission).unwrap().is_none(),
            "assertion unplanned_mission_reads_no_plan"
        );

        let task_ids = |mission_id: &str| {
            tasks_list(&database, mission_id)
                .unwrap()
                .into_iter()
                .map(|task| task.task_id)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            task_ids(&first_mission),
            vec!["task_a".to_string(), "task_b".to_string()],
            "assertion first_mission_sees_only_its_own_tasks"
        );
        assert_eq!(
            task_ids(&second_mission),
            vec!["task_c".to_string(), "task_d".to_string()],
            "assertion second_mission_sees_only_its_own_tasks"
        );
        assert_eq!(
            task_ids(&unplanned_mission),
            Vec::<String>::new(),
            "assertion unplanned_mission_sees_no_tasks"
        );

        let edges = |mission_id: &str| {
            dependencies_list(&database, mission_id)
                .unwrap()
                .into_iter()
                .map(|dependency| (dependency.upstream_task_id, dependency.downstream_task_id))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            edges(&first_mission),
            vec![("task_a".to_string(), "task_b".to_string())],
            "assertion first_mission_sees_only_its_own_edge"
        );
        assert_eq!(
            edges(&second_mission),
            vec![("task_c".to_string(), "task_d".to_string())],
            "assertion second_mission_sees_only_its_own_edge"
        );
        assert_eq!(
            edges(&unplanned_mission),
            Vec::<(String, String)>::new(),
            "assertion unplanned_mission_sees_no_edges"
        );
        assert_eq!(
            loom_rows(&database),
            (2, 4, 2),
            "assertion two_missions_hold_two_independent_graphs"
        );
    }

    fn release_input(mission_id: &str, task_id: &str) -> LoomTaskReleaseInput {
        LoomTaskReleaseInput {
            mission_id: mission_id.into(),
            task_id: task_id.into(),
        }
    }

    fn claim_input(
        mission_id: &str,
        task_id: &str,
        agent_run_id: &str,
        command_id: &str,
    ) -> LoomClaimAcquireInput {
        LoomClaimAcquireInput {
            mission_id: mission_id.into(),
            task_id: task_id.into(),
            agent_run_id: agent_run_id.into(),
            claimant_agent_id: Some("agent_1".into()),
            command_id: command_id.into(),
            lease_seconds: None,
        }
    }

    fn command_code(error: &anyhow::Error) -> &'static str {
        error
            .downcast_ref::<LoomCommandError>()
            .unwrap_or_else(|| panic!("expected a LOOM command rejection, got: {error}"))
            .code()
    }

    fn claim_rows(database: &Database) -> i64 {
        database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_claim", [], |row| row.get(0))
            .unwrap()
    }

    fn open_claims(database: &Database, task_id: &str) -> i64 {
        database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM loom_claim WHERE task_id=?1 AND released_at IS NULL",
                [task_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn task_status(database: &Database, task_id: &str) -> String {
        database
            .connection()
            .query_row(
                "SELECT status FROM loom_task WHERE task_id=?1",
                [task_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// Age an open lease so the takeover rule, not the wall clock, decides.
    fn expire_lease(database: &Database, claim_id: &str) {
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET lease_expires_at='2000-01-01T00:00:00+00:00' WHERE claim_id=?1",
                [claim_id],
            )
            .unwrap();
    }

    /// Your own claim's lease, read straight from the row so no projection can hide a write.
    fn claim_lease(database: &Database, claim_id: &str) -> String {
        database
            .connection()
            .query_row(
                "SELECT lease_expires_at FROM loom_claim WHERE claim_id=?1",
                [claim_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn released_at(database: &Database, claim_id: &str) -> Option<String> {
        database
            .connection()
            .query_row(
                "SELECT released_at FROM loom_claim WHERE claim_id=?1",
                [claim_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn blocked_reason(database: &Database, task_id: &str) -> Option<String> {
        database
            .connection()
            .query_row(
                "SELECT blocked_reason FROM loom_task WHERE task_id=?1",
                [task_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// Domain events of one type written for one entity, so a replay that writes nothing is
    /// proven by the ledger rather than by a return value alone.
    fn domain_events(database: &Database, event_type: &str, entity_id: &str) -> i64 {
        database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM event_log WHERE event_type=?1 AND entity_id=?2",
                params![event_type, entity_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// The exact instant a lease would carry after one more full lease length, rendered the same
    /// way the heartbeat renders it, so "extended by one lease length" is proven, not approximated.
    fn lease_after_one_more_length(lease: &str) -> String {
        (chrono::DateTime::parse_from_rfc3339(lease)
            .unwrap()
            .with_timezone(&chrono::Utc)
            + chrono::Duration::seconds(DEFAULT_CLAIM_LEASE_SECONDS))
        .to_rfc3339()
    }

    fn heartbeat_input(
        mission_id: &str,
        agent_run_id: &str,
        claim_id: &str,
        fence_generation: i64,
    ) -> LoomClaimHeartbeatInput {
        LoomClaimHeartbeatInput {
            mission_id: mission_id.into(),
            agent_run_id: agent_run_id.into(),
            claim_id: claim_id.into(),
            fence_generation,
        }
    }

    #[test]
    fn release_moves_a_draft_task_to_ready_and_a_second_release_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM release");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        assert_eq!(
            task_status(&database, "task_a"),
            "DRAFT",
            "assertion imported_task_starts_as_draft"
        );

        let released = task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        assert_eq!(
            released.mission_id, mission_id,
            "assertion release_result_echoes_mission_id"
        );
        assert_eq!(
            released.task.task_id, "task_a",
            "assertion release_result_names_the_released_task"
        );
        assert_eq!(
            released.task.status,
            LoomTaskStatus::Ready,
            "assertion released_task_reads_back_ready"
        );
        assert_eq!(
            released.task.revision, 2,
            "assertion release_bumps_the_task_revision"
        );
        assert_eq!(
            task_status(&database, "task_b"),
            "DRAFT",
            "assertion release_leaves_the_other_task_alone"
        );

        let error = task_release(&mut database, release_input(&mission_id, "task_a")).unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_TASK_NOT_DRAFT,
            "assertion second_release_of_the_same_task_is_rejected"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion rejected_release_keeps_the_task_ready"
        );
    }

    /// A `DRAFT` release is the Plan's own Task becoming claimable work — unchanged — so it is not a
    /// User decision to redo a delivery and must leave the event log alone.
    #[test]
    fn release_of_a_draft_task_records_no_rework_request() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM release without a redo");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        let released = task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        assert_eq!(
            released.task.status,
            LoomTaskStatus::Ready,
            "assertion a_draft_task_still_just_becomes_ready"
        );
        assert_eq!(
            released.task.blocked_reason, None,
            "assertion a_draft_release_clears_nothing_because_nothing_was_parked"
        );
        assert_eq!(
            domain_events(&database, TASK_REWORK_REQUESTED_EVENT, "task_a"),
            0,
            "assertion a_draft_release_writes_no_redo_decision"
        );
        assert_eq!(
            task_status(&database, "task_b"),
            "DRAFT",
            "assertion a_draft_release_leaves_the_other_task_alone"
        );
    }

    #[test]
    fn release_rejects_a_task_outside_the_mission_plan() {
        let mut database = fixture();
        let first_mission = create_mission(&mut database, "LOOM release owner");
        let second_mission = create_mission(&mut database, "LOOM release stranger");
        plan_import(&mut database, plan_input(&first_mission)).unwrap();
        let mut stranger_plan = plan_input(&second_mission);
        stranger_plan.tasks = vec![task("task_c", "Task C")];
        stranger_plan.dependencies = vec![];
        plan_import(&mut database, stranger_plan).unwrap();

        let error =
            task_release(&mut database, release_input(&second_mission, "task_a")).unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_TASK_NOT_FOUND,
            "assertion release_rejects_a_task_of_another_missions_plan"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "DRAFT",
            "assertion foreign_mission_release_changes_nothing"
        );

        let unplanned = create_mission(&mut database, "LOOM release unplanned");
        let error = task_release(&mut database, release_input(&unplanned, "task_a")).unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_PLAN_NOT_FOUND,
            "assertion release_rejects_a_mission_without_a_plan"
        );
        let error =
            task_release(&mut database, release_input("mission_missing", "task_a")).unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_MISSION_NOT_FOUND,
            "assertion release_rejects_an_unknown_mission"
        );
    }

    #[test]
    fn first_plan_import_seeds_the_default_control_policy() {
        let mut database = fixture();
        let mission_id = create_mission_with_members(
            &mut database,
            "LOOM default control",
            &["agent_1", "agent_2", "agent_3"],
        );
        let mut input = plan_input(&mission_id);
        input.tasks[0].assignee_agent_id = Some("agent_2".into());
        input.tasks[1].assignee_agent_id = Some("agent_2".into());

        plan_import(&mut database, input).unwrap();

        let (enabled, task_count, reviewer, max_dispatches, max_reworks): (
            i64,
            i64,
            String,
            i64,
            i64,
        ) = database
            .connection()
            .query_row(
                "SELECT enabled, json_array_length(task_ids_json), reviewers_json,
                        max_dispatches, max_reworks_per_task
                 FROM loom_control_policy",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(enabled, 1);
        assert_eq!(task_count, 2);
        assert_eq!(max_dispatches, 32);
        assert_eq!(max_reworks, 2);
        let reviewers: serde_json::Value = serde_json::from_str(&reviewer).unwrap();
        assert_eq!(reviewers.as_array().unwrap().len(), 2);
        for assignment in reviewers.as_array().unwrap() {
            assert_ne!(assignment["reviewerAgentId"], "agent_2");
        }

        let admitted = crate::loom::control::admit_due_dispatches(&mut database).unwrap();
        assert_eq!(admitted, 1);
        let (kind, recipient, task_status): (String, String, String) = database
            .connection()
            .query_row(
                "SELECT dispatch.kind, dispatch.recipient_agent_id, task.status
                 FROM loom_control_dispatch dispatch
                 JOIN loom_task task ON task.plan_id=dispatch.plan_id AND task.task_id=dispatch.task_id",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(kind, "EXECUTE");
        assert_eq!(recipient, "agent_2");
        assert_eq!(task_status, "READY");
    }

    #[test]
    fn an_assigned_task_cannot_be_claimed_by_another_agent() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim assignee");
        let mut input = plan_input(&mission_id);
        input.tasks[0].assignee_agent_id = Some("agent_2".into());
        plan_import(&mut database, input).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let error = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_lead", "command_lead"),
        )
        .unwrap_err();

        assert_eq!(command_code(&error), LOOM_CLAIM_ASSIGNEE);
        assert_eq!(claim_rows(&database), 0);
    }

    #[test]
    fn second_acquire_of_a_ready_task_is_rejected_as_claim_held() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim held");
        let plan_id = plan_import(&mut database, plan_input(&mission_id))
            .unwrap()
            .plan_id;
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let first = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        assert_eq!(
            first.fence_generation, 1,
            "assertion first_claim_starts_at_fence_one"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion acquire_keeps_the_task_ready"
        );

        let error = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_HELD,
            "assertion second_run_cannot_hold_a_leased_task"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion rejected_acquire_writes_no_claim"
        );

        // The uniqueness is a database guard, not only the Rust pre-check: a direct write
        // of a second open claim has to be refused by the partial unique index.
        let raw = database.connection().execute(
            "INSERT INTO loom_claim(claim_id,plan_id,task_id,agent_run_id,claimant_agent_id,
                                   command_id,lease_expires_at,fence_generation,claimed_at)
             VALUES('claim_direct',?1,'task_a','run_three','agent_1','command_three',
                    '2999-01-01T00:00:00+00:00',2,'2999-01-01T00:00:00+00:00')",
            [&plan_id],
        );
        assert!(
            raw.is_err(),
            "assertion open_lease_is_enforced_by_a_partial_unique_index"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion rejected_direct_insert_writes_no_claim"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion exactly_one_run_holds_the_task"
        );
    }

    /// A Mission's Camp and the existing conversation of one member.
    fn mission_camp(database: &OwnedTestDatabase, mission_id: &str) -> String {
        database
            .connection()
            .query_row(
                "SELECT camp_id FROM mission WHERE id=?1",
                [mission_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn conversation_for_agent(
        database: &OwnedTestDatabase,
        camp_id: &str,
        agent_id: &str,
    ) -> String {
        if let Some(conversation_id) = database
            .connection()
            .query_row(
                "SELECT id FROM conversation WHERE camp_id=?1 AND agent_id=?2 ORDER BY created_at LIMIT 1",
                params![camp_id, agent_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .unwrap()
        {
            return conversation_id;
        }
        let conversation_id = format!(
            "conversation-continuation-{}",
            uuid::Uuid::new_v4().simple()
        );
        let now = chrono::Utc::now().to_rfc3339();
        database
            .connection()
            .execute(
                "INSERT INTO conversation(id,camp_id,agent_id,version,created_at,updated_at)
                 VALUES(?1,?2,?3,1,?4,?4)",
                params![&conversation_id, camp_id, agent_id, &now],
            )
            .unwrap();
        conversation_id
    }

    fn continuation_anchor_message(database: &OwnedTestDatabase, camp_id: &str) -> String {
        let message_id = format!("message-continuation-{}", uuid::Uuid::new_v4().simple());
        let sequence: i64 = database
            .connection()
            .query_row(
                "SELECT COALESCE(MAX(sequence),0)+1 FROM camp_message WHERE camp_id=?1",
                [camp_id],
                |row| row.get(0),
            )
            .unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        database
            .connection()
            .execute(
                "INSERT INTO camp_message(
                    id,camp_id,sequence,author_type,author_id,body,structured_content_json,
                    content_digest,address_mode,addressed_agent_ids_json,version,created_at,updated_at
                 ) VALUES(?1,?2,?3,'system','continuation-test','anchor','[]','anchor',
                    'default','[]',1,?4,?4)",
                params![&message_id, camp_id, sequence, &now],
            )
            .unwrap();
        message_id
    }

    fn insert_continuation_run(
        database: &OwnedTestDatabase,
        camp_id: &str,
        conversation_id: &str,
        run_id: &str,
        status: &str,
        ended_at: Option<&str>,
    ) {
        let now = chrono::Utc::now().to_rfc3339();
        let anchor_message_id = continuation_anchor_message(database, camp_id);
        database
            .connection()
            .execute(
                "INSERT INTO agent_run(
                    id,camp_id,conversation_id,initial_camp_context_through_sequence,
                    initial_conversation_context_through_sequence,responsibility_key,
                    start_reason,purpose,completion_role,effective_config_json,status,
                    idempotency_key,execution_epoch,version,created_at,updated_at,ended_at,
                    invocation_kind,anchor_message_id,current_public_tail_sequence
                 ) VALUES(?1,?2,?3,0,0,?1,'initial','continuation claim lineage',
                    'required','{}',?4,?1,1,1,?5,?5,?6,'batch',?7,0)",
                params![
                    run_id,
                    camp_id,
                    conversation_id,
                    status,
                    &now,
                    ended_at,
                    &anchor_message_id
                ],
            )
            .unwrap();
    }

    fn link_continuation_delivery(
        database: &OwnedTestDatabase,
        camp_id: &str,
        source_run_id: &str,
        successor_run_id: &str,
        recipient_agent_id: &str,
    ) {
        let delivery_id = format!("delivery-continuation-{}", uuid::Uuid::new_v4().simple());
        let queue_sequence: i64 = database
            .connection()
            .query_row(
                "SELECT COALESCE(MAX(queue_sequence),0)+1 FROM camp_message_delivery
                 WHERE camp_id=?1 AND recipient_agent_id=?2",
                params![camp_id, recipient_agent_id],
                |row| row.get(0),
            )
            .unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        database
            .connection()
            .execute(
                "INSERT INTO camp_message_delivery(
                    id,camp_id,message_id,source_kind,recipient_agent_id,
                    recipient_membership_version_at_admission,queue_sequence,status,
                    claimed_agent_run_id,version,created_at,claimed_at,updated_at
                 ) VALUES(?1,?2,NULL,'continuation',?3,1,?4,'claimed',?5,1,?6,?6,?6)",
                params![
                    &delivery_id,
                    camp_id,
                    recipient_agent_id,
                    queue_sequence,
                    successor_run_id,
                    &now
                ],
            )
            .unwrap();
        database
            .connection()
            .execute(
                "INSERT INTO camp_run_continuation(delivery_id,source_agent_run_id,use_new_session)
                 VALUES(?1,?2,0)",
                params![&delivery_id, source_run_id],
            )
            .unwrap();
    }

    #[test]
    fn direct_continuation_inherits_the_terminal_holders_claim_and_can_deliver() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM continuation claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        seed_evidence(&mut database, &mission_id);
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let camp_id = mission_camp(&database, &mission_id);
        let conversation_id = conversation_for_agent(&database, &camp_id, "agent_1");
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_source",
            "failed",
            Some("2026-01-01T00:00:00Z"),
        );
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_continuation",
            "running",
            None,
        );
        let source_claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_source", "command_source"),
        )
        .unwrap();
        link_continuation_delivery(
            &database,
            &camp_id,
            "run_source",
            "run_continuation",
            "agent_1",
        );

        let continuation_claim = claim_acquire_reusing_own_lease(
            &mut database,
            claim_input(
                &mission_id,
                "task_a",
                "run_continuation",
                "command_continuation",
            ),
        )
        .unwrap();
        assert_eq!(
            continuation_claim.agent_run_id, "run_continuation",
            "assertion continuation_receives_a_claim_of_its_own"
        );
        assert_ne!(
            continuation_claim.claim_id, source_claim.claim_id,
            "assertion continuation_binds_a_new_claim_row"
        );
        assert_eq!(
            continuation_claim.fence_generation,
            source_claim.fence_generation + 1,
            "assertion continuation_advances_the_fence"
        );
        assert!(
            released_at(&database, &source_claim.claim_id).is_some(),
            "assertion continuation_releases_the_terminal_holders_claim"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion continuation_leaves_one_holder"
        );
        let now = chrono::Utc::now();
        assert!(
            live_claim_for_run(database.connection(), "run_source", now)
                .unwrap()
                .is_none(),
            "assertion the_superseded_source_no_longer_holds_a_live_claim"
        );

        // A second continuation of the same source cannot become a second holder.
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_continuation_two",
            "succeeded",
            Some("2026-01-01T00:00:00Z"),
        );
        link_continuation_delivery(
            &database,
            &camp_id,
            "run_source",
            "run_continuation_two",
            "agent_1",
        );
        let second = claim_acquire_reusing_own_lease(
            &mut database,
            claim_input(
                &mission_id,
                "task_a",
                "run_continuation_two",
                "command_continuation_two",
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&second),
            LOOM_CLAIM_HELD,
            "assertion a_second_continuation_cannot_replace_the_first_holder"
        );

        write_workspace_file(&database, &mission_id, "report.md", "continued delivery");
        let evidence = artifact_register(
            &mut database,
            "agent_1",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: Some("task_a".into()),
                agent_run_id: Some("run_continuation".into()),
                relative_path: "report.md".into(),
                content_type: None,
            },
        )
        .unwrap();
        assert_eq!(
            evidence.artifact.agent_run_id.as_deref(),
            Some("run_continuation"),
            "assertion continuation_registers_evidence_under_its_own_claim"
        );
        let candidate = candidate_record(
            &mut database,
            candidate_input_for(
                &mission_id,
                "task_a",
                "run_continuation",
                "command_submit",
                &continuation_claim,
            ),
        )
        .unwrap();
        assert_eq!(
            candidate.agent_run_id, "run_continuation",
            "assertion continuation_submits_the_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion continuation_delivery_advances_the_task"
        );
    }

    #[test]
    fn a_run_without_continuation_lineage_still_reads_claim_held() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM no continuation lineage");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let camp_id = mission_camp(&database, &mission_id);
        let conversation_id = conversation_for_agent(&database, &camp_id, "agent_1");
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_source",
            "failed",
            Some("2026-01-01T00:00:00Z"),
        );
        let source_claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_source", "command_source"),
        )
        .unwrap();

        let error = claim_acquire_reusing_own_lease(
            &mut database,
            claim_input(&mission_id, "task_a", "run_other", "command_other"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_HELD,
            "assertion an_unrelated_run_cannot_take_the_claim"
        );
        assert_eq!(
            released_at(&database, &source_claim.claim_id),
            None,
            "assertion a_refused_takeover_keeps_the_holder"
        );
    }

    #[test]
    fn a_running_claim_holder_is_not_inherited_by_its_continuation() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM running holder continuation");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let camp_id = mission_camp(&database, &mission_id);
        let conversation_id = conversation_for_agent(&database, &camp_id, "agent_1");
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_source",
            "running",
            None,
        );
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_continuation",
            "succeeded",
            Some("2026-01-01T00:00:00Z"),
        );
        let source_claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_source", "command_source"),
        )
        .unwrap();
        link_continuation_delivery(
            &database,
            &camp_id,
            "run_source",
            "run_continuation",
            "agent_1",
        );

        let error = claim_acquire_reusing_own_lease(
            &mut database,
            claim_input(
                &mission_id,
                "task_a",
                "run_continuation",
                "command_continuation",
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_HELD,
            "assertion a_non_terminal_holder_is_never_replaced"
        );
        assert_eq!(
            released_at(&database, &source_claim.claim_id),
            None,
            "assertion the_running_holders_claim_stays_open"
        );
    }

    #[test]
    fn continuation_inheritance_requires_the_same_agent_and_delivery_recipient() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM continuation agent scope");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let camp_id = mission_camp(&database, &mission_id);
        let source_conversation = conversation_for_agent(&database, &camp_id, "agent_1");
        let other_conversation = conversation_for_agent(&database, &camp_id, "agent_2");
        insert_continuation_run(
            &database,
            &camp_id,
            &source_conversation,
            "run_source",
            "failed",
            Some("2026-01-01T00:00:00Z"),
        );
        insert_continuation_run(
            &database,
            &camp_id,
            &other_conversation,
            "run_other_agent",
            "running",
            None,
        );
        let source_claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_source", "command_source"),
        )
        .unwrap();
        link_continuation_delivery(
            &database,
            &camp_id,
            "run_source",
            "run_other_agent",
            "agent_1",
        );
        let other_agent = claim_acquire_reusing_own_lease(
            &mut database,
            LoomClaimAcquireInput {
                claimant_agent_id: Some("agent_2".into()),
                ..claim_input(
                    &mission_id,
                    "task_a",
                    "run_other_agent",
                    "command_other_agent",
                )
            },
        )
        .unwrap_err();
        assert_eq!(
            command_code(&other_agent),
            LOOM_CLAIM_HELD,
            "assertion a_continuation_of_another_agent_cannot_inherit"
        );

        insert_continuation_run(
            &database,
            &camp_id,
            &source_conversation,
            "run_wrong_recipient",
            "running",
            None,
        );
        link_continuation_delivery(
            &database,
            &camp_id,
            "run_source",
            "run_wrong_recipient",
            "agent_2",
        );
        let recipient_mismatch = claim_acquire_reusing_own_lease(
            &mut database,
            claim_input(
                &mission_id,
                "task_a",
                "run_wrong_recipient",
                "command_wrong_recipient",
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&recipient_mismatch),
            LOOM_CLAIM_HELD,
            "assertion a_delivery_for_another_recipient_cannot_inherit"
        );
        assert_eq!(
            released_at(&database, &source_claim.claim_id),
            None,
            "assertion scoped_refusals_leave_the_original_claim_open"
        );
    }

    #[test]
    fn a_released_claim_is_not_revived_by_a_continuation() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM released continuation claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let camp_id = mission_camp(&database, &mission_id);
        let conversation_id = conversation_for_agent(&database, &camp_id, "agent_1");
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_source",
            "failed",
            Some("2026-01-01T00:00:00Z"),
        );
        insert_continuation_run(
            &database,
            &camp_id,
            &conversation_id,
            "run_continuation",
            "running",
            None,
        );
        let source_claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_source", "command_source"),
        )
        .unwrap();
        let released_at_value = "2026-01-02T00:00:00+00:00";
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET released_at=?1 WHERE claim_id=?2",
                params![released_at_value, &source_claim.claim_id],
            )
            .unwrap();
        link_continuation_delivery(
            &database,
            &camp_id,
            "run_source",
            "run_continuation",
            "agent_1",
        );

        let acquired = claim_acquire_reusing_own_lease(
            &mut database,
            claim_input(
                &mission_id,
                "task_a",
                "run_continuation",
                "command_continuation",
            ),
        )
        .unwrap();
        assert_ne!(
            acquired.claim_id, source_claim.claim_id,
            "assertion a_released_claim_is_never_returned_as_the_continuation_claim"
        );
        assert_eq!(
            released_at(&database, &source_claim.claim_id).as_deref(),
            Some(released_at_value),
            "assertion a_released_claim_keeps_its_conclusion"
        );
        assert_eq!(
            acquired.fence_generation,
            source_claim.fence_generation + 1,
            "assertion a_new_claim_after_release_still_advances_the_fence"
        );
    }

    #[test]
    fn replayed_command_id_returns_the_original_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim replay");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_b")).unwrap();

        let first = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let replay = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        assert_eq!(
            replay.claim_id, first.claim_id,
            "assertion replay_returns_the_original_claim_id"
        );
        assert!(replay.replayed, "assertion replay_reports_that_it_replayed");
        assert_eq!(
            replay.fence_generation, first.fence_generation,
            "assertion replay_does_not_advance_the_fence"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion replay_writes_no_second_claim"
        );

        let reused = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_b", "run_one", "command_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&reused),
            LOOM_CLAIM_COMMAND_REUSED,
            "assertion a_command_id_cannot_be_reused_for_another_task"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion reused_command_writes_no_claim"
        );
    }

    #[test]
    fn expired_lease_is_taken_over_with_a_higher_fence() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim takeover");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let first = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        expire_lease(&database, &first.claim_id);

        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_eq!(
            takeover.fence_generation, 2,
            "assertion takeover_advances_the_fence"
        );
        assert_ne!(
            takeover.claim_id, first.claim_id,
            "assertion takeover_binds_a_new_claim_row"
        );
        assert_eq!(
            takeover.agent_run_id, "run_two",
            "assertion takeover_binds_the_new_run"
        );
        let released: Option<String> = database
            .connection()
            .query_row(
                "SELECT released_at FROM loom_claim WHERE claim_id=?1",
                [&first.claim_id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            released.is_some(),
            "assertion takeover_releases_the_expired_claim"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion takeover_leaves_one_open_claim"
        );
        assert_eq!(
            claim_rows(&database),
            2,
            "assertion takeover_keeps_the_released_claim_as_history"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion takeover_keeps_the_task_ready"
        );
    }

    #[test]
    fn claim_heartbeat_extends_the_lease_of_the_run_that_holds_it() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim heartbeat");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let first_lease = claim_lease(&database, &claim.claim_id);
        assert_eq!(
            first_lease, claim.lease_expires_at,
            "assertion the claim receipt names the stored lease"
        );

        let renewed = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap();
        assert_eq!(
            renewed.claim_id, claim.claim_id,
            "assertion a heartbeat renews the very claim it names"
        );
        assert_eq!(
            renewed.task_id, "task_a",
            "assertion the Task comes from the claim row, not from the caller"
        );
        assert_eq!(
            renewed.agent_run_id, "run_one",
            "assertion the receipt echoes the holder's own Run"
        );
        assert_eq!(
            renewed.fence_generation, claim.fence_generation,
            "assertion a heartbeat never advances the fence"
        );
        assert_eq!(
            renewed.previous_lease_expires_at, first_lease,
            "assertion the receipt names the lease it replaced"
        );
        assert_eq!(
            renewed.lease_expires_at,
            lease_after_one_more_length(&first_lease),
            "assertion a heartbeat lengthens the lease by exactly one lease length"
        );
        assert!(
            renewed.lease_expires_at > first_lease,
            "assertion the renewed lease is later than the lease it replaced"
        );
        assert_eq!(
            renewed.extended_seconds, DEFAULT_CLAIM_LEASE_SECONDS,
            "assertion the receipt reports the one lease length it moved"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            renewed.lease_expires_at,
            "assertion the renewed lease is what the row now holds"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion a heartbeat writes no second claim row"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion a heartbeat leaves exactly one open claim"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion a heartbeat does not move the Task"
        );
        let projected = claims_list(&database, &mission_id)
            .unwrap()
            .claims
            .into_iter()
            .find(|row| row.claim_id == claim.claim_id)
            .unwrap();
        assert_eq!(
            projected.lease_expires_at, renewed.lease_expires_at,
            "assertion the claim projection shows the renewed lease"
        );
        assert!(
            !projected.expired,
            "assertion a renewed lease is still live in the projection"
        );

        // A second heartbeat extends the lease it finds, so a Run that keeps beating keeps moving
        // forward instead of falling back to a fixed wall-clock instant.
        let again = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap();
        assert_eq!(
            again.lease_expires_at,
            lease_after_one_more_length(&renewed.lease_expires_at),
            "assertion every heartbeat extends the lease it finds"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion a second heartbeat writes no second claim row"
        );
    }

    #[test]
    fn claim_heartbeat_never_revives_an_expired_lease() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim heartbeat expired");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        expire_lease(&database, &claim.claim_id);
        let expired_lease = claim_lease(&database, &claim.claim_id);

        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_EXPIRED,
            "assertion a lease that already ran out is not renewed by its own heartbeat"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            expired_lease,
            "assertion a refused heartbeat writes nothing"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion a refused heartbeat leaves the lease where it was"
        );
        assert_eq!(
            released_at(&database, &claim.claim_id),
            None,
            "assertion a refused heartbeat does not release the expired claim"
        );

        // The only way forward for the Task is a takeover, which releases this lease and advances
        // the fence; the old heartbeat can never walk that back.
        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_eq!(
            takeover.fence_generation, 2,
            "assertion a takeover after an expiry still advances the fence"
        );
        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_ABSENT,
            "assertion a heartbeat cannot renew the released lease of a takeover"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            expired_lease,
            "assertion a late heartbeat never revives a dead lease"
        );
    }

    #[test]
    fn claim_heartbeat_refuses_a_stale_fence_generation() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim heartbeat fence");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let first_lease = claim_lease(&database, &claim.claim_id);

        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation + 1,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_FENCE_STALE,
            "assertion a generation the claim never reached is a stale fence"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            first_lease,
            "assertion a stale fence renews nothing"
        );

        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(&mission_id, "run_one", &claim.claim_id, 0),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_INVALID_INPUT,
            "assertion generation zero is not a fence at all"
        );

        // Fence 2 exists, but it belongs to the takeover's claim: naming the new generation with
        // an older holder's identity is still a stale pair, not a renewal.
        expire_lease(&database, &claim.claim_id);
        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_eq!(
            takeover.fence_generation, 2,
            "assertion the takeover holds the newest generation"
        );
        let takeover_lease = claim_lease(&database, &takeover.claim_id);
        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(&mission_id, "run_two", &takeover.claim_id, 1),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_FENCE_STALE,
            "assertion the previous generation cannot renew the current claim"
        );
        assert_eq!(
            claim_lease(&database, &takeover.claim_id),
            takeover_lease,
            "assertion a refused stale pair leaves the current lease untouched"
        );
        claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_two",
                &takeover.claim_id,
                takeover.fence_generation,
            ),
        )
        .unwrap();
    }

    #[test]
    fn claim_heartbeat_refuses_another_runs_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim heartbeat foreign");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let first_lease = claim_lease(&database, &claim.claim_id);

        // Another Run knows the claim id and the generation, and still cannot renew it.
        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_two",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_AGENT_RUN_MISMATCH,
            "assertion a claim belongs to the Run that holds it"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            first_lease,
            "assertion a foreign heartbeat extends nothing"
        );

        // The refusal was about the Run, not about the lease: its own holder still renews it.
        let renewed = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap();
        assert_eq!(
            renewed.lease_expires_at,
            lease_after_one_more_length(&first_lease),
            "assertion the holder still renews the same lease"
        );
    }

    #[test]
    fn claim_heartbeat_refuses_a_released_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim heartbeat released");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let live_lease = claim_lease(&database, &claim.claim_id);
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET released_at='2026-11-18T00:00:00+00:00' WHERE claim_id=?1",
                [&claim.claim_id],
            )
            .unwrap();

        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_ABSENT,
            "assertion a released claim is no longer a claim to renew"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            live_lease,
            "assertion a released lease is never extended"
        );

        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(&mission_id, "run_one", "claim_missing", 1),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_ABSENT,
            "assertion an unknown claim id has nothing to renew"
        );

        // A claim of another Mission is not reachable through this Mission at all.
        let other_mission = create_mission(&mut database, "LOOM claim heartbeat other mission");
        let mut other_plan = plan_input(&other_mission);
        other_plan.tasks = vec![task("task_c", "Task C")];
        other_plan.dependencies = vec![];
        plan_import(&mut database, other_plan).unwrap();
        task_release(&mut database, release_input(&other_mission, "task_c")).unwrap();
        let other = claim_acquire(
            &mut database,
            claim_input(&other_mission, "task_c", "run_other", "command_other"),
        )
        .unwrap();
        let other_lease = claim_lease(&database, &other.claim_id);
        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_other",
                &other.claim_id,
                other.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_ABSENT,
            "assertion a heartbeat is scoped to its own Mission"
        );
        assert_eq!(
            claim_lease(&database, &other.claim_id),
            other_lease,
            "assertion a cross-Mission heartbeat extends nothing"
        );
        assert_eq!(
            claim_rows(&database),
            2,
            "assertion no refused heartbeat wrote a claim row"
        );
    }

    #[test]
    fn acquire_rejects_a_task_whose_dependency_is_unreleased() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim dependency");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_b")).unwrap();

        let error = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_b", "run_one", "command_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_DEPENDENCY_UNRELEASED,
            "assertion downstream_task_cannot_be_claimed_before_its_edge_releases"
        );
        assert_eq!(
            claim_rows(&database),
            0,
            "assertion blocked_acquire_writes_no_claim"
        );

        // The release rule reads the upstream Task state, not a caller assertion.
        database
            .connection()
            .execute(
                "UPDATE loom_task SET status='DONE' WHERE task_id='task_a'",
                [],
            )
            .unwrap();
        let acquired = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_b", "run_one", "command_one"),
        )
        .unwrap();
        assert_eq!(
            acquired.task_id, "task_b",
            "assertion released_edge_admits_the_downstream_claim"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion released_edge_writes_exactly_one_claim"
        );
    }

    #[test]
    fn acquire_rejects_a_task_that_was_never_released() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim not ready");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();

        let error = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_TASK_NOT_READY,
            "assertion draft_task_cannot_be_claimed"
        );
        let error = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_missing", "run_one", "command_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_TASK_NOT_FOUND,
            "assertion unknown_task_cannot_be_claimed"
        );
        let error = claim_acquire(
            &mut database,
            claim_input("mission_missing", "task_a", "run_one", "command_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_MISSION_NOT_FOUND,
            "assertion unknown_mission_cannot_be_claimed"
        );
        assert_eq!(
            claim_rows(&database),
            0,
            "assertion rejected_acquires_write_no_claims"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "DRAFT",
            "assertion rejected_acquires_leave_the_task_state_alone"
        );
    }

    #[test]
    fn failed_claim_insert_rolls_back_the_whole_takeover() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claim rollback");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let first = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        expire_lease(&database, &first.claim_id);
        database
            .connection()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_claim_insert BEFORE INSERT ON loom_claim
                 BEGIN SELECT RAISE(ABORT, 'loom claim insert rejected'); END;",
            )
            .unwrap();

        let error = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap_err();
        assert!(
            format!("{error:#}").contains("loom claim insert rejected"),
            "unexpected claim failure: {error:#}"
        );
        database
            .connection()
            .execute_batch("DROP TRIGGER reject_claim_insert")
            .unwrap();

        let released: Option<String> = database
            .connection()
            .query_row(
                "SELECT released_at FROM loom_claim WHERE claim_id=?1",
                [&first.claim_id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            released.is_none(),
            "assertion failed_insert_does_not_release_the_expired_claim"
        );
        assert_eq!(
            claim_rows(&database),
            1,
            "assertion failed_insert_leaves_no_orphan_claim"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion failed_insert_keeps_the_single_open_claim"
        );

        // The same command then commits as one unit once the fault is gone.
        let retried = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_eq!(
            retried.fence_generation, 2,
            "assertion retry_after_the_rolled_back_failure_advances_the_fence"
        );
        assert_eq!(
            claim_rows(&database),
            2,
            "assertion retry_writes_the_takeover_claim"
        );
    }

    /// Candidate input presenting an explicit fence pair; most tests use
    /// [`candidate_input_for`] instead of naming a claim by hand.
    fn candidate_input(
        mission_id: &str,
        task_id: &str,
        agent_run_id: &str,
        command_id: &str,
        claim_id: &str,
        fence_generation: i64,
    ) -> LoomCandidateRecordInput {
        LoomCandidateRecordInput {
            mission_id: mission_id.into(),
            task_id: task_id.into(),
            agent_run_id: agent_run_id.into(),
            claim_id: claim_id.into(),
            fence_generation,
            command_id: command_id.into(),
            content_hash: "sha256:candidate".into(),
            evidence_ids: vec![
                evidence_id("evidence_one", mission_id),
                evidence_id("evidence_two", mission_id),
            ],
            acceptance_criteria_version: "ac-v1".into(),
            previous_candidate_id: None,
        }
    }

    /// The same input, fenced to the claim the test actually holds.
    fn candidate_input_for(
        mission_id: &str,
        task_id: &str,
        agent_run_id: &str,
        command_id: &str,
        claim: &LoomClaimAcquireResult,
    ) -> LoomCandidateRecordInput {
        candidate_input(
            mission_id,
            task_id,
            agent_run_id,
            command_id,
            &claim.claim_id,
            claim.fence_generation,
        )
    }

    fn candidate_rows(database: &Database) -> i64 {
        database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_candidate", [], |row| row.get(0))
            .unwrap()
    }

    fn task_revision(database: &Database, task_id: &str) -> i64 {
        database
            .connection()
            .query_row(
                "SELECT revision FROM loom_task WHERE task_id=?1",
                [task_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// Since migration 224 an evidence id has to name a registered artifact, and a passing
    /// verification re-reads its bytes. Tests seed the two files the shared input helpers cite,
    /// so the gate is exercised instead of being bypassed.
    /// Artifact ids are global, so two Missions cannot share one: each Mission's evidence gets
    /// its own id and the shared inputs cite the same derivation.
    fn evidence_id(name: &str, mission_id: &str) -> String {
        format!("{name}@{mission_id}")
    }

    fn seed_evidence(database: &mut OwnedTestDatabase, mission_id: &str) {
        let workspace = mission_workspace(database.connection(), mission_id).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        for name in ["evidence_one", "evidence_two"] {
            let relative = format!("{name}.txt");
            let path = workspace.join(&relative);
            std::fs::write(&path, name).unwrap();
            let (sha256, size_bytes) = artifact_digest(&path).unwrap();
            database
                .connection()
                .execute(
                    "INSERT INTO loom_artifact(artifact_id,plan_id,task_id,agent_run_id,
                         relative_path,sha256,size_bytes,content_type,creator_id,created_at)
                     SELECT ?1, plan_id, NULL, NULL, ?2, ?3, ?4, NULL, 'local_user', ?5
                     FROM loom_plan WHERE mission_id=?6",
                    params![
                        evidence_id(name, mission_id),
                        &relative,
                        &sha256,
                        size_bytes,
                        chrono::Utc::now().to_rfc3339(),
                        mission_id
                    ],
                )
                .unwrap();
        }
    }

    /// A released, claimed task: the only state a delivery may be submitted from.
    fn held_task(
        database: &mut OwnedTestDatabase,
        mission_id: &str,
        task_id: &str,
        agent_run_id: &str,
        command_id: &str,
    ) -> LoomClaimAcquireResult {
        plan_import(database, plan_input(mission_id)).unwrap();
        seed_evidence(database, mission_id);
        task_release(database, release_input(mission_id, task_id)).unwrap();
        claim_acquire(
            database,
            claim_input(mission_id, task_id, agent_run_id, command_id),
        )
        .unwrap()
    }

    #[test]
    fn candidate_record_submits_a_held_task_and_advances_it_to_in_review() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate submit");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        seed_evidence(&mut database, &mission_id);
        let plan_id: String = database
            .connection()
            .query_row(
                "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
                [&mission_id],
                |row| row.get(0),
            )
            .unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();

        let recorded = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();
        assert_eq!(
            recorded.mission_id, mission_id,
            "assertion candidate_result_echoes_mission_id"
        );
        assert_eq!(
            recorded.plan_id, plan_id,
            "assertion candidate_result_names_the_plan"
        );
        assert_eq!(
            recorded.agent_run_id, "run_one",
            "assertion candidate_result_keeps_the_fenced_run"
        );
        assert_eq!(
            recorded.content_hash, "sha256:candidate",
            "assertion candidate_result_echoes_content_hash"
        );
        assert_eq!(
            recorded.evidence_ids,
            vec![
                evidence_id("evidence_one", &mission_id),
                evidence_id("evidence_two", &mission_id),
            ],
            "assertion candidate_result_keeps_evidence_order"
        );
        assert_eq!(
            recorded.verification_status,
            LoomVerificationStatus::Unverified,
            "assertion submitted_candidate_is_unverified"
        );
        assert_eq!(
            recorded.acceptance_status,
            LoomAcceptanceStatus::Pending,
            "assertion submitted_candidate_is_pending_acceptance"
        );
        assert!(
            !recorded.replayed,
            "assertion first_submission_is_not_a_replay"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion submission_advances_the_task_to_in_review"
        );
        assert_eq!(
            task_revision(&database, "task_a"),
            3,
            "assertion submission_bumps_the_task_revision"
        );
        assert_eq!(
            candidate_rows(&database),
            1,
            "assertion submission_writes_exactly_one_candidate"
        );
        let stored: (String, String, String) = database
            .connection()
            .query_row(
                "SELECT evidence_ids_json, verification_status, acceptance_status
                 FROM loom_candidate WHERE candidate_id=?1",
                [&recorded.candidate_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            stored,
            (
                serde_json::to_string(&vec![
                    evidence_id("evidence_one", &mission_id),
                    evidence_id("evidence_two", &mission_id),
                ])
                .unwrap(),
                "UNVERIFIED".to_string(),
                "PENDING".to_string()
            ),
            "assertion candidate_row_stores_evidence_as_a_json_array_and_both_verdicts"
        );
        assert_eq!(
            task_status(&database, "task_b"),
            "DRAFT",
            "assertion submission_leaves_the_other_task_alone"
        );
    }

    #[test]
    fn candidate_record_is_rejected_once_the_lease_expired() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate lease loss");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        expire_lease(&database, &claim.claim_id);

        let error = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_EXPIRED,
            "assertion an_expired_lease_cannot_submit_a_candidate"
        );
        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion rejected_submission_writes_no_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion rejected_submission_keeps_the_task_ready"
        );
        assert_eq!(
            task_revision(&database, "task_a"),
            2,
            "assertion rejected_submission_does_not_bump_the_task_revision"
        );
    }

    #[test]
    fn candidate_record_is_rejected_when_another_run_holds_the_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate fence");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        let error = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_two", "command_two", &claim),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_AGENT_RUN_MISMATCH,
            "assertion a_run_that_does_not_hold_the_claim_cannot_submit"
        );
        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion fenced_out_submission_writes_no_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion fenced_out_submission_keeps_the_task_ready"
        );
    }

    #[test]
    fn candidate_record_is_rejected_without_an_unreleased_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate no claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        seed_evidence(&mut database, &mission_id);
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        let unclaimed = candidate_record(
            &mut database,
            candidate_input(
                &mission_id,
                "task_a",
                "run_one",
                "command_two",
                "claim_none",
                1,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&unclaimed),
            LOOM_CLAIM_ABSENT,
            "assertion an_unclaimed_task_cannot_submit"
        );

        // A claim that was already given up is not a licence either: only an unreleased
        // lease with a live expiry may submit.
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET released_at='2000-01-01T00:00:00+00:00' WHERE claim_id=?1",
                [&claim.claim_id],
            )
            .unwrap();
        let released = candidate_record(
            &mut database,
            candidate_input(
                &mission_id,
                "task_a",
                "run_one",
                "command_two",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&released),
            LOOM_CLAIM_ABSENT,
            "assertion a_released_claim_cannot_submit"
        );
        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion claimless_submissions_write_no_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion claimless_submissions_keep_the_task_ready"
        );
    }

    #[test]
    fn candidate_record_is_rejected_when_the_criteria_version_differs() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate criteria");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        let mut input =
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim);
        input.acceptance_criteria_version = "ac-v2".into();
        let error = candidate_record(&mut database, input).unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_ACCEPTANCE_CRITERIA_VERSION_MISMATCH,
            "assertion a_candidate_must_name_the_plans_criteria_version"
        );
        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion version_mismatch_writes_no_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion version_mismatch_keeps_the_task_ready"
        );
    }

    #[test]
    fn candidate_record_rejects_a_previous_candidate_of_another_task() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate chain");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        let first = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();

        // The previous-candidate check fires before the claim fence, so this submission
        // names no real claim: the chain is what is under test here.
        let mut input = candidate_input(
            &mission_id,
            "task_b",
            "run_two",
            "command_three",
            "claim_none",
            1,
        );
        input.previous_candidate_id = Some(first.candidate_id.clone());
        let error = candidate_record(&mut database, input).unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CANDIDATE_PREVIOUS_INVALID,
            "assertion a_previous_candidate_must_belong_to_the_same_task"
        );
        assert_eq!(
            candidate_rows(&database),
            1,
            "assertion rejected_chain_writes_no_candidate"
        );
    }

    #[test]
    fn replayed_candidate_command_returns_the_original_candidate() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate replay");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        let first = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();
        let replay = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();
        assert_eq!(
            replay.candidate_id, first.candidate_id,
            "assertion replay_returns_the_original_candidate_id"
        );
        assert!(replay.replayed, "assertion replay_reports_that_it_replayed");
        assert_eq!(
            replay.content_hash, first.content_hash,
            "assertion replay_does_not_rewrite_the_delivered_content"
        );
        assert_eq!(
            candidate_rows(&database),
            1,
            "assertion replay_writes_no_second_candidate"
        );
        assert_eq!(
            task_revision(&database, "task_a"),
            3,
            "assertion replay_does_not_bump_the_task_revision"
        );

        let reused = candidate_record(
            &mut database,
            candidate_input(
                &mission_id,
                "task_b",
                "run_one",
                "command_two",
                "claim_none",
                1,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&reused),
            LOOM_CANDIDATE_COMMAND_REUSED,
            "assertion a_candidate_command_id_cannot_be_reused_for_another_task"
        );

        // The task is already IN_REVIEW, so a fresh command cannot submit a second delivery.
        let twice = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_three", &claim),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&twice),
            LOOM_TASK_NOT_READY,
            "assertion a_task_in_review_cannot_take_a_second_delivery"
        );
        assert_eq!(
            candidate_rows(&database),
            1,
            "assertion the_second_delivery_is_refused"
        );
    }

    #[test]
    fn failed_task_transition_rolls_back_the_candidate() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate rollback");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        database
            .connection()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_task_update BEFORE UPDATE ON loom_task
                 BEGIN SELECT RAISE(ABORT, 'loom task update rejected'); END;",
            )
            .unwrap();

        let error = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap_err();
        assert!(
            format!("{error:#}").contains("loom task update rejected"),
            "unexpected candidate failure: {error:#}"
        );
        database
            .connection()
            .execute_batch("DROP TRIGGER reject_task_update")
            .unwrap();

        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion failed_transition_leaves_no_orphan_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion failed_transition_keeps_the_task_ready"
        );

        // The same command commits as one unit once the fault is gone.
        let retried = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion retry_after_the_rolled_back_failure_submits"
        );
        assert_eq!(
            candidate_rows(&database),
            1,
            "assertion retry_writes_one_candidate"
        );
        assert!(!retried.replayed, "assertion retry_is_a_fresh_submission");
    }

    #[test]
    fn recorded_candidate_content_cannot_be_rewritten() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate immutable");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        let recorded = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();

        let tampered = database.connection().execute(
            "UPDATE loom_candidate SET content_hash='sha256:tampered' WHERE candidate_id=?1",
            [&recorded.candidate_id],
        );
        assert!(
            tampered.is_err(),
            "assertion a_recorded_candidate_content_is_immutable"
        );
        let stored: String = database
            .connection()
            .query_row(
                "SELECT content_hash FROM loom_candidate WHERE candidate_id=?1",
                [&recorded.candidate_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            stored, "sha256:candidate",
            "assertion the_immutable_guard_keeps_the_original_content_hash"
        );

        // Only the delivered content is frozen; the two verdict axes stay writable for the
        // Review slice that owns them.
        database
            .connection()
            .execute(
                "UPDATE loom_candidate SET acceptance_status='ACCEPTED' WHERE candidate_id=?1",
                [&recorded.candidate_id],
            )
            .unwrap();
        let replay = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap();
        assert!(replay.replayed, "assertion replay_reports_that_it_replayed");
        assert_eq!(
            replay.acceptance_status,
            LoomAcceptanceStatus::Accepted,
            "assertion replay_reads_the_stored_verdict_instead_of_rewriting_it"
        );
    }

    #[test]
    fn candidate_record_rejects_a_submission_from_a_superseded_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate stale fence");
        let stale = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        // The same agentRun takes the Task over with a new commandId once the lease lapsed:
        // the old claim is released, a new claim is written and the fence generation advances,
        // so `agentRunId` alone no longer identifies the live lease.
        expire_lease(&database, &stale.claim_id);
        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_two"),
        )
        .unwrap();
        assert_ne!(
            takeover.claim_id, stale.claim_id,
            "assertion the_takeover_writes_a_new_claim"
        );
        assert_eq!(
            takeover.fence_generation,
            stale.fence_generation + 1,
            "assertion the_takeover_advances_the_fence_generation"
        );

        // A delayed submission that still presents the superseded claim is refused even
        // though its agentRunId is unchanged.
        let superseded = candidate_record(
            &mut database,
            candidate_input(
                &mission_id,
                "task_a",
                "run_one",
                "command_three",
                &stale.claim_id,
                stale.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&superseded),
            LOOM_CLAIM_FENCE_STALE,
            "assertion a_submission_from_a_superseded_claim_is_refused"
        );

        // The claim identity alone is not enough either: a stale generation under the live
        // claim id is the same delayed lease and is refused the same way.
        let stale_generation = candidate_record(
            &mut database,
            candidate_input(
                &mission_id,
                "task_a",
                "run_one",
                "command_three",
                &takeover.claim_id,
                stale.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&stale_generation),
            LOOM_CLAIM_FENCE_STALE,
            "assertion a_submission_carrying_a_stale_fence_generation_is_refused"
        );

        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion a_stale_fence_submission_writes_no_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion a_stale_fence_submission_keeps_the_task_ready"
        );
        assert_eq!(
            task_revision(&database, "task_a"),
            2,
            "assertion a_stale_fence_submission_does_not_bump_the_task_revision"
        );

        // The takeover's own submission still lands, so only the stale pair was refused.
        let current = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_four", &takeover),
        )
        .unwrap();
        assert!(
            !current.replayed,
            "assertion the_live_claim_submits_a_fresh_candidate"
        );
        assert_eq!(
            candidate_rows(&database),
            1,
            "assertion the_live_claim_writes_exactly_one_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion the_live_claim_advances_the_task_to_in_review"
        );
    }

    #[test]
    fn candidate_record_judges_the_lease_against_the_time_inside_the_transaction() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate clock");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        // The lease is still live when the command starts and lapses while the command waits
        // for the write lock, so a clock read before the lock would still see it as live and
        // let the submission through. Only a post-lock clock sees it as expired.
        let short_lease = chrono::Utc::now() + chrono::Duration::milliseconds(300);
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET lease_expires_at=?1 WHERE claim_id=?2",
                params![short_lease.to_rfc3339(), &claim.claim_id],
            )
            .unwrap();
        database
            .connection()
            .busy_timeout(std::time::Duration::from_secs(10))
            .unwrap();

        // A second connection holds the write lock until after that lease lapsed, so the
        // submission genuinely waits for it instead of being fenced by an aged row.
        let (locked, waiting) = std::sync::mpsc::channel();
        let database_path = database.path().to_path_buf();
        let holder = std::thread::spawn(move || {
            let connection = rusqlite::Connection::open(&database_path).unwrap();
            connection.execute_batch("BEGIN IMMEDIATE").unwrap();
            locked.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(700));
            connection.execute_batch("COMMIT").unwrap();
        });
        waiting.recv().unwrap();

        let error = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap_err();
        holder.join().unwrap();

        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_EXPIRED,
            "assertion a_lease_that_lapses_while_waiting_for_the_lock_is_expired"
        );
        assert_eq!(
            candidate_rows(&database),
            0,
            "assertion a_lease_lost_while_waiting_writes_no_candidate"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion a_lease_lost_while_waiting_keeps_the_task_ready"
        );
    }

    /// One per-criterion verdict: the criterion it answers plus the evidence the Owner cited.
    fn criterion_result(criterion_id: &str, satisfied: bool) -> LoomAcceptanceCriterionResult {
        LoomAcceptanceCriterionResult {
            criterion_id: criterion_id.into(),
            satisfied,
            evidence_ids: vec!["evidence_one".into()],
            note: None,
        }
    }

    /// Review input pinned to the plan's `ac-v1` snapshot and the local user as reviewer.
    fn review_input(
        mission_id: &str,
        task_id: &str,
        candidate_id: &str,
        command_id: &str,
        verdict: LoomReviewVerdict,
        reason: &str,
        criteria_results: Vec<LoomAcceptanceCriterionResult>,
    ) -> LoomReviewRecordInput {
        LoomReviewRecordInput {
            mission_id: mission_id.into(),
            task_id: task_id.into(),
            candidate_id: candidate_id.into(),
            command_id: command_id.into(),
            acceptance_criteria_version: "ac-v1".into(),
            verdict,
            reason: reason.into(),
            criteria_results,
            reviewer_id: "local_user".into(),
        }
    }

    /// A task already delivered: import → release → claim → candidate, so a Review has
    /// something real to judge. The plan comes in as an argument because a review test may
    /// need a non-default dependency condition.
    fn submitted_candidate(
        database: &mut OwnedTestDatabase,
        plan: LoomPlanImportInput,
        task_id: &str,
    ) -> LoomCandidateRecordResult {
        let mission_id = plan.mission_id.clone();
        plan_import(database, plan).unwrap();
        seed_evidence(database, &mission_id);
        task_release(database, release_input(&mission_id, task_id)).unwrap();
        let claim = claim_acquire(
            database,
            claim_input(&mission_id, task_id, "run_one", "command_one"),
        )
        .unwrap();
        candidate_record(
            database,
            candidate_input_for(&mission_id, task_id, "run_one", "command_two", &claim),
        )
        .unwrap()
    }

    #[test]
    fn accepted_review_moves_the_task_to_done_and_frees_the_downstream() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review accept");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion a_review_starts_from_a_delivered_task"
        );

        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "both criteria hold",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert_eq!(
            reviewed.task_status,
            LoomTaskStatus::Done,
            "assertion an_accepted_review_moves_the_task_to_done"
        );
        assert_eq!(
            reviewed.candidate_acceptance_status,
            LoomAcceptanceStatus::Accepted,
            "assertion an_accepted_review_marks_the_candidate_accepted"
        );
        assert_eq!(
            reviewed.released_dependency_ids.len(),
            1,
            "assertion an_accepted_review_releases_the_one_downstream_edge"
        );
        assert!(
            !reviewed.replayed,
            "assertion the_first_verdict_is_not_a_replay"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "DONE",
            "assertion the_accepted_task_reads_back_done"
        );

        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        assert_eq!(
            dependencies.len(),
            1,
            "assertion the_plan_still_holds_its_one_edge"
        );
        let resolution = dependencies[0]
            .resolution
            .as_ref()
            .expect("an accepted review must freeze the release trace");
        // A TASK_DONE edge is released by the completion itself: the trace records when and
        // at which upstream revision, but names no candidate or review.
        assert_eq!(
            resolution.review_id, None,
            "assertion a_task_done_edge_names_no_review"
        );
        assert_eq!(
            resolution.candidate_id, None,
            "assertion a_task_done_edge_names_no_candidate"
        );
        assert!(
            resolution.upstream_task_revision >= 2,
            "assertion a_task_done_edge_records_the_completing_revision"
        );
    }

    #[test]
    fn accepted_review_over_an_artifact_edge_freezes_the_candidate_and_review() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review artifact edge");
        let mut artifact_edge = edge("task_a", "task_b");
        artifact_edge.condition = Some(LoomDependencyCondition::ArtifactAccepted);
        let mut artifact_plan = plan_input(&mission_id);
        artifact_plan.dependencies = vec![artifact_edge];
        let candidate = submitted_candidate(&mut database, artifact_plan, "task_a");
        // The contract releases an artifact edge only for a verified candidate; the verdict
        // alone is not enough, so the verification axis is set before the review runs.
        database
            .connection()
            .execute(
                "UPDATE loom_candidate SET verification_status='VERIFIED' WHERE candidate_id=?1",
                [&candidate.candidate_id],
            )
            .unwrap();

        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "the artifact satisfies both criteria",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert_eq!(
            reviewed.released_dependency_ids.len(),
            1,
            "assertion an_accepted_artifact_edge_is_released_by_the_verdict"
        );

        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        assert_eq!(
            dependencies[0].condition,
            LoomDependencyCondition::ArtifactAccepted,
            "assertion the_edge_keeps_its_artifact_condition"
        );
        let resolution = dependencies[0]
            .resolution
            .as_ref()
            .expect("an accepted artifact edge must freeze its release trace");
        assert_eq!(
            resolution.candidate_id,
            Some(candidate.candidate_id.clone()),
            "assertion an_artifact_edge_freezes_the_accepted_candidate"
        );
        assert_eq!(
            resolution.review_id,
            Some(reviewed.review.review_id.clone()),
            "assertion an_artifact_edge_freezes_the_accepting_review"
        );
        assert!(
            resolution.upstream_task_revision >= 2,
            "assertion the_frozen_trace_records_the_accepting_task_revision"
        );
    }

    #[test]
    fn an_unverified_candidate_does_not_release_an_artifact_edge() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review unverified edge");
        let mut artifact_edge = edge("task_a", "task_b");
        artifact_edge.condition = Some(LoomDependencyCondition::ArtifactAccepted);
        let mut artifact_plan = plan_input(&mission_id);
        artifact_plan.dependencies = vec![artifact_edge];
        let candidate = submitted_candidate(&mut database, artifact_plan, "task_a");

        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "the owner accepted the delivery",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert!(
            reviewed.released_dependency_ids.is_empty(),
            "assertion an_unverified_candidate_releases_no_artifact_edge"
        );
        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        assert!(
            dependencies[0].resolution.is_none(),
            "assertion the_unreleased_artifact_edge_keeps_no_trace"
        );
    }

    #[test]
    fn accepted_review_must_answer_every_criterion() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review incomplete");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let error = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "only the first criterion was checked",
                vec![criterion_result("criterion_one", true)],
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_REVIEW_CRITERIA_INCOMPLETE,
            "assertion an_accepted_review_must_answer_every_criterion"
        );
        assert_eq!(
            reviews_list(&database, &mission_id).unwrap().len(),
            0,
            "assertion an_incomplete_acceptance_writes_no_review"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion an_incomplete_acceptance_keeps_the_task_in_review"
        );
    }

    #[test]
    fn accepted_review_must_satisfy_every_criterion() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review unsatisfied");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let error = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "the second criterion is answered but unmet",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", false),
                ],
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_REVIEW_CRITERIA_INCOMPLETE,
            "assertion an_accepted_review_must_satisfy_every_criterion"
        );
        assert_eq!(
            reviews_list(&database, &mission_id).unwrap().len(),
            0,
            "assertion an_unsatisfied_acceptance_writes_no_review"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "IN_REVIEW",
            "assertion an_unsatisfied_acceptance_keeps_the_task_in_review"
        );
    }

    #[test]
    fn a_candidate_can_only_carry_one_review() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review once");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let rejected = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Rejected,
                "the second criterion is unmet",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", false),
                ],
            ),
        )
        .unwrap();
        assert_eq!(
            rejected.review.verdict,
            LoomReviewVerdict::Rejected,
            "assertion the_first_verdict_on_the_candidate_is_recorded"
        );

        // A second verdict on the same Candidate is refused for that reason, not for the
        // task state: the candidate already carries a review.
        let error = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_four",
                LoomReviewVerdict::Accepted,
                "accepting the same candidate again",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_REVIEW_EXISTS,
            "assertion a_candidate_cannot_carry_a_second_review"
        );
        assert_eq!(
            reviews_list(&database, &mission_id).unwrap().len(),
            1,
            "assertion the_refused_second_verdict_writes_no_review"
        );
    }

    #[test]
    fn rejected_review_returns_the_task_to_ready_and_releases_nothing() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review reject");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Rejected,
                "the delivery proves nothing about criterion two",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", false),
                ],
            ),
        )
        .unwrap();
        assert_eq!(
            reviewed.task_status,
            LoomTaskStatus::Ready,
            "assertion a_rejected_review_sends_the_task_back_to_ready"
        );
        assert_eq!(
            reviewed.candidate_acceptance_status,
            LoomAcceptanceStatus::Rejected,
            "assertion a_rejected_review_marks_the_candidate_rejected"
        );
        assert!(
            reviewed.released_dependency_ids.is_empty(),
            "assertion a_rejected_review_releases_no_dependency"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion the_rejected_task_reads_back_ready"
        );

        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        assert_eq!(
            dependencies.len(),
            1,
            "assertion the_plan_still_holds_its_one_edge"
        );
        assert_eq!(
            dependencies[0].resolution, None,
            "assertion a_rejected_review_leaves_the_edge_unresolved"
        );
    }

    #[test]
    fn replayed_review_command_returns_the_recorded_verdict() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review replay");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let first = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "both criteria hold",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        let replay = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "both criteria hold",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert!(
            replay.replayed,
            "assertion the_second_submission_of_one_command_reports_a_replay"
        );
        assert_eq!(
            replay.review.review_id, first.review.review_id,
            "assertion a_replay_returns_the_recorded_review_id"
        );
        assert_eq!(
            replay.review.verdict, first.review.verdict,
            "assertion a_replay_returns_the_recorded_verdict"
        );
        assert!(
            replay.released_dependency_ids.is_empty(),
            "assertion a_replay_releases_nothing_a_second_time"
        );
        assert_eq!(
            reviews_list(&database, &mission_id).unwrap().len(),
            1,
            "assertion a_replay_writes_no_second_review"
        );
    }

    #[test]
    fn recorded_review_cannot_be_rewritten() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review immutable");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "both criteria hold",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        let review_id = reviewed.review.review_id.clone();

        let tampered = database.connection().execute(
            "UPDATE loom_review SET verdict='REJECTED' WHERE review_id=?1",
            [&review_id],
        );
        assert!(
            tampered.is_err(),
            "assertion a_recorded_review_verdict_cannot_be_rewritten"
        );
        let message = format!("{}", tampered.unwrap_err());
        assert!(
            message.contains("immutable"),
            "assertion the_review_immutable_guard_explains_itself: {message}"
        );

        let stored = reviews_list(&database, &mission_id).unwrap();
        assert_eq!(
            stored.len(),
            1,
            "assertion the_refused_rewrite_leaves_one_review"
        );
        assert_eq!(
            stored[0].verdict,
            LoomReviewVerdict::Accepted,
            "assertion the_immutable_guard_keeps_the_recorded_verdict"
        );
    }

    /// Verification input presenting a replayable check: the method and the executor are
    /// fixed facts, so each test only names what it is actually asserting.
    fn verification_input(
        mission_id: &str,
        task_id: &str,
        candidate_id: &str,
        command_id: &str,
        result: LoomVerificationResult,
    ) -> LoomVerificationRecordInput {
        LoomVerificationRecordInput {
            mission_id: mission_id.into(),
            task_id: task_id.into(),
            candidate_id: candidate_id.into(),
            command_id: command_id.into(),
            method: "replay the delivery".into(),
            executor_id: "agent_1".into(),
            result,
            evidence_ids: vec![
                evidence_id("evidence_one", mission_id),
                evidence_id("evidence_two", mission_id),
            ],
        }
    }

    #[test]
    fn accepted_review_then_passed_verification_releases_the_artifact_edge() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification after review");
        let mut artifact_edge = edge("task_a", "task_b");
        artifact_edge.condition = Some(LoomDependencyCondition::ArtifactAccepted);
        let mut artifact_plan = plan_input(&mission_id);
        artifact_plan.dependencies = vec![artifact_edge];
        let candidate = submitted_candidate(&mut database, artifact_plan, "task_a");

        // The verdict lands first: on its own it must leave the artifact edge frozen-free.
        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "the artifact satisfies both criteria",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert!(
            reviewed.released_dependency_ids.is_empty(),
            "assertion an_accepted_review_without_a_verification_releases_no_artifact_edge"
        );
        assert_eq!(
            reviewed.task_status,
            LoomTaskStatus::Done,
            "assertion the_accepted_task_is_done_before_the_verification_lands"
        );

        // The verification lands second, so it is the one that releases the edge.
        let verified = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_four",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        assert_eq!(
            verified.released_dependency_ids.len(),
            1,
            "assertion a_passed_verification_releases_the_already_accepted_artifact_edge"
        );
        assert_eq!(
            verified.candidate_verification_status,
            LoomVerificationStatus::Verified,
            "assertion a_passed_verification_marks_the_candidate_verified"
        );
        assert!(
            !verified.replayed,
            "assertion the_first_verification_is_not_a_replay"
        );

        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        assert_eq!(
            dependencies.len(),
            1,
            "assertion the_plan_still_holds_its_one_edge"
        );
        let resolution = dependencies[0]
            .resolution
            .as_ref()
            .expect("a released artifact edge must freeze its release trace");
        assert_eq!(
            resolution.candidate_id,
            Some(candidate.candidate_id.clone()),
            "assertion the_frozen_trace_names_the_verified_candidate"
        );
        assert_eq!(
            resolution.review_id,
            Some(reviewed.review.review_id.clone()),
            "assertion the_frozen_trace_names_the_accepting_review"
        );
    }

    #[test]
    fn passed_verification_then_accepted_review_releases_the_artifact_edge() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review after verification");
        let mut artifact_edge = edge("task_a", "task_b");
        artifact_edge.condition = Some(LoomDependencyCondition::ArtifactAccepted);
        let mut artifact_plan = plan_input(&mission_id);
        artifact_plan.dependencies = vec![artifact_edge];
        let candidate = submitted_candidate(&mut database, artifact_plan, "task_a");

        // The check lands first: verification alone must not release anything.
        let verified = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_four",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        assert!(
            verified.released_dependency_ids.is_empty(),
            "assertion a_passed_verification_without_an_acceptance_releases_no_artifact_edge"
        );
        assert_eq!(
            verified.candidate_verification_status,
            LoomVerificationStatus::Verified,
            "assertion the_candidate_is_verified_before_the_verdict_lands"
        );
        assert!(
            dependencies_list(&database, &mission_id).unwrap()[0]
                .resolution
                .is_none(),
            "assertion the_unreleased_artifact_edge_keeps_no_trace"
        );

        // The verdict lands second, so it is the one that releases the edge.
        let reviewed = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "the verified artifact satisfies both criteria",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert_eq!(
            reviewed.released_dependency_ids.len(),
            1,
            "assertion an_accepted_review_releases_the_already_verified_artifact_edge"
        );
        assert_eq!(
            reviewed.task_status,
            LoomTaskStatus::Done,
            "assertion the_accepting_verdict_moves_the_task_to_done"
        );

        let dependencies = dependencies_list(&database, &mission_id).unwrap();
        let resolution = dependencies[0]
            .resolution
            .as_ref()
            .expect("a released artifact edge must freeze its release trace");
        assert_eq!(
            resolution.candidate_id,
            Some(candidate.candidate_id.clone()),
            "assertion the_frozen_trace_names_the_verified_candidate"
        );
        assert_eq!(
            resolution.review_id,
            Some(reviewed.review.review_id.clone()),
            "assertion the_frozen_trace_names_the_accepting_review"
        );
    }

    #[test]
    fn a_failed_verification_marks_the_candidate_failed_and_releases_nothing() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification failed");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let verified = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomVerificationResult::Failed,
            ),
        )
        .unwrap();
        assert_eq!(
            verified.candidate_verification_status,
            LoomVerificationStatus::Failed,
            "assertion a_failed_verification_marks_the_candidate_failed"
        );
        assert_eq!(
            verified.verification.result,
            LoomVerificationResult::Failed,
            "assertion the_recorded_check_carries_the_failed_result"
        );
        assert!(
            verified.released_dependency_ids.is_empty(),
            "assertion a_failed_verification_releases_no_dependency"
        );

        let candidates = candidates_list(&database, &mission_id).unwrap();
        let stored = candidates
            .iter()
            .find(|stored| stored.candidate_id == candidate.candidate_id)
            .expect("the failed candidate must stay readable");
        assert_eq!(
            stored.verification_status,
            LoomVerificationStatus::Failed,
            "assertion the_failed_verification_status_reads_back_from_the_candidate"
        );
        assert_eq!(
            dependencies_list(&database, &mission_id).unwrap()[0].resolution,
            None,
            "assertion the_failed_verification_leaves_the_edge_unresolved"
        );
    }

    #[test]
    fn a_candidate_can_only_carry_one_verification() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification once");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let verified = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        assert_eq!(
            verified.candidate_verification_status,
            LoomVerificationStatus::Verified,
            "assertion the_first_check_on_the_candidate_is_recorded"
        );

        // A second check of the same Candidate is refused for that reason, whatever its
        // result and whatever command id it arrives under.
        let error = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_four",
                LoomVerificationResult::Failed,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_VERIFICATION_EXISTS,
            "assertion a_candidate_cannot_carry_a_second_verification"
        );
        assert_eq!(
            verifications_list(&database, &mission_id).unwrap().len(),
            1,
            "assertion the_refused_second_check_writes_no_verification"
        );
    }

    #[test]
    fn replayed_verification_command_returns_the_recorded_check() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification replay");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        let first = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        let replay = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        assert!(
            replay.replayed,
            "assertion the_second_submission_of_one_command_reports_a_replay"
        );
        assert_eq!(
            replay.verification.verification_id, first.verification.verification_id,
            "assertion a_replay_returns_the_recorded_verification_id"
        );
        assert_eq!(
            replay.verification.result, first.verification.result,
            "assertion a_replay_returns_the_recorded_result"
        );
        assert!(
            replay.released_dependency_ids.is_empty(),
            "assertion a_replay_releases_nothing_a_second_time"
        );
        assert_eq!(
            verifications_list(&database, &mission_id).unwrap().len(),
            1,
            "assertion a_replay_writes_no_second_verification"
        );
    }

    #[test]
    fn recorded_verification_cannot_be_rewritten() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification immutable");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let verified = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        let verification_id = verified.verification.verification_id.clone();

        let tampered = database.connection().execute(
            "UPDATE loom_verification SET result='FAILED' WHERE verification_id=?1",
            [&verification_id],
        );
        assert!(
            tampered.is_err(),
            "assertion a_recorded_verification_result_cannot_be_rewritten"
        );
        let message = format!("{}", tampered.unwrap_err());
        assert!(
            message.contains("immutable"),
            "assertion the_verification_immutable_guard_explains_itself: {message}"
        );

        let stored = verifications_list(&database, &mission_id).unwrap();
        assert_eq!(
            stored.len(),
            1,
            "assertion the_refused_rewrite_leaves_one_verification"
        );
        assert_eq!(
            stored[0].result,
            LoomVerificationResult::Passed,
            "assertion the_immutable_guard_keeps_the_recorded_result"
        );
    }

    // ---------- P4-fix tests ----------

    /// P1: An accepted review on a plan with no acceptance criteria must be rejected.
    /// The TS evaluator returns false for empty criteria (loom.ts:400); the Rust side must
    /// agree, or the storage would say "released" while the wire says "blocked".
    #[test]
    fn accepted_review_with_empty_criteria_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM empty criteria rejection");
        // Import a plan with no acceptance criteria.
        let empty_plan = LoomPlanImportInput {
            mission_id: mission_id.clone(),
            goal: "empty criteria edge case".into(),
            acceptance_criteria_version: "ac-v1".into(),
            criteria: vec![],
            tasks: vec![task("task_a", "Task A"), task("task_b", "Task B")],
            dependencies: vec![edge("task_a", "task_b")],
        };
        let candidate = submitted_candidate(&mut database, empty_plan, "task_a");
        // Attempt to accept with no criteria results — should fail because the plan is empty.
        let result = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Accepted,
                "vacuously true — should be blocked",
                vec![],
            ),
        );
        assert!(
            result.is_err(),
            "assertion empty_criteria_acceptance_must_be_rejected"
        );
        let error_text = format!("{}", result.unwrap_err());
        assert!(
            error_text.contains("LOOM_ACCEPTANCE_CRITERIA_EMPTY"),
            "assertion empty_criteria_returns_the_correct_code: {error_text}"
        );
    }

    /// P1 companion: rejecting a plan with empty criteria is allowed (rejection does not
    /// claim all criteria are satisfied).
    #[test]
    fn rejected_review_with_empty_criteria_is_allowed() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM empty criteria rejection allowed");
        let empty_plan = LoomPlanImportInput {
            mission_id: mission_id.clone(),
            goal: "empty criteria for rejection".into(),
            acceptance_criteria_version: "ac-v1".into(),
            criteria: vec![],
            tasks: vec![task("task_a", "Task A"), task("task_b", "Task B")],
            dependencies: vec![edge("task_a", "task_b")],
        };
        let candidate = submitted_candidate(&mut database, empty_plan, "task_a");
        let result = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_three",
                LoomReviewVerdict::Rejected,
                "cannot accept without criteria, sending back",
                vec![],
            ),
        );
        assert!(
            result.is_ok(),
            "assertion a_rejection_does_not_require_nonempty_criteria: {:?}",
            result.unwrap_err()
        );
    }

    /// P2: Replay of review_record with a different candidate must return REPLAY_CONFLICT.
    #[test]
    fn review_replay_with_different_target_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM review replay conflict");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let command_id = "replay_conflict_command";
        // Record a review with this command_id.
        review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                command_id,
                LoomReviewVerdict::Accepted,
                "accept",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();

        // Now make a second mission and candidate with unique task IDs, then replay with
        // the same command_id but pointing at the different candidate.
        let mission_id_2 = create_mission(&mut database, "LOOM review replay conflict 2");
        let plan_2 = LoomPlanImportInput {
            mission_id: mission_id_2.clone(),
            goal: "replay conflict plan 2".into(),
            acceptance_criteria_version: "ac-v1".into(),
            criteria: vec![
                criterion("criterion_one", "one"),
                criterion("criterion_two", "two"),
            ],
            tasks: vec![task("task_c", "Task C"), task("task_d", "Task D")],
            dependencies: vec![edge("task_c", "task_d")],
        };
        plan_import(&mut database, plan_2).unwrap();
        seed_evidence(&mut database, &mission_id_2);
        task_release(&mut database, release_input(&mission_id_2, "task_c")).unwrap();
        let claim_2 = claim_acquire(
            &mut database,
            claim_input(&mission_id_2, "task_c", "run_two", "claim_cmd_2"),
        )
        .unwrap();
        let candidate_2 = candidate_record(
            &mut database,
            candidate_input_for(&mission_id_2, "task_c", "run_two", "cand_cmd_2", &claim_2),
        )
        .unwrap();

        let result = review_record(
            &mut database,
            review_input(
                &mission_id_2,
                "task_c",
                &candidate_2.candidate_id,
                command_id,
                LoomReviewVerdict::Accepted,
                "accept",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        );
        assert!(
            result.is_err(),
            "assertion replay_with_different_target_must_fail"
        );
        let error_text = format!("{}", result.unwrap_err());
        assert!(
            error_text.contains("LOOM_REVIEW_REPLAY_CONFLICT"),
            "assertion replay_returns_correct_code: {error_text}"
        );
    }

    /// P2: Replay of verification_record with a different candidate must return REPLAY_CONFLICT.
    #[test]
    fn verification_replay_with_different_target_is_rejected() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verif replay conflict");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let command_id = "verif_replay_conflict_command";
        verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                command_id,
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();

        let mission_id_2 = create_mission(&mut database, "LOOM verif replay conflict 2");
        let plan_2 = LoomPlanImportInput {
            mission_id: mission_id_2.clone(),
            goal: "verif replay conflict plan 2".into(),
            acceptance_criteria_version: "ac-v1".into(),
            criteria: vec![
                criterion("criterion_one", "one"),
                criterion("criterion_two", "two"),
            ],
            tasks: vec![task("task_e", "Task E"), task("task_f", "Task F")],
            dependencies: vec![edge("task_e", "task_f")],
        };
        plan_import(&mut database, plan_2).unwrap();
        seed_evidence(&mut database, &mission_id_2);
        task_release(&mut database, release_input(&mission_id_2, "task_e")).unwrap();
        let claim_2 = claim_acquire(
            &mut database,
            claim_input(&mission_id_2, "task_e", "run_three", "claim_cmd_3"),
        )
        .unwrap();
        let candidate_2 = candidate_record(
            &mut database,
            candidate_input_for(&mission_id_2, "task_e", "run_three", "cand_cmd_3", &claim_2),
        )
        .unwrap();

        let result = verification_record(
            &mut database,
            verification_input(
                &mission_id_2,
                "task_e",
                &candidate_2.candidate_id,
                command_id,
                LoomVerificationResult::Passed,
            ),
        );
        assert!(
            result.is_err(),
            "assertion verification_replay_with_different_target_must_fail"
        );
        let error_text = format!("{}", result.unwrap_err());
        assert!(
            error_text.contains("LOOM_VERIFICATION_REPLAY_CONFLICT"),
            "assertion verification_replay_returns_correct_code: {error_text}"
        );
    }

    #[test]
    fn claims_list_projects_the_open_lease_against_one_server_clock() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claims projection");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        let listed = claims_list(&database, &mission_id).unwrap();

        assert_eq!(
            listed.claims.len(),
            1,
            "assertion claims_list_returns_the_open_claim"
        );
        let only = &listed.claims[0];
        assert_eq!(only.claim_id, claim.claim_id);
        assert_eq!(only.task_id, "task_a");
        assert_eq!(only.agent_run_id, "run_one");
        assert_eq!(
            only.fence_generation, 1,
            "assertion claims_list_reports_the_fence"
        );
        assert_eq!(only.claimant_agent_id.as_deref(), Some("agent_1"));
        assert_eq!(
            only.released_at, None,
            "an open claim must not report a release"
        );
        assert!(
            !only.expired,
            "assertion a fresh lease must not read as expired"
        );
        assert_eq!(only.claimed_at, claim.claimed_at);
        assert_eq!(only.lease_expires_at, claim.lease_expires_at);
        chrono::DateTime::parse_from_rfc3339(&listed.evaluated_at)
            .expect("evaluatedAt must be an RFC3339 server timestamp");
    }

    #[test]
    fn claims_list_separates_a_lapsed_lease_from_a_released_one() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claims expiry");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        let past = (chrono::Utc::now() - chrono::Duration::seconds(60)).to_rfc3339();
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET lease_expires_at=?1 WHERE claim_id=?2",
                rusqlite::params![past, claim.claim_id],
            )
            .unwrap();
        let lapsed = claims_list(&database, &mission_id).unwrap();
        assert!(
            lapsed.claims[0].expired,
            "assertion a lease that lapsed must read as expired"
        );
        assert_eq!(lapsed.claims[0].released_at, None);

        // A released claim is a conclusion about that Run, not a lapsed lease: reporting both
        // would make the UI say a Task that was handed back is also still being held.
        let released_at = chrono::Utc::now().to_rfc3339();
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET released_at=?1 WHERE claim_id=?2",
                rusqlite::params![released_at, claim.claim_id],
            )
            .unwrap();
        let released = claims_list(&database, &mission_id).unwrap();
        assert_eq!(
            released.claims[0].released_at.as_deref(),
            Some(released_at.as_str())
        );
        assert!(
            !released.claims[0].expired,
            "assertion a released claim must not also read as expired"
        );
    }

    /// LOOM 自有决定（P0 步骤 1）：`live_claim_for_run` 只报「这个 Run 现在真的还活着」的 claim。
    /// 释放过的、过期的、以及被更新一代 fence 接管的一律不报。
    #[test]
    fn live_claim_for_run_reports_only_the_open_unexpired_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM live claim for run");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );

        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("an open, unexpired lease must read as live");
        assert_eq!(live.claim_id, claim.claim_id.as_str());
        assert_eq!(live.agent_run_id, "run_one");
        assert_eq!(
            live.fence_generation, 1,
            "assertion the live claim reports its own fence generation"
        );
        assert_eq!(live.lease_expires_at, claim.lease_expires_at.as_str());
        assert!(
            live_claim_for_run(database.connection(), "run_two", chrono::Utc::now())
                .unwrap()
                .is_none(),
            "assertion a released or expired lease is never reported as live"
        );

        // 过期租约不算活：过期就是没有活 claim，不回退也不静默续期。
        expire_lease(&database, &claim.claim_id);
        assert!(
            live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
                .unwrap()
                .is_none(),
            "assertion a released or expired lease is never reported as live"
        );

        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_eq!(
            takeover.fence_generation, 2,
            "assertion the takeover advances the fence generation"
        );
        assert!(
            live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
                .unwrap()
                .is_none(),
            "assertion a released or expired lease is never reported as live"
        );
        let second = live_claim_for_run(database.connection(), "run_two", chrono::Utc::now())
            .unwrap()
            .expect("the takeover Run holds the live claim");
        assert_eq!(second.claim_id, takeover.claim_id.as_str());
        assert_eq!(second.fence_generation, 2);

        // 显式释放同样立刻失效：交还的 claim 不能再支撑提交。
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET released_at=?1 WHERE claim_id=?2",
                rusqlite::params![chrono::Utc::now().to_rfc3339(), &takeover.claim_id],
            )
            .unwrap();
        assert!(
            live_claim_for_run(database.connection(), "run_two", chrono::Utc::now())
                .unwrap()
                .is_none(),
            "assertion a released or expired lease is never reported as live"
        );
    }

    /// P0 步骤 2：写授权携带的就是这个 Run 当下真正持有的 claim。真库真租约，
    /// 不构造假 claim：活 claim → 三字段齐全；过期 claim → 三字段为空。
    #[test]
    fn pi_file_grant_carries_only_a_live_claim() {
        use crate::pi::{PiFileAccessMode, PiFileGrant, now_epoch_ms};

        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM pi grant claim");
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        let workspace =
            std::env::temp_dir().join(format!("loom-loom-pi-grant-claim-{}", std::process::id()));
        std::fs::create_dir_all(&workspace).unwrap();
        let build = |claim: Option<&LiveClaim>| {
            PiFileGrant::for_run(
                PiFileAccessMode::WorkspaceWorkflow,
                "run_one",
                "bot_one",
                1,
                &workspace,
                &workspace.join("guard.jsonl"),
                now_epoch_ms(),
                claim,
                true,
            )
            .unwrap()
            .unwrap()
        };

        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("an open, unexpired lease must read as live");
        let grant = build(Some(&live));
        assert_eq!(grant.claim_id, claim.claim_id.as_str());
        assert_eq!(grant.fence_generation, 1);
        assert_eq!(
            grant.claim(),
            Some((
                claim.claim_id.as_str(),
                1,
                chrono::DateTime::parse_from_rfc3339(&claim.lease_expires_at)
                    .unwrap()
                    .timestamp_millis()
            )),
            "assertion the grant carries the exact claim, fence and lease the Run holds"
        );

        // 未绑定 LOOM 任务（普通聊天）的 Run 本来就没有 claim：同样为空，而且不是报错。
        let unbound = build(None);
        assert_eq!(unbound.claim_id, "");
        assert_eq!(unbound.fence_generation, 0);
        assert_eq!(unbound.lease_expires_at_epoch_ms, 0);
        // 过期租约既不算活 claim，也不会被塞进写授权冒充活 fence。
        expire_lease(&database, &claim.claim_id);
        let expired =
            live_claim_for_run(database.connection(), "run_one", chrono::Utc::now()).unwrap();
        assert!(expired.is_none());
        let grant = build(expired.as_ref());
        assert_eq!(
            grant.claim_id, "",
            "assertion an expired lease is never carried into a write grant"
        );
        assert_eq!(grant.fence_generation, 0);
        assert_eq!(grant.lease_expires_at_epoch_ms, 0);
        assert!(grant.claim().is_none());
        std::fs::remove_dir_all(&workspace).ok();
    }

    /// P0 步骤 3：绑定判据来自 LOOM 任务（dispatch），不来自 claim 行是否存在。
    /// r9 里 Run 先启动、6 秒后才 claim，那一刻根本没有 `loom_claim` 行，但「这一段工作绑了
    /// LOOM 任务」已经是账本里的事实。这里用一个只含三张表的最小关系 fixture 把这条 SQL 钉住。
    #[test]
    fn loom_binding_for_run_requires_a_claim_for_a_dispatched_run() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE loom_claim(claim_id TEXT, plan_id TEXT, task_id TEXT,
                         agent_run_id TEXT, claimant_agent_id TEXT, command_id TEXT,
                         lease_expires_at TEXT, fence_generation INTEGER, claimed_at TEXT,
                         released_at TEXT);
                 CREATE TABLE camp_message_delivery(id TEXT PRIMARY KEY, claimed_agent_run_id TEXT);
                 CREATE TABLE loom_control_dispatch(dispatch_id TEXT PRIMARY KEY, delivery_id TEXT);
                 INSERT INTO camp_message_delivery VALUES('delivery_one','run_bound');
                 INSERT INTO loom_control_dispatch VALUES('dispatch_one','delivery_one');",
            )
            .unwrap();

        // r9 形状：已绑定 LOOM 任务、但还没有 claim 行。
        let bound = loom_binding_for_run(&connection, "run_bound", chrono::Utc::now()).unwrap();
        assert!(
            bound.requires_claim,
            "assertion a Run carrying a LOOM dispatch requires a claim before it holds one"
        );
        assert!(bound.claim.is_none());

        // 普通聊天 Run：没有 dispatch，也没有 claim。
        let chat = loom_binding_for_run(&connection, "run_chat", chrono::Utc::now()).unwrap();
        assert!(
            !chat.requires_claim,
            "assertion an ordinary chat Run is never gated on a claim"
        );
        assert!(chat.claim.is_none());

        // 活 claim 自己就是绑定：账本里查不到 dispatch 也不能把门禁关掉。
        connection
            .execute(
                "INSERT INTO loom_claim VALUES('claim_one','plan_one','task_a','run_claimed',
                     'agent_one','command_one',?1,1,'2026-08-31T00:00:00+00:00',NULL)",
                [(chrono::Utc::now() + chrono::Duration::seconds(90)).to_rfc3339()],
            )
            .unwrap();
        let claimed = loom_binding_for_run(&connection, "run_claimed", chrono::Utc::now()).unwrap();
        assert!(claimed.requires_claim);
        assert_eq!(claimed.claim.unwrap().claim_id, "claim_one");

        // 旧库没有控制平面表：读不到表就是「没有绑定」，既不是报错也不是偷偷放行。
        let bare = rusqlite::Connection::open_in_memory().unwrap();
        bare.execute_batch(
            "CREATE TABLE loom_claim(claim_id TEXT, plan_id TEXT, task_id TEXT,
                     agent_run_id TEXT, claimant_agent_id TEXT, command_id TEXT,
                     lease_expires_at TEXT, fence_generation INTEGER, claimed_at TEXT,
                     released_at TEXT);",
        )
        .unwrap();
        assert!(
            !loom_binding_for_run(&bare, "run_chat", chrono::Utc::now())
                .unwrap()
                .requires_claim
        );
    }

    /// P0 步骤 3：`loom.claim` 成功（含同一 Run 的换代）之后重签的写授权，携带的就是这一代
    /// claim 与 fence；而且重签只动 claim，不动 Run/epoch/workspace/过期时刻。
    #[test]
    fn a_reissued_grant_carries_the_fence_loom_claim_just_created() {
        use crate::pi::{PiFileAccessMode, PiFileGrant, now_epoch_ms};

        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM pi grant reissue");
        let workspace =
            std::env::temp_dir().join(format!("loom-loom-pi-grant-reissue-{}", std::process::id()));
        std::fs::create_dir_all(&workspace).unwrap();
        let log = workspace.join("guard.jsonl");
        let now = now_epoch_ms();

        // r9：Run 先启动，写授权先签发，此刻还没有 claim 行。
        let launched = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run_one",
            "bot_one",
            1,
            &workspace,
            &log,
            now,
            None,
            true,
        )
        .unwrap()
        .unwrap();
        assert!(launched.requires_claim);
        assert!(launched.claim().is_none());

        // loom.claim 成功：Core 把同一份 grant 文档重签成新一代。
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("an open, unexpired lease must read as live");
        let after_claim = launched
            .reissued_for_claim(Some(&live), true, now_epoch_ms())
            .unwrap();
        assert_eq!(after_claim.claim_id, claim.claim_id.as_str());
        assert_eq!(after_claim.fence_generation, 1);
        assert_eq!(
            after_claim.expires_at_epoch_ms, launched.expires_at_epoch_ms,
            "assertion re-issuing after loom.claim never extends the grant expiry"
        );

        // 同一 Run 的换代（过期后被自己重新领回）：fence 前进，重签的是新一代。
        expire_lease(&database, &claim.claim_id);
        let second = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_two"),
        )
        .unwrap();
        assert_eq!(
            second.fence_generation, 2,
            "assertion the takeover advances the fence generation"
        );
        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("the re-claim Run holds the live claim");
        let reissued = after_claim
            .reissued_for_claim(Some(&live), true, now_epoch_ms())
            .unwrap();
        assert_eq!(reissued.claim_id, second.claim_id.as_str());
        assert_eq!(
            reissued.fence_generation, 2,
            "assertion the re-issued write grant carries the fence loom.claim just created"
        );
        assert_ne!(reissued.claim_id, after_claim.claim_id);
        assert!(reissued.requires_claim);
        std::fs::remove_dir_all(&workspace).ok();
    }

    /// P0 步骤 6：`loom.claim_heartbeat` 续租成功后，写授权必须和 `loom.claim` 一样重签——guard
    /// 比的是 grant 文档里那条 lease。只改库不重签，一个还在心跳的 Run 会在旧租约到点的那一刻被
    /// 判成 `claim_expired`。这里把「续租 → 读回活 claim → 重签」整条链钉死。
    #[test]
    fn a_heartbeat_reissues_the_write_authorisation_it_extends() {
        use crate::pi::{PiFileAccessMode, PiFileGrant, now_epoch_ms};

        let lease_epoch_ms = |lease: &str| {
            chrono::DateTime::parse_from_rfc3339(lease)
                .unwrap()
                .timestamp_millis()
        };
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM pi grant heartbeat");
        let workspace = std::env::temp_dir().join(format!(
            "loom-loom-pi-grant-heartbeat-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&workspace).unwrap();
        let log = workspace.join("guard.jsonl");

        // r9 形状：Run 先启动、写授权先签发（空三元组 + requiresClaim），随后才 claim。
        let launched = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run_one",
            "bot_one",
            1,
            &workspace,
            &log,
            now_epoch_ms(),
            None,
            true,
        )
        .unwrap()
        .unwrap();
        let claim = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("the claiming Run holds the live claim");
        let after_claim = launched
            .reissued_for_claim(Some(&live), true, now_epoch_ms())
            .unwrap();
        let claimed_lease_ms = lease_epoch_ms(&claim.lease_expires_at);
        assert_eq!(
            after_claim.lease_expires_at_epoch_ms, claimed_lease_ms,
            "assertion the grant re-issued after loom.claim carries the lease the claim wrote"
        );

        // 心跳：库里的 lease 前移，fence 不动。
        let renewed = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &claim.claim_id,
                claim.fence_generation,
            ),
        )
        .unwrap();
        let renewed_lease_ms = lease_epoch_ms(&renewed.lease_expires_at);
        assert!(
            renewed_lease_ms > claimed_lease_ms,
            "assertion a heartbeat moves the lease the claim holds forward"
        );
        assert_eq!(
            renewed.fence_generation, claim.fence_generation,
            "assertion a heartbeat never advances the fence"
        );

        // 不重签的样子：guard 只会在旧租约到点那一刻把仍在心跳的 Run 判成 `claim_expired`，
        // 而这正是缺口——grant 必须跟着续过的租约走。
        assert!(
            claimed_lease_ms >= after_claim.lease_expires_at_epoch_ms,
            "assertion a grant that was not re-issued is expired from the instant the old lease ends"
        );

        // 重签（`application::handle_builtin_operation` 在心跳成功后做的正是这一步）：文档带的是
        // 续过的租约，在同一个时刻照旧放行。
        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("a renewed lease still reads as live");
        assert_eq!(
            lease_epoch_ms(&live.lease_expires_at),
            renewed_lease_ms,
            "assertion the live claim read after a heartbeat is the renewed lease"
        );
        let reissued = after_claim
            .reissued_for_claim(Some(&live), true, now_epoch_ms())
            .unwrap();
        assert_eq!(
            reissued.lease_expires_at_epoch_ms, renewed_lease_ms,
            "assertion re-issuing after loom.claim_heartbeat carries the renewed lease"
        );
        assert!(
            claimed_lease_ms < reissued.lease_expires_at_epoch_ms,
            "assertion the re-issued authorisation is live at the instant the old one expired"
        );
        assert_ne!(
            reissued.lease_expires_at_epoch_ms, after_claim.lease_expires_at_epoch_ms,
            "assertion a heartbeat re-issue is a real rewrite, not a no-op"
        );
        // 重签只动 claim 三元组：Run/bot/epoch/workspace/工具/日志/过期时刻一字节不变。
        assert_eq!(reissued.claim_id, after_claim.claim_id);
        assert_eq!(reissued.fence_generation, after_claim.fence_generation);
        assert!(reissued.requires_claim);
        assert_eq!(reissued.schema, after_claim.schema);
        assert_eq!(reissued.run_id, after_claim.run_id);
        assert_eq!(reissued.bot_id, after_claim.bot_id);
        assert_eq!(reissued.execution_epoch, after_claim.execution_epoch);
        assert_eq!(reissued.workspace_real, after_claim.workspace_real);
        assert_eq!(reissued.allowed_tools, after_claim.allowed_tools);
        assert_eq!(reissued.log_path, after_claim.log_path);
        assert_eq!(
            reissued.expires_at_epoch_ms, after_claim.expires_at_epoch_ms,
            "assertion a heartbeat re-issue never extends the grant expiry"
        );
        std::fs::remove_dir_all(&workspace).ok();
    }

    /// P0 步骤 6：被接管的旧 Run 再也拿不到活的写授权。接管只在旧租约过期后发生，旧 Run 手里那份
    /// 文档因此从它自己的租约终点起就是 `claim_expired`；而且没有任何路径能把它救回来——
    /// `live_claim_for_run` 读不到活 claim（接管已释放），心跳对已释放的 claim 直接
    /// `LOOM_CLAIM_ABSENT`，所以 Core 也永远不会为它重签出更晚的 lease。fence 更旧的提交与证据
    /// 登记由 `candidate_record` / `artifact_register` 自己拒
    /// （`artifact_register_from_a_superseded_claim_is_refused`）。
    #[test]
    fn a_takeover_leaves_only_the_new_fence_with_a_live_write_authorisation() {
        use crate::pi::{PiFileAccessMode, PiFileGrant, now_epoch_ms};

        let lease_epoch_ms = |lease: &str| {
            chrono::DateTime::parse_from_rfc3339(lease)
                .unwrap()
                .timestamp_millis()
        };
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM pi grant takeover");
        let workspace = std::env::temp_dir().join(format!(
            "loom-loom-pi-grant-takeover-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&workspace).unwrap();
        let log = workspace.join("guard.jsonl");

        let stale = held_task(
            &mut database,
            &mission_id,
            "task_a",
            "run_one",
            "command_one",
        );
        let live = live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
            .unwrap()
            .expect("the claiming Run holds the live claim");
        let stale_grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run_one",
            "bot_one",
            1,
            &workspace,
            &log,
            now_epoch_ms(),
            Some(&live),
            true,
        )
        .unwrap()
        .unwrap();
        let stale_lease_ms = lease_epoch_ms(&stale.lease_expires_at);
        assert_eq!(
            stale_grant.lease_expires_at_epoch_ms, stale_lease_ms,
            "assertion the superseded Run's document carries the lease it holds"
        );

        // 租约到期后另一个 Run 接管：旧 claim 被释放，fence 前进一代。
        expire_lease(&database, &stale.claim_id);
        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_eq!(
            takeover.fence_generation,
            stale.fence_generation + 1,
            "assertion a takeover advances the fence generation"
        );

        // 旧 Run 没有任何活 claim，也没有任何路径能把它救回来。
        assert!(
            live_claim_for_run(database.connection(), "run_one", chrono::Utc::now())
                .unwrap()
                .is_none(),
            "assertion a released claim is never live for its superseded Run"
        );
        let error = claim_heartbeat(
            &mut database,
            heartbeat_input(
                &mission_id,
                "run_one",
                &stale.claim_id,
                stale.fence_generation,
            ),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_ABSENT,
            "assertion a superseded Run cannot heartbeat a released claim into a new lease"
        );
        // 它手里那份文档从自己的租约终点起就是过期的：guard 的 `at >= leaseExpiresAtEpochMs`
        // 在那一刻就把写拿掉，不需要任何额外机制。
        assert!(
            stale_lease_ms >= stale_grant.lease_expires_at_epoch_ms,
            "assertion the superseded Run's grant expires with the lease the takeover ended"
        );
        // 就算 Core 以后以「没有活 claim」重签，要求开关也只能保持开着（guard 此时报
        // `claim_missing`，而不是回到先领后写之前的放行）。
        let emptied = stale_grant
            .reissued_for_claim(None, true, now_epoch_ms())
            .unwrap();
        assert!(emptied.claim().is_none());
        assert!(
            emptied.requires_claim,
            "assertion losing the claim never switches the write gate off"
        );

        // 只有接管者的 fence 是活的，而它拿的正是新一代。
        let live = live_claim_for_run(database.connection(), "run_two", chrono::Utc::now())
            .unwrap()
            .expect("the takeover's Run holds the only live claim");
        assert_eq!(live.claim_id, takeover.claim_id);
        assert_eq!(live.fence_generation, takeover.fence_generation);
        assert_ne!(
            live.claim_id, stale.claim_id,
            "assertion the takeover binds a new claim row, never the released one"
        );
        let takeover_grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run_two",
            "bot_two",
            1,
            &workspace,
            &log,
            now_epoch_ms(),
            Some(&live),
            true,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            takeover_grant.fence_generation, takeover.fence_generation,
            "assertion the new fence is the only write authority on the Task"
        );
        std::fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn claims_list_stays_inside_the_mission_and_never_writes() {
        let mut database = fixture();
        let mission_one = create_mission(&mut database, "LOOM claims one");
        let mission_two = create_mission(&mut database, "LOOM claims two");
        held_task(
            &mut database,
            &mission_one,
            "task_a",
            "run_one",
            "command_one",
        );

        // A full row snapshot, not a count: a read that silently rewrote a lease would keep the
        // row count identical and only this comparison would notice.
        let snapshot = |database: &OwnedTestDatabase| -> Vec<(String, String, Option<String>)> {
            let mut statement = database
                .connection()
                .prepare(
                    "SELECT claim_id, lease_expires_at, released_at FROM loom_claim
                     ORDER BY claim_id",
                )
                .unwrap();
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let before = snapshot(&database);

        let other = claims_list(&database, &mission_two).unwrap();
        assert!(
            other.claims.is_empty(),
            "assertion another Mission's claims must not leak into the projection"
        );
        let listed = claims_list(&database, &mission_one).unwrap();
        assert_eq!(listed.claims.len(), 1);

        assert_eq!(
            before,
            snapshot(&database),
            "assertion the read path must not rewrite a claim row"
        );
    }

    #[test]
    fn claims_list_keeps_an_unbound_claimant_null_instead_of_inventing_one() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM claims unbound");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        claim_acquire(
            &mut database,
            LoomClaimAcquireInput {
                claimant_agent_id: None,
                ..claim_input(&mission_id, "task_a", "run_one", "command_one")
            },
        )
        .unwrap();

        let listed = claims_list(&database, &mission_id).unwrap();

        assert_eq!(
            listed.claims[0].claimant_agent_id, None,
            "assertion an unbound claimant must stay null so readers fall back to the Run"
        );
    }

    fn write_workspace_file(
        database: &OwnedTestDatabase,
        mission_id: &str,
        name: &str,
        body: &str,
    ) -> String {
        let workspace = mission_workspace(database.connection(), mission_id).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(workspace.join(name), body).unwrap();
        name.to_string()
    }

    fn register(
        database: &mut OwnedTestDatabase,
        mission_id: &str,
        relative_path: &str,
    ) -> LoomArtifact {
        artifact_register(
            database,
            "local_user",
            LoomArtifactRegisterInput {
                mission_id: mission_id.into(),
                task_id: None,
                agent_run_id: None,
                relative_path: relative_path.into(),
                content_type: Some("text/plain".into()),
            },
        )
        .unwrap()
        .artifact
    }

    #[test]
    fn artifact_root_is_the_ready_mission_worktree_when_one_exists() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM worktree evidence");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        let project_root = mission_workspace(database.connection(), &mission_id).unwrap();
        let worktree = std::env::temp_dir().join(format!("loom-worktree-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join("only-in-worktree.md"), "worktree bytes").unwrap();
        let camp_id: String = database
            .connection()
            .query_row(
                "SELECT camp_id FROM mission WHERE id=?1",
                [&mission_id],
                |row| row.get(0),
            )
            .unwrap();
        let insert = |state: &str, id: &str| {
            database
                .connection()
                .execute(
                    "INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,
                         repository_root,git_common_dir,worktree_path,working_directory,branch,base_sha,
                         preparation_token,state,created_at,updated_at)
                     VALUES(?1,?2,?3,(SELECT id FROM mission_execution_host WHERE singleton=1),?4,?4,?5,?6,?6,?7,'0000','tok',?8,'2026-10-31','2026-10-31')",
                    params![
                        id,
                        mission_id,
                        camp_id,
                        project_root.to_string_lossy(),
                        format!("{}/.git-{id}", project_root.to_string_lossy()),
                        worktree.to_string_lossy(),
                        format!("loom/{id}"),
                        state,
                    ],
                )
                .unwrap();
        };
        insert("cleanup_pending", "ws-old");
        let unreadable = mission_workspace(database.connection(), &mission_id).unwrap_err();
        assert_eq!(
            unreadable
                .downcast_ref::<LoomCommandError>()
                .unwrap()
                .code(),
            LOOM_EVIDENCE_UNREADABLE,
            "assertion a Mission whose worktree is being cleaned up is unreadable, never re-rooted at {}",
            project_root.to_string_lossy()
        );
        database
            .connection()
            .execute("DELETE FROM mission_workspace WHERE id='ws-old'", [])
            .unwrap();
        insert("ready", "ws-ready");
        database.connection().execute_batch(
            "INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,
                repository_root,git_common_dir,worktree_path,working_directory,branch,base_sha,
                preparation_token,state,generation,created_at,updated_at)
             SELECT 'ws-remote-shadow',mission_id,camp_id,'fixture-other-node',source_directory,
                repository_root,git_common_dir,worktree_path,'Z:/must-not-read-on-core',branch,
                base_sha,'remote-fixture-token','ready',99,created_at,updated_at
             FROM mission_workspace WHERE id='ws-ready';",
        ).unwrap();
        assert_eq!(
            mission_workspace(database.connection(), &mission_id).unwrap(),
            worktree,
            "assertion a ready Mission worktree is the evidence root"
        );
        let registered = artifact_register(
            &mut database,
            "agent-1",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: None,
                relative_path: "only-in-worktree.md".into(),
                content_type: None,
            },
        )
        .unwrap();
        assert_eq!(registered.artifact.size_bytes, 14);
        assert_eq!(registered.artifact.creator_id, "agent-1");
        std::fs::remove_dir_all(&worktree).ok();
    }

    #[test]
    fn artifact_register_hashes_the_bytes_on_disk_and_replays_the_same_path() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact register");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "hello artifact");

        let first = artifact_register(
            &mut database,
            "local_user",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: None,
                relative_path: "report.md".into(),
                content_type: Some("text/markdown".into()),
            },
        )
        .unwrap();
        assert!(
            !first.replayed,
            "assertion the first registration writes a row"
        );
        assert_eq!(
            first.artifact.size_bytes, 14,
            "assertion size comes from the bytes"
        );
        assert_eq!(
            first.artifact.sha256.len(),
            64,
            "assertion sha256 is a real digest"
        );
        assert_eq!(first.artifact.creator_id, "local_user");
        assert_eq!(
            first.artifact.sha256,
            artifact_digest(
                &mission_workspace(database.connection(), &mission_id)
                    .unwrap()
                    .join("report.md")
            )
            .unwrap()
            .0,
            "assertion the recorded digest is the one the bytes produce"
        );

        // Same path, same bytes: replay instead of a second row, so a retry is not new evidence.
        let second = artifact_register(
            &mut database,
            "local_user",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: None,
                relative_path: "report.md".into(),
                content_type: None,
            },
        )
        .unwrap();
        assert!(
            second.replayed,
            "assertion the same bytes replay instead of writing"
        );
        assert_eq!(second.artifact.artifact_id, first.artifact.artifact_id);
        let rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 1, "assertion a replay writes no second row");
    }

    /// Registration archives the bytes it hashed. The workspace file is then rewritten, and the
    /// archived copy still holds what was registered; a second path in the same plan keeps its own
    /// snapshot instead of replacing the first.
    #[test]
    fn artifact_register_archives_the_bytes_it_hashed() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact archive");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "archived bytes");
        let first = register(&mut database, &mission_id, "report.md");
        let preview_input = json!({"missionId":mission_id,"artifactId":first.artifact_id});
        assert!(serde_json::from_value::<LoomArtifactPreviewInput>(preview_input.clone()).is_ok());
        for field in ["relativePath", "path", "dataDir"] {
            let mut unknown = preview_input.clone();
            unknown[field] = json!("../untrusted");
            assert!(serde_json::from_value::<LoomArtifactPreviewInput>(unknown).is_err());
        }
        let preview = |database: &OwnedTestDatabase, mission_id: &str, artifact_id: &str| {
            artifact_preview(
                database,
                database.directory(),
                LoomArtifactPreviewInput {
                    mission_id: mission_id.into(),
                    artifact_id: artifact_id.into(),
                },
            )
        };
        let expected = LoomArtifactPreviewResult {
            artifact_id: first.artifact_id.clone(),
            relative_path: first.relative_path.clone(),
            content_type: first.content_type.clone(),
            size_bytes: first.size_bytes,
            sha256: first.sha256.clone(),
            text: Some("archived bytes".into()),
            pptx_preview: None,
            bytes_base64: None,
            media_type: None,
            original_bytes_base64: None,
            preview_error: None,
            unavailable_reason: None,
        };
        assert_eq!(
            preview(&database, &mission_id, &first.artifact_id).unwrap(),
            expected
        );
        let other_mission = create_mission(&mut database, "LOOM preview other mission");
        let other_plan = LoomPlanImportInput {
            tasks: vec![
                task("other_task_a", "Task A"),
                task("other_task_b", "Task B"),
            ],
            dependencies: vec![edge("other_task_a", "other_task_b")],
            ..plan_input(&other_mission)
        };
        plan_import(&mut database, other_plan).unwrap();
        let error = preview(&database, &other_mission, &first.artifact_id).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_NOT_FOUND
        );

        let archived = |database: &OwnedTestDatabase, artifact_id: &str| {
            database
                .connection()
                .query_row(
                    "SELECT blob_id, sha256, size_bytes FROM loom_artifact_snapshot
                     WHERE artifact_id=?1",
                    [artifact_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    },
                )
                .unwrap()
        };
        let before = archived(&database, &first.artifact_id);
        assert_eq!(
            before.1, first.sha256,
            "assertion the archived digest is the one the artifact recorded"
        );
        assert_eq!(before.2, first.size_bytes);

        write_workspace_file(
            &database,
            &mission_id,
            "report.md",
            "rewritten after register",
        );
        assert_eq!(
            preview(&database, &mission_id, &first.artifact_id).unwrap(),
            expected
        );
        assert_eq!(
            archived(&database, &first.artifact_id),
            before,
            "assertion rewriting the file leaves the archived bytes untouched"
        );

        write_workspace_file(&database, &mission_id, "second.md", "another artifact");
        let second = register(&mut database, &mission_id, "second.md");
        assert_ne!(second.artifact_id, first.artifact_id);
        assert_ne!(
            archived(&database, &second.artifact_id),
            before,
            "assertion a second path archives its own bytes"
        );
        let snapshots: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact_snapshot", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            snapshots, 2,
            "assertion both artifacts keep their archived bytes"
        );

        // The archived bytes are Run execution-lifecycle content, so the legacy unreferenced
        // collector must leave them alone even though the workspace file they came from was
        // already rewritten: the snapshot row's Foreign Key is what protects them, and a read that
        // still yields the registered bytes can only come from the archive, not from the file.
        let store = crate::managed_blob::ManagedBlobStore::new(database.directory());
        let collected = store
            .collect_unreferenced_before(&mut database, "2999-01-01T00:00:00Z")
            .unwrap();
        assert!(
            !collected.contains(&before.0),
            "assertion the first artifact Blob is still referenced by its snapshot"
        );
        let second_before = archived(&database, &second.artifact_id);
        assert!(
            !collected.contains(&second_before.0),
            "assertion the second artifact Blob is still referenced by its snapshot"
        );
        assert_eq!(
            snapshot::read_verified_bytes(
                database.connection(),
                database.directory(),
                &first.plan_id,
                &first.artifact_id,
            )
            .unwrap()
            .as_deref(),
            Some(b"archived bytes".as_slice()),
            "assertion the archived bytes survive collection unchanged, never the rewritten file"
        );
        // A snapshot that committed keeps its Blob attachable, so the registration cleared the
        // candidate marker instead of leaving the archived bytes collectable.
        for blob_id in [&before.0, &second_before.0] {
            let marker: (Option<String>, Option<String>) = database
                .connection()
                .query_row(
                    "SELECT gc_candidate_at, gc_candidate_owner FROM managed_blob WHERE id=?1",
                    [blob_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                marker,
                (None, None),
                "assertion a committed snapshot carries no GC candidate marker"
            );
        }

        // Legacy rows have no archive: even a readable workspace file must not become a preview.
        seed_evidence(&mut database, &mission_id);
        let legacy = preview(
            &database,
            &mission_id,
            &evidence_id("evidence_one", &mission_id),
        )
        .unwrap();
        assert_eq!(legacy.text, None);
        assert_eq!(
            legacy.unavailable_reason,
            Some(LoomArtifactPreviewUnavailableReason::NotArchived)
        );

        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        for (path, bytes) in [
            ("non-utf8.bin", vec![0xff, 0xfe]),
            // Test NUL bytes, not the reserved Windows device filename NUL.bin.
            ("nul-content.bin", b"text\0content".to_vec()),
        ] {
            std::fs::write(workspace.join(path), bytes).unwrap();
            let artifact = register(&mut database, &mission_id, path);
            let result = preview(&database, &mission_id, &artifact.artifact_id).unwrap();
            assert_eq!(result.text, None);
            assert_eq!(
                result.unavailable_reason,
                Some(LoomArtifactPreviewUnavailableReason::Binary)
            );
        }
        let boundary_text = "x".repeat(MAX_ARTIFACT_PREVIEW_BYTES as usize);
        write_workspace_file(&database, &mission_id, "boundary.txt", &boundary_text);
        let boundary = register(&mut database, &mission_id, "boundary.txt");
        assert_eq!(
            preview(&database, &mission_id, &boundary.artifact_id)
                .unwrap()
                .text,
            Some(boundary_text)
        );
        write_workspace_file(
            &database,
            &mission_id,
            "too-large.txt",
            &"x".repeat(MAX_ARTIFACT_PREVIEW_BYTES as usize + 1),
        );
        let large = register(&mut database, &mission_id, "too-large.txt");
        let blob_path = |sha256: &str| {
            database
                .directory()
                .join("managed-blobs")
                .join("sha256")
                .join(&sha256[..2])
                .join(sha256)
        };
        // Removing the bytes proves the metadata refusal does not attempt a storage read.
        std::fs::remove_file(blob_path(&large.sha256)).unwrap();
        let too_large = preview(&database, &mission_id, &large.artifact_id).unwrap();
        assert_eq!(too_large.text, None);
        assert_eq!(
            too_large.unavailable_reason,
            Some(LoomArtifactPreviewUnavailableReason::TooLarge)
        );

        std::fs::write(blob_path(&first.sha256), b"corrupted").unwrap();
        std::fs::remove_file(blob_path(&second.sha256)).unwrap();
        let changes_before = database.connection().total_changes();
        for artifact in [&first, &second] {
            let error = preview(&database, &mission_id, &artifact.artifact_id).unwrap_err();
            assert_eq!(
                error.downcast_ref::<LoomCommandError>().unwrap().code(),
                LOOM_EVIDENCE_UNREADABLE
            );
        }
        let error = preview(&database, &other_mission, &first.artifact_id).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_NOT_FOUND,
            "Mission scoping must precede reading the now-corrupt archive"
        );
        preview(&database, &mission_id, &boundary.artifact_id).unwrap();
        assert_eq!(database.connection().total_changes(), changes_before);
    }

    /// The immutable `relativePath` extension decides whether an artifact is previewable media. A
    /// media hit is answered with standard base64 of the archived bytes and never with text — even
    /// when those bytes happen to be valid UTF-8 — while everything else keeps the text rules.
    #[test]
    fn artifact_preview_returns_whitelisted_media_bytes_by_extension() {
        use base64::Engine as _;

        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact media preview");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        let preview = |database: &OwnedTestDatabase, artifact_id: &str| {
            artifact_preview(
                database,
                database.directory(),
                LoomArtifactPreviewInput {
                    mission_id: mission_id.clone(),
                    artifact_id: artifact_id.into(),
                },
            )
            .unwrap()
        };
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        for path in ["diagram.svg", "page.html"] {
            std::fs::write(workspace.join(path), format!("<p>{path}</p>")).unwrap();
        }
        // Registered as `text/plain` on purpose: the recorded content type is display metadata and
        // must not decide the preview mode, while the extension always does.
        for (path, bytes, media_type) in [
            ("shot.png", b"\x89PNG\r\n\x1a".to_vec(), "image/png"),
            ("photo.JPG", b"\xff\xd8\xff".to_vec(), "image/jpeg"),
            ("photo.jpeg", b"\xff\xd8\xff".to_vec(), "image/jpeg"),
            ("cover.webp", b"RIFF\xff".to_vec(), "image/webp"),
            ("anim.gif", b"GIF89a".to_vec(), "image/gif"),
            ("report.PDF", b"%PDF-1.7\n".to_vec(), "application/pdf"),
            // Valid UTF-8 bytes in a media file still take the media branch, never the text one.
            (
                "note.png",
                b"plain text that happens to be utf8".to_vec(),
                "image/png",
            ),
            ("recording.mp4", b"video mp4".to_vec(), "video/mp4"),
            ("recording.mov", b"video mov".to_vec(), "video/quicktime"),
            ("recording.webm", b"video webm".to_vec(), "video/webm"),
            ("recording.mkv", b"video mkv".to_vec(), "video/x-matroska"),
            // XLSX stays exactly as it was: archived bytes in `bytesBase64`, no Office rendering
            // and no original-bytes field to duplicate them.
            (
                "table.xlsx",
                b"PK\x03\x04xlsx".to_vec(),
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ),
        ] {
            std::fs::write(workspace.join(path), &bytes).unwrap();
            let artifact = register(&mut database, &mission_id, path);
            let result = preview(&database, &artifact.artifact_id);
            assert_eq!(result.media_type.as_deref(), Some(media_type), "{path}");
            assert_eq!(result.text, None, "{path} must not be served as text");
            assert_eq!(result.unavailable_reason, None, "{path}");
            assert_eq!(
                result.original_bytes_base64, None,
                "{path} carries no rendered Office original"
            );
            assert_eq!(result.preview_error, None, "{path} needs no conversion");
            assert_eq!(
                result.bytes_base64.as_deref(),
                Some(
                    base64::engine::general_purpose::STANDARD
                        .encode(&bytes)
                        .as_str()
                ),
                "{path} must carry the archived bytes"
            );
            assert_eq!(
                base64::engine::general_purpose::STANDARD
                    .decode(result.bytes_base64.unwrap())
                    .unwrap(),
                bytes
            );
        }
        // SVG and HTML are deliberately not media: they can execute, so they stay on the text path.
        for path in ["diagram.svg", "page.html"] {
            let artifact = register(&mut database, &mission_id, path);
            let result = preview(&database, &artifact.artifact_id);
            assert_eq!(result.media_type, None, "{path}");
            assert_eq!(result.bytes_base64, None, "{path}");
            assert_eq!(result.original_bytes_base64, None, "{path}");
            assert_eq!(result.preview_error, None, "{path}");
            assert_eq!(result.text, Some(format!("<p>{path}</p>")), "{path}");
        }
        // The media ceiling is 8 MiB and, like the text one, refuses before any storage read.
        let oversized = vec![0u8; MAX_ARTIFACT_MEDIA_PREVIEW_BYTES as usize + 1];
        std::fs::write(workspace.join("huge.png"), &oversized).unwrap();
        let huge = register(&mut database, &mission_id, "huge.png");
        std::fs::remove_file(
            database
                .directory()
                .join("managed-blobs")
                .join("sha256")
                .join(&huge.sha256[..2])
                .join(&huge.sha256),
        )
        .unwrap();
        let too_large = preview(&database, &huge.artifact_id);
        assert_eq!(too_large.bytes_base64, None);
        assert_eq!(too_large.original_bytes_base64, None);
        assert_eq!(too_large.preview_error, None);
        assert_eq!(
            too_large.media_type.as_deref(),
            Some("image/png"),
            "assertion the judged type is a pure function of the path"
        );
        assert_eq!(
            too_large.unavailable_reason,
            Some(LoomArtifactPreviewUnavailableReason::TooLarge)
        );
        // A media file that was never archived is still not_archived, not "binary".
        let (sha256, size_bytes) = artifact_digest(&workspace.join("shot.png")).unwrap();
        database
            .connection()
            .execute(
                "INSERT INTO loom_artifact(artifact_id,plan_id,task_id,agent_run_id,
                     relative_path,sha256,size_bytes,content_type,creator_id,created_at)
                 SELECT ?1, plan_id, NULL, NULL, 'legacy-shot.png', ?2, ?3, NULL, 'local_user', ?4
                 FROM loom_plan WHERE mission_id=?5",
                params![
                    "legacy_media_artifact",
                    &sha256,
                    size_bytes,
                    chrono::Utc::now().to_rfc3339(),
                    &mission_id
                ],
            )
            .unwrap();
        let legacy = preview(&database, "legacy_media_artifact");
        assert_eq!(legacy.text, None);
        assert_eq!(legacy.bytes_base64, None);
        assert_eq!(legacy.original_bytes_base64, None);
        assert_eq!(legacy.preview_error, None);
        assert_eq!(legacy.media_type.as_deref(), Some("image/png"));
        assert_eq!(
            legacy.unavailable_reason,
            Some(LoomArtifactPreviewUnavailableReason::NotArchived)
        );
    }

    /// `.docx` joins `.pptx` as a previewable Office document, judged from the immutable path
    /// extension only: the DOCX MIME is recognized for the type/ceiling decision, while a
    /// successful conversion is what turns `mediaType` into `application/pdf`.
    #[test]
    fn artifact_preview_recognizes_docx_as_an_office_document_by_extension() {
        for path in ["report.docx", "REPORT.DOCX", "dir\\nested\\报告.Docx"] {
            assert_eq!(
                artifact_preview_office(path),
                Some(ArtifactPreviewOffice::Docx),
                "{path}"
            );
        }
        for path in ["slides.pptx", "SLIDES.PPTX", "dir/slides.Pptx"] {
            assert_eq!(
                artifact_preview_office(path),
                Some(ArtifactPreviewOffice::Pptx),
                "{path}"
            );
        }
        // A directory that merely looks like a document, a longer suffix and a bare word are not.
        for path in [
            "report.docx/notes.md",
            "report.docx.bak",
            "docx",
            "",
            "report.pdf",
        ] {
            assert_eq!(artifact_preview_office(path), None, "{path}");
        }
        let docx_media_type =
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        assert_eq!(
            artifact_preview_media_type("report.docx"),
            Some(docx_media_type)
        );
        // Existing media recognition is unchanged, and SVG/HTML stay out of the whitelist.
        assert_eq!(
            artifact_preview_media_type("report.pdf"),
            Some("application/pdf")
        );
        assert_eq!(
            artifact_preview_media_type("table.xlsx"),
            Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        );
        for path in ["diagram.svg", "page.html"] {
            assert_eq!(artifact_preview_media_type(path), None, "{path}");
        }
    }

    /// A DOCX hit that cannot be converted keeps the verified original downloadable and never
    /// hands the source zip over as a PDF: `previewError` explains the failure, `bytesBase64` is
    /// absent, and the judged DOCX MIME stays a pure function of the path.
    #[test]
    fn artifact_preview_docx_failure_keeps_the_archived_original_and_never_serves_pdf() {
        use base64::Engine as _;

        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact docx preview");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        let preview = |database: &OwnedTestDatabase, artifact_id: &str| {
            artifact_preview(
                database,
                database.directory(),
                LoomArtifactPreviewInput {
                    mission_id: mission_id.clone(),
                    artifact_id: artifact_id.into(),
                },
            )
            .unwrap()
        };
        let docx_media_type =
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        // Not a ZIP at all: the package parse refuses this before any converter lookup, so the
        // result is the same on a machine that happens to have LibreOffice installed.
        let original = b"not an OOXML package".to_vec();
        std::fs::write(workspace.join("report.docx"), &original).unwrap();
        let artifact = register(&mut database, &mission_id, "report.docx");
        let result = preview(&database, &artifact.artifact_id);
        assert_eq!(
            result.media_type.as_deref(),
            Some(docx_media_type),
            "assertion the judged DOCX MIME stays a pure function of the path"
        );
        assert_eq!(
            result.bytes_base64, None,
            "assertion the archived zip is never served as PDF bytes"
        );
        assert_eq!(
            result.text, None,
            "assertion a DOCX hit never falls back to text"
        );
        assert_eq!(result.unavailable_reason, None);
        assert_eq!(
            result.preview_error.as_deref(),
            Some("conversion failed: office zip cannot be parsed")
        );
        assert_eq!(
            result.original_bytes_base64.as_deref(),
            Some(
                base64::engine::general_purpose::STANDARD
                    .encode(&original)
                    .as_str()
            ),
            "assertion the verified original stays downloadable beside the failure"
        );

        // The 8 MiB ceiling still refuses before any conversion, and no preview field is filled.
        let oversized = vec![0u8; MAX_ARTIFACT_MEDIA_PREVIEW_BYTES as usize + 1];
        std::fs::write(workspace.join("huge.docx"), &oversized).unwrap();
        let huge = register(&mut database, &mission_id, "huge.docx");
        std::fs::remove_file(
            database
                .directory()
                .join("managed-blobs")
                .join("sha256")
                .join(&huge.sha256[..2])
                .join(&huge.sha256),
        )
        .unwrap();
        let too_large = preview(&database, &huge.artifact_id);
        assert_eq!(too_large.bytes_base64, None);
        assert_eq!(too_large.original_bytes_base64, None);
        assert_eq!(too_large.preview_error, None);
        assert_eq!(too_large.media_type.as_deref(), Some(docx_media_type));
        assert_eq!(
            too_large.unavailable_reason,
            Some(LoomArtifactPreviewUnavailableReason::TooLarge)
        );

        // An unarchived DOCX is not_archived: it is neither converted nor explained as a failure.
        let (sha256, size_bytes) = artifact_digest(&workspace.join("report.docx")).unwrap();
        database
            .connection()
            .execute(
                "INSERT INTO loom_artifact(artifact_id,plan_id,task_id,agent_run_id,
                     relative_path,sha256,size_bytes,content_type,creator_id,created_at)
                 SELECT ?1, plan_id, NULL, NULL, 'legacy-report.docx', ?2, ?3, NULL, 'local_user', ?4
                 FROM loom_plan WHERE mission_id=?5",
                params![
                    "legacy_docx_artifact",
                    &sha256,
                    size_bytes,
                    chrono::Utc::now().to_rfc3339(),
                    &mission_id
                ],
            )
            .unwrap();
        let legacy = preview(&database, "legacy_docx_artifact");
        assert_eq!(
            legacy.unavailable_reason,
            Some(LoomArtifactPreviewUnavailableReason::NotArchived)
        );
        assert_eq!(legacy.bytes_base64, None);
        assert_eq!(legacy.original_bytes_base64, None);
        assert_eq!(legacy.preview_error, None);
        assert_eq!(legacy.media_type.as_deref(), Some(docx_media_type));
    }

    /// The PPTX page path is unchanged: an unreadable package still answers through
    /// `pptxPreview`, and the verified original rides `originalBytesBase64` without ever claiming
    /// PDF bytes or a media-channel preview error.
    #[test]
    fn artifact_preview_pptx_keeps_the_page_path_and_the_archived_original() {
        use base64::Engine as _;

        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact pptx preview");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        let original = b"not an OOXML package".to_vec();
        std::fs::write(workspace.join("slides.pptx"), &original).unwrap();
        let artifact = register(&mut database, &mission_id, "slides.pptx");
        let result = artifact_preview(
            &database,
            database.directory(),
            LoomArtifactPreviewInput {
                mission_id: mission_id.clone(),
                artifact_id: artifact.artifact_id.clone(),
            },
        )
        .unwrap();
        // Whether LibreOffice is installed decides which failure status this is; both carry no
        // slides, so the assertion never depends on the machine's PATH or starts a process.
        let pptx = result
            .pptx_preview
            .expect("the PPTX page path still answers");
        assert!(
            pptx.status == "missing_dependency" || pptx.status == "conversion_failed",
            "{}",
            pptx.status
        );
        assert!(pptx.slides.is_empty());
        assert_eq!(result.bytes_base64, None);
        assert_eq!(result.media_type, None);
        assert_eq!(result.preview_error, None);
        assert_eq!(
            result.original_bytes_base64.as_deref(),
            Some(
                base64::engine::general_purpose::STANDARD
                    .encode(&original)
                    .as_str()
            )
        );
    }

    /// A verification judges the archived bytes: evidence whose workspace files were rewritten
    /// after registration still passes, and a Blob that no longer holds the recorded content fails
    /// rather than quietly falling back to the file on disk.
    #[test]
    fn passed_verification_reads_the_archived_bytes_and_refuses_a_corrupted_blob() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact archive verify");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        // The seeded evidence predates archiving: registering each path again replays its row and
        // gives it the archived bytes that still match the digest it recorded.
        let one = register(&mut database, &mission_id, "evidence_one.txt");
        let two = register(&mut database, &mission_id, "evidence_two.txt");
        assert_eq!(one.artifact_id, evidence_id("evidence_one", &mission_id));
        assert_eq!(two.artifact_id, evidence_id("evidence_two", &mission_id));

        write_workspace_file(&database, &mission_id, "evidence_one.txt", "rewritten one");
        write_workspace_file(&database, &mission_id, "evidence_two.txt", "rewritten two");
        let verified = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "verify_archived",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap();
        assert_eq!(verified.verification.result, LoomVerificationResult::Passed);
        let report_path = mission_workspace(database.connection(), &mission_id)
            .unwrap()
            .join(".loom/acceptance/task_a.md");
        let report = std::fs::read_to_string(&report_path).unwrap();
        assert!(report.contains("# acceptance ·"));
        assert!(report.contains("## Acceptance criteria"));
        assert!(report.contains("## Changes"));
        assert!(report.contains("## Screenshots and recordings"));
        let report_registration = acceptance_report_sync(
            &mut database,
            &mission_id,
            "task_a",
            &candidate.candidate_id,
        )
        .unwrap()
        .unwrap();
        assert!(
            report_registration.replayed,
            "identical acceptance report bytes replay through the artifact sha256 dedupe"
        );

        // Corrupting the archived Blob is a hard failure for the same check, and there is no
        // second Candidate to record it against: the bytes cannot be substituted by the file.
        let sha256: String = database
            .connection()
            .query_row(
                "SELECT sha256 FROM loom_artifact_snapshot WHERE artifact_id=?1",
                [&one.artifact_id],
                |row| row.get(0),
            )
            .unwrap();
        let blob = database
            .directory()
            .join("managed-blobs")
            .join("sha256")
            .join(&sha256[..2])
            .join(&sha256);
        std::fs::write(&blob, b"corrupted").unwrap();
        let error = snapshot::read_verified_bytes(
            database.connection(),
            database.directory(),
            &one.plan_id,
            &one.artifact_id,
        )
        .unwrap_err();
        assert!(
            format!("{error:#}").contains("cannot be read"),
            "assertion a corrupted Blob is not answered with other bytes: {error:#}"
        );
    }

    #[test]
    fn artifact_register_versions_a_path_without_rewriting_prior_evidence() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact versions");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "original");
        let first = register(&mut database, &mission_id, "report.md");

        write_workspace_file(&database, &mission_id, "report.md", "reviewed revision");
        let revised = register(&mut database, &mission_id, "report.md");
        assert_ne!(revised.artifact_id, first.artifact_id);
        assert_ne!(revised.sha256, first.sha256);
        assert_eq!(
            register(&mut database, &mission_id, "report.md").artifact_id,
            revised.artifact_id,
            "manual registration with no Run remains idempotent"
        );
        for (artifact, expected) in [(&first, "original"), (&revised, "reviewed revision")] {
            let preview = artifact_preview(
                &database,
                database.directory(),
                LoomArtifactPreviewInput {
                    mission_id: mission_id.clone(),
                    artifact_id: artifact.artifact_id.clone(),
                },
            )
            .unwrap();
            assert_eq!(preview.text.as_deref(), Some(expected));
            assert_eq!(preview.sha256, artifact.sha256);
        }

        // The tool boundary supplies the authenticated Run and creator. Equal bytes in a new
        // Run cannot replay an old producer's identity, including after a no-change rework.
        let producer_input = |run: &str| LoomArtifactRegisterInput {
            mission_id: mission_id.clone(),
            task_id: Some("task_a".into()),
            agent_run_id: Some(run.into()),
            relative_path: "report.md".into(),
            content_type: None,
        };
        // A producer Run may only register evidence for the Task it holds, so the delivery's claim
        // is taken first and the rework below is a real takeover of it.
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run-first", "command_one"),
        )
        .unwrap();
        let produced =
            artifact_register(&mut database, "agent_1", producer_input("run-first")).unwrap();
        let replay =
            artifact_register(&mut database, "agent_1", producer_input("run-first")).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.artifact.artifact_id, produced.artifact.artifact_id);
        // The rework is a new Run under a new claim: the first lease lapsed and the second Run took
        // the Task over, which released the old claim and advanced the fence generation.
        expire_lease(&database, &claim.claim_id);
        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run-rework", "command_two"),
        )
        .unwrap();
        assert_eq!(
            takeover.fence_generation,
            claim.fence_generation + 1,
            "assertion the rework advances the fence generation"
        );
        let next_run =
            artifact_register(&mut database, "agent_1", producer_input("run-rework")).unwrap();
        assert!(!next_run.replayed);
        assert_ne!(next_run.artifact.artifact_id, produced.artifact.artifact_id);
        assert_eq!(next_run.artifact.sha256, produced.artifact.sha256);
        assert_eq!(
            next_run.artifact.agent_run_id.as_deref(),
            Some("run-rework")
        );
        assert_eq!(next_run.artifact.task_id.as_deref(), Some("task_a"));
        assert_eq!(next_run.artifact.creator_id, "agent_1");
    }

    fn artifact_rows(database: &Database) -> i64 {
        database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact", [], |row| row.get(0))
            .unwrap()
    }

    /// The producer registration the tool boundary builds: the Run is authenticated, the Task is what
    /// the evidence claims to belong to, and the creator is who the Run acts for.
    fn producer_evidence_input(
        mission_id: &str,
        task_id: &str,
        agent_run_id: &str,
    ) -> LoomArtifactRegisterInput {
        LoomArtifactRegisterInput {
            mission_id: mission_id.into(),
            task_id: Some(task_id.into()),
            agent_run_id: Some(agent_run_id.into()),
            relative_path: "report.md".into(),
            content_type: Some("text/markdown".into()),
        }
    }

    #[test]
    fn artifact_register_from_a_live_claim_is_recorded() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact live claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "delivered bytes");

        let registered = artifact_register(
            &mut database,
            "agent_1",
            producer_evidence_input(&mission_id, "task_a", "run_one"),
        )
        .unwrap();

        assert_eq!(
            registered.artifact.agent_run_id.as_deref(),
            Some(claim.agent_run_id.as_str()),
            "assertion a fenced registration records the Run that holds the claim"
        );
        assert_eq!(
            registered.artifact.task_id.as_deref(),
            Some("task_a"),
            "assertion a fenced registration records the claimed Task"
        );
        assert_eq!(
            artifact_rows(&database),
            1,
            "assertion a live claim registers exactly one artifact"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion registering evidence leaves the holder's claim open"
        );
    }

    #[test]
    fn artifact_register_by_a_run_without_a_live_claim_is_refused() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact unclaimed");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        // RELEASED is not CLAIMED: only a live claim authorises a Run's evidence.
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "unclaimed bytes");

        let error = artifact_register(
            &mut database,
            "agent_1",
            producer_evidence_input(&mission_id, "task_a", "run_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_ABSENT,
            "assertion artifact_register_by_a_run_without_a_live_claim_is_refused"
        );
        assert_eq!(
            artifact_rows(&database),
            0,
            "assertion an unclaimed registration writes no artifact"
        );

        // A registration that names no Task binds itself to nothing, so the unfenced path that the
        // User and the main assistant use keeps working.
        let taskless = artifact_register(
            &mut database,
            "agent_1",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: Some("run_one".into()),
                relative_path: "report.md".into(),
                content_type: None,
            },
        )
        .unwrap();
        assert_eq!(
            taskless.artifact.task_id, None,
            "assertion a taskless registration binds no Task and needs no claim"
        );
        assert_eq!(
            artifact_rows(&database),
            1,
            "assertion the taskless path records its artifact"
        );
    }

    #[test]
    fn artifact_register_from_an_expired_claim_is_refused() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact expired claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "late bytes");
        expire_lease(&database, &claim.claim_id);

        let error = artifact_register(
            &mut database,
            "agent_1",
            producer_evidence_input(&mission_id, "task_a", "run_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&error),
            LOOM_CLAIM_EXPIRED,
            "assertion artifact_register_from_an_expired_claim_is_refused"
        );
        assert_eq!(
            artifact_rows(&database),
            0,
            "assertion an expired claim writes no artifact"
        );
        assert_eq!(
            open_claims(&database, "task_a"),
            1,
            "assertion a refused registration does not release the lapsed claim"
        );
    }

    #[test]
    fn artifact_register_from_a_superseded_claim_is_refused() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact superseded claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let stale = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "handed over bytes");
        // The lease lapses and another Run takes the Task over: the old claim is released and the
        // fence generation advances, so the takeover is the only live fence on the Task.
        expire_lease(&database, &stale.claim_id);
        let takeover = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_two", "command_two"),
        )
        .unwrap();
        assert_ne!(
            takeover.claim_id, stale.claim_id,
            "assertion the_takeover_writes_a_new_claim"
        );
        assert_eq!(
            takeover.fence_generation,
            stale.fence_generation + 1,
            "assertion the_takeover_advances_the_fence_generation"
        );

        // The superseded Run's own claim was released by the takeover, so its registration arrives as
        // a Run that no longer holds the Task and is refused before a byte is archived.
        let late = artifact_register(
            &mut database,
            "agent_1",
            producer_evidence_input(&mission_id, "task_a", "run_one"),
        )
        .unwrap_err();
        assert_eq!(
            command_code(&late),
            LOOM_CLAIM_ABSENT,
            "assertion artifact_register_from_a_superseded_claim_is_refused"
        );
        assert_eq!(
            artifact_rows(&database),
            0,
            "assertion a superseded producer writes no artifact"
        );

        // Only the live fence's Run registers the evidence.
        let accepted = artifact_register(
            &mut database,
            "agent_2",
            producer_evidence_input(&mission_id, "task_a", "run_two"),
        )
        .unwrap();
        assert_eq!(
            accepted.artifact.agent_run_id.as_deref(),
            Some("run_two"),
            "assertion the takeover's Run registers the evidence it holds the Task for"
        );
        assert_eq!(
            artifact_rows(&database),
            1,
            "assertion only the live fence records an artifact"
        );
    }

    #[test]
    fn artifact_register_refuses_paths_that_leave_the_workspace() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact escape");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();

        for relative_path in ["../outside.txt", "/etc/passwd"] {
            let error = artifact_register(
                &mut database,
                "local_user",
                LoomArtifactRegisterInput {
                    mission_id: mission_id.clone(),
                    task_id: None,
                    agent_run_id: None,
                    relative_path: relative_path.into(),
                    content_type: None,
                },
            )
            .unwrap_err();
            assert_eq!(
                error.downcast_ref::<LoomCommandError>().unwrap().code(),
                LOOM_ARTIFACT_PATH_REJECTED,
                "assertion {relative_path} must not resolve outside the workspace: {error}"
            );
        }
    }

    /// The race this closes: a path is resolved and proven to stay inside the workspace, then the
    /// file is swapped for a symlink pointing outside it. A by-path read would follow the replacement
    /// and hash bytes that were never validated; the digest now goes through a handle that refuses to
    /// follow a link at any component, so the swap is refused and no artifact row is written.
    #[cfg(unix)]
    #[test]
    fn a_swapped_symlink_is_refused_between_resolution_and_read() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact swap");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(
            &database,
            &mission_id,
            "report.md",
            "the bytes that were reviewed",
        );
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();

        let outside = workspace
            .parent()
            .expect("workspace has a parent")
            .join(format!(
                "loom-artifact-outside-{}.txt",
                uuid::Uuid::new_v4()
            ));
        std::fs::write(&outside, b"bytes nobody validated").unwrap();

        // Resolution happens while the path is still the reviewed regular file.
        let resolved = resolve_artifact_path(&workspace, "report.md").unwrap();
        std::fs::remove_file(workspace.join("report.md")).unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("report.md")).unwrap();

        // Reading through the already resolved path must refuse the swapped link instead of hashing
        // the file outside the workspace.
        let error = artifact_digest(&resolved).unwrap_err();
        assert!(
            error.to_string().contains("not readable"),
            "assertion the swapped link is not read: {error:#}"
        );

        // The same swap through the public command is refused, and no artifact row is created.
        let error = artifact_register(
            &mut database,
            "local_user",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: None,
                relative_path: "report.md".into(),
                content_type: None,
            },
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_ARTIFACT_PATH_REJECTED,
            "assertion a link pointing outside the workspace cannot be registered: {error}"
        );
        let rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "assertion the refused registration writes no row");

        std::fs::remove_file(&outside).unwrap();
    }

    /// The registration window itself: resolution succeeds on the reviewed file, the file is swapped
    /// for a link pointing outside the workspace, and the read that follows must refuse it. A test
    /// that swaps before calling the command only exercises the containment check, never the read.
    #[cfg(unix)]
    #[test]
    fn a_swap_inside_the_registration_window_writes_no_artifact_row() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact window");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "the reviewed bytes");
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        let outside = workspace
            .parent()
            .expect("workspace has a parent")
            .join(format!("loom-artifact-window-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&outside, b"bytes nobody validated").unwrap();

        let swapped_workspace = workspace.clone();
        let swapped_outside = outside.clone();
        artifact_swap_hook::install(Box::new(move || {
            std::fs::remove_file(swapped_workspace.join("report.md")).unwrap();
            std::os::unix::fs::symlink(&swapped_outside, swapped_workspace.join("report.md"))
                .unwrap();
        }));

        let error = artifact_register(
            &mut database,
            "local_user",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: None,
                relative_path: "report.md".into(),
                content_type: None,
            },
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_ARTIFACT_PATH_REJECTED,
            "assertion a swap inside the registration window is refused: {error}"
        );
        let rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "assertion the refused registration writes no row");

        std::fs::remove_file(&outside).unwrap();
    }

    /// Reading artifacts is scoped to one Mission's plan: another Mission registering the same
    /// relative path must not leak into this one's projection, and the digest reported is the one
    /// recorded at registration rather than anything recomputed on read.
    #[test]
    fn artifacts_list_returns_only_this_missions_registered_files() {
        let mut database = fixture();
        let first = create_mission(&mut database, "LOOM artifacts list one");
        plan_import(&mut database, plan_input(&first)).unwrap();
        write_workspace_file(&database, &first, "alpha.md", "alpha bytes");
        write_workspace_file(&database, &first, "beta.md", "beta bytes and then some");
        let alpha = register(&mut database, &first, "alpha.md");
        let beta = register(&mut database, &first, "beta.md");

        let second = create_mission(&mut database, "LOOM artifacts list two");
        // Task ids are global, so the second plan needs its own names before it can exist at all.
        let mut second_input = plan_input(&second);
        second_input.tasks = vec![task("task_c", "Task C"), task("task_d", "Task D")];
        second_input.dependencies = vec![edge("task_c", "task_d")];
        plan_import(&mut database, second_input).unwrap();
        write_workspace_file(&database, &second, "alpha.md", "another mission's alpha");
        let foreign = register(&mut database, &second, "alpha.md");

        let listed = artifacts_list(&database, &first).unwrap();
        let ids: Vec<&str> = listed
            .artifacts
            .iter()
            .map(|artifact| artifact.artifact_id.as_str())
            .collect();
        assert_eq!(
            ids.len(),
            2,
            "assertion only this mission's artifacts are listed: {ids:?}"
        );
        assert!(ids.contains(&alpha.artifact_id.as_str()));
        assert!(ids.contains(&beta.artifact_id.as_str()));
        assert!(
            !ids.contains(&foreign.artifact_id.as_str()),
            "assertion another mission's artifact never appears: {ids:?}"
        );

        let listed_alpha = listed
            .artifacts
            .iter()
            .find(|artifact| artifact.artifact_id == alpha.artifact_id)
            .unwrap();
        assert_eq!(listed_alpha.relative_path, "alpha.md");
        assert_eq!(
            listed_alpha.sha256, alpha.sha256,
            "assertion the projection reports the recorded digest"
        );
        assert_eq!(
            listed_alpha.size_bytes, 11,
            "assertion the projection reports the recorded size"
        );
        assert_eq!(listed_alpha.plan_id, alpha.plan_id);

        // Listing must report the recorded row, not something recomputed from disk: the file is
        // rewritten underneath and the projection has to keep saying what was registered.
        write_workspace_file(
            &database,
            &first,
            "alpha.md",
            "these bytes were never registered",
        );
        let after = artifacts_list(&database, &first).unwrap();
        let listed_after = after
            .artifacts
            .iter()
            .find(|artifact| artifact.artifact_id == alpha.artifact_id)
            .unwrap();
        assert_eq!(
            listed_after.sha256, alpha.sha256,
            "assertion listing never re-hashes the file"
        );
        assert_eq!(
            listed_after.size_bytes, 11,
            "assertion listing never re-measures the file"
        );
    }

    #[test]
    fn candidate_record_refuses_evidence_that_is_not_a_registered_artifact() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM evidence gate");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();

        // No seed_evidence here: the two cited ids exist only as text, which is exactly the
        // hole migration 224 closes.
        let error = candidate_record(
            &mut database,
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim),
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_NOT_FOUND,
            "assertion a candidate cannot cite an unregistered evidence id: {error}"
        );
    }

    #[test]
    fn passed_verification_is_refused_once_the_artifact_bytes_changed() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification drift");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");

        // The verdict is recorded against the registered digest; rewriting the file afterwards
        // must not be able to earn a passing verification.
        write_workspace_file(&database, &mission_id, "evidence_one.txt", "tampered");
        let error = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "verify_command",
                LoomVerificationResult::Passed,
            ),
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_HASH_MISMATCH,
            "assertion a passing verification re-reads the bytes: {error}"
        );
        let verifications: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_verification", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            verifications, 0,
            "assertion the refused write stored nothing"
        );
    }

    #[test]
    fn failed_verification_is_still_recordable_over_changed_bytes() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification failed");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        write_workspace_file(&database, &mission_id, "evidence_one.txt", "tampered");

        // The verification axis is the "are the bytes good" axis: recording a failure must stay
        // possible, otherwise a reviewer could not report the drift it just discovered.
        let recorded = verification_record(
            &mut database,
            verification_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "verify_command",
                LoomVerificationResult::Failed,
            ),
        )
        .unwrap();
        assert_eq!(
            recorded.candidate_verification_status,
            LoomVerificationStatus::Failed,
            "assertion a failed verification is recorded as failed"
        );
    }

    #[test]
    fn recorded_artifacts_cannot_be_rewritten_or_deleted() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact immutable");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "original");
        let artifact = register(&mut database, &mission_id, "report.md");

        // A valid but different digest, so the CHECK(length(sha256)=64) cannot be what rejects it:
        // only the immutability trigger can.
        let other_digest = "f".repeat(64);
        let update = database.connection().execute(
            "UPDATE loom_artifact SET sha256=?2 WHERE artifact_id=?1",
            params![&artifact.artifact_id, &other_digest],
        );
        assert!(
            update.is_err(),
            "assertion an artifact digest cannot be rewritten"
        );
        let stored: String = database
            .connection()
            .query_row(
                "SELECT sha256 FROM loom_artifact WHERE artifact_id=?1",
                [&artifact.artifact_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            stored, artifact.sha256,
            "assertion the refused update changed nothing"
        );
        let delete = database.connection().execute(
            "DELETE FROM loom_artifact WHERE artifact_id=?1",
            [&artifact.artifact_id],
        );
        assert!(
            delete.is_err(),
            "assertion an artifact cannot be deleted while its plan exists"
        );
        let replace = database.connection().execute(
            "INSERT OR REPLACE INTO loom_artifact(artifact_id,plan_id,task_id,agent_run_id,
                 relative_path,sha256,size_bytes,content_type,creator_id,created_at)
             VALUES(?1,?2,NULL,NULL,'report.md',?3,1,NULL,'local_user','now')",
            params![&artifact.artifact_id, &artifact.plan_id, &artifact.sha256],
        );
        assert!(
            replace.is_err(),
            "assertion an artifact cannot be replaced in place"
        );
    }

    #[test]
    fn artifact_rowid_collision_cannot_replace_a_recorded_artifact() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact rowid");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        write_workspace_file(&database, &mission_id, "report.md", "original");
        let artifact = register(&mut database, &mission_id, "report.md");
        let rowid: i64 = database
            .connection()
            .query_row(
                "SELECT rowid FROM loom_artifact WHERE artifact_id=?1",
                [&artifact.artifact_id],
                |row| row.get(0),
            )
            .unwrap();

        // A different id and a different path, but the same rowid: only the explicit-rowid guard
        // in the INSERT trigger can refuse this one.
        let replaced = database.connection().execute(
            "INSERT INTO loom_artifact(rowid,artifact_id,plan_id,task_id,agent_run_id,
                 relative_path,sha256,size_bytes,content_type,creator_id,created_at)
             VALUES(?1,'artifact_other',?2,NULL,NULL,'other.md',?3,10,NULL,'local_user','now')",
            params![rowid, &artifact.plan_id, "a".repeat(64)],
        );
        assert!(
            replaced.is_err(),
            "assertion an explicit rowid cannot replace a recorded artifact"
        );
        let rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 1, "assertion the refused replace wrote nothing");
    }

    #[test]
    fn passed_verification_checks_the_candidates_own_evidence_when_the_request_lists_none() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM candidate evidence gate");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        // The desktop UI records a verification without listing evidenceIds; the Candidate's own
        // evidence is what has to be re-read.
        write_workspace_file(&database, &mission_id, "evidence_one.txt", "tampered");

        let mut input = verification_input(
            &mission_id,
            "task_a",
            &candidate.candidate_id,
            "verify_command",
            LoomVerificationResult::Passed,
        );
        input.evidence_ids = Vec::new();
        let error = verification_record(&mut database, input).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_HASH_MISMATCH,
            "assertion omitting evidenceIds must not skip the Candidate's evidence: {error}"
        );
    }

    /// A file that cannot be re-read is not the same finding as a file whose bytes differ: the
    /// first says something moved, the second says something changed. They carry different codes
    /// because they call for different repairs.
    #[test]
    fn a_vanished_evidence_file_is_unreadable_rather_than_a_hash_mismatch() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM evidence vanished");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        std::fs::remove_file(workspace.join("evidence_one.txt")).unwrap();

        let mut input = verification_input(
            &mission_id,
            "task_a",
            &candidate.candidate_id,
            "verify_command",
            LoomVerificationResult::Passed,
        );
        input.evidence_ids = Vec::new();
        let error = verification_record(&mut database, input).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_UNREADABLE,
            "assertion a missing evidence file is reported as unreadable: {error}"
        );
    }

    /// The ancestors matter as much as the leaf: replacing a directory inside the workspace with a
    /// symlink to an outside directory would redirect the whole resolved path if the open followed
    /// links anywhere along the way.
    #[cfg(unix)]
    #[test]
    fn a_swapped_parent_directory_is_refused_inside_the_registration_window() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM artifact parent swap");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        std::fs::create_dir_all(workspace.join("reports")).unwrap();
        std::fs::write(workspace.join("reports/report.md"), b"the reviewed bytes").unwrap();
        let outside = workspace
            .parent()
            .expect("workspace has a parent")
            .join(format!("loom-outside-dir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("report.md"), b"bytes nobody validated").unwrap();

        let swapped_workspace = workspace.clone();
        let swapped_outside = outside.clone();
        artifact_swap_hook::install(Box::new(move || {
            std::fs::rename(
                swapped_workspace.join("reports"),
                swapped_workspace.join("reports-moved"),
            )
            .unwrap();
            std::os::unix::fs::symlink(&swapped_outside, swapped_workspace.join("reports"))
                .unwrap();
        }));

        let error = artifact_register(
            &mut database,
            "local_user",
            LoomArtifactRegisterInput {
                mission_id: mission_id.clone(),
                task_id: None,
                agent_run_id: None,
                relative_path: "reports/report.md".into(),
                content_type: None,
            },
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_ARTIFACT_PATH_REJECTED,
            "assertion a swapped parent directory is refused: {error}"
        );
        let rows: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_artifact", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "assertion the refused registration writes no row");

        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn passed_verification_cannot_substitute_intact_evidence_for_tampered_evidence() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM evidence substitution");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        write_workspace_file(&database, &mission_id, "clean.txt", "untouched");
        let clean = register(&mut database, &mission_id, "clean.txt");
        write_workspace_file(&database, &mission_id, "evidence_one.txt", "tampered");

        // Citing one intact artifact does not excuse the Candidate's tampered one.
        let mut input = verification_input(
            &mission_id,
            "task_a",
            &candidate.candidate_id,
            "verify_command",
            LoomVerificationResult::Passed,
        );
        input.evidence_ids = vec![clean.artifact_id.clone()];
        let error = verification_record(&mut database, input).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_HASH_MISMATCH,
            "assertion an intact artifact cannot stand in for a tampered one: {error}"
        );
    }

    /// The review judges a submission against the criteria the plan was imported with. That is only
    /// sound while the snapshot cannot move, so pin it: a second import is refused, and the stored
    /// criteria text is the one the candidate was submitted under.
    #[test]
    fn the_acceptance_criteria_snapshot_cannot_drift_under_a_recorded_candidate() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM criteria freeze");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let before: String = database
            .connection()
            .query_row(
                "SELECT acceptance_criteria_json FROM loom_task WHERE task_id='task_a'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        // A second plan for the same Mission is the only path that could replace the criteria.
        let error = plan_import(&mut database, plan_input(&mission_id)).unwrap_err();
        assert_eq!(
            rejection_code(&error),
            LOOM_PLAN_EXISTS,
            "assertion a Mission keeps exactly one plan: {error}"
        );
        let after: String = database
            .connection()
            .query_row(
                "SELECT acceptance_criteria_json FROM loom_task WHERE task_id='task_a'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(before, after, "assertion the criteria snapshot never moves");

        // A review recorded after the refused import still answers against the same snapshot.
        let review = review_record(
            &mut database,
            review_input(
                &mission_id,
                "task_a",
                &candidate.candidate_id,
                "command_freeze",
                LoomReviewVerdict::Accepted,
                "the frozen snapshot still answers both criteria",
                vec![
                    criterion_result("criterion_one", true),
                    criterion_result("criterion_two", true),
                ],
            ),
        )
        .unwrap();
        assert_eq!(review.review.verdict, LoomReviewVerdict::Accepted);
    }

    /// A criterion result travels to the browser, where both keys are required. Serialising must
    /// always emit them, including the empty list and the absent note, or the shared contract
    /// would be reading undefined where it expects a value.
    #[test]
    fn a_criterion_result_always_serialises_its_optional_keys() {
        let value = serde_json::to_value(LoomAcceptanceCriterionResult {
            criterion_id: "criterion_one".into(),
            satisfied: true,
            evidence_ids: Vec::new(),
            note: None,
        })
        .unwrap();
        assert_eq!(
            value["evidenceIds"],
            serde_json::json!([]),
            "assertion an empty evidence list is still written"
        );
        assert!(
            value.get("note").is_some_and(serde_json::Value::is_null),
            "assertion an absent note is written as null, not omitted: {value}"
        );
    }

    /// The same swap the registration window guards against, one step later: the file is replaced
    /// while a passing verification is re-reading it. It has to be reported as unreadable, because
    /// no comparison over bytes ever happened.
    #[cfg(unix)]
    #[test]
    fn a_swap_inside_the_verification_window_is_unreadable_not_a_mismatch() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM verification window");
        let candidate = submitted_candidate(&mut database, plan_input(&mission_id), "task_a");
        let workspace = mission_workspace(database.connection(), &mission_id).unwrap();
        let outside = workspace
            .parent()
            .expect("workspace has a parent")
            .join(format!("loom-verify-window-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&outside, b"bytes nobody validated").unwrap();

        let swapped_workspace = workspace.clone();
        let swapped_outside = outside.clone();
        artifact_swap_hook::install(Box::new(move || {
            let target = swapped_workspace.join("evidence_one.txt");
            std::fs::remove_file(&target).unwrap();
            std::os::unix::fs::symlink(&swapped_outside, &target).unwrap();
        }));

        let mut input = verification_input(
            &mission_id,
            "task_a",
            &candidate.candidate_id,
            "verify_command",
            LoomVerificationResult::Passed,
        );
        input.evidence_ids = Vec::new();
        let error = verification_record(&mut database, input).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_UNREADABLE,
            "assertion a swap during re-reading is not reported as a hash mismatch: {error}"
        );
        let verifications: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM loom_verification", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            verifications, 0,
            "assertion the refused verification stored nothing"
        );

        std::fs::remove_file(&outside).unwrap();
    }

    #[test]
    fn passed_verification_without_any_evidence_is_refused() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM evidence required");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let mut candidate_input =
            candidate_input_for(&mission_id, "task_a", "run_one", "command_two", &claim);
        candidate_input.evidence_ids = Vec::new();
        let candidate = candidate_record(&mut database, candidate_input).unwrap();

        let mut input = verification_input(
            &mission_id,
            "task_a",
            &candidate.candidate_id,
            "verify_command",
            LoomVerificationResult::Passed,
        );
        input.evidence_ids = Vec::new();
        let error = verification_record(&mut database, input).unwrap_err();
        assert_eq!(
            error.downcast_ref::<LoomCommandError>().unwrap().code(),
            LOOM_EVIDENCE_NOT_FOUND,
            "assertion a passing verification needs something to re-read: {error}"
        );
    }

    /// Guard: LOOM keeps exactly one scheduling authority. A Task is bound to a Run only by the
    /// `loom_claim` row [`claim_acquire`] writes, and every dispatch decision is recorded in the
    /// permanent `loom_control_dispatch` ledger. The dormant V2 coordinator modules
    /// (`loom-protocol/src/v2_coordinator.rs`, its replay and `loom/v2_coordinator_adapter.rs`) were
    /// a third scheduler with their own event ledger and their own replay clock; they are deleted,
    /// so this test fails if a second ledger comes back or if a dispatch stops hanging off the Task
    /// table the claim already owns.
    #[test]
    fn coordinator_contract_is_owned_by_loom_claim_and_dispatch_ledger() {
        fn count(database: &Database, sql: &str) -> i64 {
            database
                .connection()
                .query_row(sql, [], |row| row.get(0))
                .unwrap()
        }

        /// The parent tables of one foreign key, once per constraint: a composite key reports one
        /// row per column, so the names are deduplicated.
        fn parent_tables(database: &Database, table: &str) -> Vec<String> {
            let connection = database.connection();
            let mut statement = connection
                .prepare(&format!("PRAGMA foreign_key_list({table})"))
                .unwrap();
            let mut parents = statement
                .query_map([], |row| row.get::<_, String>(2))
                .unwrap()
                .collect::<rusqlite::Result<Vec<String>>>()
                .unwrap();
            parents.sort();
            parents.dedup();
            parents
        }

        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM single scheduling authority");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();

        // No second scheduler left a ledger behind: nothing else may carry the coordinator shape,
        // so reintroducing one makes this test name it instead of quietly accepting it.
        let foreign_objects = {
            let connection = database.connection();
            let mut statement = connection
                .prepare(
                    "SELECT type || ':' || name FROM sqlite_master
                     WHERE type IN ('table','view','trigger')
                       AND (instr(name,'coordinator') > 0 OR instr(name,'v2_') > 0)
                     ORDER BY name",
                )
                .unwrap();
            statement
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<String>>>()
                .unwrap()
        };
        assert!(
            foreign_objects.is_empty(),
            "assertion no_second_scheduler_ledger: {foreign_objects:?}"
        );

        // Both authorities hang off the same Task table, so a dispatch cannot be tracked in a
        // private copy of the plan.
        assert_eq!(
            parent_tables(&database, "loom_claim"),
            vec!["loom_task".to_string()],
            "assertion the_claim_hangs_off_loom_task"
        );
        assert_eq!(
            parent_tables(&database, "loom_control_dispatch"),
            vec!["loom_task".to_string()],
            "assertion the_dispatch_ledger_hangs_off_loom_task"
        );

        // Scheduling starts at the claim: a released Task holds no claim and dispatches nothing.
        assert_eq!(
            count(
                &database,
                "SELECT COUNT(*) FROM loom_claim WHERE task_id='task_a'"
            ),
            0,
            "assertion a_released_task_holds_no_claim"
        );
        assert_eq!(
            count(&database, "SELECT COUNT(*) FROM loom_control_dispatch"),
            0,
            "assertion a_plan_without_a_claim_dispatches_nothing"
        );

        // The claim write is the Run binding and the fence source, and it never writes a dispatch
        // row itself: the dispatch ledger belongs to the scheduling line, which needs the claim.
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        assert_eq!(
            claim.fence_generation, 1,
            "assertion the_claim_hands_out_the_first_fence_generation"
        );
        assert_eq!(
            count(
                &database,
                "SELECT COUNT(*) FROM loom_claim WHERE task_id='task_a' AND released_at IS NULL"
            ),
            1,
            "assertion the_claim_path_writes_loom_claim"
        );
        assert_eq!(
            count(&database, "SELECT COUNT(*) FROM loom_control_dispatch"),
            0,
            "assertion a_claim_alone_writes_no_dispatch"
        );

        // The ledger is permanent and identity-stable, so no second scheduler can re-purpose a row
        // it did not write. One synthetic row is inserted to meet the same guards the real dispatch
        // lane meets: the delete guard needs a parent Task, and a row's identity never moves.
        let plan_id: String = database
            .connection()
            .query_row(
                "SELECT plan_id FROM loom_plan WHERE mission_id=?1",
                [mission_id.as_str()],
                |row| row.get(0),
            )
            .unwrap();
        let connection = database.connection();
        connection
            .execute(
                "INSERT INTO loom_control_dispatch(dispatch_id,plan_id,task_id,kind,candidate_id,
                     policy_revision,recipient_agent_id,delivery_id,status,reason,dedupe_key,
                     created_at,updated_at)
                 VALUES('dispatch_guard',?1,'task_a','EXECUTE',NULL,1,'agent_1',NULL,'WAITING',
                        NULL,'dedupe_guard','2026-11-19T00:00:00Z','2026-11-19T00:00:00Z')",
                [plan_id.as_str()],
            )
            .unwrap();
        let deleted = connection.execute(
            "DELETE FROM loom_control_dispatch WHERE dispatch_id='dispatch_guard'",
            [],
        );
        assert!(
            deleted.is_err(),
            "assertion a_dispatch_row_is_a_permanent_ledger_record: {deleted:?}"
        );
        let rewritten = connection.execute(
            "UPDATE loom_control_dispatch SET dedupe_key='dedupe_other'
             WHERE dispatch_id='dispatch_guard'",
            [],
        );
        assert!(
            rewritten.is_err(),
            "assertion a_dispatch_identity_cannot_be_rewritten: {rewritten:?}"
        );
        // Only the lifecycle columns move, which is exactly how the scheduling line walks a row.
        connection
            .execute(
                "UPDATE loom_control_dispatch SET status='DISPATCHED',
                        updated_at='2026-11-19T00:01:00Z' WHERE dispatch_id='dispatch_guard'",
                [],
            )
            .unwrap();
        assert_eq!(
            count(
                &database,
                "SELECT COUNT(*) FROM loom_control_dispatch WHERE status='DISPATCHED'"
            ),
            1,
            "assertion only_the_dispatch_lifecycle_columns_move"
        );
    }

    /// S2-1（ACCP `reconcileProject`）：未释放且租约已过期的 claim → 写 released_at（fence 不动）、
    /// 仍未投递的 Task 置 BLOCKED 并写 blocked_reason，同时落一条领域事件。
    #[test]
    fn reclaim_releases_an_expired_claim_and_blocks_its_task() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM reclaim lost claim");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        expire_lease(&database, &claim.claim_id);

        let receipt = reclaim_lost_claims(&mut database, &mission_id).unwrap();

        assert_eq!(
            receipt.mission_id, mission_id,
            "assertion reclaim_receipt_echoes_the_mission_it_swept"
        );
        assert_eq!(
            receipt.reclaimed.len(),
            1,
            "assertion one expired open claim is the one thing a sweep reclaims"
        );
        let reclaimed = &receipt.reclaimed[0];
        assert_eq!(reclaimed.claim_id, claim.claim_id);
        assert_eq!(reclaimed.task_id, "task_a");
        assert_eq!(reclaimed.agent_run_id, "run_one");
        assert_eq!(
            reclaimed.fence_generation, claim.fence_generation,
            "assertion reclaiming never advances the fence; the next takeover does"
        );
        assert_eq!(
            claim_lease(&database, &claim.claim_id),
            "2000-01-01T00:00:00+00:00",
            "assertion reclaiming never rewrites the lease it already judged as lost"
        );
        assert_eq!(
            released_at(&database, &claim.claim_id),
            Some(receipt.evaluated_at.clone()),
            "assertion the lost claim is released at the sweep instant"
        );
        assert!(reclaimed.task_blocked);
        assert_eq!(
            task_status(&database, "task_a"),
            "BLOCKED",
            "assertion a Task whose executor lost authority stops being claimable work"
        );
        assert_eq!(
            blocked_reason(&database, "task_a").as_deref(),
            Some(LOOM_EXECUTION_AUTHORITY_LOST),
            "assertion the Task records why it is blocked"
        );
        assert_eq!(
            task_revision(&database, "task_a"),
            3,
            "assertion the block advances the Task revision exactly once"
        );
        assert_eq!(
            domain_events(&database, LOOM_EXECUTION_AUTHORITY_LOST, "task_a"),
            1,
            "assertion the release is one domain event, not a silent ledger write"
        );
    }

    /// S2-2：幂等——同一 Mission 再扫一次不产生任何新写入。
    #[test]
    fn reclaim_is_idempotent_and_replays_as_an_empty_sweep() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM reclaim replay");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        expire_lease(&database, &claim.claim_id);

        let first = reclaim_lost_claims(&mut database, &mission_id).unwrap();
        let second = reclaim_lost_claims(&mut database, &mission_id).unwrap();

        assert_eq!(first.reclaimed.len(), 1);
        assert_eq!(
            second.reclaimed,
            Vec::new(),
            "assertion a released claim is never reclaimed a second time"
        );
        assert_eq!(
            released_at(&database, &claim.claim_id),
            Some(first.evaluated_at),
            "assertion the replay leaves the original release instant untouched"
        );
        assert_eq!(
            task_revision(&database, "task_a"),
            3,
            "assertion the replay does not advance the Task revision again"
        );
        assert_eq!(
            blocked_reason(&database, "task_a").as_deref(),
            Some(LOOM_EXECUTION_AUTHORITY_LOST)
        );
        assert_eq!(
            domain_events(&database, LOOM_EXECUTION_AUTHORITY_LOST, "task_a"),
            1,
            "assertion the replay writes no second domain event"
        );
    }

    /// S2-3：活租约属于持有者，扫描不得回收。
    #[test]
    fn reclaim_leaves_a_live_lease_to_its_holder() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM reclaim live lease");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();

        let receipt = reclaim_lost_claims(&mut database, &mission_id).unwrap();

        assert_eq!(receipt.reclaimed, Vec::new());
        assert_eq!(
            released_at(&database, &claim.claim_id),
            None,
            "assertion a live lease is never released under its holder"
        );
        assert_eq!(
            task_status(&database, "task_a"),
            "READY",
            "assertion a Task with a live claim stays claimable"
        );
        assert_eq!(
            domain_events(&database, LOOM_EXECUTION_AUTHORITY_LOST, "task_a"),
            0
        );
    }

    /// S2-4：已释放的 claim 不再算失权，释放时刻保留原值。
    #[test]
    fn reclaim_never_rewrites_a_released_claim() {
        let mut database = fixture();
        let mission_id = create_mission(&mut database, "LOOM reclaim released");
        plan_import(&mut database, plan_input(&mission_id)).unwrap();
        task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
        let claim = claim_acquire(
            &mut database,
            claim_input(&mission_id, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        database
            .connection()
            .execute(
                "UPDATE loom_claim SET released_at='2026-01-01T00:00:00+00:00' WHERE claim_id=?1",
                [&claim.claim_id],
            )
            .unwrap();
        expire_lease(&database, &claim.claim_id);

        let receipt = reclaim_lost_claims(&mut database, &mission_id).unwrap();

        assert_eq!(receipt.reclaimed, Vec::new());
        assert_eq!(
            released_at(&database, &claim.claim_id).as_deref(),
            Some("2026-01-01T00:00:00+00:00"),
            "assertion a conclusion already recorded is never restamped"
        );
        assert_eq!(task_status(&database, "task_a"), "READY");
    }

    /// S2-5：只碰本 Mission；没有计划的 Mission 是空扫描而不是报错。
    #[test]
    fn reclaim_stays_inside_the_mission() {
        let mut database = fixture();
        let first = create_mission(&mut database, "LOOM reclaim scope one");
        let second = create_mission(&mut database, "LOOM reclaim scope two");
        plan_import(&mut database, plan_input(&first)).unwrap();
        task_release(&mut database, release_input(&first, "task_a")).unwrap();
        // Task ids are global in `loom_task`, so the second Mission's plan carries its own id.
        let mut other_plan = plan_input(&second);
        other_plan.tasks = vec![task("task_c", "Task C")];
        other_plan.dependencies = Vec::new();
        plan_import(&mut database, other_plan).unwrap();
        task_release(&mut database, release_input(&second, "task_c")).unwrap();
        let first_claim = claim_acquire(
            &mut database,
            claim_input(&first, "task_a", "run_one", "command_one"),
        )
        .unwrap();
        let second_claim = claim_acquire(
            &mut database,
            claim_input(&second, "task_c", "run_two", "command_two"),
        )
        .unwrap();
        expire_lease(&database, &first_claim.claim_id);
        expire_lease(&database, &second_claim.claim_id);

        let receipt = reclaim_lost_claims(&mut database, &first).unwrap();

        assert_eq!(receipt.reclaimed.len(), 1);
        assert_eq!(receipt.reclaimed[0].claim_id, first_claim.claim_id);
        assert_eq!(
            released_at(&database, &first_claim.claim_id).is_some(),
            true,
            "assertion the swept Mission's lost claim is released"
        );
        assert_eq!(
            released_at(&database, &second_claim.claim_id),
            None,
            "assertion another Mission's lost claim is not this sweep's business"
        );
        let mission_task_status =
            |database: &Database, mission_id: &str, task_id: &str| -> String {
                database
                    .connection()
                    .query_row(
                        "SELECT task.status FROM loom_task AS task
                     JOIN loom_plan AS plan ON plan.plan_id=task.plan_id
                     WHERE plan.mission_id=?1 AND task.task_id=?2",
                        params![mission_id, task_id],
                        |row| row.get(0),
                    )
                    .unwrap()
            };
        assert_eq!(
            mission_task_status(&database, &first, "task_a"),
            "BLOCKED",
            "assertion the swept Mission's Task is blocked for the lost authority"
        );
        assert_eq!(
            mission_task_status(&database, &second, "task_c"),
            "READY",
            "assertion the other Mission's Task is left exactly as it was"
        );

        let unplanned = create_mission(&mut database, "LOOM reclaim unplanned");
        assert_eq!(
            reclaim_lost_claims(&mut database, &unplanned)
                .unwrap()
                .reclaimed,
            Vec::new(),
            "assertion a Mission without a Plan sweeps to nothing instead of failing"
        );
    }

    /// ACCP `reconcileProject` 只关闭仍 `RUNNING` 的 Run：已交付待审（IN_REVIEW）、已验收（DONE）
    /// 或已取消（CANCELED）的 Task 不是丢失的 Run，回收 claim 不得回退它的状态与判定。
    #[test]
    fn reclaim_never_blocks_a_task_that_already_reached_a_conclusion() {
        for status in ["IN_REVIEW", "DONE", "CANCELED"] {
            let mut database = fixture();
            let mission_id = create_mission(&mut database, "LOOM reclaim concluded");
            plan_import(&mut database, plan_input(&mission_id)).unwrap();
            task_release(&mut database, release_input(&mission_id, "task_a")).unwrap();
            let claim = claim_acquire(
                &mut database,
                claim_input(&mission_id, "task_a", "run_one", "command_one"),
            )
            .unwrap();
            database
                .connection()
                .execute(
                    "UPDATE loom_task SET status=?1, blocked_reason='stage review: kept'
                     WHERE task_id='task_a'",
                    [status],
                )
                .unwrap();
            expire_lease(&database, &claim.claim_id);

            let receipt = reclaim_lost_claims(&mut database, &mission_id).unwrap();

            assert_eq!(receipt.reclaimed.len(), 1);
            assert!(
                !receipt.reclaimed[0].task_blocked,
                "assertion a concluded {status} Task is not reported as blocked by reclaim"
            );
            assert_eq!(
                task_status(&database, "task_a"),
                status,
                "assertion reclaim never rolls a concluded Task back to BLOCKED"
            );
            assert_eq!(
                blocked_reason(&database, "task_a").as_deref(),
                Some("stage review: kept"),
                "assertion reclaim does not overwrite an existing blocked reason"
            );
            assert_eq!(
                released_at(&database, &claim.claim_id).is_some(),
                true,
                "assertion the expired claim itself is still released"
            );
        }
    }
}
