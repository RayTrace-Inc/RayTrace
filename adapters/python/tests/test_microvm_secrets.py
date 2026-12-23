"""Regression tests for secret-safe transport staging and default secret exclusion on export."""
from __future__ import annotations

import base64
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import E2BTransport, IncompleteEvidenceError, ModalTransport, RayTraceSandbox
from raytrace_adapters.evidence import ExecResult


class _FakeE2BFiles:
    def __init__(self) -> None:
        self.writes: list[tuple[str, bytes | str, str | None]] = []

    def write(self, path: str, data: bytes | str, user: str | None = None) -> None:
        self.writes.append((path, data, user))


class _FakeE2BCommands:
    def __init__(self) -> None:
        self.ran: list[tuple[str, str]] = []

    def run(self, cmd: str, user: str = "root", timeout: int = 60):
        self.ran.append((cmd, user))
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="", stderr="")


class _FakeE2BSandbox:
    def __init__(self) -> None:
        self.sandbox_id = "e2b-fake"
        self.files = _FakeE2BFiles()
        self.commands = _FakeE2BCommands()


class _FakeModalStdin:
    def __init__(self) -> None:
        self.buf = bytearray()
        self.eof = False
        self.drained = False

    def write(self, data: bytes) -> None:
        self.buf.extend(data)

    def write_eof(self) -> None:
        self.eof = True

    def drain(self) -> None:
        self.drained = True


class _FakeModalStream:
    def __init__(self, text: str = "") -> None:
        self._text = text

    def read(self) -> str:
        return self._text


class _FakeModalExecProc:
    def __init__(self) -> None:
        self.stdin = _FakeModalStdin()
        self.stdout = _FakeModalStream("")
        self.stderr = _FakeModalStream("")
        self.returncode = 0

    def wait(self) -> None:
        return None


class _FakeModalSandboxForWrite:
    def __init__(self) -> None:
        self.object_id = "modal-fake"
        self.calls: list[tuple[tuple, dict]] = []
        self.procs: list[_FakeModalExecProc] = []

    def exec(self, *args, **kwargs):
        proc = _FakeModalExecProc()
        self.calls.append((args, kwargs))
        self.procs.append(proc)
        return proc


class _ExportTransport:
    provider = "fake"
    sandbox_id = "sb-sec"

    def __init__(self, export_stdout: str = 'EXPORT_STATUS: {"complete":true}') -> None:
        self.commands: list[str] = []
        self.read_paths: list[str] = []
        self.export_stdout = export_stdout

    def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
        self.commands.append(cmd)
        out = self.export_stdout if "exportSandboxEvidence" in cmd else "ok"
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=out, stderr="")

    def write_bytes(self, path: str, data: bytes) -> None:
        pass

    def read_bytes(self, path: str) -> bytes:
        self.read_paths.append(path)
        return b"SQLite format 3\x00"


