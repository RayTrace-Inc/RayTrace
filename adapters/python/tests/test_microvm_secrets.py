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


if __name__ == "__main__":
    unittest.main()
