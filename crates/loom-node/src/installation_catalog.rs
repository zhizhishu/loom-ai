//! Persistent installation facts for a node's own CLI catalog.
//! Generations change only with the admitted native path or executable identity.
//! Socket reconnects never invent an installation generation.
use loom_protocol::CliReport;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

const MAX_LEDGER_BYTES: usize = 1024 * 1024;
const MAX_INSTALLATIONS: usize = 64;
const MAX_GENERATION: u64 = (1_u64 << 53) - 1;
/// The only admitted `@agentclientprotocol/sdk` ESM entry layouts. sdk 1.x
/// declares `"main": "dist/acp.js"`; earlier builds shipped `dist/esm/acp.js`.
/// Both stay package-relative: `main`, NODE_PATH and the workspace never widen this.
const SDK_ACP_ENTRIES: [&str; 2] = ["dist/acp.js", "dist/esm/acp.js"];
type CatalogResult<T> = Result<T, &'static str>;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Installation {
    source_path: String,
    native_path: String,
    identity: String,
    generation: u64,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ledger {
    version: u32,
    installations: BTreeMap<String, Installation>,
}
#[cfg(windows)]
fn node_installation(
    path: &Path,
    adapter: &str,
) -> Option<loom_runtime_entrypoint::ResolvedNodeCmdShim> {
    loom_runtime_entrypoint::inspect_node_cmd_shim(path, adapter)
}

#[derive(Debug)]
pub(crate) struct DshNativeModules {
    pub(crate) root: PathBuf,
    pub(crate) official: PathBuf,
    pub(crate) sdk: PathBuf,
}

impl DshNativeModules {
    pub(crate) fn validate(&self) -> CatalogResult<()> {
        if admitted_dsh_module(&self.root, &self.official, "@deepseek-ai/dsh-acp")? != self.official
            || admitted_dsh_module(&self.root, &self.sdk, "@agentclientprotocol/sdk")? != self.sdk
        {
            return Err("dsh_native_module_path");
        }
        Ok(())
    }
}

#[derive(Debug)]
pub(crate) struct AdmittedInstallation {
    pub(crate) program: PathBuf,
    #[cfg(windows)]
    script: Option<loom_runtime_entrypoint::ResolvedNodeCmdShim>,
}
impl AdmittedInstallation {
    /// Only modules placed under the admitted DSH package/installation tree.
    /// Never resolve from the selected workspace, A config, or ambient NODE_PATH.
    pub(crate) fn dsh_modules(&self) -> CatalogResult<DshNativeModules> {
        #[cfg(windows)]
        let script = self
            .script
            .as_ref()
            .map(|entry| entry.script.as_path())
            .unwrap_or(self.program.as_path());
        #[cfg(not(windows))]
        let script = self.program.as_path();
        // npm entry: <package>/lib/bin.js; packaged launcher: <bundle>/dsh.
        // Never widen a standalone launcher's trust root to its grandparent.
        let (root, anchor) = if script.ends_with(Path::new("lib/bin.js")) {
            let package = script
                .parent()
                .and_then(Path::parent)
                .ok_or("dsh_native_modules_unavailable")?;
            let manifest: serde_json::Value = serde_json::from_slice(
                &fs::read(package.join("package.json"))
                    .map_err(|_| "dsh_native_modules_unavailable")?,
            )
            .map_err(|_| "dsh_native_modules_unavailable")?;
            if manifest["name"] != "@deepseek-ai/dsh" {
                return Err("dsh_native_modules_unavailable");
            }
            // <anchor>/node_modules/@deepseek-ai/dsh: dependencies may be
            // hoisted siblings, but resolution never climbs past this anchor.
            let modules = package
                .parent()
                .and_then(Path::parent)
                .ok_or("dsh_native_modules_unavailable")?;
            if modules.file_name().and_then(|name| name.to_str()) != Some("node_modules") {
                return Err("dsh_native_modules_unavailable");
            }
            (
                package,
                modules.parent().ok_or("dsh_native_modules_unavailable")?,
            )
        } else {
            let root = self
                .program
                .parent()
                .ok_or("dsh_native_modules_unavailable")?;
            (root, root)
        };
        let anchor = anchor
            .canonicalize()
            .map_err(|_| "dsh_native_modules_unavailable")?;
        for root in [root.to_path_buf(), anchor.clone()] {
            let root = root
                .canonicalize()
                .map_err(|_| "dsh_native_modules_unavailable")?;
            for modules in [root.join("node_modules"), root.clone()] {
                let official = modules.join("@deepseek-ai/dsh-acp/lib/index.js");
                let sdk = SDK_ACP_ENTRIES
                    .into_iter()
                    .map(|entry| modules.join("@agentclientprotocol/sdk").join(entry))
                    .find(|candidate| candidate.is_file());
                if !official.is_file() {
                    continue;
                }
                let Some(sdk) = sdk else {
                    continue;
                };
                let official = admitted_dsh_module(&anchor, &official, "@deepseek-ai/dsh-acp")?;
                let sdk = admitted_dsh_module(&anchor, &sdk, "@agentclientprotocol/sdk")?;
                return Ok(DshNativeModules {
                    root: anchor,
                    official,
                    sdk,
                });
            }
        }
        Err("dsh_native_modules_unavailable")
    }

