//! The `loom` command placed first on one Run's PATH.
//!
//! It is a launcher for this same binary. The per-run token lives in a 0600
//! file next to the launcher, never in the child environment, and the node
//! token is not written there either. The launcher dials A; it does not listen.
//! Every launcher name below installs the same content, so a Run may invoke the
//! current `loom` spelling; `rovai` is kept only so instructions written before
//! the rename keep resolving to the same dialer instead of failing to execute.

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialFile {
    version: u32,
    token: String,
    url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShimResponse {
    exit_code: i32,
    stdout: String,
    stderr: String,
}

pub(crate) struct Installed {
    root: PathBuf,
    pub(crate) bin_dir: PathBuf,
}

/// Launcher names installed into one Run's `bin`. The first entry is the
/// current Agent CLI name; the rest are compatibility aliases carrying the
/// identical launcher content.
pub(crate) const LAUNCHER_NAMES: [&str; 2] = ["loom", "rovai"];

impl Installed {
    pub(crate) fn root(&self) -> &Path { &self.root }
}

impl Drop for Installed {
    fn drop(&mut self) {
        if run_directory_is_owned(&self.root)
            && plain_directory(&self.root)
            && self.root.parent().is_some_and(plain_directory) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

/// `run_id` and the decimal `attempt` must be a single path component.
/// Anything else is refused before a directory is created or removed.
pub(crate) fn check_run_identity(run_id: &str, attempt: u32) -> Result<()> {
    ensure!(
        safe_path_component(run_id),
        "run id is not a safe path component"
    );
    ensure!(
        safe_path_component(&attempt.to_string()),
        "attempt is not a safe path component"
    );
    Ok(())
}

#[allow(clippy::needless_bool)]
fn plain_directory(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else { return false; };
    if !metadata.is_dir() || metadata.file_type().is_symlink() { return false; }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() &
            windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    true
}

fn safe_path_component(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn run_directory_is_owned(root: &Path) -> bool {
    let Some(name) = root.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some((run_id, attempt)) = name.rsplit_once('-') else {
        return false;
    };
    let Some(parent) = root.parent() else {
        return false;
    };
    parent.file_name().and_then(|name| name.to_str()) == Some("runs")
        && safe_path_component(run_id)
        && safe_path_component(attempt)
}

pub(crate) fn http_url(server: &str) -> Result<String> {
    let (scheme, rest) = if let Some(rest) = server.strip_prefix("wss://") {
        ("https", rest)
    } else if let Some(rest) = server.strip_prefix("ws://") {
        ("http", rest)
    } else {
        bail!("node server URL is not a websocket");
    };
    let authority = rest.split('/').next().unwrap_or("");
    ensure!(!authority.is_empty(), "node server URL has no host");
    Ok(format!("{scheme}://{authority}/api/v1/nodes/shim"))
}

/// Write the launcher names from `LAUNCHER_NAMES` and a sibling credential
/// file. The launcher script names the credential path; it does not contain the
/// token.
pub(crate) fn install(
    data_dir: &Path,
    run_id: &str,
    attempt: u32,
    token: &str,
    server: &str,
) -> Result<Installed> {
    ensure!(token.len() == 64, "shim token is invalid");
    check_run_identity(run_id, attempt)?;
    let parent = rovai_private_storage::prepare_private_directory(&data_dir.join("runs"))?;
    let root = parent.join(format!("{run_id}-{attempt}"));
    create_run_directory(&root)?;
    let bin_dir = root.join("bin");
    // From this point every error owns and cleans only this newly-created root.
    let installed = Installed { root: root.clone(), bin_dir: bin_dir.clone() };
    rovai_private_storage::prepare_private_directory(&bin_dir)?;
    let credential = root.join("credential");
    let body = serde_json::to_vec(&CredentialFile {
        version: 1,
        token: token.to_owned(),
        url: http_url(server)?,
    })?;
    write_private(&credential, &body)?;
    let exe = std::env::current_exe().context("could not resolve loom-node")?;
    let script = format!(
        "#!/bin/sh\nexec {} --shim {} \"$@\"\n",
        shell_single(&exe),
        shell_single(&credential),
    );
    ensure!(
        !script.contains(token),
        "shim launcher must not embed the run token"
    );
    let launcher = bin_dir.join(LAUNCHER_NAMES[0]);
    write_private(&launcher, script.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700))?;
    }
    for alias in &LAUNCHER_NAMES[1..] {
        let path = bin_dir.join(alias);
        write_private(&path, script.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(installed)
}

pub(crate) fn forward(credential_path: &Path, args: &[String]) -> Result<()> {
    let bytes = fs::read(credential_path)
        .with_context(|| format!("could not read {}", credential_path.display()))?;
    let credential: CredentialFile =
        serde_json::from_slice(&bytes).context("shim credential is invalid")?;
    ensure!(credential.version == 1, "unsupported shim credential");
    ensure!(
        credential.url.starts_with("https://") || credential.url.starts_with("http://"),
        "shim credential URL is invalid"
    );
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .context("shim HTTP client")?;
    let response = client
        .post(&credential.url)
        .bearer_auth(&credential.token)
        .json(&serde_json::json!({ "args": args }))
        .send()
        .context("shim call to A failed")?;
    let status = response.status();
    let body = response.text().context("shim response was empty")?;
    if !status.is_success() {
        let _ = writeln!(io::stderr(), "{body}");
        std::process::exit(1);
    }
    let parsed: ShimResponse = serde_json::from_str(&body).context("shim response was not JSON")?;
    io::stdout().write_all(parsed.stdout.as_bytes())?;
    io::stderr().write_all(parsed.stderr.as_bytes())?;
    std::process::exit(parsed.exit_code);
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = rovai_private_storage::create_private_new_file(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(unix)]
fn create_run_directory(path: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(path)?;
    Ok(())
}
#[cfg(windows)]
fn create_run_directory(path: &Path) -> Result<()> {
    rovai_private_storage::create_private_directory(path)?;
    Ok(())
}
#[cfg(not(any(unix, windows)))]
fn create_run_directory(_: &Path) -> Result<()> {
    bail!("legacy_platform_unsupported")
}

fn shell_single(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shim_url_follows_the_websocket_the_node_already_dialed() {
        assert_eq!(
            http_url("ws://127.0.0.1:8767/api/v1/nodes/connect").unwrap(),
            "http://127.0.0.1:8767/api/v1/nodes/shim"
        );
        assert_eq!(
            http_url("wss://loom.example/api/v1/nodes/connect").unwrap(),
            "https://loom.example/api/v1/nodes/shim"
        );
        assert!(http_url("http://127.0.0.1:8767/api/v1/nodes/connect").is_err());
    }

    #[test]
    fn launcher_does_not_contain_the_run_token() {
        let root = std::env::temp_dir().join(format!("loom-shim-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let token = "ab".repeat(32);
        let installed = install(
            &root,
            "run_1",
            1,
            &token,
            "ws://127.0.0.1:8767/api/v1/nodes/connect",
        )
        .unwrap();
        let script = fs::read_to_string(installed.bin_dir.join("loom")).unwrap();
        assert!(!script.contains(&token));
        assert!(script.contains("--shim"));
        // The current spelling and its compatibility alias carry one launcher
        // content, so both dial the same credential without exposing it.
        for name in LAUNCHER_NAMES {
            let path = installed.bin_dir.join(name);
            assert_eq!(fs::read_to_string(&path).unwrap(), script, "{name} differs");
            assert!(!fs::read_to_string(&path).unwrap().contains(&token));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&path).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o700, "{name} is not private/executable");
            }
        }
        let credential_path = installed.root.join("credential");
        // Native private-file admission includes Windows DACLs / Unix mode.
        drop(rovai_private_storage::open_private_read_file(&credential_path).unwrap());
        assert!(install(&root, "run_1", 1, &token,
            "ws://127.0.0.1:8767/api/v1/nodes/connect").is_err(),
            "a second materialization must not overwrite an owned root");
        let credential: serde_json::Value =
            serde_json::from_slice(&fs::read(&credential_path).unwrap()).unwrap();
        assert_eq!(credential["token"], token);
        assert_eq!(credential["url"], "http://127.0.0.1:8767/api/v1/nodes/shim");
        drop(installed);
        assert!(!root.join("runs").join("run_1-1").exists());
        let _ = fs::remove_dir_all(&root);
    }

    // The launcher is a `#!/bin/sh` script, which is only an executable program on
    // Unix. Windows exposes the same launcher through its own shell wrapper and is
    // covered by the install test above; making this one run there would test a
    // different mechanism than the file this test is about.
    #[cfg(unix)]
    #[test]
    fn run_can_invoke_the_loom_launcher_and_it_still_hides_the_token() {
        let root = std::env::temp_dir().join(format!("loom-shim-call-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let token = "cd".repeat(32);
        let installed = install(
            &root,
            "run_2",
            1,
            &token,
            "ws://127.0.0.1:9/api/v1/nodes/connect",
        )
        .unwrap();
        let launcher = installed.bin_dir.join("loom");
        assert!(launcher.is_file(), "the loom launcher was not installed");
        // The launcher is a real program: it forwards to this binary's shim
        // entry with the credential file, and never with a token argument.
        let script = fs::read_to_string(&launcher).unwrap();
        let credential = installed.root.join("credential");
        assert!(
            script.contains(&format!("--shim {}", shell_single(&credential))),
            "{script}"
        );
        assert!(!script.contains(&token));
        // Executing it must reach the shim dialer rather than fail to spawn. The
        // running test executable is not the node binary, so the shim entry is
        // rejected instead of dialing; either way the failure proof is that the
        // process really ran the launcher and never printed the token.
        let invoked = std::process::Command::new(&launcher)
            .arg("--version")
            .env_clear()
            .output();
        let invoked = invoked.expect("the loom launcher was not executable");
        let stderr = String::from_utf8_lossy(&invoked.stderr);
        assert!(!invoked.status.success(), "{stderr}");
        assert!(!stderr.contains(&token), "{stderr}");
        assert!(!String::from_utf8_lossy(&invoked.stdout).contains(&token));
        assert!(
            stderr.contains("shim") || stderr.contains("Unrecognized option"),
            "the launcher did not reach the shim entry: {stderr}"
        );
        drop(installed);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unsafe_run_identity_is_rejected_before_a_directory_is_created() {
        let root = std::env::temp_dir().join(format!("loom-shim-id-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let token = "ab".repeat(32);
        let long = "a".repeat(129);
        let cases = ["../outside", "", "run/nested", long.as_str(), ".", ".."];
        for run_id in cases {
            let Err(error) = install(&root, run_id, 1, &token, "ws://127.0.0.1:9/x") else {
                panic!("unsafe run id was accepted");
            };
            assert!(
                error.to_string().contains("safe path component"),
                "{run_id}: {error:#}"
            );
        }
        assert!(
            !root.join("runs").exists(),
            "rejected run id still created a directory"
        );
        assert!(check_run_identity("run_OK-1", 2).is_ok());
        let _ = fs::remove_dir_all(&root);
    }
}
