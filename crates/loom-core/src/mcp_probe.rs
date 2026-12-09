// Adapted from pi-mcp-adapter/mcp-probe.ts (MIT).
// Upstream: 12fb420d9f82174da0ab1c83638dd107a11ad30a
// Copyright (c) 2026 Nico Bailon. Full MIT notice in THIRD_PARTY_NOTICES.md.

//! Unauthenticated protocol pre-flight, not a tool call or an authorization check.
//! The only entry point takes a saved identity and revision, never a caller's URL.

use std::time::Duration;

use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, WWW_AUTHENTICATE};
use reqwest::{Client, Response, StatusCode, redirect};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};
use url::Url;

use crate::mcp::McpConfigStore;

const BUDGET: Duration = Duration::from_secs(5);
const MAX_BODY: usize = 64 * 1024;
const DISCOVER_VERSION: &str = "2026-07-28";
const INITIALIZE_VERSION: &str = "2025-06-18";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProbeParams {
    server_id: String,
    expected_config_digest: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Strategy {
    Discover,
    Initialize,
    Sse,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Endpoint {
    McpDiscover,
    JsonRpc,
    Sse,
    Html,
    RedirectRefused,
    ServerError,
    HttpError,
    Unrecognized,
    BodyTooLarge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Challenge {
    Bearer,
    Unspecified,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Timeout,
    ConnectionFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", content = "classification", rename_all = "snake_case")]
enum Outcome {
    Reachable(Endpoint),
    AuthRequired(Challenge),
    Unreachable(Failure),
    InvalidUrl,
    UnsupportedTransport,
    Conflict,
    NotFound,
    ConfigUnavailable,
}

// Only locally classified facts cross the RPC boundary. Not even serverInfo.name,
// the challenge parameters, error messages, or Location are safe to echo.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProbeResult {
    #[serde(flatten)]
    outcome: Outcome,
    latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    strategy: Option<Strategy>,
}

fn saved_target(store: &McpConfigStore, params: ProbeParams) -> Result<Url, Outcome> {
    // inspect (unlike get) never initializes files or repairs permissions. The
    // redacted endpoint and digest come from the SAME load. No assignments,
    // unmasked definition, or saved headers are needed for this operation.
    let view = store
        .inspect(&Default::default())
        .map_err(|_| Outcome::ConfigUnavailable)?;
    if view.config_digest != params.expected_config_digest {
        return Err(Outcome::Conflict);
    }
    if view.file_issue.is_some() || view.permission_issue {
        return Err(Outcome::ConfigUnavailable);
    }
    let server = view
        .servers
        .iter()
        .find(|server| server.server_id == params.server_id)
        .ok_or(Outcome::NotFound)?;
    if server.transport != "streamable_http" {
        return Err(Outcome::UnsupportedTransport);
    }
    let url = Url::parse(&server.endpoint).map_err(|_| Outcome::InvalidUrl)?;
    // Never probe an address with embedded credentials or potential query
    // tokens; silently stripping them would test a different resource.
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Outcome::InvalidUrl);
    }
    Ok(url)
}

pub(crate) async fn probe_saved_server(store: &McpConfigStore, params: ProbeParams) -> ProbeResult {
    probe_with_budget(store, params, BUDGET).await
}

async fn probe_with_budget(
    store: &McpConfigStore,
    params: ProbeParams,
    budget: Duration,
) -> ProbeResult {
    let start = Instant::now();
    let store = store.clone();
    // One deadline includes the read-only snapshot, DNS, response bodies and
    // fallbacks. A slow filesystem read cannot start HTTP after cancellation.
    let operation = async {
        let url = tokio::task::spawn_blocking(move || saved_target(&store, params))
            .await
            .map_err(|_| Outcome::ConfigUnavailable)??;
        detect(&url).await.map_err(|error| {
            Outcome::Unreachable(if error.is_timeout() {
                Failure::Timeout
            } else {
                Failure::ConnectionFailed
            })
        })
    };
    let observation = timeout_at(start + budget, operation)
        .await
        .unwrap_or(Err(Outcome::Unreachable(Failure::Timeout)));
    let (outcome, http_status, strategy) = match observation {
        Ok(reply) => (
            reply.outcome,
            Some(reply.status.as_u16()),
            Some(reply.strategy),
        ),
        Err(outcome) => (outcome, None, None),
    };
    ProbeResult {
        outcome,
        latency_ms: start.elapsed().as_millis() as u64,
        http_status,
        strategy,
    }
}

struct Reply {
    outcome: Outcome,
    status: StatusCode,
    strategy: Strategy,
}

fn post_mismatch(status: StatusCode) -> bool {
    matches!(status.as_u16(), 404 | 405 | 406 | 415)
}

async fn detect(url: &Url) -> reqwest::Result<Reply> {
    let client = Client::builder()
        .no_proxy()
        .redirect(redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()?;
    let modern = exchange(&client, url, Strategy::Discover).await?;
    let ambiguous_auth = modern.outcome == Outcome::AuthRequired(Challenge::Unspecified);
    let try_initialize = ambiguous_auth
        || modern.outcome == Outcome::Reachable(Endpoint::JsonRpc)
        || modern.status == StatusCode::BAD_REQUEST
        || post_mismatch(modern.status);
    if !try_initialize {
        return Ok(modern);
    }
    let post = exchange(&client, url, Strategy::Initialize).await?;
    let last = if post_mismatch(post.status) {
        exchange(&client, url, Strategy::Sse).await?
    } else {
        post
    };
    // Inconclusive legacy replies don't disprove a modern 401. A redirect,
    // server error or positive protocol signal always stands on its own.
    let inconclusive = matches!(
        last.outcome,
        Outcome::Reachable(Endpoint::Html | Endpoint::HttpError | Endpoint::Unrecognized)
    ) && last.status != StatusCode::ACCEPTED;
    if ambiguous_auth && inconclusive {
        return Ok(modern);
    }
    Ok(last)
}

async fn exchange(client: &Client, url: &Url, strategy: Strategy) -> reqwest::Result<Reply> {
    // Build each request from scratch. No session, cookies, environment proxy,
    // stored request headers or server-supplied endpoint enter the next request.
    let request = match strategy {
        Strategy::Discover => client
            .post(url.clone())
            .header(ACCEPT, "application/json, text/event-stream")
            .header("MCP-Protocol-Version", DISCOVER_VERSION)
            .header("Mcp-Method", "server/discover")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}})),
        Strategy::Initialize => client
            .post(url.clone())
            .header(ACCEPT, "application/json, text/event-stream")
            .json(&json!({
                "jsonrpc":"2.0","id":1,"method":"initialize",
                "params":{
                    "protocolVersion":INITIALIZE_VERSION,"capabilities":{},
                    "clientInfo":{"name":"loom-mcp-probe","version":"1"}
                }
            })),
        Strategy::Sse => client.get(url.clone()).header(ACCEPT, "text/event-stream"),
    };
    let response = request.send().await?;
    let status = response.status();
    let outcome = if status == StatusCode::UNAUTHORIZED {
        Outcome::AuthRequired(if bearer_challenge(response.headers()) {
            Challenge::Bearer
        } else {
            Challenge::Unspecified
        })
    } else {
        Outcome::Reachable(if status.is_redirection() {
            Endpoint::RedirectRefused
        } else if status.is_server_error() {
            Endpoint::ServerError
        } else if !status.is_success() {
            Endpoint::HttpError
        } else {
            classify_success(response, strategy).await?
        })
    };
    Ok(Reply {
        outcome,
        status,
        strategy,
    })
}