    pub(crate) fn process_spec(
        self,
        args: Vec<std::ffi::OsString>,
        cwd: PathBuf,
        environment: BTreeMap<std::ffi::OsString, std::ffi::OsString>,
    ) -> CatalogResult<loom_process_boundary::ProcessSpec> {
        use loom_process_boundary::{ProcessSpec, StdinPolicy};
        #[cfg(windows)]
        if let Some(script) = self.script {
            return ProcessSpec::new_node_script(
                self.program,
                script.script,
                script.package_json,
                script.shim,
                args,
                cwd,
                environment,
                StdinPolicy::Piped,
            )
            .map_err(|_| "pipe_process_spec");
        }
        ProcessSpec::new(self.program, args, cwd, environment, StdinPolicy::Piped)
            .map_err(|_| "pipe_process_spec")
    }
}

fn admitted_dsh_module(root: &Path, path: &Path, package: &str) -> CatalogResult<PathBuf> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "dsh_native_module_path")?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err("dsh_native_module_path");
        }
        current.push(component);
        let metadata = fs::symlink_metadata(&current).map_err(|_| "dsh_native_module_path")?;
        if metadata.file_type().is_symlink() {
            return Err("dsh_native_module_path");
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err("dsh_native_module_path");
            }
        }
    }
    let canonical = path.canonicalize().map_err(|_| "dsh_native_module_path")?;
    if !canonical.starts_with(root) {
        return Err("dsh_native_module_path");
    }
    let mut package_root = canonical.parent();
    while let Some(directory) = package_root {
        if !directory.starts_with(root) {
            break;
        }
        let manifest = directory.join("package.json");
        if manifest.is_file() {
            let metadata =
                fs::symlink_metadata(&manifest).map_err(|_| "dsh_native_module_package")?;
            if metadata.file_type().is_symlink() || metadata.len() > 64 * 1024 {
                return Err("dsh_native_module_package");
            }
            let value: serde_json::Value = serde_json::from_slice(
                &fs::read(&manifest).map_err(|_| "dsh_native_module_package")?,
            )
            .map_err(|_| "dsh_native_module_package")?;
            match value.get("name") {
                Some(name) if name.as_str() == Some(package) => return Ok(canonical),
                // A named inner package is a boundary this walk never crosses; only a
                // name-less marker such as {"type":"module"} keeps climbing.
                Some(_) => return Err("dsh_native_module_package"),
                None => {}
            }
        }
        package_root = directory.parent();
    }
    Err("dsh_native_module_package")
}

pub(crate) struct Candidate {
    pub(crate) report: CliReport,
    pub(crate) source_path: PathBuf,
}
pub(crate) struct InstallationCatalog {
    journal_path: PathBuf,
    ledger: Ledger,
    _lease: File,
}
impl std::fmt::Debug for InstallationCatalog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InstallationCatalog")
            .field("installation_count", &self.ledger.installations.len())
            .finish_non_exhaustive()
    }
}
impl InstallationCatalog {
    pub(crate) fn open(data_dir: &Path) -> CatalogResult<Self> {
        let root = private_directory(&data_dir.join("installation-catalog"))?;
        let lease = open_lease(&root.join("catalog.lock"))?;
        lease.try_lock().map_err(|_| "pipe_catalog_in_use")?;
        let journal_path = root.join("installations.json");
        let ledger = if journal_path.exists() {
            read_ledger(&journal_path)?
        } else {
            let empty = Ledger {
                version: 1,
                installations: BTreeMap::new(),
            };
            persist(&journal_path, &empty)?;
            empty
        };
        Ok(Self {
            journal_path,
            ledger,
            _lease: lease,
        })
    }

