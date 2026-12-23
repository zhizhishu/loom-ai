use crate::memory_distill::*;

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
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

#[test]
fn b5_mixed_batch_credits_only_its_composer_message_as_owner_speech() -> Result<()> {
    let (db, dir, run, owner) = b5_mixed_fixture("Is the Webhook kiln report ready?")?;
    assert!(owner.contains("Webhook"));
    assert_eq!(turn(db.connection(), &run)?.unwrap().users, vec![owner]);
    drop(db);
    std::fs::remove_dir_all(dir)?;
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
                workspace.to_string_lossy().into_owned(), &["agent_1"], "agent_1",
            ),
        ),
    )?;
    let camp = made.result.payload["threadId"].as_str().unwrap().to_owned();
    let run_request = || Some(ExecutionRequest {
        task_id: None, purpose: "Kiln status".into(), completion_role: "required".into(), budget: None,
    });
    let mut notice = user_command_envelope(
        crate::webhook::webhook_command_id("agent_1", "b5-kiln"),
        SendUserAutomationThreadMessageCommand {
            camp_id: camp.clone(), agent_id: "agent_1".into(),
            body: crate::webhook::webhook_body("kiln", "Report the gauge", &json!({"state":"cool"}))?,
            execution: run_request(),
        },
    );
    notice.camp_id = Some(camp.clone());
    let delivered = service.send_user_automation_camp_message(&mut db, &notice)?;
    assert_eq!(delivered.result.status, CommandResultStatus::Accepted);
    let notice_id = delivered.result.payload["threadMessageId"].as_str().unwrap();
    let mut owner = user_command_envelope(
        "b5-composer".into(),
        TestThreadMessageCommand {
            camp_id: camp.clone(), draft_revision: None,
            body: phrase.into(),
            prepared_attachment_ids: vec![], address: TestThreadMessageAddress::Default,
            reply_to_camp_message_id: None, execution: run_request(),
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
        "SELECT body FROM camp_message WHERE id=?1", [owner_id], |r| r.get(0),
    )?;
    // The source classifier operates only on finished turns; no adapter or provider is needed.
    connection.execute(
        "UPDATE agent_run SET status='succeeded',execution_epoch=1,ended_at=datetime('now') WHERE id=?1",
        [run],
    )?;
    Ok((db, dir, run.to_string(), owner_body))
}