fn bearer_challenge(headers: &HeaderMap) -> bool {
    headers.get_all(WWW_AUTHENTICATE).iter().any(|value| {
        let Ok(value) = value.to_str() else {
            return false;
        };
        // Split challenge lists, not quoted realms containing a comma.
        let (mut quoted, mut escaped) = (false, false);
        value
            .split(|c| {
                if escaped {
                    escaped = false;
                } else if quoted && c == '\\' {
                    escaped = true;
                } else if c == '"' {
                    quoted = !quoted;
                }
                c == ',' && !quoted
            })
            .any(|part| {
                let part = part.trim();
                let (scheme, rest) = part.split_once([' ', '\t']).unwrap_or((part, ""));
                scheme.eq_ignore_ascii_case("Bearer") && !rest.trim_start().starts_with('=')
            })
    })
}

async fn classify_success(mut response: Response, strategy: Strategy) -> reqwest::Result<Endpoint> {
    let media_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or("")
        .trim();
    if media_type.eq_ignore_ascii_case("text/event-stream") {
        return Ok(Endpoint::Sse); // An SSE stream need not ever finish.
    }
    if media_type.eq_ignore_ascii_case("text/html") {
        return Ok(Endpoint::Html);
    }
    if strategy == Strategy::Sse {
        return Ok(Endpoint::Unrecognized);
    }
    let size = response.content_length();
    if size.is_some_and(|n| n > MAX_BODY as u64) {
        return Ok(Endpoint::BodyTooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > MAX_BODY - body.len() {
            return Ok(Endpoint::BodyTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    if let Ok(rpc) = serde_json::from_slice::<Value>(&body)
        && rpc["jsonrpc"] == "2.0"
    {
        // The probe always sends id 1. Do not mistake an unrelated RPC result
        // for a successful discovery. A parse/invalid-request error may use null.
        let same_id = rpc["id"].as_u64() == Some(1);
        match (rpc.get("result"), rpc.get("error")) {
            (Some(result), None) if same_id => {
                let modern = strategy == Strategy::Discover;
                return Ok(if modern && result["protocolVersion"] == DISCOVER_VERSION {
                    Endpoint::McpDiscover
                } else {
                    Endpoint::JsonRpc
                });
            }
            (None, Some(error))
                if (same_id || rpc.get("id").is_some_and(Value::is_null))
                    && error["code"].is_i64()
                    && error["message"].is_string() =>
            {
                return Ok(Endpoint::JsonRpc);
            }
            _ => {}
        }
    }
    let trimmed = body.trim_ascii_start();
    let starts_with = |prefix: &[u8]| {
        trimmed
            .get(..prefix.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
    };
    Ok(if starts_with(b"<!doctype html") || starts_with(b"<html") {
        Endpoint::Html
    } else {
        Endpoint::Unrecognized
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::{CreateMcpServerParams, McpMutationResult};
    use std::fs;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::time::timeout;

    struct Saved {
        store: McpConfigStore,
        id: String,
        digest: String,
    }

    impl Saved {
        fn new(definition: Value) -> Self {
            let root = std::env::temp_dir().join(format!("loom-probe-{}", uuid::Uuid::new_v4()));
            let store = McpConfigStore::new(root.join("mcp.json"));
            let agents = Default::default();
            let created = store
                .create(
                    CreateMcpServerParams {
                        expected_config_digest: store.get(&agents).unwrap().config_digest,
                        definition_json: json!({"mcpServers":{"sample":definition}}).to_string(),
                    },
                    &agents,
                )
                .unwrap();
            let McpMutationResult::Ok { config, .. } = created else {
                panic!("fixture server not saved");
            };
            assert!(!config.servers[0].enabled);
            Self {
                id: config.servers[0].server_id.clone(),
                digest: config.config_digest,
                store,
            }
        }

        fn http(url: &str) -> Self {
            Self::new(json!({"url":url,"headers":{
                "Authorization":"Bearer fixture-secret","X-Saved":"fixture-header","Cookie":"a=b"
            }}))
        }

        fn params(&self) -> ProbeParams {
            ProbeParams {
                server_id: self.id.clone(),
                expected_config_digest: self.digest.clone(),
            }
        }
    }

    impl Drop for Saved {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.store.path().parent().unwrap());
        }
    }

    fn reply(code: u16, headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {code} Fixture\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        )
    }

    async fn read_request(stream: &mut TcpStream) -> (String, Value) {
        let mut reader = BufReader::new(stream);
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") {
            assert!(reader.read_line(&mut head).await.unwrap() > 0);
            assert!(head.len() < 8192);
        }
        let head = head.to_ascii_lowercase();
        let len = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .map_or(0, |n| n.trim().parse::<usize>().unwrap());
        assert!(len < 4096);
        let mut bytes = vec![0; len];
        reader.read_exact(&mut bytes).await.unwrap();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (head, body)
    }

    // Each queued response is served exactly once, at the saved address. Keep
    // sockets open so a classifier that drains an SSE or oversized body fails.
    async fn run_script(replies: Vec<String>) -> ProbeResult {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let saved = Saved::http(&format!("http://{}/mcp", listener.local_addr().unwrap()));
        let before = fs::read(saved.store.path()).unwrap();
        let serve = async {
            let mut sockets = Vec::new();
            for (step, reply) in replies.iter().enumerate() {
                let (mut stream, _) = listener.accept().await.unwrap();
                let (head, body) = read_request(&mut stream).await;
                for forbidden in ["authorization:", "cookie:", "x-saved:", "mcp-session-id:"] {
                    assert!(!head.contains(forbidden));
                }
                assert!(!head.contains("fixture-secret"));
                match step {
                    0 => {
                        assert!(head.starts_with("post /mcp http/1.1\r\n"));
                        assert!(head.contains("mcp-protocol-version: 2026-07-28\r\n"));
                        assert!(head.contains("mcp-method: server/discover\r\n"));
                        assert!(head.contains("accept: application/json, text/event-stream\r\n"));
                        assert_eq!(
                            body,
                            json!({"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}})
                        );
                    }
                    1 => {
                        assert!(head.starts_with("post /mcp http/1.1\r\n"));
                        assert!(!head.contains("mcp-method:"));
                        assert_eq!(body["method"], "initialize");
                        assert_eq!(body["params"]["protocolVersion"], INITIALIZE_VERSION);
                        assert_eq!(body["params"]["capabilities"], json!({}));
                    }
                    2 => {
                        assert!(head.starts_with("get /mcp http/1.1\r\n"));
                        assert!(head.contains("accept: text/event-stream\r\n"));
                        assert_eq!(body, Value::Null);
                    }
                    _ => panic!("unexpected probe step"),
                }
                stream.write_all(reply.as_bytes()).await.unwrap();
                sockets.push(stream);
            }
            sockets
        };
        let (report, _open) = timeout(BUDGET + Duration::from_secs(2), async {
            tokio::join!(probe_saved_server(&saved.store, saved.params()), serve)
        })
        .await
        .expect("expected request sequence");
        assert_eq!(fs::read(saved.store.path()).unwrap(), before);
        report
    }

    #[tokio::test]
    async fn discover_reports_only_protocol_facts() {
        let body = json!({"jsonrpc":"2.0","id":1,"result":{
            "protocolVersion":DISCOVER_VERSION,"serverInfo":{"name":"fixture-secret"}
        }});
        let wire = reply(200, "Content-Type: application/json\r\n", &body.to_string());
        let report = run_script(vec![wire]).await;
        assert_eq!(
            serde_json::to_value(&report).unwrap(),
            json!({"status":"reachable","classification":"mcp_discover","strategy":"discover",
                   "httpStatus":200,"latencyMs":report.latency_ms})
        );
    }

    #[tokio::test]
    async fn unsupported_discovery_tries_initialize_then_only_gets_sse_on_post_mismatch() {
        let refused = reply(
            200,
            "Mcp-Session-Id: private\r\nSet-Cookie: secret=value\r\n",
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"unknown method"}}"#,
        );
        let initialized = reply(
            200,
            "",
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#,
        );
        let report = run_script(vec![refused, initialized]).await;
        assert_eq!(report.outcome, Outcome::Reachable(Endpoint::JsonRpc));
        assert_eq!(report.strategy, Some(Strategy::Initialize));

        let stream = "HTTP/1.1 200 OK\r\nContent-Type: Text/Event-Stream; charset=utf-8\r\n\r\n";
        let report = run_script(vec![reply(404, "", ""), reply(405, "", ""), stream.into()]).await;
        assert_eq!(report.outcome, Outcome::Reachable(Endpoint::Sse));
        assert_eq!(report.strategy, Some(Strategy::Sse));
    }

    #[tokio::test]
    async fn differentiates_http_responses_from_mcp_and_from_each_other() {
        for (code, headers, body, expected) in [
            (200, "Content-Type: text/html\r\n", "<html>", Endpoint::Html),
            (
                200,
                "",
                "<!doctype html><title>Home</title>",
                Endpoint::Html,
            ),
            (
                200,
                "",
                r#"{"result":"not JSON-RPC"}"#,
                Endpoint::Unrecognized,
            ),
            (403, "", "", Endpoint::HttpError),
            (
                503,
                "Content-Type: text/html\r\n",
                "<html>",
                Endpoint::ServerError,
            ),
        ] {
            let report = run_script(vec![reply(code, headers, body)]).await;
            assert_eq!(report.outcome, Outcome::Reachable(expected));
            assert_eq!(report.http_status, Some(code));
        }

        let bearer = reply(
            401,
            "WWW-Authenticate: Basic realm=\"a\"\r\nWWW-Authenticate: bEaReR realm=\"private\"\r\n",
            "",
        );
        let report = run_script(vec![bearer]).await;
        assert_eq!(report.outcome, Outcome::AuthRequired(Challenge::Bearer));
        let mismatch = reply(405, "", "");
        let report = run_script(vec![reply(401, "", ""), mismatch.clone(), mismatch]).await;
        assert_eq!(
            report.outcome,
            Outcome::AuthRequired(Challenge::Unspecified)
        );
        assert_eq!(report.strategy, Some(Strategy::Discover));
        for headers in ["", "WWW-Authenticate: Basic realm=\"a, Bearer token\"\r\n"] {
            let unauthorized = reply(401, headers, "");
            let report = run_script(vec![unauthorized.clone(), unauthorized]).await;
            assert_eq!(
                report.outcome,
                Outcome::AuthRequired(Challenge::Unspecified)
            );
            assert_eq!(report.http_status, Some(401));
        }
    }

    #[tokio::test]
    async fn over_limit_responses_are_not_parsed_even_without_content_length() {
        let len = MAX_BODY + 1;
        let known = format!("HTTP/1.1 200 OK\r\nContent-Length: {len}\r\n\r\n");
        let data = " ".repeat(MAX_BODY);
        let chunked = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{MAX_BODY:x}\r\n{data}\r\n1\r\n!\r\n0\r\n\r\n"
        );
        for wire in [known, chunked] {
            let report = run_script(vec![wire]).await;
            assert_eq!(report.outcome, Outcome::Reachable(Endpoint::BodyTooLarge));
        }
    }

    #[tokio::test]
    async fn redirects_are_terminal_at_every_step_and_the_target_gets_no_request() {
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = target.local_addr().unwrap();
        let location = format!("Location: http://{addr}/private\r\n");
        let redirect = reply(307, &location, "");
        let mismatch = reply(405, "", "");
        for script in [
            vec![redirect.clone()],
            vec![mismatch.clone(), redirect.clone()],
            vec![mismatch.clone(), mismatch, redirect],
        ] {
            let report = run_script(script).await;
            assert_eq!(
                report.outcome,
                Outcome::Reachable(Endpoint::RedirectRefused)
            );
            assert_eq!(report.http_status, Some(307));
        }
        assert_unused(&target).await;
    }

    async fn assert_unused(listener: &TcpListener) {
        let accepted = timeout(Duration::from_millis(50), listener.accept()).await;
        assert!(accepted.is_err(), "target received a connection");
    }

    #[tokio::test]
    async fn silent_endpoint_times_out_and_a_closed_connection_is_not_an_http_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let saved = Saved::http(&format!("http://{}/mcp", listener.local_addr().unwrap()));
        let budget = Duration::from_millis(200);
        let report = probe_with_budget(&saved.store, saved.params(), budget).await;
        assert_eq!(report.outcome, Outcome::Unreachable(Failure::Timeout));
        assert!(report.http_status.is_none());

        let other = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let saved = Saved::http(&format!("http://{}/mcp", other.local_addr().unwrap()));
        let reset = async { drop(other.accept().await.unwrap()) };
        let (report, ()) = timeout(BUDGET + Duration::from_secs(1), async {
            tokio::join!(probe_saved_server(&saved.store, saved.params()), reset)
        })
        .await
        .unwrap();
        assert_eq!(
            report.outcome,
            Outcome::Unreachable(Failure::ConnectionFailed)
        );
    }

    #[tokio::test]
    async fn legacy_fallback_does_not_restart_the_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let saved = Saved::http(&format!("http://{}/mcp", listener.local_addr().unwrap()));
        let budget = Duration::from_millis(600);
        let probe = probe_with_budget(&saved.store, saved.params(), budget);
        tokio::pin!(probe);
        let serve = async {
            let initialized = r#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
            for wire in [reply(405, "", ""), reply(200, "", initialized)] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let _ = read_request(&mut stream).await;
                // Individually in budget; together the two replies are too late.
                tokio::time::sleep(Duration::from_millis(400)).await;
                let _ = stream.write_all(wire.as_bytes()).await;
            }
        };
        let report = tokio::select! {
            report = &mut probe => report,
            () = serve => probe.await,
        };
        assert_eq!(report.outcome, Outcome::Unreachable(Failure::Timeout));
    }

    #[tokio::test]
    async fn selection_rejects_digest_drift_missing_identity_and_unsafe_urls_before_io() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let saved = Saved::http(&format!("http://{addr}/mcp"));
        let missing = McpConfigStore::new(saved.store.path().with_extension("missing"));
        let _ = probe_saved_server(&missing, saved.params()).await;
        assert!(!missing.path().exists());
        let mut unknown = saved.params();
        unknown.server_id = format!("http://{addr}/override");
        let report = probe_saved_server(&saved.store, unknown).await;
        assert_eq!(report.outcome, Outcome::NotFound);
        let mut bytes = fs::read(saved.store.path()).unwrap();
        bytes.push(b'\n');
        fs::write(saved.store.path(), &bytes).unwrap();
        let report = probe_saved_server(&saved.store, saved.params()).await;
        assert_eq!(report.outcome, Outcome::Conflict);
        assert_eq!(fs::read(saved.store.path()).unwrap(), bytes);

        for url in [
            format!("http://owner:fixture-secret@{addr}/mcp"),
            format!("http://{addr}/mcp?token=fixture-secret"),
            format!("http://{addr}/mcp#fragment"),
        ] {
            let saved = Saved::http(&url);
            let report = probe_saved_server(&saved.store, saved.params()).await;
            assert_eq!(report.outcome, Outcome::InvalidUrl);
        }
        let stdio = Saved::new(json!({"command":"must-not-be-executed"}));
        let report = probe_saved_server(&stdio.store, stdio.params()).await;
        assert_eq!(report.outcome, Outcome::UnsupportedTransport);
        assert_unused(&listener).await;
    }

    #[test]
    fn wire_params_cannot_select_a_url_headers_or_method() {
        for (key, value) in [
            ("url", json!("http://127.0.0.1/")),
            ("headers", json!({"Authorization":"fixture"})),
            ("method", json!("tools/call")),
        ] {
            let mut params = json!({"serverId":"id","expectedConfigDigest":"digest"});
            params[key] = value;
            assert!(serde_json::from_value::<ProbeParams>(params).is_err());
        }
    }
}
