//! Public directory registration and admission with one isolated temporary tree
//! per test. Only in-tree ordinary paths are used; no server or Git process.

#![cfg(any(unix, windows))]

use loom_node::workspace_authority::{TrustedAuthorizedDirectory, WorkspaceAuthority};
use loom_protocol::{PreparedWorktree, workspace_rpc::RpcErrorCode};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

struct TempTree(PathBuf);

impl TempTree {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        loop {
            let serial = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("loom-s1-authority-{}-{serial}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => return Self(path),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("could not create isolated fixture: {e}"),
            }
        }
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let result = fs::remove_dir_all(&self.0);
        if !std::thread::panicking() {
            result.expect("remove owned temporary fixture");
        }
    }
}

fn check_slots(
    authority: &WorkspaceAuthority,
    handles: &[TrustedAuthorizedDirectory],
    seed: u64,
    step: usize,
) {
    for handle in handles {
        let admitted = authority
            .admit_directory(handle.workspace_id(), Path::new("docs"))
            .unwrap();
        assert!(handle.same_binding(&admitted), "seed {seed} step {step}");
        assert_eq!(admitted.root(), handle.root());
        assert_eq!(admitted.node_id(), "fixture-node");
        assert_eq!(admitted.revision(), 1);
        assert_eq!(admitted.working_directory(), handle.root().join("docs"));
        admitted.revalidate().unwrap();
    }
}

#[test]
fn directory_slots_remain_independent_across_registration_rejection_and_reopen() {
    let temp = TempTree::new();
    let roots: Vec<_> = (0..4).map(|i| temp.0.join(format!("root-{i}"))).collect();
    for root in &roots {
        fs::create_dir_all(root.join("docs")).unwrap();
    }
    let ordinary_file = temp.0.join("notes.txt");
    fs::write(&ordinary_file, b"not a directory").unwrap();
    let missing = temp.0.join("not-created");
    for seed in 0..32 {
        let mut rng = SplitMix64(seed);
        let data = temp.0.join(format!("data-{seed}"));
        fs::create_dir(&data).unwrap();
        let mut authority = WorkspaceAuthority::open(&data, "fixture-node".into()).unwrap();
        let handles: Vec<_> = roots
            .iter()
            .enumerate()
            .map(|(i, root)| {
                let id = format!("slot-{i}");
                let handle = authority.record_directory(&id, root).unwrap();
                assert_eq!(handle.workspace_id(), id);
                assert_eq!(handle.root(), fs::canonicalize(root).unwrap());
                assert_eq!(handle.working_directory(), handle.root());
                handle
            })
            .collect();

        // Exercise every branch in each seed, varying slot, neighbor and order.
        let mut actions = [0, 1, 2, 3, 4, 5, 6];
        for step in 0..actions.len() {
            let pick = step + (rng.next() % (actions.len() - step) as u64) as usize;
            actions.swap(step, pick);
            let i = (rng.next() % roots.len() as u64) as usize;
            let neighbor = (i + 1 + (rng.next() % (roots.len() - 1) as u64) as usize) % roots.len();
            let id = handles[i].workspace_id();
            match actions[step] {
                0 => assert!(
                    handles[i].same_binding(&authority.record_directory(id, &roots[i]).unwrap())
                ),
                1 => assert_eq!(
                    authority.record_directory(id, &roots[neighbor]).err(),
                    Some(RpcErrorCode::RequestConflict)
                ),
                2 => assert_eq!(
                    authority.record_directory("new-slot", &missing).err(),
                    Some(RpcErrorCode::PathRejected)
                ),
                3 => assert_eq!(
                    authority.record_directory("new-slot", &ordinary_file).err(),
                    Some(RpcErrorCode::PathRejected)
                ),
                4 => assert_eq!(
                    authority.record_directory("", &roots[i]).err(),
                    Some(RpcErrorCode::InvalidRequest)
                ),
                5 => {
                    // The node's own private data directory is not a workspace.
                    assert_eq!(
                        authority.record_directory("new-slot", &data).err(),
                        Some(RpcErrorCode::PathRejected)
                    );
                }
                _ => {
                    drop(authority);
                    authority = WorkspaceAuthority::open(&data, "fixture-node".into()).unwrap();
                }
            }
            assert_eq!(
                authority.admit_root("new-slot", Path::new("")).err(),
                Some(RpcErrorCode::Unauthorized)
            );
            check_slots(&authority, &handles, seed, step);
        }
    }
}

// A linked worktree metadata fixture, not a git checkout or a test of worktree
// preparation. All three directories and both pointer files are fixture-owned.
fn prepared_fixture(base: &Path) -> PreparedWorktree {
    let source = base.join("source");
    let common = source.join(".git");
    let linked = common.join("worktrees").join("linked");
    let worktree = base.join("linked");
    fs::create_dir_all(common.join("objects")).unwrap();
    fs::create_dir_all(common.join("refs")).unwrap();
    fs::create_dir_all(&linked).unwrap();
    fs::create_dir(&worktree).unwrap();
    fs::write(common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(linked.join("HEAD"), "ref: refs/heads/fixture\n").unwrap();
    fs::write(linked.join("commondir"), common.to_str().unwrap()).unwrap();
    fs::write(
        linked.join("gitdir"),
        worktree.join(".git").to_str().unwrap(),
    )
    .unwrap();
    fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", linked.display()),
    )
    .unwrap();
    PreparedWorktree {
        worktree: worktree.to_str().unwrap().to_owned(),
        source: source.to_str().unwrap().to_owned(),
        common_dir: common.to_str().unwrap().to_owned(),
        branch: "fixture".into(),
        base_sha: String::new(),
    }
}

#[test]
fn prepared_and_directory_slots_never_change_kind() {
    let temp = TempTree::new();
    let data = temp.0.join("data");
    let plain = temp.0.join("plain");
    fs::create_dir(&data).unwrap();
    fs::create_dir(&plain).unwrap();
    let prepared = prepared_fixture(&temp.0);
    let authority = WorkspaceAuthority::open(&data, "fixture-node".into()).unwrap();
    let plain_handle = authority.record_directory("plain", &plain).unwrap();
    let git_handle = authority.record_prepared("git", &prepared).unwrap();
    assert_eq!(
        authority.record_prepared("plain", &prepared).err(),
        Some(RpcErrorCode::RequestConflict)
    );
    assert_eq!(
        authority.record_directory("git", &plain).err(),
        Some(RpcErrorCode::RequestConflict)
    );
    drop(authority);
    let reopened = WorkspaceAuthority::open(&data, "fixture-node".into()).unwrap();
    assert_eq!(reopened.admit("git", Path::new("")).unwrap(), git_handle);
    assert_eq!(
        reopened.admit_directory("plain", Path::new("")).unwrap(),
        plain_handle
    );
}
