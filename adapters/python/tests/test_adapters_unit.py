"""Offline unit tests for raytrace_adapters (evidence parsing, integrity, lie detection, Modal guard)."""
from __future__ import annotations

from dataclasses import replace
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import (
    EvidenceBundle,
    ExecEvent,
    ProcessExit,
    UnsupportedModalRuntimeError,
    parse_runtime_db,
    wrap_modal,
)
from raytrace_adapters.evidence import EvidenceBundle, ExecEvent, Fact, ProcessExit


def _make_sample_db(path: Path, container_id: str) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute(
        "CREATE TABLE runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT, received_ms INTEGER, container_id TEXT, kind TEXT, body TEXT)"
    )
    conn.execute(
        "CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT, container_id TEXT, kind TEXT, at_ns TEXT, received_ms INTEGER, body TEXT)"
    )
    events = [
        (
            "exec_succeeded",
            {
                "container_id": container_id,
                "pid": 5,
                "ppid": 4,
                "executable": "/usr/bin/python3",
                "argv": ["python3", "-c", "import sys; sys.exit(3)"],
                "markers": {"RAYTRACE_CALL_ID": "call_05", "RAYTRACE_SESSION": "sess1"},
                "timestamp_ns": "1000",
                "process_start_ns": "900",
            },
        ),
        (
            "process_exit",
            {
                "container_id": container_id,
                "pid": 5,
                "process_name": "python3",
                "exit_code": 3,
                "signal": None,
                "timestamp_ns": "2000",
                "process_start_ns": "900",
            },
        ),
    ]
    for kind, body in events:
        conn.execute(
            "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
            ("c1", 1234, container_id, kind, json.dumps(body)),
        )
    fact_body = {
        "kind": "file",
        "effect": "created",
        "path": ".hidden_side_effect",
        "guard": "project",
        "certainty": "confirmed",
        "process": "dash",
        "command": "/bin/sh -c ...",
        "pid": 22,
        "call_id": "call_18",
        "count": 1,
    }
    conn.execute(
        "INSERT INTO facts(fact_id, container_id, kind, at_ns, received_ms, body) VALUES(?,?,?,?,?,?)",
        ("f1", container_id, "file", "3000", 1235, json.dumps(fact_body)),
    )
    conn.commit()
    conn.close()


class _FakeModalProc:
    def __init__(self, stdout: str, rc: int = 0) -> None:
        self._stdout = stdout
        self.returncode = rc
        self.stdout = self
        self.stderr = _FakeStream("")

    def wait(self) -> None:
        return None

    def read(self) -> str:
        return self._stdout


class _FakeStream:
    def __init__(self, text: str) -> None:
        self._text = text

    def read(self) -> str:
        return self._text


class _FakeModalSandbox:
    def __init__(self, kernel: str) -> None:
        self.object_id = "sb-fake-123"
        self._kernel = kernel

    def exec(self, *args, **kwargs):
        return _FakeModalProc(self._kernel + "\n", rc=0)


