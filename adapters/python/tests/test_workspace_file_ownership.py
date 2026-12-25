"""Ownership of files seeded by write_workspace_file."""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters.microvm import RayTraceSandbox
from raytrace_adapters.transport import HostCommandResult


class LocalTransport:
    """Runs host commands locally, chowning to the current user instead of 1000."""

    provider = "local"
    sandbox_id = "local"

    def __init__(self):
        self.commands = []
        self.writes = []

    def run_host(self, command, *, as_root=True, timeout=180):
        self.commands.append(command)
        if command.endswith(" 1000 1000"):
            command = command[: -len("1000 1000")] + f"{os.getuid()} {os.getgid()}"
        res = subprocess.run(["bash", "-c", command], capture_output=True, text=True, timeout=timeout)
        return HostCommandResult(res.returncode, res.stdout, res.stderr)

    def write_bytes(self, path, data):
        self.writes.append(path)
        Path(path).write_bytes(data)


@unittest.skipIf(os.name == "nt", "runs the Linux ownership script locally")
class WorkspaceFileOwnershipTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))
        self.workspace = self.root / "workspace"
        self.outside = self.root / "outside"
        self.workspace.mkdir()
        self.outside.mkdir()
        self.transport = LocalTransport()
        self.rt = RayTraceSandbox(self.transport, workspace=str(self.workspace))
        self.rt._bootstrapped = True

    def test_chowns_only_the_seeded_file(self):
        self.rt.write_workspace_file("pkg/calc.py", "x = 1\n")
        chowns = [c for c in self.transport.commands if c.endswith(" 1000 1000")]
        self.assertEqual(len(chowns), 1)
        self.assertIn(f"{self.workspace}/pkg/calc.py 1000 1000", chowns[0])

    def test_reseed_replaces_read_only_inode_and_cleans_staging(self):
        self.rt.write_workspace_file("calc.py", "first")
        target = self.workspace / "calc.py"
        target.chmod(0o444)
        with target.open() as old:
            self.rt.write_workspace_file("calc.py", "second")
            self.assertEqual(old.read(), "first")
        self.assertEqual(target.read_text(), "second")
        self.assertEqual(target.stat().st_mode & 0o777, 0o644)
        self.assertTrue(all(not Path(path).exists() for path in self.transport.writes))

    def test_seeded_file_is_mode_644(self):
        target = self.workspace / "calc.py"
        target.touch()
        target.chmod(0o600)
        self.rt.write_workspace_file("calc.py", "x = 1\n")
        self.assertEqual(target.stat().st_mode & 0o777, 0o644)

    def test_rejects_paths_outside_workspace_before_writing(self):
        for bad in ("../x", "a/../../x", "..", "", "."):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.rt.write_workspace_file(bad, "x")
        self.assertEqual(self.transport.writes, [])

    def test_refuses_symlinked_file(self):
        (self.outside / "token").write_text("t")
        (self.workspace / "link").symlink_to(self.outside / "token")
        with self.assertRaisesRegex(RuntimeError, "ownership"):
            self.rt.write_workspace_file("link", "x")
        self.assertEqual((self.outside / "token").read_text(), "t")

    def test_refuses_symlinked_parent(self):
        (self.workspace / "dir").symlink_to(self.outside)
        with self.assertRaisesRegex(RuntimeError, "ownership"):
            self.rt.write_workspace_file("dir/file", "x")
        self.assertFalse((self.outside / "file").exists())

    def test_refuses_symlinked_workspace(self):
        self.workspace.rmdir()
        self.workspace.symlink_to(self.outside)
        with self.assertRaisesRegex(RuntimeError, "ownership"):
            self.rt.write_workspace_file("file", "x")

    def test_refuses_hard_linked_file(self):
        (self.outside / "token").write_text("t")
        os.link(self.outside / "token", self.workspace / "hard")
        with self.assertRaisesRegex(RuntimeError, "single link"):
            self.rt.write_workspace_file("hard", "x")


if __name__ == "__main__":
    unittest.main()
