//! Node-owned admission for one persistent native Host. A supplies frozen
//! identities and typed material references; it never supplies an OS environment.
use crate::{
    installation_catalog::InstallationCatalog,
    run_bundle::{self, PreparedRunBundle},
    workspace_authority::WorkspaceAuthority,
};
use loom_protocol::process_pipe::ProcessOpenV1;
use loom_process_boundary::ProcessSpec;
use std::{collections::BTreeMap, ffi::OsString, path::Path};

pub(crate) fn prepare(
    data_dir: &Path,
    catalog: &InstallationCatalog,
    authority: &WorkspaceAuthority,
    launch: &ProcessOpenV1,
    builtin_environment: &BTreeMap<OsString, OsString>,
) -> Result<(ProcessSpec, PreparedRunBundle), &'static str> {
    launch.validate()?;
    let workspace = authority
        .admit(&launch.session.workspace_id, Path::new(&launch.cwd))
        .map_err(|_| "pipe_workspace_unregistered")?;
    if workspace.node_id() != launch.key.node_id {
        return Err("pipe_workspace_node");
    }
    // Revalidate both the official wrapper layout and exact native application.
    let program = catalog.admit(
        &launch.adapter_kind,
        &launch.program,
        &launch.program_identity,
        launch.catalog_generation,
    )?;
    let dsh_modules = if launch.adapter_kind == loom_protocol::run_bundle::ADAPTER_DEEPSEEK_HARNESS {
        Some(program.dsh_modules()?)
    } else { None };
    let materials = run_bundle::materialize_pipe_with_dsh(data_dir, launch, dsh_modules.as_ref())?;
    let mut environment = local_environment(launch, materials.root())?;
    // Only Node's closed materializer can supply these private native paths.
    // They are never ProcessOpen environment overrides from A.
    environment.extend(materials.environment().iter().map(|(name, value)| (name.into(), value.into())));
    if builtin_environment.len() != 3
        || builtin_environment.keys().any(|key| {
            !["ROVAI_AGENT_CLI", "ROVAI_CLI_CONTEXT", "ROVAI_RUN_TMP"]
                .iter()
                .any(|name| key == &OsString::from(name))
        })
    {
        return Err("pipe_builtin_environment");
    }
    environment.extend(builtin_environment.clone());
    // Node-operator bindings for referenced native MCP credentials. A bundle
    // without references keeps the old path: no file and no environment read.
    let local = environment.clone();
    let referenced = crate::mcp_environment::resolve_launch_environment(data_dir, launch, &local)?;
    referenced.apply(&mut environment);
    let args = materials.args().iter().map(OsString::from).collect();
    let spec = program.process_spec(
        args,
        workspace.working_directory().to_path_buf(),
        environment,
    )?;
    if spec.application_identity_digest() != launch.program_identity {
        return Err("pipe_installation_changed");
    }
    // The prepared-worktree facts are rechecked after materialization. The
    // process boundary separately captures the canonical cwd at spawn.
    let _ = authority
        .admit(&launch.session.workspace_id, spec.working_directory())
        .map_err(|_| "pipe_workspace_changed")?;
    // The operator file and every named source variable are read a second time
    // here. A change between preparation and the caller's spawn refuses the
    // attempt instead of spawning with a stale credential.
    crate::mcp_environment::confirm_launch_environment(data_dir, launch, &local, &referenced)?;
    Ok((spec, materials))
}

fn local_environment(
    launch: &ProcessOpenV1,
    material_root: &Path,
) -> Result<BTreeMap<OsString, OsString>, &'static str> {
    let mut environment = local_environment_for_adapter(&launch.adapter_kind, material_root)?;
    for (name, value) in &launch.environment {
        // The B operator's Claude opt-in is control-plane state consumed by the
        // admission gate above; a wire-carried copy never reaches the child.
        if name != CLAUDE_RUNTIME_ENABLED_ENV {
            environment.insert(name.into(), value.into());
        }
    }
    Ok(environment)
}

/// B-side copy of the product's Claude opt-in variable name
/// (`loom_core::runtime_platform_admission::CLAUDE_RUNTIME_ENABLED_ENV`).
/// loom-node does not depend on loom-core, so the exact name is pinned here in
/// one place and read only through the injected lookup — never from A's
/// ProcessOpen overrides, and never forwarded into the native environment.
const CLAUDE_RUNTIME_ENABLED_ENV: &str = "LOOM_CLAUDE_RUNTIME_ENABLED";

