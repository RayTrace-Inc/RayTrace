"""Regression tests for serialized Claude bootstrap and preserving workspace file ownership."""
from __future__ import annotations

import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import RayTraceSandbox
from raytrace_adapters.evidence import ExecResult


class _BootstrapTransport:
    provider = "fake"
    sandbox_id = "sb-own"

    def __init__(self, ensure_delay: float = 0.0) -> None:
        self.commands: list[str] = []
        self.written: dict[str, bytes] = {}
        self.ensure_delay = ensure_delay
        self.ensure_calls = 0
        self._lock = threading.Lock()

    def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
        if "claude --version" in cmd:
            with self._lock:
                self.ensure_calls += 1
            if self.ensure_delay:
                time.sleep(self.ensure_delay)
        with self._lock:
            self.commands.append(cmd)
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="2.1.322 (Claude Code)\n", stderr="")

    def write_bytes(self, path: str, data: bytes) -> None:
        with self._lock:
            self.written[path] = data

    def read_bytes(self, path: str) -> bytes:
        return self.written.get(path, b"")


class TestMicroVMOwnershipAndBootstrap(unittest.TestCase):
    def test_ensure_claude_does_not_recursively_chown_workspace_or_home(self) -> None:
        tr = _BootstrapTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb.ensure_claude()
        script = tr.commands[0]
        self.assertNotIn("chown -R", script, "ensure_claude() must not recursively chown /workspace or /home/agent")

    def test_repeated_and_concurrent_run_claude_initializes_once_serialized(self) -> None:
        tr = _BootstrapTransport(ensure_delay=0.08)
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb.enable_dashboard_capture()
        self.assertEqual(tr.ensure_calls, 1)

        barrier = threading.Barrier(2)
        errors: list[BaseException] = []

        def worker(home: str) -> None:
            try:
                barrier.wait()
                sb.run_claude("hello", record_dashboard=True, env={"HOME": home})
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=worker, args=("/home/agent/a",))
        t2 = threading.Thread(target=worker, args=("/home/agent/b",))
        t1.start()
        t2.start()
        t1.join()
        t2.join()
        self.assertEqual(errors, [])
        self.assertEqual(tr.ensure_calls, 1, "ensure_claude() must not rerun on every run_claude()")

    def test_concurrent_cold_ensure_claude_runs_only_once(self) -> None:
        tr = _BootstrapTransport(ensure_delay=0.08)
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        barrier = threading.Barrier(2)
        errors: list[BaseException] = []

        def worker() -> None:
            try:
                barrier.wait()
                sb.ensure_claude()
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
        self.assertEqual(errors, [])
        self.assertEqual(tr.ensure_calls, 1, "concurrent cold ensure_claude() calls must serialize and run once")


if __name__ == "__main__":
    unittest.main()
