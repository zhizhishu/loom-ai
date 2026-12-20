//! Black-box invariants on a fresh, private authority. No provider process is launched.
//! Public narration uses UTF-16 textOffset. The private thought-preview byte offset
//! and its truncated flag are not exported by loom-core; do not conflate the two.
use std::{collections::BTreeSet, fs, path::PathBuf};

use anyhow::{Context, Result, ensure};
use loom_core::{
    agent_profile::{
        AdapterKind, AdapterPermissionConfig, AgentProfileService, CreateAgentProfileCommand,
        InstallationSource, ModelSelection, SetMemberRuntimeConfigurationCommand,
        VerifiedManagedInstallation,
    },
    agent_runtime_adapter::{
        AgentRuntimeAdapterRegistry, CodexProbeObservation, executable_fingerprint,
        observe_executable_file_identity,
    },
    camp_content::{ComposerDocument, ComposerSegment},
    collaboration::{
        CollaborationService, CreateThreadCommand, ExecutionRequest, ProjectBindingKind,
        SendUserThreadMessageCommand, ThreadActivationState, ThreadCollaborationMode,
    },
    command::{ActorRef, CommandEnvelope, CommandExecution, CommandResultStatus},
    core_data_dir_lock::CoreDataDirLease,
    current_user::CURRENT_USER_ID,
    database_admission::{AdmissionAssessment, DatabaseAdmission},
    db::Database,
    delivery_queue::claim_waiting_delivery_batches,
    execution_evidence::ExecutionEvidenceService,
    managed_blob::ManagedBlobStore,
    memory::{
        CreateMemoryCommand, ForgetMemoryCommand, MEMORY_BODY_MAX_BYTES, MemoryKind,
        MemoryScopeKind, MemoryService, RejectHearthReviewItemCommand, ReviseMemoryCommand,
    },
    memory_retrieval::{
        MEMORY_SEARCH_ALL_SNIPPETS_MAX_BYTES, MEMORY_SEARCH_MAX_RESULTS,
        MEMORY_SEARCH_QUERY_MAX_BYTES, MEMORY_SEARCH_SNIPPET_MAX_BYTES, MemoryRetrievalInvocation,
        MemoryRetrievalService, MemorySearchInput, MemorySearchResult,
    },
    runtime::{ClaimAgentRunCommand, ExecutionRuntimeService, SucceedAgentRunCommand},
    team_tool::{BuiltinToolBindingCredential, TeamToolInvocationError, TeamToolService},
};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::json;
use uuid::Uuid;

struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    fn index(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }

    fn mixed(&mut self, n: usize) -> String {
        const ALPHABET: &[char] = &['a', 'b', '7', 'é', '山', '京', '🦉', '🚲', 'ß', '\u{301}'];
        (0..n)
            .map(|_| ALPHABET[self.index(ALPHABET.len())])
            .collect()
    }
}

struct TempRoot(PathBuf);
impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn envelope<T>(id: &str, camp: Option<&str>, payload: T) -> CommandEnvelope<T> {
    CommandEnvelope {
        command_id: id.into(),
        actor: ActorRef::User {
            user_id: CURRENT_USER_ID.into(),
        },
        camp_id: camp.map(str::to_owned),
        expected_versions: vec![],
        execution_epoch: None,
        payload,
    }
}

fn applied(execution: CommandExecution) -> Result<serde_json::Value> {
    ensure!(
        execution.result.status == CommandResultStatus::Applied,
        "{}: {:?}",
        execution.result.code,
        execution.result.payload
    );
    Ok(execution.result.payload)
}

fn field(value: &serde_json::Value, name: &str) -> Result<String> {
    Ok(value[name]
        .as_str()
        .with_context(|| format!("missing {name}: {value}"))?
        .to_owned())
}

// Field order keeps SQLite and the lease closed before removing the directory.
struct Fixture {
    db: Database,
    _lease: CoreDataDirLease,
    root: TempRoot,
    lead: String,
    peer: String,
    camp: String,
}

