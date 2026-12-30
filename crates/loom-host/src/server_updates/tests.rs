// rakazo@51ff52e infra/updater/src/updater-logic.ts:106-119 (default-off interval), structural comparison; PiBot@6741737 web/src/ClientUpdateSection.tsx:105,218 / ClientUpdateProvider.tsx:134,147-155, structural comparison; label 「自动检查更新」: 无参考，按用户定.
use super::*;
#[cfg(unix)]
use std::{collections::HashMap, fs};
#[cfg(unix)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test]
async fn automatic_checks_are_persisted_opt_in_and_live_gated() {
    let data =
        std::env::temp_dir().join(format!("update-policy-{}", loom_web::new_token().unwrap()));
    std::fs::create_dir_all(&data).unwrap();
    let updates = ServerUpdates::new(&data, vec![]).unwrap();
    assert_eq!(updates.snapshot()["autoCheck"], false);
    assert!(!ServerUpdates::automatic_check_allowed(
        &updates.0.state.lock().unwrap()
    ));
    updates
        .call(UpdateRequest::SetAutoCheck { enabled: true })
        .await
        .unwrap();
    assert!(ServerUpdates::automatic_check_allowed(
        &updates.0.state.lock().unwrap()
    ));
    let reopened = ServerUpdates::new(&data, vec![]).unwrap();
    assert_eq!(reopened.snapshot()["autoCheck"], true);
    updates
        .call(UpdateRequest::SetAutoCheck { enabled: false })
        .await
        .unwrap();
    assert!(!ServerUpdates::automatic_check_allowed(
        &updates.0.state.lock().unwrap()
    ));
    std::fs::write(data.join("update-check.json"), "corrupt").unwrap();
    assert_eq!(
        ServerUpdates::new(&data, vec![]).unwrap().snapshot()["autoCheck"],
        false
    );
    std::fs::remove_file(data.join("update-check.json")).unwrap();
    std::fs::create_dir(data.join("update-check.json")).unwrap();
    assert!(
        updates
            .call(UpdateRequest::SetAutoCheck { enabled: true })
            .await
            .is_err()
    );
    assert_eq!(updates.snapshot()["autoCheck"], false);
    std::fs::remove_dir_all(data).unwrap();
}
// Owns release admission and action fencing; no Core/database/model fixture is needed.
#[test]
fn release_coordinates_and_checksums_admit_only_exact_stable_server_assets() {
    for (text, expected) in [
        ("0.2.6", Some([0, 2, 6])),
        ("10.20.30", Some([10, 20, 30])),
        ("v1.2.3", None),
        ("01.2.3", None),
        ("1.2.3-beta", None),
        ("1.2", None),
        ("1.2.3/other", None),
    ] {
        assert_eq!(version_numbers(text), expected);
    }
    for (tag, expected) in [
        ("server-v0.4.1", Some(("0.4.1", [0, 4, 1]))),
        ("v0.4.2", Some(("0.4.2", [0, 4, 2]))),
        ("v0.4.2-beta", None),
        ("other-v0.4.2", None),
    ] {
        assert_eq!(release_coordinates(tag), expected);
    }
    let asset = asset_name("0.2.7", "macos-arm64");
    let digest = "a".repeat(64);
    assert_eq!(
        checksum(&format!("{digest}  {asset}\n"), &asset).unwrap(),
        digest
    );
    for text in [
        format!("{digest}  LOOM-AI.dmg\n"),
        format!("{digest}  {asset}\n{digest}  {asset}\n"),
        format!("bad  {asset}"),
    ] {
        assert!(checksum(&text, &asset).is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn update_pipeline_keeps_the_running_program_until_verified_and_durably_settled() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = std::env::temp_dir().join(format!(
        "loom-update-test-{}",
        loom_web::new_token().unwrap()
    ));
    fs::create_dir(&fixture).unwrap();
    let root = fixture.join("program");
    let data = fixture.join("data");
    let package = fixture.join("payload/loom-server");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(package.join("web-ui")).unwrap();
    fs::create_dir_all(package.join("skills/cli-operations")).unwrap();
    let target = target().unwrap();
    let version = "999.0.0";
    let current_version = env!("CARGO_PKG_VERSION");
    let old = format!(
        "schema=1\nversion={}\ntarget={target}\n",
        env!("CARGO_PKG_VERSION")
    );
    fs::write(root.join("package-info"), &old).unwrap();
    // A complete installed package always carries its own current program.
    fs::write(root.join("loom-server"), "old").unwrap();
    let nested_data = root.join("data");
    fs::create_dir(&nested_data).unwrap();
    let alias = fixture.join("program-alias");
    std::os::unix::fs::symlink(&root, &alias).unwrap();
    assert!(
        install::prepare(
            &root,
            &alias.join("data"),
            &fixture,
            version,
            target,
            &"a".repeat(64),
            vec![]
        )
        .err()
        .unwrap()
        .to_string()
        .contains("outside its program directory")
    );
    fs::write(data.join("sentinel"), "retained data").unwrap();
    fs::write(
        package.join("package-info"),
        format!("schema=1\nversion={version}\ntarget={target}\n"),
    )
    .unwrap();
    fs::write(package.join("web-ui/index.html"), "new matching UI").unwrap();
    fs::write(
        package.join("skills/cli-operations/SKILL.md"),
        "---\nname: cli-operations\ndescription: Fixture.\n---\n",
    )
    .unwrap();
    for program in ["loom-server", "loom-host", "loom"] {
        fs::write(
            package.join(program),
            format!("#!/bin/sh\nprintf '%s\\n' 'loom-server {version}'\n"),
        )
        .unwrap();
        fs::set_permissions(package.join(program), fs::Permissions::from_mode(0o755)).unwrap();
    }
    let archive = fixture.join("package.tar.gz");
    assert!(
        std::process::Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(fixture.join("payload"))
            .arg("loom-server")
            .status()
            .unwrap()
            .success()
    );
    let bytes = fs::read(archive).unwrap();
    let asset = asset_name(version, target);
    let response = json!({"tag_name":format!("v{version}"),"draft":false,"prerelease":false,"name":"Fixture","body":"Changes","published_at":"2026-09-14T00:00:00Z",
        "assets":[{"name":asset,"size":bytes.len()},{"name":"SHA256SUMS","size":100}]});
    let current_response = json!({"tag_name":format!("server-v{current_version}"),"draft":false,"prerelease":false,"name":"Installed Fixture","body":"Installed changes","published_at":"2026-09-14T00:00:00Z",
        "assets":[{"name":asset_name(current_version, target),"size":1},{"name":"SHA256SUMS","size":100}]});
    let routes = Arc::new(Mutex::new(HashMap::from([
        ("/channel".to_owned(), b"unpublished".to_vec()),
        (
            format!("/api/v{version}"),
            serde_json::to_vec(&response).unwrap(),
        ),
        (
            format!("/api/server-v{current_version}"),
            serde_json::to_vec(&current_response).unwrap(),
        ),
        (format!("/assets/v{version}/{asset}"), bytes.clone()),
        (
            format!("/assets/v{version}/SHA256SUMS"),
            format!("{}  {asset}\n", "0".repeat(64)).into_bytes(),
        ),
    ])));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let entries = routes.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let length = socket.read(&mut request).await.unwrap();
            let path = std::str::from_utf8(&request[..length])
                .unwrap()
                .split_whitespace()
                .nth(1)
                .unwrap_or("");
            let body = entries.lock().unwrap().get(path).cloned();
            let status = if body.is_some() {
                "200 OK"
            } else {
                "404 Not Found"
            };
            let body = body.unwrap_or_default();
            let header = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        }
    });
    let mut updates = ServerUpdates::new(&data, vec![]).unwrap();
    let inner = Arc::get_mut(&mut updates.0).unwrap();
    inner.root = root.clone();
    inner.sources = Sources {
        channel: format!("{origin}/channel"),
        api: format!("{origin}/api"),
        releases: format!("{origin}/assets"),
    };
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "check_failed").await;
    assert_eq!(updates.snapshot()["autoCheck"], false);
    assert_eq!(updates.snapshot()["lastCheckSource"], "manual");
    assert_eq!(updates.snapshot()["failureReason"], "release_unpublished");
    routes.lock().unwrap().insert(
        "/channel".into(),
        format!("server-v{current_version}").into_bytes(),
    );
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "up_to_date").await;
    assert_eq!(
        updates.snapshot()["currentRelease"]["version"],
        current_version
    );
    assert_eq!(
        updates.snapshot()["currentRelease"]["releaseNotes"],
        "Installed changes"
    );
    assert!(updates.snapshot()["availableRelease"].is_null());
    routes
        .lock()
        .unwrap()
        .insert("/channel".into(), format!("v{version}").into_bytes());
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "available").await;
    assert_eq!(updates.snapshot()["availableRelease"]["version"], version);
    assert_eq!(
        updates.snapshot()["currentRelease"]["version"],
        current_version
    );
    routes
        .lock()
        .unwrap()
        .insert("/channel".into(), b"unpublished".to_vec());
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "check_failed").await;
    assert_eq!(updates.snapshot()["availableRelease"]["version"], version);
    routes
        .lock()
        .unwrap()
        .insert("/channel".into(), format!("v{version}").into_bytes());
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "available").await;
    assert!(
        updates
            .call(UpdateRequest::Download {
                version: "other".into()
            })
            .await
            .is_err()
    );
    assert!(
        updates
            .call(UpdateRequest::Install {
                version: version.into()
            })
            .await
            .is_err()
    );
    updates
        .call(UpdateRequest::Download {
            version: version.into(),
        })
        .await
        .unwrap();
    assert_eq!(
        updates
            .call(UpdateRequest::Download {
                version: version.into()
            })
            .await
            .unwrap()["status"],
        "downloading"
    );
    wait_status(&updates, "download_failed").await;
    assert_eq!(fs::read_to_string(root.join("package-info")).unwrap(), old);
    routes.lock().unwrap().insert(
        format!("/assets/v{version}/SHA256SUMS"),
        format!("{:x}  {asset}\n", Sha256::digest(&bytes)).into_bytes(),
    );
    updates
        .call(UpdateRequest::Download {
            version: version.into(),
        })
        .await
        .unwrap();
    wait_status(&updates, "ready_to_install").await;
    assert_eq!(updates.snapshot()["downloadPercent"], 100.0);
    assert!(
        updates
            .call(UpdateRequest::Install {
                version: "other".into()
            })
            .await
            .is_err()
    );
    updates
        .call(UpdateRequest::Install {
            version: version.into(),
        })
        .await
        .unwrap();
    assert_eq!(updates.snapshot()["status"], "installing");
    updates.finish(false).unwrap(); // The Core settlement failure must never switch files.
    assert_eq!(fs::read_to_string(root.join("package-info")).unwrap(), old);
    assert_eq!(
        fs::read_to_string(data.join("sentinel")).unwrap(),
        "retained data"
    );
    server.abort();
    drop(updates);
    fs::remove_dir_all(fixture).unwrap();
}
#[cfg(unix)]
async fn wait_status(updates: &ServerUpdates, expected: &str) {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let snapshot = updates.snapshot();
            if snapshot["status"] == expected {
                break;
            }
            assert!(
                matches!(
                    snapshot["status"].as_str(),
                    Some("checking" | "downloading")
                ),
                "unexpected {snapshot}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[test]
fn transient_retries_require_the_original_archive_source_and_a_gateway_failure() {
    let source = reqwest::Url::parse("https://github.com/owner/release/archive").unwrap();
    assert!(same_download_source(&source, source.as_str()));
    for changed in [
        "https://other.invalid/owner/release/archive",
        "https://github.com/owner/release/other",
        "http://github.com/owner/release/archive",
    ] {
        let actual = reqwest::Url::parse(changed).unwrap();
        assert!(!same_download_source(&actual, source.as_str()));
    }
    assert!(!trusted_transport(
        &reqwest::Url::parse("http://other.invalid/").unwrap()
    ));
    for status in [200, 206, 302, 403, 404, 416, 429, 500, 502, 503, 504] {
        assert_eq!(
            transient_download_status(reqwest::StatusCode::from_u16(status).unwrap()),
            matches!(status, 502..=504)
        );
    }
}

#[test]
fn content_range_and_object_validators_fail_closed() {
    assert_eq!(parse_content_range("bytes 10-19/20"), Some((10, 19, 20)));
    for invalid in [
        "bytes */20",
        "bytes 10-19/*",
        "bytes 10-19",
        "items 10-19/20",
        "bytes 19-10/20",
        "bytes 10-20/20",
        "bytes -1-4/5",
    ] {
        assert_eq_none(parse_content_range(invalid), invalid);
    }
    let mut initial = reqwest::header::HeaderMap::new();
    initial.insert(reqwest::header::ETAG, "\"v1\"".parse().unwrap());
    initial.insert(
        reqwest::header::LAST_MODIFIED,
        "Mon, 14 Sep 2026 00:00:00 GMT".parse().unwrap(),
    );
    let validators = Validators::from_headers(&initial);
    assert!(validators.matches(&initial));
    let mut changed = initial.clone();
    changed.insert(reqwest::header::ETAG, "\"v2\"".parse().unwrap());
    assert!(!validators.matches(&changed));
    let mut changed_time = initial.clone();
    changed_time.insert(
        reqwest::header::LAST_MODIFIED,
        "Tue, 15 Sep 2026 00:00:00 GMT".parse().unwrap(),
    );
    assert!(!validators.matches(&changed_time));
    assert!(!validators.matches(&reqwest::header::HeaderMap::new()));
    assert!(!Validators::from_headers(&reqwest::header::HeaderMap::new()).matches(&initial));
}

fn assert_eq_none(value: Option<(u64, u64, u64)>, label: &str) {
    assert_eq!(value, None, "{label}");
}

#[cfg(unix)]
struct ResumeFixture {
    fixture: PathBuf,
    root: PathBuf,
    data: PathBuf,
    bytes: Vec<u8>,
    asset: String,
    version: String,
    old_info: String,
    response: Value,
}

#[cfg(unix)]
fn make_resume_fixture(version: &str) -> ResumeFixture {
    use std::os::unix::fs::PermissionsExt;
    let fixture = std::env::temp_dir().join(format!(
        "loom-update-resume-{}",
        loom_web::new_token().unwrap()
    ));
    fs::create_dir(&fixture).unwrap();
    let root = fixture.join("program");
    let data = fixture.join("data");
    let package = fixture.join("payload/loom-server");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(package.join("web-ui")).unwrap();
    fs::create_dir_all(package.join("skills/cli-operations")).unwrap();
    let target = target().unwrap();
    let old_info = format!(
        "schema=1\nversion={}\ntarget={target}\n",
        env!("CARGO_PKG_VERSION")
    );
    fs::write(root.join("package-info"), &old_info).unwrap();
    fs::write(root.join("loom-server"), "old").unwrap();
    fs::write(data.join("sentinel"), "retained data").unwrap();
    fs::write(
        package.join("package-info"),
        format!("schema=1\nversion={version}\ntarget={target}\n"),
    )
    .unwrap();
    fs::write(package.join("web-ui/index.html"), "new matching UI").unwrap();
    fs::write(
        package.join("skills/cli-operations/SKILL.md"),
        "---\nname: cli-operations\ndescription: Fixture.\n---\n",
    )
    .unwrap();
    for program in ["loom-server", "loom-host", "loom"] {
        fs::write(
            package.join(program),
            format!("#!/bin/sh\nprintf '%s\\n' 'loom-server {version}'\n"),
        )
        .unwrap();
        fs::set_permissions(package.join(program), fs::Permissions::from_mode(0o755)).unwrap();
    }
    let archive = fixture.join("package.tar.gz");
    assert!(
        std::process::Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(fixture.join("payload"))
            .arg("loom-server")
            .status()
            .unwrap()
            .success()
    );
    let bytes = fs::read(&archive).unwrap();
    let asset = asset_name(version, target);
    let response = json!({
        "tag_name": format!("v{version}"),
        "draft": false,
        "prerelease": false,
        "name": "Fixture",
        "body": "Changes",
        "published_at": "2026-09-14T00:00:00Z",
        "assets": [
            {"name": asset.clone(), "size": bytes.len()},
            {"name": "SHA256SUMS", "size": 100}
        ]
    });
    ResumeFixture {
        fixture,
        root,
        data,
        bytes,
        asset,
        version: version.into(),
        old_info,
        response,
    }
}

#[cfg(unix)]
#[derive(Clone, Copy)]
enum AssetReply {
    Resume,
    FullOnRange,
    BadRange,
    ChangedObject,
    Tampered,
    Oversize,
    EofShortNoLength,
    ResumeThenEof,
    NoValidatorsFullOnRetry,
    NoValidatorsUnexpectedPartial,
    ZeroByteFirstPacket,
    ConnectionDroppedOnce,
    ConnectionDroppedThenUnavailable,
    TransientUnavailableOnce,
    TransientUnavailableAlways,
    TransientThenInterrupted,
    TransientThenTampered,
}

#[cfg(unix)]
struct FakeUpdateServer {
    origin: String,
    ranges: Arc<Mutex<Vec<Option<String>>>>,
    task: tokio::task::JoinHandle<()>,
}

#[cfg(unix)]
fn test_response_head(status: &str, length: usize, extra: &str) -> String {
    format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\n{extra}Connection: close\r\n\r\n")
}

#[cfg(unix)]
async fn read_test_request(socket: &mut tokio::net::TcpStream) -> (String, Vec<(String, String)>) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        match socket.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(length) => {
                buffer.extend_from_slice(&chunk[..length]);
                if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
        }
    }
    let text = String::from_utf8_lossy(&buffer);
    let mut lines = text.split("\r\n");
    let path = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("")
        .to_owned();
    let headers = lines
        .take_while(|line| !line.is_empty())
        .filter_map(|line| {
            line.split_once(':')
                .map(|(key, value)| (key.trim().to_ascii_lowercase(), value.trim().to_owned()))
        })
        .collect();
    (path, headers)
}

