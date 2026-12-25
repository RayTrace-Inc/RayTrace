"""Unit tests for strict (pid, process_start_ns) lifetime matching (Issue #996)."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import EvidenceBundle, UnknownClaim, Discrepancy, parse_runtime_db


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
    def _parse(
        self,
        events: list[tuple[str, dict]],
        *,
        provider: str = "e2b",
        sandbox_id: str = "sbx-1",
        session_id: str = "sess-1",
        container_id: str = "rt-id",
    ) -> EvidenceBundle:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "runtime.db"
            _build_db(db, container_id, events)
            return parse_runtime_db(
                db,
                provider=provider,
                sandbox_id=sandbox_id,
                session_id=session_id,
                container_id=container_id,
            )

    def test_pid_reuse_does_not_cross_assign_exits_on_e2b_and_modal(self) -> None:
        events = [
            (
                "exec_succeeded",
                {
                    "source": "gvisor_seccheck",
                    "pid": 42,
                    "ppid": 1,
                    "executable": "/bin/sh",
                    "argv": ["sh", "-c", "true"],
                    "markers": {"RAYTRACE_CALL_ID": "call_a"},
                    "timestamp_ns": "1794866886430727989",
                    "process_start_ns": "1794866886430553658",
                },
            ),
            (
                "process_exit",
                {
                    "source": "gvisor_seccheck",
                    "pid": 42,
                    "process_name": "sh",
                    "exit_code": 0,
                    "timestamp_ns": "1794866887000000000",
                    "process_start_ns": "1794866886430553658",
                },
            ),
            (
                "exec_succeeded",
                {
                    "source": "gvisor_seccheck",
                    "pid": 42,
                    "ppid": 1,
                    "executable": "/bin/sh",
                    "argv": ["sh", "-c", "exit 7"],
                    "markers": {"RAYTRACE_CALL_ID": "call_b"},
                    "timestamp_ns": "1794866890000000000",
                    "process_start_ns": "1794866889999999999",
                },
            ),
            (
                "process_exit",
                {
                    "source": "gvisor_seccheck",
                    "pid": 42,
                    "process_name": "sh",
                    "exit_code": 7,
                    "timestamp_ns": "1794866891000000000",
                    "process_start_ns": "1794866889999999999",
                },
            ),
        ]
        for provider in ("e2b", "modal_vm"):
            with self.subTest(provider=provider):
                bundle = self._parse(events, provider=provider, sandbox_id=f"sbx-{provider}")
                self.assertEqual(bundle.exits_for_call("call_a"), [0])
                self.assertEqual(bundle.identity_status_for_call("call_a"), "known")
                self.assertIsNone(bundle.verify_claim("call_a", claimed_exit_code=0))
                self.assertEqual(bundle.exits_for_call("call_b"), [7])
                self.assertIsInstance(bundle.verify_claim("call_b", claimed_exit_code=0), Discrepancy)
                expected_lid = f"{provider}:sbx-{provider}:sess-1:rt-id:42:1794866886430553658"
                self.assertEqual(bundle.execs[0].lifetime_id, expected_lid)
                self.assertEqual(bundle.exits[0].lifetime_id, expected_lid)
                self.assertEqual(bundle.execs[0].start_time_source, "gvisor_seccheck.thread_group_start_time")
                self.assertEqual(bundle.execs[0].start_time_clock, "realtime")
                self.assertEqual(bundle.execs[0].start_time_unit, "ns")

    def test_lifetime_id_is_scoped_to_sandbox_and_recording(self) -> None:
        ev = [
            (
                "exec_succeeded",
                {
                    "source": "gvisor_seccheck",
                    "pid": 9,
                    "ppid": 1,
                    "executable": "/bin/sh",
                    "argv": ["sh"],
                    "markers": {"RAYTRACE_CALL_ID": "c"},
                    "timestamp_ns": "100",
                    "process_start_ns": "99",
                },
            )
        ]
        b1 = self._parse(ev, sandbox_id="sbx-1", session_id="sess-1", container_id="c1")
        b2 = self._parse(ev, sandbox_id="sbx-2", session_id="sess-1", container_id="c1")
        b3 = self._parse(ev, sandbox_id="sbx-1", session_id="sess-2", container_id="c1")
        self.assertNotEqual(b1.execs[0].lifetime_id, b2.execs[0].lifetime_id)
        self.assertNotEqual(b1.execs[0].lifetime_id, b3.execs[0].lifetime_id)

    def test_re_exec_keeps_same_lifetime_and_exit(self) -> None:
        start = "1794866886430553658"
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "source": "gvisor_seccheck",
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
                        "source": "gvisor_seccheck",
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
                        "source": "gvisor_seccheck",
                        "pid": 10,
                        "process_name": "python3",
                        "exit_code": 2,
                        "timestamp_ns": "2000",
                        "process_start_ns": start,
                    },
                ),
            ]
        )
        self.assertEqual(bundle.execs[0].lifetime_id, bundle.execs[1].lifetime_id)
        self.assertEqual(bundle.exits[0].lifetime_id, bundle.execs[0].lifetime_id)
        self.assertEqual(bundle.exits_for_call("call_reexec"), [2])

    def test_missing_zero_invalid_and_falsy_fallback_never_match_by_pid(self) -> None:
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
                        "markers": {"RAYTRACE_CALL_ID": "call_zero_no_fallback"},
                        "timestamp_ns": "2000",
                        "process_start_ns": 0,
                        "start_time_ns": "2000",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 8,
                        "process_name": "sh",
                        "exit_code": 9,
                        "timestamp_ns": "2500",
                        "process_start_ns": "2000",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 9,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_bad_formats"},
                        "timestamp_ns": "3000",
                        "process_start_ns": "00123",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 10,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_unicode_digits"},
                        "timestamp_ns": "3100",
                        "process_start_ns": "\u0661\u0662\u0663",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 0,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_zero_pid"},
                        "timestamp_ns": "3200",
                        "process_start_ns": "3200",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 0,
                        "process_name": "sh",
                        "exit_code": 4,
                        "timestamp_ns": "3300",
                        "process_start_ns": "3200",
                    },
                ),
            ]
        )
        for cid in (
            "call_missing_exec_start",
            "call_zero_no_fallback",
            "call_bad_formats",
            "call_unicode_digits",
            "call_zero_pid",
        ):
            with self.subTest(call_id=cid):
                self.assertEqual(bundle.exits_for_call(cid), [])
                self.assertEqual(bundle.identity_status_for_call(cid), "unknown_missing_exec_start")
                disc = bundle.verify_claim(cid, claimed_exit_code=0)
                self.assertIsInstance(disc, UnknownClaim)
                assert disc is not None
                self.assertIn("missing/unknown", disc.reason)
        self.assertIsNone(bundle.execs[0].process_start_ns)
        self.assertIsNone(bundle.execs[0].start_time_source)
        self.assertIsNone(bundle.execs[1].process_start_ns)
        self.assertIsNone(bundle.process_lifetime_id(0, "3200"))

    def test_ambiguous_exit_and_clock_mismatch_and_partial_identity(self) -> None:
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "pid": 30,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_ambig"},
                        "timestamp_ns": "100",
                        "process_start_ns": "90",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 30,
                        "process_name": "sh",
                        "exit_code": 1,
                        "timestamp_ns": "200",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 31,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_clock"},
                        "timestamp_ns": "100",
                        "process_start_ns": "95",
                        "start_time_clock": "realtime",
                    },
                ),
                (
                    "process_exit",
                    {
                        "pid": 31,
                        "process_name": "sh",
                        "exit_code": 0,
                        "timestamp_ns": "200",
                        "process_start_ns": "95",
                        "start_time_clock": "monotonic",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "source": "gvisor_seccheck",
                        "pid": 32,
                        "ppid": 1,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_partial"},
                        "timestamp_ns": "300",
                        "process_start_ns": "290",
                    },
                ),
                (
                    "process_exit",
                    {
                        "source": "gvisor_seccheck",
                        "pid": 32,
                        "process_name": "sh",
                        "exit_code": 0,
                        "timestamp_ns": "350",
                        "process_start_ns": "290",
                    },
                ),
                (
                    "exec_succeeded",
                    {
                        "pid": 33,
                        "ppid": 32,
                        "executable": "/bin/sh",
                        "argv": ["sh"],
                        "markers": {"RAYTRACE_CALL_ID": "call_partial"},
                        "timestamp_ns": "320",
                    },
                ),
            ]
        )
        # Missing source defaults to "unknown" instead of falsely claiming gvisor_seccheck.
        self.assertEqual(bundle.execs[0].start_time_source, "unknown")
        self.assertEqual(bundle.execs[0].start_time_clock, "unknown")
        self.assertEqual(bundle.identity_status_for_call("call_ambig"), "ambiguous_exit_missing_start")
        self.assertIn("missing process_start_ns", bundle.verify_claim("call_ambig", 0).reason)
        self.assertEqual(bundle.identity_status_for_call("call_clock"), "ambiguous_clock_mismatch")
        self.assertIn("clocks disagree", bundle.verify_claim("call_clock", 0).reason)
        self.assertEqual(bundle.exits_for_call("call_partial"), [0])
        self.assertEqual(bundle.identity_status_for_call("call_partial"), "partial_unknown_identity")
        self.assertIsInstance(bundle.verify_claim("call_partial", 0), UnknownClaim)

    def test_marker_set_by_env_keeps_the_exit_but_two_markers_do_not(self) -> None:
        start = "1794866886430553658"

        def events(first_markers: dict, code: int) -> list[tuple[str, dict]]:
            # `env RAYTRACE_CALL_ID=tool-A sh -c ...` execs twice in one process.
            base = {"source": "gvisor_seccheck", "pid": 30, "ppid": 20, "process_start_ns": start}
            return [
                ("exec_succeeded", {**base, "executable": "/usr/bin/env", "argv": ["env", "sh"],
                                    "markers": first_markers, "timestamp_ns": "100"}),
                ("exec_succeeded", {**base, "executable": "/bin/sh", "argv": ["sh", "-c", "npm test"],
                                    "markers": {"RAYTRACE_CALL_ID": "tool-A"}, "timestamp_ns": "110"}),
                ("process_exit", {**base, "process_name": "sh", "exit_code": code, "timestamp_ns": "120"}),
            ]

        failed = self._parse(events({}, 7))
        self.assertEqual(failed.exits_for_call("tool-A"), [7])
        self.assertIsInstance(failed.verify_claim("tool-A", 0), Discrepancy)
        self.assertIsNone(self._parse(events({}, 0)).verify_claim("tool-A", 0))

        conflicting = self._parse(events({"RAYTRACE_CALL_ID": "tool-B"}, 7))
        for call_id in ("tool-A", "tool-B"):
            self.assertEqual(conflicting.identity_status_for_call(call_id), "ambiguous_call_marker")
            self.assertEqual(conflicting.exits_for_call(call_id), [])
            self.assertIsInstance(conflicting.verify_claim(call_id, 0), UnknownClaim)

    def test_concurrent_commands_and_export_reload_precision(self) -> None:
        s1 = "1794866886430553658"
        s2 = "1794866886430553659"
        bundle = self._parse(
            [
                (
                    "exec_succeeded",
                    {
                        "source": "gvisor_seccheck",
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
                        "source": "gvisor_seccheck",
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
                        "source": "gvisor_seccheck",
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
                        "source": "gvisor_seccheck",
                        "pid": 20,
                        "process_name": "sh",
                        "exit_code": 0,
                        "timestamp_ns": "200",
                        "process_start_ns": s1,
                    },
                ),
            ]
        )
        raw = bundle.to_json()
        reloaded = EvidenceBundle.from_json(raw)
        self.assertTrue(reloaded.verify_integrity())
        self.assertEqual(reloaded.execs[0].process_start_ns, s1)
        self.assertEqual(reloaded.execs[1].process_start_ns, s2)
        self.assertEqual(reloaded.exits[0].process_start_ns, s2)
        self.assertEqual(reloaded.exits[1].process_start_ns, s1)
        self.assertEqual(reloaded.exits_for_call("call_1"), [0])
        self.assertEqual(reloaded.exits_for_call("call_2"), [4])

    def test_legacy_export_remains_readable_and_keeps_original_sha256(self) -> None:
        legacy_payload = {
            "provider": "e2b",
            "sandbox_id": "sbx-legacy",
            "session_id": "sess-legacy",
            "container_id": "rt-legacy",
            "assurance_level": "L2",
            "collector_healthy": True,
            "event_counts": {"exec_succeeded": 1, "process_exit": 1},
            "execs": [
                {
                    "pid": 5,
                    "ppid": 1,
                    "call_id": "legacy_call",
                    "session_id": "sess-legacy",
                    "exe": "/bin/sh",
                    "argv": ["sh", "-c", "true"],
                    "at_ns": "1000",
                }
            ],
            "exits": [
                {
                    "pid": 5,
                    "process": "sh",
                    "exit_code": 0,
                    "signal": None,
                    "at_ns": "2000",
                }
            ],
            "facts": [],
        }
        legacy_sha = hashlib.sha256(
            json.dumps(legacy_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        legacy_payload["bundle_sha256"] = legacy_sha

        reloaded = EvidenceBundle.from_json(json.dumps(legacy_payload))
        self.assertTrue(reloaded.verify_integrity())
        self.assertEqual(reloaded.exits_for_call("legacy_call"), [])
        self.assertEqual(reloaded.identity_status_for_call("legacy_call"), "unknown_missing_exec_start")


if __name__ == "__main__":
    unittest.main()
