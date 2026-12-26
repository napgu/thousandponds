#!/usr/bin/env python3
"""Compare all guest package pins to a signed Debian amd64 Packages index."""

import argparse
import hashlib
import json
import lzma
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
INDEX = "main/binary-amd64/Packages.xz"


def audit(release, packages, records):
    if "Codename: trixie\n" not in release or "Origin: Debian\n" not in release:
        raise ValueError("unexpected distribution")
    expected, = [line.split()[0] for line in release.splitlines()
                 if line.endswith(" " + INDEX) and len(line.split()[0]) == 64]
    if hashlib.sha256(packages).hexdigest() != expected:
        raise ValueError("the amd64 index does not match the signed release")
    missing = set(records)
    for block in lzma.decompress(packages).decode().split("\n\n"):
        name = block.partition("\n")[0].removeprefix("Package: ")
        if name not in records:
            continue
        fields = dict(re.findall(r"^(Filename|Version|Size|SHA256): (.*)$", block, re.M))
        if fields != records[name]:
            raise ValueError(f"package differs from the signed index: {name}")
        missing.remove(name)
    if missing:
        raise ValueError(f"missing from signed index: {sorted(missing)}")
    print(f"Verified {len(records)} Debian package records against {expected}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path, help="Debian trixie InRelease")
    parser.add_argument("packages", type=Path, help=INDEX)
    parser.add_argument("--keyring", default="/usr/share/keyrings/debian-archive-keyring.pgp")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        clear = Path(temp) / "Release"
        subprocess.run(["sqv", "--keyring", args.keyring, "--cleartext", args.release,
                        "--output", clear], check=True)
        audit(clear.read_text("utf-8"), args.packages.read_bytes(),
              json.loads((HERE / "debian.json").read_bytes()))


if __name__ == "__main__":
    main()
