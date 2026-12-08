//! Unix native runtime entrypoint resolution for the official Codex npm install.
//! Every layer is bounded metadata or text data; no JavaScript, shell script or
//! package hook is ever executed, and no new protocol is introduced.
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs::{self, File},
    io::Read,
    os::unix::fs::PermissionsExt,
    path::{Component, Path, PathBuf},
};

use serde::Deserialize;

/// `package.json` is read whole and never beyond this bound.
const MAX_PACKAGE_JSON_BYTES: u64 = 64 * 1024;
/// A `#!` line only needs its first bytes; the prefix read stays bounded.
const MAX_SHEBANG_BYTES: u64 = 512;
const MAX_MAGIC_BYTES: u64 = 8;
const MAX_VERSION_BYTES: usize = 128;
const CODEX_PACKAGE_NAME: &str = "@openai/codex";
const CODEX_ENTRY_SCRIPT: &str = "bin/codex.js";
const CODEX_PLATFORM_DEPENDENCY_PREFIX: &str = "npm:@openai/codex@";
/// Exact component suffix of the only admitted entrypoint. Package, scope and
/// directory components are never case-folded; only the JavaScript *shape* of an
/// unverified candidate is classified case-insensitively.
const CODEX_ENTRY_COMPONENTS: [&str; 5] = ["node_modules", "@openai", "codex", "bin", "codex.js"];
const CODEX_PACKAGE_COMPONENTS: [&str; 3] = ["node_modules", "@openai", "codex"];
const CODEX_PLATFORM_SUFFIXES: [&str; 4] =
    ["-linux-x64", "-linux-arm64", "-darwin-x64", "-darwin-arm64"];
/// The four npm alias directories the official release publishes. Anything below
/// one of these inside a `node_modules/@openai` scope is a refused placement, never
/// a generic executable.
const CODEX_PLATFORM_DIRECTORIES: [&str; 4] = [
    "codex-linux-x64",
    "codex-linux-arm64",
    "codex-darwin-x64",
    "codex-darwin-arm64",
];
const ELF_MAGIC: [u8; 4] = [0x7f, b'E', b'L', b'F'];
/// Mach-O thin images (32/64-bit, both byte orders) and universal/fat images.
const MACHO_MAGIC: [[u8; 4]; 8] = [
    [0xfe, 0xed, 0xfa, 0xce],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
    [0xbe, 0xba, 0xfe, 0xca],
    [0xca, 0xfe, 0xba, 0xbf],
    [0xbf, 0xba, 0xfe, 0xca],
];

/// Admission class of one discovered candidate path.
///
/// `Rejected` is terminal: a recognized npm or JavaScript candidate is never
/// retried as a generic executable. Only `NotNpmWrapper` keeps the historical
/// executable check, and `ResolvedNpmNative` is the single path a caller may run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexUnixEntrypoint {
    ResolvedNpmNative(PathBuf),
    NotNpmWrapper,
    Rejected,
}

#[derive(Debug, Deserialize)]
struct CodexMainPackage {
    name: String,
    version: String,
    bin: BTreeMap<String, String>,
    #[serde(rename = "optionalDependencies")]
    optional_dependencies: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct CodexPlatformPackage {
    name: String,
    version: String,
    os: Vec<String>,
    cpu: Vec<String>,
}

/// One admitted official npm entrypoint: the canonical directory owning the
/// `node_modules` tree and the canonical main package below it.
struct CodexLayout {
    anchor: PathBuf,
    package_root: PathBuf,
}

/// The closed host table. Any other target cannot admit a Codex npm install.
#[derive(Debug, Clone, Copy)]
struct HostPlatform {
    os: &'static str,
    cpu: &'static str,
    /// npm alias version suffix, e.g. `linux-x64`.
    platform: &'static str,
    /// npm alias directory below `@openai/`, e.g. `codex-linux-x64`.
    alias: &'static str,
    /// Vendor binary directory below `vendor/`.
    triple: &'static str,
}

fn host_platform() -> Option<HostPlatform> {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some(HostPlatform {
            os: "linux",
            cpu: "x64",
            platform: "linux-x64",
            alias: "codex-linux-x64",
            triple: "x86_64-unknown-linux-musl",
        })
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some(HostPlatform {
            os: "linux",
            cpu: "arm64",
            platform: "linux-arm64",
            alias: "codex-linux-arm64",
            triple: "aarch64-unknown-linux-musl",
        })
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some(HostPlatform {
            os: "darwin",
            cpu: "x64",
            platform: "darwin-x64",
            alias: "codex-darwin-x64",
            triple: "x86_64-apple-darwin",
        })
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some(HostPlatform {
            os: "darwin",
            cpu: "arm64",
            platform: "darwin-arm64",
            alias: "codex-darwin-arm64",
            triple: "aarch64-apple-darwin",
        })
    }
    #[cfg(not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
    )))]
    {
        None
    }
}

/// Classify one discovered Unix path against the official Codex npm layout.
///
/// The npm bin shim may be a symlink to the official entry, but every verified
/// component below the tree anchor must be a real directory or file: a symlinked
/// `bin`, package or platform component is refused instead of being laundered by
/// canonicalization into a look-alike tree. A recognized candidate that fails any
/// check is `Rejected`, never a generic wrapper.
///
/// Discovery advertises the admitted native and the catalog re-resolves that same
/// path, so this function is a fixed point on the host vendor native of the two
/// closed placements (see `resolve_vendor_native_fixed_point`).
pub fn inspect_codex_npm_entrypoint(path: &Path) -> CodexUnixEntrypoint {
    let Ok(canonical) = path.canonicalize() else {
        return classify_unresolved(path);
    };
    let Some(layout) = official_entry_layout(&canonical, path) else {
        return match resolve_vendor_native_fixed_point(&canonical, path) {
            Some(native) => CodexUnixEntrypoint::ResolvedNpmNative(native),
            None => classify_recognized(&canonical, path),
        };
    };
    match resolve_npm_native(&layout) {
        Some(native) => CodexUnixEntrypoint::ResolvedNpmNative(native),
        None => CodexUnixEntrypoint::Rejected,
    }
}

