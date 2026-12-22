//! Live files from a local, explicitly bound thread workspace. A path supplied by a caller is
//! never a root. Quick Chat's shared parent is not a file capability.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    ffi::OsStr,
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
};

use super::pptx_preview;
use crate::{camp_id::ThreadId, db::Database, git, local_attachment_snapshot as snapshot};

const MAX_FILE: u64 = 16 * 1024 * 1024;
const MAX_TEXT: u64 = 1024 * 1024;
const MAX_VISITS: usize = 2048;
const MAX_DEPTH: usize = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Input {
    pub thread_id: ThreadId,
    pub relative_path: Option<String>,
    #[serde(default)]
    pub download: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Binding {
    directory: PathBuf,
    quick: bool,
    isolated: bool,
}

pub(crate) fn binding(db: &Database, id: &ThreadId) -> Result<Binding> {
    let (kind, path, shared): (String, String, bool) = db
        .connection()
        .query_row(
            "SELECT c.project_binding_kind,c.project_path,
         EXISTS(SELECT 1 FROM camp p WHERE p.id<>c.id AND p.project_path=c.project_path)
         FROM camp c WHERE c.id=?1 AND c.deletion_operation_id IS NULL",
            [id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .context("thread_workspace_unavailable")?;
    ensure!(
        kind == "directory" || kind == "quick_chat",
        "thread_workspace_unavailable"
    );
    Ok(Binding {
        directory: path.into(),
        quick: kind == "quick_chat",
        isolated: shared || kind == "quick_chat",
    })
}

fn safe_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 240
        && !s.starts_with('.')
        && !s.starts_with('~')
        && !s.ends_with([' ', '.'])
        && !s.contains(['/', '\\', ':'])
        && !s.chars().any(char::is_control)
        && !matches!(
            s.to_ascii_lowercase().as_str(),
            "node_modules"
                | "target"
                | "vendor"
                | "secrets"
                | "credentials"
                | "credentials.json"
                | "id_rsa"
                | "id_ed25519"
                | "desktop.ini"
        )
        && !matches!(
            s.rsplit('.')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str(),
            "pem" | "pfx" | "p12" | "key" | "kdbx" | "sqlite" | "sqlite3" | "db"
        )
        && snapshot::validate_runtime_safe_leaf(s).is_ok()
}
fn relative_parts(s: &str) -> Result<Vec<&str>> {
    let parts: Vec<_> = s.split('/').collect();
    ensure!(
        s.len() <= 1536 && parts.len() <= MAX_DEPTH && parts.iter().all(|p| safe_name(p)),
        "invalid_workspace_path"
    );
    Ok(parts)
}
fn kind(ext: &str) -> &'static str {
    match ext {
        "xlsx" | "xls" | "csv" | "tsv" => "xlsx",
        "docx" => "docx",
        "pptx" => "pptx",
        "pdf" => "pdf",
        "html" | "htm" => "html",
        "md" | "markdown" => "markdown",
        "png" | "jpg" | "jpeg" | "gif" | "webp" => "image",
        "txt" | "rs" | "js" | "ts" | "tsx" | "jsx" | "css" | "py" | "go" | "json" | "yaml"
        | "yml" | "toml" | "xml" | "sh" => "code",
        _ => "binary",
    }
}
fn extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_ascii_lowercase()
}
#[cfg(unix)]
fn child_entry(dir: &File, name: &OsStr, directory: bool, _reject_hidden: bool) -> Result<File> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::ffi::OsStrExt,
    };
    let name = std::ffi::CString::new(name.as_bytes())?;
    let flags = libc::O_RDONLY
        | libc::O_CLOEXEC
        | libc::O_NOFOLLOW
        | libc::O_NONBLOCK
        | if directory { libc::O_DIRECTORY } else { 0 };
    // SAFETY: name is terminated and dir remains live; the returned fd has exactly one owner.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
