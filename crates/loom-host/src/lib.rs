mod desktop_channels;
mod lifecycle;
mod node_cli;
mod server;
mod server_logs;
mod server_updates;
mod signals;
mod web_control;

pub use server::run as run_server;

use std::{
    io::{BufRead, Read},
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use loom_core::{
    application::{CoreConfig, embedded},
    runtime_discovery::RuntimeSearchEnvironment,
};

#[derive(Parser)]
#[command(
    name = "loom-host",
    version,
    about = "Run the shared LOOM Host without Electron"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Start one Core owner, optionally with the shared Web module.
    Run(RunArgs),
    /// Private parent-pipe adapter for one isolated member Core.
    TenantCore(TenantCoreArgs),
    /// Offline recovery on a stopped Host; never expose this over HTTP.
    AuthResetOwner {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Generate a management token for an operator. Treat stdout as a secret.
    Token,
    /// Prepare only the explicitly selected private directory and print path arguments.
    Prepare {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Rewrite the Web login store from v2 to v1 before rolling back the binary.
    WebAuthDowngrade {
        #[arg(long)]
        data_dir: PathBuf,
    },
}

#[derive(Args)]
struct RunArgs {
    /// Absolute Core data directory; never inferred from Desktop userData.
    #[arg(long)]
    data_dir: PathBuf,
    /// Absolute Skill Library directory belonging to this Host.
    #[arg(long)]
    skill_library_root: PathBuf,
    /// Absolute Runtime Camp files directory belonging to this Host.
    #[arg(long)]
    runtime_camp_files_root: PathBuf,
    /// Absolute MCP config path; prevents use of the daily global config.
    #[arg(long)]
    mcp_config_path: PathBuf,
    /// Allow initialization only when Core confirms that authority is absent.
    /// Without this flag, missing authority is a startup refusal.
    #[arg(long)]
    initialize: bool,
    /// Enable HTTP at this address; loopback is the safe default choice.
    #[arg(long, requires_all = ["web_ui", "web_token_stdin"])]
    web_listen: Option<SocketAddr>,
    /// Absolute directory containing the built shared WebUI.
    #[arg(long, requires = "web_listen")]
    web_ui: Option<PathBuf>,
    /// Optional exact origin for a reverse proxy; local interfaces are discovered automatically.
    #[arg(long, requires = "web_listen")]
    web_public_origin: Option<String>,
    /// Explicitly allow unencrypted LAN HTTP; use HTTPS/VPN on untrusted networks.
    #[arg(long, requires = "web_listen")]
    allow_insecure_lan: bool,
    /// Read one 64-character token from stdin. Never put it in args or environment.
    #[arg(long, requires = "web_listen")]
    web_token_stdin: bool,
}

#[derive(Args)]
struct TenantCoreArgs {
    #[arg(long)]
    data_dir: PathBuf,
    #[arg(long)]
    skill_library_root: PathBuf,
    #[arg(long)]
    runtime_camp_files_root: PathBuf,
    #[arg(long)]
    mcp_config_path: PathBuf,
    /// Absolute member project tree, derived by the Host from the User id. Every
    /// workspace path a browser sends is re-validated here, independently of the
    /// gateway that already checked it, before Core sees the frame.
    #[arg(long)]
    workspace_root: PathBuf,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TenantEnvelope {
    id: String,
    method: String,
    #[serde(default)]
    params: serde_json::Value,
    editor_client_id: String,
}

type TenantOutput = Arc<tokio::sync::Mutex<tokio::io::BufWriter<tokio::io::Stdout>>>;

async fn tenant_frame(output: &TenantOutput, value: serde_json::Value) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let mut bytes = serde_json::to_vec(&value)?;
    bytes.push(b'\n');
    let mut output = output.lock().await;
    output.write_all(&bytes).await?;
    output.flush().await?;
    Ok(())
}

/// An owned pipe, not the legacy desktop stdio protocol. No request can select
/// Desktop identity or elevate itself to the Host owner.
fn run_tenant_core(args: TenantCoreArgs) -> Result<()> {
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};
    // Fail closed before any child work: the member workspace root is admitted once,
    // from the Host's own argument, never from a request body.
    let workspace_root = loom_web::admit_tenant_workspace_root(&args.workspace_root)?;
    let environment = Arc::new(RuntimeSearchEnvironment::capture_initial());
    let config = CoreConfig {
        data_dir: args.data_dir,
        skill_library_root: args.skill_library_root,
        runtime_camp_files_root: args.runtime_camp_files_root,
        mcp_config_path: Some(args.mcp_config_path),
        require_existing_authority: false,
        automation_scheduler_control: None,
        removed_skill_project_roots: Default::default(),
    };
    let (core, runner) = embedded(config, environment)?;
    let runner = runner.with_confined_attachment_sources(true);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(async {
        let output = Arc::new(tokio::sync::Mutex::new(tokio::io::BufWriter::new(tokio::io::stdout())));
        let mut events = core.subscribe();
        let mut runner = tokio::spawn(runner.run());
        let startup = tokio::time::timeout(Duration::from_secs(120), core.wait_ready()).await;
        match startup {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => {
                let _ = tenant_frame(&output, json!({"kind":"core_startup","status":"failed","error":"tenant_startup_failed"})).await;
                runner.abort();
                let _ = runner.await;
                anyhow::bail!("tenant Core failed readiness: {error:#}");
            }
            Err(_) => {
                let _ = tenant_frame(&output, json!({"kind":"core_startup","status":"failed","error":"tenant_startup_failed"})).await;
                runner.abort();
                let _ = runner.await;
                anyhow::bail!("tenant Core failed readiness: timed out waiting for ready");
            }
        }
        tenant_frame(&output, json!({"kind":"core_startup","status":"ready"})).await?;
        let event_output = output.clone();
        let event_task = tokio::spawn(async move {
            loop {
                let frame = match events.recv().await {
                    Ok(change) => json!({"kind":"event","change":change}),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => json!({"kind":"event","change":{"kind":"resync"}}),
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                if tenant_frame(&event_output, frame).await.is_err() { break; }
            }
        });
        let mut input = tokio::io::BufReader::new(tokio::io::stdin());
        let permits = Arc::new(tokio::sync::Semaphore::new(32));
        let mut requests = tokio::task::JoinSet::new();
        let mut shutdown_id = None;
        let read_result: Result<()> = async {
            loop {
                const MAX_FRAME: u64 = 4 * 1024 * 1024;
                let mut line = Vec::new();
                let size = (&mut input).take(MAX_FRAME + 1).read_until(b'\n', &mut line).await?;
                if size == 0 { break; }
                anyhow::ensure!(size as u64 <= MAX_FRAME, "tenant frame exceeds limit");
                let envelope: TenantEnvelope = match serde_json::from_slice(&line) {
                    Ok(value) => value,
                    Err(_) => { tenant_frame(&output, json!({"error":{"code":"invalid_tenant_frame"}})).await?; continue; }
                };
                anyhow::ensure!(envelope.id.len() <= 128 && envelope.method.len() <= 256, "tenant envelope exceeds limit");
                let TenantEnvelope { id, method, mut params, editor_client_id } = envelope;
                let client = match loom_core::draft_client::DraftClient::verified_web(&editor_client_id) {
                    Ok(client) => client,
                    Err(_) => { tenant_frame(&output, json!({"id":id,"error":{"code":"invalid_editor_identity"}})).await?; continue; }
                };
                if method == "core.shutdown" { shutdown_id = Some(id); break; }
                // Defense in depth: even the private member transport cannot
                // invoke the Host's global controls, only member ops plus the
                // Host-owned upload/attachment internal RPCs.
                if !loom_web::tenant_core_operation_allowed(&method, &params) {
                    tenant_frame(&output, json!({"id":id,"error":{"code":"owner_only"}})).await?;
                    continue;
                }
                // Second, independent workspace boundary: the gateway already
                // normalized these params, and this process never trusts that. A path
                // that is not inside this member's own tree never reaches Core.
                if loom_web::validate_member_workspace_params(&workspace_root, &method, &mut params).is_err() {
                    tenant_frame(&output, json!({"id":id,"error":{"code":"outside_tenant_workspace"}})).await?;
                    continue;
                }
                if method == "workspaces.inspect" {
                    // Core's inspect runs `git rev-parse`, and Git reads the config of a
                    // repository the member controls. The Host answers the same
                    // projection from bounded metadata instead of spawning anything.
                    let inspected = params
                        .get("path")
                        .and_then(serde_json::Value::as_str)
                        .map(std::path::Path::new)
                        .ok_or_else(|| anyhow::anyhow!("member workspace path is absent"))
                        .and_then(|path| loom_web::member_workspace_inspection(&workspace_root, path));
                    let frame = match inspected {
                        Ok(value) => json!({"id":id,"result":value,"error":serde_json::Value::Null}),
                        Err(_) => json!({"id":id,"error":{"code":"workspace_unavailable"}}),
                    };
                    tenant_frame(&output, frame).await?;
                    continue;
                }
                while requests.try_join_next().is_some() {}
                let permit = permits.clone().acquire_owned().await?;
                let service = core.clone();
                let reply_output = output.clone();
                requests.spawn(async move {
                    let _permit = permit;
                    let response = match service.request_for_editor_as_owner(&method, params, client, false).await {
                        Ok(reply) => json!({"id":id,"result":reply.result,"error":reply.error}),
                        Err(_) => json!({"id":id,"error":{"code":"tenant_core_unavailable"}}),
                    };
                    let _ = tenant_frame(&reply_output, response).await;
                });
            }
            Ok(())
        }.await;
        let shutdown = tokio::time::timeout(Duration::from_secs(10), async {
            let reply = core.request("core.shutdown", json!({"protocolVersion":3,"deadlineMs":9000})).await?;
            if let Some(id) = shutdown_id {
                tenant_frame(&output, json!({"id":id,"result":reply.result,"error":reply.error})).await?;
            }
            (&mut runner).await.context("tenant runner failed")??;
            Ok::<_, anyhow::Error>(())
        }).await;
        requests.abort_all();
        while requests.join_next().await.is_some() {}
        event_task.abort();
        let _ = event_task.await;
        if !runner.is_finished() { runner.abort(); let _ = runner.await; }
        read_result?;
        shutdown.context("tenant shutdown exceeded deadline")??;
        Ok(())
    });
    runtime.shutdown_timeout(Duration::from_millis(250));
    result
}

pub fn run_host() -> Result<()> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    // Desktop keeps its existing explicit path/config arguments and parent pipe.
    // The compatibility executable remains available to old integrations.
    let desktop = arguments.first().is_some_and(|argument| {
        argument.starts_with("--") && !matches!(argument.as_str(), "--help" | "--version")
    });
    if arguments
        .first()
        .is_some_and(|argument| argument == "--prepare-windows-data-root")
    {
        return loom_core::application::run_stdio();
    }
    let mut web = None;
    let config = if desktop {
        CoreConfig::from_legacy_args(arguments)?
    } else {
        match Cli::parse().command {
            Command::TenantCore(args) => return run_tenant_core(args),
            Command::AuthResetOwner { data_dir } => {
                anyhow::ensure!(
                    data_dir.is_absolute() && data_dir.is_dir(),
                    "an existing absolute data directory is required"
                );
                let _lease = loom_core::core_data_dir_lock::CoreDataDirLease::acquire(&data_dir)?;
                let credentials = loom_web::WebSessions::open(&data_dir, None)?;
                credentials.close()?;
                let changed = loom_web::reset_owner_github(&data_dir)?;
                println!("{}", serde_json::json!({"ownerBindingCleared": changed}));
                return Ok(());
            }
            Command::Token => {
                println!("{}", loom_web::new_token()?);
                return Ok(());
            }
            Command::WebAuthDowngrade { data_dir } => {
                let rewritten = loom_web::downgrade_store_to_v1(&data_dir)?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "dataDir": data_dir,
                        "webAuthStore": if rewritten { "downgraded-to-v1" } else { "absent" }
                    }))?
                );
                return Ok(());
            }
            Command::Prepare { data_dir } => {
                anyhow::ensure!(
                    data_dir.is_absolute()
                        && !data_dir.components().any(|part| matches!(
                            part,
                            std::path::Component::CurDir | std::path::Component::ParentDir
                        )),
                    "prepare requires a normalized absolute path"
                );
                anyhow::ensure!(
                    !data_dir.try_exists()?,
                    "prepare requires a new directory; it does not repair or change existing data"
                );
                #[cfg(unix)]
                let data = {
                    use std::os::unix::fs::DirBuilderExt;
                    std::fs::DirBuilder::new()
                        .mode(0o700)
                        .create(&data_dir)
                        .context(
                            "could not create private data directory; its parent must exist",
                        )?;
                    std::fs::canonicalize(&data_dir)?
                };
                #[cfg(not(unix))]
                let data = loom_core::platform::prepare_private_directory(&data_dir)?;
                let runtime_files = if cfg!(windows) {
                    data.join("runtime-files")
                } else {
                    let home = std::fs::canonicalize(
                        dirs::home_dir().context("current Home is unavailable")?,
                    )?;
                    home.join(".loom/instances")
                        .join(loom_core::camp_attachment_view::instance_key(&data)?)
                        .join("runtime-files")
                };
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "dataDir": data,
                        "skillLibraryRoot": data.join("skills"),
                        "mcpConfigPath": data.join("mcp.json"),
                        "runtimeCampFilesRoot": runtime_files,
                        "runArguments": ["--data-dir", data.to_str(), "--skill-library-root", data.join("skills").to_str(), "--mcp-config-path", data.join("mcp.json").to_str(), "--runtime-camp-files-root", runtime_files.to_str()]
                    }))?
                );
                return Ok(());
            }
            Command::Run(args) => {
                if let Some(listen) = args.web_listen {
                    let mut token = String::new();
                    std::io::stdin()
                        .lock()
                        .take(66)
                        .read_line(&mut token)
                        .context("could not read Web management token from stdin")?;
                    let token = token.trim_end_matches(['\r', '\n']).to_owned();
                    web = Some((
                        loom_web::WebConfig {
                            listen,
                            public_origin: args.web_public_origin,
                            allow_insecure_lan: args.allow_insecure_lan,
                            ui_directory: args.web_ui.context("Web UI directory is required")?,
                        },
                        token,
                    ));
                }
                CoreConfig {
                    data_dir: args.data_dir,
                    skill_library_root: args.skill_library_root,
                    runtime_camp_files_root: args.runtime_camp_files_root,
                    mcp_config_path: Some(args.mcp_config_path),
                    require_existing_authority: !args.initialize,
                    automation_scheduler_control: None,
                    removed_skill_project_roots: Default::default(),
                }
            }
        }
    };
    run(config, web, desktop, None, None)
}

