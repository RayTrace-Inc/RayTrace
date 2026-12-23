"""Behavioral tests verifying RayTraceSandbox dashboard export delegates to microvm-export.mjs."""
import json
import sqlite3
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
        self.timeouts = []
        self.stdout = 'EXPORT_STATUS: {"complete":true}'

    def run_host(self, cmd, *, as_root=False, timeout=60):
        self.commands.append(cmd)
        self.timeouts.append(timeout)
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

    def test_production_export_bounds_node_suite_passes(self):
        repo_root = Path(__file__).resolve().parents[3]
        res = subprocess.run(
            ["node", "--disable-warning=ExperimentalWarning", "--test", str(repo_root / "proxy" / "microvm-export-bounds.test.mjs")],
            cwd=str(repo_root), capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(res.returncode, 0, f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")


def _status(**changes):
    source = {"state": "complete", "complete": True, "reason": None}
    return {
        "coverage_version": 3, "complete": True, "incomplete_reasons": [],
        "sources": {
            "process_events": {**source, "boundary": {"basis": "latest_at_start", "id": 60}},
            "filesystem_facts": {**source, "boundary": {"basis": "end_of_list", "id": 25}},
        },
        **changes,
    }


class TestExportLimitsAndRuntimeCopy(unittest.TestCase):
    def pull(self, status, copy=None, **options):
        tr = CaptureTransport()
        tr.stdout = f"EXPORT_STATUS: {json.dumps(status)}"
        if copy is not None:
            tr.stdout += f"\nCOPY_STATUS: {copy if isinstance(copy, str) else json.dumps(copy)}"
        sb = RayTraceSandbox(tr)
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            try:
                files = sb.pull_evidence_db(tmp, settle_seconds=0, **options)
            except IncompleteEvidenceError as error:
                self.assertTrue(all(path.is_file() for path in error.files.values()))
                self.assertIs(error.status, sb.last_export_status)
                files = error.files
        self.assertEqual(sorted(files), ["evidence_db", "runtime_db"])
        return tr, sb.last_export_status

    def test_a_copy_that_reaches_both_boundaries_is_complete(self):
        _, status = self.pull(_status(), {"events_max_id": 61, "facts_max_id": 25})
        self.assertTrue(status["complete"])
        self.assertEqual(status["runtime_db_copy"], {"events_max_id": 61, "facts_max_id": 25})

    def test_a_copy_below_a_boundary_is_incomplete(self):
        for copy in ({"events_max_id": 59, "facts_max_id": 25}, {"events_max_id": 60, "facts_max_id": 24}):
            _, status = self.pull(_status(), copy)
            self.assertFalse(status["complete"])
            self.assertEqual(status["incomplete_reasons"], ["runtime_db_behind_boundary"])

    def test_every_problem_with_the_copy_is_reported_once(self):
        for copy, reasons in (
            ({"events_max_id": 59, "facts_max_id": None}, ["runtime_db_behind_boundary", "runtime_db_copy_unverified"]),
            ({"events_max_id": None, "facts_max_id": 24}, ["runtime_db_copy_unverified", "runtime_db_behind_boundary"]),
            ({"events_max_id": 1, "facts_max_id": 1}, ["runtime_db_behind_boundary"]),
        ):
            _, status = self.pull(_status(), copy)
            self.assertEqual(status["incomplete_reasons"], reasons)

    def test_a_boolean_is_not_an_id(self):
        status = _status()
        for source in status["sources"].values():
            source["boundary"]["id"] = 1
        _, seen = self.pull(status, {"events_max_id": True, "facts_max_id": True})
        self.assertEqual(seen["incomplete_reasons"], ["runtime_db_copy_unverified"])
        status = _status()
        status["sources"]["process_events"]["boundary"]["id"] = True
        _, seen = self.pull(status, {"events_max_id": 60, "facts_max_id": 25})
        self.assertEqual(seen["incomplete_reasons"], ["runtime_db_copy_unverified"])

    def test_nothing_is_written_until_both_databases_are_read(self):
        tr = CaptureTransport()
        read = tr.read_bytes
        def fail_second(path):
            if "runtime.db" in path:
                raise RuntimeError("connection lost")
            return read(path)
        tr.read_bytes = fail_second
        sb = RayTraceSandbox(tr)
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            earlier = Path(tmp) / "evidence.db"
            earlier.write_bytes(b"from an earlier export")
            with self.assertRaisesRegex(RuntimeError, "connection lost"):
                sb.pull_evidence_db(tmp, settle_seconds=0)
            self.assertEqual(earlier.read_bytes(), b"from an earlier export")
            self.assertEqual([path.name for path in Path(tmp).iterdir()], ["evidence.db"])

    def test_a_copy_that_cannot_be_checked_is_incomplete(self):
        for copy in (None, "not json", "[]", {"events_max_id": 60}, {"events_max_id": None, "facts_max_id": 25}):
            _, status = self.pull(_status(), copy)
            self.assertFalse(status["complete"], copy)
            self.assertEqual(status["incomplete_reasons"], ["runtime_db_copy_unverified"], copy)

    def test_an_already_incomplete_source_keeps_its_own_reason(self):
        status = _status(complete=False, incomplete_reasons=["facts_source_missing"])
        status["sources"]["filesystem_facts"] = {
            "state": "unknown", "complete": False, "reason": "facts_source_missing",
            "boundary": {"basis": "end_of_list", "id": None}}
        _, seen = self.pull(status, {"events_max_id": 60, "facts_max_id": None})
        self.assertEqual(seen["incomplete_reasons"], ["facts_source_missing"])

    def test_an_older_exporter_in_the_vm_is_left_as_it_reported(self):
        old = {"coverage_version": 2, "complete": True, "incomplete_reasons": []}
        _, status = self.pull(old, {"events_max_id": 1, "facts_max_id": None})
        self.assertEqual(status, old)

    def test_the_transport_waits_longer_than_everything_inside_it(self):
        copy = {"events_max_id": 60, "facts_max_id": 25}
        tr, _ = self.pull(_status(), copy)
        self.assertEqual(tr.timeouts[0], 165)
        self.assertIn("sourceTimeoutMs: 60000,", tr.commands[0])
        tr, _ = self.pull(_status(), copy, collect_timeout_seconds=5)
        self.assertEqual(tr.timeouts[0], 120, "never below two minutes")
        tr, _ = self.pull(_status(), copy, collect_timeout_seconds=60.5, finalize_wait_ms=30_000)
        self.assertEqual(tr.timeouts[0], 191)
        self.assertIn("sourceTimeoutMs: 60500,", tr.commands[0])

    def test_a_limit_that_is_no_limit_is_refused_before_anything_runs(self):
        for seconds in (0, -1, float("inf"), float("nan")):
            tr = CaptureTransport()
            sb = RayTraceSandbox(tr)
            sb._dashboard_enabled = True
            with tempfile.TemporaryDirectory() as tmp, self.assertRaisesRegex(ValueError, "collect_timeout_seconds"):
                sb.pull_evidence_db(tmp, settle_seconds=0, collect_timeout_seconds=seconds)
            self.assertEqual(tr.commands, [])

    def test_the_generated_copy_step_reports_this_containers_last_ids(self):
        tr = CaptureTransport()
        sb = RayTraceSandbox(tr)
        sb._dashboard_enabled = True
        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(f"{tmp}/out", settle_seconds=0)
            script = tr.commands[0].split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
            script = script.replace("/var/lib/raytace/data/", f"{tmp}/").replace("/var/lib/raytace/", f"{tmp}/").replace("/tmp/raytrace-export-", f"{tmp}/copy-")
            sqlite3.connect(f"{tmp}/evidence.db").close()
            db = sqlite3.connect(f"{tmp}/runtime.db")
            db.execute("CREATE TABLE runtime_events(id INTEGER PRIMARY KEY, container_id TEXT)")
            db.executemany("INSERT INTO runtime_events(container_id) VALUES(?)", [(sb.container_id,), (sb.container_id,), ("other",)])
            db.commit()

            def copied():
                res = subprocess.run(["python3", "-c", script], capture_output=True, text=True, timeout=30)
                self.assertEqual(res.returncode, 0, res.stderr)
                return json.loads(res.stdout.split("COPY_STATUS:", 1)[1])

            self.assertEqual(copied(), {"events_max_id": 2, "facts_max_id": None}, "no facts table: cannot say")
            db.execute("CREATE TABLE facts(id INTEGER PRIMARY KEY, container_id TEXT)")
            db.commit()
            self.assertEqual(copied(), {"events_max_id": 2, "facts_max_id": 0})
            db.close()


if __name__ == "__main__":
    unittest.main()
