//! Host-side bridge for one node's explicit interactive terminals, plus the two
//! directory operations an ordinary (non-Git) terminal root needs.
//!
//! Route table (reported to the lead; merged with one line in `lib.rs`):
//!
//! * `POST /nodes/{node_id}/directories`         — owner-only, enrolls one
//!   ordinary directory as an authorized node root (`AuthorizeWorkspaceDirectory`).
//! * `POST /nodes/{node_id}/directories/browse`  — owner-only read-only listing
//!   of an enrolled root (`ListDir`).
//! * `POST /nodes/{node_id}/terminal`            — one terminal operation for the
//!   tenant that owns the node (`Terminal`).
//!
//! All three reach the node through [`fenced_call`], which checks the node's
//! advertised capability and captures the very socket that verdict belongs to
//! under one Hub lock, then reuses the Hub's own `FsResult` waiter shape (unique
//! `request_id`, bounded 30 s waiter, generation fencing). No second waiter table,
//! no new client frame and no change to any Agent-CLI arm is needed.
//!
//! The PTY itself, the durable transcript and the owner fence live on the node
//! (`loom-node/src/terminal_session.rs`, transplanted from DeskFleet MIT
//! `apps/daemon/src/{terminals,terminal-history,terminal-protocol}.ts`). A
//! terminal is only ever the node's own login shell: nothing here can start an
//! Agent CLI, convert a stdio pipe into a TTY, or name a program/argument/env.
//!
//! Wire contract, both sides deny unknown fields:
//!
//! * request  `{"requestId":..,"terminalId":..,"op":{"kind":..,..}}`
//! * reply    `{"requestId":..,"code":..,"terminal":..,"terminals":[..],"end":..,"data":..}`

use crate::auth::Session;
use crate::nodes::{Hub, leak_code, tenant_scope};
use crate::{WebState, error};
use axum::{
    Json, Router,
    extract::{Extension, Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loom_protocol::{ClientMessage, ServerMessage};
use serde::{Deserialize, Serialize};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

/// DeskFleet `MAX_TERMINAL_HISTORY_READ_BYTES`: one `read` never returns more.
pub(crate) const MAX_READ_BYTES: usize = 64 * 1024;
/// The node's own PTY input bound; enforced here before a frame is built.
pub(crate) const MAX_INPUT_BYTES: usize = 64 * 1024;
const MAX_ID_LEN: usize = 128;
const MAX_TITLE_CHARS: usize = 120;
const MAX_ROOT_BYTES: usize = 32 * 1024;
const MAX_RELATIVE_BYTES: usize = 4096;
/// DeskFleet bounds a reported shape at 1..=1000 per axis.
const MAX_DIMENSION: u16 = 1000;

const CODE_PROTOCOL: &str = "terminal_protocol";
const CODE_IDENTITY: &str = "terminal_identity";
const CODE_SIZE: &str = "terminal_size";
const CODE_TITLE: &str = "terminal_title";
const CODE_INPUT: &str = "terminal_input";
const CODE_READ_RANGE: &str = "terminal_read_range";
const CODE_DIRECTORY: &str = "terminal_directory";
/// The node did not advertise `WORKSPACE_TERMINAL_CAPABILITY_VERSION`, so this
/// Host refuses instead of sending a frame an old node cannot name.
const CODE_UNSUPPORTED: &str = "terminal_unsupported";

/// Every route this module owns. Merged by the lead with one line:
/// `.merge(nodes::process_pipe::terminal::routes())` inside the `authenticated`
/// router, so `Extension<Arc<Session>>` is already present.
pub(crate) fn routes() -> Router<WebState> {
    Router::new()
        .route("/nodes/{node_id}/directories", post(authorize_directory))
        .route(
            "/nodes/{node_id}/directories/browse",
            post(browse_directory),
        )
        .route("/nodes/{node_id}/terminal", post(call))
}

/// DeskFleet `sessionId`: `[A-Za-z0-9_-]{1,128}`. Also the node's transcript
/// directory name, so a separator or traversal form never reaches the disk.
pub(crate) fn valid_terminal_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) fn dimensions(cols: u16, rows: u16) -> Result<(), &'static str> {
    if !(1..=MAX_DIMENSION).contains(&cols) || !(1..=MAX_DIMENSION).contains(&rows) {
        return Err(CODE_SIZE);
    }
    Ok(())
}