    pub(crate) fn publish(&mut self, candidates: Vec<Candidate>) -> CatalogResult<Vec<CliReport>> {
        if candidates.len() > MAX_INSTALLATIONS {
            return Err("pipe_catalog_limit");
        }
        let mut next = self.ledger.clone();
        let mut reports = Vec::with_capacity(candidates.len());
        let mut seen = std::collections::BTreeSet::new();
        for candidate in candidates {
            let mut report = candidate.report;
            report.installation_identity = None;
            report.installation_generation = None;
            if !loom_protocol::process_pipe::valid_id(&report.adapter_kind)
                || !seen.insert(report.adapter_kind.clone())
            {
                return Err("pipe_catalog_invalid");
            }
            #[cfg(windows)]
            let script = node_installation(&candidate.source_path, &report.adapter_kind);
            #[cfg(windows)]
            let resolved = script
                .as_ref()
                .map(|entry| entry.interpreter.clone())
                .or_else(|| {
                    resolve_native_entrypoint(&candidate.source_path, &report.adapter_kind)
                });
            #[cfg(not(windows))]
            let resolved = resolve_native_entrypoint(&candidate.source_path, &report.adapter_kind);
            let Some(native) = resolved else {
                report.path_present = false;
                report.version = None;
                reports.push(report);
                continue;
            };
            #[cfg(windows)]
            let inspected = match &script {
                Some(entry) => {
                    // Discovery must not report node --version as Pi/DSH's version.
                    report.version = None;
                    loom_process_boundary::inspect_node_script_identity(
                        &native,
                        &entry.script,
                        &entry.package_json,
                        &entry.shim,
                    )
                }
                None => loom_process_boundary::inspect_application_identity(&native),
            };
            #[cfg(not(windows))]
            let inspected = loom_process_boundary::inspect_application_identity(&native);
            let identity = match inspected {
                Ok(identity) if valid_identity(&identity) => identity,
                _ => {
                    report.path_present = false;
                    report.version = None;
                    reports.push(report);
                    continue;
                }
            };
            let generation = match next.installations.get(&report.adapter_kind) {
                Some(previous)
                    if previous.identity == identity
                        && previous.native_path == native.to_string_lossy() =>
                {
                    previous.generation
                }
                Some(previous) => previous
                    .generation
                    .checked_add(1)
                    .filter(|value| *value <= MAX_GENERATION)
                    .ok_or("pipe_catalog_generation")?,
                None => 1,
            };
            let source = candidate
                .source_path
                .canonicalize()
                .map_err(|_| "pipe_catalog_source")?;
            let installation = Installation {
                source_path: source.to_string_lossy().into_owned(),
                native_path: native.to_string_lossy().into_owned(),
                identity: identity.clone(),
                generation,
            };
            if installation.source_path.len() > 32768 || installation.native_path.len() > 32768 {
                return Err("pipe_catalog_path");
            }
            report.path = installation.native_path.clone();
            report.path_present = true;
            report.installation_identity = Some(identity);
            report.installation_generation = Some(generation);
            next.installations
                .insert(report.adapter_kind.clone(), installation);
            reports.push(report);
        }
        if next.installations.len() > MAX_INSTALLATIONS {
            return Err("pipe_catalog_limit");
        }
        if next != self.ledger {
            persist(&self.journal_path, &next)?;
            self.ledger = next;
        }
        Ok(reports)
    }

    /// Re-check source wrapper layout and the exact native image on every Open.
    /// ProcessSpec then captures that same identity and checks it again at spawn.
    pub(crate) fn admit(
        &self,
        adapter_kind: &str,
        program: &str,
        identity: &str,
        generation: u64,
    ) -> CatalogResult<AdmittedInstallation> {
        let entry = self
            .ledger
            .installations
            .get(adapter_kind)
            .ok_or("pipe_cli_unreported")?;
        if !valid_identity(identity) || identity != entry.identity || generation != entry.generation
        {
            return Err("pipe_installation_changed");
        }
        #[cfg(windows)]
        let script = node_installation(Path::new(&entry.source_path), adapter_kind);
        #[cfg(windows)]
        let resolved = script
            .as_ref()
            .map(|entry| entry.interpreter.clone())
            .or_else(|| resolve_native_entrypoint(Path::new(&entry.source_path), adapter_kind));
        #[cfg(not(windows))]
        let resolved = resolve_native_entrypoint(Path::new(&entry.source_path), adapter_kind);
        let native = resolved.ok_or("pipe_entrypoint_changed")?;
        let expected = Path::new(&entry.native_path)
            .canonicalize()
            .map_err(|_| "pipe_installation_changed")?;
        let requested = Path::new(program)
            .canonicalize()
            .map_err(|_| "pipe_installation_changed")?;
        if native != expected || requested != expected {
            return Err("pipe_installation_changed");
        }
        #[cfg(windows)]
        let inspected = match &script {
            Some(entry) => loom_process_boundary::inspect_node_script_identity(
                &native,
                &entry.script,
                &entry.package_json,
                &entry.shim,
            ),
            None => loom_process_boundary::inspect_application_identity(&native),
        };
        #[cfg(not(windows))]
        let inspected = loom_process_boundary::inspect_application_identity(&native);
        let current = inspected.map_err(|_| "pipe_installation_changed")?;
        if current != identity {
            return Err("pipe_installation_changed");
        }
        Ok(AdmittedInstallation {
            program: native,
            #[cfg(windows)]
            script,
        })
    }
}