fn run(
    config: CoreConfig,
    web: Option<(loom_web::WebConfig, String)>,
    desktop: bool,
    console: Option<&server::Console>,
    updates: Option<server_updates::ServerUpdates>,
) -> Result<()> {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_target(false)
        .with_writer(std::io::stderr)
        .init();

    // Preserve the Desktop adapter's ordering: discovery captures its search
    // environment before Tokio starts and passes it to child launches explicitly.
    let environment = Arc::new(RuntimeSearchEnvironment::capture_initial());
    environment.activate_for_runtime_commands();
    let data_dir = config.data_dir.clone();
    let component = if console.is_some() {
        "loom-server"
    } else {
        "loom-host"
    };
    loom_core::crash_log::install_panic_hook(data_dir.clone(), component);
    let (core, runner) = embedded(config, environment)?;
    let control = web_control::WebControl::new(
        core.clone(),
        desktop,
        data_dir.clone(),
        updates
            .clone()
            .map(|u| Arc::new(u) as Arc<dyn loom_web::UpdateHost>),
    );
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("failed to create Host Tokio runtime")?;
    let result = runtime.block_on(async {
        if desktop {
            let result = runner.with_desktop_stdio(control.clone()).run().await;
            control.shutdown().await;
            return result;
        }
        // Register listeners before starting Core, including during admission.
        let signals = signals::StopSignals::register()?;
        let result = lifecycle::run(
            core,
            runner,
            async {
                let result = tokio::select! {
                    result = signals.wait() => result,
                    () = async { if let Some(updates) = &updates { updates.requested().await } else { std::future::pending::<()>().await } } => Ok(Duration::from_secs(10)),
                };
                node_cli::remove_listener(&data_dir);
                control.shutdown().await;
                result
            },
            async {
                if let Some((config, token)) = web {
                    let status = control.start(config, &token).await?;
                    if let Some(listen) = status["listen"].as_str() {
                        node_cli::publish_listener(&data_dir, listen)?;
                    }
                    tracing::info!(
                        origin = status["origin"].as_str().unwrap_or_default(),
                        "Host Web listener started"
                    );
                    if let Some(console) = console {
                        console.ready(&status, &token);
                    }
                    if let Some(updates) = &updates { updates.start_automatic_checks(); }
                }
                Ok(())
            },
        )
        .await;
        node_cli::remove_listener(&data_dir);
        control.shutdown().await;
        result
    });
    // Host owns this runtime. On a hard stop it must also end all remaining Core
    // task owners; it does not leave detached work running in another service.
    runtime.shutdown_timeout(Duration::from_millis(250));
    result
}
