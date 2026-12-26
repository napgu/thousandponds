use super::*;
use std::io::Cursor;

fn config() -> Config {
    Config {
        id: "a".into(),
        assistant_id: "b".into(),
        template: "debian13-shell".into(),
        accelerator: "tcg".into(),
        cpus: 1,
        memory_mib: 1024,
        disk_gib: 1,
    }
}

#[test]
fn framed_replies_require_handshake_id_success_shape_and_newline() {
    let mut frames = Cursor::new(concat!(
        "{\"ready\":true,\"protocol\":1}\n",
        "{\"id\":4,\"ok\":false,\"error\":\"missing\"}\n",
        "{\"id\":5,\"ok\":true,\"result\":null}\n",
    ));
    assert_eq!(wire::read(&mut frames, 0), Ok(Ok(Value::Null)));
    assert_eq!(wire::read(&mut frames, 4), Ok(Err("missing".into())));
    assert_eq!(wire::read(&mut frames, 5), Ok(Ok(Value::Null)));
    assert_eq!(wire::read(&mut frames, 6), Err(OFFLINE));
    for (id, data) in [
        (0, "{\"ready\":true,\"protocol\":2}\n"),
        (1, "{\"id\":1,\"ok\":true}\n"),
        (1, "{\"id\":2,\"ok\":true,\"result\":0}\n"),
        (1, "{\"id\":1,\"ok\":true,\"result\":0}"),
        (1, "guest log line\n"),
    ] {
        assert_eq!(wire::read(&mut Cursor::new(data), id), Err(PROTOCOL));
    }
    let mut too_long = Cursor::new(vec![b'x'; wire::LIMIT + 1]);
    assert_eq!(wire::read(&mut too_long, 1), Err(PROTOCOL));
    assert_eq!(too_long.position(), wire::LIMIT as u64);
}

#[test]
fn never_falls_back_from_an_unknown_accelerator() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = config();
    spec.accelerator = "kvm:tcg".into();
    assert!(Machine::start(dir.path(), &spec, true, None, dir.path()).is_err());
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
}

// Opt-in end-to-end smoke, deliberately using real QEMU and the same guest
// hashes as production. This tests persistence, not TCG security guarantees.
#[test]
#[ignore = "needs QEMU and the pinned THOUSANDPONDS_VM_IMAGE"]
fn real_guest_persists_across_clean_restart() {
    persistence(config());
}

#[test]
#[ignore = "needs QEMU, the pinned image and host hardware capability"]
fn real_hardware_guest_when_available() {
    let (platform, hardware, hint) = boot::platform();
    if !hardware {
        println!("::notice::No hardware guest was run on {platform}. {hint}");
        return;
    }
    let mut spec = config();
    spec.accelerator = match platform {
        "linux" => "kvm",
        "windows" => "whpx",
        _ => panic!("unknown hardware accelerator"),
    }
    .into();
    persistence(spec);
    println!("POND_HARDWARE_PERSISTENCE_PASSED");
}

fn persistence(spec: Config) {
    let parent = tempfile::tempdir().unwrap();
    let dir = parent.path().join("专属 VM,one");
    std::fs::create_dir(&dir).unwrap();
    let image = std::path::PathBuf::from(std::env::var_os("THOUSANDPONDS_VM_IMAGE").unwrap());
    let start = |fresh| Machine::start(&dir, &spec, fresh, None, &image).unwrap();
    let rpc = |vm: &Machine, frame| vm.call(frame, Duration::from_secs(30));
    let vm = start(true);
    assert!(vm.running());
    assert_ne!(vm.pid(), std::process::id());
    let (cpu, rss) = vm.usage().unwrap();
    assert!(cpu > 0 && rss > 0);
    rpc(
        &vm,
        json!({"op":"put", "path":"hello","before":null,"content":"guest"}),
    )
    .unwrap();
    assert!(rpc(&vm, json!({"op":"read","path":"../etc/passwd"})).is_err());
    // Exceed the available virtio buffers and verify both directions,
    // including the UTF-8 data at every pipe/descriptor boundary.
    let text = "潭0123456789\n".repeat(4500);
    let path = "跨平台.txt";
    rpc(
        &vm,
        json!({"op":"put","path":path,"before":null,"content":text}),
    )
    .unwrap();
    let got = rpc(&vm, json!({"op":"read","path":path})).unwrap();
    assert!(
        got.as_str() == Some(text.as_str()),
        "large transfer did not round-trip"
    );
    vm.stop().unwrap();
    assert!(!vm.running());
    assert_eq!(vm.usage(), None);
    let rebooted = start(false);
    #[cfg(windows)]
    {
        // Reproduce switching back to a quiet second VM. The request must
        // wake a sleeping main loop without relying on any other guest I/O.
        thread::sleep(Duration::from_secs(5));
        let begin = Instant::now();
        let got = rebooted
            .call(json!({"op":"read","path":"hello"}), Duration::from_secs(8))
            .unwrap();
        assert_eq!(got, "guest");
        println!("POND_IDLE_RPC_MS={}", begin.elapsed().as_millis());
    }
    assert_eq!(
        rpc(&rebooted, json!({"op":"read","path":"hello"})).unwrap(),
        "guest"
    );
    // A valid close is acknowledged. If the guest then rejects another
    // close, the supervisor must not leave an unconfirmed session alive.
    let id = uuid::Uuid::new_v4();
    rpc(
        &rebooted,
        json!({"op":"open","session":id,"kind":"shell","cols":80,"rows":24}),
    )
    .unwrap();
    rebooted.close(id).unwrap();
    assert!(rebooted.running());
    let process = rebooted.process.clone();
    assert!(rebooted.close(id).unwrap_err().contains("强制停止"));
    assert!(!running(&process));
    drop(rebooted);
    assert!(!running(&process));
}
