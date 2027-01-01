"""Regression tests for cold-start serialization, HOME validation, PATH dedupe, and Claude effort."""
from __future__ import annotations

import json
import shlex
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import IncompleteEvidenceError, RayTraceSandbox
from raytrace_adapters.evidence import ExecResult


class _EnvTransport:
    provider = "fake"
    sandbox_id = "sb-env"

    def __init__(self) -> None:
        self.commands: list[str] = []
        self.events: list[tuple[str, str]] = []
        self.written: dict[str, bytes] = {}

    def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
        self.commands.append(cmd)
        self.events.append(("run_host", cmd))
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="2.1.322 (Claude Code)\n", stderr="")

    def write_bytes(self, path: str, data: bytes) -> None:
        self.written[path] = data
        self.events.append(("write_bytes", path))

    def read_bytes(self, path: str) -> bytes:
        return self.written.get(path, b"")


class TestMicroVMStartupAndEnv(unittest.TestCase):
    def test_cold_upload_stages_repo_before_collector_starts(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrap_runtime = lambda: tr.events.append(("bootstrap", ""))  # type: ignore[method-assign]
        sb._start_collector = lambda: tr.events.append(("collector", ""))  # type: ignore[method-assign]
        sb._start_container = lambda: tr.events.append(("container", ""))  # type: ignore[method-assign]
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "calculator.py").write_text("x = 1\n")
            sb.upload_repo(root)

        stages = [kind if kind != "run_host" or "tar -xzf" not in detail else "extract"
                  for kind, detail in tr.events]
        self.assertLess(stages.index("bootstrap"), stages.index("extract"))
        self.assertLess(stages.index("extract"), stages.index("collector"))
        self.assertLess(stages.index("collector"), stages.index("container"))
        self.assertEqual(stages.count("bootstrap"), 1)
        self.assertTrue(sb._bootstrapped)

    def test_builtin_exec_forwards_command_as_one_argument(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        command = """printf '%s' '$HOME'; false"""
        sb.exec(command, call_id="builtin")
        argv = shlex.split(tr.commands[-1])
        self.assertEqual(argv[-7:], ["/bin/sh", "-c", 'exec "$@"', "sh", "/bin/sh", "-c", command])
        self.assertIn("RAYTRACE_CALL_ID=builtin", argv)

    def test_concurrent_cold_start_runs_each_bootstrap_stage_exactly_once(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        counts = {"bootstrap": 0, "collector": 0, "container": 0}
        entered = threading.Event()
        release = threading.Event()

        def fake_bootstrap() -> None:
            counts["bootstrap"] += 1
            entered.set()
            release.wait(timeout=5.0)

        def fake_collector() -> None:
            counts["collector"] += 1

        def fake_container() -> None:
            counts["container"] += 1

        sb._bootstrap_runtime = fake_bootstrap  # type: ignore[method-assign]
        sb._start_collector = fake_collector  # type: ignore[method-assign]
        sb._start_container = fake_container  # type: ignore[method-assign]

        t1 = threading.Thread(target=sb.start)
        t2 = threading.Thread(target=sb.start)
        t1.start()
        self.assertTrue(entered.wait(timeout=2.0))
        t2.start()
        release.set()
        t1.join(timeout=5.0)
        t2.join(timeout=5.0)

        self.assertEqual(counts, {"bootstrap": 1, "collector": 1, "container": 1})
        self.assertTrue(sb._bootstrapped)

    def test_failed_start_does_not_mark_bootstrapped_and_allows_retry(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        attempts = {"n": 0}

        def flaky_bootstrap() -> None:
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise RuntimeError("transient bootstrap failure")

        sb._bootstrap_runtime = flaky_bootstrap  # type: ignore[method-assign]
        sb._start_collector = lambda: None  # type: ignore[method-assign]
        sb._start_container = lambda: None  # type: ignore[method-assign]

        with self.assertRaisesRegex(RuntimeError, "transient bootstrap failure"):
            sb.start()
        self.assertFalse(sb._bootstrapped)

        sb.start()
        self.assertTrue(sb._bootstrapped)
        self.assertEqual(attempts["n"], 2)

    def test_partial_start_failure_rolls_back_collector_and_reconciles_on_retry(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        state = {"active_collectors": 0, "active_containers": 0, "container_attempts": 0, "cleanups": 0}

        def fake_bootstrap() -> None:
            return None

        def fake_collector() -> None:
            state["active_collectors"] += 1

        def flaky_container() -> None:
            state["container_attempts"] += 1
            if state["container_attempts"] == 1:
                raise RuntimeError("runsc create failed")
            state["active_containers"] += 1

        orig_cleanup = sb._cleanup_partial_start

        def tracked_cleanup() -> None:
            state["cleanups"] += 1
            state["active_collectors"] = max(0, state["active_collectors"] - 1)
            orig_cleanup()

        sb._bootstrap_runtime = fake_bootstrap  # type: ignore[method-assign]
        sb._start_collector = fake_collector  # type: ignore[method-assign]
        sb._start_container = flaky_container  # type: ignore[method-assign]
        sb._cleanup_partial_start = tracked_cleanup  # type: ignore[method-assign]

        # 1-3: Collector starts, container fails, rollback cleans partial collector & container
        with self.assertRaisesRegex(RuntimeError, "runsc create failed"):
            sb.start()
        self.assertFalse(sb._bootstrapped)
        self.assertEqual(state["cleanups"], 1)
        self.assertEqual(state["active_collectors"], 0)
        self.assertTrue(any("runsc" in c and "delete -force" in c and "collector.pid" in c for c in tr.commands))

        # 4-5: Next start succeeds with exactly 1 active collector and 1 active container
        sb.start()
        self.assertTrue(sb._bootstrapped)
        self.assertEqual(state["active_collectors"], 1)
        self.assertEqual(state["active_containers"], 1)

    def test_prepare_agent_home_validates_root_and_creates_dir_before_writing_token(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb.enable_dashboard_capture()

        for bad_home in ("/", "/tmp/agent-a", "/etc/agent", "/home/agent/../root", "relative/home"):
            with self.subTest(bad_home=bad_home):
                with self.assertRaises(ValueError):
                    sb.prepare_agent_home(bad_home)

        tr.events.clear()
        sb.prepare_agent_home("/home/agent/a", verify_in_guest=True)
        write_idx = next(i for i, (kind, val) in enumerate(tr.events) if kind == "write_bytes" and val == "/home/agent/a/.raytace/sandbox-token")
        prep_idx = next(i for i, (kind, val) in enumerate(tr.events) if kind == "run_host" and "install -d -m 700" in val)
        guest_idx = next(i for i, (kind, val) in enumerate(tr.events) if kind == "run_host" and "/usr/local/bin/runsc" in val and "test -r" in val)
        self.assertLess(prep_idx, write_idx, "protected .raytace directory must be created before write_bytes")
        self.assertGreater(guest_idx, write_idx, "guest UID 1000 readability check must run after staging")

    def test_exec_deduplicates_path_and_home_and_protects_raytrace_env(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True

        custom_path = "/opt/m7-langfuse/bin:/opt/node22/bin:/usr/local/bin:/usr/bin:/bin"
        sb.exec(
            "python3 --version",
            env={
                "PATH": custom_path,
                "HOME": "/home/agent/a",
                "RAYTRACE_SESSION": "spoofed",
                "RAYTRACE_BROKER": "http://evil.local",
                "RAYTRACE_WORKSPACE": "/etc",
            },
        )
        runsc_cmd = next(c for c in tr.commands if "/usr/local/bin/runsc" in c)
        args = shlex.split(runsc_cmd)
        env_pairs = [args[i + 1] for i, a in enumerate(args) if a == "--env"]
        path_vals = [p.split("=", 1)[1] for p in env_pairs if p.startswith("PATH=")]
        home_vals = [p.split("=", 1)[1] for p in env_pairs if p.startswith("HOME=")]
        sess_vals = [p.split("=", 1)[1] for p in env_pairs if p.startswith("RAYTRACE_SESSION=")]
        broker_vals = [p.split("=", 1)[1] for p in env_pairs if p.startswith("RAYTRACE_BROKER=")]
        ws_vals = [p.split("=", 1)[1] for p in env_pairs if p.startswith("RAYTRACE_WORKSPACE=")]

        self.assertEqual(path_vals, [custom_path])
        self.assertEqual(home_vals, ["/home/agent/a"])
        self.assertEqual(sess_vals, [sb.session_id])
        self.assertEqual(broker_vals, ["http://127.0.0.1:8799"])
        self.assertEqual(ws_vals, ["/workspace"])

        with self.assertRaises(ValueError):
            sb.exec("true", env={"PATH": "   "})
        with self.assertRaises(ValueError):
            sb.exec("true", env={"HOME": ""})

    def test_run_claude_effort_flag_and_conflict_validation(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._claude_ready = True
        sb._claude_version = "2.1.322"

        sb.run_claude("check", model="claude-opus-5-5", effort="medium")
        cmd_with = next(c for c in tr.commands if "--model claude-opus-5-5" in c)
        self.assertIn("--effort medium", cmd_with)

        tr.commands.clear()
        sb.run_claude("check", model="claude-opus-5-5")
        cmd_without = next(c for c in tr.commands if "--model claude-opus-5-5" in c)
        self.assertNotIn("--effort", cmd_without)

        with self.assertRaisesRegex(ValueError, "Unsupported Claude effort"):
            sb.run_claude("check", effort="turbo")
        with self.assertRaisesRegex(ValueError, "Conflicting Claude effort"):
            sb.run_claude("check", effort="medium", env={"CLAUDE_CODE_EFFORT_LEVEL": "high"})

    def test_collector_readiness_failure_triggers_partial_start_cleanup_and_recovers(self) -> None:
        tr = _EnvTransport()
        sb = RayTraceSandbox(tr)
        state = {"active_collectors": 0, "active_containers": 0, "collector_attempts": 0, "cleanups": 0}

        def fake_bootstrap() -> None:
            return None

        def flaky_collector() -> None:
            state["collector_attempts"] += 1
            state["active_collectors"] += 1
            if state["collector_attempts"] == 1:
                raise RuntimeError("Failed to start collector.py (rc=1):\ncollector failed to open socket")

        def fake_container() -> None:
            state["active_containers"] += 1

        orig_cleanup = sb._cleanup_partial_start

        def tracked_cleanup() -> None:
            state["cleanups"] += 1
            state["active_collectors"] = max(0, state["active_collectors"] - 1)
            orig_cleanup()

        sb._bootstrap_runtime = fake_bootstrap  # type: ignore[method-assign]
        sb._start_collector = flaky_collector  # type: ignore[method-assign]
        sb._start_container = fake_container  # type: ignore[method-assign]
        sb._cleanup_partial_start = tracked_cleanup  # type: ignore[method-assign]

        with self.assertRaisesRegex(RuntimeError, "collector failed to open socket"):
            sb.start()
        self.assertFalse(sb._bootstrapped)
        self.assertEqual(state["cleanups"], 1)
        self.assertEqual(state["active_collectors"], 0)
        self.assertEqual(state["active_containers"], 0)
        self.assertTrue(any("collector.pid" in c and "events.sock" in c for c in tr.commands))

        sb.start()
        self.assertTrue(sb._bootstrapped)
        self.assertEqual(state["active_collectors"], 1)
        self.assertEqual(state["active_containers"], 1)

    def test_run_claude_records_expected_session_ids_for_pull_evidence_db(self) -> None:
        class _ExportTransport(_EnvTransport):
            def __init__(self) -> None:
                super().__init__()
                self._claude_sessions = iter(["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"])
                self.merge_cmd = ""

            def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
                self.commands.append(cmd)
                self.events.append(("run_host", cmd))
                if "exportSandboxEvidence" in cmd:
                    self.merge_cmd = cmd
                    status = {"complete": True, "incomplete_reasons": []}
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=f"EXPORT_STATUS: {json.dumps(status)}\n", stderr="")
                if "claude -p" in cmd:
                    sid = next(self._claude_sessions)
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=json.dumps({"session_id": sid, "result": "ok"}), stderr="")
                return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok\n", stderr="")

            def read_bytes(self, path: str) -> bytes:
                return b"sqlite-stub"

        tr = _ExportTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._claude_ready = True
        sb._claude_version = "2.1.322"
        sb.enable_dashboard_capture()

        sb.run_claude("first")
        sb.run_claude("second")

        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(tmp, settle_seconds=0)

        self.assertIn(
            'expectedSessionIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]',
            tr.merge_cmd,
        )
        self.assertIn("expectedSessionCount: 2", tr.merge_cmd)
        self.assertIn("requireTranscripts: true", tr.merge_cmd)
        self.assertIn("requireClosedTurns: true", tr.merge_cmd)

    def test_unresolved_claude_launch_prevents_complete_export_unless_reconciled(self) -> None:
        class _UnresolvedTransport(_EnvTransport):
            def __init__(self, usable_count: int, *, reconciled_launch_ids: list[str] | None = None, omit_reconciled_field: bool = False) -> None:
                super().__init__()
                self._usable_count = usable_count
                self._reconciled_launch_ids = reconciled_launch_ids
                self._omit_reconciled_field = omit_reconciled_field
                self._outputs = iter([
                    json.dumps({"session_id": "11111111-1111-4111-8111-111111111111", "result": "ok"}),
                    "",  # Second launch returned empty stdout (interrupted / failed before JSON footer)
                ])
                self.merge_cmd = ""

            def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
                self.commands.append(cmd)
                self.events.append(("run_host", cmd))
                if "exportSandboxEvidence" in cmd:
                    self.merge_cmd = cmd
                    tx_block: dict[str, object] = {
                        "usable": self._usable_count,
                        "missing_sessions": [],
                        "missing_session_count": 0,
                    }
                    if not self._omit_reconciled_field:
                        tx_block["reconciled_launch_ids"] = list(self._reconciled_launch_ids or [])
                    status = {
                        "complete": True,
                        "incomplete_reasons": [],
                        "transcripts": tx_block,
                    }
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=f"EXPORT_STATUS: {json.dumps(status)}\n", stderr="")
                if "claude -p" in cmd:
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=next(self._outputs), stderr="")
                return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok\n", stderr="")

            def read_bytes(self, path: str) -> bytes:
                return b"sqlite-stub"

        # Case 1: Only 1 usable transcript captured for 2 launches (second had empty stdout) -> MUST fail
        tr_missing = _UnresolvedTransport(usable_count=1)
        sb1 = RayTraceSandbox(tr_missing)
        sb1._bootstrapped = True
        sb1._claude_ready = True
        sb1._claude_version = "2.1.322"
        sb1.enable_dashboard_capture()
        sb1.run_claude("first", call_id="c1")
        sb1.run_claude("second", call_id="c2")

        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(IncompleteEvidenceError) as ctx:
                sb1.pull_evidence_db(tmp, settle_seconds=0)
        self.assertIn("expectedSessionCount: 2", tr_missing.merge_cmd)
        self.assertFalse(ctx.exception.status["complete"])
        self.assertIn("unresolved_claude_sessions", ctx.exception.status["incomplete_reasons"])
        self.assertEqual(ctx.exception.status["claude_launches"]["total"], 2)
        self.assertEqual(ctx.exception.status["claude_launches"]["unresolved_count"], 1)
        self.assertFalse(ctx.exception.status["claude_launches"]["reconciled"])

        # Case 2: Exporter omits reconciled_launch_ids completely despite usable=2 -> MUST fail closed
        tr_absent = _UnresolvedTransport(usable_count=2, omit_reconciled_field=True)
        sb_absent = RayTraceSandbox(tr_absent)
        sb_absent._bootstrapped = True
        sb_absent._claude_ready = True
        sb_absent._claude_version = "2.1.322"
        sb_absent.enable_dashboard_capture()
        sb_absent.run_claude("first", call_id="c1")
        sb_absent.run_claude("second", call_id="c2")

        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(IncompleteEvidenceError) as ctx_absent:
                sb_absent.pull_evidence_db(tmp, settle_seconds=0)
        self.assertFalse(ctx_absent.exception.status["complete"])
        self.assertIn("unresolved_claude_sessions", ctx_absent.exception.status["incomplete_reasons"])
        self.assertFalse(ctx_absent.exception.status["claude_launches"]["reconciled"])

        # Case 3: Second launch had empty stdout, and exporter explicitly reconciled its launch_id -> succeeds
        tr_reconciled = _UnresolvedTransport(usable_count=2)
        sb2 = RayTraceSandbox(tr_reconciled)
        sb2._bootstrapped = True
        sb2._claude_ready = True
        sb2._claude_version = "2.1.322"
        sb2.enable_dashboard_capture()
        sb2.run_claude("first", call_id="c1")
        sb2.run_claude("second", call_id="c2")
        tr_reconciled._reconciled_launch_ids = [rec["launch_id"] for rec in sb2._claude_launches]

        with tempfile.TemporaryDirectory() as tmp:
            sb2.pull_evidence_db(tmp, settle_seconds=0)
        self.assertIsNotNone(sb2.last_export_status)
        self.assertTrue(sb2.last_export_status["complete"])
        self.assertTrue(sb2.last_export_status["claude_launches"]["reconciled"])

    def test_pre_launch_setup_transcripts_snapshot_passes_setup_session_ids_and_excludes_expected(self) -> None:
        setup_u1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        setup_u2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        managed_u = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

        class _SetupSnapshotTransport(_EnvTransport):
            def __init__(self) -> None:
                super().__init__()
                self.merge_cmd = ""
                self.snapshot_calls = 0

            def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
                self.commands.append(cmd)
                self.events.append(("run_host", cmd))
                if "/var/lib/raytace/data/claude-code" in cmd and "uuid_re" in cmd:
                    self.snapshot_calls += 1
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=f"{setup_u1}\n{setup_u2}\n", stderr="")
                if "exportSandboxEvidence" in cmd:
                    self.merge_cmd = cmd
                    status = {"complete": True, "incomplete_reasons": []}
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=f"EXPORT_STATUS: {json.dumps(status)}\n", stderr="")
                if "claude -p" in cmd:
                    return ExecResult(
                        call_id="c",
                        command=cmd,
                        exit_code=0,
                        stdout=json.dumps({"session_id": managed_u, "result": "ok"}),
                        stderr="",
                    )
                return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok\n", stderr="")

            def read_bytes(self, path: str) -> bytes:
                return b"sqlite-stub"

        tr = _SetupSnapshotTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._claude_ready = True
        sb._claude_version = "2.1.322"
        sb.enable_dashboard_capture()
        # Simulate pre-launch setup command (e.g., plugin installation) after capture is enabled
        sb.exec("claude plugin install trace-claude-code@braintrust-claude-plugin", user="1000:1000")

        # Two managed runs: pre-launch snapshot must run exactly once before the first run_claude()
        sb.run_claude("first task")
        sb.run_claude("second task")
        self.assertEqual(tr.snapshot_calls, 1)

        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(tmp, settle_seconds=0)

        self.assertIn(f'setupSessionIds: ["{setup_u1}", "{setup_u2}"]', tr.merge_cmd)
        self.assertIn(f'expectedSessionIds: ["{managed_u}"]', tr.merge_cmd)
        self.assertIn("requireTranscripts: true", tr.merge_cmd)

    def test_runtime_only_pull_evidence_db_does_not_require_claude_transcripts(self) -> None:
        class _RuntimeOnlyTransport(_EnvTransport):
            def __init__(self) -> None:
                super().__init__()
                self.merge_cmd = ""

            def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
                self.commands.append(cmd)
                if "exportSandboxEvidence" in cmd:
                    self.merge_cmd = cmd
                    status = {"complete": True, "incomplete_reasons": []}
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=f"EXPORT_STATUS: {json.dumps(status)}\n", stderr="")
                return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok\n", stderr="")

            def read_bytes(self, path: str) -> bytes:
                return b"sqlite-stub"

        tr = _RuntimeOnlyTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._claude_ready = True
        sb.enable_dashboard_capture()

        with tempfile.TemporaryDirectory() as tmp:
            sb.pull_evidence_db(tmp, settle_seconds=0)

        self.assertIn("requireTranscripts: false", tr.merge_cmd)
        self.assertIn("requireClosedTurns: false", tr.merge_cmd)
        self.assertIn("setupSessionIds: null", tr.merge_cmd)

    def test_managed_run_claude_injects_unique_launch_id_and_strips_spoofed_exec_launch_id(self) -> None:
        class _LaunchIdTransport(_EnvTransport):
            def __init__(self) -> None:
                super().__init__()
                self.merge_cmd = ""

            def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
                self.commands.append(cmd)
                if "exportSandboxEvidence" in cmd:
                    self.merge_cmd = cmd
                    status = {
                        "complete": True,
                        "incomplete_reasons": [],
                        "transcripts": {
                            "usable": 2,
                            "missing_sessions": [],
                            "missing_session_count": 0,
                            "reconciled_launch_ids": [],
                        },
                    }
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout=f"EXPORT_STATUS: {json.dumps(status)}\n", stderr="")
                if "claude -p" in cmd:
                    return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="", stderr="")
                return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok\n", stderr="")

            def read_bytes(self, path: str) -> bytes:
                return b"sqlite-stub"

        tr = _LaunchIdTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb._claude_ready = True
        sb.enable_dashboard_capture()

        # Caller-supplied RAYTRACE_LAUNCH_ID on ordinary exec() must be stripped
        sb.exec("true", env={"RAYTRACE_LAUNCH_ID": "rtlaunch-" + "f" * 32})
        exec_cmd = next(c for c in tr.commands if "/bin/sh -c true" in c)
        self.assertNotIn("RAYTRACE_LAUNCH_ID", exec_cmd)

        sb.run_claude("first")
        sb.run_claude("second")
        claude_cmds = [c for c in tr.commands if "claude -p" in c]
        self.assertEqual(len(claude_cmds), 2)
        launch_ids = [rec["launch_id"] for rec in sb._claude_launches]
        self.assertEqual(len(set(launch_ids)), 2)
        for lid, cmd in zip(launch_ids, claude_cmds):
            self.assertRegex(lid, r"^rtlaunch-[a-f0-9]{32}$")
            self.assertIn(f"RAYTRACE_LAUNCH_ID={lid}", cmd)

        # Without reconciled_launch_ids covering the unresolved launches, pull_evidence_db MUST reject completion
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(IncompleteEvidenceError) as ctx:
                sb.pull_evidence_db(tmp, settle_seconds=0)
        self.assertIn(f"expectedLaunchIds: {json.dumps(launch_ids)}", tr.merge_cmd)
        self.assertIn("unresolved_claude_sessions", ctx.exception.status["incomplete_reasons"])
        self.assertFalse(ctx.exception.status["claude_launches"]["reconciled"])


if __name__ == "__main__":
    unittest.main()