#[cfg(unix)]
async fn spawn_fake_update_server(
    fixture: &ResumeFixture,
    break_at: usize,
    reply: AssetReply,
) -> FakeUpdateServer {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let bytes = fixture.bytes.clone();
    let asset = fixture.asset.clone();
    let version = fixture.version.clone();
    let response = serde_json::to_vec(&fixture.response).unwrap();
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let ranges = Arc::new(Mutex::new(Vec::new()));
    let recorded = ranges.clone();
    let task = tokio::spawn(async move {
        const VALIDATORS: &str =
            "ETag: \"fixture-v1\"\r\nLast-Modified: Mon, 14 Sep 2026 00:00:00 GMT\r\n";
        let no_validators = matches!(
            reply,
            AssetReply::NoValidatorsFullOnRetry | AssetReply::NoValidatorsUnexpectedPartial
        );
        let initial_validators = if no_validators { "" } else { VALIDATORS };
        let mut asset_requests = 0usize;
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let (path, headers) = read_test_request(&mut socket).await;
            let range = headers
                .iter()
                .find(|(key, _)| key == "range")
                .map(|(_, value)| value.clone());
            if path == "/channel" {
                let body = format!("v{version}").into_bytes();
                let head = test_response_head("200 OK", body.len(), "");
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            } else if path == format!("/api/v{version}") {
                let head = test_response_head("200 OK", response.len(), "");
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(&response).await.unwrap();
            } else if path == format!("/assets/v{version}/SHA256SUMS") {
                let body = format!("{digest}  {asset}\n").into_bytes();
                let head = test_response_head("200 OK", body.len(), "");
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            } else if path == format!("/assets/v{version}/{asset}") {
                asset_requests += 1;
                recorded.lock().unwrap().push(range.clone());
                if asset_requests == 1 {
                    if matches!(
                        reply,
                        AssetReply::ConnectionDroppedOnce
                            | AssetReply::ConnectionDroppedThenUnavailable
                    ) {
                        drop(socket);
                        continue;
                    }
                    if matches!(
                        reply,
                        AssetReply::TransientUnavailableOnce
                            | AssetReply::TransientUnavailableAlways
                            | AssetReply::TransientThenInterrupted
                            | AssetReply::TransientThenTampered
                    ) {
                        let body = b"service unavailable";
                        let head = test_response_head("503 Service Unavailable", body.len(), "");
                        socket.write_all(head.as_bytes()).await.unwrap();
                        socket.write_all(body).await.unwrap();
                        let _ = socket.flush().await;
                        continue;
                    }
                    let head = match reply {
                        AssetReply::EofShortNoLength => {
                            format!(
                                "HTTP/1.1 200 OK\r\n{initial_validators}Connection: close\r\n\r\n"
                            )
                        }
                        _ => test_response_head("200 OK", bytes.len(), initial_validators),
                    };
                    socket.write_all(head.as_bytes()).await.unwrap();
                    socket.write_all(&bytes[..break_at]).await.unwrap();
                    let _ = socket.flush().await;
                    continue;
                }
                let transient = matches!(
                    reply,
                    AssetReply::ConnectionDroppedOnce
                        | AssetReply::ConnectionDroppedThenUnavailable
                        | AssetReply::TransientUnavailableOnce
                        | AssetReply::TransientUnavailableAlways
                        | AssetReply::TransientThenInterrupted
                        | AssetReply::TransientThenTampered
                );
                let expected = if no_validators || transient {
                    None
                } else {
                    Some(format!("bytes={break_at}-{}", bytes.len() - 1))
                };
                if range != expected {
                    let body = b"unexpected range";
                    let head = test_response_head("400 Bad Request", body.len(), "");
                    socket.write_all(head.as_bytes()).await.unwrap();
                    socket.write_all(body).await.unwrap();
                    let _ = socket.flush().await;
                    continue;
                }
                let rest = &bytes[break_at..];
                let last = bytes.len() - 1;
                let total = bytes.len();
                let (head, body): (String, Vec<u8>) = match reply {
                    AssetReply::Resume => (
                        test_response_head(
                            "206 Partial Content",
                            rest.len(),
                            &format!(
                                "Content-Range: bytes {break_at}-{last}/{total}\r\n{VALIDATORS}"
                            ),
                        ),
                        rest.to_vec(),
                    ),
                    AssetReply::FullOnRange => (
                        test_response_head("200 OK", bytes.len(), VALIDATORS),
                        bytes.clone(),
                    ),
                    AssetReply::BadRange => (
                        test_response_head(
                            "206 Partial Content",
                            rest.len(),
                            &format!(
                                "Content-Range: bytes {}-{last}/{total}\r\n{VALIDATORS}",
                                break_at + 1
                            ),
                        ),
                        rest.to_vec(),
                    ),
                    AssetReply::ChangedObject => (
                        test_response_head(
                            "206 Partial Content",
                            rest.len(),
                            &format!(
                                "Content-Range: bytes {break_at}-{last}/{total}\r\nETag: \"fixture-v2\"\r\nLast-Modified: Mon, 14 Sep 2026 00:00:00 GMT\r\n"
                            ),
                        ),
                        rest.to_vec(),
                    ),
                    AssetReply::Tampered => {
                        let mut body = rest.to_vec();
                        body[0] ^= 0xff;
                        (
                            test_response_head(
                                "206 Partial Content",
                                rest.len(),
                                &format!(
                                    "Content-Range: bytes {break_at}-{last}/{total}\r\n{VALIDATORS}"
                                ),
                            ),
                            body,
                        )
                    }
                    AssetReply::Oversize => {
                        let mut body = rest.to_vec();
                        body.push(0);
                        (
                            test_response_head(
                                "206 Partial Content",
                                body.len(),
                                &format!(
                                    "Content-Range: bytes {break_at}-{last}/{total}\r\n{VALIDATORS}"
                                ),
                            ),
                            body,
                        )
                    }
                    AssetReply::EofShortNoLength
                    | AssetReply::ResumeThenEof
                    | AssetReply::ZeroByteFirstPacket => (
                        test_response_head(
                            "206 Partial Content",
                            rest.len(),
                            &format!(
                                "Content-Range: bytes {break_at}-{last}/{total}\r\n{VALIDATORS}"
                            ),
                        ),
                        if matches!(reply, AssetReply::ResumeThenEof) {
                            rest[..rest.len() / 2].to_vec()
                        } else {
                            rest.to_vec()
                        },
                    ),
                    AssetReply::NoValidatorsFullOnRetry => {
                        (test_response_head("200 OK", bytes.len(), ""), bytes.clone())
                    }
                    AssetReply::NoValidatorsUnexpectedPartial => (
                        test_response_head(
                            "206 Partial Content",
                            rest.len(),
                            &format!("Content-Range: bytes {break_at}-{last}/{total}\r\n"),
                        ),
                        rest.to_vec(),
                    ),
                    AssetReply::ConnectionDroppedOnce | AssetReply::TransientUnavailableOnce => (
                        test_response_head("200 OK", bytes.len(), VALIDATORS),
                        bytes.clone(),
                    ),
                    AssetReply::ConnectionDroppedThenUnavailable
                    | AssetReply::TransientUnavailableAlways => (
                        test_response_head(
                            "503 Service Unavailable",
                            b"service unavailable".len(),
                            "",
                        ),
                        b"service unavailable".to_vec(),
                    ),
                    AssetReply::TransientThenInterrupted => (
                        test_response_head("200 OK", bytes.len(), VALIDATORS),
                        bytes[..break_at].to_vec(),
                    ),
                    AssetReply::TransientThenTampered => {
                        let mut body = bytes.clone();
                        body[0] ^= 0xff;
                        (test_response_head("200 OK", body.len(), VALIDATORS), body)
                    }
                };
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
                let _ = socket.flush().await;
                continue;
            } else {
                let body = b"not found";
                let head = test_response_head("404 Not Found", body.len(), "");
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(body).await.unwrap();
            }
            let _ = socket.flush().await;
        }
    });
    FakeUpdateServer {
        origin,
        ranges,
        task,
    }
}