impl Fixture {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("loom-property-{}", Uuid::new_v4()));
        fs::create_dir(&path)?;
        let root = TempRoot(path);
        let lease = CoreDataDirLease::acquire(&root.0.join("authority"))?;
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease)? else {
            anyhow::bail!("fresh authority not initializable")
        };
        let mut db = Database::initialize_new(*ticket)?;
        let profile = AgentProfileService::default();
        let mut member = |name: &str| -> Result<String> {
            let created = profile.create_profile(
                &mut db,
                &envelope(
                    name,
                    None,
                    CreateAgentProfileCommand {
                        display_name: name.into(),
                        avatar_ref: None,
                        team_role: String::new(),
                        professional_responsibilities: String::new(),
                        personality_traits: vec![],
                        working_principles: String::new(),
                        growth_topic: String::new(),
                    },
                ),
            )?;
            field(&applied(created)?, "agentId")
        };
        let lead = member("River")?;
        let peer = member("Hill")?;
        let workspace = root.0.join("workspace");
        fs::create_dir(&workspace)?;
        let camp = CollaborationService::default().create_camp(
            &mut db,
            &envelope(
                "thread",
                None,
                CreateThreadCommand {
                    team: None,
                    name: Some("Property fixture".into()),
                    project_binding_kind: ProjectBindingKind::Directory,
                    project_path: workspace.display().to_string(),
                    member_agent_ids: vec![lead.clone(), peer.clone()],
                    default_lead_agent_id: lead.clone(),
                    collaboration_mode: ThreadCollaborationMode::Peer,
                    activation_state: ThreadActivationState::Active,
                },
            ),
        )?;
        let camp = field(&applied(camp)?, "threadId")?;
        Ok(Self {
            db,
            _lease: lease,
            root,
            lead,
            peer,
            camp,
        })
    }

    fn reader(&self) -> Result<Connection> {
        Ok(Connection::open_with_flags(
            self.db.path(),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?)
    }

    fn message(
        &self,
        id: &str,
        body: String,
        execution: Option<ExecutionRequest>,
    ) -> CommandEnvelope<SendUserThreadMessageCommand> {
        envelope(
            id,
            Some(&self.camp),
            SendUserThreadMessageCommand {
                delivery_mode: Default::default(),
                steer_targets: None,
                camp_id: self.camp.clone(),
                content: ComposerDocument {
                    segments: vec![ComposerSegment::Text { text: body }],
                    ..Default::default()
                },
                source_attachments: vec![],
                quotes: vec![],
                reply_to_camp_message_id: None,
                execution,
            },
        )
    }

    fn start_run(&mut self) -> Result<Run> {
        // Synthetic catalog observation for this database only. The marker is never
        // executed; give it the file metadata required by the public identity reader.
        let marker = self.root.0.join("fixture-codex.exe");
        fs::write(&marker, b"offline property fixture")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&marker, fs::Permissions::from_mode(0o700))?;
        }
        let adapter = AdapterKind::CodexCli;
        let snapshot = AgentRuntimeAdapterRegistry::default().codex_capability_snapshot(
            CodexProbeObservation {
                reported_version: Some("test".into()),
                executable_fingerprint: Some(executable_fingerprint(&marker)?),
                authentication_status: "authenticated".into(),
                probe_status: "ready".into(),
                capabilities: vec!["app_server.initialize".into()],
                raw_model_catalog: Some(json!({"data":[{"id":"fixture","isDefault":true}]})),
                attempted_at: chrono::Utc::now().to_rfc3339(),
                last_error: None,
            },
        )?;
        let profiles = AgentProfileService::default();
        profiles.commit_verified_managed_installation(
            &mut self.db,
            VerifiedManagedInstallation {
                model_catalog_complete: true,
                executable_file_identity: Some(observe_executable_file_identity(&marker)?),
                adapter_kind: adapter,
                executable_path: marker.display().to_string(),
                command_name: "codex".into(),
                source: InstallationSource::Manual,
                auth_scope: "default".into(),
                snapshot,
                entrypoint_locator_identity: None,
            },
        )?;
        applied(profiles.set_runtime(&mut self.db,&envelope("configure",None,SetMemberRuntimeConfigurationCommand{
            environment_update:None,agent_id:self.lead.clone(),expected_version:1,adapter_kind:adapter,
            model:ModelSelection::RuntimeDefault,permissions:AdapterPermissionConfig{adapter_kind:adapter,
                schema_version:1,values:json!({"sandbox_mode":"workspace-write","approval_policy":"on-request"})},pi_purge:None,
        }))?)?;
        let request = self.message(
            "initial-message",
            "Collect local fixture evidence".into(),
            Some(ExecutionRequest {
                task_id: None,
                purpose: "Collect local fixture evidence".into(),
                completion_role: "required".into(),
                budget: None,
            }),
        );
        let sent =
            CollaborationService::default().send_user_camp_message(&mut self.db, &request)?;
        ensure!(
            sent.result.status == CommandResultStatus::Accepted,
            "{}",
            sent.result.code
        );
        let queued = claim_waiting_delivery_batches(&mut self.db, 10)?;
        ensure!(queued.len() == 1, "expected one queued run, got {queued:?}");
        let runtime = ExecutionRuntimeService::default();
        let candidate = runtime
            .list_dispatchable_agent_runs(&self.db, 10)?
            .into_iter()
            .find(|c| c.agent_run_id == queued[0])
            .context("not dispatchable")?;
        let mut claim = envelope(
            "claim",
            Some(&self.camp),
            ClaimAgentRunCommand {
                agent_run_id: queued[0].clone(),
                expected_version: candidate.version,
                lease_owner: "property-scheduler".into(),
                lease_seconds: 3600,
                workspace: Some(candidate.execution_workspace()),
                starting_git_observation: None,
            },
        );
        claim.actor = ActorRef::System {
            component_id: "agent-run-scheduler".into(),
        };
        let claimed = runtime.claim_agent_run(&mut self.db, &claim)?;
        ensure!(
            matches!(
                claimed.result.status,
                CommandResultStatus::Accepted | CommandResultStatus::Applied
            ),
            "{}: {:?}",
            claimed.result.code,
            claimed.result.payload
        );
        let epoch = claimed.result.payload["executionEpoch"]
            .as_i64()
            .context("missing epoch")?;
        let binding =
            TeamToolService::default().issue_binding_credential(&mut self.db, &queued[0], epoch)?;
        Ok(Run {
            id: queued[0].clone(),
            epoch,
            binding,
        })
    }

    fn create_memory(
        &mut self,
        id: &str,
        owner: &str,
        body: &str,
        key: &str,
    ) -> Result<(String, String)> {
        let row = applied(MemoryService::default().create(
            &mut self.db,
            &envelope(
                id,
                None,
                CreateMemoryCommand {
                    scope: MemoryScopeKind::Companion,
                    kind: MemoryKind::Preference,
                    body: body.into(),
                    retrieval_keys: vec![key.into()],
                    companion_agent_id: Some(owner.into()),
                    relationship_agent_ids: vec![],
                    direction: None,
                    directed_actor_agent_id: None,
                    review_after: None,
                },
            ),
        )?)?;
        Ok((field(&row, "memoryId")?, field(&row, "revisionId")?))
    }
}

