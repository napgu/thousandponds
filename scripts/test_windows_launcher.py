"""Run only under windows_standard_smoke.ps1's disposable non-admin account."""
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import threading


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("fixture", ROOT / "scripts/test_native_pty.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def exercise(home, upstream):
    projects = home / "Picker projects"
    projects.mkdir()
    # Reproduce the shared, inherited ACL from the picker regression. The
    # temporary login configuration stays outside this project tree.
    subprocess.run(["icacls.exe", projects, "/grant", "*S-1-5-32-545:(OI)(CI)(M)"],
                   check=True, stdout=subprocess.DEVNULL)
    config, first, second = fixture.setup_projects(home, upstream, projects)
    request = dict(first=str(first), second=str(second), prompts=fixture.PROMPTS,
                   replies=fixture.REPLIES, version=fixture.VERSION)
    scripts = ROOT / "desktop/tests"
    subprocess.run([ROOT / "node.exe", scripts / "windows-picker.mjs", "--installed"],
                   input=json.dumps(request).encode(), check=True, timeout=255,
                   env=dict(os.environ, CODEX_HOME=str(config)))
    assert upstream.calls == [0, 1]
    assert (first / fixture.FILE).read_text() == fixture.CONTENTS[1]
    assert not (second / fixture.FILE).exists()
    assert not (config / "auth.json").exists()
    print("PASS non-admin NSIS, Chrome, ConPTY, bundled CLI and two turns of sandboxed writes")


if __name__ == "__main__":
    if (not __debug__ or os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
            or not re.fullmatch(r"PondWeb[0-9a-f]{10}", ROOT.name)
            or ROOT.name != Path(os.environ["USERPROFILE"]).name):
        raise SystemExit("Expected the disposable Windows smoke account")
    with fixture.disposable_home() as home, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), fixture.Upstream) as server:
        server.calls = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            exercise(home, server)
        finally:
            server.shutdown()
            thread.join()
