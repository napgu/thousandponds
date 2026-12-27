use super::*;

#[test]
fn interactive_codex_is_exclusive_for_the_shared_guest_uid_only() {
    let mut users = WorkspaceUsers::default();
    assert!(users.check("codex").is_ok());
    let id = Uuid::new_v4();
    users.owners.insert(id, true);
    for kind in ["shell", "run", "codex", "unknown"] {
        assert!(users.check(kind).is_err());
    }
    assert!(users.check("agent").is_ok());
    users.owners.insert(id, false);
    assert!(users.check("codex").is_err());
    assert!(users.check("run").is_ok());
    assert!(users.check("shell").is_ok());
    users.owners.remove(&id);
    assert!(users.check("codex").is_ok());
}

#[test]
fn stopped_edit_preserves_identity_disk_and_explicit_tcg_consent() {
    let temp = tempfile::tempdir().unwrap();
    let db = Store::open(temp.path().join("state.db")).unwrap();
    let owner = db.create_assistant(None, "池", true).unwrap().id;
    let manager = Manager::default();
    manager.init(temp.path()).unwrap();
    let invoke = |value| {
        let req = serde_json::from_value(value).map_err(|_| INVALID)?;
        manager.handle(req, &db, None)
    };
    let id = invoke(json!({
        "op":"create_environment", "assistantId":owner, "template":"debian13",
        "accelerator":"tcg", "trustedTest":true, "confirmed":true,
        "cpus":1, "memoryMib":1024, "diskGib":1
    }))
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let disk = manager.dir(&id, false).unwrap().join("workspace.raw");
    std::fs::write(&disk, b"untouched").unwrap();
    let update = json!({
        "op":"configure_environment", "environmentId":id, "accelerator":"tcg",
        "trustedTest":true, "confirmed":true, "cpus":2, "memoryMib":1536
    });
    for (key, value) in [
        ("confirmed", json!(false)),
        ("trustedTest", json!(false)),
        ("cpus", json!(0)),
        ("memoryMib", json!(4097)),
        ("diskGib", json!(2)),
        ("template", json!("debian13-shell")),
        ("accelerator", json!("auto")),
    ] {
        let mut request = update.clone();
        request[key] = value;
        assert!(invoke(request).is_err());
    }
    for state in [State::Starting(1024), State::Stopping(1024)] {
        manager.states().unwrap().insert(id.clone(), state);
        assert!(manager.active());
        assert!(manager.guest(&id).is_err());
        assert!(invoke(update.clone()).is_err());
        for op in ["start_environment", "stop_environment"] {
            assert!(invoke(json!({"op":op,"environmentId":id})).is_err());
        }
        assert!(
            invoke(json!({"op":"delete_environment","environmentId":id,"confirmId":id})).is_err()
        );
    }
    manager
        .states()
        .unwrap()
        .insert(id.clone(), State::Failed("test".into()));
    assert_eq!(db.environments().unwrap()[0].cpus, 1);
    invoke(update).unwrap();
    assert!(manager.states().unwrap().is_empty());
    let config = db.environments().unwrap().pop().unwrap();
    assert_eq!(config.id, id);
    assert_eq!(config.assistant_id, owner);
    assert_eq!(
        (config.cpus, config.memory_mib, config.disk_gib),
        (2, 1536, 1)
    );
    assert_eq!(std::fs::read(disk).unwrap(), b"untouched");
}
