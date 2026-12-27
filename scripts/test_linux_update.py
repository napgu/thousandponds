"""Run the real AppImage Web updater with disposable keys and a loopback-only CA.

Both builds use the current checkout. Only the version changes. No production
signing configuration, personal desktop session or existing installation is used.
"""
import contextlib
import hashlib
import importlib.util
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import threading


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fixture = load("linux_update_fixture")
launcher = load("test_linux_launcher")


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").digest()


def exercise(work):
    # generate() refuses any pre-existing signing inputs. Inspect both real
    # packages and prove the release gate rejects the fixture before testing it.
    image = fixture.prepare(work)
    preview = work / "preview" / fixture.ASSET
    previous, target = digest(image), digest(preview)
    assert previous != target
    print("PASS isolated AppImages, production gate rejection and disposable signatures", flush=True)

    home = work / "session"
    home.mkdir(mode=0o700)
    env = launcher.desktop_env(home)
    assert env["APPIMAGE_EXTRACT_AND_RUN"] == "1"
    driver = fixture.DESKTOP / "tests/linux-update.mjs"
    commands = ["xvfb-run", "-a", "-s", "-screen 0 1600x1050x24 -nolisten tcp",
                "dbus-run-session", "--", "node", driver, fixture.OLD, fixture.NEW]
    requests = []
    with fixture.server(work, lambda mode, url: requests.append((mode, url))) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            with subprocess.Popen(commands, cwd=home, env=env, stdin=subprocess.DEVNULL,
                                  start_new_session=True) as process:
                try:
                    if process.wait(timeout=240):
                        raise RuntimeError("AppImage browser acceptance failed")
                finally:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGTERM)
        finally:
            httpd.shutdown()
            thread.join()

    # The launcher must not download anything for rejected manifest checks
    # or a locked image. No replay of install_update is allowed after restart.
    stable = f"{fixture.PREFIX}/update-stable/{fixture.MANIFEST}"
    feed = f"{fixture.PREFIX}/update-preview/{fixture.MANIFEST}"
    asset = f"{fixture.PREFIX}/v{fixture.NEW}/{fixture.ASSET}"
    assert requests == [
        ("valid", stable), ("missing", feed), ("tampered", feed),
        ("bad-signature", feed), ("bad-signature", asset),
        ("altered", feed), ("altered", asset),
        ("valid", feed), ("valid", feed), ("valid", asset), ("valid", feed),
    ], "Unexpected update requests"
    backups = list(work.glob(".ThousandPonds-backup-*"))
    assert len(backups) == 1 and digest(backups[0]) == previous
    assert digest(image) == target and os.access(image, os.X_OK)
    print("PASS canonical feed requests, new AppImage and original backup match their SHA-256 digests")


if __name__ == "__main__":
    if not __debug__ or os.getuid() == 0 or os.uname().sysname != "Linux":
        raise SystemExit("Expected a non-root Linux test account with assertions enabled")
    # The updater requires an owner-only extraction directory and rejects
    # mutable ancestors such as /tmp. Do not relax any of its checks for CI.
    with tempfile.TemporaryDirectory(prefix="ponds-upd-", dir=Path.home()) as folder:
        exercise(Path(folder))
