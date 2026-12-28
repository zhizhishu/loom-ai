//! Real HTTP event streams: per-session eviction and device revocation.
use loom_core::{
    application::{CoreConfig, embedded},
    runtime_discovery::RuntimeSearchEnvironment,
};
use loom_web::{
    ChannelFuture, ChannelHost, ChannelRequest, HOST_WEB_PROTOCOL_VERSION, WebConfig, WebServer,
    WebSessions, new_token,
};
use serde_json::{Value, json};
use std::{fs, path::PathBuf, sync::Arc, time::Duration};
use tokio::{task::JoinHandle, time::timeout};

struct Personal;
impl ChannelHost for Personal {
    fn call(&self, _: ChannelRequest) -> ChannelFuture<'_> {
        Box::pin(async { Err("unused") })
    }
}

async fn next_frame(stream: &mut reqwest::Response, pending: &mut Vec<u8>) -> String {
    loop {
        if let Some(end) = pending.windows(2).position(|pair| pair == b"\n\n") {
            return String::from_utf8(pending.drain(..end + 2).collect()).unwrap();
        }
        let chunk = stream.chunk().await.unwrap().expect("unexpected SSE EOF");
        pending.extend_from_slice(&chunk);
    }
}

fn event_name(frame: &str) -> Option<&str> {
    frame
        .lines()
        .find_map(|line| line.strip_prefix("event:"))
        .map(str::trim_start)
}

async fn open(client: &reqwest::Client, url: &str, token: &str) -> reqwest::Response {
    let request = client.get(url).bearer_auth(token);
    let mut stream = timeout(Duration::from_secs(5), request.send())
        .await
        .expect("event stream admission timed out")
        .unwrap();
    assert_eq!(stream.status(), 200);
    // Consume the initial resync completely so buffered headers/initial data
    // cannot masquerade as liveness after the fifth connection.
    let initial = timeout(
        Duration::from_secs(5),
        next_frame(&mut stream, &mut Vec::new()),
    )
    .await
    .expect("missing initial SSE frame");
    assert_eq!(event_name(&initial), Some("resync"));
    stream
}

async fn assert_live(mut stream: reqwest::Response) {
    timeout(Duration::from_secs(15), stream.chunk())
        .await
        .expect("no frame within the heartbeat window")
        .unwrap()
        .expect("evicted the wrong stream");
}

async fn start(sessions: Arc<WebSessions>) -> (WebServer, JoinHandle<anyhow::Result<()>>, PathBuf) {
    let root = fs::canonicalize(std::env::temp_dir())
        .unwrap()
        .join(format!("loom-event-streams-{}", uuid::Uuid::new_v4()));
    let data = root.join("data");
    let ui = root.join("ui");
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&ui).unwrap();
    fs::write(ui.join("index.html"), "fixture").unwrap();
    let (core, runner) = embedded(
        CoreConfig {
            data_dir: data.clone(),
            skill_library_root: root.join("skills"),
            runtime_camp_files_root: loom_core::storage_layout::server_runtime_root(&data).unwrap(),
            mcp_config_path: None,
            require_existing_authority: false,
            automation_scheduler_control: None,
            removed_skill_project_roots: Default::default(),
        },
        Arc::new(RuntimeSearchEnvironment::capture_initial()),
    )
    .unwrap();
    let task = tokio::spawn(runner.run());
    core.wait_ready().await.unwrap();
    let server = WebServer::start_with_sessions(
        core,
        WebConfig {
            listen: "127.0.0.1:0".parse().unwrap(),
            public_origin: None,
            allow_insecure_lan: false,
            ui_directory: ui,
        },
        sessions,
        Some(Arc::new(Personal)),
        &data,
    )
    .await
    .unwrap();
    (server, task, root)
}