/// Raw input bytes become the one base64 field the node accepts. The bound is
/// checked twice: here and on the node. A caller that already holds encoded
/// bytes may build `Op::Input` directly; `Request::admit` bounds those too.
#[allow(dead_code)]
pub(crate) fn encode_input(bytes: &[u8]) -> Result<String, &'static str> {
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(CODE_INPUT);
    }
    Ok(STANDARD.encode(bytes))
}

/// Transcript bytes for one already validated `read` reply.
pub(crate) fn decode_output(data: &str) -> Result<Vec<u8>, &'static str> {
    if data.len() > MAX_READ_BYTES.div_ceil(3) * 4 {
        return Err(CODE_READ_RANGE);
    }
    let bytes = STANDARD.decode(data).map_err(|_| CODE_READ_RANGE)?;
    if bytes.len() > MAX_READ_BYTES {
        return Err(CODE_READ_RANGE);
    }
    Ok(bytes)
}

/// `running`, `exited` or `interrupted`; the node's own vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Running,
    Exited,
    Interrupted,
}

/// The node's `Summary`, unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Summary {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Op {
    /// Start the node's own login shell in an authorized directory.
    Open {
        workspace_id: String,
        cwd: String,
        cols: u16,
        rows: u16,
        #[serde(default)]
        title: String,
        controller_id: String,
    },
    Attach {
        controller_id: String,
    },
    Detach {
        controller_id: String,
    },
    Input {
        controller_id: String,
        data: String,
    },
    Resize {
        controller_id: String,
        cols: u16,
        rows: u16,
    },
    Close {
        controller_id: String,
    },
    Read {
        offset: u64,
        length: u32,
    },
    List,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    pub request_id: String,
    pub terminal_id: String,
    pub op: Op,
}

impl Request {
    /// Local validation before a frame exists: an impossible shape never costs a
    /// round trip and never reaches the node.
    pub(crate) fn admit(terminal_id: String, op: Op) -> Result<Self, &'static str> {
        if !matches!(&op, Op::List) && !valid_terminal_id(&terminal_id) {
            return Err(CODE_IDENTITY);
        }
        match &op {
            Op::Open {
                workspace_id,
                cwd,
                cols,
                rows,
                title,
                controller_id,
            } => {
                if !valid_workspace_id(workspace_id) || !valid_terminal_id(controller_id) {
                    return Err(CODE_IDENTITY);
                }
                dimensions(*cols, *rows)?;
                if !valid_absolute_path(cwd) {
                    return Err(CODE_DIRECTORY);
                }
                if title.chars().count() > MAX_TITLE_CHARS || title.chars().any(char::is_control) {
                    return Err(CODE_TITLE);
                }
            }
            Op::Attach { controller_id }
            | Op::Detach { controller_id }
            | Op::Close { controller_id } => {
                if !valid_terminal_id(controller_id) {
                    return Err(CODE_IDENTITY);
                }
            }
            Op::Input {
                controller_id,
                data,
            } => {
                if !valid_terminal_id(controller_id) {
                    return Err(CODE_IDENTITY);
                }
                if data.len() > MAX_INPUT_BYTES.div_ceil(3) * 4 {
                    return Err(CODE_INPUT);
                }
            }
            Op::Resize {
                controller_id,
                cols,
                rows,
            } => {
                if !valid_terminal_id(controller_id) {
                    return Err(CODE_IDENTITY);
                }
                dimensions(*cols, *rows)?;
            }
            Op::Read { length, .. } => {
                if *length == 0 || *length as usize > MAX_READ_BYTES {
                    return Err(CODE_READ_RANGE);
                }
            }
            Op::List => {}
        }
        Ok(Self {
            request_id: String::new(),
            terminal_id,
            op,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Reply {
    pub request_id: String,
    #[serde(default)]
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<Summary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub terminals: Vec<Summary>,
    /// Committed transcript length; `read` pages against it.
    #[serde(default)]
    pub end: u64,
    /// Base64 output bytes for `read`; empty otherwise.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub data: String,
}

impl Reply {
    pub(crate) fn failed(&self) -> Option<&str> {
        if self.code.is_empty() {
            None
        } else {
            Some(self.code.as_str())
        }
    }

    /// Bytes of this `read` reply, decoded and still bounded.
    #[allow(dead_code)]
    pub(crate) fn output(&self) -> Result<Vec<u8>, &'static str> {
        decode_output(&self.data)
    }
}

/// A workspace id is the authority's own token (`[A-Za-z0-9_.-]`, bounded).
fn valid_workspace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn valid_absolute_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ROOT_BYTES
        && !value.contains('\0')
        && std::path::Path::new(value).is_absolute()
}

/// One node must have advertised `WORKSPACE_TERMINAL_CAPABILITY_VERSION` before
/// this Host sends it any terminal frame or directory enrollment. A node that
/// only advertises Workspace RPC version 1 is an old node and is refused here.
///
/// The capability check and the socket it authorizes are read under **one** Hub
/// lock inside [`fenced_call`]: a reconnect that swaps in an old node between a
/// boolean check and the send can therefore never receive this frame. `ListDir`
/// keeps its existing, ungated path.
async fn fenced_call(
    hub: &Hub,
    node_id: &str,
    request_id: &str,
    message: ServerMessage,
    gate: bool,
) -> Result<ClientMessage, &'static str> {
    let (done, reply) = tokio::sync::oneshot::channel();
    let ticket = uuid::Uuid::new_v4().simple().to_string();
    let outbound = {
        let mut inner = hub.inner.lock().await;
        let node = inner.nodes.get(node_id).ok_or("node_offline")?;
        if gate
            && !node
                .workspace_rpc_versions
                .contains(&loom_protocol::WORKSPACE_TERMINAL_CAPABILITY_VERSION)
        {
            return Err(CODE_UNSUPPORTED);
        }
        // Captured under the same lock as the verdict: this exact socket, or no
        // frame at all.
        let outbound = node.outbound.clone().ok_or("node_offline")?;
        let generation = node.generation;
        if inner.fs_waiters.contains_key(request_id) {
            return Err("node_fs_busy");
        }
        if inner.fs_waiters.len() >= 32 {
            return Err("node_fs_capacity");
        }
        inner.fs_waiters.insert(
            request_id.to_owned(),
            crate::nodes::FsWait {
                node_id: node_id.to_owned(),
                generation,
                ticket: ticket.clone(),
                deadline: Instant::now() + Duration::from_secs(30),
                done,
            },
        );
        outbound
    };
    let sent = tokio::time::timeout(
        Duration::from_secs(2),
        outbound.send_text(message.to_json()),
    )
    .await;
    let result = if !matches!(sent, Ok(true)) {
        Err("node_offline")
    } else {
        match tokio::time::timeout(Duration::from_secs(30), reply).await {
            Ok(Ok(message)) => Ok(message),
            _ => Err("node_offline"),
        }
    };
    let mut inner = hub.inner.lock().await;
    if inner
        .fs_waiters
        .get(request_id)
        .is_some_and(|wait| wait.ticket == ticket)
    {
        inner.fs_waiters.remove(request_id);
    }
    result
}

