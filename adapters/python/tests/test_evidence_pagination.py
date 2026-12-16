"""Behavioral tests verifying RayTraceSandbox dashboard export delegates to microvm-export.mjs."""
import subprocess
import unittest
from pathlib import Path

from raytrace_adapters.evidence import ExecResult
from raytrace_adapters.microvm import RayTraceSandbox


class CaptureTransport:
    provider = "fake"
    sandbox_id = "sb-export"

    def __init__(self):
        self.commands = []

    def run_host(self, cmd, *, as_root=False, timeout=60):
        self.commands.append(cmd)
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok", stderr="")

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
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(tmp, settle_seconds=0)
        merge_cmds = [c for c in tr.commands if "exportSandboxEvidence" in c]
        self.assertEqual(len(merge_cmds), 1)
        self.assertIn("microvm-export.mjs", merge_cmds[0])
        self.assertIn("EXPORT_STATUS:", merge_cmds[0])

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
