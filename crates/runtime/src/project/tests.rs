//! Selection, binding and live checks use real temporary directories.
use super::*;
use std::{fs, path::Path};
use thousandponds_core::ReviewOptions;

fn directory(base: &Path, name: &str) -> PathBuf {
    let mut path = base.canonicalize().unwrap();
    for part in name.split('/') {
        path.push(part);
    }
    #[cfg(windows)]
    crate::windows_storage::ensure_private(&path).unwrap();
    #[cfg(unix)]
    fs::create_dir_all(&path).unwrap();
    path
}

fn policy() -> Preapproval {
    serde_json::from_value(json!({
        "writePaths":["a.js"], "commands":[], "minutes":10,
    }))
    .unwrap()
}

#[test]
fn independent_project_drafts_keep_their_own_consent() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    let pick = |name| {
        let path = directory(dir.path(), name);
        projects.pick(&db, None, &[path]).unwrap()
    };
    let first = pick("first 文档");
    let second = pick("另一个 目录");
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();
    projects.decide_trust(&db, first_id, true).unwrap();
    projects.decide_trust(&db, second_id, true).unwrap();
    let append = directory(dir.path(), "append");
    let (target, identity) = trust::directory(&append).unwrap();
    let combined = projects
        .pick(&db, Some(first_id), std::slice::from_ref(&append))
        .unwrap();
    let combined_id = combined["id"].as_str().unwrap();
    assert_eq!(combined["paths"], json!([first["path"], target]));
    assert_eq!(combined["pendingTrust"], json!([target]));
    assert!(projects.terminal_roots(&db, combined_id).is_err());
    let other = projects.pick(&db, Some(second_id), &[append]).unwrap();
    assert_eq!(other["paths"][0], second["path"]);
    projects
        .decide_trust(&db, other["id"].as_str().unwrap(), false)
        .unwrap();
    projects.decide_trust(&db, combined_id, true).unwrap();
    assert!(
        projects
            .pick(&db, Some(first_id), &[directory(dir.path(), "unexpected")])
            .is_err()
    );
    assert_eq!(
        projects.terminal_roots(&db, second_id).unwrap(),
        vec![trust::directory(Path::new(second["path"].as_str().unwrap())).unwrap()]
    );
    let roots = projects.terminal_roots(&db, combined_id).unwrap();
    assert_eq!(roots.len(), 2);
    assert_eq!(json!(roots[0].0), first["path"]);
    assert_eq!(roots[1], (target, identity));
    assert!(projects.terminal_roots(&db, combined_id).is_err());
    assert!(projects.terminal_roots(&db, second_id).is_err());
}

#[test]
fn consuming_or_revoking_a_draft_invalidates_its_pending_appends() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    let first = directory(dir.path(), "first");
    let other = directory(dir.path(), "other");
    let old = pick_confirmed(&projects, &db, &first);
    let pending = projects
        .pick(&db, Some(&old), std::slice::from_ref(&other))
        .unwrap();
    projects.terminal_roots(&db, &old).unwrap();
    assert!(
        projects
            .decide_trust(&db, pending["id"].as_str().unwrap(), true)
            .is_err()
    );
    let selected = pick_confirmed(&projects, &db, &first);
    let pending = projects.pick(&db, Some(&selected), &[other]).unwrap();
    let trust = db.trusted_projects().unwrap();
    projects.revoke_trust(&db, &trust[0].id).unwrap();
    let fresh = pick_confirmed(&projects, &db, &first);
    assert!(
        projects
            .decide_trust(&db, pending["id"].as_str().unwrap(), true)
            .is_err()
    );
    assert!(projects.terminal_roots(&db, &selected).is_err());
    projects.terminal_roots(&db, &fresh).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn picker_distinguishes_list_from_enter_and_create() {
    use std::os::unix::fs::PermissionsExt;
    // Root's DAC override makes a mode-only denial impossible to simulate.
    // SAFETY: geteuid takes no arguments and has no preconditions.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    let root = directory(dir.path(), "可列出 无法进入");
    fs::set_permissions(&root, fs::Permissions::from_mode(0o400)).unwrap();
    let picked = projects
        .pick(&db, None, std::slice::from_ref(&root))
        .unwrap();
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    assert_eq!(
        std::process::Command::new("/bin/pwd")
            .current_dir(&root)
            .output()
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert_eq!(
        picked["directoryAccess"],
        json!([{
            "path":root, "enter":false, "list":true, "create":false
        }])
    );
    let id = picked["id"].as_str().unwrap();
    projects.decide_trust(&db, id, true).unwrap();
    assert!(
        projects
            .terminal_roots(&db, id)
            .unwrap_err()
            .contains("操作系统")
    );
    // Granting the OS search right makes the same selection launchable,
    // without granting creation rights or changing the trust decision.
    fs::set_permissions(&root, fs::Permissions::from_mode(0o500)).unwrap();
    let roots = projects.terminal_roots(&db, id).unwrap();
    let output = std::process::Command::new("/bin/pwd")
        .current_dir(&roots[0].0)
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("{}\n", root.display())
    );
    assert_eq!(
        fs::File::create_new(root.join("sample.txt"))
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::PermissionDenied
    );
    let read_only = projects
        .pick(&db, None, std::slice::from_ref(&root))
        .unwrap();
    assert_eq!(
        read_only["directoryAccess"],
        json!([{
            "path":root, "enter":true, "list":true, "create":false
        }])
    );
    fs::set_permissions(&root, fs::Permissions::from_mode(0o300)).unwrap();
    let writable = projects
        .pick(&db, None, std::slice::from_ref(&root))
        .unwrap();
    assert_eq!(
        writable["directoryAccess"],
        json!([{
            "path":root, "enter":true, "list":false, "create":true
        }])
    );
    assert!(fs::read_dir(&root).is_err());
    let file = root.join(format!("{}.txt", Uuid::new_v4()));
    fs::write(&file, "中文 空格").unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), "中文 空格");
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
}

