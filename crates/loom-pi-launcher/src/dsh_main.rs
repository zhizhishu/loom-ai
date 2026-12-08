//! LOOM embedded DeepSeek Harness (DSH) launcher.
//!
//! A thin, fixed-path bridge from the packaged DSH runtime root to the pinned
//! official DSH CLI entry. It is a native launcher compatible with strict
//! native process entrypoints that do not accept shell or JavaScript wrappers.
//!
//! Hard boundaries (by construction, not by configuration):
//! - The executable and script paths are compile-time constants relative to the
//!   launcher's own canonical root. No argument, environment variable, or
//!   configuration key can redirect them.
//! - CLI arguments are forwarded unchanged; stdio, environment, and the working
//!   directory are inherited. Nothing is written into the package, and no Pi
//!   agent-directory or other Pi-specific configuration policy is imposed here.
//! - Every relative path component is checked for symbolic links before the
//!   next component is appended; non-file targets and traversal are refused.
//!
//! Integrity is not established here. The launcher only proves that its two
//! fixed targets are regular, non-symlink files inside its own canonical root.
//! Deployment integrity therefore depends on a full
//! `dsh-runtime-bundle.json` verification and on a protected installation tree
//! (including every ancestor of the bundle root) that non-root users such as
//! `loom-b1` cannot modify. This is neither a lock nor a sandbox guarantee: a
//! writable bundle or writable ancestor defeats it.
//!
//! Unix replaces the launcher process with Node (`exec`). Windows spawns Node,
//! waits for it, and propagates its full exit code without redirecting stdio.

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

const NODE_RELATIVE: &str = if cfg!(windows) {
    "node/node.exe"
} else {
    "node/node"
};
const ENTRY_RELATIVE: &str = "node_modules/@deepseek-ai/dsh/lib/bin.js";

const EXIT_BUNDLE: u8 = 3;

fn main() -> std::process::ExitCode {
    let arguments: Vec<OsString> = env::args_os().skip(1).collect();
    run(arguments)
}

fn run(arguments: Vec<OsString>) -> std::process::ExitCode {
    let executable = match env::current_exe() {
        Ok(executable) => executable,
        Err(error) => {
            return fail(
                EXIT_BUNDLE,
                &format!("cannot resolve launcher path: {error}"),
            );
        }
    };
    let root = match executable.canonicalize() {
        Ok(executable) => match executable.parent().map(Path::to_path_buf) {
            Some(parent) => match parent.canonicalize() {
                Ok(root) => root,
                Err(error) => {
                    return fail(
                        EXIT_BUNDLE,
                        &format!("cannot resolve package root: {error}"),
                    );
                }
            },
            None => return fail(EXIT_BUNDLE, "launcher has no parent directory"),
        },
        Err(error) => {
            return fail(
                EXIT_BUNDLE,
                &format!("cannot resolve launcher path: {error}"),
            );
        }
    };
    let node = match resolve_inside(&root, NODE_RELATIVE) {
        Ok(path) => path,
        Err(message) => return fail(EXIT_BUNDLE, &message),
    };
    let entry = match resolve_inside(&root, ENTRY_RELATIVE) {
        Ok(path) => path,
        Err(message) => return fail(EXIT_BUNDLE, &message),
    };

    let mut command = Command::new(&node);
    command.arg(node_script_argument(&entry)).args(&arguments);
    launch(command)
}

/// Resolve one fixed relative path inside the canonical package root.
///
/// The whole spelling is checked for traversal before any filesystem access,
/// then every component is inspected with `symlink_metadata` before the next
/// one is appended. An intermediate symlink is refused even when its canonical
/// target would remain inside the root. The final target must be a regular file
/// whose canonical form stays inside the root.
fn resolve_inside(root: &Path, relative: &str) -> Result<PathBuf, String> {
    if relative.split('/').any(|component| {
        matches!(component, "" | "." | "..") || component.contains('\\') || component.contains(':')
    }) {
        return Err(format!("packaged DSH path is unsafe: {relative}"));
    }
    let mut candidate = root.to_path_buf();
    let mut last_metadata = None;
    for component in relative.split('/') {
        candidate.push(component);
        let metadata = std::fs::symlink_metadata(&candidate)
            .map_err(|error| format!("packaged DSH path is missing ({relative}): {error}"))?;
        if metadata.file_type().is_symlink() {
            return Err(format!(
                "packaged DSH path must not be a symbolic link: {relative}"
            ));
        }
        last_metadata = Some(metadata);
    }
    let Some(metadata) = last_metadata else {
        return Err(format!("packaged DSH path is unsafe: {relative}"));
    };
    if !metadata.is_file() {
        return Err(format!(
            "packaged DSH path is not a regular file: {relative}"
        ));
    }
    let canonical = candidate
        .canonicalize()
        .map_err(|error| format!("packaged DSH path is unresolvable ({relative}): {error}"))?;
    if !canonical.starts_with(root) {
        return Err(format!("packaged DSH path escapes its root: {relative}"));
    }
    Ok(canonical)
}

/// Node's Windows main-module loader rejects the Win32 verbatim prefix even
/// though Rust canonicalization returns it. Only translate spelling AFTER the
/// canonical inside-root checks; never change containment or accept device paths.
fn node_script_argument(path: &Path) -> OsString {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let units: Vec<u16> = path.as_os_str().encode_wide().collect();
        let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
        let unc: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
        if units.starts_with(&unc) {
            let mut normal: Vec<u16> = r"\\".encode_utf16().collect();
            normal.extend_from_slice(&units[unc.len()..]);
            return OsString::from_wide(&normal);
        }
        if units.starts_with(&prefix) && units.get(5) == Some(&(b':' as u16)) {
            return OsString::from_wide(&units[prefix.len()..]);
        }
    }
    path.as_os_str().to_owned()
}

