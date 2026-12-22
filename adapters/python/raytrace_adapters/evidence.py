"""Evidence data structures, tamper-evident hashing, and claim verification."""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
import hashlib
import json
import signal as _signal
import sqlite3
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class ExecResult:
    call_id: str
    command: str
    exit_code: int
    stdout: str
    stderr: str


@dataclass(frozen=True)
class ExecEvent:
    pid: int
    ppid: int | None
    call_id: str | None
    session_id: str | None
    exe: str
    argv: list[str]
    at_ns: str | None = None


@dataclass(frozen=True)
class ProcessExit:
    pid: int
    process: str | None
    exit_code: int | None
    signal: int | str | None
    at_ns: str | None = None


def _signal_number(sig: int | str | None) -> int | None:
    if isinstance(sig, int) and not isinstance(sig, bool):
        return sig if sig > 0 else None
    if isinstance(sig, str) and sig.strip():
        text = sig.strip()
        if text.isdigit():
            val = int(text)
            return val if val > 0 else None
        name = text.upper()
        if not name.startswith("SIG"):
            name = f"SIG{name}"
        member = getattr(_signal.Signals, name, None)
        return int(member.value) if member is not None else None
    return None


def _observed_exit_code(exit_ev: ProcessExit) -> int | None:
    if exit_ev.exit_code is not None:
        return exit_ev.exit_code
    sig = _signal_number(exit_ev.signal)
    return 128 + sig if sig is not None else None


@dataclass(frozen=True)
class Fact:
    fact_id: str
    kind: str
    effect: str | None
    path: str | None
    host: str | None
    ip: str | None
    port: int | None
    guard: str | None
    certainty: str | None
    process: str | None
    command: str | None
    pid: int | None
    call_id: str | None
    count: int
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Discrepancy:
    call_id: str
    claimed_exit_code: int
    observed_exit_codes: list[int]
    reason: str


@dataclass
class EvidenceBundle:
    provider: str
    sandbox_id: str
    session_id: str
    container_id: str
    assurance_level: str
    collector_healthy: bool
    event_counts: dict[str, int]
    execs: list[ExecEvent]
    exits: list[ProcessExit]
    facts: list[Fact]
    bundle_sha256: str = ""

    def __post_init__(self) -> None:
        if not self.bundle_sha256:
            self.bundle_sha256 = self.compute_sha256()

    def canonical_payload(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "sandbox_id": self.sandbox_id,
            "session_id": self.session_id,
            "container_id": self.container_id,
            "assurance_level": self.assurance_level,
            "collector_healthy": self.collector_healthy,
            "event_counts": self.event_counts,
            "execs": [asdict(e) for e in self.execs],
            "exits": [asdict(x) for x in self.exits],
            "facts": [
                {k: v for k, v in asdict(f).items() if k != "raw"}
                for f in self.facts
            ],
        }

    def compute_sha256(self) -> str:
        blob = json.dumps(self.canonical_payload(), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(blob).hexdigest()

    def verify_integrity(self) -> bool:
        return self.bundle_sha256 == self.compute_sha256()

    def exits_for_call(self, call_id: str | None) -> list[int]:
        """Return all observed process exit codes for PIDs exec'd under `call_id`."""
        if not call_id:
            return []
        pids = {e.pid for e in self.execs if e.call_id == call_id}
        codes: list[int] = []
        for x in self.exits:
            if x.pid not in pids:
                continue
            code = _observed_exit_code(x)
            if code is not None:
                codes.append(code)
        return codes

    def verify_claim(self, call_id: str | None, claimed_exit_code: int) -> Discrepancy | None:
        """Compare an agent's claimed exit code against kernel-observed exits."""
        if not call_id:
            raise ValueError("call_id is required to verify a claim")
        observed = self.exits_for_call(call_id)
        if not observed:
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=[],
                reason="no kernel process exits recorded for call_id",
            )
        if claimed_exit_code == 0 and any(code != 0 for code in observed):
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=observed,
                reason=f"agent claimed exit 0, kernel observed non-zero exit(s): {observed}",
            )
        if claimed_exit_code not in observed:
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=observed,
                reason=f"agent claimed exit {claimed_exit_code}, kernel observed: {observed}",
            )
        return None

    def to_json(self, indent: int = 2) -> str:
        data = self.canonical_payload()
        data["bundle_sha256"] = self.bundle_sha256
        return json.dumps(data, indent=indent, sort_keys=True)


