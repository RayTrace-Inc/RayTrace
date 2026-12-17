"""Regression tests for custom per-session HOME resolution and managed hook token staging."""
from __future__ import annotations

import shlex
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import RayTraceSandbox
from raytrace_adapters.evidence import ExecResult


class _HomeTransport:
    provider = "fake"
    sandbox_id = "sb-home"

    def __init__(self, fail_host_substr: str | None = None) -> None:
        self.commands: list[str] = []
        self.written: dict[str, bytes] = {}
        self.fail_host_substr = fail_host_substr

    def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60):
        self.commands.append(cmd)
        if self.fail_host_substr and self.fail_host_substr in cmd:
            return ExecResult(call_id="c", command=cmd, exit_code=1, stdout="", stderr="simulated host failure")
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="2.1.322 (Claude Code)\n", stderr="")

    def write_bytes(self, path: str, data: bytes) -> None:
        self.written[path] = data

    def read_bytes(self, path: str) -> bytes:
        return self.written.get(path, b"")


class TestMicroVMSessionHomeIsolation(unittest.TestCase):
    def test_custom_home_is_not_duplicated_and_provisions_sandbox_token(self) -> None:
        tr = _HomeTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb.enable_dashboard_capture()
        token = sb._sandbox_token
        assert token is not None

        sb.run_claude("hello", record_dashboard=True, env={"HOME": "/home/agent/a"})

        claude_cmds = [c for c in tr.commands if "/usr/local/bin/runsc" in c and "claude -p" in c]
        self.assertEqual(len(claude_cmds), 1)
        args = shlex.split(claude_cmds[0])
        home_vals = [args[i + 1].split("=", 1)[1] for i, a in enumerate(args) if a == "--env" and args[i + 1].startswith("HOME=")]
        self.assertEqual(home_vals, ["/home/agent/a"], f"expected single HOME override, got {home_vals}")

        guest_verify_cmds = [c for c in tr.commands if "/usr/local/bin/runsc" in c and "test -r /home/agent/a/.raytace/sandbox-token" in c]
        self.assertEqual(len(guest_verify_cmds), 1, "managed launch must verify token readability inside the guest as UID 1000")

        self.assertEqual(tr.written.get("/home/agent/a/.raytace/sandbox-token"), (token + "\n").encode("utf-8"))
        for cmd in tr.commands:
            self.assertNotIn(token, cmd)
        self.assertTrue(
            any("/home/agent/a/.raytace/sandbox-token" in c and "chmod 600" in c for c in tr.commands),
            "custom HOME sandbox-token must have mode 600 and UID 1000 enforced",
        )

    def test_guest_token_read_failure_blocks_claude_launch_even_when_host_staging_succeeds(self) -> None:
        tr = _HomeTransport(fail_host_substr="test -r /home/agent/unreadable/.raytace/sandbox-token")
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb.enable_dashboard_capture()
        with self.assertRaisesRegex(RuntimeError, "Guest UID 1000 cannot read sandbox-token"):
            sb.run_claude("hello", record_dashboard=True, env={"HOME": "/home/agent/unreadable"})
        claude_launches = [c for c in tr.commands if "claude -p" in c]
        self.assertEqual(claude_launches, [], "Claude must never launch when guest token verification fails")

    def test_custom_home_token_verification_failure_raises_instead_of_silent_hook_drop(self) -> None:
        tr = _HomeTransport(fail_host_substr="/home/agent/broken/.raytace/sandbox-token")
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        sb.enable_dashboard_capture()
        with self.assertRaisesRegex(RuntimeError, "sandbox-token"):
            sb.run_claude("hello", record_dashboard=True, env={"HOME": "/home/agent/broken"})


if __name__ == "__main__":
    unittest.main()
