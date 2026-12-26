"""Offline tests for the embedded image builder. No VM or real download."""
import hashlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.request

spec = importlib.util.spec_from_file_location("guest_build", Path(__file__).with_name("build.py"))
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class ImageBuilder(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.cache = Path(work.name) / "cache"
        self.output = Path(work.name) / "image"
        self.cache.mkdir()
        self.output.mkdir()
        self.data = b"test package"
        self.package = {"Filename": "pool/a/pkg_1+2.deb", "Size": str(len(self.data)),
                        "SHA256": hashlib.sha256(self.data).hexdigest()}

    def test_redirects_rejected_before_following(self):
        def redirect(source, destination):
            return build.PackageRedirect().redirect_request(
                urllib.request.Request(source), None, 302, "Found", {}, destination)

        allowed = build.MIRRORS[1] + self.package["Filename"]
        target = "https://snapshot.debian.org/file/" + "0" * 40 + "/pkg_1%2B2.deb"
        self.assertEqual(redirect(allowed, target).full_url, target)
        for other in (target.replace("https:", "http:"), target.replace("snapshot.", "snapshotx"),
                      target.replace("debian.org", "example.org"), target + "?query",
                      target.replace("pkg_", "other_"), target + "/other"):
            with self.subTest(other=other), self.assertRaises(ValueError):
                redirect(allowed, other)
        for source in (target, build.MIRRORS[0] + self.package["Filename"],
                       "https://registry.npmjs.org/test.tgz"):
            with self.subTest(source=source), self.assertRaises(ValueError):
                redirect(source, target)

    def test_offline_missing_and_corrupt_cache_never_download(self):
        with patch.object(build, "open_package", side_effect=AssertionError("network")):
            with self.assertRaises(FileNotFoundError):
                build.fetch(self.cache, self.package, True)
            with self.assertRaises(FileNotFoundError):
                build.install_codex(self.cache, self.output, True)
            path = self.cache / "pkg_1+2.deb"
            path.write_bytes(self.data)
            self.assertEqual(build.fetch(self.cache, self.package, True), self.data)
            path.write_bytes(b"!" * len(self.data))
            for offline in (True, False):
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    build.fetch(self.cache, self.package, offline)

    def test_broken_download_does_not_poison_cache(self):
        for data in (self.data[:-1], self.data + b"x", b"!" * len(self.data)):
            response = io.BytesIO(data)
            response.status = 200
            with patch.object(build, "open_package", return_value=response), self.assertRaises(ValueError):
                build.fetch(self.cache, self.package, False)
            self.assertEqual(list(self.cache.iterdir()), [])

        def truncated(url, **kwargs):
            response = io.BytesIO(b"truncated Codex package")
            response.status = 200
            response.geturl = lambda: url
            return response

        with patch.object(build, "open_package", truncated), self.assertRaisesRegex(ValueError, "size"):
            build.install_codex(self.cache, self.output, False)
        self.assertEqual(list(self.cache.iterdir()), [])
        self.assertFalse((self.output / "codex").exists())


if __name__ == "__main__":
    unittest.main()