/// The typed protocol frame. Both `loom-protocol` and the node read this exact
/// shape, so a host that cannot build it refuses before the socket is touched.
fn terminal_frame(request_id: &str, document: String) -> ServerMessage {
    ServerMessage::Terminal {
        request_id: request_id.to_owned(),
        request: document,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Body {
    #[serde(default)]
    terminal_id: String,
    op: Op,
}

/// One explicit interactive-terminal operation on a node this Session owns.
///
/// The node is resolved through the caller's tenant only: a node another tenant
/// paired is `node_not_found`, never an existence oracle. The node then admits
/// the working directory through its own workspace authority (a Git worktree
/// record, else an explicitly authorized ordinary directory), so the Host never
/// forwards a path the node has not already recorded.
pub(crate) async fn call(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(node_id): Path<String>,
    body: Result<Json<Body>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, CODE_PROTOCOL);
    };
    if let Err(denial) = admit_node(&state, &session, &node_id).await {
        return denial;
    }
    let request = match Request::admit(body.terminal_id, body.op) {
        Ok(request) => request,
        Err(code) => return error(StatusCode::BAD_REQUEST, code),
    };
    let request_id = format!("terminal_{}", uuid::Uuid::new_v4().simple());
    let request = Request {
        request_id: request_id.clone(),
        ..request
    };
    let document = match serde_json::to_string(&request) {
        Ok(document) => document,
        Err(_) => return error(StatusCode::BAD_REQUEST, CODE_PROTOCOL),
    };
    let frame = terminal_frame(&request_id, document);
    let reply = match fenced_call(&state.nodes, &node_id, &request_id, frame, true).await {
        Ok(ClientMessage::FsResult { code, data, .. }) => {
            let reply: Reply = match serde_json::from_str(&data) {
                Ok(reply) => reply,
                Err(_) => return error(StatusCode::CONFLICT, CODE_PROTOCOL),
            };
            if reply.request_id != request_id {
                return error(StatusCode::CONFLICT, CODE_PROTOCOL);
            }
            if !code.is_empty() && reply.code.is_empty() {
                return error(StatusCode::CONFLICT, public_code(&code));
            }
            reply
        }
        Ok(_) => return error(StatusCode::CONFLICT, CODE_PROTOCOL),
        Err(code) => return error(StatusCode::CONFLICT, leak_code(code)),
    };
    if let Some(code) = reply.failed() {
        return error(status_for(code), public_code(code));
    }
    Json(reply).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AuthorizeDirectory {
    workspace_id: String,
    root: String,
}

/// Owner-only enrollment of one ordinary (non-Git) directory as a node root.
///
/// The node canonicalizes the path, refuses a filesystem or share root, binds the
/// directory to exactly this `workspaceId` and answers on the existing `FsResult`
/// lane. Nothing is created and nothing is enumerated here.
pub(crate) async fn authorize_directory(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(node_id): Path<String>,
    body: Result<Json<AuthorizeDirectory>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, CODE_PROTOCOL);
    };
    if let Err(denial) = require_owner(&state, &session) {
        return denial;
    }
    if let Err(denial) = admit_node(&state, &session, &node_id).await {
        return denial;
    }
    if !valid_workspace_id(&body.workspace_id) {
        return error(StatusCode::BAD_REQUEST, CODE_IDENTITY);
    }
    if !valid_absolute_path(&body.root) {
        return error(StatusCode::BAD_REQUEST, CODE_DIRECTORY);
    }
    // Enrollment is a new frame for an old node too; the capability and the
    // socket are read under one lock inside `fenced_call`.
    let workspace_id = body.workspace_id;
    let request_id = format!("terminal_{}", uuid::Uuid::new_v4().simple());
    let message = ServerMessage::AuthorizeWorkspaceDirectory {
        request_id: request_id.clone(),
        workspace_id: workspace_id.clone(),
        root: body.root,
    };
    match fenced_call(&state.nodes, &node_id, &request_id, message, true).await {
        Ok(ClientMessage::FsResult { code, .. }) if code.is_empty() => {
            Json(serde_json::json!({ "authorized": true, "workspaceId": workspace_id }))
                .into_response()
        }
        Ok(ClientMessage::FsResult { code, .. }) => error(StatusCode::CONFLICT, leak_code(&code)),
        Ok(_) => error(StatusCode::CONFLICT, CODE_PROTOCOL),
        Err(code) => error(StatusCode::CONFLICT, leak_code(code)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BrowseDirectory {
    root: String,
    #[serde(default)]
    relative: String,
}

/// Owner-only read-only listing of a directory on a node this Session owns.
///
/// The root is chosen by this authenticated Owner exactly like the existing
/// `ListDir` path: the node bounds the listing itself and refuses an escape, and
/// this handler never writes, creates or deletes anything.
pub(crate) async fn browse_directory(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(node_id): Path<String>,
    body: Result<Json<BrowseDirectory>, JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, CODE_PROTOCOL);
    };
    if let Err(denial) = require_owner(&state, &session) {
        return denial;
    }
    if let Err(denial) = admit_node(&state, &session, &node_id).await {
        return denial;
    }
    if !valid_absolute_path(&body.root) {
        return error(StatusCode::BAD_REQUEST, CODE_DIRECTORY);
    }
    if body.relative.len() > MAX_RELATIVE_BYTES || body.relative.contains('\0') {
        return error(StatusCode::BAD_REQUEST, CODE_DIRECTORY);
    }
    let request_id = format!("terminal_{}", uuid::Uuid::new_v4().simple());
    let message = ServerMessage::ListDir {
        request_id: request_id.clone(),
        root: body.root,
        relative: body.relative,
    };
    match fenced_call(&state.nodes, &node_id, &request_id, message, false).await {
        Ok(ClientMessage::FsResult {
            code,
            entries,
            truncated,
            ..
        }) if code.is_empty() => Json(serde_json::json!({
            "entries": entries,
            "truncated": truncated,
        }))
        .into_response(),
        Ok(ClientMessage::FsResult { code, .. }) => error(StatusCode::CONFLICT, leak_code(&code)),
        Ok(_) => error(StatusCode::CONFLICT, CODE_PROTOCOL),
        Err(code) => error(StatusCode::CONFLICT, leak_code(code)),
    }
}