#[cfg(unix)]
fn attach_update_server(updates: &mut ServerUpdates, fixture: &ResumeFixture, origin: &str) {
    let inner = Arc::get_mut(&mut updates.0).unwrap();
    inner.root = fixture.root.clone();
    inner.sources = Sources {
        channel: format!("{origin}/channel"),
        api: format!("{origin}/api"),
        releases: format!("{origin}/assets"),
    };
}

#[cfg(unix)]
#[tokio::test]
async fn interrupted_download_resumes_one_bounded_range_and_verifies_full_checksum() {
    let version = "999.0.0";
    let fixture = make_resume_fixture(version);
    let break_at = (fixture.bytes.len() / 2).max(1);
    let server = spawn_fake_update_server(&fixture, break_at, AssetReply::Resume).await;
    let mut updates = ServerUpdates::new(&fixture.data, vec![]).unwrap();
    attach_update_server(&mut updates, &fixture, &server.origin);
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "available").await;
    updates
        .call(UpdateRequest::Download {
            version: version.into(),
        })
        .await
        .unwrap();
    wait_status(&updates, "ready_to_install").await;
    let requests = server.ranges.lock().unwrap().clone();
    assert_eq!(requests.len(), 2, "only one bounded resume request is made");
    assert_eq!(requests[0], None);
    assert_eq!(
        requests[1],
        Some(format!("bytes={break_at}-{}", fixture.bytes.len() - 1))
    );
    let staged: Vec<_> = fs::read_dir(fixture.data.join("updates"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(staged.len(), 1);
    assert_eq!(
        fs::read(staged[0].join(&fixture.asset)).unwrap(),
        fixture.bytes
    );
    assert_eq!(updates.snapshot()["downloadPercent"], 100.0);
    server.task.abort();
    drop(updates);
    fs::remove_dir_all(&fixture.fixture).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn no_content_length_eof_short_packet_resumes_and_verifies_full_checksum() {
    let version = "999.0.0";
    let fixture = make_resume_fixture(version);
    let break_at = (fixture.bytes.len() / 2).max(1);
    let server = spawn_fake_update_server(&fixture, break_at, AssetReply::EofShortNoLength).await;
    let mut updates = ServerUpdates::new(&fixture.data, vec![]).unwrap();
    attach_update_server(&mut updates, &fixture, &server.origin);
    updates.call(UpdateRequest::Check {}).await.unwrap();
    wait_status(&updates, "available").await;
    updates
        .call(UpdateRequest::Download {
            version: version.into(),
        })
        .await
        .unwrap();
    wait_status(&updates, "ready_to_install").await;
    let requests = server.ranges.lock().unwrap().clone();
    assert_eq!(requests.len(), 2, "only one bounded resume request is made");
    assert_eq!(requests[0], None);
    assert_eq!(
        requests[1],
        Some(format!("bytes={break_at}-{}", fixture.bytes.len() - 1))
    );
    let staged: Vec<_> = fs::read_dir(fixture.data.join("updates"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(staged.len(), 1);
    assert_eq!(
        fs::read(staged[0].join(&fixture.asset)).unwrap(),
        fixture.bytes
    );
    assert_eq!(updates.snapshot()["downloadPercent"], 100.0);
    server.task.abort();
    drop(updates);
    fs::remove_dir_all(&fixture.fixture).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn range_unavailable_200_rewinds_from_zero_once() {
    for reply in [AssetReply::FullOnRange, AssetReply::NoValidatorsFullOnRetry] {
        let version = "999.0.0";
        let fixture = make_resume_fixture(version);
        let break_at = (fixture.bytes.len() / 2).max(1);
        let server = spawn_fake_update_server(&fixture, break_at, reply).await;
        let mut updates = ServerUpdates::new(&fixture.data, vec![]).unwrap();
        attach_update_server(&mut updates, &fixture, &server.origin);
        updates.call(UpdateRequest::Check {}).await.unwrap();
        wait_status(&updates, "available").await;
        updates
            .call(UpdateRequest::Download {
                version: version.into(),
            })
            .await
            .unwrap();
        wait_status(&updates, "ready_to_install").await;
        let requests = server.ranges.lock().unwrap().clone();
        let expected = matches!(reply, AssetReply::FullOnRange)
            .then(|| format!("bytes={break_at}-{}", fixture.bytes.len() - 1));
        assert_eq!(requests, vec![None, expected]);
        let staged: Vec<_> = fs::read_dir(fixture.data.join("updates"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(staged.len(), 1);
        assert_eq!(
            fs::read(staged[0].join(&fixture.asset)).unwrap(),
            fixture.bytes
        );
        assert_eq!(updates.snapshot()["downloadPercent"], 100.0);
        server.task.abort();
        drop(updates);
        fs::remove_dir_all(&fixture.fixture).unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn transient_archive_failures_recover_once_from_same_source_and_fail_closed() {
    for (label, reply, should_succeed) in [
        (
            "dropped first connection",
            AssetReply::ConnectionDroppedOnce,
            true,
        ),
        (
            "a drop and then 503 exhaust the same retry budget",
            AssetReply::ConnectionDroppedThenUnavailable,
            false,
        ),
        (
            "503 then full archive",
            AssetReply::TransientUnavailableOnce,
            true,
        ),
        (
            "503 twice is bounded",
            AssetReply::TransientUnavailableAlways,
            false,
        ),
        (
            "recovery interruption uses remaining budget",
            AssetReply::TransientThenInterrupted,
            false,
        ),
        (
            "503 then tampered retry is not retried again",
            AssetReply::TransientThenTampered,
            false,
        ),
    ] {
        let version = "999.0.0";
        let fixture = make_resume_fixture(version);
        let break_at = (fixture.bytes.len() / 2).max(1);
        let server = spawn_fake_update_server(&fixture, break_at, reply).await;
        let mut updates = ServerUpdates::new(&fixture.data, vec![]).unwrap();
        attach_update_server(&mut updates, &fixture, &server.origin);
        updates.call(UpdateRequest::Check {}).await.unwrap();
        wait_status(&updates, "available").await;
        updates
            .call(UpdateRequest::Download {
                version: version.into(),
            })
            .await
            .unwrap();
        if should_succeed {
            wait_status(&updates, "ready_to_install").await;
            let requests = server.ranges.lock().unwrap().clone();
            assert_eq!(requests, vec![None, None], "{label}: one same-source retry");
            let staged: Vec<_> = fs::read_dir(fixture.data.join("updates"))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .collect();
            assert_eq!(staged.len(), 1);
            assert_eq!(
                fs::read(staged[0].join(&fixture.asset)).unwrap(),
                fixture.bytes
            );
            assert_eq!(updates.snapshot()["downloadPercent"], 100.0);
        } else {
            wait_status(&updates, "download_failed").await;
            let requests = server.ranges.lock().unwrap().clone();
            assert_eq!(requests, vec![None, None], "{label}: retry hard cap");
            let snapshot = updates.snapshot();
            assert_eq!(snapshot["failureReason"], "download_failed", "{label}");
            assert!(
                updates.0.state.lock().unwrap().prepared.is_none(),
                "{label}"
            );
            assert_eq!(
                fs::read_to_string(fixture.root.join("package-info")).unwrap(),
                fixture.old_info,
                "{label}: installed program unchanged"
            );
            assert_eq!(
                fs::read_to_string(fixture.root.join("loom-server")).unwrap(),
                "old",
                "{label}"
            );
            assert_eq!(
                fs::read_to_string(fixture.data.join("sentinel")).unwrap(),
                "retained data",
                "{label}"
            );
            assert!(
                updates
                    .call(UpdateRequest::Install {
                        version: version.into(),
                    })
                    .await
                    .is_err(),
                "{label}: install stays fenced"
            );
            assert!(
                fs::read_dir(fixture.data.join("updates"))
                    .unwrap()
                    .next()
                    .is_none(),
                "{label}: staged archive rolled back"
            );
        }
        server.task.abort();
        drop(updates);
        fs::remove_dir_all(&fixture.fixture).unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn bad_resume_checksum_range_object_and_oversize_never_install_or_retry() {
    for (label, reply) in [
        ("bad checksum", AssetReply::Tampered),
        ("wrong range", AssetReply::BadRange),
        ("changed object", AssetReply::ChangedObject),
        ("oversize", AssetReply::Oversize),
        ("second interruption", AssetReply::ResumeThenEof),
        (
            "unsolicited range",
            AssetReply::NoValidatorsUnexpectedPartial,
        ),
        ("empty first response", AssetReply::ZeroByteFirstPacket),
    ] {
        let version = "999.0.0";
        let fixture = make_resume_fixture(version);
        let break_at = if matches!(reply, AssetReply::ZeroByteFirstPacket) {
            0
        } else {
            (fixture.bytes.len() / 2).max(1)
        };
        let server = spawn_fake_update_server(&fixture, break_at, reply).await;
        let mut updates = ServerUpdates::new(&fixture.data, vec![]).unwrap();
        attach_update_server(&mut updates, &fixture, &server.origin);
        updates.call(UpdateRequest::Check {}).await.unwrap();
        wait_status(&updates, "available").await;
        updates
            .call(UpdateRequest::Download {
                version: version.into(),
            })
            .await
            .unwrap();
        wait_status(&updates, "download_failed").await;
        let snapshot = updates.snapshot();
        assert_eq!(snapshot["status"], "download_failed", "{label}: {snapshot}");
        assert_eq!(snapshot["failureReason"], "download_failed", "{label}");
        assert_eq!(
            fs::read_to_string(fixture.root.join("package-info")).unwrap(),
            fixture.old_info,
            "{label}: installed program must remain unchanged"
        );
        assert_eq!(
            fs::read_to_string(fixture.root.join("loom-server")).unwrap(),
            "old",
            "{label}"
        );
        assert_eq!(
            fs::read_to_string(fixture.data.join("sentinel")).unwrap(),
            "retained data",
            "{label}"
        );
        assert!(
            updates
                .call(UpdateRequest::Install {
                    version: version.into(),
                })
                .await
                .is_err(),
            "{label}: install stays fenced"
        );
        let requests = server.ranges.lock().unwrap().clone();
        assert!(
            updates.0.state.lock().unwrap().prepared.is_none(),
            "{label}"
        );
        assert_eq!(
            requests[0], None,
            "{label}: initial GET must not send Range"
        );
        if break_at == 0 {
            assert_eq!(requests.len(), 1, "{label}: no bytes to resume");
        } else {
            assert_eq!(requests.len(), 2, "{label}: exactly one retry");
            if matches!(reply, AssetReply::NoValidatorsUnexpectedPartial) {
                assert_eq!(requests[1], None, "{label}: no validator for Range");
            }
        }
        assert!(
            fs::read_dir(fixture.data.join("updates"))
                .unwrap()
                .next()
                .is_none(),
            "{label}: staged archive rolled back"
        );
        server.task.abort();
        drop(updates);
        fs::remove_dir_all(&fixture.fixture).unwrap();
    }
}