#[cfg(windows)]
fn child_entry(dir: &File, name: &OsStr, directory: bool, reject_hidden: bool) -> Result<File> {
    use crate::platform::windows_file_tree::{
        NodeKind, inspect_node, open_child_without_following,
    };
    let file = open_child_without_following(dir, name)?;
    let info = inspect_node(&file)?;
    if reject_hidden {
        ensure!(
            info.fingerprint.attributes & 0x6 == 0,
            "hidden_workspace_entry"
        );
    }
    ensure!(
        !directory || info.kind == NodeKind::Directory,
        "invalid_workspace_directory"
    );
    Ok(file)
}
fn child(dir: &File, name: &OsStr, directory: bool) -> Result<File> {
    child_entry(dir, name, directory, true)
}
fn is_not_found(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    })
}
fn open_directory(path: &Path) -> Result<File> {
    ensure!(path.is_absolute(), "invalid_workspace_root");
    let mut anchor = PathBuf::new();
    let mut names = Vec::new();
    for part in path.components() {
        match part {
            Component::Prefix(p) => anchor.push(p.as_os_str()),
            Component::RootDir => anchor.push(part.as_os_str()),
            Component::Normal(name) => names.push(name),
            _ => anyhow::bail!("invalid_workspace_root"),
        }
    }
    #[cfg(unix)]
    let mut dir = File::open(anchor)?;
    #[cfg(windows)]
    let mut dir = crate::platform::windows_file_tree::open_volume_root_for_traversal(&anchor)?;
    for name in names {
        // System ancestors such as C:\Users\<user>\AppData carry FILE_ATTRIBUTE_HIDDEN on Windows;
        // enforce hidden-entry filtering only inside the workspace root, never on ancestor hops.
        dir = child_entry(&dir, name, true, false)?;
    }
    Ok(dir)
}
fn regular(file: &File) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.nlink() == 1,
            "invalid_workspace_file"
        );
    }
    #[cfg(windows)]
    {
        use crate::platform::windows_file_tree::{NodeKind, inspect_node};
        let meta = inspect_node(file)?;
        ensure!(
            meta.kind == NodeKind::RegularFile && meta.number_of_links == 1,
            "invalid_workspace_file"
        );
    }
    Ok(())
}
#[cfg(windows)]
fn names(dir: &File, limit: usize) -> Result<Vec<std::ffi::OsString>> {
    crate::platform::windows_file_tree::read_directory_names(dir, limit)
}
#[cfg(unix)]
fn names(dir: &File, limit: usize) -> Result<Vec<std::ffi::OsString>> {
    use std::os::{fd::IntoRawFd, unix::ffi::OsStringExt};
    let fd = dir.try_clone()?.into_raw_fd();
    // SAFETY: fdopendir takes the duplicated descriptor on success; this stream owns it.
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(fd);
        }
        return Err(err.into());
    }
    struct Stream(*mut libc::DIR);
    impl Drop for Stream {
        fn drop(&mut self) {
            unsafe {
                libc::closedir(self.0);
            }
        }
    }
    let stream = Stream(stream);
    let mut result = Vec::new();
    loop {
        let ent = unsafe { libc::readdir(stream.0) };
        if ent.is_null() {
            break;
        }
        let bytes = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) }.to_bytes();
        if bytes != b"." && bytes != b".." {
            ensure!(result.len() < limit, "workspace_directory_too_large");
            result.push(std::ffi::OsString::from_vec(bytes.to_vec()));
        }
    }
    result.sort();
    Ok(result)
}

fn list(
    dir: &File,
    prefix: &str,
    depth: usize,
    budget: &mut usize,
    rows: &mut Vec<Value>,
) -> Result<()> {
    if depth >= MAX_DEPTH {
        return Ok(());
    }
    let entries = names(dir, *budget)?;
    *budget -= entries.len();
    for name in entries {
        let Some(s) = name.to_str().filter(|s| safe_name(s)) else {
            continue;
        };
        let rel = if prefix.is_empty() {
            s.to_owned()
        } else {
            format!("{prefix}/{s}")
        };
        if let Ok(d) = child(dir, &name, true) {
            list(&d, &rel, depth + 1, budget, rows)?;
            continue;
        }
        let Ok(f) = child(dir, &name, false) else {
            continue;
        };
        if regular(&f).is_err() {
            continue;
        }
        let meta = f.metadata()?;
        let Ok(time) = meta.modified() else {
            continue;
        };
        let stamp: chrono::DateTime<chrono::Utc> = time.into();
        let ext = extension(s);
        rows.push(
            json!({"relativePath":rel,"fileName":s,"byteSize":meta.len(),
            "modifiedAt":stamp.to_rfc3339_opts(chrono::SecondsFormat::Nanos,true),
            "extension":ext,"previewKind":kind(&ext)}),
        );
    }
    Ok(())
}