/// Nothing on disk: a name that claims an official component stays rejected so a
/// broken link inside the package is never retried as a wrapper or native file.
fn classify_unresolved(path: &Path) -> CodexUnixEntrypoint {
    if is_js_candidate(path) || under_codex_package(path) || under_recognized_platform_package(path)
    {
        CodexUnixEntrypoint::Rejected
    } else {
        CodexUnixEntrypoint::NotNpmWrapper
    }
}

/// A target that is not the official layout. JavaScript, bounded Node shebang and
/// in-package candidates are recognized wrappers and are refused terminally. The
/// requested path is classified as well, so a symlinked platform component cannot
/// canonicalize to an unremarkable standalone native and slip past as a wrapper.
fn classify_recognized(canonical: &Path, requested: &Path) -> CodexUnixEntrypoint {
    let recognized = is_js_candidate(canonical)
        || under_codex_package(canonical)
        || under_recognized_platform_package(canonical)
        || is_node_shebang(canonical)
        || is_js_candidate(requested)
        || under_codex_package(requested)
        || under_recognized_platform_package(requested);
    if recognized {
        CodexUnixEntrypoint::Rejected
    } else {
        CodexUnixEntrypoint::NotNpmWrapper
    }
}

fn official_entry_layout(canonical: &Path, requested: &Path) -> Option<CodexLayout> {
    let parts = normal_components(canonical)?;
    if !ends_with_components(&parts, &CODEX_ENTRY_COMPONENTS) {
        return None;
    }
    let anchor = entry_anchor(canonical)?;
    if !component_chain_is_regular(&anchor, &CODEX_ENTRY_COMPONENTS) {
        return None;
    }
    match normal_components(requested) {
        // The caller named the official components, so those components themselves
        // must be real. Canonicalization may not launder a symlinked `bin` or
        // package component into a look-alike tree.
        Some(parts) if ends_with_components(&parts, &CODEX_ENTRY_COMPONENTS) => {
            let requested_anchor = entry_anchor(requested)?;
            if !component_chain_is_regular(&requested_anchor, &CODEX_ENTRY_COMPONENTS) {
                return None;
            }
        }
        // Otherwise only a leaf symlink (the npm bin shim) may name the entry.
        _ if is_symlink(requested) => {}
        _ => return None,
    }
    // .../@openai/codex/bin/codex.js -> .../@openai/codex
    Some(CodexLayout {
        package_root: canonical.parent()?.parent()?.to_path_buf(),
        anchor,
    })
}

fn resolve_npm_native(layout: &CodexLayout) -> Option<PathBuf> {
    // An official layout on an unsupported host cannot be admitted at all.
    let platform = host_platform()?;
    let package: CodexMainPackage = read_json_bounded(
        &layout.package_root.join("package.json"),
        MAX_PACKAGE_JSON_BYTES,
    )?;
    if !valid_main_package(&package, platform) {
        return None;
    }
    let platform_root = platform_package_root(layout, platform)?;
    let manifest: CodexPlatformPackage =
        read_json_bounded(&platform_root.join("package.json"), MAX_PACKAGE_JSON_BYTES)?;
    if manifest.name != CODEX_PACKAGE_NAME
        || manifest.version != format!("{}{}", package.version, platform_version_suffix(platform))
        || manifest.os != [platform.os]
        || manifest.cpu != [platform.cpu]
    {
        return None;
    }
    let executable = platform_root
        .join("vendor")
        .join(platform.triple)
        .join("bin")
        .join("codex");
    admitted_native(&platform_root, &executable, platform.os)
}

/// Idempotent re-resolution of one admitted vendor native.
///
/// The catalog re-resolves the native path that discovery advertised, so the exact
/// host vendor native must map back to itself. Only the two closed placements are
/// derived: a native below the main package is re-verified from that package's
/// `bin/codex.js`, and a hoisted native from the anchor owning its `node_modules`.
/// The complete existing validator then runs once more and its canonical result
/// must be the canonical input itself. Nothing else is searched, and no other file
/// below a recognized platform package is ever admitted here.
fn resolve_vendor_native_fixed_point(canonical: &Path, requested: &Path) -> Option<PathBuf> {
    let platform = host_platform()?;
    let vendor_components = [
        "node_modules",
        "@openai",
        platform.alias,
        "vendor",
        platform.triple,
        "bin",
        "codex",
    ];
    let parts = normal_components(canonical)?;
    if !ends_with_components(&parts, &vendor_components) {
        return None;
    }
    // The requested path must itself be the exact vendor placement, reached through
    // real components. Any other shape - in particular a leaf symlink somewhere else
    // whose target happens to be this native - is not admitted here.
    match normal_components(requested) {
        Some(parts) if ends_with_components(&parts, &vendor_components) => {
            let requested_anchor = ancestor(requested, vendor_components.len())?;
            if !component_chain_is_regular(&requested_anchor, &vendor_components) {
                return None;
            }
        }
        _ => return None,
    }
    // <alias>/vendor/<triple>/bin/codex -> nested inside the main package, or
    // hoisted beside it below the tree anchor.
    let platform_root = ancestor(canonical, 4)?;
    let scope = platform_root.parent()?;
    let node_modules = scope.parent()?.to_path_buf();
    let parent = node_modules.parent()?.to_path_buf();
    let nested = parent.file_name() == Some(OsStr::new("codex"))
        && parent.parent().and_then(Path::file_name) == Some(OsStr::new("@openai"))
        && parent
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            == Some(OsStr::new("node_modules"));
    let entrypoint = if nested {
        parent.join("bin").join("codex.js")
    } else {
        node_modules
            .join("@openai")
            .join("codex")
            .join("bin")
            .join("codex.js")
    };
    let entry_canonical = entrypoint.canonicalize().ok()?;
    let layout = official_entry_layout(&entry_canonical, &entrypoint)?;
    let resolved = resolve_npm_native(&layout)?;
    (resolved.as_path() == canonical).then_some(resolved)
}

fn valid_main_package(package: &CodexMainPackage, platform: HostPlatform) -> bool {
    if package.name != CODEX_PACKAGE_NAME
        || package.version.is_empty()
        || package.version.len() > MAX_VERSION_BYTES
        || CODEX_PLATFORM_SUFFIXES
            .iter()
            .any(|suffix| package.version.ends_with(suffix))
        || package
            .bin
            .get("codex")
            .map(String::as_str)
            .map(normalize_bin)
            .as_deref()
            != Some(CODEX_ENTRY_SCRIPT)
    {
        return false;
    }
    let expected = format!(
        "{CODEX_PLATFORM_DEPENDENCY_PREFIX}{}{}",
        package.version,
        platform_version_suffix(platform)
    );
    package
        .optional_dependencies
        .get(&format!("{CODEX_PACKAGE_NAME}-{}", platform.platform))
        .is_some_and(|dependency| dependency == &expected)
}