/// Live Owner verdict for a Host-global capability: the identity store decides,
/// so closing or disabling the Owner closes this surface on the next request.
fn require_owner(state: &WebState, session: &Session) -> Result<(), Response> {
    match crate::owner_route_denial(crate::session_role(state, session)) {
        Some(denial) => Err(denial),
        None => Ok(()),
    }
}

/// The node must belong to this Session's tenant: a wrong guess is
/// `node_not_found`, never an existence oracle.
async fn admit_node(state: &WebState, session: &Session, node_id: &str) -> Result<(), Response> {
    match state
        .nodes
        .assert_node_owned_by_tenant(tenant_scope(session), node_id)
        .await
    {
        Ok(()) => Ok(()),
        Err(code) => {
            // An unreadable ownership side table is not a missing node, and a
            // missing node is never "another tenant's".
            if matches!(code, "node_store_unavailable" | "node_tenant_unavailable") {
                Err(error(StatusCode::SERVICE_UNAVAILABLE, code))
            } else {
                Err(error(StatusCode::NOT_FOUND, "node_not_found"))
            }
        }
    }
}

/// The one closed mapping from a node refusal to an HTTP status.
fn status_for(code: &str) -> StatusCode {
    match code {
        "terminal_identity"
        | "terminal_protocol"
        | "terminal_size"
        | "terminal_title"
        | "terminal_input"
        | "terminal_read_range" => StatusCode::BAD_REQUEST,
        "terminal_unauthorized" | "terminal_directory" => StatusCode::FORBIDDEN,
        "terminal_not_found" => StatusCode::NOT_FOUND,
        _ => StatusCode::CONFLICT,
    }
}

