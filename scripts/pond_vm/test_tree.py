"""Guest project checks using only an ephemeral filesystem, with no host privileges."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("guest_agent", Path(__file__).with_name("agent.py"))
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


def item(path="src/data.py", content=""):
    return {"path": path, "content": content}


class Validation(unittest.TestCase):
    def test_forbidden_components(self):
        for name in ("", ".", "..", ".hidden", "\\", "/app", "a:b", "x.", "x ", " x", "LPT0", "AUX.txt",
                     "ConIn$", "com¹.log", "a\x00b", "a\u009fb", "a\u202eb", "a／b", "．．",
                     "C：drive", "＞", "node_MODULES", "__pycache__", "塘" * 86):
            with self.subTest(name=name), self.assertRaises(ValueError):
                agent.component(name, True)
        for path in ("", "a//b", "/test", "dir/../test", "a\\b", "dir/", "venv/t",
                     "a/" * 16 + "b", "x" * 255 + "/" + "x" * 255 + "/y"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                agent.checked_tree([item(path)])

    def test_reject_duplicate_and_ambiguous_names(self):
        for a, b in (("a", "a"), ("a", "a/b"), ("a/b", "a"), ("A/a", "a/b"),
                     ("f/Ａ", "f/a"), ("f/é", "f/e\u0301")):
            with self.subTest(a=a, b=b), self.assertRaises(ValueError):
                agent.checked_tree([item(a), item(b)])

    def test_text_and_byte_limits(self):
        agent.checked_tree([item("a/" * 15 + "b", "\r\n\t")])
        agent.checked_tree([item(str(x)) for x in range(128)])
        full = [item(str(x), "a" * 65536) for x in range(8)]
        agent.checked_tree(full)
        for files in ([], full + [item("x", "a")], [item(str(x)) for x in range(129)],
                      [item(content="潭" * 21846)], [item(content="x\x80")], [item(content="\x00")]):
            with self.assertRaises(ValueError):
                agent.checked_tree(files)

    def test_reject_busy_guest(self):
        with self.assertRaisesRegex(ValueError, "任务和终端"):
            agent.dispatch({"op": "import_tree"}, {"busy": object()})


@unittest.skipUnless(sys.platform == "linux" and sys.version_info >= (3, 11)
                     and os.getuid() == os.getgid() == 1000, "requires guest-equivalent UID/GID")
class Filesystem(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(setattr, agent, "ROOT", agent.ROOT)
        self.root = agent.ROOT = Path(temp.name)
        self.folder = self.root / "demo"

    def transfer(self, files=None):
        if files is None:
            return agent.tree_worker({"op": "export_tree", "path": self.folder.name})
        return agent.tree_worker({"op": "import_tree", "path": self.folder.name, "files": files})

    def test_no_replace_and_ignore_generated_files(self):
        files = [item("a.py", "x = '测试'\n"), item("lib/b.py")]
        self.transfer(files)
        for folder in (".git", "__pycache__", "dist"):
            (self.folder / folder).mkdir()
            (self.folder / folder / "secret").write_bytes(b"\xff")
        with self.assertRaises(FileExistsError):
            self.transfer([item()])
        self.assertEqual(self.transfer(), files)
        self.assertEqual(list(self.root.iterdir()), [self.folder])

    def test_links_and_fifo(self):
        self.folder.mkdir()
        sentinel = self.root / "sentinel"
        sentinel.write_bytes(b"untouched")
        link = self.folder / "file"
        for create in (lambda: link.symlink_to(sentinel), lambda: link.symlink_to(self.root),
                       lambda: link.hardlink_to(sentinel), lambda: os.mkfifo(link)):
            create()
            with self.assertRaises(ValueError):
                self.transfer()
            link.unlink()
        self.folder.rmdir()
        self.folder.symlink_to(self.root)
        with self.assertRaises(OSError):
            self.transfer()
        with self.assertRaises(FileExistsError):
            self.transfer([item()])
        self.assertEqual(sentinel.read_bytes(), b"untouched")


if __name__ == "__main__":
    unittest.main()
