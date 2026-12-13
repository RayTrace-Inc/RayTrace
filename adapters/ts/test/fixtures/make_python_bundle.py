"""Builds runtime.db from runtime-rows.json and seals it with the *Python* adapter.

Writes python-sealed-bundle.json next to this file. Run from adapters/ts:
    python3 test/fixtures/make_python_bundle.py
The TypeScript tests must reproduce this bundle byte for byte.
"""
from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "python"))
from raytrace_adapters import parse_runtime_db  # noqa: E402


def build_db(path: Path, spec: dict) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT, received_ms INTEGER, container_id TEXT, kind TEXT, body TEXT)")
    conn.execute("CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT, container_id TEXT, kind TEXT, at_ns TEXT, received_ms INTEGER, body TEXT)")
    for ev in spec["runtime_events"]:
        conn.execute("INSERT INTO runtime_events(connection, received_ms, container_id, kind, body) VALUES(?,?,?,?,?)",
                     ("c1", 1, ev["container_id"], ev["kind"], json.dumps(ev["body"])))
    for f in spec["facts"]:
        conn.execute("INSERT INTO facts(fact_id, container_id, kind, at_ns, received_ms, body) VALUES(?,?,?,?,?,?)",
                     (f["fact_id"], f["container_id"], f["kind"], f["at_ns"], 1, json.dumps(f["body"])))
    conn.commit()
    conn.close()


def main() -> None:
    spec = json.loads((HERE / "runtime-rows.json").read_text(encoding="utf-8"))
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "python-sealed-bundle.json"
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "runtime.db"
        build_db(db, spec)
        bundle = parse_runtime_db(db, provider="e2b", sandbox_id="sbx-fixture", session_id="sess-ts",
                                  container_id=spec["container_id"], assurance_level="L2", collector_healthy=True)
    out.write_text(bundle.to_json(indent=2) + "\n", encoding="utf-8", newline="\n")
    print(bundle.bundle_sha256)


if __name__ == "__main__":
    main()
