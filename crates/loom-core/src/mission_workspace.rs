//! Core-owned persistent Mission worktrees and current net changes. No Agent-reported patches.
use crate::runtime_probe_process::{
    BoundedCommandOutput, ProbeCommandLimits, run_bounded_command_with_input,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::process::Command;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionWorkspace {
    pub id: String,
    pub mission_id: String,
    #[serde(rename = "threadId", alias = "campId")]
    pub camp_id: String,
    pub execution_host_id: String,
    pub source_directory: String,
    pub repository_root: String,
    pub git_common_dir: String,
    pub worktree_path: String,
    pub working_directory: String,
    pub base_branch: Option<String>,
    #[serde(rename = "managedBranch")]
    pub branch: String,
    pub base_sha: String,
    #[serde(skip)]
    pub preparation_token: String,
    #[serde(skip)]
    pub preparation_kind: String,
    #[serde(skip)]
    pub generation: i64,
    pub state: String,
    #[serde(skip)]
    pub cleanup_command_id: Option<String>,
    #[serde(skip)]
    pub cleanup_expected_branch_oid: Option<String>,
    pub cleanup_worktree_removed: bool,
    pub cleanup_branch_removed: bool,
    pub diagnostic: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MissionWorkspaceCleanupProjection {
    pub state: String,
    pub worktree_removed: bool,
    pub branch_removed: bool,
    pub diagnostic: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MissionCheckoutState {
    Branch { branch: String, head: String },
    Detached { head: String },
    Unavailable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionWorkspaceChangesView {
    pub checkout_state: MissionCheckoutState,
    pub view_id: Option<String>,
    pub files: Option<Vec<MissionChangedFile>>,
    pub diff_error: Option<String>,
}

impl MissionWorkspace {
    pub fn cleanup_finished(&self) -> bool {
        self.cleanup_worktree_removed && self.cleanup_branch_removed
    }

    pub fn managed_resources_remain(&self) -> bool {
        !self.cleanup_finished()
    }
}
#[derive(Debug, Clone)]
pub struct GitRepository {
    pub root: PathBuf,
    pub common_dir: PathBuf,
    pub base_branch: Option<String>,
    pub base_sha: String,
    pub relative_directory: PathBuf,
}
#[derive(Debug, Clone)]
pub struct MissionGit {
    executable: PathBuf,
    /// Child preparation/inspection shares one short budget across every Git probe.
    child_deadline: Option<Instant>,
    #[cfg(test)]
    invocations: Arc<std::sync::Mutex<Vec<Vec<String>>>>,
}

#[derive(Debug)]
pub(crate) struct MissionDiffMetadata {
    checkout_state: MissionCheckoutState,
    index: PathBuf,
    shared_index: Option<PathBuf>,
}

#[derive(Debug)]
pub(crate) struct VerifiedWorktreeCleanup {
    target_present: bool,
    admin_dir: Option<PathBuf>,
    stale_registrations: Vec<PathBuf>,
    staging_root: Option<PathBuf>,
    staging_checkout_present: bool,
    managed_reference: String,
    managed_branch_oid: Option<String>,
}

impl VerifiedWorktreeCleanup {
    pub(crate) fn target_present(&self) -> bool {
        self.target_present
    }

    pub(crate) fn requires_managed_branch(&self) -> bool {
        self.staging_checkout_present
    }

    pub(crate) fn managed_reference(&self) -> &str {
        &self.managed_reference
    }

    pub(crate) fn managed_branch_oid(&self) -> Option<&str> {
        self.managed_branch_oid.as_deref()
    }

    pub(crate) fn owned_worktree_intact(&self, workspace: &MissionWorkspace) -> bool {
        self.target_present
            && self.admin_dir.as_deref().is_some_and(|admin_dir| {
                MissionGit::verify_cleanup_filesystem_identity(workspace, admin_dir).is_ok()
            })
    }
}

#[derive(Debug)]
pub(crate) struct CleanupRefusal {
    code: &'static str,
    detail: Option<String>,
}

impl CleanupRefusal {
    fn new(code: &'static str, detail: Option<String>) -> Self {
        Self { code, detail }
    }

    pub(crate) fn code(&self) -> &'static str {
        self.code
    }
}

impl std::fmt::Display for CleanupRefusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code)?;
        if let Some(detail) = self.detail.as_deref().filter(|detail| !detail.is_empty()) {
            write!(formatter, ": {detail}")?;
        }
        Ok(())
    }
}

impl std::error::Error for CleanupRefusal {}

#[derive(Debug)]
struct CleanupGitObservation {
    root: PathBuf,
    admin_dir: PathBuf,
    common_dir: PathBuf,
    head_oid: String,
    managed_branch_oid: Option<String>,
    checkout_reference: Option<String>,
}

fn git_compatible_path(path: &Path) -> &Path {
    #[cfg(windows)]
    {
        dunce::simplified(path)
    }
    #[cfg(not(windows))]
    {
        path
    }
}

impl MissionGit {
    pub fn new(executable: PathBuf) -> Result<Self> {
        ensure!(
            executable.is_absolute() && executable.is_file(),
            "mission.git_unavailable"
        );
        Ok(Self {
            executable,
            child_deadline: None,
            #[cfg(test)]
            invocations: Arc::new(std::sync::Mutex::new(Vec::new())),
        })
    }

