"""Smoke-test the real local Web -> executor -> PTY -> pinned Codex chain.

Run with a disposable account on Windows. Supply a built local distribution
directory containing both executables and codex-agent. Only the Responses
upstream is synthetic. The two fixed commands guard the random temporary cwd.
The default uses the actual workspace sandbox. Full Access requires an explicit
test flag. Never use a personal Codex home or real credentials.
"""
import argparse
import base64
import contextlib
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import subprocess
import tempfile
import threading
import time


MODEL = "fixture"
PROMPTS = ("FIRST" + secrets.token_hex(5), "SECOND" + secrets.token_hex(5))
REPLIES = ("ONE" + secrets.token_hex(5), "TWO" + secrets.token_hex(5))
FILE = "pty-" + secrets.token_hex(8) + ".txt"
MARKER = "cwd-" + secrets.token_hex(8) + ".txt"
SEED = secrets.token_hex(16)
CONTENTS = ("created-" + secrets.token_hex(8), "modified-" + secrets.token_hex(8))
FAKE_KEY = "test-" + secrets.token_hex(20)
VERSION = json.loads(Path(__file__).with_name("codex.json").read_bytes())["version"]


class Upstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/responses"
        length = int(self.headers["Content-Length"])
        assert 0 < length < 2**20
        payload = json.loads(self.rfile.read(length))
        assert payload["model"] == MODEL and payload["stream"]
        assert FAKE_KEY not in str(payload)
        tag = secrets.token_hex(8)
        item = None
        if payload.get("tools"):
            turn = len(self.server.calls)
            assert turn < 2 and PROMPTS[turn] in str(payload["input"])
            if turn:
                assert REPLIES[0] in str(payload["input"]), "first reply missing from second turn"
            path = self.server.project / FILE
            call_id = "call_ponds_" + str(turn)
            replies = [event for event in payload["input"] if event.get("type") == "function_call_output"
                       and event.get("call_id") == call_id]
            if not replies:
                assert any(t.get("name") == "exec_command" for t in payload["tools"])
                if turn:
                    assert path.read_text() == CONTENTS[0]
                else:
                    assert not path.exists()
                # Exercise the initial cwd, not a command-supplied chdir. The
                # only tool writes a random file in this disposable project.
                value = CONTENTS[turn]
                if os.name == "nt":
                    # Verify cwd by reading a random file found only in the first
                    # root. Keep PowerShell source ASCII even with a Unicode cwd.
                    command = ("$ErrorActionPreference = 'Stop'; "
                               "'provider=' + (Split-Path -Leaf (Get-Location).Path); "
                               "'process=' + [IO.Path]::GetFileName([Environment]::CurrentDirectory); "
                               f"if ((Get-Content -Raw -LiteralPath {MARKER}) -cne '{SEED}') {{ exit 2 }}; "
                               f"Set-Content -LiteralPath {FILE} -Value {value} -NoNewline -Encoding Ascii; "
                               f"Get-Content -LiteralPath {FILE}")
                else:
                    command = (f'test "$PWD" = {shlex.quote(str(self.server.project))} && '
                               f'test "$(cat {MARKER})" = {SEED} && printf %s {value} > {FILE} && cat {FILE}')
                item = {"id": "fc_" + tag, "type": "function_call", "call_id": call_id,
                        "name": "exec_command", "status": "completed",
                        "arguments": json.dumps({"cmd": command, "login": False, "yield_time_ms": 25000})}
            else:
                assert len(replies) == 1
                result = str(replies[0]["output"])
                if CONTENTS[turn] not in result:
                    # Only the result of our fixed file operation, never TUI,
                    # environment, authentication, or provider request data.
                    detail = result.replace(str(self.server.project.parent), "<test-home>")[:900]
                    raise AssertionError(f"CLI readback failed at turn {turn + 1}: {ascii(detail)}")
                assert path.read_text() == CONTENTS[turn], "wrong file contents on disk"
                answer = REPLIES[turn]
                self.server.calls.append(turn)
        else:
            answer = '{"title":"Terminal fixture"}'
        if item is None:
            item = {"id": "msg_" + tag, "type": "message", "role": "assistant", "status": "completed",
                    "content": [{"type": "output_text", "text": answer, "annotations": []}]}
        base = {"id": "resp_" + tag, "object": "response", "created_at": int(time.time()), "model": MODEL}
        usage = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
        events = [
            {"type": "response.created", "response": dict(base, output=[], status="in_progress")},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": dict(base, output=[item], status="completed", usage=usage)},
        ]
        data = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@contextlib.contextmanager
