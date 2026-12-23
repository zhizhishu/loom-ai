//! A real HTTP reconnect while the desktop's two VNC permits are already held.
use loom_core::{
    application::{CoreConfig, embedded},
    runtime_discovery::RuntimeSearchEnvironment,
};
use loom_web::{
    ChannelFuture, ChannelHost, ChannelRequest, WebConfig, WebServer, WebSessions, new_token,
};
use std::{fs, sync::Arc, time::Duration};
use tokio::time::timeout;

struct Personal;
impl ChannelHost for Personal {
    fn call(&self, _: ChannelRequest) -> ChannelFuture<'_> {
        Box::pin(async { Err("unused") })
    }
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
    timeout(Duration::from_secs(5), async {
        let mut initial = Vec::new();
        while !initial.windows(2).any(|end| end == b"\n\n") {
            let chunk = stream.chunk().await.unwrap().expect("missing resync");
            initial.extend_from_slice(&chunk);
        }
        assert!(String::from_utf8_lossy(&initial).contains("resync"));
    })
    .await
    .expect("missing initial SSE frame");
    stream
}

async fn assert_live(mut stream: reqwest::Response) {
    timeout(Duration::from_secs(15), stream.chunk())
        .await
        .expect("no frame within the heartbeat window")
        .unwrap()
        .expect("evicted the wrong stream");
}

#[tokio::test]
async fn fifth_stream_replaces_first_and_preserves_other_session_and_vnc_permits() {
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
    let admin = new_token().unwrap();
    let sessions = Arc::new(WebSessions::new(&admin).unwrap());
    let server = WebServer::start_with_sessions(
        core,
        WebConfig {
            listen: "127.0.0.1:0".parse().unwrap(),
            public_origin: None,
            allow_insecure_lan: false,
            ui_directory: ui,
        },
        sessions.clone(),
        Some(Arc::new(Personal)),
        &data,
    )
    .await
    .unwrap();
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