#[test]
fn append_reissues_the_token_and_never_combines_consent() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    let first = directory(dir.path(), "one");
    let second = directory(dir.path(), "other/two");
    let nested = directory(&first, "child");
    let old = projects
        .pick(&db, None, std::slice::from_ref(&first))
        .unwrap();
    let id = old["id"].as_str().unwrap();
    assert_eq!(old["pendingTrust"], old["paths"]);
    assert!(
        projects
            .pick(&db, Some(id), std::slice::from_ref(&second))
            .is_err()
    );
    projects.decide_trust(&db, id, true).unwrap();
    assert!(projects.pick(&db, None, &[]).is_err());
    assert!(
        projects
            .pick(&db, Some(id), &[first.clone(), second.clone()])
            .is_err()
    );
    assert!(
        projects
            .pick(&db, Some(id), std::slice::from_ref(&nested))
            .is_err()
    );
    assert!(projects.pick(&db, None, &[nested, first.clone()]).is_err());
    assert!(
        projects
            .pick(&db, None, &[first.clone(), second.join("missing")])
            .is_err()
    );
    let selection = projects
        .pick(&db, Some(id), std::slice::from_ref(&second))
        .unwrap();
    assert_eq!(selection["paths"].as_array().unwrap().len(), 2);
    assert_eq!(selection["paths"][0], old["path"]);
    assert!(selection["paths"][1].as_str().unwrap().ends_with("two"));
    let current = selection["id"].as_str().unwrap().to_owned();
    assert_ne!(current, id);
    assert_eq!(selection["pendingTrust"], json!([selection["paths"][1]]));
    projects.decide_trust(&db, &current, false).unwrap();
    assert!(projects.decide_trust(&db, &current, true).is_err());
    let again = projects
        .pick(&db, Some(id), std::slice::from_ref(&second))
        .unwrap();
    let current = again["id"].as_str().unwrap().to_owned();
    projects.decide_trust(&db, &current, true).unwrap();
    assert!(projects.pick(&db, Some(id), &[first]).is_err());
    let invalid = |_: &str| panic!("unexpected authorization");
    assert!(
        projects
            .submit(id.into(), None, &db, true, invalid)
            .is_err()
    );
    assert!(
        projects
            .submit(current.clone(), None, &db, false, invalid)
            .is_err()
    );
    assert!(
        projects
            .submit(current.clone(), Some(policy()), &db, true, invalid)
            .is_err()
    );
    fs::rename(&second, second.with_file_name("moved")).unwrap();
    assert!(
        projects
            .submit(current.clone(), None, &db, true, invalid)
            .is_err()
    );
    directory(dir.path(), "other/two");
    assert!(projects.submit(current, None, &db, true, invalid).is_err());
}

