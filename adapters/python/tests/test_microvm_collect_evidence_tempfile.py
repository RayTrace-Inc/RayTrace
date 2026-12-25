"""Regression tests for collect_evidence() temporary SQLite DB handling."""
from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import RayTraceSandbox
from raytrace_adapters.evidence import ExecResult


def _make_runtime_db_bytes() -> bytes:
    """Create a minimal valid SQLite runtime.db byte payload."""
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
            tmp_path = tmp.name
        conn = sqlite3.connect(tmp_path)
        try:
            conn.execute(
                "CREATE TABLE runtime_events (id INTEGER PRIMARY KEY, container_id TEXT, kind TEXT, payload TEXT)"
            )
            conn.execute(
                "CREATE TABLE facts (id INTEGER PRIMARY KEY, fact_id TEXT, container_id TEXT, kind TEXT, at_ns TEXT, body TEXT)"
            )
            conn.execute(
                "INSERT INTO runtime_events (container_id, kind, payload) VALUES (?, ?, ?)",
                ("cid-1", "exec_succeeded", '{"pid": 42, "argv": ["echo", "ok"], "markers": {"RAYTRACE_CALL_ID": "c1"}}'),
            )
            conn.commit()
        finally:
            conn.close()
        return Path(tmp_path).read_bytes()
    finally:
        if tmp_path is not None and os.path.exists(tmp_path):
            os.unlink(tmp_path)


class _CollectTransport:
    provider = "fake"
    sandbox_id = "sb-win"

    def __init__(self, db_bytes: bytes) -> None:
        self._db_bytes = db_bytes

    def run_host(self, cmd: str, *, as_root: bool = False, timeout: int = 60) -> ExecResult:
        return ExecResult(call_id="c", command=cmd, exit_code=0, stdout="", stderr="")

    def write_bytes(self, path: str, data: bytes) -> None:
        pass

    def read_bytes(self, path: str) -> bytes:
        return self._db_bytes


class TestCollectEvidenceTempfile(unittest.TestCase):
    def test_collect_evidence_closes_tempfile_before_sqlite_and_cleans_up(self) -> None:
        db_bytes = _make_runtime_db_bytes()
        sb = RayTraceSandbox(_CollectTransport(db_bytes))
        sb.container_id = "cid-1"
        seen_paths: list[str] = []

        real_parse = sys.modules["raytrace_adapters.microvm"].parse_runtime_db

        def _spy_parse(db_path: Path | str, **kwargs):
            seen_paths.append(str(db_path))
            # On Windows, opening for exclusive rename/write fails if a handle is still open.
            with open(db_path, "r+b"):
                pass
            return real_parse(db_path, **kwargs)

        with mock.patch("raytrace_adapters.microvm.parse_runtime_db", side_effect=_spy_parse):
            bundle = sb.collect_evidence(settle_seconds=0)

        self.assertEqual(len(seen_paths), 1)
        self.assertFalse(os.path.exists(seen_paths[0]), "temp db file must be removed after collect_evidence()")
        self.assertEqual(bundle.event_counts.get("exec_succeeded"), 1)
        self.assertEqual(bundle.execs[0].pid, 42)

    def test_collect_evidence_cleans_up_tempfile_on_parse_error(self) -> None:
        sb = RayTraceSandbox(_CollectTransport(b"not-a-db"))
        sb.container_id = "cid-1"
        seen_paths: list[str] = []

        def _failing_parse(db_path: Path | str, **kwargs):
            seen_paths.append(str(db_path))
            raise sqlite3.OperationalError("boom")

        with mock.patch("raytrace_adapters.microvm.parse_runtime_db", side_effect=_failing_parse):
            with self.assertRaises(sqlite3.OperationalError):
                sb.collect_evidence(settle_seconds=0)

        self.assertEqual(len(seen_paths), 1)
        self.assertFalse(os.path.exists(seen_paths[0]), "temp db file must be removed even when parsing fails")


if __name__ == "__main__":
    unittest.main()
