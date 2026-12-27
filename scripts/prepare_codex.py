"""Stage the pinned Codex native program. Never execute an installer, wrapper or lifecycle script."""
import argparse
import base64
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import platform
import shutil
import sys
import tarfile
import tempfile
from urllib.request import urlopen

HERE = Path(__file__).resolve().parent
PINS = json.loads((HERE / "codex.json").read_bytes())
DEST = HERE.parent / "desktop/src-tauri/codex-agent"
TARGETS = {
    "x86_64-unknown-linux-gnu": "linux-x64",
    "x86_64-pc-windows-msvc": "win32-x64",
    "aarch64-apple-darwin": "darwin-arm64",
    "x86_64-apple-darwin": "darwin-x64",
}


def target():
    machine = platform.machine().lower()
    cpu = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(machine, machine)
    name = f"{sys.platform}-{cpu}"
    triple = os.environ.get("TAURI_ENV_TARGET_TRIPLE")
    if name not in PINS["platforms"] or (triple and TARGETS.get(triple) != name):
        raise ValueError("Use a matching native x64 Linux/Windows or x64/arm64 macOS host")
    return name


def _file_digest(stream, algorithm):
    if hasattr(hashlib, "file_digest"):
        return hashlib.file_digest(stream, algorithm)
    # The embedded guest builder also runs on Ubuntu 22.04's Python 3.10.
    digest = hashlib.new(algorithm)
    while chunk := stream.read(1024 * 1024):
        digest.update(chunk)
    return digest


def verify(path, digest, size=None):
    if path.is_symlink() or not path.is_file() or (size is not None and path.stat().st_size != size):
        raise ValueError(f"Missing or incorrect Codex resource: {path.name}")
    with path.open("rb") as stream:
        if _file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"Codex SHA-256 mismatch: {path.name}")


def version(name):
    return PINS["platforms"][name].get("version", PINS["version"])


def download(path, name, size, *, open_url=urlopen):
    url = f"https://registry.npmjs.org/@openai/codex/-/codex-{version(name)}-{name}.tgz"
    print(f"Fetching {url}", flush=True)
    with open_url(url, timeout=120) as src, path.open("xb") as dst:
        if src.status != 200 or src.geturl() != url:
            raise ValueError("Expected the official npm registry archive")
        while chunk := src.read(1024 * 1024):
            if dst.tell() + len(chunk) > size:
                raise ValueError("Oversized Codex archive")
            dst.write(chunk)


def extract(archive, pin, binary):
    # Authenticate the compressed archive before letting tarfile parse any paths.
    if archive.stat().st_size != pin["archiveSize"]:
        raise ValueError("Unexpected Codex archive size")
    with archive.open("rb") as src:
        if _file_digest(src, "sha512").digest() != base64.b64decode(pin["sha512"], validate=True):
            raise ValueError("Codex archive SHA-512 mismatch")
        src.seek(0)
        if "archiveSha256" in pin:
            if _file_digest(src, "sha256").hexdigest() != pin["archiveSha256"]:
                raise ValueError("Codex GitHub archive SHA-256 mismatch")
            src.seek(0)
        prefix = f"package/vendor/{pin['vendor']}"
        # Never derive a destination path from the archive. Windows Codex checks
        # for both sandbox helpers next to its executable before trying PATH.
        remaining = {f"{prefix}/bin/{binary.name}": (binary, pin)}
        for filename, helper in pin.get("helpers", {}).items():
            remaining[f"{prefix}/codex-resources/{filename}"] = (binary.parent / filename, helper)
        expected = set(remaining)
        with tarfile.open(fileobj=src, mode="r:gz") as package:
            for entry in package:
                if entry.name not in expected:
                    continue
                resource = remaining.pop(entry.name, None)
                if not resource or not entry.isfile() or entry.size != resource[1]["size"]:
                    raise ValueError("Unexpected Codex archive layout")
                path, record = resource
                with package.extractfile(entry) as data, path.open("xb") as dst:
                    shutil.copyfileobj(data, dst, 1024 * 1024)
                verify(path, record["sha256"], record["size"])
                path.chmod(0o755)
        if remaining:
            raise ValueError("Incomplete Codex archive layout")


def previous_cache(binary, pin):
    # An upgrade may replace only the exact prior build. Unknown bytes and
    # symlinks fail closed until an explicit --archive is supplied.
    if not pin.get("previousSha256") or binary.is_symlink() or not binary.is_file():
        return False
    if binary.stat().st_size == pin["size"]:
        return False
    with binary.open("rb") as src:
        return _file_digest(src, "sha256").hexdigest() == pin["previousSha256"]


def prepare(folder, name, *, check=False, archive=None):
    pin = PINS["platforms"][name]
    binary = folder / ("codex.exe" if name == "win32-x64" else "codex")
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Missing native Codex resource directory")
    resources = {**pin.get("helpers", {}), binary.name: pin}
    if {p.name for p in folder.iterdir()} - resources.keys() != PINS["notices"].keys():
        raise ValueError("Missing notices or unexpected file in codex-agent")
    for filename, digest in PINS["notices"].items():
        verify(folder / filename, digest)
    if not check and (archive or not os.path.lexists(binary) or previous_cache(binary, pin)):
        with tempfile.TemporaryDirectory(dir=folder.parent, prefix=".codex-prepare-") as directory:
            staged = Path(directory) / binary.name
            if not archive:
                archive = Path(directory) / "codex.tgz"
                download(archive, name, pin["archiveSize"])
            extract(archive, pin, staged)
            # Publish the primary executable last, only after authenticating every file.
            for filename in resources:
                (staged.parent / filename).replace(folder / filename)
    for filename, record in resources.items():
        path = folder / filename
        verify(path, record["sha256"], record["size"])
        mode = path.stat().st_mode
        if os.name != "nt" and (mode & 0o111 != 0o111 or mode & 0o6002):
            raise ValueError("Expected Codex executable permissions without set-id or world-write")
    return binary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    if sys.version_info < (3, 11):
        parser.error("Codex packaging requires Python 3.11 or newer")
    flags = parser.add_mutually_exclusive_group()
    flags.add_argument("--check", action="store_true", help="Verify existing resources offline")
    flags.add_argument("--archive", type=Path, help="Use the exact platform npm .tgz offline")
    args = parser.parse_args()
    try:
        platform_name = target()
        print(f"Verified Codex {version(platform_name)} at {prepare(DEST, platform_name, **vars(args))}")
    except (OSError, ValueError, EOFError, HTTPException, tarfile.TarError) as error:
        parser.error(f"Could not prepare Codex: {error}")