struct Run {
    id: String,
    epoch: i64,
    binding: BuiltinToolBindingCredential,
}
impl Run {
    fn search(
        &self,
        db: &mut Database,
        query: &str,
        limit: i64,
    ) -> Result<Vec<MemorySearchResult>> {
        Ok(MemoryRetrievalService
            .search_attested(
                db,
                &MemoryRetrievalInvocation {
                    native_binding_id: self.binding.native_binding_id.clone(),
                    binding_credential: self.binding.binding_credential.clone(),
                    runtime_tool_call_id: "local-property-search".into(),
                    input: MemorySearchInput {
                        query: query.into(),
                        limit: Some(limit),
                    },
                },
                &self.id,
                self.epoch,
            )?
            .results)
    }
}

#[test]
fn mixed_memory_lifecycle_and_revision_bounds() -> Result<()> {
    let mut f = Fixture::new()?;
    let run = f.start_run()?;
    let lead = f.lead.clone();
    let peer = f.peer.clone();
    let mem = MemoryService::default();
    for seed in 0..64 {
        let mut rng = SplitMix64(seed);
        let n = 60 + rng.index(120);
        let body = format!("计划 {seed}: {}", rng.mixed(n));
        let (id, rev) = f.create_memory(&format!("create-{seed}"), &lead, &body, "索引")?;
        let (other, _) = f.create_memory(
            &format!("peer-{seed}"),
            &peer,
            &format!("计划 peer {seed}"),
            "索引",
        )?;
        let hits = run.search(&mut f.db, "计划", 3)?;
        assert_eq!(hits.len(), 1, "seed={seed}");
        assert_eq!((&hits[0].memory_id, &hits[0].revision_id), (&id, &rev));
        assert!(
            hits[0].snippet.contains("计划")
                && hits[0].snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES
        );
        assert_eq!(hits[0].scope, MemoryScopeKind::Companion);
        let new_body = format!("东岸 {seed}: {}", rng.mixed(n));
        let revise = |body: String, version, base: String| ReviseMemoryCommand {
            memory_id: id.clone(),
            expected_version: version,
            base_revision_id: base,
            body,
            retrieval_keys: vec!["索引".into()],
            review_after: None,
        };
        let revised = applied(mem.revise(
            &mut f.db,
            &envelope(
                &format!("revise-{seed}"),
                None,
                revise(new_body.clone(), 1, rev.clone()),
            ),
        )?)?;
        let current = field(&revised, "revisionId")?;
        let stale = mem.revise(
            &mut f.db,
            &envelope(&format!("stale-{seed}"), None, revise(body.clone(), 1, rev)),
        )?;
        assert_eq!(stale.result.status, CommandResultStatus::Rejected);
        let stored = mem.get(&f.db, &id)?.context("missing revised row")?;
        assert_eq!(stored.current_body.as_deref(), Some(new_body.as_str()));
        assert_eq!(stored.current_body_utf8_bytes, Some(new_body.len() as i64));
        assert!(new_body.len() <= MEMORY_BODY_MAX_BYTES);
        assert_eq!(
            stored.current_revision_id.as_deref(),
            Some(current.as_str())
        );
        assert!(run.search(&mut f.db, "计划", 3)?.is_empty(), "seed={seed}");
        let hits = run.search(&mut f.db, "东岸", 3)?;
        assert_eq!(hits.len(), 1);
        assert_eq!((&hits[0].memory_id, &hits[0].revision_id), (&id, &current));
        for (i, (target, version)) in [(&id, 2), (&other, 1)].into_iter().enumerate() {
            applied(mem.forget(
                &mut f.db,
                &envelope(
                    &format!("forget-{seed}-{i}"),
                    None,
                    ForgetMemoryCommand {
                        memory_id: target.clone(),
                        expected_version: version,
                    },
                ),
            )?)?;
        }
        let forgotten = mem.get(&f.db, &id)?.context("missing forget tombstone")?;
        assert_eq!(forgotten.lifecycle, "forgotten");
        assert!(
            forgotten.current_body.is_none()
                && forgotten.revisions.iter().all(|r| r.body.is_none())
        );
        assert!(run.search(&mut f.db, "东岸", 3)?.is_empty());
    }

    // A completed direct/batch run is required before a suggestion can be dismissed.
    let runtime = ExecutionRuntimeService::default();
    let version = runtime
        .load_agent_run_execution(&f.db, &run.id, run.epoch)?
        .context("missing run")?
        .version;
    let mut finish = envelope(
        "finish",
        Some(&f.camp),
        SucceedAgentRunCommand {
            agent_run_id: run.id.clone(),
            expected_version: version,
            execution_epoch: run.epoch,
            native_turn_id: "offline-turn".into(),
            final_output: "done".into(),
            missing_send_recovery_candidate: None,
            ending_git_observation: None,
        },
    );
    finish.actor = ActorRef::System {
        component_id: "runtime-adapter:codex-cli".into(),
    };
    applied(runtime.succeed_agent_run(&mut f.db, &finish)?)?;
    for n in 0..3 {
        let candidate = format!("建议 {n} {}", SplitMix64(n).mixed(12));
        let review = mem
            .propose_companion_candidate(
                &mut f.db,
                &lead,
                &f.camp,
                &run.id,
                run.epoch,
                MemoryKind::Preference,
                &candidate,
            )?
            .context("expected pending suggestion")?;
        applied(mem.reject_hearth_review_item(
            &mut f.db,
            &envelope(
                &format!("reject-{n}"),
                Some(&f.camp),
                RejectHearthReviewItemCommand {
                    review_item_id: review.clone(),
                    expected_review_item_version: 1,
                },
            ),
        )?)?;
        let item = mem
            .list_hearth_review_items(&f.db)?
            .into_iter()
            .find(|r| r.review_item_id == review)
            .context("missing review")?;
        assert_eq!(item.status, "rejected");
        assert!(item.candidate_body.is_none() && item.accepted_memory_id.is_none());
    }
    Ok(())
}

