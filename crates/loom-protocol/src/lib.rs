//! JSON frames for the outbound node channel.
//!
//! The node dials `GET /api/v1/nodes/connect`. Bytes travel as base64 inside
//! text frames so one codec covers heartbeat, dispatch, and process output.
//! Sequence numbers are per run, starting at 1, shared by stdout and stderr.

pub mod builtin_pipe;
pub mod command_hooks;
pub mod computer;
pub mod process_pipe;
pub mod run_bundle;
pub mod v2_capability;
pub mod v2_domain;
mod workspace;
pub mod workspace_rpc;

pub use workspace::{
    CLI_CATALOG, FsEntry, MAX_LIST_ENTRIES, MAX_READ_BYTES, PreparedWorktree, git_command_path,
    list_directory, prepare_git_worktree, read_file, resolve_inside, safe_branch,
    workspace_relative,
};

use serde::{Deserialize, Serialize};

pub const CONNECT_PATH: &str = "/api/v1/nodes/connect";

/// Capability gate advertised inside the existing `Hello.workspace_rpc_versions`
/// list, beside [`workspace_rpc::RPC_VERSION`] (which stays 1). A node that
/// lists 2 understands `ServerMessage::Terminal` and
/// `ServerMessage::AuthorizeWorkspaceDirectory`; Core must not send either frame
/// to a node that does not advertise this value, and must keep sending RPC v1
/// frames to a node that advertises 1. The list is reused so no `Hello` field
/// and no constructor changes.
pub const WORKSPACE_TERMINAL_CAPABILITY_VERSION: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutputStream {
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CliReport {
    pub adapter_kind: String,
    pub path: String,
    pub version: Option<String>,
    pub path_present: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installation_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installation_generation: Option<u64>,
}

/// One in-flight run the node still knows about when it reconnects.
/// `sent_seq` is the highest sequence the node has assigned, 0 when none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunReport {
    pub run_id: String,
    pub attempt: u32,
    pub process_alive: bool,
    pub sent_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ClientMessage {
    BuiltinCall {
        call: builtin_pipe::BuiltinCallV1,
    },
    ProcessPipeOutput {
        output: process_pipe::ProcessOutputEvent,
    },
    ProcessPipeControl {
        control: process_pipe::ProcessControlReply,
    },
    WorkspaceRpcEvent {
        event: workspace_rpc::WorkspaceEvent,
    },
    WorkspaceRpcRejected {
        rejection: workspace_rpc::WorkspaceRejection,
    },
    /// One bounded slice of a capture. Pixels never travel inside a reply.
    ComputerFrameChunk {
        chunk: computer::ComputerFrameChunkV1,
    },
    /// Result of one `ServerMessage::Computer` operation. `request_id` must
    /// match a live waiter on the same connection generation.
    ComputerReply {
        reply: computer::ComputerReplyV1,
    },
    Pair {
        pairing_code: String,
    },
    Hello {
        node_id: String,
        token: String,
        os: String,
        arch: String,
        clis: Vec<CliReport>,
        /// Empty on the first connection. On reconnect, every run the node
        /// still has, including a process that already exited if its exit
        /// frame has not been acknowledged.
        #[serde(default)]
        runs: Vec<RunReport>,
        /// Host name of machine B. Empty when the node could not read one.
        /// Older nodes omit it; the server keeps the generated display name.
        #[serde(default)]
        hostname: String,
        /// Frozen selected-asset bundle versions this node can admit.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        run_bundle_versions: Vec<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        process_pipe_versions: Vec<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        workspace_rpc_versions: Vec<u32>,
        /// Advertised only after the node's own metadata probe succeeded. An
        /// empty list means the node has no computer capability at all.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        computer_versions: Vec<u32>,
    },
    Heartbeat {
        run_ids: Vec<String>,
    },
    Output {
        run_id: String,
        stream: OutputStream,
        seq: u64,
        data: String,
    },
    Exit {
        run_id: String,
        seq: u64,
        exit_code: i32,
    },
    AlreadyRunning {
        run_id: String,
        attempt: u32,
        seq: u64,
    },
    /// A refused legacy Start. Conflict/pending/unknown codes do not prove that
    /// no prior process exists. Only the documented before-spawn codes allow retry.
    Rejected {
        run_id: String,
        attempt: u32,
        code: String,
    },
    /// Result of a workspace list, read, or worktree prepare. `code` is empty
    /// on success. File bytes are base64 in `data`.
    FsResult {
        request_id: String,
        code: String,
        #[serde(default)]
        entries: Vec<FsEntry>,
        #[serde(default)]
        data: String,
        #[serde(default)]
        truncated: bool,
        #[serde(default)]
        worktree: String,
        #[serde(default)]
        source: String,
        #[serde(default)]
        common_dir: String,
        #[serde(default)]
        base_sha: String,
        #[serde(default)]
        branch: String,
    },
}

// Protocol frames are heap-allocated and serialized one at a time; the enum's
// stack size has no performance meaning here. Boxing ProcessPipe would churn
// every cross-crate constructor without changing the JSON wire format.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ServerMessage {
    BuiltinReply {
        reply: builtin_pipe::BuiltinReplyV1,
    },
    ProcessPipe {
        command: process_pipe::ProcessPipeCommand,
    },
    WorkspaceRpcDispatch {
        dispatch: workspace_rpc::WorkspaceDispatch,
    },
    WorkspaceRpcCancel {
        cancel: workspace_rpc::WorkspaceCancel,
    },
    WorkspaceRpcReplay {
        replay: workspace_rpc::WorkspaceReplay,
    },
    /// One closed computer operation for the desktop this node owns. The
    /// operation carries no program, path, environment or URL.
    Computer {
        request: computer::ComputerRequestV1,
    },
    Paired {
        node_id: String,
        token: String,
    },
    Welcome {
        node_id: String,
    },
    HeartbeatAck,
    Ack {
        run_id: String,
        seq: u64,
    },
    Start {
        run_id: String,
        attempt: u32,
        adapter_kind: String,
        program: String,
        args: Vec<String>,
        cwd: String,
        env: Vec<(String, String)>,
        /// Per-run credential for the `loom` shim. Not the node token.
        shim_token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bundle: Option<run_bundle::RunBundleV1>,
    },
    /// Keep the existing process. Retransmit output with `seq > acked_seq`.
    Resume {
        run_id: String,
        attempt: u32,
        acked_seq: u64,
    },
    Error {
        code: String,
    },
    ListDir {
        request_id: String,
        root: String,
        relative: String,
    },
    ReadFile {
        request_id: String,
        root: String,
        relative: String,
    },
    PrepareWorktree {
        request_id: String,
        source: String,
        worktree: String,
        branch: String,
    },
    /// Explicit, Core-decided authorization of one ordinary (non-Git) local
    /// directory as a Workspace RPC root, answered with the existing
    /// `FsResult`. `root` is an absolute path Core selected on this
    /// authenticated channel; the node canonicalizes it, refuses a filesystem
    /// or share root and records the directory under `workspace_id` before it
    /// answers. Only this message enrolls a directory: a `ListDir`, a
    /// `ReadFile` or an RPC `cwd` never does.
    AuthorizeWorkspaceDirectory {
        request_id: String,
        workspace_id: String,
        root: String,
    },
    /// One bounded terminal request for an already authorized workspace root,
    /// answered with the existing `FsResult`. Gated on
    /// [`WORKSPACE_TERMINAL_CAPABILITY_VERSION`] being advertised in
    /// `Hello.workspace_rpc_versions`; `request` is a bounded opaque command
    /// text and never names a program, an environment or a second root.
    Terminal {
        request_id: String,
        request: String,
    },
}

