use super::*;
use chrono::{DateTime, Utc};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LoomRecoveryReceipt {
    pub task_id: String,
    pub attempt_id: String,
    pub request_epoch: String,
    pub action: String,
    pub tries: i64,
    pub recovery_tries: i64,
    pub blocked: bool,
    pub progress_at: Option<String>,
    pub observed_at: String,
    pub next_at: String,
    pub reason_code: Option<String>,
    pub stopped_at: Option<String>,
}

impl LoomRecoveryReceipt {
    /// Upstream: a receipt whose `nextAt` is still in the future defers a new observation.
    /// An unreadable instant is not "long past": it simply stops deferring, never aborts.
    pub(crate) fn defers(&self, now: DateTime<Utc>) -> bool {
        DateTime::parse_from_rfc3339(&self.next_at).is_ok_and(|next| next > now)
    }
}

/// Upstream `tries = action === 'stalled' ? 0 : (previous?.result?.tries ?? 0) + 1`.
/// A `stalled` receipt resets the Attempt counter because the stop itself is a new
/// observation, while every other action spends one more try of the same Attempt.
pub(crate) fn next_watchdog_tries(previous: Option<i64>, action: &str) -> i64 {
    if action == "stalled" {
        0
    } else {
        previous.unwrap_or(0) + 1
    }
}

/// Upstream `recoveryTries = (previous?.result?.recoveryTries ?? 0) + (action ===
/// 'recover_stall' ? 1 : 0)`: only an actual replay spends the automatic recovery budget.
pub(crate) fn next_recovery_tries(previous: Option<i64>, action: &str) -> i64 {
    previous.unwrap_or(0) + i64::from(action == "recover_stall")
}

/// Upstream `nextAt = now + Math.min(15, 2 ** tries) * 60_000`: minutes 1, 2, 4, 8, then a
/// 15-minute ceiling, so a retry storm can never exceed one observation per 15 minutes.
pub(crate) fn watchdog_next_at(now: DateTime<Utc>, tries: i64) -> DateTime<Utc> {
    let minutes = (1_i64 << tries.clamp(0, 4)).min(15);
    now + chrono::Duration::minutes(minutes)
}

/// Upstream literals in the `wait` branch: `task.status === 'blocked' ? 60_000 : 5 * 60_000`.
/// A wait is not a repair attempt, so it must not fall through to the exponential budget.
pub(super) const WATCHDOG_WAIT_BLOCKED_MINUTES: i64 = 1;
pub(super) const WATCHDOG_WAIT_MINUTES: i64 = 5;

/// Upstream `nextAt = now + (task.status === 'blocked' ? 60_000 : 5 * 60_000)` for `wait`:
/// a progressing or human-owned Task is simply re-observed later.
pub(crate) fn watchdog_wait_next_at(now: DateTime<Utc>, blocked: bool) -> DateTime<Utc> {
    let minutes = if blocked {
        WATCHDOG_WAIT_BLOCKED_MINUTES
    } else {
        WATCHDOG_WAIT_MINUTES
    };
    now + chrono::Duration::minutes(minutes)
}

/// Upstream `exhausted = tries > WATCHDOG_MAX_RECOVERIES || (action === 'recover_stall' &&
/// budget.count >= WATCHDOG_MAX_RECOVERIES)`, with the budget summed over the epoch.
pub(crate) fn recovery_exhausted(tries: i64, action: &str, budget: i64) -> bool {
    let max = crate::loom::watchdog::WATCHDOG_MAX_RECOVERIES;
    tries > max || (action == "recover_stall" && budget >= max)
}

pub(crate) fn recovery_receipt(
    connection: &Connection,
    task_id: &str,
    attempt_id: &str,
    request_epoch: &str,
) -> rusqlite::Result<Option<LoomRecoveryReceipt>> {
    connection
        .query_row(
            "SELECT task_id,attempt_id,request_epoch,action,tries,recovery_tries,blocked,
                    progress_at,observed_at,next_at,reason_code,stopped_at
             FROM loom_task_recovery
             WHERE task_id=?1 AND attempt_id=?2 AND request_epoch=?3",
            params![task_id, attempt_id, request_epoch],
            |row| {
                Ok(LoomRecoveryReceipt {
                    task_id: row.get(0)?,
                    attempt_id: row.get(1)?,
                    request_epoch: row.get(2)?,
                    action: row.get(3)?,
                    tries: row.get(4)?,
                    recovery_tries: row.get(5)?,
                    blocked: row.get(6)?,
                    progress_at: row.get(7)?,
                    observed_at: row.get(8)?,
                    next_at: row.get(9)?,
                    reason_code: row.get(10)?,
                    stopped_at: row.get(11)?,
                })
            },
        )
        .optional()
}