#[test]
fn retried_command_commits_one_message_and_one_receipt() -> Result<()> {
    let mut f = Fixture::new()?;
    let service = CollaborationService::default();
    let conn = f.reader()?;
    for seed in 0..64 {
        let mut rng = SplitMix64(seed);
        let commands = (0..3)
            .map(|i| f.message(&format!("send-{seed}-{i}"), rng.mixed(25), None))
            .collect::<Vec<_>>();
        let mut schedule: Vec<_> = (0..3)
            .chain(0..3)
            .chain((0..9).map(|_| rng.index(3)))
            .collect();
        for i in (1..schedule.len()).rev() {
            let j = rng.index(i + 1);
            schedule.swap(i, j);
        }
        let mut messages = [None, None, None];
        for i in schedule {
            let result = service.send_user_camp_message(&mut f.db, &commands[i])?;
            assert_eq!(
                result.replayed,
                messages[i].is_some(),
                "seed={seed}, command={i}"
            );
            let id = field(&applied(result)?, "threadMessageId")?;
            if let Some(original) = &messages[i] {
                assert_eq!(&id, original);
            } else {
                messages[i] = Some(id);
            }
        }
        let distinct = messages.iter().flatten().collect::<BTreeSet<_>>();
        assert_eq!(distinct.len(), commands.len());
        for (command, expect_id) in commands.iter().zip(&messages) {
            let (n,receipt_count,actual_id):(i64,i64,String) = conn.query_row(
                "SELECT COUNT(*), (SELECT COUNT(*) FROM event_log WHERE event_type='command.result' AND command_id=?1), MIN(id)
                FROM camp_message WHERE source_operation_id=?1 AND camp_id=?2", params![command.command_id,f.camp],
                |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            assert_eq!((n, receipt_count), (1, 1), "seed={seed}");
            assert_eq!(Some(&actual_id), expect_id.as_ref());
        }
    }
    Ok(())
}

#[test]
fn narration_offsets_land_on_scalar_boundaries_and_blob_previews_are_exact() -> Result<()> {
    let mut f = Fixture::new()?;
    let run = f.start_run()?;
    let store = ManagedBlobStore::new(f.db.path().parent().context("database parent")?);
    let reader = f.reader()?;
    for seed in 0..32 {
        let mut rng = SplitMix64(seed);
        let item = format!("narration-{seed}");
        let n = match seed % 4 {
            0 => 8,
            1 => 2400,
            2 => 7000,
            _ => 9500,
        };
        let source = rng.mixed(n);
        let mut chars = source.chars();
        let (mut bytes, mut utf16) = (0, 0_usize);
        while bytes < source.len() {
            let chunk: String = chars.by_ref().take(1 + rng.index(500)).collect();
            let event = ExecutionEvidenceService
                .record_runtime_event(
                    &mut f.db,
                    &store,
                    &run.id,
                    run.epoch,
                    "agent.text.delta",
                    &json!({"itemId":item,"delta":chunk}),
                )?
                .context("missing delta")?;
            let offset = event.payload["textOffset"]
                .as_u64()
                .context("missing textOffset")?;
            assert_eq!(offset, utf16 as u64, "seed={seed}");
            assert_eq!(event.payload["delta"].as_str(), Some(chunk.as_str()));
            let end = bytes + chunk.len();
            assert!(end > bytes && source.is_char_boundary(bytes) && source.is_char_boundary(end));
            assert_eq!(&source[bytes..end], chunk);
            bytes = end;
            utf16 += chunk.encode_utf16().count();
        }
        let done = ExecutionEvidenceService
            .record_runtime_event(
                &mut f.db,
                &store,
                &run.id,
                run.epoch,
                "agent.text.completed",
                &json!({"itemId":item}),
            )?
            .context("missing completed block")?;
        assert_eq!(done.payload["text"].as_str(), Some(source.as_str()));
        assert_eq!(done.payload["textLength"].as_u64(), Some(utf16 as u64));
        let size = serde_json::to_vec(&done.payload)?.len();
        let clipped = size > 16 * 1024;
        let (preview,flag,count):(String,bool,i64) = reader.query_row(
            "SELECT payload_preview_json,is_truncated,content_byte_count FROM agent_run_execution_evidence WHERE id=?1",
            [&done.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        assert_eq!(count, size as i64);
        assert_eq!(flag, clipped);
        assert_eq!(done.content_blob_id.is_some(), clipped);
        let preview: serde_json::Value = serde_json::from_str(&preview)?;
        let expected = if clipped {
            source.chars().take(4000).collect()
        } else {
            source.clone()
        };
        assert_eq!(preview["text"].as_str(), Some(expected.as_str()));
        let full = ExecutionEvidenceService.read_full_payload(&f.db, &store, &f.camp, &done.id)?;
        assert_eq!(full["text"].as_str(), Some(source.as_str()));
    }
    Ok(())
}

#[test]
fn authenticated_search_ranking_query_limits_and_companion_scope() -> Result<()> {
    let mut f = Fixture::new()?;
    let run = f.start_run()?;
    let (lead, peer) = (f.lead.clone(), f.peer.clone());
    let mut allowed = BTreeSet::new();
    let (key, _) = f.create_memory("by-key", &lead, "发布计划书", "sql")?;
    let (body, _) = f.create_memory("by-body", &lead, "SQL 计划 a\"b", "代码")?;
    let (repeated, _) = f.create_memory("repeated", &lead, "repeat repeat 其他内容", "索引")?;
    allowed.extend([key.clone(), body.clone(), repeated.clone()]);
    for n in 0..7 {
        let filler = SplitMix64(n).mixed(150);
        let (id, _) = f.create_memory(
            &format!("matching-{n}"),
            &lead,
            &format!("计划 {n}{filler}"),
            "检索",
        )?;
        allowed.insert(id);
    }
    f.create_memory("peer-hit", &peer, "SQL 计划 repeat repeat", "sql")?;
    for seed in 0..96 {
        let mut rng = SplitMix64(seed);
        let limit = 1 + rng.index(MEMORY_SEARCH_MAX_RESULTS as usize) as i64;
        let mode = seed % 8;
        let query = match mode {
            0 => String::new(),
            1 => " \t".repeat(1 + rng.index(10)),
            2 => "海".repeat(MEMORY_SEARCH_QUERY_MAX_BYTES / 3 + 1 + rng.index(9)),
            3 => " 计划 ".into(),
            4 => "sQl".into(),
            5 => "repeat repeat".into(),
            6 => "xy".into(),
            _ => "a".repeat(MEMORY_SEARCH_QUERY_MAX_BYTES),
        };
        let result = run.search(&mut f.db, &query, limit);
        if mode < 3 {
            let err = result.expect_err("invalid query must fail");
            assert_eq!(
                err.downcast_ref::<TeamToolInvocationError>()
                    .map(|e| e.code.as_str()),
                Some("memory.invalid_input")
            );
            continue;
        }
        let hits = result?;
        assert!(hits.len() <= limit as usize);
        let distinct = hits.iter().map(|h| &h.memory_id).collect::<BTreeSet<_>>();
        assert_eq!(distinct.len(), hits.len());
        assert!(hits.iter().all(|h| allowed.contains(&h.memory_id)
            && h.scope == MemoryScopeKind::Companion
            && h.snippet.len() <= MEMORY_SEARCH_SNIPPET_MAX_BYTES));
        assert!(
            hits.iter().map(|h| h.snippet.len()).sum::<usize>()
                <= MEMORY_SEARCH_ALL_SNIPPETS_MAX_BYTES
        );
        match mode {
            3 => {
                assert_eq!(hits.len(), limit as usize);
                assert!(hits.iter().all(|h| h.snippet.contains("计划")));
            }
            4 => {
                assert_eq!(hits.len(), 2.min(limit as usize));
                assert_eq!(hits[0].memory_id, key);
                if hits.len() == 2 {
                    assert_eq!(hits[1].memory_id, body);
                }
            }
            5 => assert!(hits.iter().any(|h| h.memory_id == repeated)),
            _ => {}
        }
    }
    for limit in [0, MEMORY_SEARCH_MAX_RESULTS + 1] {
        let error = run
            .search(&mut f.db, "计划", limit)
            .expect_err("invalid cap");
        assert_eq!(
            error
                .downcast_ref::<TeamToolInvocationError>()
                .map(|e| e.code.as_str()),
            Some("memory.invalid_input")
        );
    }
    Ok(())
}