/// Pure form of the B opt-in rule, mirroring the A-side product policy
/// (`runtime_platform_admission::claude_runtime_opt_in_value`): only a trimmed
/// `1` opts in. Unset, `0`, `true`, `01` and any other value stay disabled.
fn claude_runtime_opt_in(raw: Option<OsString>) -> bool {
    raw.as_deref()
        .and_then(std::ffi::OsStr::to_str)
        .map(str::trim)
        == Some("1")
}

/// B-owned environment only. The caller must separately validate wire overrides.
pub(crate) fn local_environment_for_adapter(
    adapter_kind: &str,
    material_root: &Path,
) -> Result<BTreeMap<OsString, OsString>, &'static str> {
    local_environment_for_adapter_with(adapter_kind, material_root, &|name| {
        std::env::var_os(name)
    })
}

/// Injected-lookup variant so tests can prove the credential mapping without
/// mutating the real process environment.
pub(crate) fn local_environment_for_adapter_with(
    adapter_kind: &str,
    material_root: &Path,
    lookup: &dyn Fn(&str) -> Option<OsString>,
) -> Result<BTreeMap<OsString, OsString>, &'static str> {
    // B-local Claude policy gate. Claude Code is disabled on this node unless
    // its own operator set the opt-in; a wire-carried flag can never open it.
    // Both admission paths (ProcessPipe prepare and the legacy session helper)
    // funnel through this one function. Discovery may still advertise an
    // installed Claude; launch admission refuses here, before any environment
    // or filesystem work.
    if matches!(
        loom_protocol::run_bundle::canonical_adapter_kind(adapter_kind),
        Some(loom_protocol::run_bundle::ADAPTER_CLAUDE_CODE)
    ) && !claude_runtime_opt_in(lookup(CLAUDE_RUNTIME_ENABLED_ENV))
    {
        return Err("pipe_claude_runtime_disabled");
    }
    let mut environment = BTreeMap::new();
    // This is the B host's native configuration boundary. Its normal home
    // directories remain available to the native CLI (including native assets),
    // while A credentials, arbitrary inherited variables and ROVAI auth never
    // travel into this environment.
    for name in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "PATHEXT",
        "HOME",
        "USERPROFILE",
        "CODEX_HOME",
        "PI_CODING_AGENT_DIR",
        "DSH_HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
    ] {
        // This native configuration directory is chosen by B's Node operator.
        // The controller's closed ProcessOpen environment cannot supply it.
        if (name == "CODEX_HOME" && adapter_kind != "codex-cli")
            || (name == "PI_CODING_AGENT_DIR" && adapter_kind != "pi")
            || (name == "DSH_HOME" && adapter_kind != "deepseek-harness")
        {
            continue;
        }
        if let Some(value) = lookup(name) {
            if value.to_string_lossy().len() > 32768 {
                return Err("pipe_local_environment");
            }
            environment.insert(name.into(), value);
        }
    }
    // B-owned provider credentials. Each name is the one fixed product/vendor
    // variable the admitted runtime's own native configuration references by
    // name (Pi models.json `apiKey: "$ENV"` and the DSH patch `apiKeyEnv`, the
    // Codex provider `env_key`, Claude routing). Values come from B's own
    // process environment at admission; they are never reported back to A and
    // never accepted through A's ProcessOpen overrides (the Pi/DSH materializers
    // refuse a nonempty wire environment outright). No wildcard, no inherited
    // catch-all, and a referenced MCP variable colliding with one of these names
    // is refused by the reference resolver instead of being silently reused.
    // Operator precedence: this pass runs after the base allowlist above, so an
    // operator value under one of these names would win — today neither list
    // overlaps the other.
    for name in provider_environment_names(adapter_kind) {
        if let Some(value) = lookup(name) {
            if value.to_string_lossy().len() > 32768 {
                return Err("pipe_local_environment");
            }
            environment.insert(name.into(), value);
        }
    }
    let temporary = native_temporary_directory(material_root)?;
    for name in ["TEMP", "TMP", "TMPDIR"] {
        environment.insert(name.into(), temporary.clone().into());
    }
    Ok(environment)
}