impl ClientMessage {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("client frame serializes")
    }
}

impl ServerMessage {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("server frame serializes")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_and_output_frames_round_trip_with_sequence_numbers() {
        let start = ServerMessage::Start {
            run_id: "run_1".into(),
            attempt: 1,
            adapter_kind: "codex-cli".into(),
            program: "/opt/bin/codex".into(),
            args: vec!["exec".into(), "hello".into()],
            cwd: "/work".into(),
            env: vec![],
            shim_token: "run-token".into(),
            bundle: None,
        };
        let json = start.to_json();
        assert!(json.contains("\"type\":\"start\""));
        assert!(json.contains("\"adapterKind\":\"codex-cli\""));
        assert!(json.contains("\"shimToken\":\"run-token\""));
        assert_eq!(serde_json::from_str::<ServerMessage>(&json).unwrap(), start);

        let output = ClientMessage::Output {
            run_id: "run_1".into(),
            stream: OutputStream::Stdout,
            seq: 1,
            data: "TE9PTV9CMV9PSwo=".into(),
        };
        let json = output.to_json();
        assert!(json.contains("\"seq\":1"));
        assert!(json.contains("\"stream\":\"stdout\""));
        assert_eq!(
            serde_json::from_str::<ClientMessage>(&json).unwrap(),
            output
        );

