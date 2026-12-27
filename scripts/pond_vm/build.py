#!/usr/bin/env python3
"""Build the pinned x86-64 Linux guest without admin access or package scripts."""

import argparse
import concurrent.futures
import hashlib
import io
import json
import lzma
import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request

HERE = Path(__file__).resolve().parent
MIRRORS = ("https://deb.debian.org/debian/", "https://snapshot.debian.org/archive/debian/20261122T000000Z/")


class PackageRedirect(urllib.request.HTTPRedirectHandler):
    """Only Debian snapshot's one-hop redirect to the same package is expected."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        filename = urllib.parse.quote(req.full_url.rsplit("/", 1)[-1])
        if not (req.full_url.startswith(MIRRORS[1]) and code == 302 and re.fullmatch(
                r"https://snapshot\.debian\.org/file/[0-9a-f]{40}/" + re.escape(filename), newurl)):
            raise ValueError("Unexpected package redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_package(url, *, timeout):
    return urllib.request.build_opener(PackageRedirect()).open(url, timeout=timeout)


def check_path(path, expected_type):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if (not expected_type(info.st_mode)
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError(f"Unexpected file type or link: {path.name}")
    return True


def fetch(cache, package, offline):
    name = package["Filename"]
    size = int(package["Size"])
    path = cache / Path(name).name
    cached = check_path(path, stat.S_ISREG)
    if not cached:
        if offline:
            raise FileNotFoundError(f"Debian package missing from cache: {name}")
        for base in MIRRORS:
            try:
                with open_package(base + name, timeout=120) as response:
                    if response.status != 200:
                        raise ValueError("Unexpected Debian package response")
                    data = response.read(size + 1)
                break
            except OSError:
                if base == MIRRORS[-1]:
                    raise
    else:
        with path.open("rb") as local:
            data = local.read(size + 1)
    if len(data) != size or hashlib.sha256(data).hexdigest() != package["SHA256"]:
        raise ValueError(f"Debian package failed SHA-256 verification: {name}")
    if not cached:
        with tempfile.TemporaryDirectory(dir=cache) as work:
            staged = Path(work) / path.name
            staged.write_bytes(data)
            staged.replace(path)
    return data


def tar_payload(package):
    # Debian binary format 2.0 ar, fixed data.tar.xz for this release. Never
    # unpack paths, create symlinks, or run maintainer scripts on the host.
    if not package.startswith(b"!<arch>\n"):
        raise ValueError("Invalid Debian package")
    pos = 8
    while pos + 60 <= len(package):
        header = package[pos:pos + 60]
        size = int(header[48:58])
        pos += 60
        if header[:16].rstrip() == b"data.tar.xz":
            return io.BytesIO(package[pos:pos + size])
        pos += size + (size % 2)
    raise ValueError("Unexpected Debian archive")


class Archive:
    """Reproducible newc, with only explicit device nodes, permissions and paths."""

    def __init__(self):
        self.entries = {}

    def add(self, name, data=b"", mode=stat.S_IFREG | 0o644, device=(0, 0)):
        if name.startswith("/") or ".." in name.split("/"):
            raise ValueError(name)
        if "/" in name:
            parent = name.rpartition("/")[0]
            if parent not in self.entries:
                self.add(parent, mode=stat.S_IFDIR | 0o755)
        self.entries[name] = (data, mode, device)

    def link(self, name, target):
        self.add(name, target.encode(), stat.S_IFLNK | 0o777)

    def render(self):
        output = bytearray()
        for ino, name in enumerate([*sorted(self.entries), "TRAILER!!!"], 1):
            data, mode, (major, minor) = self.entries.get(name, (b"", 0, (0, 0)))
            fields = (ino, mode, 0, 0, 1, 0, len(data), 0, 0, major, minor, len(name.encode()) + 1, 0)
            output.extend(("070701" + "".join(f"{v:08x}" for v in fields)).encode())
            output.extend(name.encode() + b"\0")
            output.extend(bytes(-len(output) % 4))
            output.extend(data)
            output.extend(bytes(-len(output) % 4))
        return output


def build(cache, offline):
    packages = json.loads((HERE / "debian.json").read_text("utf-8"))
    fs = Archive()
    kernel = None
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for data in pool.map(lambda p: fetch(cache, p, offline), packages.values()):
            with tarfile.open(fileobj=tar_payload(data), mode="r|xz") as tar:
                for item in tar:
                    path = item.name.removeprefix("./")
                    if path.startswith("boot/vmlinuz-"):
                        kernel = tar.extractfile(item).read()
                    elif path.endswith("/virtio_blk.ko.xz"):
                        fs.add("virtio_blk.ko", lzma.decompress(tar.extractfile(item).read()))
                    elif (path.startswith(("usr/lib/python3.13/", "usr/lib64/", "usr/share/terminfo/"))
                          or (path.startswith("usr/lib/x86_64-linux-gnu/") and path.count("/") == 3)
                          or path in {"usr/bin/busybox", "usr/bin/python3.13", "usr/bin/bwrap",
                                      "usr/sbin/mke2fs", "etc/mke2fs.conf"}):
                        if item.issym():
                            fs.link(path, item.linkname)
                        elif item.isfile():
                            fs.add(path, tar.extractfile(item).read(), stat.S_IFREG | (item.mode & 0o755))
    if not kernel or "virtio_blk.ko" not in fs.entries:
        raise ValueError("Missing kernel or block driver")
    for path in ("dev", "proc", "sys", "run", "workspace", "root", "home/pond"):
        fs.add(path, mode=stat.S_IFDIR | 0o755)
    fs.add("tmp", mode=stat.S_IFDIR | 0o1777)
    fs.add("dev/console", mode=stat.S_IFCHR | 0o600, device=(5, 1))
    for name in ("bin", "sbin", "lib", "lib64"):
        fs.link(name, "usr/" + name)
    fs.link("usr/bin/sh", "busybox")
    fs.link("usr/bin/python3", "python3.13")
    fs.link("etc/mtab", "/proc/self/mounts")
    fs.add("etc/passwd", b"root:x:0:0:root:/root:/bin/sh\npond:x:1000:1000:pond:/home/pond:/bin/sh\n")
    fs.add("etc/group", b"root:x:0:\npond:x:1000:\n")
    fs.add("etc/hosts", b"127.0.0.1 localhost pond\n")
    fs.add("etc/nsswitch.conf", b"passwd: files\ngroup: files\nhosts: files\n")
    fs.add("etc/os-release", b'NAME="ThousandPonds Debian guest"\nVERSION_ID=13\nID=debian\n')
    for name in ("init", "agent.py", "child.py"):
        fs.add(name, (HERE / name).read_text("utf-8").encode(), stat.S_IFREG | 0o755)
    codex = json.loads((HERE.parent / "codex.json").read_text("utf-8"))["platforms"]["linux-x64"]
    fs.add("etc/codex.json", json.dumps({k: codex[k] for k in ("size", "sha256")}).encode())
    return {"vmlinuz": kernel, "initrd": fs.render()}


def install_codex(cache, output, offline):
    # Reuse the distribution verifier for both platforms. The guest binary
    # is never used as a host command, even when preparing on Windows.
    sys.path.insert(0, str(HERE.parent))
    import prepare_codex as cli
    name = "linux-x64"
    pin = cli.PINS["platforms"][name]
    archive = cache / f"codex-{cli.version(name)}-{name}.tgz"
    binary = output / "codex"
    with tempfile.TemporaryDirectory(dir=output) as work:
        stage = Path(work)
        for notice, digest in cli.PINS["notices"].items():
            source = cli.DEST / notice
            cli.verify(source, digest)
            if os.path.lexists(output / notice):
                cli.verify(output / notice, digest)
            else:
                (stage / notice).write_bytes(source.read_bytes())
                (stage / notice).replace(output / notice)
        if os.path.lexists(binary):
            cli.verify(binary, pin["sha256"], pin["size"])
        else:
            if check_path(archive, stat.S_ISREG):
                cli.extract(archive, pin, stage / "codex")
            else:
                if offline:
                    raise FileNotFoundError(f"Codex package missing from cache: {archive.name}")
                with tempfile.TemporaryDirectory(dir=cache) as work:
                    staged = Path(work) / archive.name
                    cli.download(staged, name, pin["archiveSize"], open_url=open_package)
                    cli.extract(staged, pin, stage / "codex")
                    staged.replace(archive)
            (stage / "codex").replace(binary)
        print(pin["sha256"], binary)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    if sys.version_info < (3, 10):
        parser.error("Guest preparation requires Python 3.10 or newer")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--cache", type=Path, help="directory of pinned .deb and optional Codex .tgz files")
    parser.add_argument("--offline", action="store_true", help="use cached packages only, never download")
    parser.add_argument("--codex", action="store_true", help="stage the pinned Linux CLI for a Windows host")
    parser.add_argument("--update-lock", action="store_true", help="maintainers only, refresh the reviewed image pins")
    args = parser.parse_args()
    if args.offline and not args.cache:
        parser.error("--offline requires --cache")
    check_path(args.output, stat.S_ISDIR)
    if args.cache:
        check_path(args.cache, stat.S_ISDIR)
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        cache = args.cache or Path(work)
        cache.mkdir(parents=True, exist_ok=True)
        files = build(cache, args.offline)
        if args.codex:
            install_codex(cache, args.output, args.offline)
    digests = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    lock = HERE / "image.json"
    if args.update_lock:
        lock.write_text(json.dumps(digests, indent=2) + "\n", encoding="utf-8", newline="\n")
    if digests != json.loads(lock.read_text("utf-8")):
        raise ValueError("Image differs from the reviewed pins, refusing to install")
    for name, data in files.items():
        with tempfile.NamedTemporaryFile(dir=args.output, delete=False) as temp:
            temp.write(data)
        os.replace(temp.name, args.output / name)
        print(digests[name], args.output / name)


if __name__ == "__main__":
    main()
