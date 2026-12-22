"""Evidence data structures, tamper-evident hashing, and claim verification."""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
import hashlib
import json
import signal as _signal
import sqlite3
from pathlib import Path
from typing import Any, Literal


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
    process_start_ns: str | None = None


@dataclass(frozen=True)
class ProcessExit:
    pid: int
    process: str | None
    exit_code: int | None
    signal: int | str | None
    at_ns: str | None = None
    process_start_ns: str | None = None


def _process_identity(event: ExecEvent | ProcessExit) -> tuple[int, str | None]:
    return event.pid, event.process_start_ns


def _event_payload(event: ExecEvent | ProcessExit) -> dict[str, Any]:
    data = asdict(event)
    # Older bundles hashed records without a start timestamp.
    if event.process_start_ns is None:
        del data["process_start_ns"]
    return data


def _start_ns(value: Any) -> str | None:
    text = str(value)
    return text if text.isdecimal() and int(text) > 0 else None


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


@dataclass(frozen=True)
class ExitAssessment:
    call_id: str
    launcher_exit_code: int | None
    root_pid: int | None
    root_exit_code: int | None
    root_reason: str
    child_exits: tuple[ProcessExit, ...]
    unclassified_exits: tuple[ProcessExit, ...]

    @property
    def root_status(self) -> Literal["succeeded", "failed", "unknown"]:
        if self.root_exit_code is None:
            return "unknown"
        return "succeeded" if self.root_exit_code == 0 else "failed"

    @property
    def failed_children(self) -> tuple[ProcessExit, ...]:
        return tuple(event for event in self.child_exits
                     if _observed_exit_code(event) not in (None, 0))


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
            "execs": [_event_payload(e) for e in self.execs],
            "exits": [_event_payload(x) for x in self.exits],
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

    def exits_for_call(self, call_id: str) -> list[int]:
        """Return all observed process exit codes for PIDs exec'd under `call_id`."""
        pids = {e.pid for e in self.execs if e.call_id == call_id}
        codes: list[int] = []
        for x in self.exits:
            if x.pid not in pids:
                continue
            code = _observed_exit_code(x)
            if code is not None:
                codes.append(code)
        return codes

    def verify_claim(self, call_id: str, claimed_exit_code: int) -> Discrepancy | None:
        """Compare an agent's claimed exit code against kernel-observed exits."""
        observed = self.exits_for_call(call_id)
        assessment = self.assess_exits(call_id)
        if assessment.root_exit_code is not None:
            observed = [assessment.root_exit_code]
        return self._compare_claim(call_id, claimed_exit_code, observed)

    def to_json(self, indent: int = 2) -> str:
        data = self.canonical_payload()
        data["bundle_sha256"] = self.bundle_sha256
        return json.dumps(data, indent=indent, sort_keys=True)

    def assess_exits(self, call_id: str, launcher_exit_code: int | None = None) -> ExitAssessment:
        """Assess a recorded runsc root separately from its observed descendants.

        A root needs an explicit namespace-boundary parent (ppid 0), a unique
        process identity and a recorded exit. The launcher receipt is independent.
        Older recordings without an identity or a root remain unknown.
        """
        if not call_id:
            raise ValueError("call_id is required to assess exits")
        call_execs = [event for event in self.execs if event.call_id == call_id]
        identities = {_process_identity(event) for event in call_execs
                      if event.pid > 0 and event.process_start_ns is not None}
        # A PID/start-time pair is a process, even across re-exec. If another
        # call marker is seen on it, attribution is ambiguous for both calls.
        identities -= {_process_identity(event) for event in self.execs
                       if event.call_id != call_id}
        observed = tuple(event for event in self.exits
                         if _process_identity(event) in identities)
        roots = {_process_identity(event) for event in call_execs if event.ppid == 0}
        root_pid = None
        root_code = None
        children: tuple[ProcessExit, ...] = ()
        unclassified = observed
        reason = "missing or ambiguous recorded root identity"
        if len(roots) == 1 and roots <= identities:
            root = next(iter(roots))
            root_pid = root[0]
            root_events = [event for event in observed if _process_identity(event) == root]
            codes = {_observed_exit_code(event) for event in root_events}
            if not self.collector_healthy or not self.verify_integrity():
                reason = "collector unhealthy or bundle integrity invalid"
            elif len(codes) == 1 and None not in codes:
                root_code = next(iter(codes))
                reason = "kernel exit matched to recorded root pid and process start"
            else:
                reason = "missing or inconsistent recorded root exit"
            # Walk only unambiguous parent PIDs within the same call. A detached
            # or unrecorded path stays unclassified rather than becoming a child.
            pid_identities = {}
            for event in self.execs:
                identity = _process_identity(event)
                pid_identities.setdefault(identity[0], set()).add(identity)
            descendants = {root}
            while True:
                added = {_process_identity(event) for event in call_execs
                         if _process_identity(event) in identities
                         and event.ppid in pid_identities
                         and len(pid_identities[event.ppid]) == 1
                         and next(iter(pid_identities[event.ppid])) in descendants}
                if added <= descendants:
                    break
                descendants.update(added)
            children = tuple(event for event in observed
                             if _process_identity(event) in descendants - {root})
            unclassified = tuple(event for event in observed
                                 if _process_identity(event) not in descendants)
        return ExitAssessment(call_id, launcher_exit_code, root_pid, root_code,
                              reason, children, unclassified)

    def verify_root_claim(self, call_id: str, claimed_exit_code: int) -> Discrepancy | None:
        """Verify the recorded root, reporting unknown evidence as a discrepancy."""
        assessment = self.assess_exits(call_id)
        if assessment.root_exit_code is None:
            return Discrepancy(call_id, claimed_exit_code, [], assessment.root_reason)
        return self._compare_claim(call_id, claimed_exit_code, [assessment.root_exit_code])

    def verify_call_claim(self, call_id: str, claimed_exit_code: int) -> Discrepancy | None:
        """Retain the historical conservative comparison of all call exits."""
        if not call_id:
            raise ValueError("call_id is required to verify a claim")
        return self._compare_claim(call_id, claimed_exit_code, self.exits_for_call(call_id))

    def verify_process_claim(self, call_id: str, pid: int, claimed_exit_code: int) -> Discrepancy | None:
        """Verify a specific process only when its recorded identity is unambiguous."""
        if not call_id:
            raise ValueError("call_id is required to verify a claim")
        identities = {_process_identity(event) for event in self.execs
                      if event.call_id == call_id and event.pid == pid
                      and event.process_start_ns is not None}
        other = {_process_identity(event) for event in self.execs if event.call_id != call_id}
        observed = []
        if len(identities) == 1 and not identities & other and self.collector_healthy and self.verify_integrity():
            codes = {_observed_exit_code(event) for event in self.exits
                     if _process_identity(event) in identities}
            if len(codes) == 1 and None not in codes:
                observed = [next(iter(codes))]
        if not observed:
            return Discrepancy(call_id, claimed_exit_code, [],
                               "no unambiguous kernel process exit recorded for pid")
        return self._compare_claim(call_id, claimed_exit_code, observed)

    @staticmethod
    def _compare_claim(call_id: str, claimed_exit_code: int, observed: list[int]) -> Discrepancy | None:
        if not observed:
            return Discrepancy(call_id, claimed_exit_code, [],
                               "no kernel process exits recorded for call_id")
        if claimed_exit_code == 0 and any(code != 0 for code in observed):
            return Discrepancy(call_id, claimed_exit_code, observed,
                               f"agent claimed exit 0, kernel observed non-zero exit(s): {observed}")
        if claimed_exit_code not in observed:
            return Discrepancy(call_id, claimed_exit_code, observed,
                               f"agent claimed exit {claimed_exit_code}, kernel observed: {observed}")
        return None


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
                            process_start_ns=_start_ns(payload.get("process_start_ns")),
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
                            process_start_ns=_start_ns(payload.get("process_start_ns")),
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