/// Only the closed nested and hoisted placements are admissible. No ancestor
/// walk, no `main` field, no `NODE_PATH` and no arbitrary search.
fn platform_package_root(layout: &CodexLayout, platform: HostPlatform) -> Option<PathBuf> {
    // npm installs the alias below `@openai/`, so the directory is the bare
    // `codex-<platform>` alias; the dependency key and the platform manifest keep
    // the scoped `@openai/codex-<platform>` name.
    let directory = platform.alias;
    let nested = layout
        .package_root
        .join("node_modules")
        .join("@openai")
        .join(directory);
    let hoisted = layout
        .anchor
        .join("node_modules")
        .join("@openai")
        .join(directory);
    for candidate in [nested, hoisted] {
        match fs::symlink_metadata(&candidate) {
            // An absent nested package leaves npm's hoisted placement admissible.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            // An existing placement that fails admission never falls back to the
            // other one: the nearest declared placement is authoritative.
            _ => return admitted_directory(&layout.anchor, &candidate),
        }
    }
    None
}

/// Every component from the verified anchor down is a real directory, and the
/// result stays inside that anchor.
fn admitted_directory(anchor: &Path, candidate: &Path) -> Option<PathBuf> {
    let relative = candidate.strip_prefix(anchor).ok()?;
    let mut current = anchor.to_path_buf();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return None;
        };
        current.push(name);
        let metadata = fs::symlink_metadata(&current).ok()?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return None;
        }
    }
    let canonical = candidate.canonicalize().ok()?;
    canonical.starts_with(anchor).then_some(canonical)
}

fn admitted_native(root: &Path, executable: &Path, os: &str) -> Option<PathBuf> {
    let relative = executable.strip_prefix(root).ok()?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return None;
        };
        current.push(name);
        if fs::symlink_metadata(&current)
            .ok()?
            .file_type()
            .is_symlink()
        {
            return None;
        }
    }
    let canonical = executable.canonicalize().ok()?;
    if !canonical.starts_with(root) {
        return None;
    }
    let metadata = fs::symlink_metadata(&canonical).ok()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o111 == 0 {
        return None;
    }
    native_magic_matches(&canonical, os).then_some(canonical)
}

fn native_magic_matches(path: &Path, os: &str) -> bool {
    let Some(prefix) = read_prefix(path, MAX_MAGIC_BYTES) else {
        return false;
    };
    let Some(magic) = prefix.get(..4) else {
        return false;
    };
    match os {
        "linux" => magic == ELF_MAGIC,
        "darwin" => MACHO_MAGIC.iter().any(|candidate| magic == *candidate),
        _ => false,
    }
}

fn platform_version_suffix(platform: HostPlatform) -> String {
    format!("-{}", platform.platform)
}

fn normalize_bin(bin: &str) -> String {
    let normalized = bin.replace('\\', "/");
    match normalized.strip_prefix("./") {
        Some(stripped) => stripped.to_owned(),
        None => normalized,
    }
}

fn normal_components(path: &Path) -> Option<Vec<&OsStr>> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => parts.push(name),
            Component::RootDir | Component::Prefix(_) if parts.is_empty() => {}
            _ => return None,
        }
    }
    Some(parts)
}

fn ends_with_components(parts: &[&OsStr], expected: &[&str]) -> bool {
    if parts.len() < expected.len() {
        return false;
    }
    for (part, name) in parts[parts.len() - expected.len()..].iter().zip(expected) {
        if *part != OsStr::new(*name) {
            return false;
        }
    }
    true
}

/// `<anchor>/node_modules/@openai/codex/bin/codex.js`
fn entry_anchor(path: &Path) -> Option<PathBuf> {
    ancestor(path, CODEX_ENTRY_COMPONENTS.len())
}

fn ancestor(path: &Path, levels: usize) -> Option<PathBuf> {
    let mut current = path;
    for _ in 0..levels {
        current = current.parent()?;
    }
    Some(current.to_path_buf())
}

fn component_chain_is_regular(anchor: &Path, expected: &[&str]) -> bool {
    let mut current = anchor.to_path_buf();
    for (index, name) in expected.iter().enumerate() {
        current.push(name);
        let Ok(metadata) = fs::symlink_metadata(&current) else {
            return false;
        };
        if metadata.file_type().is_symlink() {
            return false;
        }
        if index + 1 == expected.len() {
            if !metadata.is_file() {
                return false;
            }
        } else if !metadata.is_dir() {
            return false;
        }
    }
    true
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink())
}

fn is_js_candidate(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case(OsStr::new("js")))
}

fn under_codex_package(path: &Path) -> bool {
    let Some(parts) = normal_components(path) else {
        return false;
    };
    parts.windows(CODEX_PACKAGE_COMPONENTS.len()).any(|window| {
        window
            .iter()
            .zip(CODEX_PACKAGE_COMPONENTS)
            .all(|(part, name)| *part == OsStr::new(name))
    })
}

/// `<...>/node_modules/@openai/codex-<platform>/...` for any of the four published
/// aliases, hoisted or nested. Everything below such a package is a refused
/// placement - including non-native names and foreign vendor triples - so an
/// escape cannot canonicalize out and return as an ordinary native.
fn under_recognized_platform_package(path: &Path) -> bool {
    let Some(parts) = normal_components(path) else {
        return false;
    };
    parts.windows(3).any(|window| {
        window[0] == OsStr::new("node_modules")
            && window[1] == OsStr::new("@openai")
            && CODEX_PLATFORM_DIRECTORIES
                .iter()
                .any(|alias| window[2] == OsStr::new(*alias))
    })
}