/// An unknown Windows batch file is metadata only; it is never executed to probe
/// a version or to launch an R1 process. Native Codex/Claude resolution stays
/// separate from the catalog's identity-bound Pi/DSH interpreter+script path.
pub(crate) fn resolve_native_entrypoint(path: &Path, adapter_kind: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if path
            .extension()
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case("exe"))
        {
            return path.is_file().then(|| path.canonicalize().ok()).flatten();
        }
        if path
            .extension()
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case("cmd"))
        {
            return match adapter_kind {
                "codex-cli" => loom_runtime_entrypoint::inspect_codex_cmd_shim(path)
                    .map(|resolved| resolved.executable),
                "claude-code" | "claude-code-cli" => {
                    loom_runtime_entrypoint::inspect_claude_cmd_shim(path)
                }
                _ => None,
            };
        }
        None
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let executable = |path: &Path| -> Option<PathBuf> {
            let native = path.canonicalize().ok()?;
            let metadata = native.metadata().ok()?;
            (metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).then_some(native)
        };
        if adapter_kind == "codex-cli" {
            // The official npm install is a JavaScript wrapper around a vendor native.
            // Only that verified native may run; a recognized candidate that fails
            // admission is never retried as a generic executable.
            return match loom_runtime_entrypoint::inspect_codex_npm_entrypoint(path) {
                loom_runtime_entrypoint::CodexUnixEntrypoint::ResolvedNpmNative(native) => {
                    Some(native)
                }
                loom_runtime_entrypoint::CodexUnixEntrypoint::Rejected => None,
                loom_runtime_entrypoint::CodexUnixEntrypoint::NotNpmWrapper => executable(path),
            };
        }
        executable(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (path, adapter_kind);
        None
    }
}
pub(crate) fn valid_identity(identity: &str) -> bool {
    identity.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}