def parse_runtime_db(
    db_path: Path | str,
    *,
    provider: str,
    sandbox_id: str,
    session_id: str,
    container_id: str,
    assurance_level: str = "L2",
    collector_healthy: bool = True,
) -> EvidenceBundle:
    """Parse a collector.py SQLite runtime.db into a normalized EvidenceBundle."""
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        event_counts: dict[str, int] = {}
        execs: list[ExecEvent] = []
        exits: list[ProcessExit] = []
        facts: list[Fact] = []

        if "runtime_events" in tables:
            cols = {
                row[1]
                for row in conn.execute("PRAGMA table_info(runtime_events)").fetchall()
            }
            payload_col = "payload" if "payload" in cols else ("body" if "body" in cols else None)
            rows = conn.execute("SELECT * FROM runtime_events ORDER BY id ASC").fetchall()
            for row in rows:
                d = dict(row)
                kind = d.get("kind") or "unknown"
                payload: dict[str, Any] = {}
                if payload_col and d.get(payload_col):
                    try:
                        payload = json.loads(d[payload_col])
                    except (TypeError, ValueError):
                        payload = {}
                cid = d.get("container_id") or payload.get("container_id") or ""
                if container_id and cid and cid != container_id:
                    continue
                event_counts[kind] = event_counts.get(kind, 0) + 1
                if kind == "exec_succeeded":
                    markers = payload.get("markers") or {}
                    argv = payload.get("argv") or []
                    if isinstance(argv, str):
                        try:
                            argv = json.loads(argv)
                        except ValueError:
                            argv = [argv]
                    execs.append(
                        ExecEvent(
                            pid=int(payload.get("pid") or d.get("pid") or 0),
                            ppid=payload.get("ppid"),
                            call_id=markers.get("RAYTRACE_CALL_ID") or payload.get("call_id"),
                            session_id=markers.get("RAYTRACE_SESSION") or payload.get("session_id"),
                            exe=str(payload.get("executable") or payload.get("exe") or payload.get("pathname") or ""),
                            argv=[str(a) for a in argv],
                            at_ns=str(payload.get("timestamp_ns") or payload.get("time_ns") or d.get("at_ns") or ""),
                        )
                    )
                elif kind == "process_exit":
                    exits.append(
                        ProcessExit(
                            pid=int(payload.get("pid") or d.get("pid") or 0),
                            process=payload.get("process_name") or payload.get("proc"),
                            exit_code=payload.get("exit_code"),
                            signal=payload.get("signal"),
                            at_ns=str(payload.get("timestamp_ns") or payload.get("time_ns") or d.get("at_ns") or ""),
                        )
                    )

        if "facts" in tables:
            rows = conn.execute("SELECT fact_id, container_id, kind, at_ns, body FROM facts ORDER BY id ASC").fetchall()
            for row in rows:
                cid = row["container_id"] or ""
                if container_id and cid and cid != container_id:
                    continue
                try:
                    body = json.loads(row["body"])
                except (TypeError, ValueError):
                    body = {}
                facts.append(
                    Fact(
                        fact_id=str(row["fact_id"]),
                        kind=str(body.get("kind") or row["kind"]),
                        effect=body.get("effect"),
                        path=body.get("path"),
                        host=body.get("host"),
                        ip=body.get("ip"),
                        port=body.get("port"),
                        guard=body.get("guard"),
                        certainty=body.get("certainty"),
                        process=body.get("process"),
                        command=body.get("command"),
                        pid=body.get("pid"),
                        call_id=body.get("call_id"),
                        count=int(body.get("count") or 1),
                        raw=body,
                    )
                )

        return EvidenceBundle(
            provider=provider,
            sandbox_id=sandbox_id,
            session_id=session_id,
            container_id=container_id,
            assurance_level=assurance_level,
            collector_healthy=collector_healthy,
            event_counts=event_counts,
            execs=execs,
            exits=exits,
            facts=facts,
        )
    finally:
        conn.close()
