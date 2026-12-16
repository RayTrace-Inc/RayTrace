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
class ProcessOutcome:
    """One process exec'd under a call, with the exit matched to it (if any)."""
    pid: int
    ppid: int | None
    exe: str
    argv: list[str]
    exit_code: int | None


@dataclass(frozen=True)
class ExitAssessment:
    """Separate verdicts for the root process of a call and its children.

    `root_status` is "succeeded", "failed" or "unknown". It is `verified` only
    when it comes from a kernel-observed exit of the identified root process.
    A launcher receipt (the host-side exit code) is reported in
    `launcher_exit_code` and never counts as verified evidence.
    """
    call_id: str
    root_status: str
    verified: bool
    root_source: str  # "observed_root" | "launcher_receipt" | "none"
    root_confidence: str  # "direct" | "sole_process" | "ambiguous" | "missing" | "no_processes"
    root_pid: int | None
    root_exit_code: int | None
    launcher_exit_code: int | None
    children: list[ProcessOutcome]
    failed_children: list[ProcessOutcome]
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Discrepancy:
    call_id: str
    claimed_exit_code: int
    observed_exit_codes: list[int]
    reason: str
    assessment: ExitAssessment | None = None


def _ns(value: str | None) -> int | None:
    try:
        return int(value) if value not in (None, "") else None
    except (TypeError, ValueError):
        return None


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

    def _process_outcomes(self, call_id: str) -> dict[int, ProcessOutcome]:
        """One outcome per PID exec'd under `call_id`.

        The parent comes from the PID's first exec event and the program from
        its last one (`sh -c` may exec into the real command). The exit is the
        first exit of that PID at or after its first exec, so an earlier process
        that reused the PID is not counted.
        """
        first: dict[int, ExecEvent] = {}
        last: dict[int, ExecEvent] = {}
        for e in self.execs:
            if e.call_id != call_id:
                continue
            first.setdefault(e.pid, e)
            last[e.pid] = e
        outcomes: dict[int, ProcessOutcome] = {}
        for pid, ev in first.items():
            start = _ns(ev.at_ns)
            code: int | None = None
            for x in self.exits:
                if x.pid != pid:
                    continue
                at = _ns(x.at_ns)
                if start is not None and at is not None and at < start:
                    continue
                code = _observed_exit_code(x)
                break
            outcomes[pid] = ProcessOutcome(
                pid=pid,
                ppid=ev.ppid,
                exe=last[pid].exe,
                argv=list(last[pid].argv),
                exit_code=code,
            )
        return outcomes

    def assess_exits(self, call_id: str, *, launcher_exit_code: int | None = None) -> ExitAssessment:
        """Give separate verdicts for the root process of `call_id` and its children.

        The root is the one process whose parent is outside the call's own
        processes. Exit order is never used to pick it. When the parent tree
        does not single out a root, or the root's exit was not recorded, the
        root status comes only from `launcher_exit_code` (if given) and is not
        marked verified.
        """
        outcomes = self._process_outcomes(call_id)
        pids = set(outcomes)
        known_roots = [p for p, o in outcomes.items() if o.ppid is not None and o.ppid not in pids]
        unknown_parent = [p for p, o in outcomes.items() if o.ppid is None]

        root_pid: int | None = None
        if not outcomes:
            confidence, reason = "no_processes", "no processes recorded for call_id"
        elif len(known_roots) == 1 and not unknown_parent:
            root_pid, confidence, reason = known_roots[0], "direct", "root identified by parent process"
        elif len(outcomes) == 1 and unknown_parent:
            root_pid, confidence, reason = unknown_parent[0], "sole_process", "only process recorded for call_id"
        else:
            candidates = sorted(set(known_roots) | set(unknown_parent))
            confidence, reason = "ambiguous", f"cannot single out the root process; candidates: {candidates}"

        root_exit = outcomes[root_pid].exit_code if root_pid is not None else None
        if root_pid is not None and root_exit is None:
            confidence, reason = "missing", f"no exit recorded for root pid {root_pid}"

        if root_exit is not None:
            status, source, verified = ("succeeded" if root_exit == 0 else "failed"), "observed_root", True
        elif launcher_exit_code is not None:
            status = "succeeded" if launcher_exit_code == 0 else "failed"
            source, verified = "launcher_receipt", False
            reason += "; status from launcher receipt only"
        else:
            status, source, verified = "unknown", "none", False

        children = [o for p, o in sorted(outcomes.items()) if p != root_pid]
        return ExitAssessment(
            call_id=call_id,
            root_status=status,
            verified=verified,
            root_source=source,
            root_confidence=confidence,
            root_pid=root_pid,
            root_exit_code=root_exit,
            launcher_exit_code=launcher_exit_code,
            children=children,
            failed_children=[o for o in children if o.exit_code not in (None, 0)],
            reason=reason,
        )

    def verify_claim(
        self, call_id: str, claimed_exit_code: int, *, process: str | None = None,
    ) -> Discrepancy | None:
        """Compare an agent's claimed exit code against kernel-observed exits.

        Without `process`, the claim is about the call's command. A verified
        root exit decides it, so a handled child failure does not contradict a
        successful root (the failure stays in `assessment.failed_children`).
        Without a verified root, any non-zero exit contradicts a claimed 0.

        With `process` (an executable name such as "pytest"), the claim is about
        the processes of that program under the call, root or child.
        """
        assessment = self.assess_exits(call_id)
        if process is not None:
            return self._verify_process_claim(call_id, claimed_exit_code, process, assessment)
        observed = self.exits_for_call(call_id)
        if not observed:
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=[],
                reason="no kernel process exits recorded for call_id",
                assessment=assessment,
            )
        if assessment.verified:
            if claimed_exit_code == assessment.root_exit_code:
                return None
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=observed,
                reason=(
                    f"agent claimed exit 0, kernel observed non-zero root exit "
                    f"{assessment.root_exit_code} (pid {assessment.root_pid})"
                    if claimed_exit_code == 0 else
                    f"agent claimed exit {claimed_exit_code}, kernel observed root exit "
                    f"{assessment.root_exit_code} (pid {assessment.root_pid})"
                ),
                assessment=assessment,
            )
        if claimed_exit_code == 0 and any(code != 0 for code in observed):
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=observed,
                reason=f"agent claimed exit 0, kernel observed non-zero exit(s): {observed}",
                assessment=assessment,
            )
        if claimed_exit_code not in observed:
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=observed,
                reason=f"agent claimed exit {claimed_exit_code}, kernel observed: {observed}",
                assessment=assessment,
            )
        return None

    def _verify_process_claim(
        self, call_id: str, claimed_exit_code: int, process: str, assessment: ExitAssessment,
    ) -> Discrepancy | None:
        def matches(o: ProcessOutcome) -> bool:
            names = {Path(o.exe).name} if o.exe else set()
            names.update(Path(a).name for a in o.argv[:1])
            return process in names

        procs = [o for o in self._process_outcomes(call_id).values() if matches(o)]
        observed = [o.exit_code for o in procs if o.exit_code is not None]
        if not observed:
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=[],
                reason=f"no kernel exit recorded for a {process!r} process under call_id",
                assessment=assessment,
            )
        if any(code != claimed_exit_code for code in observed):
            return Discrepancy(
                call_id=call_id,
                claimed_exit_code=claimed_exit_code,
                observed_exit_codes=observed,
                reason=f"agent claimed {process!r} exited {claimed_exit_code}, kernel observed: {observed}",
                assessment=assessment,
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
