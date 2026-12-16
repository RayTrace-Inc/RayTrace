"""Regression tests for caller-controlled Claude Code permissions in RayTraceSandbox."""
import json
import unittest
from unittest import mock

from raytrace_adapters.evidence import ExecResult
from raytrace_adapters.microvm import RayTraceSandbox


class FakeTransport:
    provider = "fake"
    sandbox_id = "sb-1"

    def __init__(self):
        self.written = {}
        self.commands = []

    def run_host(self, cmd, *, as_root=False, timeout=60):
        self.commands.append(cmd)
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="ok", stderr="")

    def write_bytes(self, path, data):
        self.written[path] = data

    def read_bytes(self, path):
        return self.written.get(path, b"")


class TestMicroVMClaudePermissions(unittest.TestCase):
    def test_does_not_force_bypass_by_default(self):
        tr = FakeTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        with mock.patch.object(sb, "ensure_claude"):
            sb.enable_dashboard_capture()
        managed = json.loads(tr.written["/etc/claude-code/managed-settings.json"].decode())
        self.assertNotIn("permissions", managed)
        self.assertNotIn("skipDangerousModePermissionPrompt", managed)

        captured_cmd = {}
        with mock.patch.object(sb, "ensure_claude"), \
                mock.patch.object(sb, "_exec", side_effect=lambda cmd, **kw: captured_cmd.setdefault("cmd", cmd) or ExecResult(call_id="c", command=cmd, exit_code=0, stdout="", stderr="")):
            sb.run_claude("hello", allowed_tools=["Read", "Grep"], disallowed_tools=["Write"], permission_mode="dontAsk")
        self.assertNotIn("--dangerously-skip-permissions", captured_cmd["cmd"])
        self.assertIn("--permission-mode dontAsk", captured_cmd["cmd"])
        self.assertIn("--allowedTools Read,Grep", captured_cmd["cmd"])
        self.assertIn("--disallowedTools Write", captured_cmd["cmd"])

    def test_explicit_bypass_opt_in_is_supported(self):
        tr = FakeTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        with mock.patch.object(sb, "ensure_claude"):
            sb.enable_dashboard_capture(permission_mode="bypassPermissions")
        managed = json.loads(tr.written["/etc/claude-code/managed-settings.json"].decode())
        self.assertEqual(managed["permissions"]["defaultMode"], "bypassPermissions")
        self.assertTrue(managed["skipDangerousModePermissionPrompt"])


if __name__ == "__main__":
    unittest.main()