pub(crate) fn handle(
    binding: Binding,
    data: &Path,
    input: Input,
    member: bool,
    listing: bool,
) -> Result<Value> {
    let canonical = git::validate_workspace_directory(&binding.directory, data, binding.quick)
        .map_err(|_| anyhow::anyhow!("thread_workspace_unavailable"))?;
    ensure!(
        git::persisted_workspace_path_matches_canonical(&binding.directory, &canonical),
        "workspace_binding_changed"
    );
    if binding.quick {
        ensure!(
            canonical == std::fs::canonicalize(data)?.join("quick-chat"),
            "invalid_quick_chat_binding"
        );
    } else {
        let private = std::fs::canonicalize(data)?;
        ensure!(
            !private.starts_with(&canonical),
            "workspace_overlaps_private_data"
        );
        if member {
            ensure!(
                data.file_name() == Some(OsStr::new("core")),
                "tenant_workspace_required"
            );
            let tenant = data
                .parent()
                .context("tenant_workspace_required")?
                .join("workspaces");
            let parent = std::fs::canonicalize(&tenant)?;
            ensure!(
                git::persisted_workspace_path_matches_canonical(&tenant, &parent)
                    && canonical.starts_with(parent),
                "tenant_workspace_required"
            );
        }
    }
    let per_thread = canonical.join(input.thread_id.as_str());
    let (root, dir) = if binding.isolated {
        match open_directory(&per_thread) {
            Ok(dir) => (per_thread, dir),
            Err(err) if is_not_found(&err) => match open_directory(&canonical) {
                Ok(dir) => (canonical, dir),
                Err(e2) if listing && is_not_found(&e2) => {
                    return Ok(json!([]));
                }
                Err(_) => anyhow::bail!("thread_workspace_unavailable"),
            },
            Err(_) => anyhow::bail!("thread_workspace_unavailable"),
        }
    } else {
        let dir = open_directory(&canonical)
            .map_err(|_| anyhow::anyhow!("thread_workspace_unavailable"))?;
        (canonical, dir)
    };
    if listing {
        ensure!(
            input.relative_path.is_none() && !input.download,
            "invalid_workspace_query"
        );
        let mut rows = Vec::new();
        let mut budget = MAX_VISITS;
        list(&dir, "", 0, &mut budget, &mut rows)?;
        rows.sort_by(|a, b| {
            b["modifiedAt"]
                .as_str()
                .cmp(&a["modifiedAt"].as_str())
                .then_with(|| a["relativePath"].as_str().cmp(&b["relativePath"].as_str()))
        });
        rows.truncate(256);
        return Ok(Value::Array(rows));
    }
    let relative = input
        .relative_path
        .as_deref()
        .context("invalid_workspace_path")?;
    let parts = relative_parts(relative)?;
    let canonical_file =
        std::fs::canonicalize(root.join(relative)).context("workspace_file_unavailable")?;
    ensure!(canonical_file.starts_with(&root), "invalid_workspace_path");
    // This canonical comparison is not the final authority: every component is reopened
    // without following links relative to the already-retained root handle below.
    let (leaf, parents) = parts.split_last().context("invalid_workspace_path")?;
    let mut parent = dir;
    for part in parents {
        parent = child(&parent, OsStr::new(part), true).context("workspace_file_unavailable")?;
    }
    let file = child(&parent, OsStr::new(leaf), false).context("workspace_file_unavailable")?;
    regular(&file)?;
    let before = snapshot::observe_open_file(&file)?;
    let ext = extension(leaf);
    let k = kind(&ext);
    let cap = if !input.download && matches!(k, "html" | "code" | "markdown") {
        MAX_TEXT
    } else {
        MAX_FILE
    };
    ensure!(before.byte_size() <= cap, "workspace_file_too_large");
    let mut bytes = Vec::with_capacity(before.byte_size() as usize);
    (&file).take(cap + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == before.byte_size() && snapshot::observe_open_file(&file)? == before,
        "workspace_file_changed"
    );
    let mut out = json!({"fileName":leaf,"byteSize":bytes.len()});
    if input.download {
        out["kind"] = json!("download");
        out["bytesBase64"] = json!(STANDARD.encode(bytes));
        return Ok(out);
    }
    out["kind"] = json!(k);
    match k {
        "pptx" => {
            let mut pages = pptx_preview::render_pptx_preview(&bytes);
            if pages.error.is_some() {
                pages.error = Some("Presentation conversion failed".into());
            }
            out["preview"] = serde_json::to_value(pages)?;
        }
        "docx" => match pptx_preview::render_docx_pdf(&bytes) {
            pptx_preview::OfficePdfPreview::Ready(pdf) => {
                out["kind"] = json!("pdf");
                out["convertedFrom"] = json!("docx");
                out["bytesBase64"] = json!(STANDARD.encode(pdf));
            }
            pptx_preview::OfficePdfPreview::MissingDependency(_) => {
                anyhow::bail!("office_converter_missing")
            }
            pptx_preview::OfficePdfPreview::Failed(_) => anyhow::bail!("office_conversion_failed"),
        },
        "xlsx" | "image" | "pdf" => {
            out["bytesBase64"] = json!(STANDARD.encode(bytes));
            if k == "xlsx" {
                out["format"] = json!(ext);
            }
            if k == "image" {
                out["mediaType"] = json!(format!(
                    "image/{}",
                    if ext == "jpg" { "jpeg" } else { &ext }
                ));
            }
        }
        "html" | "code" | "markdown" => {
            let text = String::from_utf8(bytes).context("workspace_text_not_utf8")?;
            ensure!(!text.contains('\0'), "workspace_not_text");
            if k != "html" {
                out["kind"] = json!("text");
            }
            out["text"] = json!(text);
        }
        _ => anyhow::bail!("workspace_preview_unavailable"),
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_quick_chat_lists_previews_and_downloads_only_its_files() {
        let data = std::env::temp_dir().join(format!("loom-thread-files-{}", uuid::Uuid::new_v4()));
        let id = ThreadId::new();
        let shared = data.join("quick-chat");
        let own = shared.join(id.as_str());
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(shared.join("unassigned.csv"), "old,shared").unwrap();
        std::fs::write(own.join("report.csv"), "A,B\n1,2").unwrap();
        let root = std::fs::canonicalize(&shared).unwrap();
        let run = |path: Option<&str>, download| {
            handle(
                Binding {
                    directory: root.clone(),
                    quick: true,
                    isolated: true,
                },
                &data,
                Input {
                    thread_id: id.clone(),
                    relative_path: path.map(str::to_owned),
                    download,
                },
                false,
                path.is_none(),
            )
            .unwrap()
        };
        let items = run(None, false);
        assert_eq!(items.as_array().unwrap().len(), 1);
        assert_eq!(items[0]["relativePath"], "report.csv");
        assert_eq!(items[0]["previewKind"], "xlsx");
        let view = run(Some("report.csv"), false);
        assert_eq!(view["format"], "csv");
        let source = run(Some("report.csv"), true);
        assert_eq!(source["kind"], "download");
        assert_eq!(source["bytesBase64"], view["bytesBase64"]);
        assert_eq!(
            STANDARD
                .decode(source["bytesBase64"].as_str().unwrap())
                .unwrap(),
            b"A,B\n1,2"
        );
        std::fs::remove_dir_all(data).unwrap();
    }
}