def process(root, name, env, *arguments, selection_ready=None):
    target = root / (name + (".exe" if os.name == "nt" else ""))
    with subprocess.Popen([target, *arguments], env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, cwd=env["HOME"],
                          stderr=subprocess.PIPE if selection_ready is not None else None) as child:
        if selection_ready is not None:
            def drain():
                for line in child.stderr:
                    if "请在网页核对".encode() in line:
                        selection_ready.set()
            reader = threading.Thread(target=drain, daemon=True)
            reader.start()
        try:
            yield child
        finally:
            if child.poll() is None:
                child.stdin.write(b"quit\n")
                child.stdin.flush()
                try:
                    child.wait(timeout=22)
                except subprocess.TimeoutExpired:
                    child.kill()
                    raise
            if selection_ready is not None:
                reader.join(timeout=5)
                assert not reader.is_alive(), "executor still has an open stderr pipe"
            assert child.returncode == 0, f"{name} failed with {child.returncode}"


class Owner:
    def __init__(self, web):
        self.origin, ticket = web.stdout.readline().decode().strip().split("/#ticket=")
        assert self.origin.startswith("http://127.0.0.1:")
        self.headers = {"Origin": self.origin, "Content-Type": "application/json"}
        token = self.post("session", {"ticket": ticket})["token"]
        self.headers["Authorization"] = "Bearer " + token

    def post(self, path, body):
        with contextlib.closing(http.client.HTTPConnection(self.origin.split("//")[1], timeout=30)) as client:
            client.request("POST", "/api/v1/" + path, body=json.dumps(body), headers=self.headers)
            response = client.getresponse()
            assert response.status == 200, (path, response.status)
            return json.loads(response.read())

    def command(self, op, **args):
        result = self.post("commands", dict(op=op, **args))
        assert result.get("ok"), (op, result.get("error"))
        return result

    def pick(self):
        for _ in range(200):
            result = self.post("commands", {"op": "pick_project"})
            if result.get("ok"):
                project = result["project"]
                if project["pendingTrust"]:
                    self.command("confirm_project_trust", projectId=project["id"])
                return project
            time.sleep(.05)
        raise AssertionError("no pending project")


PRESETS = {
    "auto_review": "自动审核",
    "manual": "由本人审批额外权限",
    "full_access": "Full Access",
}


