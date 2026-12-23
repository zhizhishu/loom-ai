use std::{fs, path::PathBuf};

use loom_core::muse_memory::{MemoryItem, MemoryStore};
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};
use uuid::Uuid;

const HIT: &str = "harbor marker chart";
const MISS: &str = "violet pottery";
const SECRET: &str = "harbor\napi_key = sk-test-only-synthetic-history";
const QUERY: &str = "harbor";
const MODEL: &str = "fixture-vector";

struct Sidecar(PathBuf);

impl Sidecar {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("loom-muse-privacy-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn store(&self) -> MemoryStore {
        MemoryStore::open(&self.0).unwrap()
    }

    fn sql(&self) -> Connection {
        Connection::open(self.0.join("loom-sidecar/muse-memory.sqlite")).unwrap()
    }

    fn remember(&self, body: &str) -> MemoryItem {
        self.store().remember(body, "user", false).unwrap()
    }

    fn patch(&self, patch: Value) -> Value {
        self.store().set_embedding_config(&patch).unwrap()
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// The search owns its connection and awaits the HTTP exchange. Poll both on the same
// runtime so even a zero-request assertion needs no sleep, thread kill or guessed port.
struct Probe(TcpListener);

impl Probe {
    async fn new() -> Self {
        Self(TcpListener::bind(("127.0.0.1", 0)).await.unwrap())
    }

    fn endpoint(&self) -> String {
        format!("http://{}/v1", self.0.local_addr().unwrap())
    }

    async fn search(
        &self,
        fixture: &Sidecar,
        query: &str,
        status: u16,
    ) -> (Vec<MemoryItem>, Vec<Value>) {
        let (rows, bodies) = self.observe(fixture, query, status).await;
        (rows.unwrap(), bodies)
    }

    async fn observe(
        &self,
        fixture: &Sidecar,
        query: &str,
        status: u16,
    ) -> (rusqlite::Result<Vec<MemoryItem>>, Vec<Value>) {
        let mut bodies = Vec::new();
        let service = async {
            loop {
                let (socket, peer) = self.0.accept().await.unwrap();
                assert!(peer.ip().is_loopback());
                exchange(socket, status, &mut bodies).await;
            }
        };
        let rows = tokio::select! {
            result = fixture.store().search_hybrid(query, 16) => result,
            () = service => unreachable!(),
        };
        (rows, bodies)
    }
}

async fn exchange(socket: TcpStream, status: u16, bodies: &mut Vec<Value>) {
    let mut input = BufReader::new(socket);
    let mut line = String::new();
    input.read_line(&mut line).await.unwrap();
    assert_eq!(line.trim_end(), "POST /v1/embeddings HTTP/1.1");
    let mut length = None;
    loop {
        line.clear();
        assert!(input.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("content-length")
        {
            length = Some(value.trim().parse::<usize>().unwrap());
        }
    }
    let n = length.expect("JSON request must carry a content length");
    assert!(n <= 256 * 1024);
    let mut raw = vec![0; n];
    input.read_exact(&mut raw).await.unwrap();
    let body: Value = serde_json::from_slice(&raw).unwrap();
    let data: Vec<_> = body["input"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(index, _)| json!({"index":index,"embedding":[1.0,0.0]}))
        .collect();
    let (status_line, response) = if status == 200 {
        ("200 OK", json!({"data":data}))
    } else {
        assert_eq!(status, 503);
        (
            "503 Service Unavailable",
            json!({"error":"fixture offline"}),
        )
    };
    let payload = response.to_string();
    let reply = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    bodies.push(body);
    input.get_mut().write_all(reply.as_bytes()).await.unwrap();
}

fn assert_batch(bodies: &[Value], query: &str, expected_items: &[&str]) {
    assert_eq!(bodies.len(), 1, "must observe exactly one exchange");
    let body = &bodies[0];
    assert_eq!(
        body.as_object().unwrap().len(),
        2,
        "unexpected payload field"
    );
    assert_eq!(body["model"], MODEL);
    let batch = body["input"].as_array().unwrap();
    assert!(batch.first().and_then(Value::as_str) == Some(query));
    let mut actual: Vec<_> = batch[1..].iter().map(|v| v.as_str().unwrap()).collect();
    let mut expected = expected_items.to_vec();
    actual.sort_unstable();
    expected.sort_unstable();
    assert!(actual == expected, "unexpected on-wire memory inputs");
}

#[tokio::test]
async fn legacy_default_grant_and_revoke_have_distinct_wire_payloads() {
    let fixture = Sidecar::new();
    let probe = Probe::new().await;
    fixture.remember(HIT);
    fixture.remember(MISS);
    // Upgrade fixture: bypass only today's write validation, not recall or transport.
    let sql = fixture.sql();
    sql.execute(
        "INSERT INTO memories(id,text,source,pinned,created_at) VALUES('legacy',?1,'user',0,1)",
        [SECRET],
    )
    .unwrap();
    sql.execute(
        "INSERT INTO memory_meta(key,value) VALUES('embedding',?1)",
        [json!({"enabled":true,"endpoint_url":probe.endpoint(),"model":MODEL}).to_string()],
    )
    .unwrap();
    drop(sql);
    assert_eq!(
        fixture.store().embedding_config().unwrap()["allowUnmatched"],
        false
    );
    let (_, default) = probe.search(&fixture, QUERY, 200).await;
    assert_batch(&default, QUERY, &[HIT]);
    let (_, sensitive_default) = probe.observe(&fixture, SECRET, 200).await;
    assert!(sensitive_default.is_empty());

    fixture.patch(json!({"endpointUrl":probe.endpoint(),"allowUnmatched":true}));
    let (rows, granted) = probe.search(&fixture, QUERY, 200).await;
    assert_batch(&granted, QUERY, &[MISS]);
    assert!(rows.iter().any(|m| m.text == MISS));
    let (_, sensitive_granted) = probe.observe(&fixture, SECRET, 200).await;
    assert!(sensitive_granted.is_empty());

    fixture.patch(json!({"allowUnmatched":false}));
    // Both are new and uncached; forbidden transmissions cannot hide behind a warm cache.
    fixture.remember("harbor buoy");
    fixture.remember("saffron violin");
    let (rows, revoked) = probe.search(&fixture, QUERY, 200).await;
    assert_batch(&revoked, QUERY, &["harbor buoy"]);
    assert!(
        rows.iter().any(|m| m.text == MISS),
        "safe warm cache remains usable"
    );
}

#[tokio::test]
async fn replacing_the_endpoint_cannot_transfer_unmatched_consent() {
    let fixture = Sidecar::new();
    let first = Probe::new().await;
    let next = Probe::new().await;
    fixture.remember(HIT);
    fixture.remember(MISS);
    fixture.patch(json!({"enabled":true,"model":MODEL,"endpointUrl":first.endpoint()}));
    fixture.patch(json!({"endpointUrl":first.endpoint(),"allowUnmatched":true}));
    let (_, first_batch) = first.search(&fixture, QUERY, 200).await;
    assert_batch(&first_batch, QUERY, &[HIT, MISS]);
    fixture.patch(json!({"enabled":true,"endpointUrl":next.endpoint(),"allowUnmatched":true}));
    assert_batch(&next.search(&fixture, QUERY, 200).await.1, QUERY, &[HIT]);
    fixture.patch(json!({"endpointUrl":next.endpoint(),"allowUnmatched":true}));
    assert_batch(&next.search(&fixture, QUERY, 200).await.1, QUERY, &[MISS]);

    fixture.patch(json!({"enabled":false}));
    fixture.remember("harbor lighthouse");
    fixture.remember("juniper saxophone");
    assert!(next.search(&fixture, QUERY, 200).await.1.is_empty());
    fixture.patch(json!({"enabled":true}));
    let (_, reenabled) = next.search(&fixture, QUERY, 200).await;
    assert_batch(&reenabled, QUERY, &["harbor lighthouse"]);
}

#[tokio::test]
async fn failed_http_response_preserves_the_exact_local_result_order() {
    let fixture = Sidecar::new();
    let probe = Probe::new().await;
    for body in [HIT, "harbor chart watercolor", MISS] {
        fixture.remember(body);
    }
    let local = fixture.store().search_idf("harbor marker", 16).unwrap();
    assert_eq!(local.len(), 2);
    fixture.patch(json!({"enabled":true,"model":MODEL,"endpointUrl":probe.endpoint()}));
    fixture.patch(json!({"endpointUrl":probe.endpoint(),"allowUnmatched":true}));
    let (actual, bodies) = probe.search(&fixture, "harbor marker", 503).await;
    assert_batch(
        &bodies,
        "harbor marker",
        &[HIT, "harbor chart watercolor", MISS],
    );
    assert_eq!(actual, local);
}

fn stored_vectors(fixture: &Sidecar) -> Vec<(String, String, Vec<u8>)> {
    let db = fixture.sql();
    let mut s = db
        .prepare("SELECT profile,digest,vector FROM memory_vectors ORDER BY 1,2")
        .unwrap();
    s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn stored_config(fixture: &Sidecar) -> Vec<(String, String)> {
    let db = fixture.sql();
    let mut s = db
        .prepare("SELECT key,value FROM memory_meta ORDER BY key")
        .unwrap();
    s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[tokio::test]
async fn clear_history_checks_the_preview_then_removes_only_the_full_undo_log() {
    let fixture = Sidecar::new();
    let probe = Probe::new().await;
    let survivor = fixture.store().remember(HIT, "project", true).unwrap();
    fixture.patch(json!({
        "enabled":true, "model":MODEL, "endpointUrl":probe.endpoint(),
        "apiKey":"sk-test-only-synthetic-config"
    }));
    assert_batch(&probe.search(&fixture, QUERY, 200).await.1, QUERY, &[HIT]);
    let vectors = stored_vectors(&fixture);
    let configuration = stored_config(&fixture);
    assert_eq!(vectors.len(), 1);
    assert!(configuration.iter().any(|(k, _)| k == "embedding_api_key"));

    let mut db = fixture.store();
    let mut oldest = String::new();
    for i in 0..101 {
        let entry = db
            .remember(&format!("temporary fixture {i}"), "user", false)
            .unwrap();
        let id = db.forget(&entry.id).unwrap();
        if i == 0 {
            oldest = id;
        }
    }
    let preview = db.changes().unwrap();
    assert_eq!(preview.len(), 100);
    let extra = fixture.remember("temporary fixture new");
    let latest = fixture.store().forget(&extra.id).unwrap();
    assert!(matches!(
        db.clear_log(&preview[0].id),
        Err(rusqlite::Error::QueryReturnedNoRows)
    ));
    let count = || {
        fixture
            .sql()
            .query_row("SELECT COUNT(*) FROM memory_log", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
    };
    assert_eq!(count(), 102);
    let latest_preview = db.changes().unwrap();
    assert_eq!(latest_preview[0].id, latest);
    assert_eq!(db.clear_log(&latest_preview[0].id).unwrap(), 102);
    assert!(matches!(
        db.clear_log(&latest),
        Err(rusqlite::Error::QueryReturnedNoRows)
    ));
    drop(db);

    let mut reopened = fixture.store();
    assert!(reopened.changes().unwrap().is_empty());
    assert_eq!(count(), 0);
    for old in [&oldest, &latest] {
        assert!(reopened.undo_change(old).is_err());
    }
    assert_eq!(reopened.search_idf("", 16).unwrap(), vec![survivor]);
    assert_eq!(stored_vectors(&fixture), vectors);
    assert!(
        stored_config(&fixture) == configuration,
        "configuration changed"
    );
}
