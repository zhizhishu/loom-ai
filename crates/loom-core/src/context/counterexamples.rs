// Included inside context::tests so these regressions use its real claim/materialization fixture.
#[test]
fn b5_final_utf8_budget_preserves_whole_punctuation_heavy_entries() {
    let rows: Vec<_> = (0..18)
        .map(|i| MemoryEntrypointRow {
            memory_id: format!("b5-{i:02}"),
            revision_id: format!("rev-{i:02}"),
            revision_created_at: None,
            kind: crate::memory::MemoryKind::Preference,
            retrieval_keys: vec![format!("图例 [{i}] & 色彩")],
            body: format!("BEGIN{i:02} {} END{i:02}", "茶 [A&B] <3 🫖 ".repeat(14)),
            counterparty: None,
            counterparty_order: 0,
        })
        .collect();
    let ranked: Vec<_> = rows.iter().collect();
    let (inner, evidence) =
        format_memory_entrypoint(&[], &rows, &[], &ranked, &BTreeMap::new(), rows.len());
    let delivered = format!("{MEMORY_ENTRYPOINT_OPEN}{inner}{MEMORY_ENTRYPOINT_CLOSE}");
    assert!(delivered.len() <= 4096, "the limit counts the wrapper too");
    let mut shown = 0;
    for (i, row) in rows.iter().enumerate() {
        let start = delivered.matches(&format!("BEGIN{i:02}")).count();
        let end = delivered.matches(&format!("END{i:02}")).count();
        assert_eq!(start, end, "entry {i} must be complete");
        assert!(start <= 1);
        if start == 1 {
            assert!(evidence.iter().any(|entry|
                entry["memoryId"] == row.memory_id && entry["revisionId"] == row.revision_id
            ));
            shown += 1;
        }
    }
    assert!(shown > 0 && shown < rows.len());
}

#[test]
fn b5_frozen_memory_replay_preserves_runtime_bytes_across_new_memory() {
    let mut f = fixture();
    let add = |f: &mut Fixture, id: &str, body: &str| {
        let result = crate::memory::MemoryService::default()
            .create(
                &mut f.database,
                &CommandEnvelope {
                    command_id: id.into(),
                    actor: ActorRef::User { user_id: "test-user".into() },
                    camp_id: None,
                    expected_versions: vec![],
                    execution_epoch: None,
                    payload: crate::memory::CreateMemoryCommand {
                        scope: MemoryScopeKind::Companion,
                        kind: crate::memory::MemoryKind::Preference,
                        body: body.into(),
                        retrieval_keys: vec!["pottery".into()],
                        companion_agent_id: Some("agent_1".into()),
                        relationship_agent_ids: vec![],
                        direction: None,
                        directed_actor_agent_id: None,
                        review_after: None,
                    },
                },
            )
            .unwrap();
        assert_eq!(result.result.status, CommandResultStatus::Applied);
    };
    let materialize = |f: &mut Fixture| {
        let store = ManagedBlobStore::new(&f.directory);
        let ContextMaterialization::Ready(ready) = ContextService
            .materialize(
                &mut f.database,
                &store,
                &MaterializeContextRequest {
                    agent_run_id: &f.run_id,
                    execution_epoch: f.execution_epoch,
                    charter_delivery_mode: CharterDeliveryMode::FirstPayload,
                    max_payload_bytes: DEFAULT_MAX_CONTEXT_PAYLOAD_BYTES,
                },
            )
            .unwrap()
        else {
            panic!("expected frozen context");
        };
        ready
    };
    const ORIGINAL: &str = "Studio cup is celadon 陶";
    const LATER: &str = "Studio plate is cinnabar 盘";
    add(&mut f, "b5-original", ORIGINAL);
    freeze_fixture_claim(&mut f);
    let first = materialize(&mut f);
    assert!(first.runtime_payload.contains(ORIGINAL));
    add(&mut f, "b5-later", LATER);
    let snapshot = load_run_snapshot(&f.database, &f.run_id, f.execution_epoch)
        .unwrap()
        .unwrap();
    assert!(build_memory_entrypoint(&f.database, &snapshot).unwrap().0.contains(LATER));
    let replay = materialize(&mut f);
    assert!(!replay.runtime_payload.contains(LATER));
    assert_eq!(replay.runtime_payload.as_bytes(), first.runtime_payload.as_bytes());
    assert_eq!(replay.rendered_payload.as_bytes(), first.rendered_payload.as_bytes());
    assert_eq!(replay.bootstrap_evidence_id, first.bootstrap_evidence_id);
    assert_eq!(replay.manifest_id, first.manifest_id);
    f.cleanup();
}