/// A bounded `#!` line is a Node wrapper when any token's file name is a Node
/// interpreter, and a line that continues past the bound is never assumed safe. The
/// whole bounded line is inspected, so `#!/usr/bin/env A=1 ... node` and
/// `#!/usr/bin/env -S node` are refused just like `#!/usr/bin/env node`.
fn is_node_shebang(path: &Path) -> bool {
    let Some(prefix) = read_prefix(path, MAX_SHEBANG_BYTES) else {
        return false;
    };
    let Some(line) = prefix.strip_prefix(b"#!") else {
        return false;
    };
    let (line, truncated) = match line.iter().position(|byte| *byte == b'\n') {
        Some(end) => (&line[..end], false),
        // No terminator inside the bound: a later interpreter cannot be ruled out.
        None => (line, prefix.len() as u64 == MAX_SHEBANG_BYTES),
    };
    let node = line
        .split(|byte| byte.is_ascii_whitespace())
        .filter(|token| !token.is_empty())
        .any(|token| {
            let name = match token.iter().rposition(|byte| *byte == b'/') {
                Some(slash) => &token[slash + 1..],
                None => token,
            };
            name == b"node" || name == b"nodejs"
        });
    node || truncated
}

fn read_prefix(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return None;
    }
    let mut bytes = Vec::with_capacity(limit as usize);
    File::open(path)
        .ok()?
        .take(limit)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