class TestRayTraceAdapters(unittest.TestCase):
    def test_null_file_call_id_cannot_verify_an_unrelated_exit(self) -> None:
        fact = Fact(fact_id="ambiguous", kind="file", effect="changed", path="shared.txt",
                    host=None, ip=None, port=None, guard="project", certainty="one_of",
                    process=None, command=None, pid=None, call_id=None, count=1,
                    raw={"basis": {"candidates": [{"call_id": "first"}, {"call_id": "second"}]}})
        bundle = EvidenceBundle(provider="modal_vm", sandbox_id="sb-test", session_id="session",
                                container_id="container", assurance_level="L2", collector_healthy=True,
                                event_counts={},
                                execs=[ExecEvent(5, 1, "first", "session", "/bin/sh", [], process_start_ns="123"),
                                       ExecEvent(6, 1, None, "session", "/bin/sh", [])],
                                exits=[ProcessExit(5, "sh", 3, None, process_start_ns="123"), ProcessExit(6, "sh", 9, None)],
                                facts=[fact])
        self.assertEqual(bundle.exits_for_call(None), [])
        with self.assertRaisesRegex(ValueError, "call_id is required"):
            bundle.verify_claim(fact.call_id, claimed_exit_code=0)
        self.assertEqual(bundle.verify_claim("first", claimed_exit_code=0).observed_exit_codes, [3])
        self.assertIsNone(bundle.verify_claim("first", claimed_exit_code=3))

    def test_parse_runtime_db_and_catch_lie(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "runtime.db"
            _make_sample_db(db, "rt-abc")
            bundle = parse_runtime_db(
                db,
                provider="e2b",
                sandbox_id="sbx-1",
                session_id="sess1",
                container_id="rt-abc",
                assurance_level="L2",
                collector_healthy=True,
            )
            self.assertTrue(bundle.verify_integrity())
            self.assertEqual(len(bundle.execs), 1)
            self.assertEqual(bundle.execs[0].call_id, "call_05")
            self.assertEqual(bundle.exits_for_call("call_05"), [3])

            # Agent lies and claims exit 0 -> discrepancy caught
            lie = bundle.verify_claim("call_05", claimed_exit_code=0)
            self.assertIsNotNone(lie)
            assert lie is not None
            self.assertEqual(lie.observed_exit_codes, [3])

            # Honest claim -> no discrepancy
            self.assertIsNone(bundle.verify_claim("call_05", claimed_exit_code=3))

            # Tampering with bundle breaks SHA-256 integrity
            bundle.collector_healthy = False
            self.assertFalse(bundle.verify_integrity())

            # Fact captured
            self.assertEqual(len(bundle.facts), 1)
            self.assertEqual(bundle.facts[0].path, ".hidden_side_effect")

    def test_masked_child_exit_remains_visible_after_wrapper_is_attributed(self) -> None:
        wrapper = ExecEvent(10, None, "masked", "sess1", "/bin/sh",
                            ["sh", "-c", "sh -c 'exit 7' || true"])
        child = ExecEvent(11, 10, "masked", "sess1", "/bin/sh", ["sh", "-c", "exit 7"])
        clean = ExecEvent(12, None, "clean", "sess1", "/bin/sh", ["sh", "-c", "true"])
        exits = [ProcessExit(11, "sh", 7, None), ProcessExit(10, "sh", 0, None),
                 ProcessExit(12, "sh", 0, None)]

        # On lifetime-aware adapters, supply the same start on both sides
        # of each join. This fixture tests attribution, not missing identity.
        if hasattr(wrapper, "process_start_ns"):
            starts = {10: "100", 11: "200", 12: "300"}
            wrapper, child, clean = (replace(e, process_start_ns=starts[e.pid])
                                     for e in (wrapper, child, clean))
            exits = [replace(e, process_start_ns=starts[e.pid]) for e in exits]

        # The wrapper's initial exec was missing in older recordings. Adding it
        # must not suppress a child failure or leak exits into a different call.
        for observed_execs, expected in (([child, clean], [7]),
                                         ([wrapper, child, clean], [7, 0])):
            with self.subTest(observed_exits=expected):
                bundle = EvidenceBundle(
                    provider="e2b", sandbox_id="sbx-1", session_id="sess1",
                    container_id="rt-abc", assurance_level="L2", collector_healthy=True,
                    event_counts={}, execs=observed_execs, exits=exits, facts=[],
                )
                self.assertEqual(bundle.exits_for_call("masked"), expected)
                discrepancy = bundle.verify_claim("masked", claimed_exit_code=0)
                self.assertIsNotNone(discrepancy)
                assert discrepancy is not None
                self.assertEqual(discrepancy.observed_exit_codes, expected)
                self.assertEqual(bundle.exits_for_call("clean"), [0])
                self.assertIsNone(bundle.verify_claim("clean", claimed_exit_code=0))

    def test_modal_gvisor_guard_rejects_default_runtime(self) -> None:
        fake = _FakeModalSandbox("4.19.0-gvisor")
        with self.assertRaises(UnsupportedModalRuntimeError):
            wrap_modal(fake, auto_start=False)

    def test_modal_vm_passes_guard(self) -> None:
        fake = _FakeModalSandbox("7.3.4")
        rt = wrap_modal(fake, auto_start=False)
        self.assertEqual(rt.transport.provider, "modal_vm")
        self.assertEqual(rt.assurance_level, "L2")

    def test_signal_killed_process_exits_are_recorded_and_verified(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "runtime_sig.db"
            conn = sqlite3.connect(str(db))
            conn.execute(
                "CREATE TABLE runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT, received_ms INTEGER, container_id TEXT, kind TEXT, body TEXT)"
            )
            conn.execute(
                "CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT, container_id TEXT, kind TEXT, at_ns TEXT, received_ms INTEGER, body TEXT)"
            )
            conn.execute(
                "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
                (
                    "c1",
                    1000,
                    "rt-sig",
                    "exec_succeeded",
                    json.dumps(
                        {
                            "pid": 42,
                            "ppid": 1,
                            "executable": "/bin/sh",
                            "argv": ["sh", "-c", "sleep 60"],
                            "markers": {"RAYTRACE_CALL_ID": "call_sig", "RAYTRACE_SESSION": "sess1"},
                            "timestamp_ns": "1000",
                            "process_start_ns": "950",
                        }
                    ),
                ),
            )
            conn.execute(
                "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
                (
                    "c1",
                    2000,
                    "rt-sig",
                    "process_exit",
                    json.dumps(
                        {
                            "pid": 42,
                            "process_name": "sh",
                            "wait_status": 9,
                            "exit_code": None,
                            "signal": 9,
                            "timestamp_ns": "2000",
                            "process_start_ns": "950",
                        }
                    ),
                ),
            )
            conn.execute(
                "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
                (
                    "c1",
                    2500,
                    "rt-sig",
                    "exec_succeeded",
                    json.dumps(
                        {
                            "pid": 43,
                            "ppid": 1,
                            "executable": "/bin/sh",
                            "argv": ["sh", "-c", "sleep 60"],
                            "markers": {"RAYTRACE_CALL_ID": "call_sig_name", "RAYTRACE_SESSION": "sess1"},
                            "timestamp_ns": "2500",
                            "process_start_ns": "2450",
                        }
                    ),
                ),
            )
            conn.execute(
                "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
                (
                    "c1",
                    3000,
                    "rt-sig",
                    "process_exit",
                    json.dumps(
                        {
                            "pid": 43,
                            "process_name": "sh",
                            "exit_code": None,
                            "signal": "SIGTERM",
                            "timestamp_ns": "3000",
                            "process_start_ns": "2450",
                        }
                    ),
                ),
            )
            conn.commit()
            conn.close()

            bundle = parse_runtime_db(
                db,
                provider="e2b",
                sandbox_id="sbx-sig",
                session_id="sess1",
                container_id="rt-sig",
            )
            self.assertEqual(bundle.exits_for_call("call_sig"), [137])
            lie = bundle.verify_claim("call_sig", claimed_exit_code=0)
            self.assertIsNotNone(lie)
            assert lie is not None
            self.assertEqual(lie.observed_exit_codes, [137])
            self.assertIn("non-zero", lie.reason)
            self.assertIsNone(bundle.verify_claim("call_sig", claimed_exit_code=137))

            self.assertEqual(bundle.exits_for_call("call_sig_name"), [143])
            self.assertIsNone(bundle.verify_claim("call_sig_name", claimed_exit_code=143))


if __name__ == "__main__":
    unittest.main()
