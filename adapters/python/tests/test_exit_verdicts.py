"""Offline tests for separate root and child exit verdicts (issue #874)."""
from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import EvidenceBundle, parse_runtime_db

CONTAINER = "rt-verdict"


def _exec(pid, ppid, call_id, exe, argv, ns):
    return ("exec_succeeded", {
        "container_id": CONTAINER, "pid": pid, "ppid": ppid, "executable": exe, "argv": argv,
        "markers": {"RAYTRACE_CALL_ID": call_id, "RAYTRACE_SESSION": "sess1"}, "timestamp_ns": str(ns),
    })


def _exit(pid, name, code, ns, signal=None):
    return ("process_exit", {
        "container_id": CONTAINER, "pid": pid, "process_name": name,
        "exit_code": code, "signal": signal, "timestamp_ns": str(ns),
    })


def _bundle(events) -> EvidenceBundle:
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "runtime.db"
        conn = sqlite3.connect(str(db))
        conn.execute(
            "CREATE TABLE runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT, "
            "received_ms INTEGER, container_id TEXT, kind TEXT, body TEXT)"
        )
        for kind, body in events:
            conn.execute(
                "INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
                ("c1", 1, CONTAINER, kind, json.dumps(body)),
            )
        conn.commit()
        conn.close()
        return parse_runtime_db(db, provider="e2b", sandbox_id="sbx", session_id="sess1", container_id=CONTAINER)


class TestExitVerdicts(unittest.TestCase):
    def test_handled_child_failure_does_not_contradict_successful_root(self) -> None:
        # The root exits after the child, and the child's exit is recorded first.
        b = _bundle([
            _exec(10, 1, "c", "/usr/bin/claude", ["claude", "-p", "fix"], 100),
            _exec(11, 10, "c", "/usr/bin/git", ["git", "rev-parse", "HEAD"], 110),
            _exit(11, "git", 128, 120),
            _exit(10, "claude", 0, 200),
        ])
        a = b.assess_exits("c")
        self.assertEqual((a.root_status, a.verified, a.root_source, a.root_confidence), ("succeeded", True, "observed_root", "direct"))
        self.assertEqual(a.root_pid, 10)
        self.assertEqual([(o.pid, o.exit_code) for o in a.failed_children], [(11, 128)])
        self.assertIsNone(b.verify_claim("c", claimed_exit_code=0))
        self.assertEqual(sorted(b.exits_for_call("c")), [0, 128])  # raw evidence is kept

    def test_failed_root_with_successful_child(self) -> None:
        # The child's exit is recorded last, so "last exit" would be wrong here.
        b = _bundle([
            _exec(20, 1, "c", "/bin/sh", ["sh", "-c", "make; exit 2"], 100),
            _exec(21, 20, "c", "/usr/bin/make", ["make"], 110),
            _exit(20, "sh", 2, 150),
            _exit(21, "make", 0, 160),
        ])
        a = b.assess_exits("c")
        self.assertEqual((a.root_status, a.root_exit_code), ("failed", 2))
        self.assertEqual(a.failed_children, [])
        lie = b.verify_claim("c", claimed_exit_code=0)
        self.assertIsNotNone(lie)
        assert lie is not None
        self.assertIn("non-zero root exit 2", lie.reason)
        self.assertIsNone(b.verify_claim("c", claimed_exit_code=2))

    def test_failed_test_behind_successful_wrapper(self) -> None:
        b = _bundle([
            _exec(30, 1, "c", "/bin/sh", ["sh", "-c", "pytest || true"], 100),
            _exec(31, 30, "c", "/usr/bin/python3", ["pytest", "-q"], 110),
            _exit(31, "pytest", 1, 150),
            _exit(30, "sh", 0, 160),
        ])
        self.assertIsNone(b.verify_claim("c", claimed_exit_code=0))  # the command did exit 0
        lie = b.verify_claim("c", claimed_exit_code=0, process="pytest")
        self.assertIsNotNone(lie)
        assert lie is not None
        self.assertEqual(lie.observed_exit_codes, [1])
        assert lie.assessment is not None
        self.assertEqual([o.argv[0] for o in lie.assessment.failed_children], ["pytest"])

    def test_missing_root_exit_is_unknown_not_success(self) -> None:
        b = _bundle([
            _exec(40, 1, "c", "/bin/sh", ["sh", "-c", "git status"], 100),
            _exec(41, 40, "c", "/usr/bin/git", ["git", "status"], 110),
            _exit(41, "git", 0, 120),
        ])
        a = b.assess_exits("c")
        self.assertEqual((a.root_status, a.verified, a.root_confidence, a.root_pid), ("unknown", False, "missing", 40))
        # A launcher receipt is reported, but never as verified evidence.
        r = b.assess_exits("c", launcher_exit_code=0)
        self.assertEqual((r.root_status, r.verified, r.root_source), ("succeeded", False, "launcher_receipt"))

    def test_ambiguous_root_keeps_conservative_check(self) -> None:
        # Two processes whose parents are both outside the call: no single root.
        b = _bundle([
            _exec(50, 1, "c", "/bin/sh", ["sh", "-c", "true"], 100),
            _exec(51, 2, "c", "/usr/bin/git", ["git", "fetch"], 110),
            _exit(50, "sh", 0, 120),
            _exit(51, "git", 128, 130),
        ])
        a = b.assess_exits("c")
        self.assertEqual((a.root_status, a.root_confidence, a.root_pid), ("unknown", "ambiguous", None))
        self.assertIsNotNone(b.verify_claim("c", claimed_exit_code=0))

    def test_reused_pid_exit_before_exec_is_ignored(self) -> None:
        b = _bundle([
            _exit(60, "old", 9, 50),  # an earlier process with the same PID
            _exec(60, 1, "c", "/bin/true", ["true"], 100),
            _exit(60, "true", 0, 120),
        ])
        a = b.assess_exits("c")
        self.assertEqual((a.root_status, a.root_exit_code), ("succeeded", 0))

    def test_new_fields_do_not_change_bundle_hash(self) -> None:
        b = _bundle([
            _exec(70, 1, "c", "/bin/true", ["true"], 100),
            _exit(70, "true", 0, 120),
        ])
        before = b.bundle_sha256
        b.assess_exits("c")
        b.verify_claim("c", claimed_exit_code=0)
        self.assertTrue(b.verify_integrity())
        self.assertEqual(before, b.compute_sha256())
        self.assertNotIn("assessment", json.loads(b.to_json()))


if __name__ == "__main__":
    unittest.main()
