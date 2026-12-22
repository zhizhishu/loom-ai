// LOOM-1130 债单：以下存量纯风格 lint 在本 crate 定点压制，增量清理见 docs/development/testing.md。
// large_enum_variant / manual_div_ceil / new_ret_no_self 不使用 crate 级压制；
// 残留项改由对应 item 上的定点 allow（附理由）或真实修复承担。
#![allow(clippy::collapsible_if)]
#![allow(clippy::redundant_closure)]
#![allow(clippy::useless_conversion)]
#![allow(clippy::type_complexity)]
#![allow(clippy::too_many_arguments)]
#![allow(clippy::needless_borrow)]
#![allow(clippy::cloned_ref_to_slice_refs)]
#![allow(clippy::manual_range_patterns)]
#![allow(clippy::bool_assert_comparison)]
#![allow(clippy::explicit_auto_deref)]
#![allow(clippy::manual_range_contains)]
#![allow(clippy::manual_contains)]
#![allow(clippy::needless_question_mark)]
#![allow(clippy::empty_line_after_doc_comments)]
// Runtime adapters share the same domain implementation as external Core consumers.
extern crate self as loom_core;

mod acp;
mod antigravity;
pub mod application;
mod builtin_tool_runtime;
mod claude;
mod claude_control;
pub(crate) mod cline;
mod codex;
pub mod command_code_acp;
mod health;
pub mod hermes;
mod opencode_compat;
mod pi;
pub mod pi_provider_settings;
mod runtime_fleet;
mod runtime_mcp;

pub mod action;
pub mod mikka_worker_signals;
pub mod muse_fastloop;
pub mod muse_grants;
pub mod muse_memory;
pub mod agent_identity;
pub mod agent_profile;
pub mod agent_run_file_change;
pub mod agent_run_image;
pub mod agent_runtime_adapter;
pub mod automation;
mod automation_clock;
pub mod automation_naming;
pub mod brand;
pub mod builtin_tool_cli_output;
pub mod builtin_tool_evidence_projection;
pub mod builtin_tool_transport;
pub mod camp_attachment;
pub mod camp_attachment_publication;
pub mod camp_attachment_view;
pub mod camp_content;
pub(crate) mod camp_deletion;
pub mod camp_fast;
pub mod camp_history;
pub mod camp_id;
mod camp_message_publication;
pub mod camp_message_send_teaching;
pub mod camp_open;
pub mod canonical_activity;
pub mod channel;
pub mod claude_permission;
pub mod collaboration;
pub mod command;
pub mod compaction;
pub mod context;
pub mod context_contract;
pub mod context_delivery;
pub mod context_index;
pub mod core_data_dir_lock;
pub mod cospan;
pub mod cospan_adapter;
pub mod crash_log;
pub mod creation_preferences;
pub mod current_input_skill;
pub mod current_user;
pub mod database_admission;
pub mod db;
pub mod delivery_queue;
pub mod device_presence;
pub mod diagnostics;
pub mod dsh;
pub mod embedded_dsh;
pub mod embedded_pi;
pub mod execution_budget;
pub mod execution_evidence;
pub(crate) mod execution_input;
pub mod execution_node;
#[cfg(all(test, feature = "slow-tests"))]
mod execution_storage_probe;
pub(crate) mod execution_text;
pub mod execution_trace;
mod execution_wake;
pub mod execution_window;
pub mod file_preview_authority;
pub mod git;
pub mod local_attachment_snapshot;
pub mod local_attachment_source;
mod local_hook;
pub mod loom;
pub mod loom_tool;
pub mod managed_attachment;
pub mod managed_blob;
pub mod managed_process;
pub mod managed_skills;
mod marketplace;
pub mod mcp;
pub mod mcp_import;
mod mcp_probe;
pub mod mcp_projection;
pub mod member_avatar;
mod member_capability;
pub mod member_environment;
pub mod member_execution_availability;
pub mod member_studio;
pub mod member_tool;
pub mod memory;
mod memory_distill;
pub mod memory_retrieval;
pub mod memory_secret;
pub mod memory_tool;
mod message_changes;
pub mod message_delivery;
mod message_sender;
pub mod mission;
pub mod mission_description;
pub mod mission_workspace;
pub mod monitoring;
pub mod native_skills;
mod native_usage;
pub mod network_recovery;
pub mod notification;
pub mod pending_thread_draft;
pub mod planned_shutdown;
pub mod platform;
pub mod push_delivery;
pub mod read_model;
pub(crate) mod remote_bundle_owner;
pub mod remote_catalog;
pub mod remote_execution;
pub mod remote_process;
mod remote_run_bundle;
pub mod remote_runtime_services;
pub mod run_continuation;
mod run_projection;
pub mod runtime;
pub mod runtime_activity_mapping;
pub mod runtime_basis;
pub mod runtime_compaction_display;
pub mod runtime_custom_api;
pub mod runtime_diff;
pub mod runtime_discovery;
#[cfg(windows)]
mod runtime_discovery_windows;
pub mod runtime_failure;
pub mod runtime_file_operation;
pub mod runtime_platform_admission;
pub mod runtime_probe_process;
pub(crate) mod runtime_process;
pub mod runtime_resolution;
pub mod runtime_search_operation;
pub mod runtime_selection;
pub mod runtime_startup;
mod runtime_thinking;
pub mod share_snapshot;
pub mod share_tool;
pub mod shares;
pub mod single_chat;
pub mod skill;
pub mod skill_projection;
pub mod steer;
pub mod storage_layout;
pub mod task_capability;
pub mod team_tool;
pub mod team_tool_catalog;
pub mod teams;
pub mod thread_compat;
pub mod thread_reference;
pub mod thread_runs;
pub mod webhook;
#[cfg(windows)]
mod windows_runtime_entrypoint;
pub mod workspace_rpc;
pub mod workspace_rpc_authority;
pub mod workspace_rpc_transport;
pub mod zcode;

mod runtime_pricing;

#[cfg(test)]
pub(crate) mod test_support;

pub mod message_quote;

pub mod draft_client;
pub mod web_upload;
