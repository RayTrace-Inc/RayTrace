"""Unit tests for strict (pid, process_start_ns) lifetime matching (Issue #996)."""
from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import parse_runtime_db


def _build_db(path: Path, container_id: str, events: list[tuple[str, dict]]) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute(
        "CREATE TABLE runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT, received_ms INTEGER, container_id TEXT, kind TEXT, body TEXT)"
    )
    conn.execute(
        "CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT, container_id TEXT, kind TEXT, at_ns TEXT, received_ms INTEGER, body TEXT)"
    )
    for idx, (kind, body) in enumerate(events, start=1):
        conn.execute(
            "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
            ("c1", idx * 1000, container_id, kind, json.dumps(body)),
        )
    conn.commit()
    conn.close()


class TestProcessStartIdentity(unittest.TestCase):
    def _parse(self, events: list[tuple[str, dict]], container_id: str = "rt-id"):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "runtime.db"
            _build_db(db, container_id, events)
            return parse_runtime_db(
                db,
                provider="e2b",
                sandbox_id="sbx-1",
                session_id="sess-1",
                container_id=container_id,
            )

    def test_pid_reuse_does_not_cross_assign_exits(self) -> None:
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "pid": 42,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh", "-c", "true"],
                        "markers": {"RAYTRACE_CALL_ID": "call_a"},
                        "timestamp_ns": "1000",
                        "process_start_ns": "1794866886430553658",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 42,
                        "process_name": "sh",
                        "exit_code": 0,
                        "timestamp_ns": "2000",
                        "process_start_ns": "1794866886430553658",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 42,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh", "-c", "exit 7"],
                        "markers": {"RAYTRACE_CALL_ID": "call_b"},
                        "timestamp_ns": "3000",
                        "process_start_ns": "1794866889999999999",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 42,
                        "process_name": "sh",
                        "exit_code": 7,
                        "timestamp_ns": "4000",
                        "process_start_ns": "1794866889999999999",
                    },
                ),
            ]
        )
        self.assertEqual(bundle.exits_for_call("call_a"), [0])
        self.assertIsNone(bundle.verify_claim("call_a", claimed_exit_code=0))
        self.assertEqual(bundle.exits_for_call("call_b"), [7])
        self.assertIsNotNone(bundle.verify_claim("call_b", claimed_exit_code=0))
        self.assertEqual(
            bundle.process_lifetime_id(42, "1794866886430553658"),
            "rt-id:42:1794866886430553658",
        )
        self.assertEqual(bundle.execs[0].start_time_source, "gvisor.thread_group_start_time")
        self.assertEqual(bundle.execs[0].start_time_clock, "gvisor")
        self.assertEqual(bundle.execs[0].start_time_unit, "ns")

    def test_re_exec_keeps_same_lifetime_and_exit(self) -> None:
        start = "1794866886430553658"
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "pid": 10,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh", "-c", "exec python3 app.py"],
                        "markers": {"RAYTRACE_CALL_ID": "call_reexec"},
                        "timestamp_ns": "1000",
                        "process_start_ns": start,
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 10,
                        "ppid": 1,
                        "executable": "/usr/bin/python3",
                        "argv": ["python3", "app.py"],
                        "markers": {"RAYTRACE_CALL_ID": "call_reexec"},
                        "timestamp_ns": "1500",
                        "process_start_ns": start,
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 10,
                        "process_name": "python3",
                        "exit_code": 2,
                        "timestamp_ns": "2000",
                        "process_start_ns": start,
                    },
                ),
            ]
        )
        self.assertEqual(bundle.exits_for_call("call_reexec"), [2])

    def test_missing_or_zero_start_time_never_matches_by_pid_alone(self) -> None:
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "pid": 7,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_missing_exec_start"},
                        "timestamp_ns": "1000",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 7,
                        "process_name": "sh",
                        "exit_code": 5,
                        "timestamp_ns": "1000",
                        "process_start_ns": "1000",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 8,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_zero_start"},
                        "timestamp_ns": "2000",
                        "process_start_ns": "0",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 8,
                        "process_name": "sh",
                        "exit_code": 9,
                        "timestamp_ns": "2500",
                        "process_start_ns": "0",
                    },
                ),
            ]
        )
        self.assertEqual(bundle.exits_for_call("call_missing_exec_start"), [])
        self.assertIsNone(bundle.execs[0].process_start_ns)
        self.assertIsNone(bundle.execs[0].start_time_source)
        self.assertEqual(bundle.exits_for_call("call_zero_start"), [])
        self.assertIsNone(bundle.process_lifetime_id(8, "0"))

    def test_concurrent_commands_and_json_precision_roundtrip(self) -> None:
        s1 = "1794866886430553658"
        s2 = "1794866886430553659"
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "pid": 20,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh", "-c", "sleep 1"],
                        "markers": {"RAYTRACE_CALL_ID": "call_1"},
                        "timestamp_ns": "100",
                        "process_start_ns": s1,
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 21,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh", "-c", "exit 4"],
                        "markers": {"RAYTRACE_CALL_ID": "call_2"},
                        "timestamp_ns": "110",
                        "process_start_ns": s2,
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 21,
                        "process_name": "sh",
                        "exit_code": 4,
                        "timestamp_ns": "120",
                        "process_start_ns": s2,
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 20,
                        "process_name": "sh",
                        "exit_code": 0,
                        "timestamp_ns": "200",
                        "process_start_ns": s1,
                    },
                ),
            ]
        )
        self.assertEqual(bundle.exits_for_call("call_1"), [0])
        self.assertEqual(bundle.exits_for_call("call_2"), [4])
        self.assertTrue(bundle.verify_integrity())
        exported = json.loads(bundle.to_json())
        self.assertEqual(exported["execs"][0]["process_start_ns"], s1)
        self.assertEqual(exported["execs"][1]["process_start_ns"], s2)
        self.assertEqual(exported["exits"][0]["process_start_ns"], s2)
        self.assertEqual(exported["exits"][1]["process_start_ns"], s1)


if __name__ == "__main__":
    unittest.main()