    /// Resolve the one Git executable this process already trusts, through the same captured
    /// PATH every Runtime command uses. A child helper needs no Core handle, no database and
    /// no working-directory lookup; an untrusted or missing Git fails closed.
    pub fn discover() -> Result<Self> {
        let executable = crate::runtime_discovery::resolve_active_command_path("git")
            .context("pi.subagent_git_unavailable")?;
        Self::new(executable)
    }
    #[cfg(test)]
    fn reset_command_count(&self) {
        self.invocations.lock().unwrap().clear();
    }
    #[cfg(test)]
    fn command_count(&self) -> usize {
        self.invocations.lock().unwrap().len()
    }
    async fn output(
        &self,
        cwd: &Path,
        args: &[OsString],
        index: Option<&Path>,
        input: Option<&[u8]>,
    ) -> Result<BoundedCommandOutput> {
        #[cfg(test)]
        self.invocations.lock().unwrap().push(
            args.iter()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect(),
        );
        let mut command = Command::new(&self.executable);
        crate::runtime_discovery::configure_active_runtime_command(&mut command);
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        ] {
            command.env_remove(key);
        }
        command
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .arg("--no-optional-locks")
            .arg("--literal-pathspecs")
            .arg("-C")
            .arg(git_compatible_path(cwd));
        for argument in args {
            let path = Path::new(argument);
            if path.is_absolute() {
                // Git for Windows rewrites a verbatim `\\?\C:\...` argument to
                // `//?/C:/...` and then rejects it while creating `.git`.
                // Keep canonical paths for Core identity checks, but expose the
                // equivalent ordinary path only at the Git process boundary.
                command.arg(git_compatible_path(path));
            } else {
                command.arg(argument);
            }
        }
        if let Some(index) = index {
            command.env("GIT_INDEX_FILE", git_compatible_path(index));
        }
        let deadline = match self.child_deadline {
            Some(deadline) => deadline
                .checked_duration_since(Instant::now())
                .context("pi.subagent_git_budget_exhausted")?,
            None => Duration::from_secs(120),
        };
        if self.child_deadline.is_some() {
            // Suppress incidental repository hooks/fsmonitor during Core-owned probes.
            command
                .env("GIT_CONFIG_COUNT", "3")
                .env("GIT_CONFIG_KEY_0", "core.hooksPath")
                .env(
                    "GIT_CONFIG_VALUE_0",
                    if cfg!(windows) { "NUL" } else { "/dev/null" },
                )
                .env("GIT_CONFIG_KEY_1", "core.fsmonitor")
                .env("GIT_CONFIG_VALUE_1", "false")
                .env("GIT_CONFIG_KEY_2", "protocol.ext.allow")
                .env("GIT_CONFIG_VALUE_2", "never");
        }
        let output = run_bounded_command_with_input(
            &mut command,
            input,
            ProbeCommandLimits {
                deadline,
                stdout_bytes: 16 * 1024 * 1024,
                stderr_bytes: 64 * 1024,
                cleanup_timeout: Duration::from_secs(2),
            },
        )
        .await
        .context("mission.git_failed")?;
        ensure!(!output.stdout.truncated, "mission.git_output_too_large");
        Ok(output)
    }

    #[cfg(test)]
    fn clear_invocations(&self) {
        self.invocations.lock().unwrap().clear();
    }

    #[cfg(test)]
    fn take_invocations(&self) -> Vec<Vec<String>> {
        std::mem::take(&mut *self.invocations.lock().unwrap())
    }
    async fn bytes(&self, cwd: &Path, args: &[&str]) -> Result<Vec<u8>> {
        let output = self
            .output(
                cwd,
                &args.iter().map(OsString::from).collect::<Vec<_>>(),
                None,
                None,
            )
            .await?;
        ensure!(output.status.success(), "{}", output.stderr.lossy_text());
        Ok(output.stdout.bytes)
    }
    async fn text(&self, cwd: &Path, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8(self.bytes(cwd, args).await?)
            .context("mission.invalid_git_text")?
            .trim_end_matches(['\r', '\n'])
            .to_string())
    }

    async fn common_output(
        &self,
        workspace: &MissionWorkspace,
        args: &[OsString],
    ) -> Result<BoundedCommandOutput> {
        let common_dir = Path::new(&workspace.git_common_dir);
        ensure!(
            fs::canonicalize(common_dir)? == common_dir,
            "mission.repository_mismatch"
        );
        let mut scoped = vec!["--git-dir".into(), workspace.git_common_dir.clone().into()];
        scoped.extend_from_slice(args);
        self.output(common_dir, &scoped, None, None).await
    }
    pub async fn inspect(&self, directory: &Path) -> Result<Option<GitRepository>> {
        let output = self
            .output(
                directory,
                &["rev-parse".into(), "--is-inside-work-tree".into()],
                None,
                None,
            )
            .await?;
        if !output.status.success() {
            if output.stderr.lossy_text().contains("not a git repository")
                && !has_git_marker(directory)
            {
                return Ok(None);
            }
            bail!("mission.git_unavailable: {}", output.stderr.lossy_text());
        }
        ensure!(
            output.stdout.bytes.starts_with(b"true"),
            "mission.git_worktree_required"
        );
        let root = fs::canonicalize(
            self.text(directory, &["rev-parse", "--show-toplevel"])
                .await?,
        )?;
        let common_dir = fs::canonicalize(
            self.text(
                directory,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
            )
            .await?,
        )?;
        let base_sha = self
            .text(directory, &["rev-parse", "--verify", "HEAD^{commit}"])
            .await
            .context("mission.base_unavailable")?;
        let branch = self
            .output(
                directory,
                &[
                    "symbolic-ref".into(),
                    "--quiet".into(),
                    "--short".into(),
                    "HEAD".into(),
                ],
                None,
                None,
            )
            .await?;
        let base_branch = if branch.status.success() {
            Some(
                String::from_utf8(branch.stdout.bytes)
                    .context("mission.invalid_git_text")?
                    .trim_end_matches(['\r', '\n'])
                    .to_string(),
            )
        } else if branch.status.code() == Some(1) {
            None
        } else {
            bail!("mission.git_unavailable: {}", branch.stderr.lossy_text());
        };
        let relative_directory = fs::canonicalize(directory)?
            .strip_prefix(&root)
            .context("mission.project_outside_repository")?
            .to_path_buf();
        Ok(Some(GitRepository {
            root,
            common_dir,
            base_branch,
            base_sha,
            relative_directory,
        }))
    }
    pub async fn candidate_available(
        &self,
        repo: &GitRepository,
        path: &Path,
        branch: &str,
    ) -> Result<bool> {
        if path_occupied(path)? {
            return Ok(false);
        }
        let output = self
            .output(
                &repo.root,
                &[
                    "show-ref".into(),
                    "--verify".into(),
                    "--quiet".into(),
                    format!("refs/heads/{branch}").into(),
                ],
                None,
                None,
            )
            .await?;
        match output.status.code() {
            Some(0) => Ok(false),
            Some(1) => Ok(true),
            _ => bail!("mission.git_failed: {}", output.stderr.lossy_text()),
        }
    }

    /// Snapshot the parent's commit through THIS child's ref, never shared FETCH_HEAD (Mikka).
    /// This local fetch needs no remote/network and its temporary ref is deleted even on failure.
    async fn fetch_pi_subagent_base(
        &self,
        repository: &GitRepository,
        parent_cwd: &Path,
        child_id: &str,
    ) -> Result<String> {
        let base = self
            .text(parent_cwd, &["rev-parse", "--verify", "HEAD^{commit}"])
            .await?;
        ensure!(Self::valid_object_id(&base), "pi.subagent_base_invalid");
        ensure!(
            !child_id.is_empty()
                && child_id.len() <= 64
                && !child_id.starts_with('-')
                && child_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')),
            "pi.subagent_child_id_invalid"
        );
        let reference = format!("refs/loom/pi-subagent/{child_id}");
        let _writer = self.child_writer(&repository.common_dir).await?;
        let fetched = self
            .output(
                &repository.root,
                &[
                    "-c".into(),
                    "protocol.ext.allow=never".into(),
                    "fetch".into(),
                    "--no-tags".into(),
                    "--no-write-fetch-head".into(),
                    "--no-recurse-submodules".into(),
                    "--end-of-options".into(),
                    parent_cwd.as_os_str().to_owned(),
                    format!("+{base}:{reference}").into(),
                ],
                None,
                None,
            )
            .await;
        let resolved = match fetched {
            Ok(output) if output.status.success() => {
                self.text(
                    &repository.root,
                    &["rev-parse", "--verify", &format!("{reference}^{{commit}}")],
                )
                .await
            }
            Ok(output) => Err(anyhow::anyhow!(
                "pi.subagent_base_fetch_failed: {}",
                output.stderr.lossy_text()
            )),
            Err(error) => Err(error),
        };
        // Give ref deletion its own small budget even if fetch consumed the preparation budget.
        let mut cleanup = self.clone();
        cleanup.child_deadline = Some(Instant::now() + Duration::from_millis(500));
        let _ = cleanup
            .output(
                &repository.root,
                &["update-ref".into(), "-d".into(), reference.into()],
                None,
                None,
            )
            .await;
        resolved
    }

    async fn child_writer(&self, key: &Path) -> Result<GitWriter> {
        let remaining = self
            .child_deadline
            .context("pi.subagent_git_budget_missing")?
            .checked_duration_since(Instant::now())
            .context("pi.subagent_git_budget_exhausted")?;
        tokio::time::timeout(remaining, git_writer(key))
            .await
            .context("pi.subagent_git_writer_timeout")
    }

    /// Prove the tree at `child.worktree_path` is the registered worktree of this repository
    /// and carries this child's own ownership marker.
    async fn verify_child_identity(&self, child: &ChildWorktree) -> Result<()> {
        let path = child.worktree_path.as_path();
        ensure!(
            fs::canonicalize(path)? == path,
            "pi.subagent_child_path_changed"
        );
        ensure!(
            fs::canonicalize(self.text(path, &["rev-parse", "--show-toplevel"]).await?)? == path,
            "pi.subagent_child_root_mismatch"
        );
        ensure!(
            fs::canonicalize(
                self.text(
                    path,
                    &["rev-parse", "--path-format=absolute", "--git-common-dir"]
                )
                .await?
            )? == child.git_common_dir,
            "mission.repository_mismatch"
        );
        let admin = self.admin_dir(path).await?;
        ensure!(
            admin.starts_with(child.git_common_dir.join("worktrees")),
            "pi.subagent_child_registration_missing"
        );
        let registered = fs::read_to_string(admin.join("gitdir"))?;
        ensure!(
            fs::canonicalize(registered.trim_end_matches(['\r', '\n']))?
                == fs::canonicalize(path.join(".git"))?,
            "pi.subagent_child_registration_mismatch"
        );
        let marker = admin.join(CHILD_WORKTREE_OWNER_MARKER);
        ensure!(
            path_occupied(&marker)? && fs::read_to_string(&marker)? == child.id,
            "pi.subagent_child_owner_mismatch"
        );
        Ok(())
    }

    /// Take ownership of a freshly added child tree: prove its identity, write the private
    /// marker into Git's admin dir (never a tracked file) and capture the base it really has.
    async fn adopt_child_worktree(&self, child: &ChildWorktree) -> Result<()> {
        let path = child.worktree_path.as_path();
        let admin = self.admin_dir(path).await?;
        let marker = admin.join(CHILD_WORKTREE_OWNER_MARKER);
        if path_occupied(&marker)? {
            ensure!(
                fs::read_to_string(&marker)? == child.id,
                "pi.subagent_child_owner_mismatch"
            );
        } else {
            use std::io::Write;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&marker)?;
            file.write_all(child.id.as_bytes())?;
            file.sync_all()?;
        }
        self.verify_child_identity(child).await?;
        ensure!(
            self.text(path, &["rev-parse", "--verify", "HEAD^{commit}"])
                .await?
                == child.base_sha,
            "pi.subagent_base_changed"
        );
        Ok(())
    }

    /// Remove a child tree this call just created. Only for a tree no child ever ran in, so the
    /// forced removal can only discard checkout content; every other teardown goes through
    /// [`ChildWorktree::finish`], which refuses to force anything.
    async fn abandon_child_worktree(&self, child: &ChildWorktree) {
        {
            let mut git = self.clone();
            git.child_deadline = Some(Instant::now() + Duration::from_secs(10));
            let Ok(_writer) = git.child_writer(&child.git_common_dir).await else {
                return;
            };
            let _ = git
                .output(
                    &child.repository_root,
                    &[
                        "worktree".into(),
                        "remove".into(),
                        "--force".into(),
                        child.worktree_path.clone().into_os_string(),
                    ],
                    None,
                    None,
                )
                .await;
        }
        if path_occupied(&child.worktree_path).unwrap_or(false) {
            let _ = fs::remove_dir_all(&child.worktree_path);
        }
    }

    fn staging_root(workspace: &MissionWorkspace) -> Result<PathBuf> {
        Ok(Path::new(&workspace.repository_root)
            .parent()
            .context("mission.repository_parent_missing")?
            .join(format!(
                ".loom-mission-prepare-{}",
                workspace.preparation_token
            )))
    }
    fn verify_staging_owner(root: &Path, workspace: &MissionWorkspace) -> Result<()> {
        ensure!(
            !fs::symlink_metadata(root)?.file_type().is_symlink(),
            "mission.staging_owner_mismatch"
        );
        ensure!(
            fs::read_to_string(root.join("owner"))? == workspace.preparation_token,
            "mission.staging_owner_mismatch"
        );
        Ok(())
    }
    async fn admin_dir(&self, path: &Path) -> Result<PathBuf> {
        fs::canonicalize(PathBuf::from(
            self.text(path, &["rev-parse", "--path-format=absolute", "--git-dir"])
                .await?,
        ))
        .context("mission.worktree_registration_missing")
    }

    /// A child tree's own index file and, when the repository uses a split index, the shared
    /// index it links to. Read-only: this probe writes neither file.
    async fn child_index(&self, path: &Path) -> Result<(PathBuf, Option<PathBuf>)> {
        let text = self
            .text(
                path,
                &[
                    "rev-parse",
                    "--path-format=absolute",
                    "--git-path",
                    "index",
                    "--shared-index-path",
                ],
            )
            .await?;
        let mut fields = text.lines();
        let index = PathBuf::from(fields.next().context("pi.subagent_index_unavailable")?);
        ensure!(index.is_absolute(), "pi.subagent_index_unavailable");
        let shared = match fields.next().filter(|field| !field.is_empty()) {
            Some(field) => {
                let shared = PathBuf::from(field);
                // Git may print a repository-relative shared index path.
                Some(if shared.is_absolute() {
                    shared
                } else {
                    path.join(shared)
                })
            }
            None => None,
        };
        ensure!(fields.next().is_none(), "pi.subagent_index_unavailable");
        Ok((index, shared))
    }
    async fn verify_tree(
        &self,
        path: &Path,
        workspace: &MissionWorkspace,
        require_marker: bool,
    ) -> Result<()> {
        ensure!(
            fs::canonicalize(path)? == path,
            "mission.worktree_path_changed"
        );
        ensure!(
            fs::canonicalize(self.text(path, &["rev-parse", "--show-toplevel"]).await?)? == path,
            "mission.worktree_root_mismatch"
        );
        ensure!(
            fs::canonicalize(
                self.text(
                    path,
                    &["rev-parse", "--path-format=absolute", "--git-common-dir"]
                )
                .await?
            )? == Path::new(&workspace.git_common_dir),
            "mission.repository_mismatch"
        );
        let admin = self.admin_dir(path).await?;
        ensure!(
            admin.starts_with(Path::new(&workspace.git_common_dir).join("worktrees")),
            "mission.worktree_registration_missing"
        );
        let registered = fs::read_to_string(admin.join("gitdir"))?;
        ensure!(
            fs::canonicalize(registered.trim_end_matches(['\r', '\n']))?
                == fs::canonicalize(path.join(".git"))?,
            "mission.worktree_registration_mismatch"
        );
        if require_marker {
            ensure!(
                fs::read_to_string(admin.join("loom-mission-owner"))?
                    == workspace.preparation_token,
                "mission.worktree_owner_mismatch"
            );
        }
        Ok(())
    }
    /// A private staging parent proves ownership even across interruption before worktree registration.
    /// The final worktree carries that proof in Git's admin directory, outside tracked files.
    async fn materialize_with_branch(
        &self,
        workspace: &MissionWorkspace,
        create_branch: bool,
    ) -> Result<()> {
        let target = Path::new(&workspace.worktree_path);
        if path_occupied(target)? {
            if self.verify_tree(target, workspace, true).await.is_ok() {
                self.remove_empty_staging(workspace)?;
                return Ok(());
            }
            return Err(NameOccupied.into());
        }
        let staging = Self::staging_root(workspace)?;
        if staging.exists() {
            Self::verify_staging_owner(&staging, workspace)?;
        } else {
            fs::create_dir(&staging)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&staging, fs::Permissions::from_mode(0o700))?;
            }
            fs::write(staging.join("owner"), &workspace.preparation_token)?;
        }
        let checkout = staging.join("checkout");
        if !checkout.exists() {
            let mut args = vec!["worktree".into(), "add".into(), "--no-guess-remote".into()];
            if create_branch {
                args.extend(["-b".into(), workspace.branch.clone().into()]);
            }
            args.push(checkout.as_os_str().to_owned());
            args.push(
                if create_branch {
                    workspace.base_sha.clone()
                } else {
                    workspace.branch.clone()
                }
                .into(),
            );
            let output = {
                let _writer = git_writer(Path::new(&workspace.git_common_dir)).await;
                self.output(Path::new(&workspace.repository_root), &args, None, None)
                    .await?
            };
            if !output.status.success() {
                let error = output.stderr.lossy_text();
                if create_branch
                    && error.contains("already exists")
                    && (error.contains("branch named")
                        || error.contains("reference already exists"))
                {
                    return Err(NameOccupied.into());
                }
                bail!(
                    "{}: {error}",
                    if create_branch {
                        "mission.worktree_create_failed"
                    } else {
                        "mission.worktree_restore_failed"
                    }
                );
            }
        }
        self.verify_tree(&checkout, workspace, false).await?;
        ensure!(
            self.text(&checkout, &["symbolic-ref", "--short", "HEAD"])
                .await?
                == workspace.branch,
            "mission.preparing_branch_mismatch"
        );
        let admin = self.admin_dir(&checkout).await?;
        let owner_path = admin.join("loom-mission-owner");
        if owner_path.exists() {
            ensure!(
                fs::read_to_string(&owner_path)? == workspace.preparation_token,
                "mission.worktree_owner_mismatch"
            );
        } else {
            use std::io::Write;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&owner_path)?;
            file.write_all(workspace.preparation_token.as_bytes())?;
            file.sync_all()?;
        }
        let output = {
            let _writer = git_writer(Path::new(&workspace.git_common_dir)).await;
            self.output(
                Path::new(&workspace.repository_root),
                &[
                    "worktree".into(),
                    "move".into(),
                    checkout.into_os_string(),
                    target.as_os_str().to_owned(),
                ],
                None,
                None,
            )
            .await?
        };
        if !output.status.success() {
            let error = output.stderr.lossy_text();
            if path_occupied(target)?
                && (error.contains("already exists") || error.contains("not empty"))
            {
                return Err(NameOccupied.into());
            }
            bail!("mission.worktree_move_failed: {error}");
        }
        self.verify_tree(target, workspace, true).await?;
        Self::verify_staging_owner(&staging, workspace)?;
        fs::remove_file(staging.join("owner"))?;
        fs::remove_dir(&staging)?;
        Ok(())
    }

    pub async fn materialize(&self, workspace: &MissionWorkspace) -> Result<()> {
        self.materialize_with_branch(workspace, true).await
    }

    pub async fn restore(&self, workspace: &MissionWorkspace) -> Result<()> {
        self.materialize_with_branch(workspace, false).await
    }
    fn remove_empty_staging(&self, workspace: &MissionWorkspace) -> Result<()> {
        let staging = Self::staging_root(workspace)?;
        if path_occupied(&staging)? {
            Self::verify_staging_owner(&staging, workspace)?;
            ensure!(
                !path_occupied(&staging.join("checkout"))?,
                "mission.preparing_checkout_remains"
            );
            fs::remove_file(staging.join("owner"))?;
            fs::remove_dir(staging)?;
        }
        Ok(())
    }
    pub async fn abandon_candidate(&self, workspace: &MissionWorkspace) -> Result<()> {
        let staging = Self::staging_root(workspace)?;
        if path_occupied(&staging)? {
            Self::verify_staging_owner(&staging, workspace)?;
            let checkout = staging.join("checkout");
            if path_occupied(&checkout)? {
                self.verify_tree(&checkout, workspace, false).await?;
                let _writer = git_writer(Path::new(&workspace.git_common_dir)).await;
                self.bytes(
                    Path::new(&workspace.repository_root),
                    &[
                        "worktree",
                        "remove",
                        "--force",
                        checkout.to_str().context("mission.invalid_path")?,
                    ],
                )
                .await?;
            }
            self.remove_empty_staging(workspace)?;
        }
        Ok(())
    }
    pub async fn validate_execution_workspace(&self, workspace: &MissionWorkspace) -> Result<()> {
        ensure!(workspace.state == "ready", "mission.workspace_not_ready");
        self.verify_tree(Path::new(&workspace.worktree_path), workspace, true)
            .await?;
        ensure!(
            fs::canonicalize(&workspace.working_directory)?
                == Path::new(&workspace.working_directory),
            "mission.working_directory_changed"
        );
        Ok(())
    }

    pub async fn observe_checkout(&self, workspace: &MissionWorkspace) -> MissionCheckoutState {
        let cwd = Path::new(&workspace.worktree_path);
        let head = match self
            .text(cwd, &["rev-parse", "--verify", "HEAD^{commit}"])
            .await
        {
            Ok(head) if !head.is_empty() => head,
            _ => return MissionCheckoutState::Unavailable,
        };
        let branch = match self
            .output(
                cwd,
                &[
                    "symbolic-ref".into(),
                    "--quiet".into(),
                    "--short".into(),
                    "HEAD".into(),
                ],
                None,
                None,
            )
            .await
        {
            Ok(branch) => branch,
            Err(_) => return MissionCheckoutState::Unavailable,
        };
        match branch.status.code() {
            Some(0) => match String::from_utf8(branch.stdout.bytes) {
                Ok(branch) => MissionCheckoutState::Branch {
                    branch: branch.trim_end_matches(['\r', '\n']).to_string(),
                    head,
                },
                Err(_) => MissionCheckoutState::Unavailable,
            },
            Some(1) => MissionCheckoutState::Detached { head },
            _ => MissionCheckoutState::Unavailable,
        }
    }
    pub async fn current_branch(&self, workspace: &MissionWorkspace) -> Result<Option<String>> {
        let output = self
            .output(
                Path::new(&workspace.worktree_path),
                &[
                    "symbolic-ref".into(),
                    "--quiet".into(),
                    "--short".into(),
                    "HEAD".into(),
                ],
                None,
                None,
            )
            .await?;
        match output.status.code() {
            Some(0) => Ok(Some(
                String::from_utf8(output.stdout.bytes)?
                    .trim_end_matches(['\r', '\n'])
                    .into(),
            )),
            Some(1) => Ok(None),
            _ => bail!("mission.branch_unavailable"),
        }
    }

    pub fn worktree_exists(&self, workspace: &MissionWorkspace) -> Result<bool> {
        path_occupied(Path::new(&workspace.worktree_path))
    }

    fn valid_object_id(value: &str) -> bool {
        matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
    }

    fn parse_cleanup_observation(
        output: BoundedCommandOutput,
        includes_managed_branch: bool,
    ) -> Result<CleanupGitObservation> {
        ensure!(
            output.status.success(),
            "mission.cleanup_observation_unavailable: {}",
            output.stderr.lossy_text()
        );
        let text = String::from_utf8(output.stdout.bytes).context("mission.invalid_git_text")?;
        let fields = text
            .strip_suffix('\n')
            .unwrap_or(&text)
            .split('\n')
            .map(|field| field.strip_suffix('\r').unwrap_or(field))
            .collect::<Vec<_>>();
        let expected_fields = if includes_managed_branch { 6 } else { 5 };
        ensure!(
            fields.len() == expected_fields && fields.iter().all(|field| !field.is_empty()),
            "mission.cleanup_observation_invalid"
        );
        let head_index = 3;
        let managed_index = includes_managed_branch.then_some(4);
        let checkout_index = if includes_managed_branch { 5 } else { 4 };
        ensure!(
            Self::valid_object_id(fields[head_index]),
            "mission.cleanup_observation_invalid"
        );
        if let Some(index) = managed_index {
            ensure!(
                Self::valid_object_id(fields[index]),
                "mission.cleanup_observation_invalid"
            );
        }
        let checkout_reference = match fields[checkout_index] {
            "HEAD" => None,
            reference if reference.starts_with("refs/heads/") => Some(reference.to_string()),
            _ => bail!("mission.cleanup_observation_invalid"),
        };
        Ok(CleanupGitObservation {
            root: fields[0].into(),
            admin_dir: fs::canonicalize(fields[1])
                .context("mission.worktree_registration_missing")?,
            common_dir: fields[2].into(),
            head_oid: fields[head_index].to_string(),
            managed_branch_oid: managed_index.map(|index| fields[index].to_string()),
            checkout_reference,
        })
    }

    async fn cleanup_observation_query(
        &self,
        workspace: &MissionWorkspace,
        managed_reference: &str,
        includes_managed_branch: bool,
    ) -> Result<BoundedCommandOutput> {
        let mut arguments = vec![
            "rev-parse".into(),
            "--path-format=absolute".into(),
            "--show-toplevel".into(),
            "--git-dir".into(),
            "--git-common-dir".into(),
            "HEAD^{commit}".into(),
        ];
        if includes_managed_branch {
            arguments.push(format!("{managed_reference}^{{commit}}").into());
        }
        // rev-parse applies this output mode only to arguments that follow it.
        // Keeping it last yields object IDs above and the exact checkout ref here.
        arguments.extend(["--symbolic-full-name".into(), "HEAD".into()]);
        self.output(Path::new(&workspace.worktree_path), &arguments, None, None)
            .await
    }

    async fn observe_cleanup_state(
        &self,
        workspace: &MissionWorkspace,
        managed_reference: &str,
    ) -> Result<CleanupGitObservation> {
        if workspace.cleanup_branch_removed {
            return Self::parse_cleanup_observation(
                self.cleanup_observation_query(workspace, managed_reference, false)
                    .await?,
                false,
            );
        }
        let combined = self
            .cleanup_observation_query(workspace, managed_reference, true)
            .await?;
        if combined.status.success() {
            return Self::parse_cleanup_observation(combined, true);
        }
        // A missing managed ref is an allowed exceptional path. Re-run only the
        // identity/checkout query and distinguish absence from an invalid ref.
        let combined_error = combined.stderr.lossy_text();
        let mut observation = Self::parse_cleanup_observation(
            self.cleanup_observation_query(workspace, managed_reference, false)
                .await?,
            false,
        )?;
        if self
            .branch_oid_for_reference(workspace, managed_reference)
            .await?
            .is_some()
        {
            bail!("mission.branch_unavailable: {combined_error}");
        }
        observation.managed_branch_oid = None;
        Ok(observation)
    }

    fn verify_cleanup_filesystem_identity(
        workspace: &MissionWorkspace,
        admin_dir: &Path,
    ) -> Result<()> {
        let target = Path::new(&workspace.worktree_path);
        ensure!(
            fs::canonicalize(target)? == target,
            "mission.worktree_path_changed"
        );
        ensure!(
            fs::canonicalize(admin_dir)? == admin_dir
                && admin_dir.starts_with(Path::new(&workspace.git_common_dir).join("worktrees")),
            "mission.worktree_registration_missing"
        );
        let registered = fs::read_to_string(admin_dir.join("gitdir"))?;
        ensure!(
            fs::canonicalize(registered.trim_end_matches(['\r', '\n']))?
                == fs::canonicalize(target.join(".git"))?,
            "mission.worktree_registration_mismatch"
        );
        ensure!(
            fs::read_to_string(admin_dir.join("loom-mission-owner"))?
                == workspace.preparation_token,
            "mission.worktree_owner_mismatch"
        );
        ensure!(
            fs::canonicalize(&workspace.working_directory)?
                == Path::new(&workspace.working_directory),
            "mission.working_directory_changed"
        );
        Ok(())
    }

    async fn detached_head_has_retained_reference(
        &self,
        workspace: &MissionWorkspace,
        managed_reference: &str,
        head: &str,
    ) -> Result<bool> {
        let output = self
            .common_output(
                workspace,
                &[
                    "for-each-ref".into(),
                    format!("--contains={head}").into(),
                    "--format=%(refname)".into(),
                ],
            )
            .await?;
        ensure!(
            output.status.success(),
            "mission.detached_head_reachability_unavailable: {}",
            output.stderr.lossy_text()
        );
        let references =
            String::from_utf8(output.stdout.bytes).context("mission.invalid_git_text")?;
        Ok(references
            .lines()
            .map(str::trim)
            .any(|reference| !reference.is_empty() && reference != managed_reference))
    }

    async fn verify_intact_execution_workspace(&self, workspace: &MissionWorkspace) -> Result<()> {
        self.verify_tree(Path::new(&workspace.worktree_path), workspace, true)
            .await?;
        ensure!(
            fs::canonicalize(&workspace.working_directory)?
                == Path::new(&workspace.working_directory),
            "mission.working_directory_changed"
        );
        Ok(())
    }

    pub(crate) async fn cleanup_failure_left_intact_workspace(
        &self,
        workspace: &MissionWorkspace,
    ) -> bool {
        path_occupied(Path::new(&workspace.worktree_path)).unwrap_or(false)
            && self
                .verify_intact_execution_workspace(workspace)
                .await
                .is_ok()
    }

    async fn validated_branch_reference(&self, workspace: &MissionWorkspace) -> Result<String> {
        let reference = format!("refs/heads/{}", workspace.branch);
        let valid = self
            .common_output(
                workspace,
                &[
                    "check-ref-format".into(),
                    "--branch".into(),
                    workspace.branch.clone().into(),
                ],
            )
            .await?;
        ensure!(valid.status.success(), "mission.branch_identity_invalid");
        Ok(reference)
    }

    pub(crate) async fn cleanup_branch_reference(
        &self,
        workspace: &MissionWorkspace,
    ) -> Result<String> {
        ensure!(
            fs::canonicalize(&workspace.repository_root)? == Path::new(&workspace.repository_root),
            "mission.repository_mismatch"
        );
        self.validated_branch_reference(workspace).await
    }

    pub(crate) async fn branch_oid_for_reference(
        &self,
        workspace: &MissionWorkspace,
        reference: &str,
    ) -> Result<Option<String>> {
        let output = self
            .common_output(
                workspace,
                &[
                    "show-ref".into(),
                    "--verify".into(),
                    "--hash".into(),
                    reference.to_string().into(),
                ],
            )
            .await?;
        match output.status.code() {
            Some(0) => Ok(Some(
                String::from_utf8(output.stdout.bytes)
                    .context("mission.invalid_git_text")?
                    .trim_end_matches(['\r', '\n'])
                    .to_string(),
            )),
            Some(1) => Ok(None),
            Some(128) if output.stderr.lossy_text().contains("not a valid ref") => Ok(None),
            _ => bail!("mission.branch_unavailable: {}", output.stderr.lossy_text()),
        }
    }

    pub async fn branch_oid(&self, workspace: &MissionWorkspace) -> Result<Option<String>> {
        let reference = self.validated_branch_reference(workspace).await?;
        self.branch_oid_for_reference(workspace, &reference).await
    }

    pub(crate) async fn branch_exists_for_reference(
        &self,
        workspace: &MissionWorkspace,
        reference: &str,
    ) -> Result<bool> {
        let output = self
            .common_output(
                workspace,
                &[
                    "show-ref".into(),
                    "--verify".into(),
                    "--quiet".into(),
                    reference.to_string().into(),
                ],
            )
            .await?;
        match output.status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => bail!("mission.branch_unavailable: {}", output.stderr.lossy_text()),
        }
    }

    pub async fn delete_branch_expected(
        &self,
        workspace: &MissionWorkspace,
        reference: &str,
        expected_oid: &str,
    ) -> Result<()> {
        // Held across the in-use check and the conditional delete, so no concurrent writer can
        // add a worktree on this branch between them.
        let _writer = git_writer(Path::new(&workspace.git_common_dir)).await;
        let worktrees = self
            .common_output(
                workspace,
                &[
                    "worktree".into(),
                    "list".into(),
                    "--porcelain".into(),
                    "-z".into(),
                ],
            )
            .await?;
        ensure!(
            worktrees.status.success(),
            "mission.branch_unavailable: {}",
            worktrees.stderr.lossy_text()
        );
        let checkout_marker = format!("branch {reference}");
        ensure!(
            !worktrees
                .stdout
                .bytes
                .split(|byte| *byte == 0)
                .any(|field| field == checkout_marker.as_bytes()),
            "mission.branch_in_use"
        );
        let output = self
            .common_output(
                workspace,
                &[
                    "update-ref".into(),
                    "--no-deref".into(),
                    "-d".into(),
                    reference.to_string().into(),
                    expected_oid.into(),
                ],
            )
            .await?;
        if !output.status.success() {
            // A crash can happen after the conditional delete but before its durable checkpoint.
            // Missing is therefore an idempotent retry; a still-present ref failed the OID fence.
            if !self
                .branch_exists_for_reference(workspace, reference)
                .await?
            {
                return Ok(());
            }
            bail!("mission.branch_changed: {}", output.stderr.lossy_text());
        }
        Ok(())
    }

    pub(crate) async fn prepare_worktree_cleanup(
        &self,
        workspace: &MissionWorkspace,
    ) -> Result<VerifiedWorktreeCleanup> {
        let target = Path::new(&workspace.worktree_path);
        let target_present = path_occupied(target)?;
        let mut managed_reference = format!("refs/heads/{}", workspace.branch);
        let mut managed_branch_oid = None;
        let mut admin_dir = None;
        let mut detached_unreachable = false;
        let mut stale_registrations = Vec::new();
        if target_present {
            let observation = self
                .observe_cleanup_state(workspace, &managed_reference)
                .await?;
            ensure!(
                fs::canonicalize(&observation.root)? == target,
                "mission.worktree_root_mismatch"
            );
            ensure!(
                fs::canonicalize(&observation.common_dir)? == Path::new(&workspace.git_common_dir),
                "mission.repository_mismatch"
            );
            Self::verify_cleanup_filesystem_identity(workspace, &observation.admin_dir)?;
            if observation.checkout_reference.is_none()
                && !self
                    .detached_head_has_retained_reference(
                        workspace,
                        &managed_reference,
                        &observation.head_oid,
                    )
                    .await?
            {
                detached_unreachable = true;
            }
            managed_branch_oid = observation.managed_branch_oid;
            admin_dir = Some(observation.admin_dir);
        } else {
            managed_reference = self.cleanup_branch_reference(workspace).await?;
            if !workspace.cleanup_branch_removed {
                managed_branch_oid = self
                    .branch_oid_for_reference(workspace, &managed_reference)
                    .await?;
            }
            // Select only exact stale registrations carrying this workspace's owner marker.
            let registrations = Path::new(&workspace.git_common_dir).join("worktrees");
            if path_occupied(&registrations)? {
                ensure!(
                    fs::canonicalize(&registrations)? == registrations,
                    "mission.cleanup_registration_mismatch"
                );
                for entry in fs::read_dir(&registrations)? {
                    let entry = entry?;
                    ensure!(
                        !entry.file_type()?.is_symlink(),
                        "mission.cleanup_registration_mismatch"
                    );
                    let marker = entry.path().join("loom-mission-owner");
                    if !path_occupied(&marker)? {
                        continue;
                    }
                    if fs::read_to_string(&marker)? != workspace.preparation_token {
                        continue;
                    }
                    let registered = fs::read_to_string(entry.path().join("gitdir"))?;
                    let expected_git_file = target.join(".git");
                    ensure!(
                        git_compatible_path(Path::new(registered.trim_end_matches(['\r', '\n'])))
                            == git_compatible_path(&expected_git_file),
                        "mission.cleanup_registration_mismatch"
                    );
                    stale_registrations.push(entry.path());
                }
            }
        }
        let staging = Self::staging_root(workspace)?;
        let mut staging_checkout_present = false;
        let staging_root = if staging.exists() {
            Self::verify_staging_owner(&staging, workspace)?;
            let checkout = staging.join("checkout");
            if checkout.exists() {
                self.verify_tree(&checkout, workspace, false).await?;
                ensure!(
                    self.text(&checkout, &["symbolic-ref", "--short", "HEAD"])
                        .await?
                        == workspace.branch,
                    "mission.workspace_branch_mismatch"
                );
                staging_checkout_present = true;
            }
            Some(staging)
        } else {
            None
        };
        if detached_unreachable {
            return Err(CleanupRefusal::new("mission.detached_head_unreachable", None).into());
        }
        Ok(VerifiedWorktreeCleanup {
            target_present,
            admin_dir,
            stale_registrations,
            staging_root,
            staging_checkout_present,
            managed_reference,
            managed_branch_oid,
        })
    }

    pub(crate) async fn remove_verified_worktree(
        &self,
        workspace: &MissionWorkspace,
        verified: &VerifiedWorktreeCleanup,
    ) -> Result<()> {
        if verified.target_present {
            let output = {
                let _writer = git_writer(Path::new(&workspace.git_common_dir)).await;
                self.common_output(
                    workspace,
                    &[
                        "worktree".into(),
                        "remove".into(),
                        workspace.worktree_path.clone().into(),
                    ],
                )
                .await?
            };
            if !output.status.success() {
                let diagnostic = output.stderr.lossy_text();
                if diagnostic
                    .contains("contains modified or untracked files, use --force to delete it")
                    && verified.owned_worktree_intact(workspace)
                {
                    return Err(
                        CleanupRefusal::new("mission.workspace_dirty", Some(diagnostic)).into(),
                    );
                }
                bail!("mission.worktree_remove_failed: {diagnostic}");
            }
            ensure!(
                !path_occupied(Path::new(&workspace.worktree_path))?,
                "mission.worktree_remove_incomplete"
            );
        } else {
            for registration in &verified.stale_registrations {
                fs::remove_dir_all(registration)?;
            }
        }
        if let Some(staging) = verified.staging_root.as_ref() {
            let checkout = staging.join("checkout");
            if verified.staging_checkout_present {
                let output = {
                    let _writer = git_writer(Path::new(&workspace.git_common_dir)).await;
                    self.common_output(
                        workspace,
                        &[
                            "worktree".into(),
                            "remove".into(),
                            "--force".into(),
                            checkout.into_os_string(),
                        ],
                    )
                    .await?
                };
                ensure!(
                    output.status.success(),
                    "mission.staging_cleanup_failed: {}",
                    output.stderr.lossy_text()
                );
            }
            fs::remove_file(staging.join("owner"))?;
            fs::remove_dir(staging)?;
        }
        Ok(())
    }

    pub async fn cleanup(&self, workspace: &MissionWorkspace) -> Result<()> {
        let verified = self.prepare_worktree_cleanup(workspace).await?;
        self.remove_verified_worktree(workspace, &verified).await
    }

    async fn diff_metadata(&self, workspace: &MissionWorkspace) -> Result<MissionDiffMetadata> {
        ensure!(workspace.state == "ready", "mission.workspace_not_ready");
        ensure!(
            matches!(workspace.base_sha.len(), 40 | 64)
                && workspace
                    .base_sha
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit()),
            "mission.base_unavailable"
        );
        let cwd = Path::new(&workspace.worktree_path);
        ensure!(
            fs::canonicalize(cwd)? == cwd,
            "mission.worktree_path_changed"
        );
        ensure!(
            fs::canonicalize(&workspace.working_directory)?
                == Path::new(&workspace.working_directory),
            "mission.working_directory_changed"
        );
        let output = self
            .output(
                cwd,
                &[
                    "rev-parse".into(),
                    "--path-format=absolute".into(),
                    "--show-toplevel".into(),
                    "--git-dir".into(),
                    "--git-common-dir".into(),
                    "--git-path".into(),
                    "index".into(),
                    "--shared-index-path".into(),
                    "HEAD^{commit}".into(),
                    format!("{}^{{commit}}", workspace.base_sha).into(),
                    "--abbrev-ref=strict".into(),
                    "HEAD".into(),
                ],
                None,
                None,
            )
            .await?;
        ensure!(
            output.status.success(),
            "mission.base_unavailable: {}",
            output.stderr.lossy_text()
        );
        let text = String::from_utf8(output.stdout.bytes).context("mission.invalid_git_text")?;
        let fields = text.lines().collect::<Vec<_>>();
        ensure!(
            matches!(fields.len(), 7 | 8),
            "mission.invalid_git_metadata"
        );
        let split_index_offset = fields.len() - 7;
        let root = fs::canonicalize(fields[0])?;
        ensure!(root == cwd, "mission.worktree_root_mismatch");
        let common_dir = fs::canonicalize(fields[2])?;
        ensure!(
            common_dir == Path::new(&workspace.git_common_dir),
            "mission.repository_mismatch"
        );
        let admin = fs::canonicalize(fields[1])?;
        ensure!(
            admin.starts_with(common_dir.join("worktrees")),
            "mission.worktree_registration_missing"
        );
        let registered = fs::read_to_string(admin.join("gitdir"))?;
        ensure!(
            fs::canonicalize(registered.trim_end_matches(['\r', '\n']))?
                == fs::canonicalize(cwd.join(".git"))?,
            "mission.worktree_registration_mismatch"
        );
        ensure!(
            fs::read_to_string(admin.join("loom-mission-owner"))? == workspace.preparation_token,
            "mission.worktree_owner_mismatch"
        );
        let head = fields[4 + split_index_offset].to_string();
        let base = fields[5 + split_index_offset];
        ensure!(base == workspace.base_sha, "mission.base_unavailable");
        let branch = fields[6 + split_index_offset];
        let checkout_state = if branch == "HEAD" {
            MissionCheckoutState::Detached { head }
        } else if branch.is_empty() {
            MissionCheckoutState::Unavailable
        } else {
            MissionCheckoutState::Branch {
                branch: branch.to_string(),
                head,
            }
        };
        let shared_index = (split_index_offset == 1 && !fields[4].is_empty()).then(|| {
            let path = PathBuf::from(fields[4]);
            if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            }
        });
        let index = PathBuf::from(fields[3]);
        ensure!(index.is_absolute(), "mission.invalid_index_path");
        Ok(MissionDiffMetadata {
            checkout_state,
            index,
            shared_index,
        })
    }

    async fn temporary_index(
        &self,
        workspace: &MissionWorkspace,
        metadata: &MissionDiffMetadata,
    ) -> Result<TemporaryIndex> {
        self.temporary_index_at(
            Path::new(&workspace.worktree_path),
            Some(metadata.index.as_path()),
            metadata.shared_index.as_deref(),
        )
        .await
    }

    /// A private copy of one checkout's index, for any tree this process drives (a Mission
    /// worktree or a Core-owned child worktree). The real index is only ever READ: it is copied
    /// (with its split shared index) or replaced by an empty tree, and every intent-to-add of an
    /// untracked file lands in the copy through `GIT_INDEX_FILE`, so a change list or an exported
    /// patch can never leave the real index altered.
    async fn temporary_index_at(
        &self,
        cwd: &Path,
        index: Option<&Path>,
        shared_index: Option<&Path>,
    ) -> Result<TemporaryIndex> {
        let temporary = TemporaryIndex::new()?;
        match index.filter(|index| index.exists()) {
            Some(index) => {
                fs::copy(index, &temporary.index)?;
                if let Some(shared) = shared_index {
                    fs::copy(
                        shared,
                        temporary
                            .root
                            .join(shared.file_name().context("mission.invalid_shared_index")?),
                    )?;
                }
            }
            None => {
                let output = self
                    .output(
                        cwd,
                        &["read-tree".into(), "--empty".into()],
                        Some(&temporary.index),
                        None,
                    )
                    .await?;
                ensure!(output.status.success(), "mission.temporary_index_failed");
            }
        }
        let prepared = self
            .output(
                cwd,
                &[
                    "-c".into(),
                    "core.splitIndex=false".into(),
                    "add".into(),
                    "-A".into(),
                    "-N".into(),
                    "--".into(),
                ],
                Some(&temporary.index),
                None,
            )
            .await?;
        ensure!(
            prepared.status.success(),
            "mission.temporary_index_failed: {}",
            prepared.stderr.lossy_text()
        );
        Ok(temporary)
    }
    async fn changes_with_index(
        &self,
        workspace: &MissionWorkspace,
        index: &Path,
    ) -> Result<Vec<MissionChangedFile>> {
        let output = self
            .output(
                Path::new(&workspace.worktree_path),
                &[
                    "diff".into(),
                    "--no-ext-diff".into(),
                    "--no-textconv".into(),
                    "--find-renames".into(),
                    "--raw".into(),
                    "--numstat".into(),
                    "--no-abbrev".into(),
                    "-z".into(),
                    workspace.base_sha.clone().into(),
                    "--".into(),
                ],
                Some(index),
                None,
            )
            .await?;
        ensure!(
            output.status.success(),
            "mission.diff_failed: {}",
            output.stderr.lossy_text()
        );
        parse_changes(&output.stdout.bytes)
    }
    async fn prepare_diff_snapshot_from_metadata(
        &self,
        workspace: &MissionWorkspace,
        metadata: MissionDiffMetadata,
    ) -> Result<PreparedMissionDiff> {
        let checkout_state = metadata.checkout_state.clone();
        let temporary = self.temporary_index(workspace, &metadata).await?;
        let files = self.changes_with_index(workspace, &temporary.index).await?;
        Ok(PreparedMissionDiff::new(
            workspace,
            checkout_state,
            temporary,
            files,
        ))
    }
    pub(crate) async fn prepare_diff_snapshot_observed(
        &self,
        workspace: &MissionWorkspace,
    ) -> (MissionCheckoutState, Result<PreparedMissionDiff>) {
        let metadata = match self.diff_metadata(workspace).await {
            Ok(metadata) => metadata,
            Err(error) => return (self.observe_checkout(workspace).await, Err(error)),
        };
        let checkout_state = metadata.checkout_state.clone();
        let prepared = self
            .prepare_diff_snapshot_from_metadata(workspace, metadata)
            .await;
        (checkout_state, prepared)
    }
    pub async fn prepare_diff_snapshot(
        &self,
        workspace: &MissionWorkspace,
    ) -> Result<PreparedMissionDiff> {
        self.prepare_diff_snapshot_observed(workspace).await.1
    }
    pub async fn file_diff(
        &self,
        workspace: &MissionWorkspace,
        snapshot: &MissionDiffSnapshot,
        file_id: &str,
    ) -> Result<MissionFileDiff> {
        let current = self
            .prepare_diff_snapshot(workspace)
            .await
            .context("mission.changes_refresh_required")?;
        ensure!(
            snapshot.same_view(current.snapshot()),
            "mission.changes_refresh_required"
        );
        let file = current
            .snapshot()
            .file(file_id)
            .cloned()
            .context("mission.changes_refresh_required")?;
        if file.binary {
            return Ok(MissionFileDiff {
                file,
                patch: String::new(),
                hunks: Vec::new(),
            });
        }
        let mut args = vec![
            "diff".into(),
            "--no-ext-diff".into(),
            "--no-textconv".into(),
            "--find-renames".into(),
            "--unified=3".into(),
            workspace.base_sha.clone().into(),
            "--".into(),
        ];
        for path in &file.raw_paths {
            args.push(path_os_string(path)?);
        }
        let output = self
            .output(
                Path::new(&workspace.worktree_path),
                &args,
                Some(current.index()),
                None,
            )
            .await?;
        ensure!(
            output.status.success(),
            "mission.diff_failed: {}",
            output.stderr.lossy_text()
        );
        let patch = String::from_utf8(output.stdout.bytes).context("mission.diff_not_utf8")?;
        let hunks = parse_hunks(&patch)?;
        Ok(MissionFileDiff { file, patch, hunks })
    }
}

