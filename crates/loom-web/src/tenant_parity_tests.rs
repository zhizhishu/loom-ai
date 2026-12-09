//! Tenant-isolation regressions for the Owner/Member workspace boundary.
//!
//! Real temporary trees, real production resolvers and request structs, no mocks.
//! The handlers (`member_request`, `capabilities`, `workspaces::*`,
//! `resources::files`) need `State<WebState>` and have no state-free constructor,
//! so their Session/body decisions are exercised through the same functions they
//! call, and reachability is pinned by the route-wiring test at the end. The
//! member HTTP extraction is not driven here. The actual anchored directory
//! listing/create/write primitives used by those handlers are exercised below,
//! including a deterministic parent-link replacement regression on Linux.

use crate::auth::{CLOUD_OWNER_ID, Session, Sessions};
use crate::identity_store::UserRole;
use crate::tenants;
use crate::{
    member_approval_enabled, member_channels_enabled, member_nodes_enabled,
    member_operation_allowed, owner_route_denial, session_tenant_key,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const MEMBER_A: &str = "usr_0000000000000001";
const MEMBER_B: &str = "usr_0000000000000002";

/// A temporary tree removed on drop, including on assertion failure.
struct TempTree {
    root: PathBuf,
}

impl TempTree {
    fn new(label: &str) -> Self {
        // Canonicalize the temp base first: `admit_tenant_workspace_root` checks
        // every ancestor for links, and some platforms (e.g. `/var` on macOS) put
        // the temp directory behind one. The fixture must not depend on that.
        let base =
            std::fs::canonicalize(std::env::temp_dir()).unwrap_or_else(|_| std::env::temp_dir());
        let root = base.join(format!(
            "loom-tenant-parity-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).expect("create the temporary root");
        Self { root }
    }

    fn dir(&self, parts: &[&str]) -> PathBuf {
        let path = parts
            .iter()
            .fold(self.root.clone(), |path, part| path.join(part));
        std::fs::create_dir_all(&path).expect("create a fixture directory");
        path
    }

    fn file(&self, parts: &[&str], bytes: &[u8]) -> PathBuf {
        let path = parts
            .iter()
            .fold(self.root.clone(), |path, part| path.join(part));
        std::fs::create_dir_all(path.parent().expect("fixture parent")).expect("parent");
        std::fs::write(&path, bytes).expect("write a fixture file");
        path
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// One installation: the Owner tree plus two member tenants laid out the way
/// `TenantManager` lays them out (`<data>/users/<id>/workspaces`).
struct Tenants {
    tree: TempTree,
    owner_ws: PathBuf,
    a_user: PathBuf,
    a_ws: PathBuf,
    b_ws: PathBuf,
}

impl Tenants {
    fn new() -> Self {
        let tree = TempTree::new("tenants");
        let owner_ws = tree.dir(&["owner", "workspaces"]);
        let a_user = tree.dir(&["users", MEMBER_A]);
        let a_ws = tree.dir(&["users", MEMBER_A, "workspaces"]);
        let b_ws = tree.dir(&["users", MEMBER_B, "workspaces"]);
        tree.file(
            &["owner", "workspaces", "owner-project", "notes.md"],
            b"owner notes",
        );
        tree.file(
            &["users", MEMBER_A, "workspaces", "alpha", "notes.md"],
            b"tenant A notes",
        );
        tree.file(
            &["users", MEMBER_B, "workspaces", "beta", "secret.md"],
            b"tenant B secret",
        );
        // A sibling whose *name* starts with the tenant tree: a string prefix
        // comparison would admit it, a component boundary never does.
        tree.file(
            &["users", MEMBER_A, "workspaces-evil", "outside.txt"],
            b"not tenant A",
        );
        // The tests that compare a validated path with this fixture's own text
        // rely on the fixture spelling already being canonical (on Windows
        // `canonicalize` returns a `\\?\` verbatim form). Fail loudly here if a
        // platform ever violates that, instead of in a tenant assertion.
        assert_eq!(same_tree(&a_ws), a_ws, "the fixture root must be canonical");
        assert_eq!(same_tree(&b_ws), b_ws, "the fixture root must be canonical");
        Self {
            tree,
            owner_ws,
            a_user,
            a_ws,
            b_ws,
        }
    }

    fn a_project(&self) -> PathBuf {
        self.a_ws.join("alpha")
    }
    fn a_notes(&self) -> PathBuf {
        self.a_project().join("notes.md")
    }
    fn b_secret(&self) -> PathBuf {
        self.b_ws.join("beta").join("secret.md")
    }
    fn evil(&self) -> PathBuf {
        self.tree
            .root
            .join("users")
            .join(MEMBER_A)
            .join("workspaces-evil")
    }
}

/// A real `Session` minted through the production ticket path, so the identity
/// and Owner-ness are the registry's decision rather than a literal.
fn session_for(cloud_user_id: &str) -> Arc<Session> {
    let sessions = Sessions::new(&crate::new_token().expect("administrator token"))
        .expect("in-memory session registry");
    let ticket = sessions
        .login_ticket_for_user(cloud_user_id)
        .expect("ticket");
    let grant = sessions.authorize_ticket(&ticket).expect("grant");
    sessions
        .issue_ticket(grant, crate::new_token().expect("client id"))
        .expect("session")
        .1
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn home_directory() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
}

fn host_credentials() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    #[cfg(unix)]
    {
        paths.push(PathBuf::from("/etc/passwd"));
        paths.push(PathBuf::from("/root/.ssh/id_ed25519"));
    }
    #[cfg(windows)]
    {
        paths.push(PathBuf::from(r"C:\Windows\win.ini"));
        paths.push(PathBuf::from(r"C:\Windows\System32\config\SAM"));
    }
    paths
}

/// Compare by subtree, never by prefix spelling: an existing path is canonicalized
/// (Windows verbatim forms), a missing one is its canonical parent plus the final
/// component.
fn same_tree(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => same_tree(parent).join(name),
        _ => path.to_path_buf(),
    }
}

#[track_caller]
fn assert_same_path(actual: &Path, expected: &Path, label: &str) {
    assert_eq!(
        same_tree(actual),
        same_tree(expected),
        "{label}: wrong path"
    );
}

#[track_caller]
fn assert_refused(root: &Path, requested: &Path, label: &str) {
    assert!(
        tenants::resolve_tenant_workspace_path(root, requested).is_err(),
        "{label}: {} must be refused",
        requested.display()
    );
    assert!(
        tenants::resolve_tenant_workspace_creation_path(root, requested).is_err(),
        "{label}: {} must be refused for creation too",
        requested.display()
    );
}

#[track_caller]
fn assert_params_refused(root: &Path, method: &str, params: Value) {
    let mut body = params;
    let outcome = crate::validate_member_workspace_params(root, method, &mut body);
    assert!(outcome.is_err(), "{method} must refuse {body}");
}

#[track_caller]
fn assert_params_untouched(root: &Path, method: &str, params: Value) {
    let mut body = params.clone();
    crate::validate_member_workspace_params(root, method, &mut body)
        .unwrap_or_else(|failure| panic!("{method} must be admitted: {failure:#}"));
    assert_eq!(
        body, params,
        "{method} carries no workspace path, nothing may be rewritten"
    );
}

// -- the trusted tenant key -------------------------------------------------

#[test]
fn the_session_identity_is_the_only_tenant_selector() {
    assert_eq!(session_tenant_key(&session_for(CLOUD_OWNER_ID)), None);
    for member in [MEMBER_A, MEMBER_B, "usr_owner", "ownerly"] {
        let session = session_for(member);
        assert!(!session.is_cloud_owner(), "{member} must not be the Owner");
        assert_eq!(session_tenant_key(&session), Some(member));
    }
}

// -- the resolver -----------------------------------------------------------

#[test]
fn each_tenant_resolves_only_its_own_tree() {
    let tenants = Tenants::new();
    let owner_notes = tenants.owner_ws.join("owner-project").join("notes.md");
    for (root, file, expected) in [
        (&tenants.a_ws, tenants.a_notes(), "tenant A notes"),
        (&tenants.b_ws, tenants.b_secret(), "tenant B secret"),
        (&tenants.owner_ws, owner_notes, "owner notes"),
    ] {
        let resolved = tenants::resolve_tenant_workspace_path(root, &file)
            .unwrap_or_else(|failure| panic!("own file refused: {failure:#}"));
        assert_same_path(&resolved, &file, "own file");
        assert_eq!(std::fs::read_to_string(resolved).unwrap(), expected);
    }
    // The root itself, and a relative request resolved against the trusted root
    // rather than the process working directory.
    assert_same_path(
        &tenants::resolve_tenant_workspace_path(&tenants.a_ws, &tenants.a_ws).expect("own root"),
        &tenants.a_ws,
        "own root",
    );
    assert_same_path(
        &tenants::resolve_tenant_workspace_path(&tenants.a_ws, Path::new("alpha"))
            .expect("relative"),
        &tenants.a_project(),
        "relative project",
    );

    for (foreign, label) in [
        (tenants.b_secret(), "another tenant's file"),
        (tenants.b_ws.clone(), "another tenant's root"),
        (tenants.owner_ws.clone(), "the Owner tree"),
        (tenants.a_user.join("core"), "the member's own core dir"),
        (tenants.evil(), "the sibling lookalike"),
        (tenants.tree.root.clone(), "the installation root"),
        (tenants.tree.root.join("users"), "the shared users dir"),
        (
            tenants.a_ws.join("..").join(MEMBER_B).join("workspaces"),
            "traversal",
        ),
    ] {
        assert_refused(&tenants.a_ws, &foreign, label);
    }
    // The Owner root is scoped too: it is not a universal root.
    assert_refused(
        &tenants.owner_ws,
        &tenants.a_notes(),
        "member tree from the Owner root",
    );
}

#[test]
fn traversal_escapes_and_host_credentials_are_refused() {
    let tenants = Tenants::new();
    let root = &tenants.a_ws;
    let mut requested = vec![
        (PathBuf::from("/"), "the filesystem root"),
        (root.join(".."), "parent"),
        (root.join("..").join(".."), "two parents"),
        (
            root.join("alpha")
                .join("..")
                .join("..")
                .join("workspaces-evil"),
            "traversal",
        ),
        (PathBuf::from(".."), "relative parent"),
        (
            PathBuf::from("alpha/../../workspaces-evil"),
            "relative traversal",
        ),
        (
            PathBuf::from("notes:stream"),
            "an alternate-data-stream name",
        ),
        (PathBuf::from(vec!["a"; 40].join("/")), "an over-deep path"),
        (PathBuf::from("a".repeat(256)), "an over-long component"),
    ];
    requested.extend(
        host_credentials()
            .into_iter()
            .map(|path| (path, "a host credential")),
    );
    if let Some(home) = home_directory() {
        requested.push((home.clone(), "the login home"));
        requested.push((home.join(".ssh").join("id_rsa"), "a home credential"));
    }
    for (path, label) in requested {
        assert_refused(root, &path, label);
    }
}

#[test]
fn a_missing_child_is_creatable_only_through_the_creation_resolver() {
    // This is the anchor `workspaces::create_directory` / `write_file` share with
    // Core; the handlers themselves need `WebState` and are not driven here.
    let tenants = Tenants::new();
    let root = &tenants.a_ws;
    let missing = tenants.a_project().join("new-project");
    assert!(
        tenants::resolve_tenant_workspace_path(root, &missing).is_err(),
        "the read/browse resolver must not invent a directory"
    );
    let created = tenants::resolve_tenant_workspace_creation_path(root, &missing)
        .expect("a missing child under a checked ancestor is creatable");
    assert_same_path(&created, &missing, "missing project");
    assert!(!created.exists(), "resolving must not create");
    // A missing tail under a *file* is not a directory chain; another tenant's
    // missing child is still another tenant.
    assert!(
        tenants::resolve_tenant_workspace_creation_path(root, &tenants.a_notes().join("child"))
            .is_err()
    );
    assert_refused(
        root,
        &tenants.b_ws.join("not-created-yet"),
        "another tenant's missing child",
    );
    // Once it exists, the read resolver admits the same path.
    std::fs::create_dir(&created).expect("create the project");
    assert_same_path(
        &tenants::resolve_tenant_workspace_path(root, &created).expect("created"),
        &created,
        "created project",
    );
}

#[test]
fn the_workspace_root_must_be_a_real_normalized_directory() {
    let tenants = Tenants::new();
    assert_eq!(
        tenants::admit_tenant_workspace_root(&tenants.a_ws).expect("own root"),
        same_tree(&tenants.a_ws)
    );
    for (root, label) in [
        (
            tenants.tree.root.join("users"),
            "the shared users directory",
        ),
        (tenants.tree.root.join("missing-root"), "a missing root"),
        (
            if cfg!(windows) {
                PathBuf::from(r"C:\")
            } else {
                PathBuf::from("/")
            },
            "the filesystem root",
        ),
        (tenants.a_ws.join(".."), "a root through traversal"),
        (PathBuf::from("relative/workspaces"), "a relative root"),
    ] {
        assert!(
            tenants::admit_tenant_workspace_root(&root).is_err(),
            "{label} must not be admitted"
        );
    }
    let linked = tenants.tree.root.join("linked-workspaces");
    if create_directory_link(&tenants.b_ws, &linked) {
        assert!(
            tenants::admit_tenant_workspace_root(&linked).is_err(),
            "a link is never a root"
        );
        let _ = std::fs::remove_dir(&linked);
    } else {
        skip_unprivileged_symlink();
    }
}

#[test]
fn a_link_inside_the_tenant_cannot_reach_another_tree() {
    let tenants = Tenants::new();
    let link = tenants.a_ws.join("escape");
    if !create_directory_link(&tenants.b_ws, &link) {
        skip_unprivileged_symlink();
        return;
    }
    for requested in [
        link.clone(),
        link.join("secret.md"),
        link.join("new-project"),
    ] {
        assert_refused(&tenants.a_ws, &requested, "a link escape");
    }
    assert!(crate::member_workspace_inspection(&tenants.a_ws, &link).is_err());
    // The target is still fine from its own tenant: the refusal is about the link.
    assert!(tenants::resolve_tenant_workspace_path(&tenants.b_ws, &tenants.b_secret()).is_ok());
    let _ = std::fs::remove_dir(&link);
}

/// Only Windows without Developer Mode reaches this: the directory-link fixture
/// cannot be created there, and the link assertions are skipped instead of being
/// asserted green against a fixture that never existed.
fn skip_unprivileged_symlink() {
    if !cfg!(windows) {
        panic!("the directory-link fixture failed on this platform");
    }
    eprintln!("skipping the link assertions: no symlink privilege on this Windows host");
}

/// Create a directory link. `false` only when the platform refuses symlink creation
/// (Windows without Developer Mode); any other error is a broken fixture.
#[cfg(unix)]
fn create_directory_link(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link)
        .map(|()| true)
        .unwrap_or_else(|error| panic!("link fixture {link:?}: {error}"))
}

#[cfg(windows)]
fn create_directory_link(target: &Path, link: &Path) -> bool {
    match std::os::windows::fs::symlink_dir(target, link) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => false,
        Err(error) => panic!("link fixture {link:?}: {error}"),
    }
}

// -- member workspace parameters -------------------------------------------

#[test]
fn member_inspect_and_validate_paths_are_confined_to_the_tenant() {
    let tenants = Tenants::new();
    let root = &tenants.a_ws;
    let own = text(&tenants.a_project());
    let git_dir = tenants
        .tree
        .dir(&["users", MEMBER_A, "workspaces", "alpha", ".git"]);

    for method in ["workspaces.inspect", "workspaces.validate"] {
        for input in [own.clone(), "alpha".to_owned()] {
            let mut params = json!({"path": input});
            crate::validate_member_workspace_params(root, method, &mut params)
                .unwrap_or_else(|failure| panic!("{method} own project: {failure:#}"));
            assert_eq!(
                params["path"],
                json!(own),
                "{method} must dispatch an absolute path"
            );
        }
        let mut refused = vec![
            json!({"path": text(&tenants.a_notes())}),
            json!({"path": text(&tenants.a_ws.join("new-project"))}),
            json!({"path": text(&git_dir)}),
            json!({"path": text(&tenants.b_ws)}),
            json!({"path": text(&tenants.b_secret())}),
            json!({"path": text(&tenants.owner_ws)}),
            json!({"path": text(&tenants.evil())}),
            json!({"path": text(&tenants.a_ws.join("..").join("workspaces-evil"))}),
            json!({"path": "../workspaces-evil"}),
            json!({"path": text(&tenants.a_user.join("core"))}),
            json!({}),
            json!({"path": null}),
            json!({"path": 7}),
            json!({"path": own, "tenantId": MEMBER_B}),
            json!({"path": own, "root": text(&tenants.b_ws)}),
            json!(null),
        ];
        refused.extend(
            host_credentials()
                .into_iter()
                .map(|path| json!({"path": text(&path)})),
        );
        if let Some(home) = home_directory() {
            refused.push(json!({"path": text(&home)}));
        }
        for params in refused {
            assert_params_refused(root, method, params);
        }
    }
    let _ = std::fs::remove_dir(&git_dir);
}

#[test]
fn member_camps_create_project_path_is_confined_to_the_tenant() {
    let tenants = Tenants::new();
    let root = &tenants.a_ws;
    let own = text(&tenants.a_project());

    let mut params = json!({"workspace": {"projectPath": "alpha"}});
    crate::validate_member_workspace_params(root, "camps.create", &mut params)
        .expect("own project is a valid binding");
    assert_eq!(params["workspace"]["projectPath"], json!(own));
    assert_eq!(params["workspace"].as_object().expect("workspace").len(), 1);
    // The alias shares the rule; Quick Chat carries no path and is untouched.
    assert_params_refused(
        root,
        "threads.create",
        json!({"workspace": {"projectPath": text(&tenants.b_ws)}}),
    );
    assert_params_untouched(root, "threads.create", json!({}));
    assert_params_untouched(root, "camps.create", json!({}));
    assert_params_untouched(root, "camps.create", json!({"workspace": null}));

    let mut refused = vec![
        json!({"workspace": {"projectPath": text(&tenants.a_ws.join("new-project"))}}),
        json!({"workspace": {"projectPath": text(&tenants.a_notes())}}),
        json!({"workspace": {"projectPath": text(&tenants.b_ws)}}),
        json!({"workspace": {"projectPath": text(&tenants.owner_ws)}}),
        json!({"workspace": {"projectPath": text(&tenants.evil())}}),
        json!({"workspace": {"projectPath": "../workspaces-evil"}}),
        json!({"workspace": {"projectPath": text(&tenants.a_user.join("core"))}}),
        json!({"workspace": {"projectPath": 7}}),
        json!({"workspace": {}}),
        json!({"workspace": "alpha"}),
    ];
    refused.extend(
        host_credentials()
            .into_iter()
            .map(|path| json!({"workspace": {"projectPath": text(&path)}})),
    );
    if let Some(home) = home_directory() {
        refused.push(json!({"workspace": {"projectPath": text(&home)}}));
    }
    for params in refused {
        assert_params_refused(root, "camps.create", params);
    }
    // Layering: the shape is the admission gate's job (one workspace object with
    // only projectPath); this validator owns the path it would dispatch.
    for refused_by_admission in [
        json!({"workspace": {"projectPath": own, "tenantId": MEMBER_B}}),
        json!({"projectPath": text(&tenants.b_ws)}),
    ] {
        assert!(!member_operation_allowed(
            "camps.create",
            &refused_by_admission
        ));
    }
}

#[test]
fn member_missions_create_binding_is_confined_to_the_tenant() {
    let tenants = Tenants::new();
    let root = &tenants.a_ws;
    let mut params =
        json!({"command": {"projectBindingKind": "directory", "projectPath": "alpha"}});
    crate::validate_member_workspace_params(root, "missions.create", &mut params)
        .expect("own directory binding");
    assert_eq!(
        params["command"]["projectPath"],
        json!(text(&tenants.a_project()))
    );
    assert_eq!(params["command"]["projectBindingKind"], json!("directory"));

    // Quick Chat: Core substitutes its own data-dir child, so the body is never
    // rewritten and a foreign path there is never adopted.
    for untouched in [
        json!({}),
        json!({"command": null}),
        json!({"command": {"projectBindingKind": "quick_chat", "projectPath": text(&tenants.b_ws)}}),
    ] {
        assert_params_untouched(root, "missions.create", untouched);
    }
    for refused in [
        json!({"command": {"projectBindingKind": "directory"}}),
        json!({"command": {"projectBindingKind": "directory", "projectPath": text(&tenants.b_ws)}}),
        json!({"command": {"projectBindingKind": "directory", "projectPath": text(&tenants.a_ws.join("new-project"))}}),
        json!({"command": {"projectBindingKind": "directory", "projectPath": text(&tenants.a_notes())}}),
        json!({"command": {"projectBindingKind": "directory", "projectPath": text(&tenants.owner_ws)}}),
        json!({"command": {"projectBindingKind": "remote", "projectPath": "alpha"}}),
    ] {
        assert_params_refused(root, "missions.create", refused);
    }
    // Methods with no workspace path are byte-identical.
    for (method, params) in [
        ("camps.list", json!({})),
        ("state.snapshot", json!({"path": text(&tenants.b_secret())})),
        ("nodes.list", json!({"path": text(&tenants.b_ws)})),
        ("updates.status", json!({})),
    ] {
        assert_params_untouched(root, method, params);
    }
}

#[test]
fn member_workspace_inspection_projects_only_the_callers_tree() {
    let tenants = Tenants::new();
    let root = &tenants.a_ws;
    let gamma = tenants
        .tree
        .dir(&["users", MEMBER_A, "workspaces", "gamma"]);
    let inspection =
        crate::member_workspace_inspection(root, Path::new("gamma")).expect("own project inspects");
    assert_eq!(inspection["name"], json!("gamma"));
    assert_eq!(inspection["gitObservation"]["state"], json!("not_git"));
    assert_same_path(
        Path::new(inspection["projectPath"].as_str().expect("path")),
        &gamma,
        "gamma",
    );
    let at_root = crate::member_workspace_inspection(root, root).expect("own root inspects");
    assert_same_path(
        Path::new(at_root["projectPath"].as_str().expect("path")),
        root,
        "tenant root",
    );

    for (requested, label) in [
        (tenants.a_notes(), "own file"),
        (tenants.a_ws.join("new-project"), "missing project"),
        (tenants.b_ws.clone(), "another tenant's root"),
        (tenants.owner_ws.clone(), "the Owner tree"),
        (tenants.evil(), "the sibling lookalike"),
    ] {
        assert!(
            crate::member_workspace_inspection(root, &requested).is_err(),
            "{label} must not inspect"
        );
    }
    // Git metadata is never a workspace, and a member repository is never handed
    // to Git: an incomplete one degrades instead of reporting a repository.
    let git_dir = tenants
        .tree
        .dir(&["users", MEMBER_A, "workspaces", "gamma", ".git"]);
    assert!(crate::member_workspace_inspection(root, &git_dir).is_err());
    let with_git = crate::member_workspace_inspection(root, &gamma).expect("still inspects");
    assert_ne!(with_git["gitObservation"]["state"], json!("git_valid"));
    let _ = std::fs::remove_dir_all(&git_dir);
}

// -- capabilities and the Owner gate ---------------------------------------

#[test]
fn automation_preview_uses_the_same_owner_only_route_as_automation_reads() {
    for (method, params) in [
        ("automations.list", json!({})),
        ("automations.get", json!({"automationId": "atm_1"})),
        (
            "automations.previewSchedule",
            json!({
                "scheduleKind": "cron", "scheduleExpr": "0 9 * * 1-5", "timezone": "local"
            }),
        ),
    ] {
        let operation: crate::operations::Operation =
            serde_json::from_value(json!(method)).unwrap();
        assert_eq!(operation.method(), method); // admitted on the authenticated owner route
        assert!(!member_operation_allowed(method, &params), "{method}");
        assert!(
            !crate::tenant_core_operation_allowed(method, &params),
            "{method}"
        );
    }
}

#[test]
fn member_capabilities_and_operation_gates_match_wired_tenant_surfaces() {
    assert!(member_nodes_enabled());
    assert!(member_approval_enabled());
    assert!(!member_channels_enabled());
    for method in [
        "nodes.list",
        "host.upload.bind",
        "host.editor.resolve",
        "members.runBundle.freeze",
    ] {
        assert!(
            !member_operation_allowed(method, &json!({})),
            "{method} is not directly browser-admitted"
        );
        assert!(
            !member_operation_allowed(method, &json!(null)),
            "{method} is not directly browser-admitted"
        );
    }
    assert!(crate::tenant_core_operation_allowed(
        "members.runBundle.freeze",
        &json!({})
    ));
    for method in [
        "tasks.create",
        "tasks.update",
        "memory.create",
        "memory.supersede",
        "singleChat.open",
        "singleChat.send",
        "loom.artifacts.list",
        "teams.save",
    ] {
        assert!(member_operation_allowed(method, &json!({})), "{method}");
        assert!(
            crate::tenant_core_operation_allowed(method, &json!({})),
            "{method}"
        );
    }
    for method in [
        "updates.install",
        "updates.download",
        "updates.status",
        "computer.input",
        "computer.status",
        "computer.frame",
        "members.runtime.set",
        "members.runtime.clear",
        "nodes.exec",
        "action.approvals.resolve",
        "missions.start",
    ] {
        assert!(!member_operation_allowed(method, &json!({})), "{method}");
        assert!(
            !crate::tenant_core_operation_allowed(method, &json!({})),
            "{method}"
        );
    }
    assert!(!member_operation_allowed(
        "filePreview.resolveSource",
        &json!({})
    ));
    assert!(crate::tenant_core_operation_allowed(
        "filePreview.resolveSource",
        &json!({})
    ));
    assert!(
        member_operation_allowed("app.info", &json!({})),
        "version read remains available"
    );
    assert!(member_operation_allowed(
        "workspaces.inspect",
        &json!({"path": "alpha"})
    ));
    for params in [
        json!({}),
        json!({"path": 7}),
        json!({"path": "alpha", "tenantId": MEMBER_B}),
    ] {
        assert!(
            !member_operation_allowed("workspaces.inspect", &params),
            "{params}"
        );
    }
    assert!(member_operation_allowed(
        "camps.create",
        &json!({"workspace": {"projectPath": "alpha"}})
    ));
    for params in [
        json!({"tenantId": MEMBER_B}),
        json!({"cwd": "/"}),
        json!({"runtime": "remote"}),
    ] {
        assert!(
            !member_operation_allowed("camps.create", &params),
            "{params}"
        );
    }
}

/// The member request prefix in `member_request` order: admission, then the
/// trusted tenant key, then the trusted workspace root.
fn member_request_prefix(
    workspace_root: &Path,
    session: &Session,
    method: &str,
    params: &mut Value,
) -> Result<(), &'static str> {
    if !member_operation_allowed(method, params) {
        return Err("owner_only");
    }
    if session_tenant_key(session).is_none() {
        return Err("session_required");
    }
    crate::validate_member_workspace_params(workspace_root, method, params)
        .map_err(|_| "outside_tenant_workspace")
}

#[test]
fn the_member_request_prefix_refuses_a_foreign_tree_with_one_stable_code() {
    let tenants = Tenants::new();
    let member = session_for(MEMBER_A);
    let mut own = json!({"path": text(&tenants.a_project())});
    assert_eq!(
        member_request_prefix(&tenants.a_ws, &member, "workspaces.inspect", &mut own),
        Ok(())
    );
    for (method, mut body) in [
        (
            "workspaces.inspect",
            json!({"path": text(&tenants.b_secret())}),
        ),
        (
            "workspaces.inspect",
            json!({"path": text(&tenants.owner_ws)}),
        ),
        (
            "camps.create",
            json!({"workspace": {"projectPath": text(&tenants.b_ws)}}),
        ),
        (
            "camps.create",
            json!({"workspace": {"projectPath": "../workspaces-evil"}}),
        ),
        (
            "missions.create",
            json!({"command": {"projectBindingKind": "directory", "projectPath": text(&tenants.owner_ws)}}),
        ),
    ] {
        let outcome = member_request_prefix(&tenants.a_ws, &member, method, &mut body);
        assert_eq!(outcome, Err("outside_tenant_workspace"), "{method} {body}");
    }
    for (method, mut body) in [
        ("nodes.list", json!({"path": text(&tenants.a_project())})),
        ("camps.create", json!({"projectPath": text(&tenants.b_ws)})),
        (
            "camps.create",
            json!({"workspace": {"projectPath": text(&tenants.a_project()), "tenantId": MEMBER_B}}),
        ),
    ] {
        let outcome = member_request_prefix(&tenants.a_ws, &member, method, &mut body);
        assert_eq!(outcome, Err("owner_only"), "{method} {body}");
    }
    // The Owner has no tenant key, so the member branch cannot re-root it.
    let mut owner_body = json!({"path": text(&tenants.a_project())});
    assert_eq!(
        member_request_prefix(
            &tenants.a_ws,
            &session_for(CLOUD_OWNER_ID),
            "workspaces.inspect",
            &mut owner_body
        ),
        Err("session_required")
    );
}

#[tokio::test]
async fn owner_only_routes_answer_a_member_with_the_not_found_gate() {
    let denial = owner_route_denial(Some(UserRole::Member)).expect("member denied");
    assert_eq!(denial.status(), axum::http::StatusCode::NOT_FOUND);
    let bytes = axum::body::to_bytes(denial.into_body(), 1024)
        .await
        .expect("body");
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"error": {"code": "resource_not_found"}})
    );
    assert!(owner_route_denial(Some(UserRole::Owner)).is_none());
    assert_eq!(
        owner_route_denial(None)
            .expect("unknown role denied")
            .status(),
        axum::http::StatusCode::NOT_FOUND
    );
}

