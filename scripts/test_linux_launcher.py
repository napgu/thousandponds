"""Exercise the installed Linux entry with a private X server, bus and browser profile.

Run as an ordinary user on a disposable Linux test host. Only the model is
synthetic. This uses the browser registered in a fresh XDG home, not an IPC
hook or a URL scraped from the app. The loopback ticket must never be logged.
"""
import argparse
import contextlib
import hashlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("fixture", ROOT / "scripts/test_native_pty.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def desktop_env(home):
    env = {key: os.environ[key] for key in ("PATH", "LD_LIBRARY_PATH", "CHROMIUM_PATH")
           if key in os.environ}
    env.update(HOME=str(home), TMPDIR=str(home / "tmp"),
               LC_ALL="C.UTF-8", GDK_BACKEND="x11", APPIMAGE_EXTRACT_AND_RUN="1",
               XDG_DATA_HOME=str(home / "data"), XDG_CONFIG_HOME=str(home / "xdg"),
               XDG_CACHE_HOME=str(home / "cache"), XDG_RUNTIME_DIR=str(home / "run"),
               XDG_CURRENT_DESKTOP="GNOME")
    for name in ("tmp", "data/applications", "xdg", "run", "cache"):
        (home / name).mkdir(parents=True, mode=0o700)
    chrome = env.get("CHROMIUM_PATH") or shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome or not Path(chrome).is_absolute() or any(c in str(home) + chrome for c in '%"\\\n'):
        raise ValueError("Expected a local Chrome executable and ordinary temporary directory")
    # Register the handler in both the desktop's default list and GIO's
    # application database. In particular a minimal Xvfb session has no
    # desktop daemon to notice a newly written .desktop file.
    types = ("x-scheme-handler/http", "x-scheme-handler/https", "text/html")
    associations = "".join(kind + "=ponds-browser.desktop;\n" for kind in types)
    applications = home / "data/applications"
    (home / "xdg/mimeapps.list").write_text("[Default Applications]\n" + associations)
    (applications / "mimeinfo.cache").write_text("[MIME Cache]\n" + associations)
    browser = home / "ponds-browser"
    # Keep the ticket out of all logs. Only record whether the OS actually
    # invoked the handler. Do not change Chrome's sandbox or launch environment.
    browser.write_text(
        "#!/bin/sh\nset -eu\n"
        'test "$#" -eq 1\ncase "$1" in http://127.0.0.1:*/\\#ticket=*) ;; *) exit 2;; esac\n'
        'touch "$HOME/handler-invoked"\n'
        f'exec {shlex.quote(chrome)} "--user-data-dir=$HOME/browser" --remote-debugging-port=0 '
        '--no-first-run --no-default-browser-check --disable-background-networking '
        '--password-store=basic --ozone-platform=x11 "$1"\n')
    browser.chmod(0o700)
    (applications / "ponds-browser.desktop").write_text(
        "[Desktop Entry]\nType=Application\nName=ThousandPonds test browser\n"
        f'MimeType={";".join(types)};\nExec="{browser}" %u\n')
    default = subprocess.check_output(["gio", "mime", types[0]], env=env)
    if b"ponds-browser.desktop" not in default.splitlines()[0]:
        raise RuntimeError("GIO did not select the test browser")
    env["PONDS_LAUNCHER_TEST"] = "1"
    return env


def check_prepared_image(home):
    machines = home / "data/com.water555.thousandponds/local-v1/environments-v1"
    # Deleting one machine removes its private disk, not the shared read-only image.
    assert not any(machines.glob("*/workspace.raw"))
    image, = machines.glob("guest-*")
    assert image.is_dir() and not image.is_symlink()
    pins = json.loads((ROOT / "scripts/pond_vm/image.json").read_bytes())
    pins["codex"] = json.loads((ROOT / "scripts/codex.json").read_bytes())["platforms"]["linux-x64"]["sha256"]
    for name, expected in pins.items():
        path = image / name
        assert path.is_file() and not path.is_symlink()
        checksum = hashlib.sha256()
        with path.open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                checksum.update(chunk)
        assert checksum.hexdigest() == expected, name
    print("PASS removed the guest disk and retained the pinned kernel, initrd and Linux Codex image")


def exercise(program, home, upstream, prepare_vm):
    config, first, second = fixture.setup_projects(home, upstream)
    env = desktop_env(home)
    env["CODEX_HOME"] = str(config)
    subprocess.run(["git", "init", "--quiet", second], env=env, check=True)
    # Multiple entries avoid GTK completing a lone .git subfolder.
    (second / 'src').mkdir()
    (second / 'tests').mkdir()
    request = json.dumps(dict(program=str(program), first=str(first), second=str(second), prepareVm=prepare_vm,
                              prompts=fixture.PROMPTS, replies=fixture.REPLIES, version=fixture.VERSION))
    driver = ROOT / "desktop/tests/native-pty.mjs"
    # Keep the X server and D-Bus in the disposable process group. Do not
    # inherit an existing display, clipboard, browser profile or session bus.
    with subprocess.Popen(["xvfb-run", "-a", "-s", "-screen 0 1600x1050x24 -nolisten tcp",
                           "dbus-run-session", "--", "node", driver], cwd=home, env=env,
                          start_new_session=True, stdin=subprocess.PIPE) as run:
        try:
            run.communicate(input=request.encode(), timeout=540 if prepare_vm else 240)
            if run.returncode:
                raise RuntimeError("Installed Linux browser test failed")
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(run.pid, signal.SIGTERM)
    assert upstream.calls == [0, 1]
    assert (first / fixture.FILE).read_text() == fixture.CONTENTS[1]
    assert not (second / fixture.FILE).exists()
    assert not (config / "auth.json").exists()
    if prepare_vm:
        check_prepared_image(home)
    print("PASS launcher → default browser → GTK pickers → bundled Codex → two sandboxed writes and readback")


if __name__ == "__main__":
    if not __debug__ or os.getuid() == 0 or os.uname().sysname != "Linux":
        raise SystemExit("Expected a non-root Linux test account with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=Path)
    parser.add_argument("--prepare-vm", action="store_true",
                        help="Authorize a verified guest image download and TCG boot on disposable CI only")
    args = parser.parse_args()
    if args.prepare_vm and (os.environ.get("GITHUB_ACTIONS") != "true"
                            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise SystemExit("VM preparation is restricted to the disposable GitHub-hosted launcher test")
    with tempfile.TemporaryDirectory(prefix="ponds-launch-") as folder, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), fixture.Upstream) as server:
        server.calls = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            exercise(args.program.resolve(strict=True), Path(folder).resolve(), server, args.prepare_vm)
        finally:
            server.shutdown()
            thread.join()