/// The spent automatic-recovery budget of one Task and source Event, summed across its
/// Attempts exactly like the upstream budget query.
pub(crate) fn recovery_budget(
    connection: &Connection,
    task_id: &str,
    request_epoch: &str,
) -> rusqlite::Result<i64> {
    connection.query_row(
        "SELECT COALESCE(SUM(recovery_tries),0) FROM loom_task_recovery
         WHERE task_id=?1 AND request_epoch=?2",
        params![task_id, request_epoch],
        |row| row.get(0),
    )
}

/// One watchdog observation of one Attempt: everything the ledger has to persist about a single
/// pass. The `wait` branch spends nothing and keeps the previous `action`/`tries`/
/// `recoveryTries`; a blocked observation also carries the Attempt's watchdog state
/// (`reasonCode`/`stoppedAt`), while a non-blocked one leaves whatever an earlier hold recorded
/// alone.
pub(crate) struct WatchdogObservation<'a> {
    pub task_id: &'a str,
    pub attempt_id: &'a str,
    pub request_epoch: &'a str,
    pub action: &'a str,
    pub blocked: bool,
    pub progress_at: Option<&'a str>,
    /// The upstream `reasonCode` of the hold this observation applied, when it applied one.
    pub reason_code: Option<&'a str>,
    /// The instant the stop was requested. Only the observation that first requests it states it;
    /// a later escalation (`stop_timeout`) keeps the stored one, so the five-minute window is
    /// measured from the real request.
    pub stopped_at: Option<&'a str>,
    pub now: DateTime<Utc>,
}

/// Observe one Task once: read the durable previous receipt, derive `tries`,
/// `recoveryTries` and `nextAt` with the upstream arithmetic, then persist the receipt.
/// The write is an upsert on the upstream event identity, so a restarted Core continues the
/// recorded spend instead of resetting it.
///
/// `wait` is the upstream branch that does not spend anything: the receipt keeps the recorded
/// `action`, `tries` and `recoveryTries`, refreshes `observedAt`/`progressAt`, and stores
/// `nextAt = now + (blocked ? 1 : 5) minutes`. `blocked` is this observation's blocked fact —
/// for a wait that is the Task's current blocked status, for every other action it is the
/// decision's `blocked` result. A wait therefore never consumes the budget and never rewrites a
/// recorded `stalled`/`reconcile` action, exactly like the upstream `ON CONFLICT` result merge.
#[allow(dead_code)]
pub(crate) fn record_watchdog_recovery(
    connection: &Connection,
    task_id: &str,
    attempt_id: &str,
    request_epoch: &str,
    action: &str,
    blocked: bool,
    progress_at: Option<&str>,
    now: DateTime<Utc>,
) -> rusqlite::Result<LoomRecoveryReceipt> {
    record_watchdog_observation(
        connection,
        WatchdogObservation {
            task_id,
            attempt_id,
            request_epoch,
            action,
            blocked,
            progress_at,
            reason_code: None,
            stopped_at: None,
            now,
        },
    )
}