class Terminal:
    def __init__(self, owner, project, mode, preset="manual"):
        self.owner, self.cursor, self.raw = owner, 0, bytearray()
        self.exited = False
        permission = {"codexMode": preset}
        if preset == "full_access":
            permission["fullAccessConfirmed"] = True
        self.id = owner.command("terminal_open", projectId=project["id"], backend="codex",
                                source="bundled", mode=mode, authorized=True, cols=130, rows=40,
                                **permission)["sessionId"]

    def send(self, data):
        self.owner.command("terminal_write", sessionId=self.id,
                           data=base64.b64encode(data).decode())

    def wait(self, pattern=None, seconds=35):
        end = time.monotonic() + seconds
        while time.monotonic() < end and not self.exited:
            reply = self.owner.command("terminal_read", sessionId=self.id, cursor=self.cursor)
            data = base64.b64decode(reply["data"], validate=True)
            assert not reply["truncated"] and reply["nextCursor"] == self.cursor + len(data)
            self.cursor = reply["nextCursor"]
            self.exited = reply["exited"]
            queries = self.raw.count(b"\x1b[6n")
            self.raw.extend(data)
            assert len(self.raw) < 2**22 and FAKE_KEY.encode() not in self.raw
            if not self.exited and self.raw.count(b"\x1b[6n") > queries:
                self.send(b"\x1b[1;1R")
            text = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", self.raw).decode(errors="replace")
            if pattern is not None and pattern in text:
                return text
            time.sleep(.04)
        if pattern is None and self.exited:
            return
        raise AssertionError(f"expected {pattern or 'exit'}, exited={self.exited}, received {self.cursor} bytes")

    def field(self, label, value):
        self.wait(label)
        self.send(value.encode() + b"\r")

    def close(self):
        self.owner.command("terminal_close", sessionId=self.id)
        assert not self.owner.post("commands", {"op": "terminal_read", "sessionId": self.id, "cursor": 0})["ok"]


def setup_projects(tmp, upstream, projects=None):
    projects = projects or tmp
    config, first, second = tmp / "config", projects / "甲 folder", projects / "乙 folder"
    for directory in (config, first, second):
        directory.mkdir()
    upstream.project = first
    (first / MARKER).write_text(SEED, encoding="ascii")
    daily = config / "config.toml"
    daily.write_text(f'''model_provider = "offline"
model = "{MODEL}"
check_for_update_on_startup = false
cli_auth_credentials_store = "ephemeral"
[model_providers.offline]
name = "Offline fixture"
base_url = "http://127.0.0.1:{upstream.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[features]
hooks = false
plugins = false
shell_snapshot = false
api_key_model_discovery = false
''', encoding="utf-8")
    return config, first, second


