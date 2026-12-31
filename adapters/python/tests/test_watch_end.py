"""Offline checks for the adapter's explicit watch boundary."""
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters.microvm import RayTraceSandbox
from raytrace_adapters.transport import HostCommandResult


class WatchEndTests(unittest.TestCase):
    def setUp(self):
        self.transport = Mock(provider="test")
        self.sandbox = RayTraceSandbox(self.transport)
        self.sandbox._bootstrapped = True
        self.transport.run_host.return_value = HostCommandResult(exit_code=0, stdout="", stderr="")

    def test_capture_required(self):
        with self.assertRaisesRegex(RuntimeError, "enable_dashboard_capture"):
            self.sandbox.end_watch()
        self.transport.run_host.assert_not_called()

    def test_failed_command_leaves_no_boundary(self):
        self.sandbox._dashboard_enabled = True
        self.transport.run_host.return_value = HostCommandResult(exit_code=7, stdout="", stderr="")
        with self.assertRaisesRegex(RuntimeError, "rc=7"):
            self.sandbox.end_watch()
        self.assertEqual(self.sandbox._watch_end_ids, [])
        self.transport.run_host.assert_called_once()

    def test_unique_markers_and_bounded_read_only_heartbeat_check(self):
        self.sandbox._dashboard_enabled = True
        self.sandbox.end_watch()
        self.sandbox.end_watch()
        self.assertEqual(len(set(self.sandbox._watch_end_ids)), 2)
        for index, marker in enumerate(self.sandbox._watch_end_ids):
            self.assertRegex(marker, re.compile(r"^[0-9a-f]{32}$"))
            launch, wait = self.transport.run_host.call_args_list[index * 2:index * 2 + 2]
            self.assertIn(f"exec /bin/true raytrace-watch-end {marker}", launch.args[0])
            self.assertNotIn("RAYTRACE_CALL_ID", launch.args[0])
            self.assertIn(marker, wait.args[0])
            self.assertIn("mode=ro", wait.args[0])
            self.assertIn("row[1] > row[0]", wait.args[0])
            self.assertLessEqual(wait.kwargs["timeout"], 15)
