use crate::camp_attachment::remove_managed_attachment_tree;
use crate::memory_distill::*;

#[tokio::test]
async fn b5_old_review_count_without_a_card_requires_a_new_review() -> Result<()> {
    let (mut db, dir) = crate::test_support::seeded_runtime_database();
    let project = dir.join("b5-glaze");
    std::fs::create_dir_all(&project)?;
    let preference = "I prefer blue porcelain";
    let (earlier_camp, earlier_run) = b5_owner_turn(&mut db, &project, "earlier", preference)?;
    let (current_camp, current_run) = b5_owner_turn(&mut db, &project, "current", preference)?;
    assert_ne!(earlier_camp, current_camp);
    let earlier = turn(db.connection(), &earlier_run)?.unwrap();
    let current = turn(db.connection(), &current_run)?.unwrap();
    assert_eq!(earlier.scope, current.scope);
    assert_eq!(earlier.agent, current.agent);
    assert_eq!(earlier.users, current.users);
    assert_eq!(earlier.users, vec![preference.to_owned()]);
    let counts = |db: &Database| -> rusqlite::Result<(i64, i64)> {
        db.connection().query_row(
            "SELECT (SELECT COUNT(*) FROM hearth_review_item WHERE status='pending'),
                    (SELECT COUNT(*) FROM memory WHERE lifecycle_status='active')",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
    };
    assert_eq!(counts(&db)?, (0, 0), "no review was actually created");
    // Load a legacy-format receipt of the first scan. It contains no review-card
    // identifier and therefore cannot authorize a new memory by itself.
    let mut legacy = serde_json::to_value(State::default())?;
    legacy["done_runs"] = json!({(earlier_run): earlier.ended_at});
    let key = digest(&earlier.agent, &earlier.scope, preference);
    legacy["seen_candidates"] = json!({(key): [earlier_camp]});
    atomic_write_private_json(&dir.join(FILE), &legacy)?;
    let db = Arc::new(Mutex::new(db));
    let outcome = Distiller::default()
        .run(&db, &dir, Some(&current_run))
        .await?;
    assert_eq!(outcome["appliedCount"], 0);
    assert_eq!(outcome["proposedCount"], 1);
    assert_eq!(counts(&*db.lock().await)?, (1, 0));
    let item: (String, String) = db.lock().await.connection().query_row(
        "SELECT candidate_body,source_camp_id FROM hearth_review_item WHERE status='pending'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(item, (preference.to_owned(), current_camp));
    drop(db);
    remove_managed_attachment_tree(&dir)?;
    Ok(())
}

fn b5_owner_turn(
    db: &mut Database,
    project: &std::path::Path,
    name: &str,
    body: &str,
) -> Result<(String, String)> {
    use crate::{
        application::user_command_envelope,
        camp_attachment_view::ThreadAttachmentViewStore,
        collaboration::{
            CollaborationService, CreateThreadCommand, ExecutionRequest, TestThreadMessageAddress,
            TestThreadMessageCommand,
        },
        command::CommandResultStatus,
    };
    let service = CollaborationService::default();
    let created = service.create_camp(
        db,
        &user_command_envelope(
            format!("b5-create-{name}"),
            CreateThreadCommand::for_test_with_members(
                project.to_string_lossy().into_owned(),
                &["agent_1"],
                "agent_1",
            ),
        ),
    )?;
    assert_eq!(created.result.status, CommandResultStatus::Applied);
    let camp = created.result.payload["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    ThreadAttachmentViewStore::for_test(db)?.ensure_empty_camp_ready(db, &camp)?;
    let mut message = user_command_envelope(
        format!("b5-send-{name}"),
        TestThreadMessageCommand {
            camp_id: camp.clone(),
            draft_revision: None,
            body: body.into(),
            prepared_attachment_ids: vec![],
            address: TestThreadMessageAddress::Default,
            reply_to_camp_message_id: None,
            execution: Some(ExecutionRequest {
                task_id: None,
                purpose: "Discuss glaze".into(),
                completion_role: "required".into(),
                budget: None,
            }),
        },
    );
    message.camp_id = Some(camp.clone());
    let sent = service.send_test_camp_message(db, &message)?;
    assert_eq!(sent.result.status, CommandResultStatus::Accepted);
    let runs = sent.result.payload["agentRunIds"].as_array().unwrap();
    assert_eq!(runs.len(), 1);
    let run = runs[0].as_str().unwrap().to_owned();
    // Distillation requires a terminal run, not a live provider.
    db.connection().execute(
        "UPDATE agent_run SET status='succeeded',execution_epoch=1,ended_at=datetime('now') WHERE id=?1",
        [&run],
    )?;
    Ok((camp, run))
}

#[tokio::test]
async fn b5_review_first_restart_does_not_recount_a_finished_owner_turn() -> Result<()> {
    let (db, dir, run, _owner) = b5_mixed_fixture("I prefer celadon cups.")?;
    let db = Arc::new(Mutex::new(db));
    let first = Distiller::default().run(&db, &dir, Some(&run)).await?;
    assert_eq!(first["proposedCount"], 1);
    assert_eq!(first["appliedCount"], 0);
    // Old snapshots also contained historical counters. Reading them is not a second turn.
    let mut old: Value = serde_json::from_slice(&std::fs::read(dir.join(FILE))?)?;
    old["seen_candidates"] = json!({"retired-sample":["archived-a","archived-b"]});
    old["last_applied_count"] = json!(9);
    atomic_write_private_json(&dir.join(FILE), &old)?;
    let retry = Distiller::default().run(&db, &dir, Some(&run)).await?;
    assert_eq!(retry["proposedCount"], 0);
    assert_eq!(retry["appliedCount"], 0);
    let counts: (i64, i64) = db.lock().await.connection().query_row(
        "SELECT (SELECT COUNT(*) FROM hearth_review_item WHERE status='pending'),
                (SELECT COUNT(*) FROM memory WHERE lifecycle_status='active')",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(counts, (1, 0));
    drop(db);
    remove_managed_attachment_tree(&dir)?;
    Ok(())
}

#[test]
fn b5_mixed_batch_credits_only_its_composer_message_as_owner_speech() -> Result<()> {
    let (db, dir, run, owner) = b5_mixed_fixture("Is the Webhook kiln report ready?")?;
    assert!(owner.contains("Webhook"));
    assert_eq!(turn(db.connection(), &run)?.unwrap().users, vec![owner]);
    drop(db);
    remove_managed_attachment_tree(&dir)?;
    Ok(())
}

fn b5_mixed_fixture(phrase: &str) -> Result<(Database, std::path::PathBuf, String, String)> {
    use crate::{
        application::user_command_envelope,
        collaboration::{
            CollaborationService, CreateThreadCommand, ExecutionRequest,
            SendUserAutomationThreadMessageCommand, TestThreadMessageAddress,
            TestThreadMessageCommand,
        },
        command::CommandResultStatus,
    };
    let (mut db, dir) = crate::test_support::seeded_runtime_database();
    let workspace = dir.join("b5-pottery");
    std::fs::create_dir_all(&workspace)?;
    let service = CollaborationService::default();
    let made = service.create_camp(
        &mut db,
        &user_command_envelope(
            "b5-camp".into(),
            CreateThreadCommand::for_test_with_members(
                workspace.to_string_lossy().into_owned(),
                &["agent_1"],
                "agent_1",
            ),
        ),
    )?;
    assert_eq!(made.result.status, CommandResultStatus::Applied);
    let camp = made.result.payload["threadId"].as_str().unwrap().to_owned();
    crate::camp_attachment_view::ThreadAttachmentViewStore::for_test(&db)?
        .ensure_empty_camp_ready(&mut db, &camp)?;
    let run_request = || {
        Some(ExecutionRequest {
            task_id: None,
            purpose: "Kiln status".into(),
            completion_role: "required".into(),
            budget: None,
        })
    };
    let mut notice = user_command_envelope(
        crate::webhook::webhook_command_id("agent_1", "b5-kiln"),
        SendUserAutomationThreadMessageCommand {
            camp_id: camp.clone(),
            agent_id: "agent_1".into(),
            body: crate::webhook::webhook_body(
                "kiln",
                "Report the gauge",
                &json!({"state":"cool"}),
            )?,
            execution: run_request(),
        },
    );
    notice.camp_id = Some(camp.clone());
    let delivered = service.send_user_automation_camp_message(&mut db, &notice)?;
    assert_eq!(delivered.result.status, CommandResultStatus::Accepted);
    let notice_id = delivered.result.payload["threadMessageId"]
        .as_str()
        .unwrap();
    let mut owner = user_command_envelope(
        "b5-composer".into(),
        TestThreadMessageCommand {
            camp_id: camp.clone(),
            draft_revision: None,
            body: phrase.into(),
            prepared_attachment_ids: vec![],
            address: TestThreadMessageAddress::Default,
            reply_to_camp_message_id: None,
            execution: run_request(),
        },
    );
    owner.camp_id = Some(camp);
    let sent = service.send_test_camp_message(&mut db, &owner)?;
    assert_eq!(sent.result.status, CommandResultStatus::Accepted);
    let owner_id = sent.result.payload["threadMessageId"].as_str().unwrap();
    let runs = sent.result.payload["agentRunIds"].as_array().unwrap();
    assert_eq!(runs.len(), 1);
    let run = runs[0].as_str().unwrap();
    let connection = db.connection();
    let inputs: i64 = connection.query_row(
        "SELECT COUNT(*) FROM agent_run_input WHERE agent_run_id=?1 AND message_id IN (?2,?3)",
        params![run, notice_id, owner_id],
        |r| r.get(0),
    )?;
    assert_eq!(inputs, 2, "both messages must actually be in this claim");
    let owner_body: String = connection.query_row(
        "SELECT body FROM camp_message WHERE id=?1",
        [owner_id],
        |r| r.get(0),
    )?;
    // The source classifier operates only on finished turns; no adapter or provider is needed.
    connection.execute(
        "UPDATE agent_run SET status='succeeded',execution_epoch=1,ended_at=datetime('now') WHERE id=?1",
        [run],
    )?;
    Ok((db, dir, run.to_string(), owner_body))
}