#[test]
fn multi_root_identifiers_are_explicit_and_do_not_expose_ancestors() {
    let dir = tempfile::tempdir().unwrap();
    let a = directory(dir.path(), "private-parent/first");
    let b = directory(dir.path(), "second");
    fs::create_dir(a.join(".git")).unwrap();
    fs::write(a.join("file.txt"), "first").unwrap();
    fs::write(b.join("file.txt"), "second").unwrap();
    let mut roots = Roots::default();
    roots.extend(&[a, b.clone()]).unwrap();
    assert_eq!(roots.listing(), "@1/.  first\n@2/.  second");
    for invalid in [
        "",
        ".",
        "file.txt",
        "@1",
        "@0/file.txt",
        "@3/file.txt",
        "@1/",
        "@02/file.txt",
        "@+2/file.txt",
        "@2\\file.txt",
        "/file.txt",
    ] {
        assert!(roots.target(invalid).is_err(), "{invalid}");
    }
    for invalid in [
        "@2/../first/file.txt",
        "@1/.git/config",
        "@2//file.txt",
        "@2/.env",
    ] {
        let (root, name) = roots.target(invalid).unwrap();
        assert!(root.read(name).is_err());
        assert!(root.previous(name).is_err());
    }
    let (root, name) = roots.target("@2/file.txt").unwrap();
    assert_eq!(root.read(name).unwrap(), "second");
    let (root, command) = roots.target("@1/node_test").unwrap();
    assert_eq!(root.read("file.txt").unwrap(), "first");
    assert_eq!(sandbox::command(command).unwrap(), ["node", "--test"]);
    // The grant follows the selected directory, independent of Git metadata.
    fs::create_dir(b.join(".git")).unwrap();
    roots.check().unwrap();
}

#[test]
fn no_mode_can_expand_a_scoped_or_revoked_grant() {
    let dir = tempfile::tempdir().unwrap();
    let root = directory(dir.path(), "authorized");
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    let owner = db.create_assistant(None, "test", false).unwrap();
    let service = db
        .configure(
            &owner.id,
            "https://example.invalid/v1/responses",
            "model",
            &Uuid::new_v4().to_string(),
            true,
        )
        .unwrap();
    for (mode, limited, direct) in [
        (CodexMode::AutoReview, false, true),
        (CodexMode::AutoReview, true, false),
        (CodexMode::Manual, false, false),
        (CodexMode::FullAccess, false, true),
    ] {
        let id = pick_confirmed(&projects, &db, &root);
        let tree = projects
            .submit(id, limited.then(policy), &db, true, |grant| {
                db.submit_codex(
                    &owner.id,
                    None,
                    "开发",
                    &service.id,
                    None,
                    ReviewOptions {
                        autonomous: false,
                        grant: Some(grant),
                    },
                    mode,
                    true,
                )
            })
            .unwrap();
        let lease = db.claim(1, 1).unwrap().unwrap();
        assert_eq!(projects.paths(&db, &lease).unwrap().len(), 1);
        assert_eq!(projects.permits_write(&tree, "b.js"), direct);
        assert!(!projects.permits_write(&tree, ".env"));
        assert_eq!(
            projects.guidance_scope(&tree).unwrap(),
            json!({
                "rootCount":1, "directWrites":direct,
                "scopedWriteReview":limited, "scopedCommandReview":false
            })
        );
        if limited {
            projects.revoke(&db, &tree).unwrap();
            assert_eq!(
                projects.guidance_scope(&tree).unwrap()["scopedWriteReview"],
                false
            );
            assert!(!projects.permits_write(&tree, "a.js"));
            assert!(!projects.permits_write(&tree, "b.js"));
        }
        projects.cancel(&db, &tree).unwrap();
        assert!(projects.guidance_scope(&tree).is_err());
        assert!(projects.paths(&db, &lease).is_err());
        assert!(!projects.permits_write(&tree, "b.js"));
    }
}

pub(super) fn pick_confirmed(projects: &Projects, db: &Store, path: &Path) -> String {
    let project = projects.pick(db, None, &[path.to_owned()]).unwrap();
    let id = project["id"].as_str().unwrap();
    if project["pendingTrust"] != json!([]) {
        projects.decide_trust(db, id, true).unwrap();
    }
    id.to_owned()
}

#[test]
fn trust_is_not_a_git_permission_or_location_test() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    for name in [
        ".ssh/repo",
        ".aws",
        ".codex/private",
        ".git/objects",
        ".github/workflows",
        "credentials",
        "secrets/src",
        "oauth/personal",
        "com.water555.thousandponds",
    ] {
        let other = directory(dir.path(), name);
        fs::write(other.join(".git"), "gitdir: ../worktree").unwrap();
        pick_confirmed(&projects, &db, &other);
    }
    assert!(
        projects
            .pick(&db, None, &[dir.path().join("state.db")])
            .is_err()
    );
    assert!(
        projects
            .pick(&db, None, &[dir.path().join("missing")])
            .is_err()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let public = directory(dir.path(), "public");
        fs::set_permissions(&public, fs::Permissions::from_mode(0o777)).unwrap();
        symlink("missing", public.join(".git")).unwrap();
        pick_confirmed(&projects, &db, &public);
        for path in [std::env::home_dir().unwrap(), "/usr".into(), "/".into()] {
            let selection = projects.pick(&db, None, &[path]).unwrap();
            assert_eq!(selection["pendingTrust"], selection["paths"]);
            projects
                .decide_trust(&db, selection["id"].as_str().unwrap(), true)
                .unwrap();
        }
    }
}