/// The fixed per-runtime provider variable names B may pass into its own
/// native processes: exactly the names the current native configuration
/// references, never more.
fn provider_environment_names(adapter_kind: &str) -> &'static [&'static str] {
    match adapter_kind {
        "pi" | "deepseek-harness" => &["OCT_API_KEY"],
        "codex-cli" => &["OPENAI_API_KEY", "CODEX_API_KEY"],
        "claude-code" | "claude-code-cli" => {
            &["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]
        }
        _ => &[],
    }
}

fn native_temporary_directory(material_root: &Path) -> Result<String, &'static str> {
    let temporary = material_root.join("tmp");
    loom_private_storage::prepare_private_directory(&temporary)
        .map_err(|_| "pipe_private_storage")?;
    let canonical = temporary
        .canonicalize()
        .map_err(|_| "pipe_private_storage")?;
    let visible = run_bundle::native_path(&canonical).map_err(|_| "pipe_native_temporary_path")?;
    // Native wrappers (including MSYS) cannot use a verbatim namespace as a
    // display path. Prove that the ordinary spelling still resolves to this
    // exact admitted private directory before it enters the environment.
    let resolved = Path::new(&visible)
        .canonicalize()
        .map_err(|_| "pipe_native_temporary_path")?;
    if resolved != canonical || !resolved.is_dir() {
        return Err("pipe_native_temporary_path");
    }
    Ok(visible)
}

/// Focused owner for the B-local provider credential mapping: each runtime
/// receives exactly its own fixed vendor/product names, sourced from B's own
/// environment via the injected lookup (no process env mutation), and no other
/// adapter's names ever leak across.
#[cfg(test)]
mod provider_environment_tests {
    use super::*;
    use std::ffi::OsStr;