const MISSION_DIFF_SNAPSHOT_LIMIT: usize = 12;
const MISSION_DIFF_SNAPSHOT_TTL: Duration = Duration::from_secs(10 * 60);

/// One current-workspace view of the Mission change list. It keeps no temporary
/// index or historical file content; file detail reads prepare a fresh index and
/// reject this view when the current checkout or list no longer matches it.
#[derive(Clone)]
pub struct MissionDiffSnapshot {
    view_id: String,
    workspace_id: String,
    worktree_path: String,
    workspace_generation: i64,
    checkout_state: MissionCheckoutState,
    files: Arc<Vec<MissionChangedFile>>,
    file_indices: Arc<BTreeMap<String, usize>>,
}
impl MissionDiffSnapshot {
    fn new(
        workspace: &MissionWorkspace,
        checkout_state: MissionCheckoutState,
        files: Vec<MissionChangedFile>,
    ) -> Self {
        let file_indices = files
            .iter()
            .enumerate()
            .map(|(index, file)| (file.id.clone(), index))
            .collect();
        Self {
            view_id: Uuid::new_v4().to_string(),
            workspace_id: workspace.id.clone(),
            worktree_path: workspace.worktree_path.clone(),
            workspace_generation: workspace.generation,
            checkout_state,
            files: Arc::new(files),
            file_indices: Arc::new(file_indices),
        }
    }
    pub fn files(&self) -> &[MissionChangedFile] {
        &self.files
    }
    pub fn view_id(&self) -> &str {
        &self.view_id
    }
    fn file(&self, file_id: &str) -> Option<&MissionChangedFile> {
        self.file_indices
            .get(file_id)
            .and_then(|index| self.files.get(*index))
    }
    fn matches_workspace(&self, workspace: &MissionWorkspace) -> bool {
        self.workspace_id == workspace.id
            && self.worktree_path == workspace.worktree_path
            && self.workspace_generation == workspace.generation
    }
    fn same_view(&self, other: &Self) -> bool {
        self.workspace_id == other.workspace_id
            && self.worktree_path == other.worktree_path
            && self.workspace_generation == other.workspace_generation
            && self.checkout_state == other.checkout_state
            && self.files == other.files
    }
}

pub struct PreparedMissionDiff {
    snapshot: MissionDiffSnapshot,
    temporary_index: TemporaryIndex,
}

impl PreparedMissionDiff {
    fn new(
        workspace: &MissionWorkspace,
        checkout_state: MissionCheckoutState,
        temporary_index: TemporaryIndex,
        files: Vec<MissionChangedFile>,
    ) -> Self {
        Self {
            snapshot: MissionDiffSnapshot::new(workspace, checkout_state, files),
            temporary_index,
        }
    }

    pub fn snapshot(&self) -> &MissionDiffSnapshot {
        &self.snapshot
    }

    pub fn into_snapshot(self) -> MissionDiffSnapshot {
        self.snapshot
    }

    fn index(&self) -> &Path {
        &self.temporary_index.index
    }
}

struct CachedMissionDiffSnapshot {
    mission_id: String,
    snapshot: MissionDiffSnapshot,
    last_used: Instant,
    sequence: u64,
}

/// Process-local, bounded request association. It contains neither a temporary
/// Git index nor historical file content.
#[derive(Default)]
pub struct MissionDiffSnapshotCache {
    // Keyed by view ID so a superseded list request that finishes late cannot
    // overwrite the association returned by a newer request.
    entries: BTreeMap<String, CachedMissionDiffSnapshot>,
    sequence: u64,
}
impl MissionDiffSnapshotCache {
    pub fn insert(&mut self, mission_id: String, snapshot: MissionDiffSnapshot) {
        self.prune_expired();
        self.sequence = self.sequence.wrapping_add(1);
        let view_id = snapshot.view_id.clone();
        self.entries.insert(
            view_id,
            CachedMissionDiffSnapshot {
                mission_id,
                snapshot,
                last_used: Instant::now(),
                sequence: self.sequence,
            },
        );
        while self.entries.len() > MISSION_DIFF_SNAPSHOT_LIMIT {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.sequence)
                .map(|(view_id, _)| view_id.clone())
            else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }
    pub fn get(
        &mut self,
        mission_id: &str,
        workspace: &MissionWorkspace,
        view_id: &str,
    ) -> Option<MissionDiffSnapshot> {
        self.prune_expired();
        let entry = self.entries.get(view_id)?;
        if entry.mission_id != mission_id {
            return None;
        }
        if !entry.snapshot.matches_workspace(workspace) {
            self.entries.remove(view_id);
            return None;
        }
        let entry = self.entries.get_mut(view_id)?;
        self.sequence = self.sequence.wrapping_add(1);
        entry.last_used = Instant::now();
        entry.sequence = self.sequence;
        Some(entry.snapshot.clone())
    }
    pub fn release(&mut self, mission_id: &str) -> bool {
        let before = self.entries.len();
        self.entries
            .retain(|_, entry| entry.mission_id != mission_id);
        self.entries.len() != before
    }
    fn prune_expired(&mut self) {
        let now = Instant::now();
        self.entries.retain(|_, entry| {
            now.saturating_duration_since(entry.last_used) < MISSION_DIFF_SNAPSHOT_TTL
        });
    }
}

