use super::*;

#[cfg(unix)]
#[path = "tests/async_io.rs"]
mod async_io;
#[cfg(target_os = "linux")]
#[path = "tests/unix_spawn.rs"]
mod unix_spawn;

fn config() -> TerminalConfig {
    TerminalConfig {
        cwd: std::env::current_dir().expect("test cwd"),
        cols: 80,
        rows: 24,
        command: None,
        args: Vec::new(),
        env: HashMap::new(),
    }
}

fn command(script: &str) -> CommandBuilder {
    #[cfg(unix)]
    let mut command = CommandBuilder::new("/bin/sh");
    #[cfg(unix)]
    command.args(["-c", script]);
    #[cfg(windows)]
    let mut command = CommandBuilder::new("cmd.exe");
    #[cfg(windows)]
    command.args(["/D", "/Q", "/C", script]);
    command
}

/// Unique per-test suffix. Upstream used `rand`; a workspace test dependency is
/// not worth adding for a unique name, so the process id plus a counter does it.
fn unique_suffix() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

async fn next(terminal: &Terminal) -> Option<TerminalEvent> {
    tokio::time::timeout(Duration::from_secs(10), terminal.next_event())
        .await
        .expect("terminal event timeout")
        .expect("terminal event")
}

#[tokio::test]
async fn output_precedes_exit_and_stream_end() {
    #[cfg(unix)]
    let script = "printf 'terminal-output'; exit 7";
    #[cfg(windows)]
    let script = "echo terminal-output & exit /b 7";
    let terminal = Terminal::spawn_command(config(), command(script))
        .await
        .expect("spawn");
    let mut output = Vec::new();
    loop {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            Some(TerminalEvent::Exit { exit_code }) => {
                assert_eq!(exit_code, 7);
                break;
            }
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    assert!(String::from_utf8_lossy(&output).contains("terminal-output"));
    // ConPTY writes ESC[6n before the child runs and waits for a cursor report.
    // Without that answer this test stays in `next` until the timeout.
    #[cfg(windows)]
    assert!(
        !output
            .windows(super::cursor_query::QUERY.len())
            .any(|sequence| sequence == super::cursor_query::QUERY),
        "startup cursor query must be consumed before it reaches the terminal: {}",
        String::from_utf8_lossy(&output)
    );
    assert_eq!(next(&terminal).await, None);
    terminal.close().await.expect("close exited terminal");
    terminal.close().await.expect("close twice");
}

#[cfg(unix)]
#[tokio::test]
async fn input_and_resize_reach_the_same_process() {
    let terminal = Terminal::spawn_command(config(), command(
        "stty -echo; printf 'ready\\n'; IFS= read -r value; stty size; printf 'value=%s\\n' \"$value\"",
    )).await.expect("spawn");
    let mut output = Vec::new();
    while !String::from_utf8_lossy(&output).contains("ready") {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    terminal.resize(101, 37).await.expect("resize");
    terminal
        .write("hello 世界\r".as_bytes().to_vec())
        .await
        .expect("input");
    loop {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            Some(TerminalEvent::Exit { exit_code: 0 }) => break,
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    let output = String::from_utf8_lossy(&output);
    assert!(output.contains("37 101"), "{output}");
    assert!(output.contains("value=hello 世界"), "{output}");
    assert_eq!(next(&terminal).await, None);
}

#[cfg(unix)]
#[tokio::test]
async fn close_terminates_a_busy_terminal_without_an_output_consumer() {
    let terminal = Terminal::spawn_command(
        config(),
        command("trap '' HUP; while :; do printf '0123456789012345678901234567890123456789'; done"),
    )
    .await
    .expect("spawn");
    tokio::time::sleep(Duration::from_millis(200)).await;
    tokio::time::timeout(Duration::from_secs(5), terminal.close())
        .await
        .expect("close timeout")
        .expect("close");
    assert!(terminal.handles.has_exited());
    while next(&terminal).await.is_some() {}
    assert!(matches!(
        terminal.write(b"hello".to_vec()).await,
        Err(TerminalError::Closed)
    ));
    assert!(matches!(
        terminal.resize(80, 24).await,
        Err(TerminalError::Closed)
    ));
    terminal.close().await.expect("close twice");
}

#[tokio::test]
async fn rejects_invalid_cwd_and_dimensions_before_spawn() {
    let mut invalid = config();
    invalid.cols = 0;
    assert!(matches!(
        Terminal::spawn(invalid).await,
        Err(TerminalError::InvalidSize)
    ));
    let mut invalid = config();
    invalid.cwd = invalid.cwd.join("not-a-terminal-test-directory");
    assert!(matches!(
        Terminal::spawn(invalid).await,
        Err(TerminalError::InvalidDirectory(_))
    ));
    let mut invalid = config();
    invalid.args.push("--version".into());
    assert!(matches!(
        Terminal::spawn(invalid).await,
        Err(TerminalError::Backend {
            operation: "configure",
            ..
        })
    ));
}

#[tokio::test]
async fn explicit_command_preserves_arguments_and_overrides_environment() {
    let mut config = config();
    #[cfg(unix)]
    {
        config.command = Some("/bin/sh".into());
        config.args = vec![
            "-c".into(),
            "test -n \"$PATH\" || exit 8; printf 'argument=%s\\noverride=%s\\n' \"$1\" \"$DESKFLEET_TERMINAL_TEST_VALUE\"".into(),
            "test".into(),
            "literal $(echo wrong) with spaces".into(),
        ];
    }
    #[cfg(windows)]
    {
        config.command = Some("cmd.exe".into());
        config.args = vec![
            "/D".into(),
            "/Q".into(),
            "/C".into(),
            "if not defined PATH (exit /b 8) else (echo override=%DESKFLEET_TERMINAL_TEST_VALUE%)"
                .into(),
        ];
    }
    config.env.insert(
        "DESKFLEET_TERMINAL_TEST_VALUE".into(),
        "value with spaces".into(),
    );
    let terminal = Terminal::spawn(config)
        .await
        .expect("spawn explicit command");
    let mut output = Vec::new();
    loop {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            Some(TerminalEvent::Exit { exit_code: 0 }) => break,
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    let output = String::from_utf8_lossy(&output);
    #[cfg(unix)]
    assert!(
        output.contains("argument=literal $(echo wrong) with spaces"),
        "{output}"
    );
    assert!(output.contains("override=value with spaces"), "{output}");
    assert_eq!(next(&terminal).await, None);
}

#[cfg(unix)]
#[tokio::test]
async fn close_releases_workers_with_a_running_foreground_job() {
    let mut shell = CommandBuilder::new("/bin/sh");
    shell.arg("-i");
    let terminal = Terminal::spawn_command(config(), shell)
        .await
        .expect("spawn");
    terminal
        .write(b"sleep 30\r".to_vec())
        .await
        .expect("start job");
    tokio::time::sleep(Duration::from_millis(100)).await;
    tokio::time::timeout(Duration::from_secs(5), terminal.close())
        .await
        .expect("close timeout")
        .expect("close");
    while next(&terminal).await.is_some() {}
    tokio::time::timeout(Duration::from_secs(2), async {
        while Arc::strong_count(&terminal.handles) != 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("workers must release PTY handles");
}

#[cfg(windows)]
#[tokio::test]
async fn close_releases_working_directory_before_returning() {
    for _ in 0..4 {
        let directory = std::env::temp_dir().join(format!("df-terminal-close-{}", unique_suffix()));
        std::fs::create_dir(&directory).expect("create terminal cwd");
        let mut config = config();
        config.cwd = directory.clone();
        let mut shell = CommandBuilder::new("cmd.exe");
        shell.args(["/D", "/Q"]);
        let terminal = tokio::time::timeout(
            Duration::from_secs(5),
            Terminal::spawn_command(config, shell),
        )
        .await
        .expect("spawn timeout")
        .expect("spawn");
        tokio::time::timeout(Duration::from_secs(5), terminal.close())
            .await
            .expect("close timeout")
            .expect("close");
        // Keep the Terminal alive: close itself must release the child's cwd,
        // without relying on finalization, a delay, or a deletion retry.
        std::fs::remove_dir(&directory).expect("closed terminal must release its cwd");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn shell_exit_does_not_wait_for_a_background_slave_handle() {
    let terminal = Terminal::spawn_command(config(), command("sleep 2 & printf 'done'; exit 0"))
        .await
        .expect("spawn");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            match next(&terminal).await {
                Some(TerminalEvent::Data(_)) => {}
                Some(TerminalEvent::Exit { exit_code: 0 }) => break,
                event => panic!("unexpected event: {event:?}"),
            }
        }
        assert_eq!(next(&terminal).await, None);
    })
    .await
    .expect("shell exit must not await background jobs");
}

#[cfg(unix)]
#[tokio::test]
async fn dropping_terminal_terminates_the_owned_shell() {
    let terminal = Terminal::spawn_command(config(), command("sleep 30"))
        .await
        .expect("spawn");
    let handles = Arc::downgrade(&terminal.handles);
    let process_id = terminal.handles.process_id().expect("spawned child pid");
    drop(terminal);
    tokio::time::timeout(Duration::from_secs(2), async {
        while handles.strong_count() != 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("drop must release all workers");
    assert_eq!(
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(i32::try_from(process_id).expect("pid fits")),
            None
        ),
        Err(nix::errno::Errno::ESRCH),
    );
}

// ---------------------------------------------------------------------------
// Authored here (no upstream counterpart): the admitted-command seam the lead
// uses from `PipeManager::open`. They exercise only the copied lifecycle.
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn admitted_spec(script: &str, environment: &[(&str, &str)]) -> ProcessSpec {
    let mut variables = std::collections::BTreeMap::new();
    for (name, value) in environment {
        variables.insert(
            std::ffi::OsString::from(*name),
            std::ffi::OsString::from(*value),
        );
    }
    ProcessSpec::new(
        PathBuf::from("/bin/sh"),
        vec!["-c".into(), script.into()],
        std::env::current_dir().expect("test cwd"),
        variables,
        StdinPolicy::Piped,
    )
    .expect("admitted spec")
}

#[cfg(unix)]
#[tokio::test]
async fn admitted_spec_runs_the_explicit_command_and_reports_its_exit() {
    let spec = admitted_spec(
        "printf 'admitted=%s\\n' \"$LOOM_PTY_ADMITTED\"; exit 3",
        &[("LOOM_PTY_ADMITTED", "value with spaces")],
    );
    let terminal = Terminal::spawn_admitted(&spec, 80, 24).expect("spawn admitted");
    assert!(terminal.process_id().expect("pid") > 1);
    let mut output = Vec::new();
    loop {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            Some(TerminalEvent::Exit { exit_code }) => {
                assert_eq!(exit_code, 3);
                break;
            }
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    let output = String::from_utf8_lossy(&output);
    assert!(output.contains("admitted=value with spaces"), "{output}");
    // The seam reports the same reaped code; it describes the leader only.
    let status = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match terminal.try_exit() {
                Ok(Some(code)) => break code,
                Ok(None) => tokio::time::sleep(Duration::from_millis(10)).await,
                Err(error) => panic!("exit observation failed: {error}"),
            }
        }
    })
    .await
    .expect("exit observation timeout");
    assert_eq!(status, 3);
    assert_eq!(next(&terminal).await, None);
    terminal.request_close().expect("request close");
    terminal.close().await.expect("close exited terminal");
}

#[cfg(unix)]
#[tokio::test]
async fn admitted_spec_environment_is_applied_exactly() {
    // The child only uses shell builtins, so it needs no PATH of its own.
    // A hermetic test cannot assert that no ambient variable survived without
    // mutating the harness environment (`std::env::set_var` is unsafe in edition
    // 2024), so this asserts the admitted values themselves: both the spec value
    // and the terminal's own TERM reach the child unchanged.
    let spec = admitted_spec(
        "printf 'PATH=%s TERM=%s\\n' \"$PATH\" \"$TERM\"",
        &[("PATH", "/loom/pty/admitted")],
    );
    let terminal = Terminal::spawn_admitted(&spec, 80, 24).expect("spawn admitted");
    let mut output = Vec::new();
    loop {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            Some(TerminalEvent::Exit { exit_code: 0 }) => break,
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    let output = String::from_utf8_lossy(&output);
    assert!(output.contains("PATH=/loom/pty/admitted"), "{output}");
    assert!(output.contains("TERM=xterm-256color"), "{output}");
}

#[cfg(unix)]
#[tokio::test]
async fn admitted_spec_refuses_a_changed_application_identity() {
    let directory = std::env::temp_dir().join(format!("loom-pty-identity-{}", unique_suffix()));
    std::fs::create_dir(&directory).expect("create identity fixture");
    let copy = directory.join("shell-copy");
    std::fs::copy("/bin/sh", &copy).expect("copy shell");
    let spec = ProcessSpec::new(
        copy.clone(),
        vec!["-c".into(), "exit 0".into()],
        std::env::current_dir().expect("test cwd"),
        std::collections::BTreeMap::new(),
        StdinPolicy::Piped,
    )
    .expect("admitted spec");
    // Change the image after admission: the PTY path must fail closed instead of
    // spawning bytes nobody admitted.
    std::fs::write(&copy, b"replaced after admission\n").expect("change copy");
    assert!(matches!(
        Terminal::spawn_admitted(&spec, 80, 24),
        Err(TerminalError::Backend {
            operation: "verify application identity",
            ..
        })
    ));
    std::fs::remove_dir_all(&directory).expect("remove identity fixture");
}

#[cfg(unix)]
#[tokio::test]
async fn admitted_spec_refuses_a_non_piped_stdin_policy() {
    let spec = ProcessSpec::new(
        PathBuf::from("/bin/sh"),
        vec!["-c".into(), "exit 0".into()],
        std::env::current_dir().expect("test cwd"),
        std::collections::BTreeMap::new(),
        StdinPolicy::Null,
    )
    .expect("admitted spec");
    assert!(matches!(
        Terminal::spawn_admitted(&spec, 80, 24),
        Err(TerminalError::Backend {
            operation: "admit",
            ..
        })
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn admitted_env_does_not_include_ambient_secrets() {
    // `export -p` is a POSIX builtin, so the child needs no PATH to list exactly
    // the variables it received. Any ambient variable that survived
    // `env_clear` (HOME, USER, CARGO_*, or a CI secret) fails this test, which is
    // what "the admitted environment and nothing else" has to mean in practice.
    let spec = admitted_spec(
        "export -p",
        &[("PATH", "/loom/pty/admitted"), ("LOOM_PTY_ADMITTED", "1")],
    );
    let terminal = Terminal::spawn_admitted(&spec, 80, 24).expect("spawn admitted");
    let mut output = Vec::new();
    loop {
        match next(&terminal).await {
            Some(TerminalEvent::Data(data)) => output.extend(data),
            Some(TerminalEvent::Exit { exit_code: 0 }) => break,
            event => panic!("unexpected terminal event: {event:?}"),
        }
    }
    let output = String::from_utf8_lossy(&output);
    // Names the PTY itself sets (portable-pty also fills SHELL from the OS
    // passwd entry when unset), plus the few an interactive shell exports
    // about itself. Anything else means an inherited variable leaked.
    let allowed = [
        "PATH",
        "TERM",
        "COLORTERM",
        "LOOM_PTY_ADMITTED",
        "PWD",
        "OLDPWD",
        "SHLVL",
        "SHELL",
        "ENV",
        "_",
        "IFS",
    ];
    let mut seen = Vec::new();
    for line in output.lines() {
        // dash prints `export NAME=value`, bash prints `declare -x NAME=value`
        // (and `declare -rx ..` for a read-only exported variable).
        let rest = match line.strip_prefix("export ") {
            Some(rest) => rest,
            None => match line.strip_prefix("declare -") {
                Some(flags) => match flags.split_once(' ') {
                    Some((_, rest)) => rest,
                    None => continue,
                },
                None => continue,
            },
        };
        let name = rest.split('=').next().unwrap_or("").trim();
        assert!(
            allowed.contains(&name),
            "ambient variable reached the admitted PTY child: {name}\n{output}"
        );
        seen.push(name.to_owned());
    }
    // Guard against a vacuous pass if the shell did not print `export -p`.
    assert!(seen.iter().any(|name| name == "PATH"), "{output}");
    assert!(seen.iter().any(|name| name == "TERM"), "{output}");
}

#[cfg(unix)]
#[tokio::test]
async fn request_close_reaps_the_owned_child_without_blocking() {
    let terminal = Terminal::spawn_command(
        config(),
        command("trap '' HUP; while :; do printf '0123456789012345678901234567890123456789'; done"),
    )
    .await
    .expect("spawn");
    let process_id = terminal.process_id().expect("pid");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let started = std::time::Instant::now();
    terminal.request_close().expect("request close");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "request_close must not wait for the child"
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if matches!(terminal.try_exit(), Ok(Some(_))) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("request_close must reap the owned child");
    // Reaped, not merely signalled: the number is free again.
    assert_eq!(
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(i32::try_from(process_id).expect("pid fits")),
            None
        ),
        Err(nix::errno::Errno::ESRCH),
    );
    assert!(matches!(
        terminal.write(b"hello".to_vec()).await,
        Err(TerminalError::Closed)
    ));
    while next(&terminal).await.is_some() {}
    terminal.request_close().expect("request close twice");
    terminal.close().await.expect("close after request_close");
}

#[cfg(unix)]
#[tokio::test]
async fn request_close_then_close_is_idempotent() {
    let terminal = Terminal::spawn_command(config(), command("trap '' HUP; sleep 30"))
        .await
        .expect("spawn");
    // The request thread and `close` can reach `Handles::close` concurrently.
    // The reaper must stay idempotent: second entry observes the published exit
    // result, takes no descriptor and returns the same outcome.
    terminal.request_close().expect("request close");
    let closed = tokio::time::timeout(Duration::from_secs(10), terminal.close())
        .await
        .expect("close timeout");
    closed.expect("close after request_close");
    assert!(terminal.handles.has_exited());
    while next(&terminal).await.is_some() {}
    terminal.close().await.expect("close twice");
    terminal.request_close().expect("request close after close");
}
