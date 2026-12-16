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

    def test_failed_bypass_never_changes_shared_dashboard_settings(self):
        tr = FakeTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        with mock.patch.object(sb, "ensure_claude"):
            sb.enable_dashboard_capture()
            with mock.patch.object(tr, "write_bytes") as write, \
                    mock.patch.object(sb, "_exec", side_effect=TimeoutError) as execute:
                with self.assertRaises(TimeoutError):
                    sb.run_claude("first", dangerously_skip_permissions=True)
                self.assertIn("--dangerously-skip-permissions", execute.call_args.args[0])
                write.assert_not_called()

    def test_consecutive_invocations_do_not_persist_bypass_or_stale_managed_settings(self):
        tr = FakeTransport()
        sb = RayTraceSandbox(tr)
        sb._bootstrapped = True
        observed = []

        def fake_exec(cmd, **kw):
            managed = json.loads(tr.written["/etc/claude-code/managed-settings.json"].decode())
            observed.append((cmd, managed))
            return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="", stderr="")

        with mock.patch.object(sb, "ensure_claude"), mock.patch.object(sb, "_exec", side_effect=fake_exec):
            # Call 1: explicit bypass with dashboard capture
            sb.run_claude("first task", permission_mode="bypassPermissions", record_dashboard=True)
            # Call 2: no permission args -> MUST NOT inherit bypass in CLI or managed-settings.json
            sb.run_claude("second task")
            # Call 3: explicit dontAsk -> apply only to the new process
            sb.run_claude("third task", permission_mode="dontAsk", allowed_tools=["Read"], disallowed_tools=["Write"])

        cmd1, managed1 = observed[0]
        self.assertIn("--dangerously-skip-permissions", cmd1)
        self.assertNotIn("permissions", managed1)
        self.assertNotIn("skipDangerousModePermissionPrompt", managed1)

        cmd2, managed2 = observed[1]
        self.assertNotIn("--dangerously-skip-permissions", cmd2)
        self.assertNotIn("--permission-mode", cmd2)
        self.assertNotIn("permissions", managed2)
        self.assertNotIn("skipDangerousModePermissionPrompt", managed2)

        cmd3, managed3 = observed[2]
        self.assertNotIn("--dangerously-skip-permissions", cmd3)
        self.assertIn("--permission-mode dontAsk", cmd3)
        self.assertEqual(managed3, managed1)
        self.assertNotIn("skipDangerousModePermissionPrompt", managed3)


if __name__ == "__main__":
    unittest.main()