#[derive(Debug)]
pub struct NameOccupied;
impl std::fmt::Display for NameOccupied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("mission.workspace_name_occupied")
    }
}
impl std::error::Error for NameOccupied {}
fn path_occupied(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub fn has_git_marker(path: &Path) -> bool {
    path.ancestors().any(|p| {
        fs::symlink_metadata(p.join(".git")).is_ok()
            || (p.join("HEAD").is_file() && p.join("objects").is_dir())
    })
}

// ---------------------------------------------------------------------------
// Core-owned child worktrees (`loom.subagent.run`, `worktree_write` mode)
// ---------------------------------------------------------------------------

/// One serialized Git writer per repository git dir. `worktree add`, `worktree remove`,
/// `worktree move`, ref updates and `fetch` all take `.git/config.lock` or read another
/// worktree's admin files, and Git fails instead of waiting while a writer holds them. Every
/// mutating Git operation in this module therefore queues on the repository's git dir
/// (reference Mikka `withRepoConfig`).
static GIT_WRITERS: std::sync::Mutex<BTreeMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> =
    std::sync::Mutex::new(BTreeMap::new());

/// Held for exactly one mutating Git operation on one repository.
struct GitWriter {
    key: PathBuf,
    // An `Option` so `Drop` releases the lock before it decides whether the queue entry is idle.
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for GitWriter {
    fn drop(&mut self) {
        self.guard = None;
        let Ok(mut writers) = GIT_WRITERS.lock() else {
            return;
        };
        // A waiter holds its own clone, so the entry only goes away when the queue is empty.
        if writers.get(&self.key).map(Arc::strong_count) == Some(1) {
            writers.remove(&self.key);
        }
    }
}

async fn git_writer(key: &Path) -> GitWriter {
    let slot = {
        let mut writers = GIT_WRITERS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(writers.entry(key.to_path_buf()).or_default())
    };
    let guard = Arc::clone(&slot).lock_owned().await;
    GitWriter {
        key: key.to_path_buf(),
        guard: Some(guard),
    }
}

/// The only `loom.subagent.run` mode that owns an isolated child worktree.
pub const CHILD_WORKTREE_MODE: &str = "worktree_write";
/// Proof of ownership for one child tree, kept in Git's admin dir (never a tracked file).
const CHILD_WORKTREE_OWNER_MARKER: &str = "loom-pi-subagent-owner";
/// The public artifact lists at most this many changed paths.
const CHILD_MAX_CHANGED_FILES: usize = 128;
/// The path list is also bounded by cumulative JSON bytes, not only by count.
const CHILD_MAX_CHANGED_FILES_BYTES: usize = 4_096;
/// A changed path longer than this is omitted conservatively: the totals and the digest still
/// describe it, and one absurd filename can never crowd out the ownership metadata.
const CHILD_MAX_CHANGED_PATH_CHARS: usize = 512;
/// `diffSummary` is bounded so one audit payload stays inside its size cap.
const CHILD_MAX_DIFF_SUMMARY_BYTES: usize = 4_096;
/// The digest covers at most this many paths (bounded memory on a huge change set).
const CHILD_MAX_DIGEST_FILES: usize = 4_096;
/// A `diagnostic` is a bounded code plus Git's own line: never a whole stderr.
const CHILD_MAX_DIAGNOSTIC_BYTES: usize = 512;
/// Every ownership path is rejected before a single directory is created when it is longer
/// than this, so the ownership block of the audit can never be the reason a payload is shed.
const CHILD_MAX_OWNED_PATH_CHARS: usize = 1_024;
/// The four ownership paths together must stay inside this many characters.
const CHILD_MAX_OWNED_PATH_CHARS_TOTAL: usize = 2_048;
/// Hard ceiling for the whole `childWorkspace` object, well inside the 16 KiB audit cap and
/// the 12 KiB this integration guarantees.
const CHILD_MAX_EVIDENCE_BYTES: usize = 12_000;
/// One exported patch file is bounded exactly like the Git output that produced it: a child
/// result is small by construction, and a tree that diffs past this is refused rather than
/// written somewhere unbounded.
const CHILD_MAX_PATCH_BYTES: u64 = 16 * 1024 * 1024;
/// A patch file name is one bounded path component (`<child id>-<call id>.patch`).
const CHILD_MAX_PATCH_NAME_CHARS: usize = 160;

fn bounded_utf8(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut end = limit;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

fn bounded_diagnostic(value: &str) -> String {
    bounded_utf8(value, CHILD_MAX_DIAGNOSTIC_BYTES)
}

/// What one child tree holds now: uncommitted paths, committed paths and how far HEAD moved.
#[derive(Debug, Clone, Default)]
pub struct ChildChanges {
    /// Bounded to [`CHILD_MAX_CHANGED_FILES`]; `total` keeps the real count.
    pub files: Vec<String>,
    pub total: usize,
    pub committed: usize,
    pub dirty: usize,
    pub ahead: u64,
    /// Sum of the listed paths' current sizes; a deleted path counts as zero.
    pub bytes: u64,
    pub digest: String,
    pub stat: String,
}

impl ChildChanges {
    /// One bounded line: the counts, how far HEAD moved and the list digest.
    pub fn diff_summary(&self, listed: usize) -> String {
        let omitted = self.total.saturating_sub(listed);
        bounded_utf8(
            &format!(
                "{} file(s) changed; {} listed, {} omitted; {} committed, {} uncommitted; \
                 commits ahead of base: {}; {} byte(s) listed; sha256:{}\n{}",
                self.total,
                listed,
                omitted,
                self.committed,
                self.dirty,
                self.ahead,
                self.bytes,
                self.digest,
                self.stat
            ),
            CHILD_MAX_DIFF_SUMMARY_BYTES,
        )
    }
}

/// The one teardown decision for a child tree. `Removed` is the only outcome that deletes
/// anything; every other outcome keeps the tree for a person to look at.
#[derive(Debug)]
pub enum ChildSettlement {
    Removed {
        changes: ChildChanges,
    },
    Retained {
        changes: ChildChanges,
        /// `tree_unconfirmed` | `changed` | `commits`
        reason: &'static str,
    },
    Failed {
        reason: &'static str,
        diagnostic: String,
    },
}

impl ChildSettlement {
    /// The one public cleanup status vocabulary: `retained` | `removed` | `cleanup_failed`.
    pub fn cleanup_status(&self) -> &'static str {
        match self {
            Self::Removed { .. } => "removed",
            Self::Retained { .. } => "retained",
            Self::Failed { .. } => "cleanup_failed",
        }
    }

    pub fn changes(&self) -> Option<&ChildChanges> {
        match self {
            Self::Removed { changes } | Self::Retained { changes, .. } => Some(changes),
            Self::Failed { .. } => None,
        }
    }

    /// Whether the tree was kept for a person to look at.
    pub fn retained(&self) -> bool {
        matches!(self, Self::Retained { .. })
    }
}

/// One isolated detached child worktree under a Core-owned directory.
///
/// It owns no database handle: the audit the parent already emits carries [`Self::evidence`],
/// and `pi_subagent_child` is projected from that event inside the same transaction
/// (`baseline_schema.sql`), so the ledger can never drift from the audit.
pub struct ChildWorktree {
    git: MissionGit,
    id: String,
    child_call_id: String,
    git_common_dir: PathBuf,
    repository_root: PathBuf,
    worktree_path: PathBuf,
    /// Metadata only: the child's own cwd and grant root is always the whole worktree.
    working_directory: PathBuf,
    base_sha: String,
    base_kind: &'static str,
    branch_or_ref: String,
}

impl ChildWorktree {
    /// Core entry: detach the child at the parent Run's own HEAD commit.
    pub async fn create(parent_cwd: &Path, root: &Path, child_call_id: &str) -> Result<Self> {
        let child_call_id = validate_child_call_id(child_call_id)?;
        let mut git = MissionGit::discover()?;
        git.child_deadline = Some(Instant::now() + Duration::from_secs(15));
        let parent_cwd = fs::canonicalize(parent_cwd).context("pi.subagent_parent_missing")?;
        ensure!(
            !git.executable.starts_with(&parent_cwd),
            "pi.subagent_git_untrusted"
        );
        // Admission, not best effort: a writing child needs Git and its own worktree. Without
        // both the Run keeps the parent tree and is refused, never silently written in place.
        let repository = git
            .inspect(&parent_cwd)
            .await?
            .context("pi.subagent_repository_required")?;
        let root = prepare_child_root(root, &repository.root)?;
        let id = Uuid::new_v4().to_string();
        let requested = root.join(&id);
        ensure!(
            requested.parent() == Some(root.as_path()),
            "pi.subagent_child_path_escapes_root"
        );
        let working_directory = requested.clone();
        // Rejected before any child directory or registration exists: an ownership path that
        // cannot fit the audit budget never reaches disk.
        enforce_child_path_budget(&[
            &repository.common_dir,
            &repository.root,
            &requested,
            &working_directory,
        ])?;
        ensure!(
            !path_occupied(&requested)?,
            "pi.subagent_child_path_occupied"
        );
        // Local snapshot only: still use a private run ref and never shared FETCH_HEAD.
        // This is the production Mikka fetch path, not a remote-selection framework.
        let base_sha = git
            .fetch_pi_subagent_base(&repository, &parent_cwd, &id)
            .await?;
        let branch_or_ref = format!("detached@{base_sha}");
        let output = {
            let _writer = git.child_writer(&repository.common_dir).await?;
            let args: Vec<OsString> = vec![
                "worktree".into(),
                "add".into(),
                // Detached: no branch is created, so no ref and no upstream can be left behind.
                "--detach".into(),
                requested.clone().into_os_string(),
                // The base came from Core; never let it read as an option.
                "--end-of-options".into(),
                base_sha.clone().into(),
            ];
            git.output(&repository.root, &args, None, None).await?
        };
        if !output.status.success() {
            bail!(
                "pi.subagent_worktree_create_failed: {}",
                output.stderr.lossy_text()
            );
        }
        let child = Self {
            git,
            id,
            child_call_id: child_call_id.to_string(),
            git_common_dir: repository.common_dir.clone(),
            repository_root: repository.root.clone(),
            worktree_path: fs::canonicalize(&requested).context("pi.subagent_worktree_missing")?,
            working_directory,
            base_sha,
            base_kind: "parent_head",
            branch_or_ref,
        };
        if let Err(error) = child.git.adopt_child_worktree(&child).await {
            // Nothing ran in this tree, so a forced removal of our own fresh checkout is safe.
            child.git.abandon_child_worktree(&child).await;
            return Err(error);
        }
        Ok(child)
    }

    /// The child's own cwd and the root of its file grant: always the whole worktree.
    pub fn worktree_path(&self) -> &Path {
        &self.worktree_path
    }

    /// Metadata only: the parent's relative subdirectory inside the child tree.
    pub fn working_directory(&self) -> &Path {
        &self.working_directory
    }

    pub fn base_sha(&self) -> &str {
        &self.base_sha
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// `payload.childWorkspace` for the existing `loom.subagent.started` audit.
    pub fn evidence(&self) -> serde_json::Value {
        self.evidence_document(None, "prepared", None)
    }

    /// `payload.childWorkspace` for the existing `loom.subagent.terminal` audit.
    pub fn settlement_evidence(&self, settlement: &ChildSettlement) -> serde_json::Value {
        self.settlement_evidence_with_patch(settlement, None)
    }

    /// The same terminal evidence object, carrying the exported patch of this child tree as
    /// `patchPath`/`patchSha256`. Both are `null` when the child changed nothing
    /// ([`ChildWorktree::export_patch`] returned `None`) and when no export ran at all, so "no
    /// patch" is one value, never an empty file or a missing key.
    pub fn settlement_evidence_with_patch(
        &self,
        settlement: &ChildSettlement,
        patch: Option<&ChildPatchExport>,
    ) -> serde_json::Value {
        let mut evidence =
            self.evidence_document(settlement.changes(), settlement.cleanup_status(), patch);
        match settlement {
            ChildSettlement::Retained { reason, .. } => {
                evidence["cleanupReason"] = serde_json::json!(reason)
            }
            ChildSettlement::Failed { reason, diagnostic } => {
                evidence["cleanupReason"] = serde_json::json!(reason);
                evidence["diagnostic"] = serde_json::json!(diagnostic);
            }
            ChildSettlement::Removed { .. } => {}
        }
        evidence
    }

    fn evidence_document(
        &self,
        changes: Option<&ChildChanges>,
        cleanup_status: &str,
        patch: Option<&ChildPatchExport>,
    ) -> serde_json::Value {
        let mut listed: Vec<String> = Vec::new();
        let mut listed_bytes = 0usize;
        if let Some(changes) = changes {
            for file in changes.files.iter().take(CHILD_MAX_CHANGED_FILES) {
                // A path too long to carry is omitted conservatively; `total` and the digest
                // still describe it.
                if file.chars().count() > CHILD_MAX_CHANGED_PATH_CHARS {
                    continue;
                }
                let size = file.len().saturating_add(3);
                if listed_bytes.saturating_add(size) > CHILD_MAX_CHANGED_FILES_BYTES {
                    break;
                }
                listed_bytes = listed_bytes.saturating_add(size);
                listed.push(file.clone());
            }
        }
        let mut summary = changes
            .map(|changes| changes.diff_summary(listed.len()))
            .unwrap_or_default();
        // The ownership metadata is never shed: only the bounded path list and the bounded
        // summary yield, and the create-time path budget keeps the rest far under the ceiling.
        loop {
            let document = self.evidence_value(&listed, &summary, cleanup_status, patch);
            let size = serde_json::to_vec(&document).map_or(0, |bytes| bytes.len());
            if size <= CHILD_MAX_EVIDENCE_BYTES {
                return document;
            }
            if listed.pop().is_some() {
                summary = changes
                    .map(|changes| changes.diff_summary(listed.len()))
                    .unwrap_or_default();
                continue;
            }
            if summary.is_empty() {
                return document;
            }
            summary = bounded_utf8(&summary, summary.len() / 2);
        }
    }

    fn evidence_value(
        &self,
        listed: &[String],
        summary: &str,
        cleanup_status: &str,
        patch: Option<&ChildPatchExport>,
    ) -> serde_json::Value {
        serde_json::json!({
            "mode": CHILD_WORKTREE_MODE,
            "id": self.id.as_str(),
            "childCallId": self.child_call_id.as_str(),
            "gitCommonDir": self.git_common_dir.to_string_lossy(),
            "repositoryRoot": self.repository_root.to_string_lossy(),
            "worktreePath": self.worktree_path.to_string_lossy(),
            "workingDirectory": self.working_directory.to_string_lossy(),
            "baseSha": self.base_sha.as_str(),
            "baseKind": self.base_kind,
            "branchOrRef": self.branch_or_ref.as_str(),
            "changedFiles": listed,
            "diffSummary": summary,
            "cleanupStatus": cleanup_status,
            // The exported patch of this tree, or `null` twice when the child changed nothing.
            "patchPath": patch.map(ChildPatchExport::path_label),
            "patchSha256": patch.map(|patch| patch.sha256.clone()),
        })
    }

    /// Uncommitted paths and committed paths since `base_sha`, bounded for the artifact.
    pub async fn changes(&self) -> Result<ChildChanges> {
        let cwd = self.worktree_path.as_path();
        let mut git = self.git.clone();
        git.child_deadline = Some(Instant::now() + Duration::from_secs(10));
        let committed = git
            .bytes(
                cwd,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-renames",
                    "--name-only",
                    "-z",
                    self.base_sha.as_str(),
                    "HEAD",
                    "--",
                ],
            )
            .await?;
        let status = git
            .bytes(
                cwd,
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=all",
                    "--no-renames",
                ],
            )
            .await?;
        let mut all: Vec<String> = Vec::new();
        let mut seen: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        let mut total = 0usize;
        let mut committed_count = 0usize;
        let mut dirty_count = 0usize;
        for path in parse_name_only_paths(&committed) {
            committed_count += 1;
            if seen.insert(path.clone()) {
                total += 1;
                if all.len() < CHILD_MAX_DIGEST_FILES {
                    all.push(path);
                }
            }
        }
        for path in parse_status_paths(&status) {
            dirty_count += 1;
            if seen.insert(path.clone()) {
                total += 1;
                if all.len() < CHILD_MAX_DIGEST_FILES {
                    all.push(path);
                }
            }
        }
        let mut sorted = all.clone();
        sorted.sort();
        let digest = format!("{:x}", Sha256::digest(sorted.join("\0").as_bytes()));
        let mut files = all;
        files.truncate(CHILD_MAX_CHANGED_FILES);
        let mut bytes = 0u64;
        for file in &files {
            if let Ok(metadata) = fs::metadata(self.worktree_path.join(file)) {
                bytes = bytes.saturating_add(metadata.len());
            }
        }
        let ahead_sha = format!("{}..HEAD", self.base_sha);
        let ahead = git
            .text(cwd, &["rev-list", "--count", &ahead_sha])
            .await?
            .parse::<u64>()
            .unwrap_or(0);
        let stat = git
            .text(
                cwd,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--stat",
                    &self.base_sha,
                    "--",
                ],
            )
            .await?;
        Ok(ChildChanges {
            files,
            total,
            committed: committed_count,
            dirty: dirty_count,
            ahead,
            bytes,
            digest,
            stat: bounded_utf8(&stat, CHILD_MAX_DIFF_SUMMARY_BYTES),
        })
    }

    /// Export EVERY real change of this tree as one applyable patch inside `directory`, and report
    /// the managed path plus the SHA-256 of its exact bytes. `None` means the child changed
    /// nothing: no file was written and both `artifactRef` fields stay `null`.
    ///
    /// The patch is the net difference between the base commit Core detached this tree at and the
    /// tree's CURRENT content, so it covers all four ways a child changes a tree:
    ///
    /// * unstaged edits of tracked files and deletions,
    /// * staged-but-uncommitted edits of tracked files and deletions,
    /// * non-ignored untracked new files, and
    /// * everything already committed in this tree (`HEAD` may have moved past the base).
    ///
    /// It is never a `base..HEAD` diff, which would silently drop every uncommitted change. It is
    /// produced through [`MissionGit::temporary_index_at`], so the child's real index is only read
    /// and never written: exporting a patch changes no Git state at all.
    ///
    /// Because the patch is the NET difference between the base tree and the current working tree,
    /// a change that exists only in the index — a path staged and then restored to its base content
    /// in the worktree, or a staged rename undone on disk — nets out to nothing and this returns
    /// `None`, while [`ChildWorktree::finish`] still counts that path as dirty and retains the tree.
    /// "No patch" is therefore exactly "the tree's bytes equal the base tree's bytes", never "the
    /// index is clean"; a retained tree with `None` means there is nothing a parent could apply.
    ///
    /// `directory` is the caller's Run-private managed directory; it must already exist and must
    /// be disjoint from both this worktree and the repository that owns it, so an export can
    /// never drop a file into a checkout (where it would read as a change of its own).
    ///
    /// Call it once the child's own process tree is reaped: a tree that is still being written
    /// yields a patch of whatever happened to be on disk at that moment.
    pub async fn export_patch(&self, directory: &Path) -> Result<Option<ChildPatchExport>> {
        let cwd = self.worktree_path.as_path();
        ensure!(
            fs::canonicalize(cwd)? == cwd,
            "pi.subagent_child_path_changed"
        );
        let directory = prepare_child_patch_directory(directory, cwd, &self.repository_root)?;
        let mut git = self.git.clone();
        git.child_deadline = Some(Instant::now() + Duration::from_secs(20));
        // Cheap identity proof: this path is still the root of THIS repository's worktree. The
        // full ownership marker check belongs to teardown; an export only needs to know that the
        // bytes it reads and the base commit it diffs belong to the same tree Core created.
        let identity = git
            .text(
                cwd,
                &[
                    "rev-parse",
                    "--path-format=absolute",
                    "--show-toplevel",
                    "--git-common-dir",
                ],
            )
            .await?;
        let mut fields = identity.lines();
        ensure!(
            fs::canonicalize(fields.next().context("pi.subagent_child_root_missing")?)? == cwd,
            "pi.subagent_child_root_mismatch"
        );
        ensure!(
            fs::canonicalize(fields.next().context("pi.subagent_child_root_missing")?)?
                == self.git_common_dir,
            "mission.repository_mismatch"
        );
        let (index, shared) = git.child_index(cwd).await?;
        let temporary = git
            .temporary_index_at(cwd, Some(index.as_path()), shared.as_deref())
            .await?;
        let output = git
            .output(
                cwd,
                &[
                    "diff".into(),
                    "--no-ext-diff".into(),
                    "--no-textconv".into(),
                    "--no-color".into(),
                    "--find-renames".into(),
                    // A patch that cannot carry binary bytes cannot be applied, so this is not a
                    // display convenience: without `--binary` (and the full index it needs) a
                    // changed image or archive would have to be dropped or faked.
                    "--binary".into(),
                    "--full-index".into(),
                    "--unified=3".into(),
                    self.base_sha.clone().into(),
                    "--".into(),
                ],
                Some(&temporary.index),
                None,
            )
            .await?;
        ensure!(
            output.status.success(),
            "pi.subagent_patch_failed: {}",
            bounded_diagnostic(&output.stderr.lossy_text())
        );
        let bytes = output.stdout.bytes;
        // The private index copy is gone from here on; the child's real index was never written.
        drop(temporary);
        if bytes.is_empty() {
            return Ok(None);
        }
        ensure!(
            bytes.len() as u64 <= CHILD_MAX_PATCH_BYTES,
            "pi.subagent_patch_too_large"
        );
        ensure!(count_patch_headers(&bytes) > 0, "pi.subagent_patch_invalid");
        let sha256 = patch_sha256(&bytes);
        let target = directory.join(child_patch_file_name(&self.id, &self.child_call_id)?);
        ensure!(
            target.parent() == Some(directory.as_path()),
            "pi.subagent_patch_path_escapes_root"
        );
        write_child_patch(&target, &bytes)?;
        // Prove the bytes a parent will later apply are exactly the bytes whose digest is
        // reported here, not the bytes this process happened to hold.
        ensure!(
            patch_sha256(&fs::read(&target).context("pi.subagent_patch_missing")?) == sha256,
            "pi.subagent_patch_digest_mismatch"
        );
        Ok(Some(ChildPatchExport {
            path: target,
            sha256,
        }))
    }

    /// Settle the tree exactly once. Never fails: a teardown that cannot be proven keeps the
    /// tree and reports `Failed`, so the child's own outcome can never be rewritten as success.
    ///
    /// `tree_confirmed` is the caller's proof that the child's whole process tree is reaped and
    /// empty. Without it nothing is deleted, whatever the tree contains.
    pub async fn finish(&self, tree_confirmed: bool) -> ChildSettlement {
        if !tree_confirmed {
            return ChildSettlement::Retained {
                changes: ChildChanges::default(),
                reason: "tree_unconfirmed",
            };
        }
        let changes = match self.changes().await {
            Ok(changes) => changes,
            Err(error) => {
                return ChildSettlement::Failed {
                    reason: "inspect",
                    diagnostic: bounded_diagnostic(&format!("{error:#}")),
                };
            }
        };
        // Uncommitted work, committed work and even an empty commit are all kept.
        if changes.total > 0 {
            return ChildSettlement::Retained {
                changes,
                reason: "changed",
            };
        }
        if changes.ahead > 0 {
            return ChildSettlement::Retained {
                changes,
                reason: "commits",
            };
        }
        let mut git = self.git.clone();
        git.child_deadline = Some(Instant::now() + Duration::from_secs(10));
        if let Err(error) = git.verify_child_identity(self).await {
            return ChildSettlement::Failed {
                reason: "ownership",
                diagnostic: bounded_diagnostic(&format!("{error:#}")),
            };
        }
        {
            let _writer = match git.child_writer(&self.git_common_dir).await {
                Ok(writer) => writer,
                Err(error) => {
                    return ChildSettlement::Failed {
                        reason: "writer_timeout",
                        diagnostic: bounded_diagnostic(&format!("{error:#}")),
                    };
                }
            };
            let removed = git
                .output(
                    &self.repository_root,
                    &[
                        "worktree".into(),
                        "remove".into(),
                        // No `--force`: a tree that turned dirty after the scan stays.
                        self.worktree_path.clone().into_os_string(),
                    ],
                    None,
                    None,
                )
                .await;
            match removed {
                Ok(output) if output.status.success() => {}
                Ok(output) => {
                    return ChildSettlement::Failed {
                        reason: "remove",
                        diagnostic: bounded_diagnostic(&output.stderr.lossy_text()),
                    };
                }
                Err(error) => {
                    return ChildSettlement::Failed {
                        reason: "remove",
                        diagnostic: bounded_diagnostic(&format!("{error:#}")),
                    };
                }
            }
        }
        if path_occupied(&self.worktree_path).unwrap_or(true) {
            return ChildSettlement::Failed {
                reason: "remove_incomplete",
                diagnostic: String::new(),
            };
        }
        // The shared Core-owned root only disappears when this child was its last user.
        if let Some(root) = self.worktree_path.parent() {
            let _ = fs::remove_dir(root);
        }
        ChildSettlement::Removed { changes }
    }
}

// ---------------------------------------------------------------------------
// One child's exported patch, and its minimal controlled application
// ---------------------------------------------------------------------------

/// One exported child patch: the managed `.patch` file plus the SHA-256 of its exact bytes.
///
/// The public producer returns `Option<Self>`: `None` is the child that changed nothing, so "no
/// patch" is expressed once — as `null` twice in `artifactRef` — and can never be confused with
/// an empty file, a missing key or a path that happens to exist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildPatchExport {
    /// Absolute path of the patch inside the Run-private managed directory.
    pub path: PathBuf,
    /// Lowercase hex SHA-256 of exactly the bytes at [`Self::path`].
    pub sha256: String,
}

impl ChildPatchExport {
    /// Re-open an already-reported patch and bind it back to its digest.
    ///
    /// A caller that stored `patchPath` and `patchSha256` (for example in an earlier
    /// `artifactRef`, possibly in another process) re-proves both halves here before anything is
    /// applied: a rewritten, truncated or replaced file is refused as
    /// `pi.subagent_patch_digest_mismatch` instead of applied.
    pub fn load(path: &Path, expected_sha256: &str) -> Result<Self> {
        ensure!(path.is_absolute(), "pi.subagent_patch_path_invalid");
        let patch = Self {
            path: path.to_path_buf(),
            sha256: expected_sha256.to_string(),
        };
        patch.verified()?;
        Ok(patch)
    }

    /// The managed path as text, for the `patchPath` field.
    pub fn path_label(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }

    /// The two `artifactRef` fields this patch contributes.
    pub fn evidence_fields(&self) -> serde_json::Value {
        serde_json::json!({
            "patchPath": self.path_label(),
            "patchSha256": self.sha256.clone(),
        })
    }

    /// The exact bytes this patch describes, after proving they are the bytes whose digest was
    /// reported. Nothing here trusts the path or the digest alone.
    fn verified(&self) -> Result<(Vec<u8>, usize)> {
        ensure!(self.path.is_absolute(), "pi.subagent_patch_path_invalid");
        let metadata = fs::metadata(&self.path).context("pi.subagent_patch_missing")?;
        ensure!(metadata.is_file(), "pi.subagent_patch_missing");
        ensure!(
            metadata.len() <= CHILD_MAX_PATCH_BYTES,
            "pi.subagent_patch_too_large"
        );
        let bytes = fs::read(&self.path).context("pi.subagent_patch_missing")?;
        ensure!(
            self.sha256 == patch_sha256(&bytes),
            "pi.subagent_patch_digest_mismatch"
        );
        let files = count_patch_headers(&bytes);
        ensure!(files > 0, "pi.subagent_patch_invalid");
        Ok((bytes, files))
    }
}

/// The closed result of one controlled patch application.
///
/// `applied` is `true` only after `git apply` really wrote the parent tree; [`check_child_patch`]
/// always reports `false`, because a check writes nothing anywhere.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildPatchApplication {
    pub applied: bool,
    /// The verified digest of the patch bytes that were checked or applied.
    pub sha256: String,
    /// How many files the patch describes.
    pub files: usize,
}

/// Prove the parent tree can take this patch, and change NOTHING.
///
/// The only Git command is `apply --check`, which by construction writes no file, no index entry
/// and no commit: a conflicting (or stale, or tampered) patch fails here with the parent tree
/// byte-identical. This is the step the parent's approval reads.
pub async fn check_child_patch(
    parent_cwd: &Path,
    patch: &ChildPatchExport,
) -> Result<ChildPatchApplication> {
    let (git, parent, bytes, files) = prepare_patch_application(parent_cwd, patch).await?;
    apply_patch_bytes(&git, &parent, &bytes, true).await?;
    Ok(ChildPatchApplication {
        applied: false,
        sha256: patch.sha256.clone(),
        files,
    })
}

/// Apply one child patch to the parent Run's own tree: prove it first, then write the WORKING
/// TREE only.
///
/// The check is repeated immediately before the write, so a conflict can never be applied half
/// way. Nothing else is touched: the parent's index, HEAD, branches and the child's retained tree
/// stay exactly as they were, and nothing is staged, committed or merged — the parent reviews an
/// ordinary unstaged diff and decides what to keep.
pub async fn apply_child_patch(
    parent_cwd: &Path,
    patch: &ChildPatchExport,
) -> Result<ChildPatchApplication> {
    let (git, parent, bytes, files) = prepare_patch_application(parent_cwd, patch).await?;
    apply_patch_bytes(&git, &parent, &bytes, true).await?;
    apply_patch_bytes(&git, &parent, &bytes, false).await?;
    Ok(ChildPatchApplication {
        applied: true,
        sha256: patch.sha256.clone(),
        files,
    })
}

/// The bytes handed to Git are the bytes that were hashed, and `parent_cwd` must be the root of a
/// checkout rather than some subdirectory of one.
async fn prepare_patch_application(
    parent_cwd: &Path,
    patch: &ChildPatchExport,
) -> Result<(MissionGit, PathBuf, Vec<u8>, usize)> {
    let (bytes, files) = patch.verified()?;
    let git = MissionGit::discover().context("pi.subagent_patch_git_unavailable")?;
    let parent = fs::canonicalize(parent_cwd).context("pi.subagent_patch_parent_missing")?;
    ensure!(parent.is_dir(), "pi.subagent_patch_parent_missing");
    let root = fs::canonicalize(git.text(&parent, &["rev-parse", "--show-toplevel"]).await?)
        .context("pi.subagent_patch_parent_required")?;
    ensure!(root == parent, "pi.subagent_patch_parent_root_required");
    Ok((git, parent, bytes, files))
}