def run(root, tmp, upstream, preset, browser):
    config, first, second = setup_projects(tmp, upstream)
    daily = config / "config.toml"
    env = {"HOME": str(tmp), "CODEX_HOME": str(config), "LANG": "C.UTF-8", "PATH": "/usr/bin:/bin"}
    (tmp / "temp").mkdir()
    env["TMPDIR"] = str(tmp / "temp")
    if os.name == "nt":
        env.update({k: os.environ[k] for k in ("SystemRoot", "SystemDrive", "WINDIR", "ProgramFiles",
                    "ProgramData", "PATH")})
        for folder in ("Roaming", "Local"):
            (tmp / folder).mkdir()
        env.update(USERPROFILE=str(tmp), APPDATA=str(tmp / "Roaming"), LOCALAPPDATA=str(tmp / "Local"),
                   TEMP=env["TMPDIR"], TMP=env["TMPDIR"])
    args = ("--data-dir", tmp / "private")
    selected = threading.Event()
    grant = "--full-access-terminal-project" if preset == "full_access" else "--terminal-project"
    with process(root, "thousandponds-executor", env, *args, grant, first, grant, second,
                 selection_ready=selected) as executor:
        deadline = time.monotonic() + 15
        while not (tmp / "private" / "executor-v1.endpoint").exists():
            assert executor.poll() is None and time.monotonic() < deadline
            time.sleep(.05)
        with process(root, "thousandponds-web", env, *args) as web:
            if browser:
                # Pass the single-use URL on stdin only. No fixture hooks,
                # bearer tokens or direct IPC calls in the browser test.
                ticket = web.stdout.readline().decode().strip()
                assert ticket.startswith("http://127.0.0.1:") and "/#ticket=" in ticket
                driver = Path(__file__).resolve().parents[1] / "desktop/tests/native-pty.mjs"
                subprocess.run(["node", driver], input=json.dumps({
                    "ticket": ticket, "prompts": PROMPTS, "replies": REPLIES, "version": VERSION,
                }).encode(), check=True, timeout=180)
                assert upstream.calls == [0, 1]
                assert (first / FILE).read_text() == CONTENTS[1]
                assert not (second / FILE).exists() and not (config / "auth.json").exists()
                print("Browser + xterm + executor + Codex", VERSION, "verified two roots, sandboxed writes and close")
                return
            owner = Owner(web)
            project = owner.pick()
            assert len(project["paths"]) == 2
            assert project["directoryAccess"] == [
                dict(path=path, enter=True, list=True, create=True) for path in project["paths"]
            ]
            login = Terminal(owner, project, "login", preset)
            text = login.wait("其他输入取消")
            assert "甲 folder" in text and "乙 folder" in text and PRESETS[preset] in text
            login.send(b"yes\r")
            text = login.wait("Ask Codex")
            assert VERSION in text
            login.wait(MODEL)
            owner.command("terminal_resize", sessionId=login.id, cols=125, rows=35)
            # A second session must not reuse the login profile. Its isolated
            # API endpoint is deliberately unroutable. Do not submit any prompt.
            # Wait for the console receipt before asking the browser to pick.
            # Otherwise graphical builds may open the native folder dialog.
            selected.clear()
            executor.stdin.write(f"terminal-project {second}\n".encode())
            executor.stdin.flush()
            assert selected.wait(15), "executor did not confirm the second project"
            api = Terminal(owner, owner.pick(), "api")
            api.field("推理 URL", "https://ponds.invalid/v1/responses")
            api.field("准确的模型 ID", "fixture-api")
            api.field("其他输入取消", "yes")
            api.field("隐藏输入", FAKE_KEY)
            api.wait("Ask Codex")
            api.wait("fixture-api")
            assert not upstream.calls
            api.close()
            for prompt, answer in zip(PROMPTS, REPLIES):
                time.sleep(.65)
                login.send(b"\x1b[200~" + prompt.encode() + b"\x1b[201~")
                time.sleep(.4)
                login.send(b"\r")
                login.wait(answer)
            assert upstream.calls == [0, 1]
            time.sleep(.5)
            login.send(b"/quit")
            time.sleep(.35)
            login.send(b"\r")
            login.wait()
            login.close()
            assert FAKE_KEY not in daily.read_text(encoding="utf-8")
            assert not (config / "auth.json").exists()
            assert (first / FILE).is_file()
            assert (first / FILE).read_text() == CONTENTS[1]
            assert not (second / FILE).exists()
            assert not owner.command("snapshot")["snapshot"]["tasks"]
            print("Web + executor + Codex", VERSION, preset, "verified two PTYs, isolated API, resize, two turns, cwd, file creation, edit, readback, close")


@contextlib.contextmanager
def disposable_home():
    if os.name != "nt":
        with tempfile.TemporaryDirectory(prefix="ponds-pty-") as folder:
            yield Path(folder).resolve()
        return
    # Use the same inherited ACL as an ordinary user-created project. Python
    # 3.13's mkdtemp requests mode 0700 (SYSTEM, Administrators, OWNER RIGHTS).
    # On an elevated runner the owner can itself be Administrators, whose SID
    # is disabled in the original CLI's restricted process. Do not grant any
    # extra rights or change the permissions of an existing directory.
    # Codex also refuses to place its helper aliases below the OS Temp path.
    root = Path(os.environ["LOCALAPPDATA"]).resolve(strict=True) / ("ponds-pty-" + secrets.token_hex(10))
    root.mkdir()
    try:
        yield root
    finally:
        shutil.rmtree(root)


def main():
    if not __debug__:
        raise SystemExit("assertions required")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("distribution", type=Path)
    parser.add_argument("--preset", choices=PRESETS, default="auto_review")
    parser.add_argument("--browser", action="store_true", help="requires the Web UI with inline terminal support")
    args = parser.parse_args()
    if args.browser and args.preset != "auto_review":
        parser.error("--browser tests the default automatic review preset only")
    with disposable_home() as folder, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        server.calls = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            run(args.distribution.resolve(strict=True), folder, server, args.preset, args.browser)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
