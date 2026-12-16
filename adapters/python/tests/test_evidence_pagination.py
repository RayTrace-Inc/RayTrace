"""Behavioral tests verifying RayTraceSandbox dashboard export delegates to microvm-export.mjs."""
import subprocess
import tempfile
import unittest
from pathlib import Path

from raytrace_adapters.evidence import ExecResult
from raytrace_adapters import IncompleteEvidenceError, RayTraceSandbox


class CaptureTransport:
    provider = "fake"
    sandbox_id = "sb-export"

    def __init__(self):
        self.commands = []
        self.stdout = 'EXPORT_STATUS: {"complete":true}'

    def run_host(self, cmd, *, as_root=False, timeout=60):
        self.commands.append(cmd)
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=self.stdout, stderr="")

    def write_bytes(self, path, data):
        pass

    def read_bytes(self, path):
        return b"SQLite format 3\x00"


class TestMicroVMEvidencePagination(unittest.TestCase):
    def test_export_dashboard_invokes_production_microvm_export_module(self):
        tr = CaptureTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(tmp, settle_seconds=0)
        merge_cmds = [c for c in tr.commands if "exportSandboxEvidence" in c]
        self.assertEqual(len(merge_cmds), 1)
        self.assertIn("microvm-export.mjs", merge_cmds[0])
        self.assertIn("EXPORT_STATUS:", merge_cmds[0])

        self.assertEqual(sb.last_export_status, {"complete": True})

    def test_failed_node_command_cannot_be_masked_by_successful_backup(self):
        tr = CaptureTransport()
        sb = RayTraceSandbox(tr)
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(tmp, settle_seconds=0)
            # Run the generated shell control flow with harmless stubs for both programs.
            script = tr.commands[0].replace("/usr/local/bin/node", "fail_merge", 1)
            script = script.replace("python3 -", "successful_backup -", 1)
            result = subprocess.run(["bash", "-c", "fail_merge() { return 23; }\n"
                                     "successful_backup() { return 0; }\n" + script], cwd=tmp)
            self.assertEqual(result.returncode, 23)

    def test_partial_evidence_is_available_but_not_reported_as_success(self):
        tr = CaptureTransport()
        sb = RayTraceSandbox(tr)
        sb._dashboard_enabled = True
        tr.stdout = 'EXPORT_STATUS: {"complete":false,"incomplete_reasons":["facts_cursor_stalled"]}'
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(IncompleteEvidenceError) as caught:
                sb.pull_evidence_db(tmp, settle_seconds=0)
            self.assertEqual(caught.exception.status["incomplete_reasons"], ["facts_cursor_stalled"])
            self.assertTrue(caught.exception.files["evidence_db"].is_file())
            for tr.stdout in ("", "EXPORT_STATUS: invalid", 'EXPORT_STATUS: {"complete":"false"}'):
                with self.assertRaisesRegex(RuntimeError, "EXPORT_STATUS"):
                    sb.pull_evidence_db(tmp, settle_seconds=0)
                self.assertIsNone(sb.last_export_status)

    def test_production_microvm_export_node_suite_passes(self):
        repo_root = Path(__file__).resolve().parents[3]
        test_file = repo_root / "proxy" / "microvm-export.test.mjs"
        res = subprocess.run(
            ["node", "--disable-warning=ExperimentalWarning", "--test", str(test_file)],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(res.returncode, 0, f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")


if __name__ == "__main__":
    unittest.main()
