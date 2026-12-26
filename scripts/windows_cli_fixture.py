"""Stage pinned, unexecuted native distributions only on the ephemeral CI runner."""
import argparse
import base64
import importlib.util
import hashlib
import os
from pathlib import Path
import shutil
import sys
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen


spec = importlib.util.spec_from_file_location("codex", Path(__file__).with_name("prepare_codex.py"))
codex = importlib.util.module_from_spec(spec)
spec.loader.exec_module(codex)

# Registry integrity and both npm signatures were checked when pinning these.
PACKAGES = (
    ("@openai/codex", f"{codex.version('win32-x64')}-win32-x64", "@openai/codex-win32-x64",
     codex.PINS["platforms"]["win32-x64"]["sha512"]),
    ("@anthropic-ai/claude-code-win32-x64", "2.1.351", "@anthropic-ai/claude-code-win32-x64",
     "mmG7/OsMRturMyFpJQZ1EcTpXwWSLLoEnFI69XGgtcyR9S9Hl7xsAQwyh7BE1nuYv19BOA2J08o6mIpNm/7QfA=="),
    ("@opencode/cli-windows-x64", "2.6.1", "@opencode/cli-windows-x64",
     "mBlGRDzvbJ1w07r+dA3Ar3ir3RfipujLcR0uPX+GMqtLCN/ik4cXMPv3PIXGmDqXA4AEB6YBEEVBu5ErUeSuzw=="),
    ("@opencode/cli-windows-x64-baseline", "2.6.1", "@opencode/cli-windows-x64-baseline",
     "CH7X7eDcpJZ3tfvF6Irizk0cQFbFiWf5J640lo2Uig/Try7CMK7T3Ws7vjqsv1qFbCdWZrFquGClaBSTUvX7Og=="),
)


def unpack(archive, root, expected):
    archive.seek(0)
    if hashlib.file_digest(archive, "sha512").digest() != base64.b64decode(expected):
        raise ValueError("unexpected package digest")
    archive.seek(0)
    root.mkdir(parents=True, exist_ok=False)
    with tarfile.open(fileobj=archive, mode="r:gz") as package:
        for member in package:
            if not member.isfile():
                continue
            parts = member.name.split("/")
            if (parts[0] != "package" or len(parts) < 2 or
                    any(x in ("", ".", "..") or "\\" in x or ":" in x for x in parts)):
                raise ValueError("unexpected archive entry")
            if not member.name.endswith((".exe", ".dll", ".json")):
                continue
            path = root.joinpath(*parts[1:])
            path.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(member) as src, path.open("xb") as dst:
                shutil.copyfileobj(src, dst)


if __name__ == "__main__":
    if sys.platform != "win32" or os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("For disposable Windows GitHub Actions runners only")
    modules = Path(os.environ["APPDATA"]) / "npm" / "node_modules"
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--codex-only", action="store_true")
    parser.add_argument("--bundle", action="store_true",
                        help="Also stage the verified x64 bundle for Windows 11 emulation")
    args = parser.parse_args()
    packages = PACKAGES[:1] if args.codex_only else PACKAGES
    for name, version, target, integrity in packages:
        file = f"{name.split('/')[-1]}-{version}.tgz"
        with TemporaryDirectory() as directory:
            archive = Path(directory) / file
            if name == "@openai/codex":
                codex.download(archive, "win32-x64", codex.PINS["platforms"]["win32-x64"]["archiveSize"])
                if args.bundle:
                    codex.prepare(codex.DEST, "win32-x64", archive=archive)
            else:
                with urlopen(f"https://registry.npmjs.org/{name}/-/{file}", timeout=90) as src, archive.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
            with archive.open("rb") as tar:
                unpack(tar, modules / target, integrity)
