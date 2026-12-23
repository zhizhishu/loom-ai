// SPDX-License-Identifier: MIT
// Copyright (c) 2026 mikka-current contributors. Adapted from Mikka docs/mcp.md.
use super::*;
use loom_core::muse_memory::MemoryStore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path as FsPath,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

const OWNER: &[&str] = &[
    "memory_recall",
    "memory_remember",
    "memory_forget",
    "memory_undo",
    "submit_artifact",
    "list_threads",
    "issue_worker_token",
];
const WORKER: &[&str] = &["report", "ask", "blocked", "submit_artifact"];
type Ledger = Arc<Tokens>;
struct Tokens {
    dir: PathBuf,
    lock: Mutex<()>,
}
#[derive(Serialize, Deserialize)]
struct Row {
    hash: String,
    name: String,
    created_at: u64,
    last_used: Option<u64>,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
impl Row {
    fn id(&self) -> &str {
        self.hash.get(..24).unwrap_or("")
    }
    fn public(&self) -> Value {
        json!({"id":self.id(),"name":self.name,"createdAt":self.created_at,"lastUsed":self.last_used})
    }
}
impl Tokens {
    fn change<T>(&self, update: impl FnOnce(&mut Vec<Row>) -> Result<(T, bool)>) -> Result<T> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| anyhow::anyhow!("token_store_locked"))?;
        let path = self.dir.join("loom-sidecar").join("mcp-tokens.json");
        let mut rows = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Vec<Row>>(&bytes)?,
            Err(e) if e.kind() == ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        let (value, dirty) = update(&mut rows)?;
        if dirty {
            fs::create_dir_all(path.parent().context("sidecar")?)?;
            let temp = path.with_extension(format!("{}.tmp", new_token()?));
            let write = || -> Result<()> {
                let mut options = fs::OpenOptions::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut f = options.create_new(true).write(true).open(&temp)?;
                serde_json::to_writer(&mut f, &rows)?;
                f.flush()?;
                f.sync_all()?;
                drop(f);
                fs::rename(&temp, &path)?;
                Ok(())
            };
            if let Err(e) = write() {
                let _ = fs::remove_file(&temp);
                return Err(e);
            }
        }
        Ok(value)
    }
    fn create(&self, name: &str) -> Result<Value> {
        ensure!(
            !name.trim().is_empty() && name.chars().count() <= 80,
            "token_name"
        );
        let token = format!("lom_{}", new_token()?);
        let row = Row {
            hash: format!("{:x}", Sha256::digest(token.as_bytes())),
            name: name.trim().into(),
            created_at: now(),
            last_used: None,
        };
        self.change(|rows| {
            ensure!(rows.len() < 256, "token_limit");
            let result = json!({"token":token,"entry":row.public()});
            rows.push(row);
            Ok((result, true))
        })
    }
    fn valid(&self, token: &str) -> Result<bool> {
        if token.len() != 68 || !token.starts_with("lom_") {
            return Ok(false);
        }
        let hash = format!("{:x}", Sha256::digest(token.as_bytes()));
        self.change(|rows| {
            let Some(row) = rows.iter_mut().find(|r| r.hash == hash) else {
                return Ok((false, false));
            };
            let ts = now();
            let dirty = row.last_used != Some(ts);
            row.last_used = Some(ts);
            Ok((true, dirty))
        })
    }
}
pub(super) fn routes(state: WebState, dir: PathBuf) -> Router<WebState> {
    let manage = Router::new()
        .route("/api/mcp/tokens", get(list).post(create))
        .route("/api/mcp/tokens/{id}", delete(revoke))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            management_owner,
        ))
        .route_layer(middleware::from_fn_with_state(state, authenticate));
    manage
        .route(
            "/api/mcp",
            post(rpc).layer(DefaultBodyLimit::max(13 * 1024 * 1024)),
        )
        .layer(Extension(Arc::new(Tokens {
            dir,
            lock: Mutex::new(()),
        })))
}
fn management_role(role: Option<UserRole>) -> std::result::Result<(), StatusCode> {
    match role {
        Some(UserRole::Owner) => Ok(()),
        Some(UserRole::Member) => Err(StatusCode::FORBIDDEN),
        None => Err(StatusCode::UNAUTHORIZED),
    }
}
async fn management_owner(State(s): State<WebState>, req: Request, next: Next) -> Response {
    let role = req
        .extensions()
        .get::<Arc<Session>>()
        .and_then(|session| session_role(&s, session));
    match management_role(role) {
        Ok(()) => next.run(req).await,
        Err(code) => error(code, "owner_required"),
    }
}
fn management_reply(r: Result<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "token_store_unavailable"),
    }
}
async fn list(Extension(t): Extension<Ledger>) -> Response {
    management_reply(t.change(|rows| {
        Ok((
            json!({"tokens":rows.iter().map(Row::public).collect::<Vec<_>>()}),
            false,
        ))
    }))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewToken {
    name: String,
}
async fn create(Extension(t): Extension<Ledger>, Json(body): Json<NewToken>) -> Response {
    if body.name.trim().is_empty() || body.name.chars().count() > 80 {
        return error(StatusCode::BAD_REQUEST, "token_name");
    }
    management_reply(t.create(&body.name))
}
async fn revoke(Extension(t): Extension<Ledger>, Path(id): Path<String>) -> Response {
    management_reply(t.change(|rows| {
        let n = rows.len();
        rows.retain(|r| r.id() != id);
        let changed = n != rows.len();
        Ok((json!({"revoked":changed}), changed))
    }))
}
fn problem(status: StatusCode, id: Value, code: i32, msg: &str) -> Response {
    let mut response = (
        status,
        Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}})),
    )
        .into_response();
    if status == StatusCode::UNAUTHORIZED {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer realm=\"LOOM MCP\""),
        );
    }
    response
}
fn specs(worker: bool) -> Vec<Value> {
    let text = json!({"type":"string"});
    (if worker {WORKER} else {OWNER}).iter().map(|&name| {
        let (description,mut properties,mut required)=match name {
            "memory_recall"=>("查找相关记忆",json!({"query":text,"limit":{"type":"integer","minimum":1,"maximum":50}}),vec!["query"]),
            "memory_remember"=>("记下一件事",json!({"text":text,"source":{"enum":["user","project"]}}),vec!["text"]),
            "memory_forget"=>("从随身记忆移除，可撤销",json!({"id":text}),vec!["id"]),
            "memory_undo"=>("撤销一次记忆变更",json!({"changeId":text}),vec!["changeId"]),
            "report"=>("报告进度",json!({"text":text}),vec!["text"]),
            "ask"=>("向用户提问",json!({"question":text,"options":{"type":"array","items":text},"context":text}),vec!["question"]),
            "blocked"=>("说明阻碍",json!({"reason":text}),vec!["reason"]),
            "submit_artifact"=>("交付可预览的文档",json!({"kind":{"enum":["markdown","html"]},"title":text,"content":text}),vec!["title","kind","content"]),
            "issue_worker_token"=>("为正在运行的后台工兵签发受限 4 信号回传令牌",json!({"runId":text}),vec!["runId"]),
            _=>("列出可访问的对话",json!({}),vec![]),
        };
        if name=="submit_artifact" {
            if worker {properties["file_path"]=text.clone();} else {properties["threadId"]=text.clone();required.push("threadId");}
        }
        json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}})
    }).collect()
}
fn field<'a>(a: &'a Value, key: &str, limit: usize) -> Result<&'a str> {
    a[key]
        .as_str()
        .filter(|v| !v.trim().is_empty() && v.len() <= limit)
        .context("invalid_arguments")
}
fn visible(s: &WebState, thread: &str) -> bool {
    loom_core::camp_id::ThreadId::parse(thread).is_ok()
        && (!s.multiuser.enabled() || s.multiuser.camp_visible(auth::CLOUD_OWNER_ID, thread))
}
async fn core(s: &WebState, method: &'static str, params: Value) -> Result<Value> {
    let editor = DraftClient::verified_web(&new_token()?)?;
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        s.core
            .request_for_editor_as_owner(method, params, editor, true),
    )
    .await??;
    ensure!(reply.error.is_none(), "core_rejected");
    reply.result.context("result_unavailable")
}
fn allowed_args(name: &str, worker: bool, args: &Value) -> bool {
    specs(worker)
        .into_iter()
        .find(|x| x["name"] == name)
        .is_some_and(|x| {
            let schema = &x["inputSchema"];
            args.as_object().is_some_and(|a| {
                a.keys().all(|k| schema["properties"].get(k).is_some())
                    && schema["required"].as_array().is_some_and(|v| {
                        v.iter()
                            .all(|k| k.as_str().is_some_and(|k| a.contains_key(k)))
                    })
            })
        })
}
async fn memory(dir: &FsPath, name: &str, a: &Value) -> Result<Value> {
    let mut db = MemoryStore::open(dir)?;
    Ok(match name {
        "memory_recall" => {
            let limit = match a.get("limit") {
                None => 8,
                Some(v) => v
                    .as_u64()
                    .filter(|v| (1..=50).contains(v))
                    .context("invalid_limit")?,
            };
            json!(
                db.search_hybrid(field(a, "query", 8192)?, limit as usize)
                    .await?
            )
        }
        "memory_remember" => {
            let source = a
                .get("source")
                .map(|v| v.as_str().unwrap_or(""))
                .unwrap_or("user");
            ensure!(matches!(source, "user" | "project"), "invalid_source");
            json!(db.remember(field(a, "text", 65536)?, source, false)?)
        }
        "memory_forget" => json!({"changeId":db.forget(field(a,"id",128)?)?}),
        "memory_undo" => {
            db.undo_change(field(a, "changeId", 128)?)?;
            json!({"restored":true})
        }
        _ => anyhow::bail!("unknown_tool"),
    })
}
async fn call(
    s: &WebState,
    t: &Tokens,
    token: &str,
    scope: Option<&str>,
    name: &str,
    args: Value,
) -> Result<Value> {
    ensure!(
        allowed_args(name, scope.is_some(), &args),
        "invalid_arguments"
    );
    if let Some(scope) = scope {
        ensure!(visible(s, scope), "invalid_thread");
        // Core re-verifies the token/run while recording; no path or actor supplied by the caller.
        return core(
            s,
            "host.mcp.deliver",
            json!({"workerToken":token,"name":name,"args":args}),
        )
        .await;
    }
    match name {
        "memory_recall" | "memory_remember" | "memory_forget" | "memory_undo" => {
            memory(&t.dir, name, &args).await
        }
        "submit_artifact" => {
            ensure!(visible(s, field(&args, "threadId", 128)?), "invalid_thread");
            core(s, "host.mcp.deliver", json!({"name":name,"args":args})).await
        }
        "list_threads" => {
            let result = core(s, "threads.list", json!({})).await?;
            let rows = result
                .as_array()
                .or_else(|| result["threads"].as_array())
                .context("thread_list")?;
            Ok(json!(
                rows.iter()
                    .filter_map(|r| {
                        let id = r["id"].as_str()?;
                        visible(s, id).then(|| json!({"threadId":id,"title":r["title"]}))
                    })
                    .collect::<Vec<_>>()
            ))
        }
        "issue_worker_token" => {
            let out = core(
                s,
                "host.mcp.worker.issue",
                json!({"runId":field(&args,"runId",160)?}),
            )
            .await?;
            ensure!(
                out["threadId"].as_str().is_some_and(|id| visible(s, id)),
                "invalid_thread"
            );
            Ok(out)
        }
        _ => anyhow::bail!("unknown_tool"),
    }
}
fn handshake(method: &str, p: &Value, worker: bool) -> Option<Value> {
    Some(match method {
        "initialize" => {
            let proposed = p["protocolVersion"].as_str();
            let version = match proposed {
                Some("2025-03-26") => "2025-03-26",
                Some("2025-06-18") => "2025-06-18",
                _ => "2025-11-25",
            };
            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"loom","version":"1"}})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":specs(worker)}),
        _ => return None,
    })
}
async fn rpc(
    State(s): State<WebState>,
    Extension(t): Extension<Ledger>,
    headers: HeaderMap,
    body: std::result::Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let unauthorized = || {
        problem(
            StatusCode::UNAUTHORIZED,
            Value::Null,
            -32001,
            "Invalid or missing MCP bearer",
        )
    };
    let _transition = s.multiuser.identity_transition.read().await;
    if identity_role(&s, auth::CLOUD_OWNER_ID) != Some(UserRole::Owner) {
        return unauthorized();
    }
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return unauthorized();
    };
    let Ok(_slot) = s.requests.clone().try_acquire_owned() else {
        return problem(StatusCode::TOO_MANY_REQUESTS, Value::Null, -32000, "Busy");
    };
    let scope = if token.starts_with("mkw_") {
        // The issuer lives in Core, not necessarily in this HTTP process.
        let Ok(binding) = core(&s, "host.mcp.worker", json!({"workerToken":token})).await else {
            return unauthorized();
        };
        let Some(thread) = binding["threadId"].as_str().filter(|id| visible(&s, id)) else {
            return unauthorized();
        };
        Some(thread.to_owned())
    } else if t.valid(token).unwrap_or(false) {
        None
    } else {
        return unauthorized();
    };
    let Ok(Json(req)) = body else {
        return problem(StatusCode::BAD_REQUEST, Value::Null, -32700, "Invalid body");
    };
    let id = req["id"].clone();
    let Some(method) = req["method"].as_str().filter(|_| req["jsonrpc"] == "2.0") else {
        return problem(StatusCode::BAD_REQUEST, id, -32600, "Invalid request");
    };
    if !req.as_object().is_some_and(|o| o.contains_key("id")) {
        return if method == "notifications/initialized" {
            StatusCode::ACCEPTED.into_response()
        } else {
            problem(
                StatusCode::BAD_REQUEST,
                Value::Null,
                -32600,
                "Request id required",
            )
        };
    }
    if !id.is_string() && !id.is_number() {
        return problem(
            StatusCode::BAD_REQUEST,
            Value::Null,
            -32600,
            "Invalid request id",
        );
    }
    let p = &req["params"];
    let result = if let Some(v) = handshake(method, p, scope.is_some()) {
        v
    } else if method == "tools/call" {
        let name = p["name"].as_str().unwrap_or("");
        if !(if scope.is_some() { WORKER } else { OWNER }).contains(&name) {
            return problem(StatusCode::OK, id, -32602, "Unknown tool");
        }
        match call(
            &s,
            &t,
            token,
            scope.as_deref(),
            name,
            p.get("arguments").cloned().unwrap_or_else(|| json!({})),
        )
        .await
        {
            Ok(v) => json!({"content":[{"type":"text","text":v.to_string()}]}),
            Err(_) => {
                json!({"isError":true,"content":[{"type":"text","text":"Request rejected; check the tool arguments and current access."}]})
            }
        }
    } else {
        return problem(StatusCode::OK, id, -32601, "Method not found");
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn auth_and_isolation() {
        assert_eq!(management_role(None), Err(StatusCode::UNAUTHORIZED));
        assert_eq!(
            management_role(Some(UserRole::Member)),
            Err(StatusCode::FORBIDDEN)
        );
        assert!(management_role(Some(UserRole::Owner)).is_ok());
        assert_eq!(
            problem(StatusCode::UNAUTHORIZED, Value::Null, -32001, "bearer").status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(specs(true).len(), 4);
        assert!(!allowed_args("memory_recall", true, &json!({"query":"x"})));
        assert!(!allowed_args(
            "report",
            true,
            &json!({"text":"x","threadId":"foreign"})
        ));
        assert!(!allowed_args(
            "submit_artifact",
            false,
            &json!({"title":"x","kind":"html","content":"x","threadId":"t","file_path":"other"})
        ));
    }
    #[tokio::test]
    async fn external_memory_tools_keep_reversible_remove_but_never_clear_history() {
        for worker in [false, true] {
            let response = handshake("tools/list", &Value::Null, worker).unwrap();
            let tools = response["tools"].as_array().unwrap();
            let names: Vec<_> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
            for name in ["memory_clear_log", "memory.muse.clear_log"] {
                assert!(!names.contains(&name));
                assert!(!allowed_args(
                    name,
                    worker,
                    &json!({"expectedLatestChangeId":"test"})
                ));
            }
            let memory_names: Vec<_> = names
                .into_iter()
                .filter(|n| n.starts_with("memory"))
                .collect();
            if worker {
                assert!(memory_names.is_empty());
            } else {
                assert_eq!(
                    memory_names,
                    [
                        "memory_recall",
                        "memory_remember",
                        "memory_forget",
                        "memory_undo"
                    ]
                );
                let remove = tools.iter().find(|t| t["name"] == "memory_forget").unwrap();
                assert!(remove["description"].as_str().unwrap().contains("可撤销"));
            }
        }
        let dir = std::env::temp_dir().join(new_token().unwrap());
        let item = memory(
            &dir,
            "memory_remember",
            &json!({"text":"synthetic orchard umbrella"}),
        )
        .await
        .unwrap();
        let removed = memory(&dir, "memory_forget", &json!({"id":item["id"]}))
            .await
            .unwrap();
        let restored = memory(
            &dir,
            "memory_undo",
            &json!({"changeId":removed["changeId"]}),
        )
        .await
        .unwrap();
        assert_eq!(restored, json!({"restored":true}));
        let found = memory(&dir, "memory_recall", &json!({"query":"orchard"}))
            .await
            .unwrap();
        assert_eq!(found[0]["id"], item["id"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn owner_token_and_memory_round_trip() {
        let t = Tokens {
            dir: std::env::temp_dir().join(new_token().unwrap()),
            lock: Mutex::new(()),
        };
        let created = t.create("CLI").unwrap();
        let token = created["token"].as_str().unwrap();
        assert!(t.valid(token).unwrap());
        assert!(!t.valid("bad").unwrap());
        let disk = fs::read_to_string(t.dir.join("loom-sidecar/mcp-tokens.json")).unwrap();
        assert!(!disk.contains(token));
        assert!(!created["entry"].to_string().contains(token));
        assert!(handshake("initialize", &json!({}), false).is_some());
        assert_eq!(
            handshake("tools/list", &Value::Null, false).unwrap()["tools"]
                .as_array()
                .unwrap()
                .len(),
            7
        );
        memory(&t.dir, "memory_remember", &json!({"text":"青铜雨伞"}))
            .await
            .unwrap();
        let found = memory(&t.dir, "memory_recall", &json!({"query":"雨伞"}))
            .await
            .unwrap();
        assert_eq!(found[0]["text"], "青铜雨伞");
        assert!(
            t.change(|rows| {
                rows.clear();
                Ok(((), true))
            })
            .is_ok()
        );
        assert!(!t.valid(token).unwrap());
        fs::remove_dir_all(&t.dir).unwrap();
    }
}