#[test]
fn inherited_trust_survives_restart_but_never_expands_the_grant() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("state.db");
    let parent = directory(dir.path(), "app");
    let child = directory(&parent, "nested/project");
    let sibling = directory(dir.path(), "app2");
    let db = Store::open(&file).unwrap();
    let projects = Projects::default();
    let pick = projects
        .pick(&db, None, std::slice::from_ref(&parent))
        .unwrap();
    let pending = pick["id"].as_str().unwrap();
    let never = |_: &str| panic!("unconfirmed project must not submit");
    assert!(
        projects
            .submit(pending.to_owned(), None, &db, true, never)
            .is_err()
    );
    projects.decide_trust(&db, pending, false).unwrap();
    assert!(projects.decide_trust(&db, pending, true).is_err());
    assert!(db.trusted_projects().unwrap().is_empty());
    let old = pick_confirmed(&projects, &db, &parent);
    assert!(projects.decide_trust(&db, &old, true).is_err());
    drop(projects);
    drop(db);

    let db = Store::open(&file).unwrap();
    let projects = Projects::default();
    assert!(projects.submit(old, None, &db, true, never).is_err());
    let project = projects
        .pick(&db, None, std::slice::from_ref(&child))
        .unwrap();
    assert_eq!(project["pendingTrust"], json!([]));
    assert_eq!(project["paths"].as_array().unwrap().len(), 1);
    assert_eq!(
        Path::new(project["path"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        child.canonicalize().unwrap()
    );
    let other = projects.pick(&db, None, &[sibling]).unwrap();
    assert_eq!(other["pendingTrust"], other["paths"]);
    let entries = db.trusted_projects().unwrap();
    assert_eq!(entries.len(), 1);
    projects.revoke_trust(&db, &entries[0].id).unwrap();
    assert!(
        projects
            .submit(
                project["id"].as_str().unwrap().to_owned(),
                None,
                &db,
                true,
                never
            )
            .is_err()
    );
    let fresh = projects.pick(&db, None, &[child]).unwrap();
    assert_eq!(fresh["pendingTrust"], fresh["paths"]);
}

#[cfg(unix)]
#[test]
fn links_and_replaced_directories_never_transfer_trust() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path().join("state.db")).unwrap();
    let projects = Projects::default();
    let parent = directory(dir.path(), "repo");
    let child = directory(&parent, "child");
    let outside = directory(dir.path(), "outside");
    let alias = parent.join("alias");
    pick_confirmed(&projects, &db, &parent);
    let pick = |path: &Path| projects.pick(&db, None, &[path.to_owned()]).unwrap();
    symlink(&outside, &alias).unwrap();
    let offer = trust::PreparedProjects::new(std::slice::from_ref(&alias)).unwrap();
    let pending = pick(&alias);
    assert_eq!(pending["pendingTrust"], json!([outside]));
    fs::remove_file(&alias).unwrap();
    symlink(&child, &alias).unwrap();
    assert!(projects.claim(&db, offer).is_err());
    assert!(
        projects
            .decide_trust(&db, pending["id"].as_str().unwrap(), true)
            .is_err()
    );
    let inherited = pick(&alias);
    assert_eq!(inherited["pendingTrust"], json!([]));
    assert_eq!(inherited["path"], json!(child));
    fs::remove_file(&alias).unwrap();
    symlink(&outside, &alias).unwrap();
    assert!(
        projects
            .submit(
                inherited["id"].as_str().unwrap().to_owned(),
                None,
                &db,
                true,
                |_| panic!("changed alias submitted")
            )
            .is_err()
    );
    pick_confirmed(&projects, &db, &alias);
    assert_eq!(pick(&outside)["pendingTrust"], json!([]));
    fs::rename(&parent, dir.path().join("moved")).unwrap();
    let replaced = directory(dir.path(), "repo/child");
    let fresh = pick(&replaced);
    assert_eq!(fresh["pendingTrust"], fresh["paths"]);
    assert_eq!(db.trusted_projects().unwrap().len(), 2);
}
