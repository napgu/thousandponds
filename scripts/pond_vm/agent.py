"""Guest-only control plane. The host sends typed requests over a virtio port."""
import base64
import contextlib
import http.server
import json
import os
from pathlib import Path
import queue
import secrets
import select
import shutil
import stat
import subprocess
import tempfile
import termios
import threading
import time

ROOT = Path("/workspace")
PORT = Path("/dev/vport0p1")
MAX_FRAME = 8 * 1024 * 1024
MAX_TEXT = 65536


def wait_device(path):
    for _ in range(250):
        if path.exists():
            return
        time.sleep(0.02)
    raise OSError(f"设备未就绪 {path}")


def provision_codex(size):
    if size == 0:
        return
    pin = json.loads(Path("/etc/codex.json").read_bytes())
    if size != pin["size"]:
        raise ValueError("Codex 文件长度不符")
    wait_device(Path("/dev/vdb"))
    # Host only attaches a read-only snapshot after hashing the exact
    # Linux executable copied into it. Rehashing 303 MiB under software
    # emulation can take minutes. Check the read-only device and its size.
    if (Path("/sys/block/vdb/ro").read_text().strip() != "1" or
            int(Path("/sys/block/vdb/size").read_text()) != (size + 511) // 512):
        raise ValueError("Codex 只读盘验证失败")
    with open("/dev/vdb", "rb") as handle, open("/usr/bin/codex", "xb") as output:
        remaining = size
        while remaining:
            chunk = handle.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise ValueError("Codex 只读盘不完整")
            output.write(chunk)
            remaining -= len(chunk)
    os.chmod("/usr/bin/codex", 0o755)


def prepare():
    flags = dict(arg.split("=", 1) for arg in Path("/proc/cmdline").read_text().split() if arg.startswith("pond."))
    wait_device(Path("/dev/vda"))
    provision_codex(int(flags.get("pond.codex_bytes", "0")))
    if flags["pond.fresh"] == "1":
        with open("/dev/vda", "rb") as disk:
            if any(disk.read(1024 * 1024)):
                raise ValueError("拒绝格式化非空磁盘")
            disk.seek(-1024 * 1024, os.SEEK_END)
            if any(disk.read()):
                raise ValueError("拒绝格式化非空磁盘")
        subprocess.run(["/usr/sbin/mke2fs", "-t", "ext4", "-q", "-m", "0", "-E", "nodiscard", "/dev/vda"], check=True)
    subprocess.run(["mount", "-t", "ext4", "-o", "nodev,nosuid", "/dev/vda", ROOT], check=True)
    os.chown(ROOT, 1000, 1000)
    ROOT.chmod(0o711)


@contextlib.contextmanager
def directory(parts):
    fd = os.open(ROOT, os.O_DIRECTORY)
    try:
        for part in parts:
            child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def read_file(fd, name):
    try:
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None
    with os.fdopen(file, "rb") as src:
        info = os.fstat(src.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 1000:
            raise ValueError("只能读取工作区内的普通文件")
        data = src.read(MAX_TEXT + 1)
    if len(data) > MAX_TEXT or b"\0" in data:
        raise ValueError("文件不是 64 KiB 以内的文本")
    return data.decode()


def files(req):
    path = req["path"]
    op = req["op"]
    parts = [] if path == "." and op == "list" else path.split("/")
    if (len(path) > 512 or len(parts) > 64
            or any(p in ("", ".", "..") or not p.isprintable() for p in parts)):
        raise ValueError("工作区路径无效")
    if op == "list":
        with directory(parts) as fd, os.scandir(fd) as entries:
            result = []
            for item in entries:
                if (item.is_symlink() or not item.name.isprintable()
                        or item.stat(follow_symlinks=False).st_uid != 1000):
                    continue
                result.append(item.name + ("/" if item.is_dir(follow_symlinks=False) else ""))
                if len(result) >= 200:
                    result.append("…")
                    break
            return "\n".join(sorted(result))
    with directory(parts[:-1]) as fd:
        name = parts[-1]
        prior = read_file(fd, name)
        if op == "read":
            return prior
        if prior != req["before"]:
            raise ValueError("文件已变化，请重新读取并授权")
        data = req["content"].encode()
        if len(data) > MAX_TEXT or b"\0" in data:
            raise ValueError("只能写入 64 KiB 以内的文本")
        temp = ".pond-" + secrets.token_hex(16)
        file = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
        try:
            with os.fdopen(file, "wb") as dest:
                dest.write(data)
                dest.flush()
                os.fchown(dest.fileno(), 1000, 1000)
                os.fsync(dest.fileno())
            if prior is None:
                os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            else:
                if read_file(fd, name) != prior:
                    raise ValueError("文件已变化，请重新读取并授权")
                os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temp, dir_fd=fd)
        os.fsync(fd)


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        # Never accept a host, URL or headers for forwarding. This tiny
        # loopback adapter has exactly one method and one in-flight request.
        relay = self.server
        if (self.path != "/v1/responses"
                or self.headers.get("Authorization") != "Bearer " + relay.token
                or self.headers.get("Transfer-Encoding")):
            return self.send_error(403)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_FRAME // 2:
                return self.send_error(413)
            value = json.loads(self.rfile.read(length))
            if not isinstance(value, dict):
                return self.send_error(400)
            relay.requests.put_nowait(value)
            status, body = relay.replies.get(timeout=120)
        except (ValueError, queue.Full, queue.Empty, RecursionError):
            return self.send_error(502)
        self.send_response(status)
        self.send_header("Content-Type", "text/event-stream" if status == 200 else "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Relay(http.server.HTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.token = secrets.token_hex(32)
        self.requests = queue.Queue(1)
        self.replies = queue.Queue(1)
        self.pending = False
        threading.Thread(target=self.serve_forever, args=(0.05,), daemon=True).start()

    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(10)
        return sock, addr

    def close(self):
        with contextlib.suppress(queue.Full):
            self.replies.put_nowait((503, b""))
        self.shutdown()
        self.server_close()


def profile(uid):
    root = Path(tempfile.mkdtemp(prefix="pond-", dir="/tmp"))
    for folder in ("config", "work", "home", "tmp"):
        (root / folder).mkdir(mode=0o700)
        os.chown(root / folder, uid, uid)
    os.chown(root, uid, uid)
    return root


class Session:
    def __init__(self):
        self.group = Path("/sys/fs/cgroup") / ("pond-" + secrets.token_hex(16))
        self.group.mkdir()
        self.process = self.relay = self.master = self.profile = None

    def start(self, req):
        kind = req["kind"]
        (self.group / "pids.max").write_text("256")
        terminal = kind in ("shell", "codex")
        cwd = ROOT
        env = {"PATH": "/usr/bin:/usr/sbin", "HOME": "/home/pond", "USER": "pond",
               "LANG": "C.UTF-8", "TERM": "xterm-256color", "SHELL": "/bin/sh"}
        uid = 1000
        if kind in ("agent", "codex"):
            if not Path("/usr/bin/codex").is_file():
                raise ValueError("此镜像未挂入核验过的 Linux Codex")
            if kind == "agent":
                uid = 10000 + secrets.randbelow(100000000)
            self.profile = profile(uid)
            self.relay = Relay()
            base = f"http://127.0.0.1:{self.relay.server_port}/v1"
            env.update(HOME=str(self.profile / "home"), CODEX_HOME=str(self.profile / "config"),
                       TMPDIR=str(self.profile / "tmp"), PONDS_TOKEN=self.relay.token,
                       PONDS_RELAY_TOKEN=self.relay.token, NO_PROXY="127.0.0.1")
            argv = ["/usr/bin/codex"]
            if kind == "agent":
                cwd = self.profile / "work"
            if req.get("catalog") is not None:
                catalog = self.profile / "models.json"
                catalog.write_text(json.dumps(req["catalog"]))
                argv += ["-c", "model_catalog_json=" + json.dumps(str(catalog))]
            argv += [a.replace("http://ponds.invalid/v1", base) for a in req["args"]]
        elif kind == "shell":
            argv = ["/bin/sh", "-i"]
        elif kind == "run":
            argv = ["/bin/sh", "-c", req["command"]]
        else:
            raise ValueError("未知的会话类型")
        # A separate trusted launcher joins a cgroup before dropping uid.
        # cgroup.kill catches daemonized children that leave a process group.
        argv = ["/usr/bin/python3", "-IBS", "/child.py", str(self.group), str(uid),
                "pty" if terminal else "pipe", *argv]
        if terminal:
            self.master, slave = os.openpty()
            try:
                os.fchown(slave, uid, uid)
                self.resize(req)
                self.process = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env)
            finally:
                os.close(slave)
            self.input = self.output = self.master
        else:
            # Reviewed commands receive EOF from their first instruction.
            # Only the app-server and interactive PTYs accept later input.
            self.process = subprocess.Popen(
                argv, cwd=cwd, env=env, stdout=subprocess.PIPE,
                stdin=subprocess.DEVNULL if kind == "run" else subprocess.PIPE,
                stderr=subprocess.STDOUT if kind == "run" else subprocess.DEVNULL,
            )
            self.input = self.process.stdin.fileno() if self.process.stdin else None
            self.output = self.process.stdout.fileno()
        os.set_blocking(self.output, False)
        if self.input is not None:
            os.set_blocking(self.input, False)
        return {"pid": self.process.pid, "cwd": str(cwd)}

    def resize(self, req):
        if self.master is None:
            raise ValueError("此会话没有交互终端")
        termios.tcsetwinsize(self.master, (req["rows"], req["cols"]))

    def write(self, data):
        if self.input is None:
            raise ValueError("非交互命令不接受输入")
        pending = memoryview(base64.b64decode(data, validate=True))
        deadline = time.monotonic() + 5
        while pending:
            timeout = deadline - time.monotonic()
            if timeout <= 0 or not select.select([], [self.input], [], timeout)[1]:
                raise TimeoutError("程序未继续读取输入")
            pending = pending[os.write(self.input, pending):]

    def poll(self):
        # Observe exit before draining. A child may write its final bytes
        # between a nonblocking read returning EAGAIN and a waitpid call.
        code = self.process.poll()
        try:
            data = os.read(self.output, MAX_TEXT)
        except OSError as exc:
            if exc.errno not in (5, 11):
                raise
            data = b""
        result = {"data": base64.b64encode(data).decode(), "exited": not data and code is not None}
        if result["exited"]:
            result["code"] = code
        if self.relay and not self.relay.pending:
            with contextlib.suppress(queue.Empty):
                result["provider"] = self.relay.requests.get_nowait()
                self.relay.pending = True
        return result

    def reply(self, status, body):
        if not self.relay or not self.relay.pending:
            raise ValueError("没有等待中的模型请求")
        self.relay.replies.put_nowait((status, body.encode()))
        self.relay.pending = False

    def run(self, command):
        self.start({"kind": "run", "command": command})
        output = bytearray()
        deadline = time.monotonic() + 20
        while True:
            timeout = deadline - time.monotonic()
            if timeout <= 0 or not select.select([self.output], [], [], timeout)[0]:
                raise TimeoutError("命令运行超过 20 秒")
            chunk = os.read(self.output, MAX_TEXT)
            if not chunk:
                code = self.process.wait(timeout=max(0, deadline - time.monotonic()))
                return f"exit={code}\n" + output.decode(errors="replace")
            output.extend(chunk)
            if len(output) > MAX_TEXT:
                raise ValueError("命令输出超过 64 KiB")

    def close(self):
        if self.process:
            # Also signal the launcher in case it has not joined its cgroup.
            self.process.kill()
            (self.group / "cgroup.kill").write_text("1")
            self.process.wait(timeout=3)
            for stream in (self.process.stdin, self.process.stdout):
                if stream:
                    stream.close()
        if self.master is not None:
            os.close(self.master)
        if self.relay:
            self.relay.close()
        if self.profile:
            shutil.rmtree(self.profile, ignore_errors=True)
        for _ in range(100):
            try:
                self.group.rmdir()
                return
            except OSError:
                time.sleep(0.01)
        raise OSError("无法清理客机任务组")


def dispatch(req, sessions):
    op = req["op"]
    if op in ("read", "list", "put"):
        return files(req)
    if op == "run":
        with contextlib.closing(Session()) as command:
            return command.run(req["command"])
    sid = req["session"]
    if op == "open":
        if sid in sessions or len(sessions) >= 8 or req["kind"] not in ("agent", "shell", "codex", "run"):
            raise ValueError("会话类型、数量或标识无效")
        session = Session()
        try:
            result = session.start(req)
        except Exception:
            session.close()
            raise
        sessions[sid] = session
        return result
    session = sessions[sid]
    if op == "close":
        return sessions.pop(sid).close()
    if op == "alive":
        return session.process.poll() is None
    if op == "poll":
        return session.poll()
    if op == "resize":
        return session.resize(req)
    if op == "write":
        return session.write(req["data"])
    if op == "reply":
        return session.reply(req["status"], req["body"])
    raise ValueError("未知操作")


def send(port, value):
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
    if len(payload) > MAX_FRAME:
        raise ValueError("响应超出上限")
    port.write(payload)
    port.flush()


def main():
    wait_device(PORT)
    PORT.chmod(0o600)
    with PORT.open("r+b", buffering=0) as fd:
        import io
        reader = io.BufferedReader(fd)
        port = io.BufferedWriter(fd)
        try:
            prepare()
        except Exception as exc:
            send(port, {"ready": False, "error": str(exc)})
            return
        send(port, {"ready": True, "protocol": 1})
        sessions = {}
        while line := reader.readline(MAX_FRAME + 1):
            if len(line) > MAX_FRAME:
                return
            req = json.loads(line)
            try:
                if req["op"] == "shutdown":
                    for session in sessions.values():
                        session.close()
                    os.sync()
                    send(port, {"id": req["id"], "ok": True, "result": None})
                    return
                result = dispatch(req, sessions)
                send(port, {"id": req["id"], "ok": True, "result": result})
            except Exception as exc:
                send(port, {"id": req["id"], "ok": False, "error": str(exc)[:300]})


if __name__ == "__main__":
    main()