        let resume = ServerMessage::Resume {
            run_id: "run_1".into(),
            attempt: 1,
            acked_seq: 4,
        };
        for frame in [
            resume.to_json(),
            ServerMessage::HeartbeatAck.to_json(),
            ServerMessage::Welcome {
                node_id: "node_1".into(),
            }
            .to_json(),
            ServerMessage::Ack {
                run_id: "run_1".into(),
                seq: 1,
            }
            .to_json(),
            ServerMessage::Error {
                code: "token_revoked".into(),
            }
            .to_json(),
        ] {
            serde_json::from_str::<ServerMessage>(&frame)
                .unwrap_or_else(|error| panic!("{error} in {frame}"));
        }

        let heartbeat = ClientMessage::Heartbeat {
            run_ids: vec!["run_1".into()],
        }
        .to_json();
        let parsed = serde_json::from_str::<ServerMessage>(&heartbeat);
        let message = parsed.expect_err("client heartbeat must not decode as a server frame");
        assert!(
            !message.to_string().contains("shimToken"),
            "heartbeat parse blamed shimToken: {message} in {heartbeat}"
        );

        let json = resume.to_json();
        assert!(json.contains("\"type\":\"resume\""));
        assert!(json.contains("\"ackedSeq\":4"));
        assert_eq!(
            serde_json::from_str::<ServerMessage>(&json).unwrap(),
            resume
        );
    }

    #[test]
    fn ordinary_directory_authorization_is_its_own_bounded_frame() {
        let authorize = ServerMessage::AuthorizeWorkspaceDirectory {
            request_id: "ws_plain".into(),
            workspace_id: "ws_plain".into(),
            root: "/home/member/notes".into(),
        };
        let json = authorize.to_json();
        assert!(json.contains("\"type\":\"authorizeWorkspaceDirectory\""));
        assert!(json.contains("\"workspaceId\":\"ws_plain\""));
        assert_eq!(
            serde_json::from_str::<ServerMessage>(&json).unwrap(),
            authorize
        );
        // The frame is closed: no extra field, and no other frame aliases it.
        let mut with_extra = serde_json::to_value(&authorize).unwrap();
        with_extra["program"] = serde_json::json!("/bin/sh");
        assert!(serde_json::from_value::<ServerMessage>(with_extra).is_err());
        assert!(
            serde_json::from_str::<ServerMessage>(
                r#"{"type":"authorizeWorkspaceDirectory","requestId":"r","workspaceId":"w"}"#
            )
            .is_err(),
            "a missing root must not decode as an empty grant"
        );
    }

    #[test]
    fn terminal_frames_share_one_capability_gate_and_stay_closed() {
        // One advertised value gates both new frames; RPC v1 keeps version 1.
        assert_eq!(WORKSPACE_TERMINAL_CAPABILITY_VERSION, 2);
        assert_ne!(
            WORKSPACE_TERMINAL_CAPABILITY_VERSION,
            workspace_rpc::RPC_VERSION
        );
        let terminal = ServerMessage::Terminal {
            request_id: "term_1".into(),
            request: "status".into(),
        };
        let json = terminal.to_json();
        assert!(json.contains("\"type\":\"terminal\""));
        assert!(json.contains("\"request\":\"status\""));
        assert_eq!(
            serde_json::from_str::<ServerMessage>(&json).unwrap(),
            terminal
        );
        for malformed in [
            r#"{"type":"terminal","requestId":"term_1"}"#,
            r#"{"type":"terminal","requestId":"term_1","request":"status","cols":80}"#,
            r#"{"type":"terminal","request":"status"}"#,
        ] {
            assert!(
                serde_json::from_str::<ServerMessage>(malformed).is_err(),
                "{malformed} must not decode"
            );
        }
    }
}
