"""Run only under windows_standard_smoke.ps1's disposable non-admin account."""
import hashlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("fixture", ROOT / "scripts/test_native_pty.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def exercise(home, upstream, prepare_vm):
    projects = home / "Picker projects"
    projects.mkdir()
    # Reproduce the shared, inherited ACL from the picker regression. The
    # temporary login configuration stays outside this project tree.
    subprocess.run(["icacls.exe", projects, "/grant", "*S-1-5-32-545:(OI)(CI)(M)"],
                   check=True, stdout=subprocess.DEVNULL)
    config, first, second = fixture.setup_projects(home, upstream, projects)
    request = dict(first=str(first), second=str(second), prompts=fixture.PROMPTS,
                   replies=fixture.REPLIES, version=fixture.VERSION, prepareVm=prepare_vm)
    scripts = ROOT / "desktop/tests"
    subprocess.run([ROOT / "node.exe", scripts / "windows-picker.mjs", "--installed"],
                   input=json.dumps(request).encode(), check=True, timeout=1080 if prepare_vm else 255,
                   env=dict(os.environ, CODEX_HOME=str(config)))
    assert upstream.calls == [0, 1]
    assert (first / fixture.FILE).read_text() == fixture.CONTENTS[1]
    assert not (second / fixture.FILE).exists()
    assert not (config / "auth.json").exists()
    print("PASS non-admin NSIS, Chrome, ConPTY, bundled CLI and two turns of sandboxed writes")
    if prepare_vm:
        # Both disposable VMs must be gone. Only the user-approved image survives.
        root = Path(os.environ["LOCALAPPDATA"]) / "com.water555.thousandponds/local-v1/environments-v1"
        image, = root.iterdir()
        assert re.fullmatch(r"guest-[a-f0-9]{24}", image.name)
        pins = json.loads((ROOT / "scripts/image.json").read_bytes())
        pins["codex"] = json.loads((ROOT / "scripts/codex.json").read_bytes())["platforms"]["linux-x64"]["sha256"]
        for name in ("initrd", "vmlinuz", "codex"):
            with (image / name).open("rb") as binary:
                assert hashlib.file_digest(binary, "sha256").hexdigest() == pins[name], name
        print("PASS deleted both VM directories and verified the installed kernel, initrd and Linux Codex")


if __name__ == "__main__":
    if (not __debug__ or os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or not re.fullmatch(r"PondWeb[0-9a-f]{10}", ROOT.name)
            or ROOT.name != Path(os.environ["USERPROFILE"]).name):
        raise SystemExit("Expected the disposable Windows smoke account")
    if sys.argv[1:] not in ([], ["--prepare-vm"]):
        raise SystemExit("Unexpected launcher smoke arguments")
    prepare_vm = sys.argv[1:] == ["--prepare-vm"]
    if prepare_vm and sys.getwindowsversion().build != 20348:
        raise SystemExit("Expected a Windows Server 2022 guest test runner")
    with fixture.disposable_home() as home, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), fixture.Upstream) as server:
        server.calls = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            exercise(home, server, prepare_vm)
        finally:
            server.shutdown()
            thread.join()