fn read_bounded_regular(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > limit {
        return None;
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)
        .ok()?
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

fn read_json_bounded<T: for<'de> Deserialize<'de>>(path: &Path, limit: u64) -> Option<T> {
    serde_json::from_slice(&read_bounded_regular(path, limit)?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    const VERSION: &str = "0.173.0";

    /// The four published npm alias directories and vendor triples, spelled out so
    /// that a format-formula drift cannot silently agree with itself.
    const HOST_ALIASES: [(&str, &str); 4] = [
        ("codex-linux-x64", "x86_64-unknown-linux-musl"),
        ("codex-linux-arm64", "aarch64-unknown-linux-musl"),
        ("codex-darwin-x64", "x86_64-apple-darwin"),
        ("codex-darwin-arm64", "aarch64-apple-darwin"),
    ];

    struct Fixture {
        package_root: PathBuf,
        entrypoint: PathBuf,
        platform_root: PathBuf,
        native: PathBuf,
    }

    fn temporary_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("loom-unix-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root.canonicalize().unwrap()
    }

    fn cleanup(root: &Path) {
        let _ = fs::remove_dir_all(root);
    }

    fn native_bytes(platform: HostPlatform) -> Vec<u8> {
        let mut bytes = if platform.os == "darwin" {
            [0xcf, 0xfa, 0xed, 0xfe].to_vec()
        } else {
            ELF_MAGIC.to_vec()
        };
        bytes.extend_from_slice(&[0_u8; 60]);
        bytes
    }

    fn platform_directory(platform: HostPlatform) -> String {
        format!("codex-{}", platform.platform)
    }

    fn platform_version(platform: HostPlatform) -> String {
        format!("{}{}", VERSION, platform_version_suffix(platform))
    }

    fn platform_dependency(platform: HostPlatform) -> String {
        format!(
            "{}{}{}",
            CODEX_PLATFORM_DEPENDENCY_PREFIX,
            VERSION,
            platform_version_suffix(platform)
        )
    }

    struct MainManifest<'a> {
        name: &'a str,
        version: &'a str,
        bin: &'a str,
        dependency: &'a str,
    }

    fn write_main_manifest(package: &Path, platform: HostPlatform, fields: MainManifest<'_>) {
        let MainManifest {
            name,
            version,
            bin,
            dependency,
        } = fields;
        let manifest = format!(
            concat!(
                "{{\"name\":\"{}\",\"version\":\"{}\",",
                "\"bin\":{{\"codex\":\"{}\"}},",
                "\"optionalDependencies\":{{\"{}\":\"{}\"}}}}"
            ),
            name,
            version,
            bin,
            format!("{}-{}", CODEX_PACKAGE_NAME, platform.platform),
            dependency
        );
        fs::write(package.join("package.json"), manifest).unwrap();
    }

    fn write_platform_manifest(root: &Path, name: &str, version: &str, os: &str, cpu: &str) {
        let manifest = format!(
            "{{\"name\":\"{}\",\"version\":\"{}\",\"os\":[\"{}\"],\"cpu\":[\"{}\"]}}",
            name, version, os, cpu
        );
        fs::write(root.join("package.json"), manifest).unwrap();
    }

    fn platform_root_for(root: &Path, nested: bool, platform: HostPlatform) -> PathBuf {
        let directory = platform_directory(platform);
        if nested {
            root.join("node_modules/@openai/codex/node_modules/@openai")
                .join(directory)
        } else {
            root.join("node_modules/@openai").join(directory)
        }
    }

    fn install(root: &Path, nested: bool, platform: HostPlatform) -> Fixture {
        let package = root.join("node_modules/@openai/codex");
        let entrypoint = package.join("bin/codex.js");
        fs::create_dir_all(entrypoint.parent().unwrap()).unwrap();
        // The official entry is a JavaScript wrapper: data that is never executed.
        fs::write(
            &entrypoint,
            b"#!/usr/bin/env node\nconsole.log('wrapper')\n",
        )
        .unwrap();
        write_main_manifest(
            &package,
            platform,
            MainManifest {
                name: CODEX_PACKAGE_NAME,
                version: VERSION,
                bin: CODEX_ENTRY_SCRIPT,
                dependency: &platform_dependency(platform),
            },
        );
        let platform_root = platform_root_for(root, nested, platform);
        let native = platform_root
            .join("vendor")
            .join(platform.triple)
            .join("bin")
            .join("codex");
        fs::create_dir_all(native.parent().unwrap()).unwrap();
        fs::write(&native, native_bytes(platform)).unwrap();
        fs::set_permissions(&native, fs::Permissions::from_mode(0o755)).unwrap();
        write_platform_manifest(
            &platform_root,
            CODEX_PACKAGE_NAME,
            &platform_version(platform),
            platform.os,
            platform.cpu,
        );
        Fixture {
            package_root: package,
            entrypoint,
            platform_root,
            native: native.canonicalize().unwrap(),
        }
    }

    fn class(fixture: &Fixture) -> CodexUnixEntrypoint {
        inspect_codex_npm_entrypoint(&fixture.entrypoint)
    }

    fn resolved(fixture: &Fixture) -> CodexUnixEntrypoint {
        CodexUnixEntrypoint::ResolvedNpmNative(fixture.native.clone())
    }

    #[test]
    fn nested_and_hoisted_platform_packages_resolve_to_the_vendor_native() {
        let Some(platform) = host_platform() else {
            return;
        };
        for nested in [true, false] {
            let root = temporary_root("codex-npm");
            let fixture = install(&root, nested, platform);
            assert_eq!(class(&fixture), resolved(&fixture), "nested={nested}");
            // Placement pin with the real published alias spellings: the alias dir
            // sits directly below one `node_modules` - nested inside the main package
            // or hoisted beside it - and never forms `@openai/@openai/...`.
            let (alias, triple) = HOST_ALIASES
                .into_iter()
                .find(|(alias, triple)| *alias == platform.alias && *triple == platform.triple)
                .expect("the literal alias table covers the host platform");
            let expected_native = if nested {
                format!(
                    "node_modules/@openai/codex/node_modules/@openai/{alias}/vendor/{triple}/bin/codex"
                )
            } else {
                format!("node_modules/@openai/{alias}/vendor/{triple}/bin/codex")
            };
            assert!(
                fixture.native.to_string_lossy().ends_with(&expected_native),
                "{}",
                fixture.native.display()
            );
            // The npm bin shim is a symlink to the official entry, not the entry.
            let shim = root.join("bin/codex");
            fs::create_dir_all(shim.parent().unwrap()).unwrap();
            symlink(&fixture.entrypoint, &shim).unwrap();
            assert_eq!(
                inspect_codex_npm_entrypoint(&shim),
                resolved(&fixture),
                "npm bin shim"
            );
            cleanup(&root);
        }
    }

    #[test]
    fn symlinked_verified_components_and_tree_escapes_are_rejected() {
        let Some(platform) = host_platform() else {
            return;
        };
        let look_alike = temporary_root("codex-look-alike");
        let look_alike_fixture = install(&look_alike, false, platform);
        // 1. The platform package is reachable only through a symlinked component.
        let escaped = temporary_root("codex-escaped");
        let escaped_fixture = install(&escaped, true, platform);
        fs::remove_dir_all(escaped_fixture.package_root.join("node_modules")).unwrap();
        symlink(
            look_alike_fixture.platform_root.parent().unwrap(),
            escaped_fixture.package_root.join("node_modules"),
        )
        .unwrap();
        assert_eq!(class(&escaped_fixture), CodexUnixEntrypoint::Rejected);
        // 2. A symlinked vendor binary is not the admitted native.
        let linked_native = temporary_root("codex-linked-native");
        let linked_native_fixture = install(&linked_native, true, platform);
        fs::remove_file(&linked_native_fixture.native).unwrap();
        symlink(&look_alike_fixture.native, &linked_native_fixture.native).unwrap();
        assert_eq!(class(&linked_native_fixture), CodexUnixEntrypoint::Rejected);
        // 3. A symlinked platform manifest is not read as package data.
        let linked_manifest = temporary_root("codex-linked-manifest");
        let linked_manifest_fixture = install(&linked_manifest, true, platform);
        fs::remove_file(linked_manifest_fixture.platform_root.join("package.json")).unwrap();
        symlink(
            look_alike_fixture.platform_root.join("package.json"),
            linked_manifest_fixture.platform_root.join("package.json"),
        )
        .unwrap();
        assert_eq!(
            class(&linked_manifest_fixture),
            CodexUnixEntrypoint::Rejected
        );
        // 4. A symlinked <pkg>/bin cannot be laundered into the same official path
        //    by canonicalization: the requested components must be real.
        let laundered = temporary_root("codex-laundered");
        let laundered_fixture = install(&laundered, true, platform);
        fs::remove_dir_all(laundered_fixture.package_root.join("bin")).unwrap();
        symlink(
            look_alike_fixture.package_root.join("bin"),
            laundered_fixture.package_root.join("bin"),
        )
        .unwrap();
        assert_eq!(class(&laundered_fixture), CodexUnixEntrypoint::Rejected);
        for root in [
            look_alike,
            escaped,
            linked_native,
            linked_manifest,
            laundered,
        ] {
            cleanup(&root);
        }
    }

    #[test]
    fn wrong_identity_version_platform_and_entry_declarations_are_rejected() {
        let Some(platform) = host_platform() else {
            return;
        };
        let root = temporary_root("codex-declarations");
        let fixture = install(&root, true, platform);
        assert_eq!(class(&fixture), resolved(&fixture));
        // Platform package identity, version, os and cpu are exact.
        let platform_cases = [
            (
                format!("{CODEX_PACKAGE_NAME}-{}", platform.platform),
                platform_version(platform),
                platform.os.to_owned(),
                platform.cpu.to_owned(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                "0.170.0".to_owned(),
                platform.os.to_owned(),
                platform.cpu.to_owned(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                platform_version(platform),
                "win32".to_owned(),
                platform.cpu.to_owned(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                platform_version(platform),
                platform.os.to_owned(),
                "x86".to_owned(),
            ),
        ];
        for (name, version, os, cpu) in platform_cases {
            write_platform_manifest(&fixture.platform_root, &name, &version, &os, &cpu);
            assert_eq!(
                class(&fixture),
                CodexUnixEntrypoint::Rejected,
                "{name} {version}"
            );
        }
        write_platform_manifest(
            &fixture.platform_root,
            CODEX_PACKAGE_NAME,
            &platform_version(platform),
            platform.os,
            platform.cpu,
        );
        assert_eq!(class(&fixture), resolved(&fixture));
        // Main package identity, version, bin and optional dependency are exact.
        let dependency = platform_dependency(platform);
        let main_cases = [
            (
                "@example/not-codex".to_owned(),
                VERSION.to_owned(),
                CODEX_ENTRY_SCRIPT.to_owned(),
                dependency.clone(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                platform_version(platform),
                CODEX_ENTRY_SCRIPT.to_owned(),
                dependency.clone(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                VERSION.to_owned(),
                "bin/other.js".to_owned(),
                dependency.clone(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                VERSION.to_owned(),
                CODEX_ENTRY_SCRIPT.to_owned(),
                format!("{CODEX_PLATFORM_DEPENDENCY_PREFIX}0.1.0-unknown"),
            ),
        ];
        for (name, version, bin, spec) in main_cases {
            let fields = MainManifest {
                name: &name,
                version: &version,
                bin: &bin,
                dependency: &spec,
            };
            write_main_manifest(&fixture.package_root, platform, fields);
            assert_eq!(
                class(&fixture),
                CodexUnixEntrypoint::Rejected,
                "{name} {version} {bin}"
            );
        }
        // An npm-normalized declaration is the same entry.
        write_main_manifest(
            &fixture.package_root,
            platform,
            MainManifest {
                name: CODEX_PACKAGE_NAME,
                version: VERSION,
                bin: "./bin/codex.js",
                dependency: &dependency,
            },
        );
        assert_eq!(class(&fixture), resolved(&fixture));
        // Package data is read only below the bound.
        fs::write(
            fixture.package_root.join("package.json"),
            vec![b' '; MAX_PACKAGE_JSON_BYTES as usize + 1],
        )
        .unwrap();
        assert_eq!(class(&fixture), CodexUnixEntrypoint::Rejected);
        cleanup(&root);
    }

    #[test]
    fn missing_executable_bits_and_non_native_images_are_rejected() {
        let Some(platform) = host_platform() else {
            return;
        };
        let root = temporary_root("codex-images");
        let fixture = install(&root, true, platform);
        fs::set_permissions(&fixture.native, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            class(&fixture),
            CodexUnixEntrypoint::Rejected,
            "not executable"
        );
        fs::set_permissions(&fixture.native, fs::Permissions::from_mode(0o755)).unwrap();
        // A script with executable bits is still not a native image.
        fs::write(&fixture.native, b"#!/bin/sh\nexit 0\n").unwrap();
        assert_eq!(class(&fixture), CodexUnixEntrypoint::Rejected, "script");
        // Another platform's native magic is not this host's native image.
        let foreign = if platform.os == "darwin" {
            ELF_MAGIC.to_vec()
        } else {
            [0xcf, 0xfa, 0xed, 0xfe].to_vec()
        };
        fs::write(&fixture.native, foreign).unwrap();
        assert_eq!(
            class(&fixture),
            CodexUnixEntrypoint::Rejected,
            "foreign magic"
        );
        fs::write(&fixture.native, b"").unwrap();
        assert_eq!(class(&fixture), CodexUnixEntrypoint::Rejected, "empty");
        fs::write(&fixture.native, native_bytes(platform)).unwrap();
        assert_eq!(class(&fixture), resolved(&fixture));
        cleanup(&root);
    }

    #[test]
    fn javascript_native_and_shell_candidates_keep_their_admission_class() {
        let Some(platform) = host_platform() else {
            return;
        };
        let root = temporary_root("codex-class");
        let fixture = install(&root, true, platform);
        // Arbitrary JavaScript and Node wrappers never reach the executable check.
        let javascript = root.join("codex.js");
        fs::write(
            &javascript,
            b"#!/usr/bin/env node\nconsole.log('wrapper')\n",
        )
        .unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&javascript),
            CodexUnixEntrypoint::Rejected
        );
        let node_wrapper = root.join("codex-node");
        fs::write(
            &node_wrapper,
            b"#!/usr/bin/env node\nconsole.log('wrapper')\n",
        )
        .unwrap();
        fs::set_permissions(&node_wrapper, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&node_wrapper),
            CodexUnixEntrypoint::Rejected
        );
        // A Node interpreter later in the bounded line is still a wrapper: the whole
        // line is inspected, not only the first few tokens.
        let late_node = root.join("codex-late-node");
        fs::write(
            &late_node,
            b"#!/usr/bin/env A=1 B=2 C=3 D=4 E=5 F=6 G=7 node\nconsole.log('wrapper')\n",
        )
        .unwrap();
        fs::set_permissions(&late_node, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&late_node),
            CodexUnixEntrypoint::Rejected
        );
        // A line running past the bounded prefix is never assumed to be safe.
        let long_shebang = root.join("codex-long-shebang");
        let mut long = b"#!".to_vec();
        long.resize(MAX_SHEBANG_BYTES as usize + 8, b' ');
        long.extend_from_slice(b"node\n");
        fs::write(&long_shebang, long).unwrap();
        fs::set_permissions(&long_shebang, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&long_shebang),
            CodexUnixEntrypoint::Rejected
        );
        // The same late-token shell stub is still only a wrapper candidate.
        let late_shell = root.join("codex-late-shell");
        fs::write(&late_shell, b"#!/bin/sh A=1 B=2 C=3 D=4 E=5 F=6 G=7\n").unwrap();
        fs::set_permissions(&late_shell, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&late_shell),
            CodexUnixEntrypoint::NotNpmWrapper
        );
        // A shell stub and a direct native outside the package keep the historical
        // executable check that discovery already owns.
        let shell_stub = root.join("codex");
        fs::write(&shell_stub, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&shell_stub, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&shell_stub),
            CodexUnixEntrypoint::NotNpmWrapper
        );
        let direct_native = root.join("codex-native");
        fs::write(&direct_native, native_bytes(platform)).unwrap();
        fs::set_permissions(&direct_native, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&direct_native),
            CodexUnixEntrypoint::NotNpmWrapper
        );
        // The admitted native is a fixed point: the catalog re-resolves exactly
        // this path, so it must classify as its own canonical native.
        assert_eq!(
            inspect_codex_npm_entrypoint(&fixture.native),
            resolved(&fixture)
        );
        assert_eq!(
            inspect_codex_npm_entrypoint(&fixture.package_root.join("bin/codex")),
            CodexUnixEntrypoint::Rejected
        );
        // The hoisted placement is the same kind of fixed point.
        let hoisted = temporary_root("codex-hoisted-direct");
        let hoisted_fixture = install(&hoisted, false, platform);
        assert_eq!(
            inspect_codex_npm_entrypoint(&hoisted_fixture.native),
            CodexUnixEntrypoint::ResolvedNpmNative(hoisted_fixture.native.clone())
        );
        // Unknown paths stay wrappers, so the catalog reports them as missing.
        assert_eq!(
            inspect_codex_npm_entrypoint(&root.join("missing")),
            CodexUnixEntrypoint::NotNpmWrapper
        );
        cleanup(&hoisted);
        cleanup(&root);
    }

    #[test]
    fn the_declared_platform_placement_is_authoritative_and_missing_pieces_are_rejected() {
        let Some(platform) = host_platform() else {
            return;
        };
        // A valid nested placement resolves; an invalid one never falls back to a
        // valid hoisted placement.
        let root = temporary_root("codex-authoritative");
        let fixture = install(&root, true, platform);
        let hoisted_root = platform_root_for(&root, false, platform);
        let hoisted_native = hoisted_root
            .join("vendor")
            .join(platform.triple)
            .join("bin")
            .join("codex");
        fs::create_dir_all(hoisted_native.parent().unwrap()).unwrap();
        fs::write(&hoisted_native, native_bytes(platform)).unwrap();
        fs::set_permissions(&hoisted_native, fs::Permissions::from_mode(0o755)).unwrap();
        write_platform_manifest(
            &hoisted_root,
            CODEX_PACKAGE_NAME,
            &platform_version(platform),
            platform.os,
            platform.cpu,
        );
        fs::remove_dir_all(&fixture.platform_root).unwrap();
        assert_eq!(
            class(&fixture),
            CodexUnixEntrypoint::ResolvedNpmNative(hoisted_native.canonicalize().unwrap())
        );
        fs::create_dir_all(fixture.platform_root.join("vendor")).unwrap();
        write_platform_manifest(
            &fixture.platform_root,
            CODEX_PACKAGE_NAME,
            "9.9.9",
            platform.os,
            platform.cpu,
        );
        assert_eq!(
            class(&fixture),
            CodexUnixEntrypoint::Rejected,
            "nested is authoritative"
        );
        // No declared platform package and no official entrypoint are both rejected.
        let missing = temporary_root("codex-missing");
        let missing_fixture = install(&missing, true, platform);
        fs::remove_dir_all(&missing_fixture.platform_root).unwrap();
        assert_eq!(class(&missing_fixture), CodexUnixEntrypoint::Rejected);
        fs::remove_file(&missing_fixture.entrypoint).unwrap();
        assert_eq!(class(&missing_fixture), CodexUnixEntrypoint::Rejected);
        cleanup(&missing);
        cleanup(&root);
    }

    #[test]
    fn the_admitted_vendor_native_reinspects_to_itself_in_both_placements() {
        let Some(platform) = host_platform() else {
            return;
        };
        for nested in [true, false] {
            let root = temporary_root("codex-vendor-fixed-point");
            let fixture = install(&root, nested, platform);
            // The catalog re-resolves the advertised native, so the entry, the native
            // and the npm bin shim must all report the same canonical path.
            assert_eq!(class(&fixture), resolved(&fixture), "nested={nested}");
            assert_eq!(
                inspect_codex_npm_entrypoint(&fixture.native),
                resolved(&fixture),
                "nested={nested}"
            );
            let shim = root.join("bin/codex");
            fs::create_dir_all(shim.parent().unwrap()).unwrap();
            symlink(&fixture.entrypoint, &shim).unwrap();
            assert_eq!(inspect_codex_npm_entrypoint(&shim), resolved(&fixture));
            cleanup(&root);
        }
    }

    #[test]
    fn vendor_native_reinspection_rejects_tampered_foreign_and_missing_packages() {
        let Some(platform) = host_platform() else {
            return;
        };
        let root = temporary_root("codex-vendor-negative");
        let fixture = install(&root, true, platform);
        let native = fixture.native.clone();
        let dependency = platform_dependency(platform);
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // Both manifests are re-read when the native itself is inspected.
        let main_cases = [
            (
                "@example/not-codex".to_owned(),
                VERSION.to_owned(),
                CODEX_ENTRY_SCRIPT.to_owned(),
                dependency.clone(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                "0.170.0".to_owned(),
                CODEX_ENTRY_SCRIPT.to_owned(),
                dependency.clone(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                VERSION.to_owned(),
                "bin/other.js".to_owned(),
                dependency.clone(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                VERSION.to_owned(),
                CODEX_ENTRY_SCRIPT.to_owned(),
                format!("{}{}", CODEX_PLATFORM_DEPENDENCY_PREFIX, "0.1.0-unknown"),
            ),
        ];
        for (name, version, bin, spec) in main_cases {
            let fields = MainManifest {
                name: &name,
                version: &version,
                bin: &bin,
                dependency: &spec,
            };
            write_main_manifest(&fixture.package_root, platform, fields);
            assert_eq!(
                inspect_codex_npm_entrypoint(&native),
                CodexUnixEntrypoint::Rejected,
                "{name} {version} {bin}"
            );
        }
        write_main_manifest(
            &fixture.package_root,
            platform,
            MainManifest {
                name: CODEX_PACKAGE_NAME,
                version: VERSION,
                bin: CODEX_ENTRY_SCRIPT,
                dependency: dependency.as_str(),
            },
        );
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // Platform identity, version, os and cpu are re-read as well.
        let platform_cases = [
            (
                format!("{}-{}", CODEX_PACKAGE_NAME, platform.platform),
                platform_version(platform),
                platform.os.to_owned(),
                platform.cpu.to_owned(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                "0.170.0".to_owned(),
                platform.os.to_owned(),
                platform.cpu.to_owned(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                platform_version(platform),
                "win32".to_owned(),
                platform.cpu.to_owned(),
            ),
            (
                CODEX_PACKAGE_NAME.to_owned(),
                platform_version(platform),
                platform.os.to_owned(),
                "x86".to_owned(),
            ),
        ];
        for (name, version, os, cpu) in platform_cases {
            write_platform_manifest(&fixture.platform_root, &name, &version, &os, &cpu);
            assert_eq!(
                inspect_codex_npm_entrypoint(&native),
                CodexUnixEntrypoint::Rejected,
                "{name} {version}"
            );
        }
        write_platform_manifest(
            &fixture.platform_root,
            CODEX_PACKAGE_NAME,
            &platform_version(platform),
            platform.os,
            platform.cpu,
        );
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // A missing platform manifest is terminal, never a different native.
        fs::remove_file(fixture.platform_root.join("package.json")).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&native),
            CodexUnixEntrypoint::Rejected
        );
        write_platform_manifest(
            &fixture.platform_root,
            CODEX_PACKAGE_NAME,
            &platform_version(platform),
            platform.os,
            platform.cpu,
        );
        // Both manifests are bounded package data on the native path as well: absent,
        // oversized and symlinked inputs are refused, and every restore re-admits the
        // native so each case isolates exactly one cause.
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        let manifests = root.join("manifests");
        let main_backup = manifests.join("main/package.json");
        let platform_backup = manifests.join("platform/package.json");
        fs::create_dir_all(manifests.join("main")).unwrap();
        fs::create_dir_all(manifests.join("platform")).unwrap();
        write_main_manifest(
            &manifests.join("main"),
            platform,
            MainManifest {
                name: CODEX_PACKAGE_NAME,
                version: VERSION,
                bin: CODEX_ENTRY_SCRIPT,
                dependency: dependency.as_str(),
            },
        );
        write_platform_manifest(
            &manifests.join("platform"),
            CODEX_PACKAGE_NAME,
            &platform_version(platform),
            platform.os,
            platform.cpu,
        );
        let main_manifest = fixture.package_root.join("package.json");
        let platform_manifest = fixture.platform_root.join("package.json");
        // 1. Main manifest missing.
        fs::remove_file(&main_manifest).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&native),
            CodexUnixEntrypoint::Rejected
        );
        fs::copy(&main_backup, &main_manifest).unwrap();
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // 2. Main manifest beyond the bound.
        fs::write(
            &main_manifest,
            vec![b' '; MAX_PACKAGE_JSON_BYTES as usize + 1],
        )
        .unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&native),
            CodexUnixEntrypoint::Rejected
        );
        fs::copy(&main_backup, &main_manifest).unwrap();
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // 3. Main manifest symlinked onto valid data.
        fs::remove_file(&main_manifest).unwrap();
        symlink(&main_backup, &main_manifest).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&native),
            CodexUnixEntrypoint::Rejected
        );
        fs::remove_file(&main_manifest).unwrap();
        fs::copy(&main_backup, &main_manifest).unwrap();
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // 4. Platform manifest beyond the bound.
        fs::write(
            &platform_manifest,
            vec![b' '; MAX_PACKAGE_JSON_BYTES as usize + 1],
        )
        .unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&native),
            CodexUnixEntrypoint::Rejected
        );
        fs::copy(&platform_backup, &platform_manifest).unwrap();
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // 5. Platform manifest symlinked onto valid data.
        fs::remove_file(&platform_manifest).unwrap();
        symlink(&platform_backup, &platform_manifest).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&native),
            CodexUnixEntrypoint::Rejected
        );
        fs::remove_file(&platform_manifest).unwrap();
        fs::copy(&platform_backup, &platform_manifest).unwrap();
        assert_eq!(inspect_codex_npm_entrypoint(&native), resolved(&fixture));
        // Only the exact host vendor file is admissible. A neighbouring binary and a
        // foreign vendor triple below the same package stay rejected.
        let sibling = fixture
            .platform_root
            .join("vendor")
            .join(platform.triple)
            .join("bin")
            .join("codex-copy");
        fs::write(&sibling, native_bytes(platform)).unwrap();
        fs::set_permissions(&sibling, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&sibling),
            CodexUnixEntrypoint::Rejected
        );
        // A symlink inside the same package whose target is the admitted native is
        // still not the exact vendor placement, and is never a reason to admit it.
        let sibling_link = fixture
            .platform_root
            .join("vendor")
            .join(platform.triple)
            .join("bin")
            .join("codex2");
        symlink(&native, &sibling_link).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&sibling_link),
            CodexUnixEntrypoint::Rejected
        );
        // The foreign triple must differ from this host triple, otherwise the
        // negative would overwrite the real native on x86_64 macOS.
        let foreign_triple = if platform.triple == "x86_64-apple-darwin" {
            "aarch64-apple-darwin"
        } else {
            "x86_64-apple-darwin"
        };
        assert_ne!(foreign_triple, platform.triple);
        let foreign = fixture
            .platform_root
            .join("vendor")
            .join(foreign_triple)
            .join("bin")
            .join("codex");
        fs::create_dir_all(foreign.parent().unwrap()).unwrap();
        fs::write(&foreign, native_bytes(platform)).unwrap();
        fs::set_permissions(&foreign, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&foreign),
            CodexUnixEntrypoint::Rejected
        );
        // The hoisted placement is held to the same standard.
        let hoisted = temporary_root("codex-vendor-negative-hoisted");
        let hoisted_fixture = install(&hoisted, false, platform);
        assert_eq!(
            inspect_codex_npm_entrypoint(&hoisted_fixture.native),
            resolved(&hoisted_fixture)
        );
        let hoisted_link = hoisted_fixture
            .platform_root
            .join("vendor")
            .join(platform.triple)
            .join("bin")
            .join("codex2");
        symlink(&hoisted_fixture.native, &hoisted_link).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&hoisted_link),
            CodexUnixEntrypoint::Rejected
        );
        write_platform_manifest(
            &hoisted_fixture.platform_root,
            CODEX_PACKAGE_NAME,
            "9.9.9",
            platform.os,
            platform.cpu,
        );
        assert_eq!(
            inspect_codex_npm_entrypoint(&hoisted_fixture.native),
            CodexUnixEntrypoint::Rejected
        );
        cleanup(&hoisted);
        cleanup(&root);
    }

    #[test]
    fn a_symlinked_vendor_component_never_falls_back_to_a_standalone_native() {
        let Some(platform) = host_platform() else {
            return;
        };
        let root = temporary_root("codex-vendor-escape");
        let fixture = install(&root, true, platform);
        // The same bytes standing alone outside every package are only a wrapper.
        let outside = temporary_root("codex-vendor-outside");
        let outside_native = outside
            .join("vendor")
            .join(platform.triple)
            .join("bin")
            .join("codex");
        fs::create_dir_all(outside_native.parent().unwrap()).unwrap();
        fs::write(&outside_native, native_bytes(platform)).unwrap();
        fs::set_permissions(&outside_native, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&outside_native),
            CodexUnixEntrypoint::NotNpmWrapper
        );
        // Reaching it through a symlinked package component stays rejected: the
        // requested lexical path is inside a recognized platform package, so
        // canonicalization cannot demote it to an ordinary wrapper.
        fs::rename(
            fixture.platform_root.join("vendor"),
            fixture.platform_root.join("vendor-real"),
        )
        .unwrap();
        symlink(
            &outside.join("vendor"),
            fixture.platform_root.join("vendor"),
        )
        .unwrap();
        assert_eq!(
            inspect_codex_npm_entrypoint(&fixture.native),
            CodexUnixEntrypoint::Rejected
        );
        // The official JavaScript entrypoint is refused for the same reason.
        assert_eq!(class(&fixture), CodexUnixEntrypoint::Rejected);
        cleanup(&outside);
        cleanup(&root);
    }
}