pub(crate) fn record_watchdog_observation(
    connection: &Connection,
    observation: WatchdogObservation<'_>,
) -> rusqlite::Result<LoomRecoveryReceipt> {
    let WatchdogObservation {
        task_id,
        attempt_id,
        request_epoch,
        action,
        blocked,
        progress_at,
        reason_code,
        stopped_at,
        now,
    } = observation;
    let previous = recovery_receipt(connection, task_id, attempt_id, request_epoch)?;
    let waiting = action == "wait";
    // Upstream `action: previous?.result?.action ?? 'wait'`.
    let recorded_action = if waiting {
        previous
            .as_ref()
            .map_or_else(|| "wait".to_string(), |prior| prior.action.clone())
    } else {
        action.to_string()
    };
    // Upstream leaves `tries`/`recoveryTries` untouched while waiting.
    let tries = if waiting {
        previous.as_ref().map_or(0, |prior| prior.tries)
    } else {
        next_watchdog_tries(previous.as_ref().map(|prior| prior.tries), action)
    };
    let recovery_tries = if waiting {
        previous.as_ref().map_or(0, |prior| prior.recovery_tries)
    } else {
        next_recovery_tries(previous.as_ref().map(|prior| prior.recovery_tries), action)
    };
    let next_at = if waiting {
        watchdog_wait_next_at(now, blocked)
    } else {
        watchdog_next_at(now, tries)
    };
    // Upstream `attempt.output = output || {watchdog: {...}}`: only an observation that applies a
    // hold rewrites the Attempt's watchdog state, so a plain wait or a reconcile keeps it.
    let previous_reason = previous
        .as_ref()
        .and_then(|prior| prior.reason_code.clone());
    let previous_stopped_at = previous.as_ref().and_then(|prior| prior.stopped_at.clone());
    let receipt = LoomRecoveryReceipt {
        task_id: task_id.to_string(),
        attempt_id: attempt_id.to_string(),
        request_epoch: request_epoch.to_string(),
        action: recorded_action,
        tries,
        recovery_tries,
        blocked,
        progress_at: progress_at.map(str::to_string),
        observed_at: now.to_rfc3339(),
        next_at: next_at.to_rfc3339(),
        reason_code: reason_code.map(str::to_string).or(previous_reason),
        stopped_at: stopped_at.map(str::to_string).or(previous_stopped_at),
    };
    connection.execute(
        "INSERT INTO loom_task_recovery(task_id,attempt_id,request_epoch,action,tries,
                recovery_tries,blocked,progress_at,observed_at,next_at,reason_code,stopped_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
         ON CONFLICT(task_id,attempt_id,request_epoch) DO UPDATE SET
             action=excluded.action,tries=excluded.tries,
             recovery_tries=excluded.recovery_tries,blocked=excluded.blocked,
             progress_at=excluded.progress_at,observed_at=excluded.observed_at,
             next_at=excluded.next_at,reason_code=excluded.reason_code,
             stopped_at=excluded.stopped_at",
        params![
            receipt.task_id,
            receipt.attempt_id,
            receipt.request_epoch,
            receipt.action,
            receipt.tries,
            receipt.recovery_tries,
            receipt.blocked,
            receipt.progress_at,
            receipt.observed_at,
            receipt.next_at,
            receipt.reason_code,
            receipt.stopped_at,
        ],
    )?;
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collaboration::ProjectBindingKind;
    use crate::command::{ActorRef, CommandEnvelope};
    use crate::loom::{
        LoomPlanImportCriterion, LoomPlanImportDependency, LoomPlanImportInput, LoomPlanImportTask,
        dependencies_list, plan_get, plan_import, tasks_list,
    };
    use crate::mission::{CreateMissionCommand, MissionService};
    use uuid::Uuid;

    /// The dispatch ledger's identity guards have to hold without `recursive_triggers`: SQLite only
    /// fires the implicit DELETE of `INSERT OR REPLACE` when that pragma is ON, so the BEFORE INSERT
    /// guard — not the delete guard — is what refuses a replaced row.
    ///
    /// The fixture is a real database with a real Plan and Task: the ledger's foreign keys mean a
    /// synthetic parent would only prove that SQLite rejects a missing table, and the legitimate
    /// insert has to succeed first or the two rejections prove nothing.
    #[test]
    fn control_dispatch_refuses_a_replaced_identity_without_recursive_triggers() {
        let mut database = crate::test_support::seeded_runtime_database_owned();
        let directory = database.directory().to_path_buf();
        let mission_id = create_mission(&mut database, &directory, "LOOM dispatch identity");
        let imported = plan_import(
            &mut database,
            LoomPlanImportInput {
                mission_id,
                goal: "Ship the guarded plan".into(),
                acceptance_criteria_version: "ac-v1".into(),
                criteria: vec![LoomPlanImportCriterion {
                    criterion_id: "criterion_one".into(),
                    text: "one".into(),
                }],
                tasks: vec![LoomPlanImportTask {
                    task_id: "task_a".into(),
                    title: "Task A".into(),
                    description: String::new(),
                    assignee_agent_id: None,
                    acceptance_criteria: None,
                }],
                dependencies: vec![],
            },
        )
        .unwrap();
        let plan_id = imported.plan_id.clone();
        let task_id = imported.task_ids[0].clone();
        let connection = database.connection();
        connection
            .execute_batch("PRAGMA recursive_triggers=OFF;")
            .unwrap();

        connection
            .execute(
                "INSERT INTO loom_control_dispatch(dispatch_id,plan_id,task_id,kind,candidate_id,
                        policy_revision,recipient_agent_id,delivery_id,status,reason,dedupe_key,
                        created_at,updated_at)
                 VALUES('dispatch_one',?1,?2,'EXECUTE',NULL,1,'agent_1',NULL,'WAITING',NULL,
                        '[\"EXECUTE\",\"task_a\"]','2026-08-31','2026-08-31')",
                rusqlite::params![&plan_id, &task_id],
            )
            .expect("a legitimate dispatch row must be insertable");

        let replaced = connection.execute(
            "INSERT OR REPLACE INTO loom_control_dispatch(dispatch_id,plan_id,task_id,kind,
                    candidate_id,policy_revision,recipient_agent_id,delivery_id,status,reason,
                    dedupe_key,created_at,updated_at)
             VALUES('dispatch_one',?1,?2,'EXECUTE',NULL,1,'agent_other',NULL,'WAITING',NULL,
                    '[\"EXECUTE\",\"task_a\"]','2026-08-31','2026-08-31')",
            rusqlite::params![&plan_id, &task_id],
        );
        assert!(
            replaced.is_err(),
            "assertion insert_or_replace_cannot_rewrite_a_recorded_dispatch"
        );

        let replaced_dedupe = connection.execute(
            "INSERT OR REPLACE INTO loom_control_dispatch(dispatch_id,plan_id,task_id,kind,
                    candidate_id,policy_revision,recipient_agent_id,delivery_id,status,reason,
                    dedupe_key,created_at,updated_at)
             VALUES('dispatch_two',?1,?2,'EXECUTE',NULL,1,'agent_1',NULL,'WAITING',NULL,
                    '[\"EXECUTE\",\"task_a\"]','2026-08-31','2026-08-31')",
            rusqlite::params![&plan_id, &task_id],
        );
        assert!(
            replaced_dedupe.is_err(),
            "assertion insert_or_replace_cannot_reuse_a_recorded_dedupe_key"
        );

        // The refused replacements left the original identity, recipient and row count untouched.
        let (rows, dispatch_id, recipient): (i64, String, String) = connection
            .query_row(
                "SELECT COUNT(*), MAX(dispatch_id), MAX(recipient_agent_id)
                 FROM loom_control_dispatch",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (rows, dispatch_id.as_str(), recipient.as_str()),
            (1, "dispatch_one", "agent_1"),
            "assertion a_refused_replacement_leaves_the_recorded_dispatch_untouched"
        );

        let rewritten = connection.execute(
            "UPDATE loom_control_dispatch SET dedupe_key='[\"EXECUTE\",\"other\"]'
             WHERE dispatch_id='dispatch_one'",
            [],
        );
        assert!(
            rewritten.is_err(),
            "assertion a_recorded_dispatch_identity_is_immutable"
        );
    }

    /// A real Mission through the product command, because `loom_plan` is keyed by `mission.id`.
    fn create_mission(database: &mut Database, directory: &std::path::Path, title: &str) -> String {
        let workspace = directory.join(format!("loom-upgrade-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&workspace).unwrap();
        let created = MissionService::default()
            .create(
                database,
                &CommandEnvelope {
                    command_id: Uuid::new_v4().to_string(),
                    actor: ActorRef::User {
                        user_id: "local_user".into(),
                    },
                    camp_id: None,
                    expected_versions: vec![],
                    execution_epoch: None,
                    payload: CreateMissionCommand {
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
                    },
                },
            )
            .unwrap();
        created.result.payload["missionId"]
            .as_str()
            .expect("mission creation must return a missionId")
            .to_string()
    }

    fn projection_version(database: &Database) -> i64 {
        database
            .connection()
            .query_row(
                "SELECT projection_schema_version FROM rovai_data_contract WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn migration_receipts(database: &Database, version: i64) -> i64 {
        database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM schema_migration WHERE version=?1",
                [version],
                |row| row.get(0),
            )
            .unwrap()
    }
    #[test]
    fn candidate_schema_guards_close_verdict_sets_and_freeze_recorded_deliveries() {
        let mut database = crate::test_support::seeded_runtime_database_owned();
        let directory = database.directory().to_path_buf();
        let mission_id = create_mission(&mut database, &directory, "LOOM candidate guards");
        let imported = plan_import(
            &mut database,
            LoomPlanImportInput {
                mission_id: mission_id.clone(),
                goal: "Guard the delivery candidate".into(),
                acceptance_criteria_version: "ac-v1".into(),
                criteria: vec![LoomPlanImportCriterion {
                    criterion_id: "criterion_one".into(),
                    text: "one".into(),
                }],
                tasks: vec![LoomPlanImportTask {
                    task_id: "task_a".into(),
                    title: "Task A".into(),
                    description: String::new(),
                    assignee_agent_id: None,
                    acceptance_criteria: None,
                }],
                dependencies: vec![],
            },
        )
        .unwrap();
        let insert = |candidate_id: &str, task_id: &str, verification: &str, acceptance: &str| {
            database.connection().execute(
                "INSERT INTO loom_candidate(candidate_id,plan_id,task_id,agent_run_id,command_id,
                                            content_hash,evidence_ids_json,acceptance_criteria_version,
                                            previous_candidate_id,verification_status,acceptance_status,created_at)
                 VALUES(?1,?2,?3,'run_one',?4,'sha256:guard','[]','ac-v1',NULL,?5,?6,'2026-01-01T00:00:00Z')",
                rusqlite::params![
                    candidate_id,
                    &imported.plan_id,
                    task_id,
                    format!("command_{candidate_id}"),
                    verification,
                    acceptance,
                ],
            )
        };

        assert_eq!(
            insert("candidate_ok", "task_a", "VERIFIED", "PENDING").unwrap(),
            1,
            "assertion closed_verdicts_stay_writable"
        );
        assert!(
            insert("candidate_bad_verification", "task_a", "MAYBE", "PENDING").is_err(),
            "assertion verification_status_is_a_closed_set"
        );
        assert!(
            insert("candidate_bad_acceptance", "task_a", "UNVERIFIED", "MAYBE").is_err(),
            "assertion acceptance_status_is_a_closed_set"
        );
        assert!(
            insert("candidate_orphan", "task_missing", "UNVERIFIED", "PENDING").is_err(),
            "assertion a_candidate_cannot_reference_a_task_outside_its_plan"
        );

        let tampered = database.connection().execute(
            "UPDATE loom_candidate SET content_hash='sha256:tampered' WHERE candidate_id='candidate_ok'",
            [],
        );
        assert!(
            tampered.is_err(),
            "assertion a_recorded_delivery_cannot_be_rewritten"
        );
        let stored: String = database
            .connection()
            .query_row(
                "SELECT content_hash FROM loom_candidate WHERE candidate_id='candidate_ok'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            stored, "sha256:guard",
            "assertion the_frozen_delivery_keeps_its_content_hash"
        );

        // Only the delivered content is frozen: the verdict columns belong to Review.
        database
            .connection()
            .execute(
                "UPDATE loom_candidate SET acceptance_status='ACCEPTED' WHERE candidate_id='candidate_ok'",
                [],
            )
            .unwrap();
        let verdict: String = database
            .connection()
            .query_row(
                "SELECT acceptance_status FROM loom_candidate WHERE candidate_id='candidate_ok'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            verdict, "ACCEPTED",
            "assertion the_acceptance_axis_stays_writable_for_review"
        );
    }

    fn instant(minute: i64) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-09-01T00:00:00+00:00")
            .unwrap()
            .with_timezone(&Utc)
            + chrono::Duration::minutes(minute)
    }

    fn imported_plan_task(
        database: &mut Database,
        directory: &std::path::Path,
        title: &str,
    ) -> (String, String) {
        let mission_id = create_mission(database, directory, title);
        let imported = plan_import(
            database,
            LoomPlanImportInput {
                mission_id,
                goal: "Keep the recovery budget across a restart".into(),
                acceptance_criteria_version: "ac-v1".into(),
                criteria: vec![LoomPlanImportCriterion {
                    criterion_id: "budget".into(),
                    text: "Budget and backoff survive".into(),
                }],
                tasks: vec![LoomPlanImportTask {
                    task_id: "recovery-task".into(),
                    title: "Recover a stalled task".into(),
                    description: String::new(),
                    assignee_agent_id: None,
                    acceptance_criteria: None,
                }],
                dependencies: vec![],
            },
        )
        .unwrap();
        (imported.plan_id, imported.task_ids[0].clone())
    }

    #[test]
    fn recovery_arithmetic_keeps_the_upstream_tries_budget_and_backoff() {
        // Upstream: `tries = action === 'stalled' ? 0 : (previous?.result?.tries ?? 0) + 1`.
        assert_eq!(next_watchdog_tries(None, "reconcile"), 1);
        assert_eq!(next_watchdog_tries(Some(2), "reconcile"), 3);
        assert_eq!(next_watchdog_tries(Some(2), "stalled"), 0);
        // Upstream: only `recover_stall` spends the automatic recovery budget.
        assert_eq!(next_recovery_tries(None, "reconcile"), 0);
        assert_eq!(next_recovery_tries(Some(2), "recover_stall"), 3);
        assert_eq!(next_recovery_tries(Some(2), "wait"), 2);
        // Upstream: `nextAt = now + Math.min(15, 2 ** tries) * 60_000`.
        for (tries, minutes) in [(0, 1), (1, 2), (2, 4), (3, 8), (4, 15), (9, 15)] {
            assert_eq!(
                watchdog_next_at(instant(0), tries),
                instant(minutes),
                "assertion try {tries} waits {minutes} minutes"
            );
        }
        // Upstream: `tries > WATCHDOG_MAX_RECOVERIES || (recover_stall && budget >= max)`.
        let max = crate::loom::watchdog::WATCHDOG_MAX_RECOVERIES;
        assert_eq!(
            max, 3,
            "assertion automatic recovery is bounded at three tries"
        );
        assert!(!recovery_exhausted(3, "recover_stall", max - 1));
        assert!(recovery_exhausted(3, "recover_stall", max));
        assert!(recovery_exhausted(max + 1, "reconcile", 0));
        assert!(!recovery_exhausted(max, "reconcile", max));
    }

    /// The ledger has to answer the two questions the sweep asks after a crash: how much of
    /// this epoch's budget is already spent, and whether the recorded `nextAt` still defers.
    #[test]
    fn recovery_ledger_opens_a_stored_next_at_and_summed_budget() {
        let mut database = crate::test_support::seeded_runtime_database_owned();
        let directory = database.directory().to_path_buf();
        let (_, task_id) =
            imported_plan_task(&mut database, &directory, "LOOM recovery arithmetic");
        let connection = database.connection();
        let first = record_watchdog_recovery(
            connection,
            &task_id,
            "run_one",
            "event_one",
            "recover_stall",
            false,
            Some("2026-09-01T00:00:00+00:00"),
            instant(0),
        )
        .unwrap();
        assert_eq!((first.tries, first.recovery_tries), (1, 1));
        assert_eq!(first.next_at, instant(2).to_rfc3339());
        assert!(first.defers(instant(1)));
        assert!(!first.defers(instant(2)));

        // A second observation of the same Attempt continues from the stored receipt.
        let second = record_watchdog_recovery(
            connection,
            &task_id,
            "run_one",
            "event_one",
            "recover_stall",
            false,
            None,
            instant(2),
        )
        .unwrap();
        assert_eq!((second.tries, second.recovery_tries), (2, 2));
        assert_eq!(second.next_at, instant(6).to_rfc3339());
        assert_eq!(
            recovery_budget(connection, &task_id, "event_one").unwrap(),
            2
        );

        // Upstream sums the budget over the epoch, so a fresh Attempt inherits it.
        let next_attempt = record_watchdog_recovery(
            connection,
            &task_id,
            "run_two",
            "event_one",
            "recover_stall",
            false,
            None,
            instant(6),
        )
        .unwrap();
        assert_eq!(
            (next_attempt.tries, next_attempt.recovery_tries),
            (1, 1),
            "assertion a new Attempt restarts tries but not the epoch budget"
        );
        assert_eq!(
            recovery_budget(connection, &task_id, "event_one").unwrap(),
            3
        );
        assert!(recovery_exhausted(
            next_attempt.tries,
            "recover_stall",
            recovery_budget(connection, &task_id, "event_one").unwrap()
        ));

        // A different source Event is a different epoch: it has its own budget.
        assert_eq!(
            recovery_budget(connection, &task_id, "event_two").unwrap(),
            0
        );
        assert!(
            recovery_receipt(connection, &task_id, "run_two", "event_two")
                .unwrap()
                .is_none()
        );
    }

    /// A reopened database keeps the recorded spend: the ledger is the budget, not a cache.
    #[test]
    fn recovery_budget_and_backoff_survive_a_database_reopen() {
        let (mut database, directory) = crate::test_support::seeded_runtime_database();
        let (_, task_id) = imported_plan_task(&mut database, &directory, "LOOM recovery restart");
        let mut stored = None;
        for minute in [0, 2, 6] {
            stored = Some(
                record_watchdog_recovery(
                    database.connection(),
                    &task_id,
                    "run_one",
                    "event_one",
                    "recover_stall",
                    false,
                    Some("2026-09-01T00:00:00+00:00"),
                    instant(minute),
                )
                .unwrap(),
            );
        }
        let stored = stored.unwrap();
        assert_eq!((stored.tries, stored.recovery_tries), (3, 3));
        assert_eq!(stored.next_at, instant(14).to_rfc3339());
        // The budget is never refunded: a rewrite cannot hand tries back.
        assert!(
            database
                .connection()
                .execute(
                    "UPDATE loom_task_recovery SET recovery_tries=0 WHERE task_id=?1",
                    [&task_id],
                )
                .is_err(),
            "assertion a_recorded_recovery_budget_is_never_refunded"
        );

        drop(database);
        let reopened = Database::open(&directory).expect("database should reopen");
        assert_eq!(
            recovery_receipt(reopened.connection(), &task_id, "run_one", "event_one").unwrap(),
            Some(stored.clone()),
            "assertion the_request_epoch_receipt_survives_a_restart"
        );
        assert_eq!(
            recovery_budget(reopened.connection(), &task_id, "event_one").unwrap(),
            3,
            "assertion the_spent_budget_survives_a_restart"
        );
        assert!(super::baseline_schema_matches(reopened.connection()).unwrap());

        // A fourth observation continues from the reopened receipt instead of a fresh budget.
        let fourth = record_watchdog_recovery(
            reopened.connection(),
            &task_id,
            "run_one",
            "event_one",
            "recover_stall",
            true,
            None,
            instant(14),
        )
        .unwrap();
        assert_eq!((fourth.tries, fourth.recovery_tries), (4, 4));
        assert_eq!(fourth.next_at, instant(29).to_rfc3339());
        assert!(fourth.blocked);
        assert_eq!(
            recovery_budget(reopened.connection(), &task_id, "event_one").unwrap(),
            4
        );
        drop(reopened);
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn waiting_never_spends_the_recovery_budget_or_the_tries_counter() {
        let (mut database, directory) = crate::test_support::seeded_runtime_database();
        let (_, task_id) =
            imported_plan_task(&mut database, &directory, "LOOM recovery wait budget");
        let connection = database.connection();
        let mut waited = None;
        for minute in [0, 5, 10, 15] {
            let receipt = record_watchdog_recovery(
                connection,
                &task_id,
                "run_one",
                "event_one",
                "wait",
                false,
                Some("2026-09-01T00:00:00+00:00"),
                instant(minute),
            )
            .unwrap();
            assert_eq!(
                receipt.action, "wait",
                "assertion a wait stays a wait: {minute}"
            );
            assert_eq!(receipt.tries, 0, "assertion wait {minute} spends no try");
            assert_eq!(
                receipt.recovery_tries, 0,
                "assertion wait {minute} spends no recovery budget"
            );
            assert_eq!(
                receipt.next_at,
                instant(minute + 5).to_rfc3339(),
                "assertion wait {minute} is re-observed five minutes later"
            );
            waited = Some(receipt);
        }
        assert!(waited.unwrap().defers(instant(19)));

        // Four waits must not turn the first real repair into an exhausted Task.
        let first_repair = record_watchdog_recovery(
            connection,
            &task_id,
            "run_one",
            "event_one",
            "reconcile",
            false,
            None,
            instant(20),
        )
        .unwrap();
        assert_eq!((first_repair.tries, first_repair.recovery_tries), (1, 0));
        assert!(!recovery_exhausted(
            first_repair.tries,
            "reconcile",
            recovery_budget(connection, &task_id, "event_one").unwrap()
        ));
        assert_eq!(first_repair.next_at, instant(22).to_rfc3339());
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    /// Upstream's wait receipt merges into the previous one, so a wait after a `stalled` decision
    /// must not overwrite the recorded action or hand the tries back to the sweep.
    #[test]
    fn a_wait_after_a_stall_keeps_the_recorded_action_and_tries() {
        let (mut database, directory) = crate::test_support::seeded_runtime_database();
        let (_, task_id) =
            imported_plan_task(&mut database, &directory, "LOOM recovery stall wait");
        let connection = database.connection();
        let stalled = record_watchdog_recovery(
            connection,
            &task_id,
            "run_one",
            "event_one",
            "stalled",
            true,
            None,
            instant(0),
        )
        .unwrap();
        assert_eq!((stalled.tries, stalled.recovery_tries), (0, 0));

        // A blocked Task is re-observed after one minute, not five.
        let blocked_wait = record_watchdog_recovery(
            connection,
            &task_id,
            "run_one",
            "event_one",
            "wait",
            true,
            None,
            instant(1),
        )
        .unwrap();
        assert_eq!(blocked_wait.action, "stalled");
        assert_eq!((blocked_wait.tries, blocked_wait.recovery_tries), (0, 0));
        assert_eq!(blocked_wait.next_at, instant(2).to_rfc3339());

        let unblocked_wait = record_watchdog_recovery(
            connection,
            &task_id,
            "run_one",
            "event_one",
            "wait",
            false,
            None,
            instant(2),
        )
        .unwrap();
        assert_eq!(unblocked_wait.action, "stalled");
        assert_eq!(
            (unblocked_wait.tries, unblocked_wait.recovery_tries),
            (0, 0)
        );
        assert_eq!(unblocked_wait.next_at, instant(7).to_rfc3339());
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    /// The ledger check feeds Current admission, so a renamed column, a renamed or re-columned
    /// index or a neutered budget trigger must all be refused, not just counted.
    #[test]
    fn recovery_ledger_schema_refuses_a_renamed_column_a_wrong_index_and_a_neutered_trigger() {
        let database = crate::test_support::seeded_runtime_database_owned();
        let connection = database.connection();
        assert!(super::baseline_schema_matches(connection).unwrap());

        for (case, breakage) in [
            (
                "a renamed stored backoff column",
                "ALTER TABLE loom_task_recovery RENAME COLUMN next_at TO stale_next_at;",
            ),
            (
                "a required column that is only renamed",
                "ALTER TABLE loom_task_recovery RENAME COLUMN recovery_tries TO stale_tries;",
            ),
            (
                "an index over the wrong column",
                "DROP INDEX loom_task_recovery_epoch_idx;\
                 CREATE INDEX loom_task_recovery_epoch_idx ON loom_task_recovery(task_id);",
            ),
            ("a missing index", "DROP INDEX loom_task_recovery_next_idx;"),
            (
                "a neutered budget trigger",
                "DROP TRIGGER loom_task_recovery_budget_never_shrinks;\
                 CREATE TRIGGER loom_task_recovery_budget_never_shrinks\
                 BEFORE UPDATE ON loom_task_recovery BEGIN SELECT 1; END;",
            ),
        ] {
            connection
                .execute_batch("SAVEPOINT recovery_schema_probe")
                .unwrap();
            connection.execute_batch(breakage).unwrap();
            assert!(
                !super::baseline_schema_matches(connection).unwrap(),
                "assertion a ledger with {case} is not admitted as Current"
            );
            // A renamed column must actually break the reader, not only the shape check.
            if case == "a renamed stored backoff column" {
                assert!(
                    connection
                        .prepare("SELECT next_at FROM loom_task_recovery")
                        .is_err(),
                    "assertion the renamed backoff is unreadable"
                );
            }
            connection
                .execute_batch(
                    "ROLLBACK TO SAVEPOINT recovery_schema_probe;\
                     RELEASE SAVEPOINT recovery_schema_probe;",
                )
                .unwrap();
            assert!(
                super::baseline_schema_matches(connection).unwrap(),
                "assertion the restored ledger is admitted again after {case}"
            );
        }
    }
}
