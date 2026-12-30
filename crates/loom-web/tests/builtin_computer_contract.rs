//! Public API contract: the real WebServer is started with a private, temporary
//! Core. This test never starts an X server or inspects a physical screen.
//! The synthetic echo + Member/revocation tests live beside the private listener
//! seam in builtin_computer.rs; both suites belong on the Linux acceptance host.
use loom_core::{
    application::{CoreConfig, embedded},
    runtime_discovery::RuntimeSearchEnvironment,
};
use loom_web::{
    ChannelFuture, ChannelHost, ChannelRequest, WebConfig, WebServer, WebSessions, new_token,
};
use serde_json::Value;
use std::{fs, sync::Arc};

struct Personal;
impl ChannelHost for Personal {
    fn call(&self, _: ChannelRequest) -> ChannelFuture<'_> {
        Box::pin(async { Err("not_used") })
    }
}

#[tokio::test]
async fn owner_sees_a_cold_desktop_and_cannot_issue_a_ticket_until_running() {
    let root = fs::canonicalize(std::env::temp_dir())
        .unwrap()
        .join(format!("loom-builtin-{}", uuid::Uuid::new_v4()));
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
    let auth = sessions.authorize_login(&admin).unwrap();
    let (owner, _) = sessions.issue(auth, new_token().unwrap()).unwrap();
    let url = format!(
        "http://{}/api/v1/computer/builtin",
        server.status()["listen"].as_str().unwrap()
    );
    let client = reqwest::Client::new();
    let status = format!("{url}/status");
    assert_eq!(client.get(&status).send().await.unwrap().status(), 401);
    let reply = client
        .get(&status)
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let value: Value = reply.json().await.unwrap();
    assert_eq!(value["running"], false);
    assert!(matches!(
        value["state"].as_str(),
        Some("stopped" | "unavailable")
    ));
    assert!(value["startedAt"].is_null() && value["lastActivityAt"].is_null());
    assert_eq!(
        value["resolution"],
        serde_json::json!({"width":1280,"height":800})
    );
    assert_eq!(
        client
            .post(format!("{url}/ticket"))
            .bearer_auth(&owner)
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    let (left, right) = tokio::join!(
        client
            .post(format!("{url}/ticket"))
            .bearer_auth(&owner)
            .send(),
        client
            .post(format!("{url}/ticket"))
            .bearer_auth(&owner)
            .send()
    );
    assert_eq!(left.unwrap().status(), 409);
    assert_eq!(right.unwrap().status(), 409);
    assert!(
        !data.join("builtin-computer").exists(),
        "no profile or desktop created by status/ticket"
    );
    server.shutdown().await;
    task.abort();
    let _ = task.await;
    let _ = fs::remove_dir_all(root);
}