    fn lookup_of<'a>(
        values: &'a [(&'a str, &'a str)],
    ) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            values
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(*value))
        }
    }

    fn mapped<'a>(environment: &BTreeMap<OsString, OsString>, names: &[&'a str]) -> Vec<&'a str> {
        names
            .iter()
            .filter(|name| environment.contains_key(OsStr::new(**name)))
            .copied()
            .collect()
    }

    fn environment_for(adapter: &str, values: &[(&str, &str)]) -> BTreeMap<OsString, OsString> {
        let root = std::env::temp_dir().join(format!(
            "loom-provider-env-{}-{}",
            adapter.replace('-', "_"),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let environment =
            local_environment_for_adapter_with(adapter, &root, &lookup_of(values)).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        environment
    }

    const ALL_PROVIDER_NAMES: [&str; 6] = [
        "OCT_API_KEY",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
    ];

    #[test]
    fn provider_names_map_per_runtime_and_never_leak_across_adapters() {
        let values = [
            ("PATH", "/fixture/bin"),
            ("OCT_API_KEY", "oct-fixture"),
            ("OPENAI_API_KEY", "openai-fixture"),
            ("CODEX_API_KEY", "codex-fixture"),
            ("ANTHROPIC_AUTH_TOKEN", "token-fixture"),
            ("ANTHROPIC_API_KEY", "key-fixture"),
            ("ANTHROPIC_BASE_URL", "https://fixture.invalid"),
        ];
        let all = &ALL_PROVIDER_NAMES;

        let pi = environment_for("pi", &values);
        assert_eq!(mapped(&pi, all), ["OCT_API_KEY"]);
        assert_eq!(pi.get(OsStr::new("PATH")), Some(&OsString::from("/fixture/bin")));

        let dsh = environment_for("deepseek-harness", &values);
        assert_eq!(mapped(&dsh, all), ["OCT_API_KEY"]);

        let codex = environment_for("codex-cli", &values);
        assert_eq!(mapped(&codex, all), ["OPENAI_API_KEY", "CODEX_API_KEY"]);

        // Claude launches additionally need the B operator opt-in; the gate
        // variable is consumed for admission and never lands in the env map.
        let mut claude_values = values.to_vec();
        claude_values.push(("LOOM_CLAUDE_RUNTIME_ENABLED", "1"));
        for spelling in ["claude-code-cli", "claude-code"] {
            let claude = environment_for(spelling, &claude_values);
            assert_eq!(
                mapped(&claude, all),
                ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
                "{spelling}"
            );
            assert!(claude.get(OsStr::new("LOOM_CLAUDE_RUNTIME_ENABLED")).is_none());
        }

        // An unrelated runtime and an unknown spelling receive no provider name.
        for adapter in ["kiro-cli", "cursor-agent", "unknown-runtime"] {
            assert!(
                mapped(&environment_for(adapter, &values), all).is_empty(),
                "{adapter}"
            );
        }
    }

    #[test]
    fn absent_provider_values_stay_absent_and_oversized_values_refuse() {
        // A missing B-local variable is absent from the environment, never invented.
        let pi = environment_for("pi", &[("PATH", "/fixture/bin")]);
        assert!(pi.get(OsStr::new("OCT_API_KEY")).is_none());

        let root = std::env::temp_dir().join(format!(
            "loom-provider-env-oversized-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let oversized = "x".repeat(32769);
        let error = local_environment_for_adapter_with(
            "pi",
            &root,
            &lookup_of(&[("OCT_API_KEY", oversized.as_str())]),
        )
        .unwrap_err();
        assert_eq!(error, "pipe_local_environment");
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Lead requirement: the B node itself refuses to assemble a Claude launch
    // environment without its own operator opt-in. The A-side policy gate does
    // not reach B, so admission enforces the same product rule here: only a
    // trimmed `1` opts in (mirroring
    // runtime_platform_admission::claude_runtime_opt_in_value); unset, `0`,
    // `true`, `01` and any other value stay disabled. The flag is consumed via
    // the injected lookup (B's own process environment — never A's
    // ProcessOpen overrides) and is control-plane only: it never lands in the
    // returned environment, so it can never ride onto the native process.
    // Deterministic: no global environment mutation.
    #[test]
    fn claude_launch_requires_explicit_local_opt_in_and_refuses_everything_else() {
        let root = std::env::temp_dir().join(format!(
            "loom-claude-gate-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let run = |values: &[(&str, &str)]| {
            local_environment_for_adapter_with("claude-code-cli", &root, &lookup_of(values))
        };
        // Unset is disabled.
        assert!(matches!(run(&[]), Err("pipe_claude_runtime_disabled")));
        // Every non-1 value is disabled.
        for value in ["0", "true", "TRUE", "", "01", "2", "yes", "1x"] {
            assert!(
                matches!(
                    run(&[("LOOM_CLAUDE_RUNTIME_ENABLED", value)]),
                    Err("pipe_claude_runtime_disabled")
                ),
                "{value}"
            );
        }
        // Only the exact (trimmed) 1 opts in, under both spellings.
        for spelling in ["claude-code-cli", "claude-code"] {
            for value in ["1", " 1 "] {
                assert!(
                    local_environment_for_adapter_with(
                        spelling,
                        &root,
                        &lookup_of(&[
                            ("LOOM_CLAUDE_RUNTIME_ENABLED", value),
                            ("PATH", "/fixture/bin"),
                        ])
                    )
                    .is_ok(),
                    "{spelling} value={value}"
                );
            }
        }
        // The gate never forwards the control variable into the environment.
        let enabled = local_environment_for_adapter_with(
            "claude-code-cli",
            &root,
            &lookup_of(&[
                ("LOOM_CLAUDE_RUNTIME_ENABLED", "1"),
                ("PATH", "/fixture/bin"),
            ]),
        )
        .unwrap();
        assert!(enabled.get(OsStr::new("LOOM_CLAUDE_RUNTIME_ENABLED")).is_none());
        // Other runtimes are unaffected: no flag, no refusal; and the flag is
        // not forwarded for them either.
        for adapter in ["codex-cli", "pi", "deepseek-harness", "kiro-cli"] {
            let environment = local_environment_for_adapter_with(
                adapter,
                &root,
                &lookup_of(&[
                    ("LOOM_CLAUDE_RUNTIME_ENABLED", "1"),
                    ("PATH", "/fixture/bin"),
                ]),
            )
            .unwrap_or_else(|error| panic!("{adapter} must build without the gate: {error}"));
            assert!(environment.get(OsStr::new("LOOM_CLAUDE_RUNTIME_ENABLED")).is_none());
        }
        std::fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn native_windows_temporary_directory_roundtrips_to_private_identity() {
        let parent =
            std::env::temp_dir().join(format!("loom-native-temp-{}", uuid::Uuid::new_v4()));
        let root = loom_private_storage::create_private_directory(&parent).unwrap();
        let result = (|| {
            let visible = native_temporary_directory(&root).unwrap();
            assert!(!visible.starts_with(r"\\?\"));
            assert!(!visible.starts_with(r"\\.\"));
            let expected = root.join("tmp").canonicalize().unwrap();
            assert!(Path::new(&visible).is_dir());
            assert_eq!(Path::new(&visible).canonicalize().unwrap(), expected);
            loom_private_storage::admit_private_directory(&expected).unwrap();
            std::fs::write(Path::new(&visible).join("same-directory"), b"native-path").unwrap();
            assert_eq!(
                std::fs::read(expected.join("same-directory")).unwrap(),
                b"native-path"
            );
        })();
        std::fs::remove_dir_all(&root).unwrap();
        result
    }
}
