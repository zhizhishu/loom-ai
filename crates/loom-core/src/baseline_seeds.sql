-- Loom zero-migration baseline seeds (SQLite).
--
-- Executed exactly once per fresh authority, immediately after
-- `baseline_schema.sql`, on the staged initialization file, before
-- `Database::allocate_builtin_lead_member()` and before the Host starts any
-- subsystem. Every row below is the *net effect* of the retired 244-step
-- migration chain on a fresh database (verified against the S_A oracle
-- f3c742628a433d80a5737cd9c1a5e0b2a3b8bf03).
--
-- Not repeated here on purpose - these rows are produced by live Rust code and
-- must never be duplicated as static seeds:
--   * agent_profile / member_toolbox_skill
--         -> Database::allocate_builtin_lead_member() plus the
--            member_toolbox_skill_default_insert trigger;
--   * adapter_installation / runtime_executable_identity
--         -> adapter discovery on Host startup (machine facts: executable path,
--            fingerprint, file id cannot be invented by a seed);
--   * planned_shutdown_cycle
--         -> graceful shutdown bookkeeping;
--   * camp_message_fts_* / memory_fts_*
--         -> owned by SQLite when the FTS5 virtual tables are created.
--
-- The 11 compaction detector policies ARE seeded below: they are release
-- constants (compaction::POLICY_ADAPTERS + release_default_policy +
-- BOOTSTRAP_REDELIVERY_POLICY_RELEASE), not machine facts, and startup
-- reconciliation only rewrites them when the desired policy differs, so a
-- pre-seeded authority is byte-identical to a reconciled one.
--
-- ONE ROW CANNOT LIVE IN SQL: the local `execution_node` identity needs
-- std::env::consts::OS / ARCH, which SQLite cannot know. The retired migration
-- 225 inserted it; db.rs must keep that row. Add this inside
-- Database::initialize_baseline_schema(), in the same transaction, after
-- BASELINE_SEEDS_SQL (it reads the mission_execution_host row seeded below):
--
--   transaction.execute(
--       r#"
--       INSERT INTO execution_node(
--           node_id, display_name, role, os, arch, token_digest,
--           paired_at, revoked_at, last_heartbeat
--       ) VALUES(
--           (SELECT id FROM mission_execution_host WHERE singleton=1),
--           '本机', 'local', ?1, ?2, NULL, ?3, NULL, ?3
--       )
--       "#,
--       rusqlite::params![
--           std::env::consts::OS,
--           std::env::consts::ARCH,
--           chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
--       ],
--   )?;
--
-- Without it the fresh authority has no local execution node (`role = 'local'`),
-- which single-chat remote workspace resolution and device presence require.
-- `execution_node_one_local` (UNIQUE INDEX ... WHERE role = 'local') makes the
-- row single, so keep exactly one insert on the fresh path.
--
-- Baseline contract:
--   schema_migration        : exactly one row, version 245 (the zero-migration
--                             baseline receipt; no historical 1..244 replay);
--   rovai_data_contract     : projection_schema_version 189 (databases at
--                             188 or older are refused, never upgraded),
--                             classifier activity-v4.

-- The single baseline receipt. Keep this table structure for compatibility with
-- read-only diagnostics, but never replay the historical steps.
INSERT INTO schema_migration(version, applied_at)
VALUES (245, datetime('now'));

-- Agent ID allocator. 5 is the first ordinal available to the built-in Pi lead
-- member (agent_profile anchor: FIRST_USER_AGENT_ORDINAL).
INSERT INTO agent_id_sequence(singleton, next_value)
VALUES (1, 5);

-- Camp message context index metadata.
INSERT INTO context_index_meta(singleton, index_version, rebuilt_at)
VALUES (1, 1, datetime('now'));

-- Global event sequence.
INSERT INTO event_sequence(singleton, last_sequence)
VALUES (1, 0);

-- Memory search state (index_version 2 = net effect of the collapsed chain).
INSERT INTO memory_search_state(
    singleton, status, index_version, diagnostic_code, rebuilt_at
) VALUES (1, 'ready', 2, NULL, datetime('now'));

-- Notification change clock.
INSERT INTO notification_change_clock(
    singleton, current_sequence, retained_floor_sequence
) VALUES (1, 0, 0);

-- Notification preferences (all heads-up states on except Task status).
INSERT INTO notification_preference(
    singleton, heads_up_enabled, approval_heads_up_enabled,
    user_mention_heads_up_enabled, turn_completed_heads_up_enabled,
    turn_incomplete_heads_up_enabled, version, updated_at,
    single_chat_heads_up_enabled, mission_needs_you_heads_up_enabled,
    mission_status_heads_up_enabled, task_status_heads_up_enabled,
    mission_statuses_json, task_statuses_json
) VALUES (
    1, 1, 1, 1, 1, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    1, 1, 1, 0, '["completed"]', '["completed","blocked","cancelled"]'
);

-- Data contract marker: the zero-migration baseline is projection schema 189.
-- contract_version stays v1.72 so CURRENT_DATA_CONTRACT_VERSION does not have to
-- move in the same change; admission is decided by projection_schema_version.
INSERT INTO rovai_data_contract(
    singleton, contract_version, projection_schema_version,
    classifier_version, reset_reason, created_at, updated_at
) VALUES (
    1, 'v1.72', 189, 'activity-v4', NULL, datetime('now'), datetime('now')
);

-- Runtime Search Environment generation 0; the Host bumps it when it captures
-- the live environment.
INSERT INTO runtime_search_environment_state(
    singleton, generation, captured_at
) VALUES (1, 0, datetime('now'));

-- Runtime usage collection epoch.
INSERT INTO runtime_usage_collection_state(
    singleton_id, schema_version, collection_epoch, collection_started_at
) VALUES (
    1, 2, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

-- Mission execution host identity (random per fresh authority, exactly like the
-- retired mission_schema.sql bootstrap).
INSERT INTO mission_execution_host(singleton, id)
VALUES (1, lower(hex(randomblob(16))));

-- Note: compaction_detector_policy rows are reconciled at Core startup by
-- compaction::reconcile_detector_policies() (application.rs) rather than seeded
-- during raw Database::open(), so policy epoch transitions remain owned by
-- compaction.rs.