/// The one Git call behind both entry points. `check_only` is `apply --check`, which writes
/// nothing; the write itself is plain `git apply` against the working tree, with no `--index`,
/// no `--cached`, no `--3way` and no commit.
async fn apply_patch_bytes(
    git: &MissionGit,
    parent: &Path,
    bytes: &[u8],
    check_only: bool,
) -> Result<()> {
    let mut git = git.clone();
    git.child_deadline = Some(Instant::now() + Duration::from_secs(60));
    let mut args: Vec<OsString> = vec!["apply".into()];
    if check_only {
        args.push("--check".into());
    }
    args.push("--whitespace=nowarn".into());
    // `-` reads the patch from stdin, so the exact bytes proven above are the bytes applied.
    args.push("-".into());
    let output = git.output(parent, &args, None, Some(bytes)).await?;
    if output.status.success() {
        return Ok(());
    }
    let diagnostic = bounded_diagnostic(&output.stderr.lossy_text());
    bail!(
        "{}: {}",
        if check_only {
            "pi.subagent_patch_conflict"
        } else {
            "pi.subagent_patch_apply_failed"
        },
        diagnostic
    )
}

/// The managed directory a child patch may be written to: absolute, already existing, and
/// disjoint from both the tree it describes and the repository that owns that tree.
fn prepare_child_patch_directory(
    directory: &Path,
    worktree: &Path,
    repository_root: &Path,
) -> Result<PathBuf> {
    ensure!(directory.is_absolute(), "pi.subagent_patch_root_invalid");
    ensure!(directory.is_dir(), "pi.subagent_patch_root_missing");
    let directory = fs::canonicalize(directory).context("pi.subagent_patch_root_missing")?;
    let overlaps = |root: &Path| directory.starts_with(root) || root.starts_with(&directory);
    ensure!(
        !overlaps(worktree),
        "pi.subagent_patch_root_inside_worktree"
    );
    ensure!(
        !overlaps(repository_root),
        "pi.subagent_patch_root_inside_repository"
    );
    Ok(directory)
}

/// A patch file name that is exactly one bounded path component: this child's id plus a
/// sanitized call id, so two children of one Run never share a file and nothing taken from a call
/// id can become a separator, a parent reference or an option.
fn child_patch_file_name(child_id: &str, child_call_id: &str) -> Result<String> {
    ensure!(
        !child_id.is_empty()
            && child_id.len() <= 64
            && child_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "pi.subagent_patch_name_invalid"
    );
    // Every character this keeps is ASCII, so the truncation below stays on a char boundary.
    let sanitized = child_call_id
        .chars()
        .take(64)
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
                character
            } else {
                '-'
            }
        })
        .collect::<String>();
    ensure!(!sanitized.is_empty(), "pi.subagent_patch_name_invalid");
    let name = format!("{child_id}-{sanitized}.patch");
    ensure!(
        name.chars().count() <= CHILD_MAX_PATCH_NAME_CHARS,
        "pi.subagent_patch_name_invalid"
    );
    Ok(name)
}

/// How many files a unified patch describes.
///
/// Only a header line starts at column 0 with `diff --git `; every body line is prefixed by a
/// space, `+`, `-`, a backslash or a base85 character, so counting header lines is exact without
/// having to parse (possibly quoted) paths.
fn count_patch_headers(patch: &[u8]) -> usize {
    patch
        .split(|byte| *byte == b'\n')
        .filter(|line| line.starts_with(b"diff --git "))
        .count()
}

fn patch_sha256(patch: &[u8]) -> String {
    format!("{:x}", Sha256::digest(patch))
}

/// Write one patch as a private file: the complete bytes land under a temporary name in the same
/// directory and are renamed into place, so a half-written patch can never be read as the real
/// one that a reported digest describes.
fn write_child_patch(target: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .context("pi.subagent_patch_path_invalid")?;
    let temporary = target.with_file_name(format!(".{name}.tmp-{}", Uuid::new_v4()));
    let written: Result<()> = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            // A result patch inside the Run's private directory is owner-only: a `create_new` file
            // would otherwise inherit the 0o666/umask default and be readable by group and world.
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temporary)
            .context("pi.subagent_patch_write_failed")?;
        file.write_all(bytes)
            .context("pi.subagent_patch_write_failed")?;
        file.sync_all().context("pi.subagent_patch_write_failed")?;
        Ok(())
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    if let Err(error) = fs::rename(&temporary, target) {
        let _ = fs::remove_file(&temporary);
        return Err(error).context("pi.subagent_patch_write_failed");
    }
    Ok(())
}

/// A private child root: absolute, Core-created, and never inside the repository it serves.
fn prepare_child_root(root: &Path, repository_root: &Path) -> Result<PathBuf> {
    ensure!(root.is_absolute(), "pi.subagent_root_relative");
    // Resolve the existing ancestor before creating anything, including a symlinked parent.
    let mut ancestor = root;
    let mut suffix = Vec::new();
    while !ancestor.exists() {
        suffix.push(
            ancestor
                .file_name()
                .context("pi.subagent_root_invalid")?
                .to_owned(),
        );
        ancestor = ancestor.parent().context("pi.subagent_root_invalid")?;
    }
    let mut candidate = fs::canonicalize(ancestor)?;
    for component in suffix.into_iter().rev() {
        candidate.push(component);
    }
    ensure!(
        !candidate.starts_with(repository_root) && !repository_root.starts_with(&candidate),
        "pi.subagent_root_inside_repository"
    );
    fs::create_dir_all(root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
    }
    let root = fs::canonicalize(root).context("pi.subagent_root_missing")?;
    ensure!(
        !root.starts_with(repository_root) && !repository_root.starts_with(&root),
        "pi.subagent_root_inside_repository"
    );
    Ok(root)
}

/// The ownership block of one audit payload must always fit: every path is bounded on its own
/// and the four together are bounded as well, so the metadata is never the part that is shed.
fn enforce_child_path_budget(paths: &[&Path]) -> Result<()> {
    let mut total = 0usize;
    for path in paths {
        let chars = path.as_os_str().to_string_lossy().chars().count();
        ensure!(
            chars <= CHILD_MAX_OWNED_PATH_CHARS,
            "pi.subagent_path_too_long"
        );
        total = total.saturating_add(chars);
    }
    ensure!(
        total <= CHILD_MAX_OWNED_PATH_CHARS_TOTAL,
        "pi.subagent_path_too_long"
    );
    Ok(())
}

fn validate_child_call_id(call_id: &str) -> Result<&str> {
    let call_id = call_id.trim();
    ensure!(
        !call_id.is_empty() && call_id.len() <= 160,
        "pi.subagent_call_id_invalid"
    );
    ensure!(
        !call_id.chars().any(char::is_control),
        "pi.subagent_call_id_invalid"
    );
    Ok(call_id)
}

/// `diff --name-only -z`: one path per NUL-terminated record.
fn parse_name_only_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .map(|record| String::from_utf8_lossy(record).into_owned())
        .collect()
}

/// `status --porcelain=v1 -z --no-renames`: `XY <path>` per NUL-terminated record.
fn parse_status_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|byte| *byte == 0)
        .filter(|record| record.len() > 3)
        .map(|record| String::from_utf8_lossy(&record[3..]).into_owned())
        .collect()
}