fn fail(code: u8, message: &str) -> std::process::ExitCode {
    eprintln!("loom-dsh-launcher: {message}");
    std::process::ExitCode::from(code)
}

#[cfg(unix)]
fn launch(mut command: Command) -> std::process::ExitCode {
    use std::os::unix::process::CommandExt;

    // `exec` failure is the only way this returns.
    let error = command.exec();
    fail(
        EXIT_BUNDLE,
        &format!("cannot start packaged DSH Node runtime: {error}"),
    )
}

#[cfg(windows)]
fn launch(mut command: Command) -> std::process::ExitCode {
    // Wait for the child and propagate its full exit code.
    match command.status() {
        Ok(status) => match status.code() {
            // Preserve the full Windows exit code instead of narrowing it to u8.
            Some(code) => std::process::exit(code),
            None => std::process::ExitCode::from(1),
        },
        Err(error) => fail(
            EXIT_BUNDLE,
            &format!("cannot start packaged DSH Node runtime: {error}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    struct TempRoot {
        path: PathBuf,
    }

    impl TempRoot {
        fn new(name: &str) -> Self {
            let unique = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!(
                "loom-dsh-launcher-{}-{unique}-{name}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn canonical(&self) -> PathBuf {
            self.path.canonicalize().unwrap()
        }

        fn write(&self, relative: &str, contents: &str) -> PathBuf {
            let path = self.path.join(relative);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&path, contents).unwrap();
            path
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn resolves_the_fixed_node_and_entry_inside_the_root() {
        let tree = TempRoot::new("valid");
        tree.write(NODE_RELATIVE, "node");
        tree.write(ENTRY_RELATIVE, "// dsh entry\n");
        let root = tree.canonical();
        let node = resolve_inside(&root, NODE_RELATIVE).unwrap();
        let entry = resolve_inside(&root, ENTRY_RELATIVE).unwrap();
        assert_eq!(node, root.join(NODE_RELATIVE).canonicalize().unwrap());
        assert_eq!(entry, root.join(ENTRY_RELATIVE).canonicalize().unwrap());
        assert!(node.starts_with(&root));
        assert!(entry.starts_with(&root));
    }

    #[test]
    fn refuses_missing_fixed_targets() {
        let tree = TempRoot::new("missing");
        let root = tree.canonical();
        let error = resolve_inside(&root, NODE_RELATIVE).unwrap_err();
        assert!(error.contains("missing"), "{error}");
    }

    #[test]
    fn refuses_non_file_fixed_targets() {
        let tree = TempRoot::new("directory");
        std::fs::create_dir_all(tree.path.join(ENTRY_RELATIVE)).unwrap();
        let root = tree.canonical();
        let error = resolve_inside(&root, ENTRY_RELATIVE).unwrap_err();
        assert!(error.contains("not a regular file"), "{error}");
    }

    #[test]
    fn refuses_traversal_and_non_portable_components() {
        let tree = TempRoot::new("traversal");
        let root = tree.canonical();
        for relative in [
            "",
            ".",
            "..",
            "node/..",
            "node//node",
            "/etc/passwd",
            r"node\node",
            r"C:\app\node",
            "node:node",
        ] {
            let error = resolve_inside(&root, relative).unwrap_err();
            assert!(error.contains("unsafe"), "{relative}: {error}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_intermediate_and_final_components() {
        use std::os::unix::fs::symlink;

        let outside = TempRoot::new("outside");
        let outside_file = outside.write("node", "outside node");
        let intermediate = TempRoot::new("intermediate-link");
        symlink(&outside_file, intermediate.path.join("node")).unwrap();
        let root = intermediate.canonical();
        let error = resolve_inside(&root, NODE_RELATIVE).unwrap_err();
        assert!(error.contains("symbolic link"), "{error}");

        let middle = TempRoot::new("middle-link");
        middle.write(ENTRY_RELATIVE, "real entry");
        std::fs::remove_dir_all(middle.path.join("node_modules/@deepseek-ai")).unwrap();
        symlink(&outside.path, middle.path.join("node_modules/@deepseek-ai")).unwrap();
        let root = middle.canonical();
        let error = resolve_inside(&root, ENTRY_RELATIVE).unwrap_err();
        assert!(error.contains("symbolic link"), "{error}");

        let final_link = TempRoot::new("final-link");
        final_link.write("node/node", "real node");
        std::fs::remove_file(final_link.path.join("node/node")).unwrap();
        symlink(&outside_file, final_link.path.join("node/node")).unwrap();
        let root = final_link.canonical();
        let error = resolve_inside(&root, NODE_RELATIVE).unwrap_err();
        assert!(error.contains("symbolic link"), "{error}");
    }

    #[cfg(windows)]
    #[test]
    fn node_argv_removes_only_known_verbatim_forms() {
        assert_eq!(
            node_script_argument(Path::new(r"\\?\C:\app\dsh\bin.js")),
            OsString::from(r"C:\app\dsh\bin.js")
        );
        assert_eq!(
            node_script_argument(Path::new(r"\\?\UNC\host\share\bin.js")),
            OsString::from(r"\\host\share\bin.js")
        );
        assert_eq!(
            node_script_argument(Path::new(r"C:\app\bin.js")),
            OsString::from(r"C:\app\bin.js")
        );
        assert_eq!(
            node_script_argument(Path::new(r"\\.\device")),
            OsString::from(r"\\.\device")
        );
    }
}