#[tokio::test]
async fn fifth_stream_replaces_first_and_preserves_other_session_and_vnc_permits() {
    let admin = new_token().unwrap();
    let sessions = Arc::new(WebSessions::new(&admin).unwrap());
    let (server, task, root) = start(sessions.clone()).await;
    let issue = || {
        let admission = sessions.authorize_login(&admin).unwrap();
        sessions.issue(admission, new_token().unwrap()).unwrap()
    };
    let (a, session) = issue();
    let (b, _) = issue();
    let url = format!(
        "http://{}/api/v1/events",
        server.status()["listen"].as_str().unwrap()
    );
    let client = reqwest::Client::new();
    let other = open(&client, &url, &b).await;
    let first_vnc = session.vnc_streams.clone().try_acquire_owned().unwrap();
    let second_vnc = session.vnc_streams.clone().try_acquire_owned().unwrap();
    assert!(session.vnc_streams.clone().try_acquire_owned().is_err());
    let first = open(&client, &url, &a).await;
    let second = open(&client, &url, &a).await;
    let third = open(&client, &url, &a).await;
    let fourth = open(&client, &url, &a).await;
    let fifth = open(&client, &url, &a).await;

    // A clean HTTP EOF (not a reset and not a heartbeat timeout).
    timeout(Duration::from_secs(3), first.bytes())
        .await
        .expect("oldest stream did not finish")
        .expect("oldest stream was reset");
    tokio::join!(
        assert_live(other),
        assert_live(second),
        assert_live(third),
        assert_live(fourth),
        assert_live(fifth)
    );
    assert_eq!(session.vnc_streams.available_permits(), 0);
    drop((first_vnc, second_vnc));

    server.shutdown().await;
    task.abort();
    let _ = task.await;
    let _ = fs::remove_dir_all(root);
}

async fn ok_json(request: reqwest::RequestBuilder) -> Value {
    let response = request
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    response.json().await.unwrap()
}

#[tokio::test]
async fn revoking_paired_device_closes_its_stream_rejects_reopen_and_preserves_owner_stream() {
    let admin = new_token().unwrap();
    let (server, task, root) = start(Arc::new(WebSessions::new(&admin).unwrap())).await;
    let api = format!(
        "http://{}/api/v1",
        server.status()["listen"].as_str().unwrap()
    );
    let client = reqwest::Client::new();
    let owner = ok_json(client.post(format!("{api}/login")).json(&json!({
        "protocolVersion": HOST_WEB_PROTOCOL_VERSION, "administratorToken": admin
    })))
    .await;
    let ticket = server.login_ticket().unwrap();
    let paired = ok_json(client.post(format!("{api}/login-ticket")).json(&json!({
        "protocolVersion": HOST_WEB_PROTOCOL_VERSION, "ticket": ticket["ticket"],
        "deviceLabel": "Fixture phone"
    })))
    .await;
    let owner_token = owner["token"].as_str().unwrap();
    let phone_token = paired["token"].as_str().unwrap();
    let phone_id = paired["deviceId"].as_str().unwrap();
    assert!(owner["deviceId"].as_str().unwrap() != phone_id);
    assert!(owner_token != phone_token);

    let events = format!("{api}/events");
    let mut other = open(&client, &events, owner_token).await;
    let original = open(&client, &events, phone_token).await;
    let receipt = ok_json(
        client
            .post(format!("{api}/devices/{phone_id}/revoke"))
            .bearer_auth(owner_token),
    )
    .await;
    assert!(receipt["deviceId"].as_str() == Some(phone_id));
    assert!(receipt["revokedAt"].is_u64());

    timeout(Duration::from_secs(5), original.bytes())
        .await
        .expect("revoked stream did not finish")
        .expect("revoked stream was reset rather than closed");
    let retry = client
        .get(&events)
        .bearer_auth(phone_token)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .unwrap();
    assert_eq!(retry.status(), 401);
    assert_eq!(
        retry.json::<Value>().await.unwrap()["error"]["code"],
        "session_required"
    );

    // Only this write can produce tasksChanged in the fresh fixture. An old
    // buffered frame, a keep-alive or a successful new connection cannot pass.
    let request = format!("{api}/request");
    let before = ok_json(client.post(&request).bearer_auth(owner_token).json(&json!({
        "operation": "preferences.tasks.get", "params": {}
    })))
    .await;
    let next = !before["result"]["enabled"].as_bool().unwrap();
    let saved = ok_json(client.post(&request).bearer_auth(owner_token).json(&json!({
        "operation": "preferences.tasks.set", "params": { "enabled": next }
    })))
    .await;
    assert!(saved["error"].is_null());
    assert_eq!(saved["result"]["enabled"].as_bool(), Some(next));
    timeout(Duration::from_secs(5), async {
        let mut pending = Vec::new();
        loop {
            let frame = next_frame(&mut other, &mut pending).await;
            if event_name(&frame) == Some("invalidate") {
                let data = frame
                    .lines()
                    .find_map(|line| line.strip_prefix("data:"))
                    .unwrap();
                if serde_json::from_str::<Value>(data).unwrap()["tasksChanged"] == true {
                    break;
                }
            }
        }
    })
    .await
    .expect("owner's original stream missed the post-revocation update");

    drop(other);
    server.shutdown().await;
    task.abort();
    let _ = task.await;
    let _ = fs::remove_dir_all(root);
}