class TestMicroVMSecretHandling(unittest.TestCase):
    def test_e2b_write_bytes_never_embeds_secret_or_base64_in_argv(self) -> None:
        sbx = _FakeE2BSandbox()
        tr = E2BTransport(sbx)
        secret = b"DISPOSABLE_E2B_SECRET_MARKER_9876543210\n"
        b64 = base64.b64encode(secret).decode("ascii")
        tr.write_bytes("/home/agent/.raytace/sandbox-token", secret)

        for cmd, _ in sbx.commands.ran:
            self.assertNotIn(secret.decode("ascii").strip(), cmd)
            self.assertNotIn(b64, cmd)
        self.assertEqual(len(sbx.files.writes), 1)
        path, data, user = sbx.files.writes[0]
        self.assertEqual(path, "/home/agent/.raytace/sandbox-token")
        self.assertEqual(data, secret)
        self.assertEqual(user, "root")

    def test_modal_write_bytes_streams_via_stdin_without_argv_leak(self) -> None:
        sbx = _FakeModalSandboxForWrite()
        tr = ModalTransport(sbx)
        secret = b"DISPOSABLE_MODAL_SECRET_MARKER_1234567890\n"
        b64 = base64.b64encode(secret).decode("ascii")
        tr.write_bytes("/home/agent/.raytace/sandbox-token", secret)

        for args, _ in sbx.calls:
            joined = " ".join(str(a) for a in args)
            self.assertNotIn(secret.decode("ascii").strip(), joined)
            self.assertNotIn(b64, joined)
        self.assertTrue(any(bytes(p.stdin.buf) == secret and p.stdin.eof and p.stdin.drained for p in sbx.procs))

    def test_pull_evidence_db_omits_secrets_by_default_and_cleans_temp_exports(self) -> None:
        tr = _ExportTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            files = sb.pull_evidence_db(tmp, settle_seconds=0)
            self.assertEqual(set(files.keys()), {"evidence_db", "runtime_db"})
            self.assertNotIn("/var/lib/raytace/data/api-token", tr.read_paths)
            self.assertNotIn("/var/lib/raytace/data/sandboxes.json", tr.read_paths)
            self.assertFalse((Path(tmp) / "api-token").exists())
            self.assertFalse((Path(tmp) / "sandboxes.json").exists())
            self.assertTrue(
                any("rm -f" in c and "/tmp/raytrace-export-evidence.db" in c for c in tr.commands),
                "pull_evidence_db must unlink temporary /tmp/raytrace-export-*.db files after download",
            )

    def test_pull_evidence_db_include_secrets_opt_in_and_cleanup_on_incomplete(self) -> None:
        tr = _ExportTransport('EXPORT_STATUS: {"complete":false,"incomplete_reasons":["bridge_unavailable"]}')
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(IncompleteEvidenceError) as caught:
                sb.pull_evidence_db(tmp, settle_seconds=0, include_secrets=True)
            self.assertIn("api_token", caught.exception.files)
            self.assertIn("sandboxes_json", caught.exception.files)
            self.assertTrue(
                any("rm -f" in c and "/tmp/raytrace-export-evidence.db" in c for c in tr.commands),
                "temporary export files must be cleaned even when IncompleteEvidenceError is raised",
            )

    def test_pull_evidence_db_rejects_stale_secret_dir_and_enforces_0600_under_umask_022(self) -> None:
        import os

        old_umask = os.umask(0o022)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                tr1 = _ExportTransport()
                sb = RayTraceSandbox(tr1)
                sb._bootstrapped = True
                sb._dashboard_enabled = True
                files = sb.pull_evidence_db(tmp, settle_seconds=0, include_secrets=True)
                for key in ("evidence_db", "runtime_db", "sandboxes_json", "api_token"):
                    mode = files[key].stat().st_mode & 0o777
                    self.assertEqual(mode, 0o600, f"{key} must be created 0600 under umask 022, got {oct(mode)}")

                # Second default export to same directory must fail before any remote work
                tr2 = _ExportTransport()
                sb2 = RayTraceSandbox(tr2)
                sb2._bootstrapped = True
                sb2._dashboard_enabled = True
                with self.assertRaisesRegex(ValueError, "stale credential"):
                    sb2.pull_evidence_db(tmp, settle_seconds=0, include_secrets=False)
                self.assertEqual(tr2.commands, [], "stale secret check must reject before running remote merge")
        finally:
            os.umask(old_umask)

    def test_pull_evidence_db_cleans_scoped_temp_files_on_malformed_status_and_passes_agent_homes(self) -> None:
        tr = _ExportTransport("EXPORT_STATUS: {not-json")
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._dashboard_enabled = True
        sb._prepared_agent_homes.update({"/home/agent/a", "/home/agent/b"})
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(RuntimeError, "Malformed EXPORT_STATUS"):
                sb.pull_evidence_db(tmp, settle_seconds=0)
            rm_cmds = [c for c in tr.commands if c.startswith("rm -f ") and "/tmp/raytrace-export-evidence.db." in c]
            self.assertEqual(len(rm_cmds), 1, f"cleanup must run on malformed status, got {tr.commands}")
            merge_cmd = next(c for c in tr.commands if "exportSandboxEvidence" in c)
            self.assertIn("agentHomes:", merge_cmd)
            self.assertIn("/home/agent/a", merge_cmd)
            self.assertIn("/home/agent/b", merge_cmd)

    def test_write_private_file_skips_fchmod_when_unavailable(self) -> None:
        import os

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "artifact.bin"
            # Simulate a non-POSIX platform (e.g., Windows) where os.fchmod is absent.
            had_fchmod = hasattr(os, "fchmod")
            orig_fchmod = getattr(os, "fchmod", None)
            if had_fchmod:
                delattr(os, "fchmod")
            try:
                RayTraceSandbox._write_private_file(target, b"hello")
            finally:
                if had_fchmod:
                    setattr(os, "fchmod", orig_fchmod)
            self.assertEqual(target.read_bytes(), b"hello")


if __name__ == "__main__":
    unittest.main()