/// A refusal code this Host is willing to publish. Anything else becomes a
/// generic conflict so a node can never inject text through a code field.
fn public_code(code: &str) -> &'static str {
    match code {
        "terminal_identity" => "terminal_identity",
        "terminal_protocol" => "terminal_protocol",
        "terminal_size" => "terminal_size",
        "terminal_title" => "terminal_title",
        "terminal_identity_conflict" => "terminal_identity_conflict",
        "terminal_capacity" => "terminal_capacity",
        "terminal_unauthorized" => "terminal_unauthorized",
        "terminal_directory" => "terminal_directory",
        "terminal_storage" => "terminal_storage",
        "terminal_spawn_failed" => "terminal_spawn_failed",
        "terminal_not_found" => "terminal_not_found",
        "terminal_not_running" => "terminal_not_running",
        "terminal_attached" => "terminal_attached",
        "terminal_not_attached" => "terminal_not_attached",
        "terminal_input" => "terminal_input",
        "terminal_resize_failed" => "terminal_resize_failed",
        "terminal_read_range" => "terminal_read_range",
        "terminal_closed" => "terminal_closed",
        "terminal_unavailable" => "terminal_unavailable",
        "terminal_transcript_unavailable" => "terminal_transcript_unavailable",
        "terminal_event_stream_ended" => "terminal_event_stream_ended",
        "terminal_event_stream_failed" => "terminal_event_stream_failed",
        _ => "terminal_refused",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary() -> Summary {
        Summary {
            id: "tty-1".to_owned(),
            title: "shell".to_owned(),
            cwd: "/work".to_owned(),
            cols: 80,
            rows: 24,
            status: Status::Running,
            exit_code: None,
            workspace_id: Some("workspace-1".to_owned()),
        }
    }

    #[test]
    fn terminal_identifiers_are_bounded_and_path_free() {
        assert!(valid_terminal_id("tty-1_A"));
        let oversized = "a".repeat(MAX_ID_LEN + 1);
        for rejected in ["", "a/b", "../x", "a.b", oversized.as_str()] {
            assert!(!valid_terminal_id(rejected), "{rejected:?} must be refused");
        }
        // A workspace id is the authority's token and may carry a dot.
        assert!(valid_workspace_id("ws_plain.1"));
        assert!(!valid_workspace_id("../x"));
        assert!(valid_absolute_path("/work/loom"));
        assert!(!valid_absolute_path("relative/path"));
        assert!(!valid_absolute_path(""));
    }

    #[test]
    fn shapes_and_windows_are_checked_before_a_frame_exists() {
        assert!(dimensions(80, 24).is_ok());
        assert_eq!(dimensions(0, 24), Err(CODE_SIZE));
        assert_eq!(dimensions(80, 1001), Err(CODE_SIZE));

        let too_much = vec![b'x'; MAX_INPUT_BYTES + 1];
        assert_eq!(encode_input(&too_much), Err(CODE_INPUT));
        let encoded = encode_input(b"ls\r").expect("input encodes");
        assert_eq!(STANDARD.decode(encoded).unwrap(), b"ls\r".to_vec());
        assert_eq!(decode_output("not base64!"), Err(CODE_READ_RANGE));
        assert_eq!(
            decode_output(&STANDARD.encode(vec![b'x'; MAX_READ_BYTES + 1])),
            Err(CODE_READ_RANGE)
        );
    }

    #[test]
    fn a_request_document_keeps_the_node_contract() {
        let request = Request::admit(
            "tty-1".to_owned(),
            Op::Input {
                controller_id: "controller-1".to_owned(),
                data: encode_input(b"hi").expect("input"),
            },
        )
        .expect("request admitted");
        let document = serde_json::to_string(&Request {
            request_id: "terminal_1".to_owned(),
            ..request
        })
        .expect("request serializes");
        let value: serde_json::Value = serde_json::from_str(&document).expect("json");
        assert_eq!(value["requestId"], "terminal_1");
        assert_eq!(value["terminalId"], "tty-1");
        assert_eq!(value["op"]["kind"], "input");
        assert_eq!(value["op"]["controllerId"], "controller-1");
        // The same document parses back into the same request.
        let parsed: Request = serde_json::from_str(&document).expect("request parses");
        assert_eq!(parsed.terminal_id, "tty-1");
        // Unknown fields and impossible shapes never leave this process.
        assert!(
            serde_json::from_str::<Request>(&document.replace("\"op\"", "\"x\":1,\"op\"")).is_err()
        );
        assert_eq!(
            Request::admit(
                "../x".to_owned(),
                Op::Attach {
                    controller_id: "controller-1".to_owned(),
                },
            )
            .err(),
            Some(CODE_IDENTITY)
        );
        assert_eq!(
            Request::admit(
                "tty-1".to_owned(),
                Op::Read {
                    offset: 0,
                    length: 0,
                },
            )
            .err(),
            Some(CODE_READ_RANGE)
        );
        // An Open never forwards a relative or oversized working directory.
        assert_eq!(
            Request::admit(
                "tty-1".to_owned(),
                Op::Open {
                    workspace_id: "ws_plain".to_owned(),
                    cwd: "relative".to_owned(),
                    cols: 80,
                    rows: 24,
                    title: String::new(),
                    controller_id: "controller-1".to_owned(),
                },
            )
            .err(),
            Some(CODE_DIRECTORY)
        );
        // A list needs no terminal id.
        assert!(Request::admit(String::new(), Op::List).is_ok());
    }

    #[test]
    fn a_reply_is_decoded_and_a_refusal_stays_closed() {
        let document = serde_json::json!({
            "requestId": "terminal_1",
            "code": "",
            "terminal": summary(),
            "end": 11,
            "data": STANDARD.encode(b"hello world"),
        })
        .to_string();
        let reply: Reply = serde_json::from_str(&document).expect("reply parses");
        assert!(reply.failed().is_none());
        assert_eq!(reply.end, 11);
        assert_eq!(reply.output().unwrap(), b"hello world".to_vec());
        assert_eq!(reply.terminal.expect("summary").id, "tty-1");

        let refused: Reply =
            serde_json::from_str(r#"{"requestId":"terminal_2","code":"terminal_not_found"}"#)
                .expect("refusal parses");
        assert_eq!(refused.failed(), Some("terminal_not_found"));
        assert_eq!(status_for("terminal_not_found"), StatusCode::NOT_FOUND);
        assert_eq!(status_for("terminal_unauthorized"), StatusCode::FORBIDDEN);
        // An unknown code is published as a fixed generic code, never echoed.
        assert_eq!(public_code("path/to/secret"), "terminal_refused");
        assert_eq!(public_code("terminal_attached"), "terminal_attached");
    }

    #[test]
    fn a_terminal_frame_is_the_typed_protocol_message() {
        let frame = terminal_frame("terminal_1", String::from("{}"));
        let ServerMessage::Terminal {
            request_id,
            request,
        } = frame
        else {
            panic!("a terminal request is the typed Terminal frame");
        };
        assert_eq!(request_id, "terminal_1");
        assert_eq!(request, "{}");
    }
}