fn validate_ledger(ledger: &Ledger) -> CatalogResult<()> {
    if ledger.version != 1 || ledger.installations.len() > MAX_INSTALLATIONS {
        return Err("pipe_catalog_invalid");
    }
    for (kind, item) in &ledger.installations {
        if !loom_protocol::process_pipe::valid_id(kind)
            || !valid_identity(&item.identity)
            || !(1..=MAX_GENERATION).contains(&item.generation)
            || [&item.source_path, &item.native_path]
                .into_iter()
                .any(|path| {
                    path.len() > 32768 || !Path::new(path).is_absolute() || path.contains('\0')
                })
        {
            return Err("pipe_catalog_invalid");
        }
    }
    Ok(())
}
fn persist(path: &Path, ledger: &Ledger) -> CatalogResult<()> {
    validate_ledger(ledger)?;
    let bytes = serde_json::to_vec(ledger).map_err(|_| "pipe_catalog_encoding")?;
    if bytes.len() > MAX_LEDGER_BYTES {
        return Err("pipe_catalog_limit");
    }
    loom_private_storage::atomic_write_private_bytes(path, &bytes)
        .map_err(|_| "pipe_catalog_persist")
}
fn read_ledger(path: &Path) -> CatalogResult<Ledger> {
    let file =
        loom_private_storage::open_private_read_file(path).map_err(|_| "pipe_catalog_storage")?;
    let mut bytes = Vec::new();
    file.take(MAX_LEDGER_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "pipe_catalog_storage")?;
    if bytes.len() > MAX_LEDGER_BYTES {
        return Err("pipe_catalog_limit");
    }
    let ledger = serde_json::from_slice(&bytes).map_err(|_| "pipe_catalog_invalid")?;
    validate_ledger(&ledger)?;
    Ok(ledger)
}
fn private_directory(path: &Path) -> CatalogResult<PathBuf> {
    #[cfg(windows)]
    {
        if path.exists() {
            loom_private_storage::admit_private_directory(path).map_err(|_| "pipe_catalog_storage")
        } else {
            loom_private_storage::create_private_directory(path).map_err(|_| "pipe_catalog_storage")
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !path.exists() {
            fs::DirBuilder::new()
                .mode(0o700)
                .create(path)
                .map_err(|_| "pipe_catalog_storage")?;
        }
        let metadata = fs::symlink_metadata(path).map_err(|_| "pipe_catalog_storage")?;
        if !metadata.is_dir()
            || metadata.file_type().is_symlink()
            || metadata.permissions().mode() & 0o077 != 0
        {
            return Err("pipe_catalog_storage");
        }
        path.canonicalize().map_err(|_| "pipe_catalog_storage")
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err("pipe_catalog_storage")
    }
}
fn open_lease(path: &Path) -> CatalogResult<File> {
    #[cfg(windows)]
    {
        loom_private_storage::open_private_read_write_file(path).map_err(|_| "pipe_catalog_storage")
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|_| "pipe_catalog_storage")
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err("pipe_catalog_storage")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn candidate(path: &Path) -> Candidate {
        Candidate {
            source_path: path.to_path_buf(),
            report: CliReport {
                adapter_kind: "codex-cli".into(),
                path: path.to_string_lossy().into_owned(),
                version: None,
                path_present: true,
                installation_identity: None,
                installation_generation: None,
            },
        }
    }
    #[test]
    fn dsh_modules_resolve_only_under_admitted_installation_with_package_identity() {
        // Both admitted sdk entry layouts: 1.x declares "main": "dist/acp.js",
        // earlier builds shipped dist/esm/acp.js. Neither is resolved via "main".
        for sdk_entry in ["dist/acp.js", "dist/esm/acp.js"] {
            let root =
                std::env::temp_dir().join(format!("loom-dsh-modules-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let launcher = root.join("dsh");
            fs::write(&launcher, b"launcher").unwrap();
            for (name, entry) in [
                ("@deepseek-ai/dsh-acp", "lib/index.js"),
                ("@agentclientprotocol/sdk", sdk_entry),
            ] {
                let package = root.join("node_modules").join(name);
                let file = package.join(entry);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(&file, b"// module fixture").unwrap();
                fs::write(
                    package.join("package.json"),
                    serde_json::json!({"name":name,"version":"1.0.0"}).to_string(),
                )
                .unwrap();
            }
            let installation = AdmittedInstallation {
                program: launcher,
                #[cfg(windows)]
                script: None,
            };
            let modules = installation.dsh_modules().unwrap();
            assert!(modules.official.starts_with(&root));
            assert!(modules.sdk.starts_with(&root));
            assert!(
                modules
                    .sdk
                    .ends_with(Path::new("node_modules/@agentclientprotocol/sdk").join(sdk_entry))
            );
            // Actual packaged/npm layout: CLI under node_modules/@deepseek-ai/dsh,
            // with ACP and SDK hoisted beside it, not nested below that package.
            let package = root.join("node_modules/@deepseek-ai/dsh");
            let script = package.join("lib/bin.js");
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(&script, b"// dsh CLI").unwrap();
            fs::write(
                package.join("package.json"),
                b"{\"name\":\"@deepseek-ai/dsh\"}",
            )
            .unwrap();
            #[cfg(windows)]
            let npm_script = Some(loom_runtime_entrypoint::ResolvedNodeCmdShim {
                interpreter: root.join("node.exe"),
                script: script.clone(),
                package_json: package.join("package.json"),
                shim: root.join("dsh.cmd"),
                package_manager: loom_runtime_entrypoint::PackageManagerShimKind::Npm,
            });
            let npm = AdmittedInstallation {
                program: script,
                #[cfg(windows)]
                script: npm_script,
            };
            let hoisted = npm.dsh_modules().unwrap();
            assert_eq!(hoisted.official, modules.official);
            assert_eq!(hoisted.sdk, modules.sdk);
            assert_eq!(hoisted.root, root);
            // A name-less marker below the sdk package is not a package boundary:
            // the walk still reaches node_modules/@agentclientprotocol/sdk.
            let nested = root.join("node_modules/@agentclientprotocol/sdk/dist");
            fs::write(nested.join("package.json"), b"{\"type\":\"module\"}").unwrap();
            assert_eq!(installation.dsh_modules().unwrap().sdk, modules.sdk);
            // An explicitly named inner package is never crossed, even though the
            // sdk package root above it would match.
            fs::write(
                nested.join("package.json"),
                b"{\"name\":\"sdk-dist-inner\"}",
            )
            .unwrap();
            assert_eq!(
                installation.dsh_modules().unwrap_err(),
                "dsh_native_module_package"
            );
            fs::remove_file(nested.join("package.json")).unwrap();
            fs::write(
                root.join("node_modules/@deepseek-ai/dsh-acp/package.json"),
                b"{\"name\":\"unofficial\"}",
            )
            .unwrap();
            assert!(installation.dsh_modules().is_err());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn node_script_catalog_generation_and_spec_bind_script_not_only_interpreter() {
        for (adapter, command, package, entry) in [
            ("pi", "pi", "@earendil-works/pi-coding-agent", "dist/cli.js"),
            ("deepseek-harness", "dsh", "@deepseek-ai/dsh", "lib/bin.js"),
        ] {
            let root = std::env::temp_dir()
                .join(format!("loom-node-script-catalog-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let package_root = root.join("node_modules").join(package);
            let script = package_root.join(entry);
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(&script, b"// original script\n").unwrap();
            fs::write(
                package_root.join("package.json"),
                serde_json::json!({
                    "name":package,"version":"1.0.0","bin":{(command):entry},
                })
                .to_string(),
            )
            .unwrap();
            fs::copy(std::env::current_exe().unwrap(), root.join("node.exe")).unwrap();
            let shim = root.join(format!("{command}.cmd"));
            let target = format!(
                r"%~dp0\node_modules\{}\{}",
                package.replace('/', "\\"),
                entry.replace('/', "\\")
            );
            fs::write(
                &shim,
                format!(
                    concat!(
                        "@SETLOCAL\n@IF EXIST \"%~dp0\\node.exe\" (\n",
                        "  \"%~dp0\\node.exe\"  \"{target}\" %*\n) ELSE (\n",
                        "  @SET PATHEXT=%PATHEXT:;.JS;=;%\n  node  \"{target}\" %*\n)\n"
                    ),
                    target = target
                ),
            )
            .unwrap();
            let make = || {
                let mut candidate = candidate(&shim);
                candidate.report.adapter_kind = adapter.into();
                candidate
            };
            let mut catalog = InstallationCatalog::open(&root).unwrap();
            let first = catalog.publish(vec![make()]).unwrap().remove(0);
            assert!(first.path_present);
            assert_eq!(first.version, None);
            assert_eq!(first.installation_generation, Some(1));
            let admitted = catalog
                .admit(
                    adapter,
                    &first.path,
                    first.installation_identity.as_deref().unwrap(),
                    1,
                )
                .unwrap();
            let spec = admitted
                .process_spec(
                    vec!["--mode".into(), "rpc".into()],
                    root.canonicalize().unwrap(),
                    BTreeMap::new(),
                )
                .unwrap();
            assert_eq!(
                spec.application_identity_digest(),
                first.installation_identity.clone().unwrap()
            );
            assert_eq!(
                spec.arguments()[0].as_os_str(),
                script.canonicalize().unwrap().as_os_str()
            );
            fs::write(&script, b"// changed script\n").unwrap();
            assert!(
                catalog
                    .admit(
                        adapter,
                        &first.path,
                        first.installation_identity.as_deref().unwrap(),
                        1
                    )
                    .is_err()
            );
            let next = catalog.publish(vec![make()]).unwrap().remove(0);
            assert_eq!(next.installation_generation, Some(2));
            assert_ne!(next.installation_identity, first.installation_identity);
            drop(catalog);
            fs::remove_dir_all(root).unwrap();
        }
    }

    /// All four remote runtimes publish and admit native entries on every host
    /// through one catalog: identity + generation bind, and any byte change
    /// refuses the next admission before bumping the generation. Native-launcher
    /// entries only; the Windows npm/pnpm `.cmd` shim path has its own test.
    #[test]
    fn all_four_remote_runtimes_publish_and_admit_native_entries_on_every_host() {
        let root = std::env::temp_dir().join(format!(
            "loom-catalog-four-runtimes-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        let mut catalog = InstallationCatalog::open(&root).unwrap();
        let mut candidates = Vec::new();
        let mut natives = Vec::new();
        for (adapter, command) in [
            ("codex-cli", "codex"),
            ("claude-code-cli", "claude"),
            ("pi", "pi"),
            ("deepseek-harness", "dsh"),
        ] {
            #[cfg(windows)]
            let executable = root.join(format!("{command}.exe"));
            #[cfg(not(windows))]
            let executable = root.join(command);
            fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
            }
            let mut entry = candidate(&executable);
            entry.report.adapter_kind = adapter.into();
            candidates.push(entry);
            natives.push((adapter, executable));
        }
        let published = catalog.publish(candidates).unwrap();
        assert_eq!(published.len(), 4);
        for ((adapter, executable), report) in natives.iter().zip(&published) {
            assert_eq!(report.adapter_kind, *adapter);
            assert!(report.path_present, "{adapter}");
            assert_eq!(report.installation_generation, Some(1), "{adapter}");
            let identity = report.installation_identity.as_deref().unwrap();
            let admitted = catalog
                .admit(adapter, &report.path, identity, 1)
                .unwrap_or_else(|error| panic!("{adapter} must admit: {error}"));
            assert_eq!(admitted.program, fs::canonicalize(executable).unwrap());
            let spec = admitted
                .process_spec(
                    vec!["--mode".into(), "rpc".into()],
                    root.clone(),
                    BTreeMap::new(),
                )
                .unwrap();
            assert_eq!(spec.application_identity_digest(), identity);
        }
        // One changed native image refuses its own admission and bumps only its
        // own generation on the next publish.
        let (adapter, executable) = &natives[2];
        let mut bytes = fs::read(executable).unwrap();
        bytes.push(1); // identity-only fixture; never executed
        fs::write(executable, bytes).unwrap();
        let stale = &published[2];
        assert_eq!(
            catalog
                .admit(
                    adapter,
                    &stale.path,
                    stale.installation_identity.as_deref().unwrap(),
                    1
                )
                .unwrap_err(),
            "pipe_installation_changed"
        );
        let mut republish = candidate(executable);
        republish.report.adapter_kind = (*adapter).into();
        let republished = catalog.publish(vec![republish]).unwrap().remove(0);
        assert_eq!(republished.installation_generation, Some(2));
        assert_ne!(
            republished.installation_identity,
            stale.installation_identity
        );
        // The other three installations keep their frozen identity.
        for index in [0usize, 1, 3] {
            let (adapter, _) = &natives[index];
            let report = &published[index];
            catalog
                .admit(
                    adapter,
                    &report.path,
                    report.installation_identity.as_deref().unwrap(),
                    1,
                )
                .unwrap_or_else(|error| panic!("{adapter} must still admit: {error}"));
        }
        drop(catalog);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn installation_generation_survives_reopen_and_changes_with_native_binding() {
        let root =
            std::env::temp_dir().join(format!("loom-catalog-owner-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let executable = root.join("native.exe");
        fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let mut catalog = InstallationCatalog::open(&root).unwrap();
        assert!(
            InstallationCatalog::open(&root).is_err(),
            "second catalog owner must not reset generation"
        );
        let first = catalog
            .publish(vec![candidate(&executable)])
            .unwrap()
            .remove(0);
        let again = catalog
            .publish(vec![candidate(&executable)])
            .unwrap()
            .remove(0);
        assert_eq!(first.installation_generation, Some(1));
        assert_eq!(first.installation_identity, again.installation_identity);
        assert_eq!(first.installation_generation, again.installation_generation);
        catalog
            .admit(
                "codex-cli",
                &first.path,
                first.installation_identity.as_deref().unwrap(),
                1,
            )
            .unwrap();
        drop(catalog);
        let mut catalog = InstallationCatalog::open(&root).unwrap();
        let reopened = catalog
            .publish(vec![candidate(&executable)])
            .unwrap()
            .remove(0);
        assert_eq!(reopened.installation_generation, Some(1));
        let mut bytes = fs::read(&executable).unwrap();
        bytes.push(1); // identity-only fixture; never executed
        fs::write(&executable, bytes).unwrap();
        assert_eq!(
            catalog
                .admit(
                    "codex-cli",
                    &first.path,
                    first.installation_identity.as_deref().unwrap(),
                    1
                )
                .unwrap_err(),
            "pipe_installation_changed"
        );
        let replaced = catalog
            .publish(vec![candidate(&executable)])
            .unwrap()
            .remove(0);
        assert_eq!(replaced.installation_generation, Some(2));
        assert_ne!(replaced.installation_identity, first.installation_identity);
        let moved = root.join("moved.exe");
        fs::rename(&executable, &moved).unwrap();
        let relocated = catalog.publish(vec![candidate(&moved)]).unwrap().remove(0);
        assert_eq!(relocated.installation_generation, Some(3));
        assert_ne!(relocated.path, replaced.path);
        assert_eq!(
            catalog
                .admit(
                    "codex-cli",
                    &replaced.path,
                    replaced.installation_identity.as_deref().unwrap(),
                    2
                )
                .unwrap_err(),
            "pipe_installation_changed"
        );
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    const UNIX_CODEX_HOST: (&str, &str, &str, &str) =
        ("linux-x64", "linux", "x64", "x86_64-unknown-linux-musl");
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    const UNIX_CODEX_HOST: (&str, &str, &str, &str) = (
        "linux-arm64",
        "linux",
        "arm64",
        "aarch64-unknown-linux-musl",
    );
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    const UNIX_CODEX_HOST: (&str, &str, &str, &str) =
        ("darwin-x64", "darwin", "x64", "x86_64-apple-darwin");
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    const UNIX_CODEX_HOST: (&str, &str, &str, &str) =
        ("darwin-arm64", "darwin", "arm64", "aarch64-apple-darwin");

    /// Unix catalog mapping for the official Codex npm install: the resolved vendor
    /// native is the only admitted program, and a recognized candidate that fails
    /// the official layout is absent instead of falling back to the runnable
    /// JavaScript wrapper that the retired Unix check would have accepted.
    #[cfg(unix)]
    #[cfg(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64")
    ))]
    #[test]
    fn unix_codex_cli_admits_the_npm_native_and_never_falls_back_to_the_wrapper() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let (platform, os, cpu, triple) = UNIX_CODEX_HOST;
        let root =
            std::env::temp_dir().join(format!("loom-unix-codex-npm-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let package = root.join("node_modules/@openai/codex");
        let entrypoint = package.join("bin/codex.js");
        fs::create_dir_all(entrypoint.parent().unwrap()).unwrap();
        // Deliberately executable: the retired Unix check admitted this JavaScript
        // wrapper, so every assertion below proves it is never used as a fallback.
        fs::write(
            &entrypoint,
            b"#!/usr/bin/env node\nconsole.log('wrapper')\n",
        )
        .unwrap();
        fs::set_permissions(&entrypoint, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(
            package.join("package.json"),
            format!(
                concat!(
                    "{{\"name\":\"@openai/codex\",\"version\":\"0.173.0\",",
                    "\"bin\":{{\"codex\":\"bin/codex.js\"}},",
                    "\"optionalDependencies\":{{\"@openai/codex-{}\":",
                    "\"npm:@openai/codex@0.173.0-{}\"}}}}"
                ),
                platform, platform
            ),
        )
        .unwrap();
        let platform_root = package
            .join("node_modules/@openai")
            .join(format!("codex-{platform}"));
        let native = platform_root
            .join("vendor")
            .join(triple)
            .join("bin")
            .join("codex");
        fs::create_dir_all(native.parent().unwrap()).unwrap();
        #[cfg(target_os = "macos")]
        let magic: &[u8] = &[0xcf, 0xfa, 0xed, 0xfe];
        #[cfg(target_os = "linux")]
        let magic: &[u8] = b"\x7fELF";
        let mut bytes = magic.to_vec();
        bytes.extend_from_slice(&[0_u8; 60]);
        fs::write(&native, bytes).unwrap();
        fs::set_permissions(&native, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(
            platform_root.join("package.json"),
            format!(
                concat!(
                    "{{\"name\":\"@openai/codex\",\"version\":\"0.173.0-{}\",",
                    "\"os\":[\"{}\"],\"cpu\":[\"{}\"]}}"
                ),
                platform, os, cpu
            ),
        )
        .unwrap();
        let shim = root.join("bin/codex");
        fs::create_dir_all(shim.parent().unwrap()).unwrap();
        symlink(&entrypoint, &shim).unwrap();
        let expected = native.canonicalize().unwrap();
        // The npm bin shim and the official entry both resolve to the vendor native.
        assert_eq!(
            resolve_native_entrypoint(&shim, "codex-cli"),
            Some(expected.clone())
        );
        assert_eq!(
            resolve_native_entrypoint(&entrypoint, "codex-cli"),
            Some(expected.clone())
        );
        // Every other adapter keeps the historical executable check untouched.
        assert_eq!(
            resolve_native_entrypoint(&entrypoint, "pi"),
            Some(entrypoint.canonicalize().unwrap())
        );
        let mut catalog = InstallationCatalog::open(&root).unwrap();
        let published = catalog.publish(vec![candidate(&shim)]).unwrap().remove(0);
        assert!(published.path_present);
        assert_eq!(published.path, expected.to_string_lossy().as_ref());
        assert_eq!(published.installation_generation, Some(1));
        // The launch gate re-resolves the advertised native for the same adapter, so
        // discovery's round-trip must return exactly that native.
        assert_eq!(
            crate::discover::resolve_executable(
                std::slice::from_ref(&published),
                "codex-cli",
                &published.path
            ),
            Some(expected.clone())
        );
        let identity = published.installation_identity.clone().unwrap();
        let admitted = catalog
            .admit("codex-cli", &published.path, &identity, 1)
            .unwrap();
        let spec = admitted
            .process_spec(vec!["--version".into()], root.clone(), BTreeMap::new())
            .unwrap();
        assert_eq!(spec.application_identity_digest(), identity);
        // A platform manifest that no longer matches is rejected even though
        // bin/codex.js is still a runnable JavaScript wrapper: no fallback exists.
        fs::write(
            platform_root.join("package.json"),
            format!(
                concat!(
                    "{{\"name\":\"@openai/codex\",\"version\":\"9.9.9-{}\",",
                    "\"os\":[\"{}\"],\"cpu\":[\"{}\"]}}"
                ),
                platform, os, cpu
            ),
        )
        .unwrap();
        assert_eq!(resolve_native_entrypoint(&shim, "codex-cli"), None);
        assert_eq!(resolve_native_entrypoint(&entrypoint, "codex-cli"), None);
        assert_eq!(
            resolve_native_entrypoint(&entrypoint, "pi"),
            Some(entrypoint.canonicalize().unwrap()),
            "other adapters keep the executable check"
        );
        assert_eq!(
            crate::discover::resolve_executable(
                std::slice::from_ref(&published),
                "codex-cli",
                &published.path
            ),
            None,
            "the round-trip stops admitting the native once the package no longer verifies"
        );
        let rejected = catalog.publish(vec![candidate(&shim)]).unwrap().remove(0);
        assert!(!rejected.path_present);
        assert!(rejected.version.is_none());
        assert!(rejected.installation_identity.is_none());
        assert!(rejected.installation_generation.is_none());
        drop(catalog);
        let _ = fs::remove_dir_all(&root);
    }
}
