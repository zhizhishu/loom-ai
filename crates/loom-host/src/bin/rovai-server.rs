use std::io::Write;

fn main() -> std::process::ExitCode {
    let run = if std::env::args().nth(1).as_deref() == Some("tenant-core") {
        loom_host::run_host
    } else {
        loom_host::run_server
    };
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(std::io::stderr().lock(), "Rovai Server failed: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