pub fn load_workspaces(connection: &Connection, mission_id: &str) -> Result<Vec<MissionWorkspace>> {
    let mut stmt=connection.prepare("SELECT id,mission_id,camp_id,execution_host_id,source_directory,repository_root,git_common_dir,worktree_path,working_directory,base_branch,branch,base_sha,preparation_token,preparation_kind,generation,state,cleanup_command_id,cleanup_expected_branch_oid,cleanup_worktree_removed,cleanup_branch_removed,diagnostic FROM mission_workspace WHERE mission_id=?1 ORDER BY created_at,id")?;
    Ok(stmt
        .query_map([mission_id], |r| {
            Ok(MissionWorkspace {
                id: r.get(0)?,
                mission_id: r.get(1)?,
                camp_id: r.get(2)?,
                execution_host_id: r.get(3)?,
                source_directory: r.get(4)?,
                repository_root: r.get(5)?,
                git_common_dir: r.get(6)?,
                worktree_path: r.get(7)?,
                working_directory: r.get(8)?,
                base_branch: r.get(9)?,
                branch: r.get(10)?,
                base_sha: r.get(11)?,
                preparation_token: r.get(12)?,
                preparation_kind: r.get(13)?,
                generation: r.get(14)?,
                state: r.get(15)?,
                cleanup_command_id: r.get(16)?,
                cleanup_expected_branch_oid: r.get(17)?,
                cleanup_worktree_removed: r.get(18)?,
                cleanup_branch_removed: r.get(19)?,
                diagnostic: r.get(20)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
pub fn persist_plan(connection: &Connection, workspace: &MissionWorkspace) -> Result<()> {
    connection.execute("INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,repository_root,git_common_dir,worktree_path,working_directory,base_branch,branch,base_sha,preparation_token,preparation_kind,generation,state,cleanup_command_id,cleanup_expected_branch_oid,cleanup_worktree_removed,cleanup_branch_removed,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,'preparing',?16,?17,?18,?19,?20,?20)",params![workspace.id,workspace.mission_id,workspace.camp_id,workspace.execution_host_id,workspace.source_directory,workspace.repository_root,workspace.git_common_dir,workspace.worktree_path,workspace.working_directory,workspace.base_branch,workspace.branch,workspace.base_sha,workspace.preparation_token,workspace.preparation_kind,workspace.generation,workspace.cleanup_command_id,workspace.cleanup_expected_branch_oid,workspace.cleanup_worktree_removed,workspace.cleanup_branch_removed,chrono::Utc::now().to_rfc3339()])?;
    Ok(())
}
pub fn execution_directory(connection: &Connection, camp_id: &str) -> Result<Option<String>> {
    Ok(connection.query_row("SELECT w.working_directory FROM mission_workspace w JOIN mission m ON m.id=w.mission_id WHERE m.camp_id=?1 AND w.state='ready' AND w.execution_host_id=(SELECT id FROM mission_execution_host WHERE singleton=1) ORDER BY w.created_at,w.id LIMIT 1",[camp_id],|r|r.get(0)).optional()?)
}

/// The one execution workspace this Host owns for a Mission.
///
/// A Mission may also have ready rows on remote nodes. Those are other machines'
/// worktrees: they are never this Host's execution directory, its cleanup target or
/// its cleanup projection, so every local reader selects by the singleton local host
/// first and lets a remote row sort wherever it likes.
pub fn local_workspace(
    connection: &Connection,
    mission_id: &str,
) -> Result<Option<MissionWorkspace>> {
    let current_host: String = connection.query_row(
        "SELECT id FROM mission_execution_host WHERE singleton=1",
        [],
        |row| row.get(0),
    )?;
    Ok(load_workspaces(connection, mission_id)?
        .into_iter()
        .find(|workspace| workspace.execution_host_id == current_host))
}

pub fn workspace_in_use(connection: &Connection, workspace: &MissionWorkspace) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(
            SELECT 1
            FROM agent_run r
            JOIN conversation c ON c.id=r.conversation_id
            WHERE (
                c.camp_id=?1
                OR json_extract(r.workspace_json,'$.executionRoot')=?2
            )
              AND (
                r.status IN ('queued','running','waiting')
                OR (r.cancel_requested_at IS NOT NULL AND r.cancel_acknowledged_at IS NULL)
              )
            UNION ALL
            SELECT 1
            FROM camp_message_delivery d
            WHERE d.camp_id=?1 AND d.status='waiting'
        )",
        params![workspace.camp_id, workspace.working_directory],
        |row| row.get(0),
    )?)
}

pub fn cleanup_projection(
    connection: &Connection,
    mission_id: &str,
    camp_id: &str,
) -> Result<(bool, bool, bool, Option<MissionWorkspaceCleanupProjection>)> {
    // Only this Host's own row can be cleaned from here: a remote row is another
    // machine's worktree and cannot hide the local one or borrow its projection.
    let Some(workspace) = local_workspace(connection, mission_id)? else {
        return Ok((false, false, false, None));
    };
    let resources_present = workspace.managed_resources_remain();
    let available = resources_present
        && workspace.camp_id == camp_id
        && workspace.state == "ready"
        && !workspace_in_use(connection, &workspace)?;
    let cleanup = if workspace.cleanup_finished() {
        Some(MissionWorkspaceCleanupProjection {
            state: "cleaned".into(),
            worktree_removed: true,
            branch_removed: true,
            diagnostic: None,
        })
    } else if workspace.state == "cleanup_pending" {
        Some(MissionWorkspaceCleanupProjection {
            state: "cleaning".into(),
            worktree_removed: workspace.cleanup_worktree_removed,
            branch_removed: workspace.cleanup_branch_removed,
            diagnostic: None,
        })
    } else if workspace.state == "cleanup_failed"
        || (workspace.state == "ready" && workspace.diagnostic.is_some())
    {
        Some(MissionWorkspaceCleanupProjection {
            state: "failed".into(),
            worktree_removed: workspace.cleanup_worktree_removed,
            branch_removed: workspace.cleanup_branch_removed,
            diagnostic: workspace.diagnostic.clone(),
        })
    } else {
        None
    };
    Ok((true, resources_present, available, cleanup))
}

struct TemporaryIndex {
    root: PathBuf,
    index: PathBuf,
}
impl TemporaryIndex {
    fn new() -> Result<Self> {
        let root = std::env::temp_dir().join(format!("loom-mission-index-{}", Uuid::new_v4()));
        fs::create_dir(&root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self {
            index: root.join("index"),
            root,
        })
    }
}
impl Drop for TemporaryIndex {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MissionChangedFile {
    pub id: String,
    pub path: String,
    pub old_path: Option<String>,
    pub kind: String,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub binary: bool,
    pub old_mode: String,
    pub new_mode: String,
    #[serde(skip)]
    raw_paths: Vec<Vec<u8>>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionFileDiff {
    pub file: MissionChangedFile,
    pub patch: String,
    pub hunks: Vec<DiffHunk>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub old_start: u64,
    pub new_start: u64,
    pub lines: Vec<DiffLine>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String,
    pub text: String,
    pub old_line: Option<u64>,
    pub new_line: Option<u64>,
}

fn parse_changes(bytes: &[u8]) -> Result<Vec<MissionChangedFile>> {
    let tokens = bytes.split(|b| *b == 0).collect::<Vec<_>>();
    let mut i = 0;
    let mut files = Vec::new();
    let mut indices = BTreeMap::new();
    while i < tokens.len() && tokens[i].starts_with(b":") {
        let fields = std::str::from_utf8(&tokens[i][1..])?
            .split_whitespace()
            .collect::<Vec<_>>();
        ensure!(fields.len() == 5, "mission.invalid_raw_diff");
        i += 1;
        let first = tokens.get(i).context("mission.invalid_raw_path")?.to_vec();
        i += 1;
        let (path, old_path, raw_paths) = if fields[4].starts_with(['R', 'C']) {
            let next = tokens.get(i).context("mission.invalid_rename")?.to_vec();
            i += 1;
            (
                next.clone(),
                Some(String::from_utf8_lossy(&first).into_owned()),
                vec![first, next],
            )
        } else {
            (first.clone(), None, vec![first])
        };
        let id = format!("{:x}", Sha256::digest(&path));
        let kind = match fields[4].as_bytes()[0] {
            b'A' => "added",
            b'D' => "deleted",
            b'R' => "renamed",
            b'C' => "copied",
            b'T' => "type_changed",
            b'U' => "unmerged",
            _ => "modified",
        };
        indices.insert(path.clone(), files.len());
        files.push(MissionChangedFile {
            id,
            path: String::from_utf8_lossy(&path).into_owned(),
            old_path,
            kind: kind.into(),
            additions: Some(0),
            deletions: Some(0),
            binary: false,
            old_mode: fields[0].into(),
            new_mode: fields[1].into(),
            raw_paths,
        });
    }
    while i < tokens.len() && !tokens[i].is_empty() {
        let fields = tokens[i].splitn(3, |b| *b == b'\t').collect::<Vec<_>>();
        ensure!(fields.len() == 3, "mission.invalid_numstat");
        i += 1;
        let path = if fields[2].is_empty() {
            let next = tokens
                .get(i + 1)
                .context("mission.invalid_numstat_rename")?;
            i += 2;
            *next
        } else {
            fields[2]
        };
        let file = &mut files[*indices
            .get(path)
            .context("mission.diff_changed_during_query")?];
        file.binary = fields[0] == b"-" || fields[1] == b"-";
        file.additions = if file.binary {
            None
        } else {
            Some(std::str::from_utf8(fields[0])?.parse()?)
        };
        file.deletions = if file.binary {
            None
        } else {
            Some(std::str::from_utf8(fields[1])?.parse()?)
        };
    }
    Ok(files)
}
fn path_os_string(bytes: &[u8]) -> Result<OsString> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        Ok(OsString::from_vec(bytes.to_vec()))
    }
    #[cfg(not(unix))]
    {
        Ok(OsString::from(std::str::from_utf8(bytes)?))
    }
}
fn parse_hunks(patch: &str) -> Result<Vec<DiffHunk>> {
    let mut hunks = Vec::<DiffHunk>::new();
    let mut old = 0;
    let mut new = 0;
    for line in patch.lines() {
        if line.starts_with("@@ ") {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            ensure!(fields.len() >= 4, "mission.invalid_diff_hunk");
            old = fields[1]
                .trim_start_matches('-')
                .split(',')
                .next()
                .context("mission.invalid_diff_hunk")?
                .parse()?;
            new = fields[2]
                .trim_start_matches('+')
                .split(',')
                .next()
                .context("mission.invalid_diff_hunk")?
                .parse()?;
            hunks.push(DiffHunk {
                old_start: old,
                new_start: new,
                lines: Vec::new(),
            });
        } else if let Some(hunk) = hunks.last_mut() {
            let (kind, old_line, new_line) = match line.as_bytes().first() {
                Some(b'+') => {
                    let n = new;
                    new += 1;
                    ("addition", None, Some(n))
                }
                Some(b'-') => {
                    let n = old;
                    old += 1;
                    ("deletion", Some(n), None)
                }
                Some(b' ') => {
                    let o = old;
                    let n = new;
                    old += 1;
                    new += 1;
                    ("context", Some(o), Some(n))
                }
                Some(b'\\') => ("metadata", None, None),
                _ => continue,
            };
            hunk.lines.push(DiffLine {
                kind: kind.into(),
                text: line[1..].to_string(),
                old_line,
                new_line,
            });
        }
    }
    Ok(hunks)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    async fn fixture() -> (Fixture, MissionGit, GitRepository, MissionWorkspace) {
        let git = MissionGit::new(
            crate::runtime_discovery::resolve_active_command_path("git")
                .expect("Git required for real worktree test"),
        )
        .unwrap();
        let root = std::env::temp_dir().join(format!("loom-mission-git-test-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let repo = root.join("app");
        fs::create_dir(&repo).unwrap();
        git.bytes(&repo, &["init", "-b", "main"]).await.unwrap();
        git.bytes(&repo, &["config", "user.name", "Mission Test"])
            .await
            .unwrap();
        git.bytes(&repo, &["config", "user.email", "mission@example.invalid"])
            .await
            .unwrap();
        git.bytes(&repo, &["config", "core.autocrlf", "false"])
            .await
            .unwrap();
        for (name, body) in [
            ("edit.txt", "original\n"),
            ("remove.txt", "remove\n"),
            ("rename.txt", "stable rename\n"),
            ("mode.sh", "echo test\n"),
            (".gitignore", "ignored/\n"),
        ] {
            fs::write(repo.join(name), body).unwrap();
        }
        fs::create_dir(repo.join("src")).unwrap();
        fs::write(repo.join("src/keep.txt"), "keep\n").unwrap();
        git.bytes(&repo, &["add", "."]).await.unwrap();
        git.bytes(&repo, &["commit", "-m", "base"]).await.unwrap();
        let repository = git.inspect(&repo.join("src")).await.unwrap().unwrap();
        let path = root.join("app-mission-rvm_test");
        let workspace = MissionWorkspace {
            id: "ws".into(),
            mission_id: "rvm_test".into(),
            camp_id: "camp".into(),
            execution_host_id: "host".into(),
            source_directory: repo.join("src").to_str().unwrap().into(),
            repository_root: repo.to_str().unwrap().into(),
            git_common_dir: repository.common_dir.to_str().unwrap().into(),
            worktree_path: path.to_str().unwrap().into(),
            working_directory: path.join("src").to_str().unwrap().into(),
            base_branch: repository.base_branch.clone(),
            branch: "loom/mission/rvm_test".into(),
            base_sha: repository.base_sha.clone(),
            preparation_token: Uuid::new_v4().to_string(),
            preparation_kind: "create".into(),
            generation: 1,
            state: "preparing".into(),
            cleanup_command_id: None,
            cleanup_expected_branch_oid: None,
            cleanup_worktree_removed: false,
            cleanup_branch_removed: false,
            diagnostic: None,
        };
        (Fixture(root), git, repository, workspace)
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_materialize_accepts_a_verbatim_canonical_repository_path() {
        let (_fixture, git, _repo, mut workspace) = fixture().await;
        assert!(workspace.repository_root.starts_with(r"\\?\"));

        git.materialize(&workspace).await.unwrap();
        workspace.state = "ready".into();
        git.validate_execution_workspace(&workspace).await.unwrap();
        git.cleanup(&workspace).await.unwrap();
    }

    #[tokio::test]
    async fn persistent_worktree_preserves_source_recovers_owned_creation_and_retains_branch_on_delete()
     {
        let (_fixture, git, repo, mut workspace) = fixture().await;
        fs::write(repo.root.join("edit.txt"), "source dirty\n").unwrap();
        assert!(
            git.candidate_available(
                &repo,
                Path::new(&workspace.worktree_path),
                &workspace.branch
            )
            .await
            .unwrap()
        );
        fs::create_dir(&workspace.worktree_path).unwrap();
        fs::write(
            Path::new(&workspace.worktree_path).join("unrelated"),
            "preserve",
        )
        .unwrap();
        assert!(
            !git.candidate_available(
                &repo,
                Path::new(&workspace.worktree_path),
                &workspace.branch
            )
            .await
            .unwrap()
        );
        assert!(
            git.materialize(&workspace)
                .await
                .unwrap_err()
                .is::<NameOccupied>()
        );
        assert_eq!(
            fs::read_to_string(Path::new(&workspace.worktree_path).join("unrelated")).unwrap(),
            "preserve"
        );
        fs::remove_dir_all(&workspace.worktree_path).unwrap();
        // Simulate interruption after Git registered the tree, before Core wrote the admin marker.
        let staging = MissionGit::staging_root(&workspace).unwrap();
        fs::create_dir(&staging).unwrap();
        fs::write(staging.join("owner"), &workspace.preparation_token).unwrap();
        git.bytes(
            &repo.root,
            &[
                "worktree",
                "add",
                "-b",
                &workspace.branch,
                staging.join("checkout").to_str().unwrap(),
                &workspace.base_sha,
            ],
        )
        .await
        .unwrap();
        git.materialize(&workspace).await.unwrap();
        workspace.state = "ready".into();
        git.validate_execution_workspace(&workspace).await.unwrap();
        git.materialize(&workspace).await.unwrap();
        assert_eq!(
            fs::read_to_string(Path::new(&workspace.worktree_path).join("edit.txt")).unwrap(),
            "original\n"
        );
        assert_eq!(
            fs::read_to_string(repo.root.join("edit.txt")).unwrap(),
            "source dirty\n"
        );
        git.clear_invocations();
        let verified = git.prepare_worktree_cleanup(&workspace).await.unwrap();
        let expected_oid = verified.managed_branch_oid().unwrap().to_string();
        let managed_reference = verified.managed_reference().to_string();
        git.remove_verified_worktree(&workspace, &verified)
            .await
            .unwrap();
        git.delete_branch_expected(&workspace, &managed_reference, &expected_oid)
            .await
            .unwrap();
        let cleanup_calls = git.take_invocations();
        assert_eq!(
            cleanup_calls.len(),
            4,
            "ordinary cleanup must use one observation, worktree removal, occupancy check and conditional ref deletion: {cleanup_calls:#?}"
        );
        assert_eq!(cleanup_calls[0][0], "rev-parse");
        assert!(
            cleanup_calls[1]
                .windows(2)
                .any(|args| args == ["worktree", "remove"])
        );
        assert!(
            cleanup_calls[2]
                .windows(2)
                .any(|args| args == ["worktree", "list"])
        );
        assert!(cleanup_calls[3].iter().any(|arg| arg == "update-ref"));
        assert!(cleanup_calls[3].iter().any(|arg| arg == "--no-deref"));
        assert!(!Path::new(&workspace.worktree_path).exists());
        git.bytes(&repo.root, &["branch", &workspace.branch, &expected_oid])
            .await
            .unwrap();
        workspace.preparation_token = Uuid::new_v4().to_string();
        workspace.preparation_kind = "restore".into();
        workspace.state = "preparing".into();
        git.restore(&workspace).await.unwrap();
        workspace.state = "ready".into();
        git.validate_execution_workspace(&workspace).await.unwrap();
        git.bytes(
            Path::new(&workspace.worktree_path),
            &["checkout", "--detach"],
        )
        .await
        .unwrap();
        assert_eq!(git.current_branch(&workspace).await.unwrap(), None);
        assert!(matches!(
            git.observe_checkout(&workspace).await,
            MissionCheckoutState::Detached { .. }
        ));
        git.validate_execution_workspace(&workspace).await.unwrap();
        let reference = git.cleanup_branch_reference(&workspace).await.unwrap();
        git.prepare_worktree_cleanup(&workspace).await.unwrap();
        fs::write(
            Path::new(&workspace.worktree_path).join("detached-result.txt"),
            "detached\n",
        )
        .unwrap();
        git.bytes(
            Path::new(&workspace.worktree_path),
            &["add", "detached-result.txt"],
        )
        .await
        .unwrap();
        git.bytes(
            Path::new(&workspace.worktree_path),
            &["commit", "-m", "detached result"],
        )
        .await
        .unwrap();
        assert!(
            git.prepare_worktree_cleanup(&workspace)
                .await
                .unwrap_err()
                .to_string()
                .contains("mission.detached_head_unreachable")
        );
        git.bytes(
            Path::new(&workspace.worktree_path),
            &["branch", "external/detached-preserved"],
        )
        .await
        .unwrap();
        git.prepare_worktree_cleanup(&workspace).await.unwrap();
        git.bytes(
            Path::new(&workspace.worktree_path),
            &["checkout", &workspace.branch],
        )
        .await
        .unwrap();
        git.bytes(&repo.root, &["branch", "-D", "external/detached-preserved"])
            .await
            .unwrap();
        git.validate_execution_workspace(&workspace).await.unwrap();
        let managed_oid = git.branch_oid(&workspace).await.unwrap().unwrap();
        let worktree = Path::new(&workspace.worktree_path);
        git.bytes(worktree, &["switch", "-c", "external/validation"])
            .await
            .unwrap();
        fs::write(worktree.join("external-untracked.txt"), "preserve\n").unwrap();
        git.bytes(&repo.root, &["branch", "-D", &workspace.branch])
            .await
            .unwrap();
        assert!(git.branch_oid(&workspace).await.unwrap().is_none());
        git.validate_execution_workspace(&workspace).await.unwrap();
        assert!(matches!(
            git.observe_checkout(&workspace).await,
            MissionCheckoutState::Branch { branch, .. } if branch == "external/validation"
        ));
        assert!(
            git.cleanup(&workspace)
                .await
                .unwrap_err()
                .to_string()
                .contains("mission.workspace_dirty")
        );
        assert_eq!(
            fs::read_to_string(worktree.join("external-untracked.txt")).unwrap(),
            "preserve\n"
        );
        git.bytes(worktree, &["add", "external-untracked.txt"])
            .await
            .unwrap();
        git.bytes(worktree, &["commit", "-m", "preserve external result"])
            .await
            .unwrap();
        let external_oid = git
            .text(worktree, &["rev-parse", "HEAD^{commit}"])
            .await
            .unwrap();
        git.cleanup(&workspace).await.unwrap();
        assert!(!worktree.exists());
        assert_eq!(
            git.text(&repo.root, &["rev-parse", "external/validation^{commit}"])
                .await
                .unwrap(),
            external_oid
        );
        git.bytes(&repo.root, &["branch", &workspace.branch, &managed_oid])
            .await
            .unwrap();
        workspace.preparation_token = Uuid::new_v4().to_string();
        workspace.preparation_kind = "restore".into();
        workspace.state = "preparing".into();
        git.restore(&workspace).await.unwrap();
        workspace.state = "ready".into();
        git.validate_execution_workspace(&workspace).await.unwrap();
        git.bytes(&repo.root, &["branch", "-D", "external/validation"])
            .await
            .unwrap();
        let admin = git.admin_dir(worktree).await.unwrap();
        let head_path = admin.join("HEAD");
        let head_contents = fs::read(&head_path).unwrap();
        fs::write(
            &head_path,
            "ref: refs/heads/checkout-observation-unavailable\n",
        )
        .unwrap();
        assert_eq!(
            git.observe_checkout(&workspace).await,
            MissionCheckoutState::Unavailable
        );
        git.validate_execution_workspace(&workspace).await.unwrap();
        fs::write(&head_path, head_contents).unwrap();
        let expected = git.branch_oid(&workspace).await.unwrap().unwrap();
        fs::remove_dir_all(&workspace.worktree_path).unwrap();
        assert!(
            git.delete_branch_expected(&workspace, &reference, &expected)
                .await
                .unwrap_err()
                .to_string()
                .contains("mission.branch_in_use")
        );
        fs::write(&head_path, "ref: refs/heads/external/stale-registration\n").unwrap();
        git.cleanup(&workspace).await.unwrap();
        assert!(!Path::new(&workspace.worktree_path).exists());
        assert_eq!(
            git.branch_oid(&workspace).await.unwrap().as_deref(),
            Some(expected.as_str())
        );
        assert!(
            !git.candidate_available(
                &repo,
                Path::new(&workspace.worktree_path),
                &workspace.branch
            )
            .await
            .unwrap()
        );
        git.cleanup(&workspace).await.unwrap();
        git.delete_branch_expected(&workspace, &reference, &expected)
            .await
            .unwrap();
        git.delete_branch_expected(&workspace, &reference, &expected)
            .await
            .unwrap();
        assert!(git.branch_oid(&workspace).await.unwrap().is_none());
        assert!(
            git.candidate_available(
                &repo,
                Path::new(&workspace.worktree_path),
                &workspace.branch
            )
            .await
            .unwrap()
        );
        assert!(git.validate_execution_workspace(&workspace).await.is_err());
        let non_git = repo.root.parent().unwrap().join("plain");
        fs::create_dir(&non_git).unwrap();
        assert!(git.inspect(&non_git).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn restore_keeps_branch_content_and_expected_oid_fences_branch_deletion() {
        let (_fixture, git, repo, mut workspace) = fixture().await;
        git.materialize(&workspace).await.unwrap();
        workspace.state = "ready".into();
        let worktree = PathBuf::from(&workspace.worktree_path);
        fs::write(worktree.join("mission-result.txt"), "kept\n").unwrap();
        git.bytes(&worktree, &["add", "mission-result.txt"])
            .await
            .unwrap();
        git.bytes(&worktree, &["commit", "-m", "mission result"])
            .await
            .unwrap();
        let expected = git.branch_oid(&workspace).await.unwrap().unwrap();
        let reference = git.cleanup_branch_reference(&workspace).await.unwrap();

        git.cleanup(&workspace).await.unwrap();
        assert!(!worktree.exists());
        workspace.preparation_token = Uuid::new_v4().to_string();
        workspace.preparation_kind = "restore".into();
        workspace.state = "preparing".into();
        git.restore(&workspace).await.unwrap();
        workspace.state = "ready".into();
        git.validate_execution_workspace(&workspace).await.unwrap();
        assert_eq!(
            fs::read_to_string(worktree.join("mission-result.txt")).unwrap(),
            "kept\n"
        );

        git.cleanup(&workspace).await.unwrap();
        let other = repo.root.parent().unwrap().join("other-worktree");
        git.bytes(
            &repo.root,
            &[
                "worktree",
                "add",
                other.to_str().unwrap(),
                &workspace.branch,
            ],
        )
        .await
        .unwrap();
        assert!(
            git.delete_branch_expected(&workspace, &reference, &expected)
                .await
                .unwrap_err()
                .to_string()
                .contains("mission.branch_in_use")
        );
        git.bytes(
            &repo.root,
            &["worktree", "remove", "--force", other.to_str().unwrap()],
        )
        .await
        .unwrap();
        fs::write(repo.root.join("replacement.txt"), "replacement\n").unwrap();
        git.bytes(&repo.root, &["add", "replacement.txt"])
            .await
            .unwrap();
        git.bytes(&repo.root, &["commit", "-m", "replacement"])
            .await
            .unwrap();
        let replacement = git
            .text(&repo.root, &["rev-parse", "HEAD^{commit}"])
            .await
            .unwrap();
        git.bytes(
            &repo.root,
            &[
                "update-ref",
                &format!("refs/heads/{}", workspace.branch),
                &replacement,
                &expected,
            ],
        )
        .await
        .unwrap();
        assert!(
            git.delete_branch_expected(&workspace, &reference, &expected)
                .await
                .unwrap_err()
                .to_string()
                .contains("mission.branch_changed")
        );
        assert_eq!(
            git.branch_oid(&workspace).await.unwrap().as_deref(),
            Some(replacement.as_str())
        );
        git.delete_branch_expected(&workspace, &reference, &replacement)
            .await
            .unwrap();
        assert!(git.branch_oid(&workspace).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn fixed_base_diff_is_final_net_content_without_mutating_real_index() {
        let (_fixture, git, _repo, mut workspace) = fixture().await;
        git.materialize(&workspace).await.unwrap();
        workspace.state = "ready".into();
        let cwd = Path::new(&workspace.worktree_path);
        fs::write(cwd.join("edit.txt"), "committed\n").unwrap();
        git.bytes(cwd, &["add", "edit.txt"]).await.unwrap();
        git.bytes(cwd, &["commit", "-m", "mission commit"])
            .await
            .unwrap();
        fs::write(cwd.join("edit.txt"), "staged\n").unwrap();
        git.bytes(cwd, &["add", "edit.txt"]).await.unwrap();
        fs::write(cwd.join("edit.txt"), "final\n").unwrap();
        git.bytes(cwd, &["mv", "rename.txt", "renamed.txt"])
            .await
            .unwrap();
        fs::remove_file(cwd.join("remove.txt")).unwrap();
        let special_name = if cfg!(windows) {
            "space 中文 file"
        } else {
            "tab\t中文\nfile"
        };
        for (name, body) in [
            ("new.txt", b"new\n".as_slice()),
            (special_name, b"special\n"),
            ("empty", b""),
            ("binary", b"a\0b"),
        ] {
            fs::write(cwd.join(name), body).unwrap();
        }
        fs::create_dir(cwd.join("ignored")).unwrap();
        fs::write(cwd.join("ignored/hidden"), "ignore").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(cwd.join("mode.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        git.bytes(cwd, &["update-index", "--split-index"])
            .await
            .unwrap();
        let index = git
            .text(
                cwd,
                &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            )
            .await
            .unwrap();
        let before = fs::read(&index).unwrap();
        let head = git.text(cwd, &["rev-parse", "HEAD"]).await.unwrap();
        git.reset_command_count();
        let read_started_at = Instant::now();
        let snapshot = git
            .prepare_diff_snapshot(&workspace)
            .await
            .unwrap()
            .into_snapshot();
        let read_elapsed = read_started_at.elapsed();
        assert_eq!(
            git.command_count(),
            3,
            "normal split-index changes read must use metadata, temporary-index preparation and diff only"
        );
        eprintln!(
            "mission changes fixture: commands={} elapsed_ms={}",
            git.command_count(),
            read_elapsed.as_millis()
        );
        let files = snapshot.files();
        for name in [
            "edit.txt",
            "renamed.txt",
            "remove.txt",
            "new.txt",
            special_name,
            "empty",
            "binary",
        ] {
            assert!(
                files.iter().any(|f| f.path == name),
                "missing {name}: {files:?}"
            );
        }
        assert!(files.iter().all(|f| !f.path.starts_with("ignored/")));
        assert!(files.iter().find(|f| f.path == "binary").unwrap().binary);
        assert_eq!(
            files
                .iter()
                .find(|f| f.path == "renamed.txt")
                .unwrap()
                .old_path
                .as_deref(),
            Some("rename.txt")
        );
        let edit = files.iter().find(|f| f.path == "edit.txt").unwrap().clone();
        assert_eq!((edit.additions, edit.deletions), (Some(1), Some(1)));
        let diff = git
            .file_diff(&workspace, &snapshot, &edit.id)
            .await
            .unwrap();
        assert!(diff.patch.contains("-original\n+final"));
        assert!(!diff.patch.contains("staged"));
        assert_eq!(diff.hunks[0].lines[0].old_line, Some(1));
        let renamed = files
            .iter()
            .find(|f| f.path == "renamed.txt")
            .unwrap()
            .clone();
        let renamed_diff = git
            .file_diff(&workspace, &snapshot, &renamed.id)
            .await
            .unwrap();
        assert!(renamed_diff.patch.contains("a/rename.txt"));
        assert!(renamed_diff.patch.contains("b/renamed.txt"));
        assert_eq!(fs::read(&index).unwrap(), before);
        assert_eq!(git.text(cwd, &["rev-parse", "HEAD"]).await.unwrap(), head);
        fs::write(cwd.join("edit.txt"), "original\n").unwrap();
        let refreshed = git
            .prepare_diff_snapshot(&workspace)
            .await
            .unwrap()
            .into_snapshot();
        assert!(!refreshed.files().iter().any(|f| f.path == "edit.txt"));
        assert!(
            git.file_diff(&workspace, &snapshot, &edit.id)
                .await
                .is_err()
        );
        fs::write(cwd.join("staged-after-refresh.txt"), "staged\n").unwrap();
        git.bytes(cwd, &["add", "staged-after-refresh.txt"])
            .await
            .unwrap();
        fs::write(cwd.join("src/keep.txt"), "unstaged\n").unwrap();
        fs::write(cwd.join("untracked-after-refresh.txt"), "untracked\n").unwrap();
        let same_head_refresh = git
            .prepare_diff_snapshot(&workspace)
            .await
            .unwrap()
            .into_snapshot();
        for path in [
            "staged-after-refresh.txt",
            "src/keep.txt",
            "untracked-after-refresh.txt",
        ] {
            assert!(
                same_head_refresh
                    .files()
                    .iter()
                    .any(|file| file.path == path),
                "same-HEAD refresh omitted {path}"
            );
        }
        assert_eq!(git.text(cwd, &["rev-parse", "HEAD"]).await.unwrap(), head);

        let mut cache = MissionDiffSnapshotCache::default();
        let first_view_id = refreshed.view_id().to_string();
        let latest_view_id = same_head_refresh.view_id().to_string();
        cache.insert(workspace.mission_id.clone(), refreshed);
        cache.insert(workspace.mission_id.clone(), same_head_refresh.clone());
        assert!(
            cache
                .get(&workspace.mission_id, &workspace, &first_view_id)
                .is_some()
        );
        assert!(
            cache
                .get(&workspace.mission_id, &workspace, &latest_view_id)
                .is_some()
        );

        let base_sha = workspace.base_sha.clone();
        workspace.base_sha = "f".repeat(40);
        git.validate_execution_workspace(&workspace).await.unwrap();
        let (checkout_state, unavailable_base) =
            git.prepare_diff_snapshot_observed(&workspace).await;
        assert!(matches!(
            checkout_state,
            MissionCheckoutState::Branch { branch, .. } if branch == workspace.branch
        ));
        assert!(
            unavailable_base
                .err()
                .unwrap()
                .to_string()
                .contains("mission.base_unavailable")
        );
        workspace.base_sha = base_sha;
        assert!(
            git.cleanup(&workspace)
                .await
                .unwrap_err()
                .to_string()
                .contains("mission.workspace_dirty")
        );
        git.bytes(cwd, &["add", "-A"]).await.unwrap();
        git.bytes(cwd, &["commit", "-m", "settle diff fixture"])
            .await
            .unwrap();
        git.cleanup(&workspace).await.unwrap();
    }

    #[tokio::test]
    async fn private_index_preserves_conflicts_sparse_checkout_and_assume_unchanged() {
        {
            let (_fixture, git, _repo, mut workspace) = fixture().await;
            git.materialize(&workspace).await.unwrap();
            workspace.state = "ready".into();
            let cwd = Path::new(&workspace.worktree_path);
            git.bytes(cwd, &["switch", "-c", "conflict-side"])
                .await
                .unwrap();
            fs::write(cwd.join("edit.txt"), "side\n").unwrap();
            git.bytes(cwd, &["add", "edit.txt"]).await.unwrap();
            git.bytes(cwd, &["commit", "-m", "side change"])
                .await
                .unwrap();
            git.bytes(cwd, &["switch", &workspace.branch])
                .await
                .unwrap();
            fs::write(cwd.join("edit.txt"), "managed\n").unwrap();
            git.bytes(cwd, &["add", "edit.txt"]).await.unwrap();
            git.bytes(cwd, &["commit", "-m", "managed change"])
                .await
                .unwrap();
            let merge = git
                .output(cwd, &["merge".into(), "conflict-side".into()], None, None)
                .await
                .unwrap();
            assert!(!merge.status.success());
            let unmerged_before = git.bytes(cwd, &["ls-files", "-u", "-z"]).await.unwrap();
            assert!(!unmerged_before.is_empty());
            let index = git
                .text(
                    cwd,
                    &["rev-parse", "--path-format=absolute", "--git-path", "index"],
                )
                .await
                .unwrap();
            let index_before = fs::read(&index).unwrap();
            git.reset_command_count();
            let snapshot = git
                .prepare_diff_snapshot(&workspace)
                .await
                .unwrap()
                .into_snapshot();
            assert_eq!(git.command_count(), 3);
            assert!(snapshot.files().iter().any(|file| file.path == "edit.txt"));
            assert_eq!(fs::read(&index).unwrap(), index_before);
            assert_eq!(
                git.bytes(cwd, &["ls-files", "-u", "-z"]).await.unwrap(),
                unmerged_before
            );
        }

        {
            let (_fixture, git, repo, mut workspace) = fixture().await;
            fs::write(repo.root.join("src/sparse-visible.txt"), "base\n").unwrap();
            git.bytes(&repo.root, &["add", "src/sparse-visible.txt"])
                .await
                .unwrap();
            git.bytes(&repo.root, &["commit", "-m", "add sparse fixture"])
                .await
                .unwrap();
            workspace.base_sha = git
                .text(&repo.root, &["rev-parse", "HEAD^{commit}"])
                .await
                .unwrap();
            git.materialize(&workspace).await.unwrap();
            workspace.state = "ready".into();
            let cwd = Path::new(&workspace.worktree_path);
            git.bytes(
                cwd,
                &["sparse-checkout", "init", "--cone", "--sparse-index"],
            )
            .await
            .unwrap();
            git.bytes(cwd, &["sparse-checkout", "set", "src"])
                .await
                .unwrap();
            git.bytes(cwd, &["update-index", "--assume-unchanged", "src/keep.txt"])
                .await
                .unwrap();
            fs::write(cwd.join("src/keep.txt"), "assumed\n").unwrap();
            fs::write(cwd.join("src/sparse-visible.txt"), "changed\n").unwrap();
            fs::write(cwd.join("src/sparse-new.txt"), "new\n").unwrap();
            let index = git
                .text(
                    cwd,
                    &["rev-parse", "--path-format=absolute", "--git-path", "index"],
                )
                .await
                .unwrap();
            let index_before = fs::read(&index).unwrap();
            git.reset_command_count();
            let snapshot = git
                .prepare_diff_snapshot(&workspace)
                .await
                .unwrap()
                .into_snapshot();
            assert_eq!(git.command_count(), 3);
            assert!(
                snapshot
                    .files()
                    .iter()
                    .any(|file| file.path == "src/sparse-visible.txt")
            );
            assert!(
                snapshot
                    .files()
                    .iter()
                    .any(|file| file.path == "src/sparse-new.txt")
            );
            assert!(
                snapshot
                    .files()
                    .iter()
                    .all(|file| file.path != "src/keep.txt" && !file.path.starts_with("docs/"))
            );
            assert_eq!(fs::read(&index).unwrap(), index_before);
            assert!(
                git.text(cwd, &["ls-files", "-v", "src/keep.txt"])
                    .await
                    .unwrap()
                    .starts_with("h ")
            );
        }
    }

    /// A Mission may be prepared on this Host and on remote Nodes at once. Every
    /// local reader must select the local host's row even when the remote row sorts
    /// first, so a remote workspace is never this Host's execution directory, cleanup
    /// target or cleanup projection.
    #[test]
    fn local_readers_ignore_the_remote_row_that_sorts_first() {
        use crate::collaboration::{CollaborationService, CreateThreadCommand};
        use crate::command::{ActorRef, CommandEnvelope};
        let (mut database, directory) = crate::test_support::seeded_runtime_database_fast();
        let project = directory.join("workspace");
        fs::create_dir_all(&project).unwrap();
        let created = CollaborationService::default()
            .create_camp(
                &mut database,
                &CommandEnvelope {
                    command_id: "local-readers-host-scope".into(),
                    actor: ActorRef::User {
                        user_id: "local_user".into(),
                    },
                    camp_id: None,
                    expected_versions: Vec::new(),
                    execution_epoch: None,
                    payload: CreateThreadCommand::for_test_with_members(
                        project.to_string_lossy().into_owned(),
                        &["agent_1"],
                        "agent_1",
                    ),
                },
            )
            .unwrap();
        let camp_id = created.result.payload["threadId"]
            .as_str()
            .unwrap()
            .to_owned();
        let connection = database.connection();
        let local_host: String = connection
            .query_row(
                "SELECT id FROM mission_execution_host WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO mission(id,number,camp_id,title,description,status,created_at,updated_at)
                 VALUES('mission_host_scope',1,?1,'Both hosts','','in_progress','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
                [&camp_id],
            )
            .unwrap();
        let insert = |id: &str,
                      host: &str,
                      worktree: &str,
                      state: &str,
                      diagnostic: Option<&str>,
                      created_at: &str| {
            connection
                .execute(
                    "INSERT INTO mission_workspace(
                        id,mission_id,camp_id,execution_host_id,source_directory,repository_root,
                        git_common_dir,worktree_path,working_directory,base_branch,branch,base_sha,
                        preparation_token,preparation_kind,generation,state,diagnostic,
                        created_at,updated_at
                     ) VALUES(?1,'mission_host_scope',?2,?3,'/source','/source','/source/.git',
                        ?4,?4,'main','loom/mission/host_scope','base','token','create',1,?5,?6,?7,?7)",
                    rusqlite::params![id, camp_id, host, worktree, state, diagnostic, created_at],
                )
                .unwrap();
        };
        // The remote row is the oldest row, so `load_workspaces(..).first()` is the
        // remote one: a host-blind reader would answer with another machine's state.
        insert(
            "ws_remote",
            "node_b",
            "/srv/remote-worktree",
            "cleanup_failed",
            Some("remote failure"),
            "2026-01-01T00:00:01Z",
        );
        insert(
            "ws_local",
            &local_host,
            "/srv/local-worktree",
            "ready",
            None,
            "2026-01-01T00:00:02Z",
        );
        let local = local_workspace(connection, "mission_host_scope")
            .unwrap()
            .expect("the local row is the one this Host owns");
        assert_eq!(local.id, "ws_local");
        assert_eq!(local.execution_host_id, local_host);
        // The local row is ready and unowned by any run, so it is a cleanable target
        // with no failure projection; the remote row's diagnostic must not leak here.
        assert_eq!(
            cleanup_projection(connection, "mission_host_scope", &camp_id).unwrap(),
            (true, true, true, None)
        );
        assert_eq!(
            execution_directory(connection, &camp_id).unwrap(),
            Some("/srv/local-worktree".to_owned())
        );
        // With no local row at all there is nothing this Host may read or clean, even
        // though the Mission still has a ready remote workspace.
        connection
            .execute("DELETE FROM mission_workspace WHERE id='ws_local'", [])
            .unwrap();
        assert!(
            local_workspace(connection, "mission_host_scope")
                .unwrap()
                .is_none()
        );
        assert_eq!(
            cleanup_projection(connection, "mission_host_scope", &camp_id).unwrap(),
            (false, false, false, None)
        );
        assert_eq!(execution_directory(connection, &camp_id).unwrap(), None);
    }

    /// A real repository with one commit: the parent Run's own checkout plus a Core-owned
    /// child root outside it.
    async fn child_repo_fixture() -> (Fixture, MissionGit, PathBuf, PathBuf) {
        let git = MissionGit::new(
            crate::runtime_discovery::resolve_active_command_path("git")
                .expect("Git required for a real child worktree test"),
        )
        .unwrap();
        let root = std::env::temp_dir().join(format!("loom-pi-child-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let repo = root.join("app");
        fs::create_dir(&repo).unwrap();
        git.bytes(&repo, &["init", "-b", "main"]).await.unwrap();
        git.bytes(&repo, &["config", "user.name", "Child Test"])
            .await
            .unwrap();
        git.bytes(&repo, &["config", "user.email", "child@example.invalid"])
            .await
            .unwrap();
        git.bytes(&repo, &["config", "core.autocrlf", "false"])
            .await
            .unwrap();
        fs::write(repo.join("shared.txt"), "parent\n").unwrap();
        // One extra tracked file so a test can export a real deletion.
        fs::write(repo.join("remove.txt"), "remove me\n").unwrap();
        git.bytes(&repo, &["add", "."]).await.unwrap();
        git.bytes(&repo, &["commit", "-m", "base"]).await.unwrap();
        let children = root.join("pi-subagent-worktrees");
        (Fixture(root), git, repo, children)
    }

    /// Two children write the SAME path with different contents at the same time: each keeps
    /// its own work, the parent checkout is never written through, and every mutating Git
    /// operation ran alone on the repository's writer queue.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_children_write_the_same_name_without_touching_the_parent() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let parent_head = git.text(&repo, &["rev-parse", "HEAD"]).await.unwrap();
        let repository = git.inspect(&repo).await.unwrap().unwrap();
        let writer = git_writer(&repository.common_dir).await;
        let queued = Arc::clone(
            GIT_WRITERS
                .lock()
                .unwrap()
                .get(&repository.common_dir)
                .unwrap(),
        );
        assert!(
            queued.try_lock().is_err(),
            "same-repository config writers must queue"
        );
        drop(writer);
        let call_ids = [
            format!("sha256:{}", "a".repeat(64)),
            format!("sha256:{}", "b".repeat(64)),
        ];
        let (first, second) = tokio::join!(
            ChildWorktree::create(&repo, &children, &call_ids[0]),
            ChildWorktree::create(&repo, &children, &call_ids[1])
        );
        let (first, second) = (first.unwrap(), second.unwrap());
        assert_ne!(first.worktree_path(), second.worktree_path());
        assert_eq!(first.base_sha(), parent_head.as_str());
        assert_eq!(second.base_sha(), parent_head.as_str());
        fs::write(first.worktree_path().join("result.txt"), "first\n").unwrap();
        fs::write(second.worktree_path().join("result.txt"), "second\n").unwrap();
        assert_eq!(
            fs::read_to_string(first.worktree_path().join("result.txt")).unwrap(),
            "first\n"
        );
        assert_eq!(
            fs::read_to_string(second.worktree_path().join("result.txt")).unwrap(),
            "second\n"
        );
        // The parent's own checkout still holds exactly what it held before the children ran.
        assert!(!repo.join("result.txt").exists());
        assert_eq!(
            fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "parent\n"
        );
        assert!(
            git.bytes(&repo, &["status", "--porcelain"])
                .await
                .unwrap()
                .is_empty()
        );
        let started = first.evidence();
        assert_eq!(started["mode"], CHILD_WORKTREE_MODE);
        assert_eq!(started["cleanupStatus"], "prepared");
        assert_eq!(started["changedFiles"], serde_json::json!([]));
        assert_eq!(started["diffSummary"], "");
        assert!(
            serde_json::to_vec(&started).unwrap().len() <= CHILD_MAX_EVIDENCE_BYTES,
            "the ownership metadata must always fit the audit budget"
        );
        assert_eq!(
            started["worktreePath"].as_str().unwrap(),
            &first.worktree_path().to_string_lossy()[..]
        );
        for child in [&first, &second] {
            let changes = child.changes().await.unwrap();
            assert_eq!(changes.files, vec!["result.txt".to_string()]);
            assert_eq!(changes.total, 1);
            assert_eq!(changes.dirty, 1);
            let settlement = child.finish(true).await;
            assert!(settlement.retained(), "uncommitted work is never deleted");
            assert_eq!(settlement.changes().unwrap().total, 1);
            let evidence = child.settlement_evidence(&settlement);
            assert_eq!(evidence["cleanupStatus"], "retained");
            assert_eq!(evidence["changedFiles"], serde_json::json!(["result.txt"]));
            assert!(
                serde_json::to_vec(&evidence).unwrap().len() <= CHILD_MAX_EVIDENCE_BYTES,
                "the settled evidence must fit the audit budget too"
            );
            assert!(
                evidence["diffSummary"]
                    .as_str()
                    .unwrap()
                    .contains("sha256:")
            );
            assert!(child.worktree_path().is_dir());
        }
        // Both concurrent add/remove sequences completed without config.lock races.
    }

    /// No Git and no independent worktree means no writing child: the request is refused
    /// instead of silently handing the Run the parent's tree.
    #[tokio::test]
    async fn child_worktree_refuses_a_directory_without_git() {
        let root = std::env::temp_dir().join(format!("loom-pi-child-plain-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("plain")).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let plain = root.join("plain");
        let children = root.join("pi-subagent-worktrees");
        let error = ChildWorktree::create(&plain, &children, "sha256:plain")
            .await
            .err()
            .expect("a writing child needs Git and its own worktree");
        assert!(
            error
                .to_string()
                .contains("pi.subagent_repository_required"),
            "{error:#}"
        );
        assert!(!children.exists());
        let _ = fs::remove_dir_all(&root);
    }

    /// The production local snapshot fetch uses a private ref, never shared `FETCH_HEAD`.
    #[tokio::test]
    async fn child_base_fetch_uses_a_private_ref_and_never_writes_fetch_head() {
        let (fixture, git, repo, children) = child_repo_fixture().await;
        let _fixture = fixture;
        let release = git.text(&repo, &["rev-parse", "HEAD"]).await.unwrap();
        let fetch_head = git
            .text(
                &repo,
                &[
                    "rev-parse",
                    "--path-format=absolute",
                    "--git-path",
                    "FETCH_HEAD",
                ],
            )
            .await
            .unwrap();
        assert!(!Path::new(&fetch_head).exists());
        git.reset_command_count();
        let child = ChildWorktree::create(&repo, &children, "sha256:fetch")
            .await
            .unwrap();
        assert_eq!(child.base_sha(), release.as_str());
        let calls = child.git.take_invocations();
        let fetch = calls
            .iter()
            .find(|args| args.iter().any(|arg| arg == "fetch"))
            .expect("the base came from a fetch");
        for expected in [
            "--no-write-fetch-head",
            "--no-tags",
            "--no-recurse-submodules",
            "--end-of-options",
        ] {
            assert!(
                fetch.iter().any(|arg| arg.as_str() == expected),
                "missing {expected}: {fetch:?}"
            );
        }
        assert!(
            fetch
                .iter()
                .any(|arg| arg == &format!("+{release}:refs/loom/pi-subagent/{}", child.id())),
            "{fetch:?}"
        );
        // The private ref existed only for this call, and FETCH_HEAD was never written.
        assert!(!Path::new(&fetch_head).exists());
        assert!(
            git.bytes(
                &repo,
                &["for-each-ref", "--format=%(refname)", "refs/loom/"],
            )
            .await
            .unwrap()
            .is_empty()
        );
        assert!(matches!(
            child.finish(true).await,
            ChildSettlement::Removed { .. }
        ));
    }

    /// Only a proven-clean tree whose process tree the caller confirmed is deleted. Unconfirmed
    /// teardown, uncommitted work and even an empty commit all keep the tree.
    #[tokio::test]
    async fn clean_child_is_removed_only_after_tree_confirmation() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let clean = ChildWorktree::create(&repo, &children, "sha256:clean")
            .await
            .unwrap();
        let clean_path = clean.worktree_path().to_path_buf();
        let unconfirmed = clean.finish(false).await;
        assert!(
            matches!(
                &unconfirmed,
                ChildSettlement::Retained {
                    reason: "tree_unconfirmed",
                    ..
                }
            ),
            "{unconfirmed:?}"
        );
        assert!(clean_path.is_dir());
        let removed = clean.finish(true).await;
        assert!(matches!(&removed, ChildSettlement::Removed { .. }));
        assert_eq!(removed.cleanup_status(), "removed");
        assert!(!clean_path.exists());
        assert!(
            clean.settlement_evidence(&removed)["changedFiles"]
                .as_array()
                .unwrap()
                .is_empty()
        );

        let dirty = ChildWorktree::create(&repo, &children, "sha256:dirty")
            .await
            .unwrap();
        fs::write(dirty.worktree_path().join("kept.txt"), "kept\n").unwrap();
        let retained = dirty.finish(true).await;
        assert!(
            matches!(
                &retained,
                ChildSettlement::Retained {
                    reason: "changed",
                    ..
                }
            ),
            "{retained:?}"
        );
        assert!(dirty.worktree_path().join("kept.txt").is_file());

        let committing = ChildWorktree::create(&repo, &children, "sha256:commit")
            .await
            .unwrap();
        fs::write(
            committing.worktree_path().join("committed.txt"),
            "committed\n",
        )
        .unwrap();
        git.bytes(committing.worktree_path(), &["add", "committed.txt"])
            .await
            .unwrap();
        git.bytes(
            committing.worktree_path(),
            &["commit", "-m", "child commit"],
        )
        .await
        .unwrap();
        let committed = committing.finish(true).await;
        assert!(
            matches!(
                &committed,
                ChildSettlement::Retained {
                    reason: "changed",
                    ..
                }
            ),
            "a commit is work too: {committed:?}"
        );

        let empty = ChildWorktree::create(&repo, &children, "sha256:empty")
            .await
            .unwrap();
        git.bytes(
            empty.worktree_path(),
            &["commit", "--allow-empty", "-m", "empty"],
        )
        .await
        .unwrap();
        let empty_settlement = empty.finish(true).await;
        assert!(
            matches!(
                &empty_settlement,
                ChildSettlement::Retained {
                    reason: "commits",
                    ..
                }
            ),
            "{empty_settlement:?}"
        );
        assert!(empty.worktree_path().is_dir());
    }

    /// A Run-private managed patch directory beside the fixture's repository.
    fn patch_root(repo: &Path) -> PathBuf {
        let directory = repo.parent().unwrap().join("patches");
        fs::create_dir_all(&directory).unwrap();
        directory
    }

    /// A child's exported patch covers every shape of change at once — a modified tracked file, a
    /// staged-but-uncommitted edit, a deletion and an untracked new file — and exporting it leaves
    /// the child's real index byte-identical.
    #[tokio::test]
    async fn child_patch_export_covers_modified_added_and_deleted_paths_without_touching_the_index()
    {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let child = ChildWorktree::create(&repo, &children, "sha256:patch-shapes")
            .await
            .unwrap();
        let tree = child.worktree_path().to_path_buf();
        let status_before = git
            .text(&tree, &["status", "--porcelain=v1"])
            .await
            .unwrap();
        assert!(status_before.is_empty(), "a fresh child tree is clean");
        fs::write(tree.join("shared.txt"), "child edit\n").unwrap();
        fs::write(tree.join("added.txt"), "added\n").unwrap();
        fs::remove_file(tree.join("remove.txt")).unwrap();
        // One edit is staged and the rest is not: a `base..HEAD` view would export the tracked
        // half only, and an index-only view the other.
        git.bytes(&tree, &["add", "shared.txt"]).await.unwrap();
        let index = PathBuf::from(
            git.text(
                &tree,
                &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            )
            .await
            .unwrap(),
        );
        let index_before = fs::read(&index).unwrap();
        let patch = child
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("one changed child exports one patch");
        assert_eq!(
            fs::read(&index).unwrap(),
            index_before,
            "exporting a patch must not write the child's real index"
        );
        assert!(
            patch.path.starts_with(&patches),
            "the patch lives in the managed directory: {}",
            patch.path.display()
        );
        assert!(
            !patch.path.starts_with(&tree),
            "the patch is never written into the tree it describes"
        );
        let bytes = fs::read(&patch.path).unwrap();
        assert_eq!(patch.sha256, format!("{:x}", Sha256::digest(&bytes)));
        let document = String::from_utf8(bytes).unwrap();
        assert_eq!(document.matches("diff --git ").count(), 3, "{document}");
        assert!(document.contains("--- a/shared.txt"), "{document}");
        assert!(document.contains("+child edit"), "{document}");
        assert!(document.contains("new file mode"), "{document}");
        assert!(document.contains("added.txt"), "{document}");
        assert!(document.contains("deleted file mode"), "{document}");
        assert!(document.contains("remove.txt"), "{document}");
        // The export never staged the untracked file in the child's real index either.
        assert_eq!(
            git.text(&tree, &["diff", "--cached", "--name-only"])
                .await
                .unwrap(),
            "shared.txt"
        );
        let status = git
            .text(&tree, &["status", "--porcelain=v1"])
            .await
            .unwrap();
        assert!(status.contains("?? added.txt"), "{status}");
        assert!(status.contains(" D remove.txt"), "{status}");
    }

    /// A tree that changed nothing exports no patch at all: no file, and both audit fields
    /// `null`. A tree that committed its work AND then edited it again exports both halves, which
    /// is exactly what a `base..HEAD` diff would have dropped.
    #[tokio::test]
    async fn child_patch_is_empty_for_a_clean_tree_and_covers_committed_work() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let clean = ChildWorktree::create(&repo, &children, "sha256:patch-clean")
            .await
            .unwrap();
        let empty = clean.export_patch(&patches).await.unwrap();
        assert!(empty.is_none(), "a clean child exports no patch");
        assert_eq!(
            fs::read_dir(&patches).unwrap().count(),
            0,
            "a zero-change child writes no patch file at all"
        );
        let removed = clean.finish(true).await;
        assert!(matches!(&removed, ChildSettlement::Removed { .. }));
        let evidence = clean.settlement_evidence(&removed);
        assert!(evidence["patchPath"].is_null(), "{evidence}");
        assert!(evidence["patchSha256"].is_null(), "{evidence}");

        let committing = ChildWorktree::create(&repo, &children, "sha256:patch-committed")
            .await
            .unwrap();
        let tree = committing.worktree_path().to_path_buf();
        fs::write(tree.join("shared.txt"), "committed edit\n").unwrap();
        git.bytes(&tree, &["add", "shared.txt"]).await.unwrap();
        git.bytes(&tree, &["commit", "-m", "child commit"])
            .await
            .unwrap();
        fs::write(tree.join("shared.txt"), "committed edit\nworktree edit\n").unwrap();
        let patch = committing
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        let document = String::from_utf8(fs::read(&patch.path).unwrap()).unwrap();
        assert!(document.contains("+committed edit"), "{document}");
        assert!(document.contains("+worktree edit"), "{document}");
        let retained = committing.finish(true).await;
        assert!(retained.retained(), "{retained:?}");
        let evidence = committing.settlement_evidence_with_patch(&retained, Some(&patch));
        let label = patch.path_label();
        assert_eq!(evidence["patchPath"].as_str(), Some(label.as_str()));
        assert_eq!(
            evidence["patchSha256"].as_str(),
            Some(patch.sha256.as_str())
        );
        assert_eq!(evidence["mode"], "worktree_write");
        assert_eq!(patch.sha256.len(), 64, "the digest is a full SHA-256");
        assert_eq!(
            patch.evidence_fields(),
            serde_json::json!({"patchPath": label, "patchSha256": patch.sha256}),
            "the two artifactRef fields are exactly the exported ones"
        );
    }

    #[tokio::test]
    async fn a6_f07_3() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let clean = ChildWorktree::create(&repo, &children, "sha256:patch-clean")
            .await
            .unwrap();
        let empty = clean.export_patch(&patches).await.unwrap();
        assert!(empty.is_none(), "a clean child exports no patch");
        assert_eq!(
            fs::read_dir(&patches).unwrap().count(),
            0,
            "a zero-change child writes no patch file at all"
        );
        let removed = clean.finish(true).await;
        assert!(matches!(&removed, ChildSettlement::Removed { .. }));
        let evidence = clean.settlement_evidence(&removed);
        assert!(evidence["patchPath"].is_null(), "{evidence}");
        assert!(evidence["patchSha256"].is_null(), "{evidence}");

        let committing = ChildWorktree::create(&repo, &children, "sha256:patch-committed")
            .await
            .unwrap();
        let tree = committing.worktree_path().to_path_buf();
        fs::write(tree.join("shared.txt"), "Unicode 茶\n").unwrap();
        git.bytes(&tree, &["add", "shared.txt"]).await.unwrap();
        git.bytes(&tree, &["commit", "-m", "child commit"])
            .await
            .unwrap();
        fs::write(tree.join("shared.txt"), "Unicode 茶\nworktree edit\n").unwrap();
        let patch = committing
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        let document = String::from_utf8(fs::read(&patch.path).unwrap()).unwrap();
        assert!(document.contains("+Unicode 茶"), "{document}");
        assert!(document.contains("+worktree edit"), "{document}");
        let retained = committing.finish(true).await;
        assert!(retained.retained(), "{retained:?}");
        let evidence = committing.settlement_evidence_with_patch(&retained, Some(&patch));
        let label = patch.path_label();
        assert_eq!(evidence["patchPath"].as_str(), Some(label.as_str()));
        assert_eq!(
            evidence["patchSha256"].as_str(),
            Some(patch.sha256.as_str())
        );
        assert_eq!(evidence["mode"], "worktree_write");
        assert_eq!(patch.sha256.len(), 64, "the digest is a full SHA-256");
        assert_eq!(
            patch.evidence_fields(),
            serde_json::json!({"patchPath": label, "patchSha256": patch.sha256}),
            "the two artifactRef fields are exactly the exported ones"
        );
    }

    #[tokio::test]
    async fn a6_f07_1() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let clean = ChildWorktree::create(&repo, &children, "sha256:patch-clean")
            .await
            .unwrap();
        let empty = clean.export_patch(&patches).await.unwrap();
        assert!(empty.is_none(), "a clean child exports no patch");
        assert_eq!(
            fs::read_dir(&patches).unwrap().count(),
            0,
            "a zero-change child writes no patch file at all"
        );
        let removed = clean.finish(true).await;
        assert!(matches!(&removed, ChildSettlement::Removed { .. }));
        let evidence = clean.settlement_evidence(&removed);
        assert!(evidence["patchPath"].is_null(), "{evidence}");
        assert!(evidence["patchSha256"].is_null(), "{evidence}");

        let committing = ChildWorktree::create(&repo, &children, "sha256:patch-committed")
            .await
            .unwrap();
        let tree = committing.worktree_path().to_path_buf();
        fs::write(tree.join("shared.txt"), "short note\n").unwrap();
        git.bytes(&tree, &["add", "shared.txt"]).await.unwrap();
        git.bytes(&tree, &["commit", "-m", "child commit"])
            .await
            .unwrap();
        fs::write(tree.join("shared.txt"), "short note\nworktree edit\n").unwrap();
        let patch = committing
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        let document = String::from_utf8(fs::read(&patch.path).unwrap()).unwrap();
        assert!(document.contains("+short note"), "{document}");
        assert!(document.contains("+worktree edit"), "{document}");
        let retained = committing.finish(true).await;
        assert!(retained.retained(), "{retained:?}");
        let evidence = committing.settlement_evidence_with_patch(&retained, Some(&patch));
        let label = patch.path_label();
        assert_eq!(evidence["patchPath"].as_str(), Some(label.as_str()));
        assert_eq!(
            evidence["patchSha256"].as_str(),
            Some(patch.sha256.as_str())
        );
        assert_eq!(evidence["mode"], "worktree_write");
        assert_eq!(patch.sha256.len(), 64, "the digest is a full SHA-256");
        assert_eq!(
            patch.evidence_fields(),
            serde_json::json!({"patchPath": label, "patchSha256": patch.sha256}),
            "the two artifactRef fields are exactly the exported ones"
        );
    }

    #[tokio::test]
    async fn a6_f07_2() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let clean = ChildWorktree::create(&repo, &children, "sha256:patch-clean")
            .await
            .unwrap();
        let empty = clean.export_patch(&patches).await.unwrap();
        assert!(empty.is_none(), "a clean child exports no patch");
        assert_eq!(
            fs::read_dir(&patches).unwrap().count(),
            0,
            "a zero-change child writes no patch file at all"
        );
        let removed = clean.finish(true).await;
        assert!(matches!(&removed, ChildSettlement::Removed { .. }));
        let evidence = clean.settlement_evidence(&removed);
        assert!(evidence["patchPath"].is_null(), "{evidence}");
        assert!(evidence["patchSha256"].is_null(), "{evidence}");

        let committing = ChildWorktree::create(&repo, &children, "sha256:patch-committed")
            .await
            .unwrap();
        let tree = committing.worktree_path().to_path_buf();
        fs::write(tree.join("shared.txt"), "two words\n").unwrap();
        git.bytes(&tree, &["add", "shared.txt"]).await.unwrap();
        git.bytes(&tree, &["commit", "-m", "child commit"])
            .await
            .unwrap();
        fs::write(tree.join("shared.txt"), "two words\nworktree edit\n").unwrap();
        let patch = committing
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        let document = String::from_utf8(fs::read(&patch.path).unwrap()).unwrap();
        assert!(document.contains("+two words"), "{document}");
        assert!(document.contains("+worktree edit"), "{document}");
        let retained = committing.finish(true).await;
        assert!(retained.retained(), "{retained:?}");
        let evidence = committing.settlement_evidence_with_patch(&retained, Some(&patch));
        let label = patch.path_label();
        assert_eq!(evidence["patchPath"].as_str(), Some(label.as_str()));
        assert_eq!(
            evidence["patchSha256"].as_str(),
            Some(patch.sha256.as_str())
        );
        assert_eq!(evidence["mode"], "worktree_write");
        assert_eq!(patch.sha256.len(), 64, "the digest is a full SHA-256");
        assert_eq!(
            patch.evidence_fields(),
            serde_json::json!({"patchPath": label, "patchSha256": patch.sha256}),
            "the two artifactRef fields are exactly the exported ones"
        );
    }

    #[tokio::test]
    async fn a6_f07_0() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let clean = ChildWorktree::create(&repo, &children, "sha256:patch-clean")
            .await
            .unwrap();
        let empty = clean.export_patch(&patches).await.unwrap();
        assert!(empty.is_none(), "a clean child exports no patch");
        assert_eq!(
            fs::read_dir(&patches).unwrap().count(),
            0,
            "a zero-change child writes no patch file at all"
        );
        let removed = clean.finish(true).await;
        assert!(matches!(&removed, ChildSettlement::Removed { .. }));
        let evidence = clean.settlement_evidence(&removed);
        assert!(evidence["patchPath"].is_null(), "{evidence}");
        assert!(evidence["patchSha256"].is_null(), "{evidence}");

        let committing = ChildWorktree::create(&repo, &children, "sha256:patch-committed")
            .await
            .unwrap();
        let tree = committing.worktree_path().to_path_buf();
        fs::write(tree.join("shared.txt"), "alpha\n").unwrap();
        git.bytes(&tree, &["add", "shared.txt"]).await.unwrap();
        git.bytes(&tree, &["commit", "-m", "child commit"])
            .await
            .unwrap();
        fs::write(tree.join("shared.txt"), "alpha\nworktree edit\n").unwrap();
        let patch = committing
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        let document = String::from_utf8(fs::read(&patch.path).unwrap()).unwrap();
        assert!(document.contains("+alpha"), "{document}");
        assert!(document.contains("+worktree edit"), "{document}");
        let retained = committing.finish(true).await;
        assert!(retained.retained(), "{retained:?}");
        let evidence = committing.settlement_evidence_with_patch(&retained, Some(&patch));
        let label = patch.path_label();
        assert_eq!(evidence["patchPath"].as_str(), Some(label.as_str()));
        assert_eq!(
            evidence["patchSha256"].as_str(),
            Some(patch.sha256.as_str())
        );
        assert_eq!(evidence["mode"], "worktree_write");
        assert_eq!(patch.sha256.len(), 64, "the digest is a full SHA-256");
        assert_eq!(
            patch.evidence_fields(),
            serde_json::json!({"patchPath": label, "patchSha256": patch.sha256}),
            "the two artifactRef fields are exactly the exported ones"
        );
    }

    /// The minimal controlled application: the check writes nothing, the apply writes the parent's
    /// WORKING TREE only, and nothing is staged, committed, merged or written into the child tree.
    /// One round trip covers all four shapes at once: a modified file, a new text file, a deleted
    /// file, a binary file with 0x00 bytes and an empty new file.
    #[tokio::test]
    async fn child_patch_applies_onto_the_parent_tree_without_staging_or_committing() {
        let (_fixture, git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let child = ChildWorktree::create(&repo, &children, "sha256:patch-apply")
            .await
            .unwrap();
        let tree = child.worktree_path().to_path_buf();
        let binary: &[u8] = b"\x00\x01\x02\x00\xff\x00binary\n\x00";
        fs::write(tree.join("shared.txt"), "child result\n").unwrap();
        fs::write(tree.join("added.txt"), "added\n").unwrap();
        fs::write(tree.join("blob.bin"), binary).unwrap();
        fs::write(tree.join("empty.txt"), "").unwrap();
        fs::remove_file(tree.join("remove.txt")).unwrap();
        let patch = child
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        let head = git.text(&repo, &["rev-parse", "HEAD"]).await.unwrap();
        let check = check_child_patch(&repo, &patch).await.unwrap();
        assert!(!check.applied, "a check never applies");
        assert_eq!(check.sha256, patch.sha256);
        assert_eq!(check.files, 5, "modify + add + delete + binary + empty");
        assert_eq!(
            fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "parent\n",
            "the check leaves the parent tree byte-identical"
        );
        assert_eq!(
            fs::read_to_string(repo.join("remove.txt")).unwrap(),
            "remove me\n",
            "the check never performs the deletion"
        );
        for absent in ["added.txt", "blob.bin", "empty.txt"] {
            assert!(!repo.join(absent).exists(), "the check creates nothing");
        }
        let applied = apply_child_patch(&repo, &patch).await.unwrap();
        assert!(applied.applied);
        assert_eq!(applied.files, 5, "the same five paths are really applied");
        assert_eq!(applied.sha256, patch.sha256);
        assert_eq!(
            fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "child result\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("added.txt")).unwrap(),
            "added\n"
        );
        // A binary change and an empty new file are real results: the bytes must survive exactly.
        assert_eq!(fs::read(repo.join("blob.bin")).unwrap(), binary.to_vec());
        assert_eq!(
            fs::metadata(repo.join("empty.txt")).unwrap().len(),
            0,
            "an empty new file is created, not skipped"
        );
        assert_eq!(
            fs::read_to_string(tree.join("empty.txt")).unwrap(),
            "",
            "the child's own empty file is untouched"
        );
        // The deletion really lands in the parent working tree, and only there.
        assert!(!repo.join("remove.txt").exists(), "the deletion is applied");
        assert_eq!(
            git.text(&repo, &["diff", "--name-status"]).await.unwrap(),
            "D\tremove.txt\nM\tshared.txt",
            "the parent reviews one ordinary unstaged diff"
        );
        assert_eq!(
            git.text(&repo, &["rev-parse", "HEAD"]).await.unwrap(),
            head,
            "nothing is committed"
        );
        assert!(
            git.text(&repo, &["diff", "--cached", "--name-only"])
                .await
                .unwrap()
                .is_empty(),
            "nothing is staged"
        );
        let status = git
            .text(&repo, &["status", "--porcelain=v1"])
            .await
            .unwrap();
        for path in ["shared.txt", "added.txt", "blob.bin", "empty.txt"] {
            assert!(status.contains(path), "{path} missing from {status}");
        }
        assert!(status.contains("remove.txt"), "{status}");
        assert_eq!(
            fs::read_to_string(tree.join("shared.txt")).unwrap(),
            "child result\n",
            "the child tree is never the apply target"
        );
        // Re-checking the SAME patch against the now-applied parent is a conflict, and a check
        // still writes nothing: every applied byte, and the deletion, stay exactly as they are.
        let before = fs::read(repo.join("shared.txt")).unwrap();
        let error = check_child_patch(&repo, &patch)
            .await
            .expect_err("the applied tree no longer matches the patch")
            .to_string();
        assert!(error.contains("pi.subagent_patch_conflict"), "{error}");
        assert_eq!(fs::read(repo.join("shared.txt")).unwrap(), before);
        assert_eq!(fs::read(repo.join("blob.bin")).unwrap(), binary.to_vec());
        assert_eq!(fs::metadata(repo.join("empty.txt")).unwrap().len(), 0);
        assert!(
            !repo.join("remove.txt").exists(),
            "a refused check never resurrects a deleted path"
        );
        assert_eq!(
            git.text(&repo, &["rev-parse", "HEAD"]).await.unwrap(),
            head,
            "a refused check changes no history"
        );
    }

    /// A conflicting or tampered patch is refused, and the parent tree keeps exactly its bytes: the
    /// check runs first, so the only failure mode that can write is the write itself.
    #[tokio::test]
    async fn a_conflicting_or_tampered_child_patch_leaves_the_parent_tree_unchanged() {
        let (_fixture, _git, repo, children) = child_repo_fixture().await;
        let patches = patch_root(&repo);
        let child = ChildWorktree::create(&repo, &children, "sha256:patch-conflict")
            .await
            .unwrap();
        let tree = child.worktree_path().to_path_buf();
        fs::write(tree.join("shared.txt"), "child result\n").unwrap();
        fs::write(tree.join("added.txt"), "added\n").unwrap();
        let patch = child
            .export_patch(&patches)
            .await
            .unwrap()
            .expect("a changed child exports a patch");
        // The parent moved the same file after the child branched: this patch no longer fits.
        fs::write(repo.join("shared.txt"), "parent moved on\n").unwrap();
        let error = apply_child_patch(&repo, &patch)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("pi.subagent_patch_conflict"), "{error}");
        assert_eq!(
            fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "parent moved on\n",
            "a refused patch writes nothing at all"
        );
        assert!(!repo.join("added.txt").exists());
        // A patch file rewritten after its digest was reported is refused before Git is asked.
        fs::write(repo.join("shared.txt"), "parent\n").unwrap();
        let path = patch.path.clone();
        fs::write(
            &path,
            "diff --git a/shared.txt b/shared.txt\n--- a/shared.txt\n+++ b/shared.txt\n@@ -1 +1 @@\n-parent\n+tampered\n",
        )
        .unwrap();
        let error = apply_child_patch(&repo, &patch)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("pi.subagent_patch_digest_mismatch"),
            "{error}"
        );
        assert_eq!(
            fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "parent\n"
        );
        // Re-opening the rewritten file with the recorded digest refuses it too.
        assert!(ChildPatchExport::load(&path, &patch.sha256).is_err());
        // A patch whose file disappeared is refused, and the parent keeps its bytes.
        fs::remove_file(&path).unwrap();
        let error = apply_child_patch(&repo, &patch)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("pi.subagent_patch_missing"), "{error}");
        assert_eq!(
            fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "parent\n"
        );
    }

    /// Patch names, header counts and the managed directory are pure decisions: no Git, no child.
    #[test]
    fn child_patch_names_and_header_counts_are_bounded_and_safe() {
        let name = child_patch_file_name(
            "0f8fad5b-d9cb-469f-a165-70867728950e",
            "sha256:abc/../../etc",
        )
        .unwrap();
        assert!(name.ends_with(".patch"));
        assert!(!name.contains('/') && !name.contains('\\'), "{name}");
        assert!(!name.starts_with('.'), "{name}");
        assert!(name.chars().count() <= CHILD_MAX_PATCH_NAME_CHARS);
        assert_eq!(
            child_patch_file_name("child-1", "call-1").unwrap(),
            "child-1-call-1.patch"
        );
        assert!(child_patch_file_name("", "call-1").is_err());
        assert!(child_patch_file_name("child/1", "call-1").is_err());
        assert!(child_patch_file_name("child-1", "").is_err());
        assert!(
            child_patch_file_name("child-1", &"a".repeat(400))
                .unwrap()
                .chars()
                .count()
                <= CHILD_MAX_PATCH_NAME_CHARS
        );
        // Only a real header at column 0 counts; a body line that quotes one never does.
        let document = b"diff --git a/one b/one\nindex 1..2 100644\n--- a/one\n+++ b/one\n@@ -1 +1 @@\n-old\n+new\n+diff --git a/two b/two\n diff --git a/three b/three\ndiff --git a/four b/four\n";
        assert_eq!(count_patch_headers(document), 2);
        assert_eq!(count_patch_headers(b""), 0);
        assert_eq!(count_patch_headers(b"just text\n"), 0);
    }

    #[test]
    fn child_patch_directory_is_refused_inside_the_trees_it_describes() {
        let root = std::env::temp_dir().join(format!("loom-pi-patch-root-{}", Uuid::new_v4()));
        let _fixture = Fixture(root.clone());
        let repo = root.join("app");
        let worktree = root.join("children/one");
        let managed = root.join("patches");
        let inside_tree = worktree.join("sub");
        let inside_repo = repo.join("sub");
        for directory in [&repo, &worktree, &managed, &inside_tree, &inside_repo] {
            fs::create_dir_all(directory).unwrap();
        }
        let repo = fs::canonicalize(&repo).unwrap();
        let worktree = fs::canonicalize(&worktree).unwrap();
        let managed = fs::canonicalize(&managed).unwrap();
        assert_eq!(
            prepare_child_patch_directory(&managed, &worktree, &repo).unwrap(),
            managed
        );
        for (directory, code) in [
            (
                inside_tree.as_path(),
                "pi.subagent_patch_root_inside_worktree",
            ),
            (
                inside_repo.as_path(),
                "pi.subagent_patch_root_inside_repository",
            ),
            (worktree.as_path(), "pi.subagent_patch_root_inside_worktree"),
            (repo.as_path(), "pi.subagent_patch_root_inside_repository"),
        ] {
            let error = prepare_child_patch_directory(directory, &worktree, &repo)
                .unwrap_err()
                .to_string();
            assert!(error.contains(code), "{directory:?}: {error}");
        }
        // An ancestor of the repository is refused, a missing directory is never created for the
        // caller, and neither is a relative one.
        let above = fs::canonicalize(root.parent().unwrap()).unwrap();
        assert!(prepare_child_patch_directory(&above, &worktree, &repo).is_err());
        let missing = root.join("missing");
        let error = prepare_child_patch_directory(&missing, &worktree, &repo)
            .unwrap_err()
            .to_string();
        assert!(error.contains("pi.subagent_patch_root_missing"), "{error}");
        assert!(!missing.exists());
        assert!(prepare_child_patch_directory(Path::new("relative"), &worktree, &repo).is_err());
    }

    /// The ledger is projected from the audit the parent already emits, one row per child, and
    /// the Mission's one-worktree-per-repository rule is untouched.
    #[test]
    fn child_ledger_projects_audits_without_weakening_mission_workspace() {
        let (database, _directory) = crate::test_support::seeded_runtime_database_fast();
        let connection = database.connection();
        let child_workspace = |id: &str, cleanup_status: &str| {
            serde_json::json!({
                "mode": "worktree_write",
                "id": id,
                "childCallId": "sha256:child",
                "gitCommonDir": "/srv/repo/.git",
                "repositoryRoot": "/srv/repo",
                "worktreePath": format!("/srv/children/{id}"),
                "workingDirectory": format!("/srv/children/{id}"),
                "baseSha": "a".repeat(40),
                "baseKind": "parent_head",
                "branchOrRef": format!("detached@{}", "a".repeat(40)),
                "changedFiles": [],
                "diffSummary": "",
                "cleanupStatus": cleanup_status,
            })
        };
        let insert = |event_type: &str, payload: &serde_json::Value| {
            connection
                .execute(
                    "INSERT INTO event_log(
                        event_id,event_type,payload_json,camp_id,entity_type,entity_id,
                        actor_type,actor_id,source_agent_run_id,execution_epoch,created_at
                     ) VALUES(?1,?2,?3,'camp-child','agent_run','run-child',
                        'agent','agent_1','run-child',7,'2026-01-01T00:00:00Z')",
                    rusqlite::params![
                        Uuid::new_v4().to_string(),
                        event_type,
                        serde_json::to_string(payload).unwrap()
                    ],
                )
                .unwrap();
        };
        insert(
            "loom.subagent.started",
            &serde_json::json!({
                "schema": "loom.pi-subagent.v1",
                "childCallId": "sha256:child",
                "childWorkspace": child_workspace("child-one", "prepared"),
            }),
        );
        let started: (String, String, String, Option<String>) = connection
            .query_row(
                "SELECT mode,status,branch_or_ref,finished_at FROM pi_subagent_child WHERE id='child-one'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(started.0, "worktree_write");
        assert_eq!(started.1, "prepared");
        assert_eq!(started.2, format!("detached@{}", "a".repeat(40)));
        assert_eq!(started.3, None);
        insert(
            "loom.subagent.terminal",
            &serde_json::json!({
                "schema": "loom.pi-subagent.v1",
                "childCallId": "sha256:child",
                "cleanupConfirmed": false,
                "childWorkspace": {
                    "mode": "worktree_write",
                    "id": "child-one",
                    "childCallId": "sha256:child",
                    "gitCommonDir": "/srv/repo/.git",
                    "repositoryRoot": "/srv/repo",
                    "worktreePath": "/srv/children/child-one",
                    "workingDirectory": "/srv/children/child-one",
                    "baseSha": "a".repeat(40),
                    "baseKind": "parent_head",
                    "branchOrRef": format!("detached@{}", "a".repeat(40)),
                    "changedFiles": ["result.txt"],
                    "diffSummary": "1 file(s) changed; 1 listed, 0 omitted",
                    "cleanupStatus": "retained",
                },
            }),
        );
        let settled: (String, String, String, Option<String>) = connection
            .query_row(
                "SELECT status,changed_files_json,diff_summary,finished_at
                 FROM pi_subagent_child WHERE id='child-one'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(settled.0, "retained");
        assert_eq!(settled.1, "[\"result.txt\"]");
        assert!(settled.2.starts_with("1 file(s) changed"));
        assert!(settled.3.is_some());
        // A late `started` never demotes a settled row back to `prepared`.
        insert(
            "loom.subagent.started",
            &serde_json::json!({
                "schema": "loom.pi-subagent.v1",
                "childWorkspace": child_workspace("child-one", "prepared"),
            }),
        );
        let status: String = connection
            .query_row(
                "SELECT status FROM pi_subagent_child WHERE id='child-one'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "retained");
        // Two children of the same repository coexist: the ledger is keyed by child, not by
        // Mission, so no Mission-wide uniqueness had to be weakened.
        insert(
            "loom.subagent.started",
            &serde_json::json!({
                "schema": "loom.pi-subagent.v1",
                "childWorkspace": child_workspace("child-two", "prepared"),
            }),
        );
        let children: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM pi_subagent_child WHERE git_common_dir='/srv/repo/.git'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(children, 2);
        let insert_workspace = |id: &str| {
            connection.execute(
                "INSERT INTO mission_workspace(
                    id,mission_id,camp_id,execution_host_id,source_directory,repository_root,
                    git_common_dir,worktree_path,working_directory,base_branch,branch,base_sha,
                    preparation_token,preparation_kind,generation,state,created_at,updated_at
                 ) VALUES(?1,'mission-child','camp-child','host-1','/srv/repo','/srv/repo',
                    '/srv/repo/.git',?2,?2,'main','loom/mission/001','a','token','create',1,
                    'ready','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
                rusqlite::params![id, format!("/srv/children/{id}")],
            )
        };
        insert_workspace("workspace-one").unwrap();
        assert!(
            insert_workspace("workspace-two").is_err(),
            "one Mission worktree per host and repository is still enforced"
        );
    }
}
