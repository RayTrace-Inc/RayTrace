"""Regression tests for the adapter/recorder boundary. No cloud credentials needed."""
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE.parents[3] / "worker/sandbox"))

import engine
from raytrace_adapters.microvm import _INSTALL_HOOK_NODE
from raytrace_adapters import HostCommandResult, RayTraceSandbox


class ManagedAttribution(unittest.TestCase):
    def setUp(self):
        self.host = Mock(provider="test")
        self.host.run_host.return_value = HostCommandResult(0, "ok", "")
        self.rt = RayTraceSandbox(self.host, session_id="session-1")
        self.rt._bootstrapped = True

    def launch_env(self):
        args = shlex.split(self.host.run_host.call_args.args[0])
        return dict(args[i + 1].split("=", 1) for i, arg in enumerate(args) if arg == "--env")

    def test_managed_launch_keeps_receipt_and_reserves_runtime_ids(self):
        self.rt.enable_dashboard_capture()
        self.host.run_host.side_effect = [HostCommandResult(7, "", "failed")]
        result = self.rt.run_claude("edit", call_id="my-run", env={
            "RAYTRACE_CALL_ID": "stale", "RAYTRACE_SESSION": "other", "EXTRA": "a b",
        })
        self.assertEqual((result.call_id, result.exit_code, result.stderr), ("my-run", 7, "failed"))
        env = self.launch_env()
        self.assertEqual(env["RAYTRACE_CALL_ID"], "my-run")
        self.assertEqual(env["RAYTRACE_SESSION"], "session-1")
        self.assertEqual(env["EXTRA"], "a b")

    def test_ordinary_commands_and_explicit_claude_keep_markers(self):
        self.rt.run_claude("edit", call_id="unmanaged")
        self.assertEqual(self.launch_env()["RAYTRACE_CALL_ID"], "unmanaged")
        self.rt.enable_dashboard_capture()
        for label in ("claude_run", None):
            result = self.rt.exec("true", call_id=label)
            self.assertEqual(self.launch_env()["RAYTRACE_CALL_ID"], result.call_id)

    def test_default_claude_root_is_session_only_with_or_without_dashboard(self):
        self.rt.run_claude("edit", call_id="previous-launch")
        self.assertEqual(self.launch_env()["RAYTRACE_CALL_ID"], "previous-launch")
        for record_dashboard in (False, True):
            with self.subTest(record_dashboard=record_dashboard):
                result = self.rt.run_claude("edit", record_dashboard=record_dashboard,
                                            env={"RAYTRACE_CALL_ID": "stale"})
                self.assertEqual(result.call_id, "claude_run")
                env = self.launch_env()
                self.assertEqual(env["RAYTRACE_SESSION"], "session-1")
                self.assertNotIn("RAYTRACE_CALL_ID", env)

    def test_session_only_launch_has_no_inherited_tool_marker(self):
        self.rt.exec("first", call_id="first", env={"RAYTRACE_CALL_ID": "spoof"})
        self.assertEqual(self.launch_env()["RAYTRACE_CALL_ID"], "first")
        self.rt.exec("agent", session_only=True, env={"RAYTRACE_CALL_ID": "stale",
                                                      "RAYTRACE_SESSION": "other"})
        env = self.launch_env()
        self.assertEqual(env["RAYTRACE_SESSION"], "session-1")
        self.assertNotIn("RAYTRACE_CALL_ID", env)
        # Explicitly tagged shell builtins need the normal re-exec path (#991).
        with patch.object(self.rt, "_exec", wraps=self.rt._exec) as launch:
            self.rt.exec("exit 7", session_only=True, call_id="tool-2")
            self.assertFalse(launch.call_args.kwargs["session_only"])
        self.assertEqual(self.launch_env()["RAYTRACE_CALL_ID"], "tool-2")
        self.rt.exec("next")
        self.assertEqual(self.launch_env()["RAYTRACE_CALL_ID"], "call_03")

    def test_identical_concurrent_tools_keep_distinct_explicit_markers(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda marker: self.rt.exec("printf same", call_id=marker),
                                    ("tool-A", "tool-B")))
        self.assertEqual({result.call_id for result in results}, {"tool-A", "tool-B"})
        commands = [call.args[0] for call in self.host.run_host.call_args_list]
        self.assertEqual(len(commands), 2)
        self.assertTrue(all("--env RAYTRACE_SESSION=session-1" in command for command in commands))
        self.assertEqual(sum("--env RAYTRACE_CALL_ID=tool-A" in command for command in commands), 1)
        self.assertEqual(sum("--env RAYTRACE_CALL_ID=tool-B" in command for command in commands), 1)

    def test_managed_file_tools_match_their_own_ids(self):
        result = self.rt.run_claude("edit", record_dashboard=True)
        self.assertEqual(result.call_id, "claude_run")
        settings = next(json.loads(c.args[1]) for c in self.host.write_bytes.call_args_list
                        if c.args[0].endswith("/managed-settings.json"))
        hook = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        argv = shlex.split(hook)[-2:]
        recorder = engine.Engine.__new__(engine.Engine)
        box = SimpleNamespace(processes={}, tools=[])
        recorder.executed(box, dict(pid=4, ppid=1, argv=["claude"], markers=self.launch_env()))
        who = dict(box.processes[4], pid=4)
        self.assertIsNone(who["call_id"])
        for i, tool in enumerate(("Read", "Edit", "Write")):
            path, marker = f"src/{i}.py", f"toolu_{i}"
            recorder.executed(box, dict(pid=10, ppid=4, argv=argv, executable=argv[0]))
            recorder.executed(box, dict(pid=11, ppid=10, executable="/usr/bin/true",
                argv=["true", "raytrace-tool", "begin", tool, path], timestamp_ns=100,
                markers={"RAYTRACE_CALL_ID": marker}))
            self.assertEqual(recorder.called(box, who, path, 101)["call_id"], marker)
            self.assertIsNone(recorder.called(box, who, "other.py", 101)["call_id"])

    def test_unrecognized_node_stops_capture_before_writing_settings(self):
        self.host.run_host.side_effect = [
            HostCommandResult(0, "installed", ""), HostCommandResult(1, "", "unsupported path")
        ]
        with self.assertRaisesRegex(RuntimeError, "unsupported path"):
            self.rt.enable_dashboard_capture()
        self.host.write_bytes.assert_not_called()
        self.assertFalse(self.rt._dashboard_enabled)

    def test_node_install_and_upgrade_resolve_to_recorder_path(self):
        self.rt.ensure_claude()
        script = self.host.run_host.call_args.args[0]
        # Exercise only the install block in a temporary filesystem.
        self.assertIn(_INSTALL_HOOK_NODE, script)
        block = _INSTALL_HOOK_NODE
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, target = root / "opt/node22/bin/node", root / "usr/local/bin/node"
            source.parent.mkdir(parents=True)
            target.parent.mkdir(parents=True)
            source.write_bytes(b"node fixture")
            block = block.replace("/usr/local/", tmp + "/usr/local/").replace("/opt/", tmp + "/opt/")
            if sys.platform == "darwin":
                block = block.replace("mv -Tf", "mv -f")  # BSD mv lacks GNU -T
            for case in ("fresh", "repeat", "upgrade"):
                if case == "upgrade":
                    target.unlink()
                    target.symlink_to(source)
                subprocess.run(["bash", "-euc", "NEED_NODE=" + str(int(case == "fresh")) + "\n" + block],
                               check=True)
                self.assertEqual(source.read_bytes(), target.read_bytes())
                self.assertFalse(target.is_symlink())
                self.assertIn("/" + str(target.relative_to(root)), engine.OWN_NODE_EXECUTABLES)