// -- request bodies (real serde contracts, no WebState needed) -------------

#[test]
fn workspace_request_bodies_keep_their_closed_schemas() {
    // Owner browse keeps its unchanged contract: optional path + offset.
    serde_json::from_value::<crate::workspaces::Browse>(
        json!({"path": text(Path::new("/")), "offset": 4096}),
    )
    .expect("owner browse body");
    serde_json::from_value::<crate::workspaces::Browse>(json!({})).expect("optional path");
    assert!(
        serde_json::from_value::<crate::workspaces::Browse>(json!({"path": "/", "admin": true}))
            .is_err()
    );
    assert!(
        serde_json::from_value::<crate::workspaces::Browse>(json!({"path": "/", "offset": -1}))
            .is_err()
    );
    // Member bodies are closed schemas: no second selector, no other mode.
    serde_json::from_value::<crate::workspaces::WorkspacePath>(json!({"path": "alpha"}))
        .expect("inspect/read body");
    assert!(
        serde_json::from_value::<crate::workspaces::WorkspacePath>(
            json!({"path": "alpha", "offset": 0})
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<crate::workspaces::WriteWorkspaceFile>(
            json!({"path": "alpha/plan.md", "contentBase64": "", "mode": "append"})
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<crate::workspaces::WriteWorkspaceFile>(
            json!({"path": "alpha/plan.md", "contentBase64": "", "owner": true})
        )
        .is_err()
    );
    for mode in ["create", "replace"] {
        serde_json::from_value::<crate::workspaces::WriteWorkspaceFile>(
            json!({"path":"alpha/plan.md","contentBase64":"aGVsbG8=","mode":mode}),
        )
        .expect("valid write body");
    }
    assert!(serde_json::from_value::<crate::workspaces::WriteMode>(json!("create")).is_ok());
    assert!(serde_json::from_value::<crate::workspaces::WriteMode>(json!("append")).is_err());
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn three_accounts_use_the_actual_workspace_io_primitives() {
    use crate::workspaces::{
        WorkspaceAnchor, create_anchored_directory, read_anchored_directories, write_anchored_file,
    };
    use std::ffi::OsStr;
    let tenants = Tenants::new();
    for root in [&tenants.owner_ws, &tenants.a_ws, &tenants.b_ws] {
        let anchor = WorkspaceAnchor::open(root, root).expect("anchor own root");
        create_anchored_directory(&anchor, OsStr::new("created")).expect("create directory");
        write_anchored_file(&anchor, OsStr::new("written.txt"), b"first", true)
            .expect("create file");
        assert!(
            write_anchored_file(&anchor, OsStr::new("written.txt"), b"overwrite", true).is_err()
        );
        write_anchored_file(&anchor, OsStr::new("written.txt"), b"replaced", false)
            .expect("replace file");
        let path = tenants::resolve_tenant_workspace_path(root, &root.join("written.txt")).unwrap();
        let mut file =
            loom_core::local_attachment_snapshot::open_resolved_file_without_following(&path)
                .unwrap();
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut file, &mut bytes).unwrap();
        assert_eq!(bytes, b"replaced");
        let (listing, _) = read_anchored_directories(&anchor, 0).unwrap();
        assert!(listing.iter().any(|entry| entry["name"] == "created"));
    }
    assert!(WorkspaceAnchor::open(&tenants.a_ws, &tenants.b_ws).is_err());
    assert!(WorkspaceAnchor::open(&tenants.b_ws, &tenants.owner_ws).is_err());
}

#[cfg(target_os = "linux")]
#[test]
fn anchored_write_cannot_follow_a_replaced_parent_into_another_tenant() {
    use crate::workspaces::{WorkspaceAnchor, write_anchored_file};
    let tenants = Tenants::new();
    let parent = tenants.a_project();
    let anchor = WorkspaceAnchor::open(&tenants.a_ws, &parent).unwrap();
    let saved = tenants.a_ws.join("original-alpha");
    std::fs::rename(&parent, &saved).unwrap();
    std::os::unix::fs::symlink(&tenants.b_ws, &parent).unwrap();
    write_anchored_file(&anchor, std::ffi::OsStr::new("safe.txt"), b"tenant A", true).unwrap();
    assert_eq!(std::fs::read(saved.join("safe.txt")).unwrap(), b"tenant A");
    assert!(!tenants.b_ws.join("safe.txt").exists());
    assert!(WorkspaceAnchor::open(&tenants.a_ws, &parent).is_err());
    std::fs::remove_file(parent).unwrap();
}

// -- the member capability catalog, Pi answers and evidence reads ----------

/// The browser allowlist is a closed key set per method: each admitted shape runs,
/// and every selector (`tenantId`, `ownerTenantId`, `owner`, `memberId`), every
/// extra key and every wrong type stays refused. Core re-validates all of them;
/// this gate is what keeps a Member's request from ever naming a tenant.
#[test]
fn member_capability_catalog_admits_only_its_closed_shape() {
    for params in [
        json!({"agentId": "agent-1"}),
        json!({"agentId": "agent-1", "localCampId": "camp-1"}),
        json!({"agentId": "agent-1", "localCampId": null}),
    ] {
        assert!(
            member_operation_allowed("members.capabilityCatalog.get", &params),
            "{params}"
        );
    }
    for params in [
        json!({}),
        json!(null),
        json!([]),
        json!("agent-1"),
        json!({"agentId": ""}),
        json!({"agentId": 7}),
        json!({"agentId": "agent-1", "tenantId": MEMBER_B}),
        json!({"agentId": "agent-1", "ownerTenantId": MEMBER_B}),
        json!({"agentId": "agent-1", "owner": true}),
        json!({"agentId": "agent-1", "memberId": MEMBER_B}),
        json!({"agentId": "agent-1", "localCampId": "x", "memberId": MEMBER_B}),
        json!({"agentId": "agent-1", "localCampId": 7}),
        json!({"agentId": "a".repeat(129)}),
    ] {
        assert!(
            !member_operation_allowed("members.capabilityCatalog.get", &params),
            "{params}"
        );
    }

    // Safe Member capability saves (rules/skills/MCP, disabling hooks, no high-risk self-approval) are admitted.
    let save = json!({
        "agentId": "agent-1",
        "localCampId": "camp-1",
        "expectedRevision": "rev-1",
        "acknowledgeHighRisk": false,
        "selections": [
            {"kind": "skill", "id": "library:skill-1", "selected": true},
            {"kind": "hook", "id": "hook-1", "selected": false},
        ],
        "reviewedHooks": [],
    });
    assert!(member_operation_allowed(
        "members.capabilityCatalog.set",
        &save
    ));
    // Acknowledging nothing and reviewing nothing is the empty save.
    assert!(member_operation_allowed(
        "members.capabilityCatalog.set",
        &json!({
            "agentId": "agent-1",
            "expectedRevision": "rev-1",
            "acknowledgeHighRisk": false,
            "selections": [],
        })
    ));
    for refused in [
        json!({"agentId": "agent-1"}),
        json!({"agentId": "agent-1", "expectedRevision": 1, "selections": []}),
        json!({"agentId": "agent-1", "expectedRevision": "", "selections": []}),
        json!({// required shape, but the selections are not
            "agentId": "agent-1", "expectedRevision": "r", "selections": {}}),
        json!({// a selection with a fourth key is not Core's shape
            "agentId": "agent-1", "expectedRevision": "r",
            "selections": [{"kind": "skill", "id": "x", "selected": true, "risk": "low"}]}),
        json!({// a selection without its verdict
            "agentId": "agent-1", "expectedRevision": "r",
            "selections": [{"kind": "skill", "id": "x"}]}),
        json!({// Members cannot enable local hooks or self-approve high risk
            "agentId": "agent-1", "expectedRevision": "r", "acknowledgeHighRisk": true,
            "selections": []}),
        json!({// Members cannot turn a hook on
            "agentId": "agent-1", "expectedRevision": "r",
            "selections": [{"kind": "hook", "id": "hook-1", "selected": true}]}),
        json!({// Members cannot self-review hooks
            "agentId": "agent-1", "expectedRevision": "r", "selections": [],
            "reviewedHooks": [{"id": "hook-1", "definitionDigest": "d1", "scopeDigest": "s1"}]}),
        json!({// a reviewed hook carries malformed keys
            "agentId": "agent-1", "expectedRevision": "r", "selections": [],
            "reviewedHooks": [{"id": "hook-1", "definitionDigest": "d1"}]}),
        json!({// the tenant selector is never part of this body
            "agentId": "agent-1", "expectedRevision": "r", "selections": [],
            "tenantId": MEMBER_B}),
        json!({// nor is the owner flag
            "agentId": "agent-1", "expectedRevision": "r", "selections": [], "owner": true}),
    ] {
        assert!(
            !member_operation_allowed("members.capabilityCatalog.set", &refused),
            "{refused}"
        );
    }

    for params in [
        json!({"kind": "skill", "itemId": "library:skill-1", "toolNames": []}),
        json!({"kind": "rule", "name": "rule", "note": "n", "scope": "cloud", "body": "b"}),
        json!({"kind": "mcp", "itemId": "server-1"}),
    ] {
        assert!(
            member_operation_allowed("members.capabilityCatalog.putItem", &params),
            "{params}"
        );
    }
    let long_body = "a".repeat(8001);
    let long_note = "a".repeat(401);
    for refused in [
        json!({}),
        json!({"itemId": "library:skill-1"}),
        json!({"kind": "hook", "name": "hook", "body": "b", "scope": "project"}),
        json!({"kind": "toolbox", "itemId": "library:skill-1"}),
        json!({"kind": "plugin", "itemId": "library:skill-1"}),
        json!({"kind": "rule", "scope": "global", "body": "b"}),
        json!({"kind": "rule", "body": long_body}),
        json!({"kind": "rule", "note": long_note, "body": "b"}),
        json!({"kind": "rule", "name": "a".repeat(121), "body": "b"}),
        json!({"kind": "rule", "itemId": "a".repeat(81), "body": "b"}),
        json!({"kind": "skill", "itemId": "library:skill-1", "toolNames": ["a b"]}),
        json!({"kind": "skill", "itemId": "library:skill-1", "toolNames": 7}),
        json!({// the tenant selector is never part of this body either
            "kind": "skill", "itemId": "library:skill-1", "tenantId": MEMBER_B}),
        json!({"kind": "skill", "itemId": "library:skill-1", "owner": true}),
    ] {
        assert!(
            !member_operation_allowed("members.capabilityCatalog.putItem", &refused),
            "{refused}"
        );
    }
}

/// A Pi dialog answer is exactly `pi::ExtensionUiAnswer` (Core deserializes it with
/// `deny_unknown_fields`), and an evidence read is exactly one thread plus one
/// evidence id. Nothing here can reach another tenant, a Host node or a file.
#[test]
fn member_pi_answers_and_evidence_reads_keep_their_exact_shapes() {
    for params in [
        json!({
            "threadId": "thread-1", "agentRunId": "run-1", "executionEpoch": 2,
            "hostInstanceId": "host-1", "requestId": "dialog-1", "confirmed": false,
        }),
        json!({
            "threadId": "thread-1", "agentRunId": "run-1", "executionEpoch": 0,
            "hostInstanceId": "host-1", "requestId": "dialog-1", "value": "answer",
        }),
        json!({
            "threadId": "thread-1", "agentRunId": "run-1", "executionEpoch": 2,
            "hostInstanceId": "host-1", "requestId": "dialog-1", "cancelled": true,
        }),
    ] {
        assert!(
            member_operation_allowed("pi.extensionUi.respond", &params),
            "{params}"
        );
    }
    for refused in [
        json!({}),
        json!(null),
        json!({"threadId": "thread-1"}),
        json!({// the epoch is a number, never a string
            "threadId": "t", "agentRunId": "r", "executionEpoch": "2",
            "hostInstanceId": "h", "requestId": "d"}),
        json!({// a verdict is a boolean, never a string
            "threadId": "t", "agentRunId": "r", "executionEpoch": 2,
            "hostInstanceId": "h", "requestId": "d", "confirmed": "yes"}),
        json!({// a selector is never part of this body
            "threadId": "t", "agentRunId": "r", "executionEpoch": 2,
            "hostInstanceId": "h", "requestId": "d", "tenantId": MEMBER_B}),
        json!({// nor does a body get to name another node's local desktop
            "threadId": "t", "agentRunId": "r", "executionEpoch": 2,
            "hostInstanceId": "h", "requestId": "d", "nodeId": "node-1"}),
    ] {
        assert!(
            !member_operation_allowed("pi.extensionUi.respond", &refused),
            "{refused}"
        );
    }

    assert!(member_operation_allowed(
        "agentRunEvidence.getContent",
        &json!({"threadId": "thread-1", "evidenceId": "evidence-1"})
    ));
    assert!(member_operation_allowed(
        "agentRunEvidence.getContent",
        &json!({"campId": "thread-1", "evidenceId": "evidence-1"})
    ));
    for refused in [
        json!({}),
        json!({// exactly one thread spelling, never both
            "threadId": "t", "campId": "t", "evidenceId": "e"}),
        json!({"evidenceId": "e"}),
        json!({"threadId": "t"}),
        json!({"threadId": "", "evidenceId": "e"}),
        json!({"threadId": "t", "evidenceId": ""}),
        json!({"threadId": "t", "evidenceId": 7}),
        json!({// no paging or offset on a single-row read
            "threadId": "t", "evidenceId": "e", "offset": 0}),
        json!({// no tenant selector
            "threadId": "t", "evidenceId": "e", "tenantId": MEMBER_B}),
    ] {
        assert!(
            !member_operation_allowed("agentRunEvidence.getContent", &refused),
            "{refused}"
        );
    }
    // The private Host-to-tenant pipe carries the same member set: these are the
    // member's own Core writes, not Host-owned internals, so admitting them there
    // adds no new authority.
    assert!(crate::tenant_core_operation_allowed(
        "members.capabilityCatalog.get",
        &json!({"agentId": "agent-1"})
    ));
    assert!(crate::tenant_core_operation_allowed(
        "members.capabilityCatalog.putItem",
        &json!({"kind": "rule", "name": "r", "body": "b"})
    ));
    assert!(crate::tenant_core_operation_allowed(
        "pi.extensionUi.respond",
        &json!({
            "threadId": "t", "agentRunId": "r", "executionEpoch": 2,
            "hostInstanceId": "h", "requestId": "d", "confirmed": true,
        })
    ));
}

// -- the signed-in member directory ----------------------------------------

/// The directory query is admitted in exactly one shape: at most one each of
/// `q`/`limit`/`offset`, no other key, no empty or un-decodable value.
#[test]
fn member_directory_query_is_bounded_and_defaults_to_one_page() {
    use crate::{MemberDirectoryQuery, is_member_directory_query, parse_member_directory_query};
    use axum::http::Method;

    assert_eq!(
        parse_member_directory_query(""),
        Some(MemberDirectoryQuery::default()),
        "no query is the first page"
    );
    assert_eq!(
        parse_member_directory_query("q=%E5%BC%A0&limit=5&offset=10"),
        Some(MemberDirectoryQuery {
            q: Some("张".to_owned()),
            limit: Some(5),
            offset: Some(10),
        })
    );
    assert_eq!(
        parse_member_directory_query("q=owner+admin"),
        Some(MemberDirectoryQuery {
            q: Some("owner admin".to_owned()),
            limit: None,
            offset: None,
        })
    );
    for refused in [
        "q",
        "q=",
        "offset=",
        "q=a&q=b",
        "limit=1&limit=2",
        "offset=1&offset=2",
        "admin=1",
        "q=a&admin=1",
        "Limit=1",
        "limit=-1",
        "limit=1.5",
        "limit=1234567",
        "offset=1234567",
        "q=%ZZ",
        "q=a b",
        "q=a+b&",
        "q=账户",
        "&q=owner",
    ] {
        assert!(parse_member_directory_query(refused).is_none(), "{refused}");
    }

    let path = "/api/v1/members/directory";
    assert!(is_member_directory_query(&Method::GET, path, ""));
    assert!(is_member_directory_query(
        &Method::GET,
        path,
        "q=owner&limit=5"
    ));
    // One exact path and one method: the same query anywhere else stays refused.
    for (method, other) in [
        (Method::POST, path),
        (Method::HEAD, path),
        (Method::GET, "/api/v1/member-directory"),
        (Method::GET, "/api/v1/members"),
        (Method::GET, "/api/v1/members/directory/extra"),
        (Method::GET, "/api/v1/nodes"),
    ] {
        assert!(
            !is_member_directory_query(&method, other, "q=owner"),
            "{method} {other}?q=owner"
        );
    }
    // And on the one admitted path, an unknown key is refused by the same rule.
    assert!(!is_member_directory_query(&Method::GET, path, "admin=1"));
}

/// The local desktop flag is Owner-only and fail-closed. It is a pure decision, so
/// it is pinned without a live router; the directory's own wire contract (`items`,
/// `nextOffset`, the `owner` tenant spelling) is the identity store's own test.
#[test]
fn local_desktop_capability_is_owner_only_and_fails_closed() {
    assert!(crate::local_desktop_capability(
        Some(UserRole::Owner),
        &session_for(CLOUD_OWNER_ID)
    ));
    for (role, user) in [
        (Some(UserRole::Member), MEMBER_A),
        (None, CLOUD_OWNER_ID),
        // An Owner role with a member id, and a member role with the Owner id, are
        // both inconsistent: the flag must not default to `true` for either.
        (Some(UserRole::Owner), MEMBER_A),
        (Some(UserRole::Member), CLOUD_OWNER_ID),
    ] {
        assert!(
            !crate::local_desktop_capability(role, &session_for(user)),
            "{role:?} {user}"
        );
    }
}

// -- route wiring (a supplement, not the primary evidence) -----------------

/// The route table is a literal `Router` inside `routes()` with no state-free seam,
/// so this reads the source. It pins only which group each surface is mounted in,
/// because that decides whether a member can reach it at all.
#[test]
fn tenant_isolated_routes_are_member_reachable_while_host_local_stays_owner_only() {
    let source = include_str!("lib.rs");
    let host = source
        .split("let host_global = Router::new()")
        .nth(1)
        .expect("host group")
        .split("// The identity surface")
        .next()
        .expect("host group end");
    assert!(
        host.contains("require_owner"),
        "the host group keeps its Owner gate"
    );
    for route in [
        "/native-discovery",
        "/computer/agents/grant",
        "/computer/agents/mode",
        "/computer/status",
        "/computer/input",
        "/avatars",
        "/updates",
    ] {
        assert!(
            host.contains(format!("\"{route}\"").as_str()),
            "{route} stays Owner-only"
        );
    }
    for route in [
        "/workspaces",
        "/files",
        "/files/bytes",
        "/nodes",
        "/nodes/pair",
        "/computer/nodes/{node_id}",
        "/computer/shared-nodes",
        "/nodes/{node_id}/shares",
        "/nodes/{node_id}/shares/{grant_id}/revoke",
        "/computer/agents/approvals/list",
        "/computer/agents/approvals/decide",
        "/channels",
    ] {
        assert!(
            !host.contains(format!("\"{route}\"").as_str()),
            "{route} is tenant-scoped, not Owner-gated"
        );
    }
    let member = source
        .split("let authenticated: Router<WebState> = Router::new()")
        .nth(1)
        .expect("authenticated group")
        .split("let cloud: Router<WebState>")
        .next()
        .expect("authenticated group end");
    for route in [
        "/workspaces",
        "/workspaces/inspect",
        "/workspaces/create",
        "/workspaces/read",
        "/workspaces/write",
        "/files",
        "/files/bytes",
        "/computer/agents/approvals/list",
        "/computer/agents/approvals/decide",
        "/computer/nodes/{node_id}",
        "/computer/nodes/{node_id}/input",
        "/computer/shared-nodes",
        "/nodes/{node_id}/shares",
        "/nodes/{node_id}/shares/{grant_id}/revoke",
        "/nodes",
        "/nodes/pair",
        "/nodes/exec",
        "/nodes/tasks/exec",
        "/nodes/workspaces",
        "/nodes/workspaces/files",
        "/nodes/runs/{run_id}/output/{from}",
        "/nodes/{node_id}/revoke",
        "/channels",
        "/capabilities",
        "/members/directory",
        "/request",
    ] {
        assert!(
            member.contains(format!("\"{route}\"").as_str()),
            "{route} is mounted in authenticated with session tenant scoping"
        );
    }
    for route in [
        "/computer/status",
        "/computer/input",
        "/updates",
        "/native-discovery",
    ] {
        assert!(
            !member.contains(format!("\"{route}\"").as_str()),
            "{route} only comes from the merged Owner-gated host group"
        );
    }
    assert!(
        member.contains("node_input_for_tenant"),
        "remote node computer uses tenant-scoped handlers"
    );
    assert!(
        member.contains("nodes_pair_session"),
        "node pairing derives tenant from Session"
    );
    assert!(
        member.contains("approvals_decide_for_tenant"),
        "approval decision derives tenant from Session"
    );
    assert!(
        member.contains("channels_request_session"),
        "channels derive tenant from Session and fail closed"
    );
    assert!(
        member.contains("members_directory"),
        "the signed-in member directory is wired in authenticated"
    );
    assert_eq!(
        source.matches("canAccessLocalComputer").count(),
        2,
        "both /capabilities branches publish the explicit local host flag"
    );
    assert!(
        member.contains(".merge(host_global)"),
        "the host routes are merged, not copied"
    );
}
