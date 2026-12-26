"""Check a manual preview download offline using a trusted checkout, Python and Node."""
import argparse
import hashlib
import importlib.util
from pathlib import Path
import re
import subprocess

spec = importlib.util.spec_from_file_location("sign", Path(__file__).with_name("preview_sign.py"))
sign = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sign)
common, release, require = sign.common, sign.release, sign.require


def verify(folder, platform, version, *, desktop=False):
    # The trusted checkout supplies the expected release notes, format and public pins.
    notes = release.read_notes(version, "preview")
    keys = common.keys()
    label = platform if desktop else "local-" + platform
    name = next(filename for target, _, _, filename, _ in sign.assets(version) if target == label)
    sizes = sign.limits(version)
    for item in ("SHA256SUMS", "SHA256SUMS.sig", "SOURCE.json", name, name + ".sig"):
        path = folder / item
        require(not path.is_symlink() and path.is_file() and path.stat().st_nlink == 1
                and 0 < path.stat().st_size <= sizes[item], "Missing or invalid download")
    for item in ("SHA256SUMS", name):
        signature = release.read_file(folder / (item + ".sig"), 4096).decode("ascii").strip()
        release.verify_detached(folder / item, version, keys["preview"], signature)

    # Never treat a path taken from a checksum list as an input filename.
    sums = release.read_file(folder / "SHA256SUMS", 4096).decode("ascii").splitlines()
    expected = sorted(sizes.keys() - {"SHA256SUMS", "SHA256SUMS.sig"})
    require(len(sums) == len(expected), "Incomplete checksum list")
    for item, line in zip(expected, sums):
        require(re.fullmatch(r"[0-9a-f]{64}  " + re.escape(item), line), "Unexpected checksum entry")
        if item in ("SOURCE.json", name, name + ".sig"):
            require(line[:64] == sign.sha(folder / item), "Download checksum mismatch")

    receipts = common.strict_json(release.read_file(folder / "SOURCE.json", 4096))
    require(isinstance(receipts, dict) and list(receipts) == list(common.PACKAGES), "Unexpected source record")
    record = receipts[label]
    source = record["source"]
    require(re.fullmatch("[0-9a-f]{40}", source) and record == {
        "source": source, "version": version, "channel": "preview", "platform": label,
        "notes_sha256": hashlib.sha256(notes.encode()).hexdigest(),
        "keys_sha256": hashlib.sha256(release.encode(keys)).hexdigest(),
        "sha256": sign.sha(folder / name), "size": (folder / name).stat().st_size,
    } and all(r["source"] == source and r["version"] == version for r in receipts.values()),
            "Source, package or version mismatch")
    return source


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--platform", choices=("windows", "linux"), required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--desktop", action="store_true",
                        help="Check the NSIS installer or AppImage instead of the local executor archive")
    args = parser.parse_args()
    try:
        source = verify(args.directory, args.platform, args.version, desktop=args.desktop)
    except (OSError, TypeError, ValueError, KeyError, subprocess.SubprocessError):
        parser.error("Verification failed. Check Node, the trusted checkout and all five downloads.")
    kind = "desktop " if args.desktop else ""
    print(f"Verified {kind}{args.platform} {args.version} from {source}")
