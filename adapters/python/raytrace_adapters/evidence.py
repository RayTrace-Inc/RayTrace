"""Evidence data structures, tamper-evident hashing, and claim verification."""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
import hashlib
import json
import re
import signal as _signal
import sqlite3
from pathlib import Path
from typing import Any, Literal

_START_NS_RE = re.compile(r"^[1-9][0-9]*$")
_OPTIONAL_EXEC_EXIT_FIELDS = (
    "process_start_ns",
    "start_time_source",
    "start_time_clock",
    "start_time_unit",
    "lifetime_id",
)


@dataclass(frozen=True)
class ExecResult:
    call_id: str
    command: str
    exit_code: int
    stdout: str
    stderr: str


def _normalize_start_ns(value: Any) -> str | None:
    """Return a canonical positive decimal nanosecond string, or None if missing/invalid."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return str(value) if value > 0 else None
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not _START_NS_RE.fullmatch(text):
        return None
    return text


def _pick_first_present(mapping: dict[str, Any], keys: tuple[str, ...]) -> Any:
    """Return the value for the first key present with a non-None value (preserving falsy 0)."""
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return None


def _process_identity_key(pid: int, start_ns: str | None) -> tuple[int, str] | None:
    """Return a strict (pid, process_start_ns) key, or None when PID or start time is invalid."""
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None
    norm = _normalize_start_ns(start_ns)
    if norm is None:
        return None
    return (pid, norm)


def _clocks_compatible(exec_clock: str | None, exit_clock: str | None) -> bool:
    """Return False when both events name known clocks that disagree."""
    if not exec_clock or not exit_clock:
        return True
    if exec_clock == "unknown" or exit_clock == "unknown":
        return True
    return exec_clock == exit_clock


def _serialize_record(item: ExecEvent | ProcessExit) -> dict[str, Any]:
    """Serialize ExecEvent/ProcessExit while omitting unset optional identity fields.

    Omitting unset optional fields keeps SHA-256 digests of legacy bundles unchanged.
    """
    data = asdict(item)
    for key in _OPTIONAL_EXEC_EXIT_FIELDS:
        if data.get(key) is None:
            data.pop(key, None)
    return data


def _extract_start_metadata(payload: dict[str, Any], row: dict[str, Any]) -> tuple[str | None, str | None, str | None, str | None]:
    """Extract (process_start_ns, source, clock, unit) without substituting event timestamps."""
    raw_start = _pick_first_present(payload, ("process_start_ns", "start_time_ns"))
    if raw_start is None:
        raw_start = _pick_first_present(row, ("process_start_ns", "start_time_ns"))
    start_ns = _normalize_start_ns(raw_start)
    if start_ns is None:
        return (None, None, None, None)

    explicit_source = payload.get("start_time_source")
    explicit_clock = payload.get("start_time_clock")
    explicit_unit = payload.get("start_time_unit")
    if payload.get("source") == "gvisor_seccheck":
        return (
            start_ns,
            explicit_source or "gvisor_seccheck.thread_group_start_time",
            explicit_clock or "realtime",
            explicit_unit or "ns",
        )
    return (
        start_ns,
        str(explicit_source) if explicit_source else "unknown",
        str(explicit_clock) if explicit_clock else "unknown",
        str(explicit_unit) if explicit_unit else "ns",
    )


def _format_lifetime_id(
    *,
    provider: str,
    sandbox_id: str,
    session_id: str,
    container_id: str,
    pid: int,
    process_start_ns: str | None,
) -> str | None:
    """Build a deterministic sandbox- and recording-scoped process lifetime identifier."""
    key = _process_identity_key(pid, process_start_ns)
    if key is None:
        return None
    norm_pid, norm_start = key
    return f"{provider}:{sandbox_id}:{session_id}:{container_id}:{norm_pid}:{norm_start}"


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
    start_time_source: str | None = None
    start_time_clock: str | None = None
    start_time_unit: str | None = None
    lifetime_id: str | None = None


@dataclass(frozen=True)
class ProcessExit:
    pid: int
    process: str | None
    exit_code: int | None
    signal: int | str | None
    at_ns: str | None = None
    process_start_ns: str | None = None
    start_time_source: str | None = None
    start_time_clock: str | None = None
    start_time_unit: str | None = None
    lifetime_id: str | None = None


def _process_identity(event: ExecEvent | ProcessExit) -> tuple[int, str | None]:
    return event.pid, event.process_start_ns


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
class UnknownClaim:
    """Insufficient evidence, distinct from an observed contradiction."""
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
            "execs": [_serialize_record(e) for e in self.execs],
            "exits": [_serialize_record(x) for x in self.exits],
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

    def process_lifetime_id(self, pid: int, process_start_ns: str | None) -> str | None:
        """Return a sandbox- and recording-scoped lifetime ID, or None when start time is unknown."""
        return _format_lifetime_id(
            provider=self.provider,
            sandbox_id=self.sandbox_id,
            session_id=self.session_id,
            container_id=self.container_id,
            pid=pid,
            process_start_ns=process_start_ns,
        )

    def _matched_exits(self, call_id: str) -> tuple[list[ProcessExit], str]:
        """Use one lifetime join for root, process and call-level judgments."""
        if not call_id:
            return [], "no_exec"
        records = [e for e in self.execs if e.call_id == call_id]
        if not records:
            return [], "no_exec"
        identities: dict[tuple[int, str], list[ExecEvent]] = {}
        missing = False
        for e in records:
            key = _process_identity_key(e.pid, e.process_start_ns)
            if key is None:
                missing = True
            else:
                identities.setdefault(key, []).append(e)
        if not identities:
            return [], "unknown_missing_exec_start"
        # A re-exec with another marker cannot transfer a verdict across calls.
        # One with no marker names no other call: `env RAYTRACE_CALL_ID=x cmd`
        # records an unmarked `env` before the same process becomes `cmd`.
        other = {_process_identity(e) for e in self.execs if e.call_id and e.call_id != call_id}
        shared = identities.keys() & other
        pids = {pid for pid, _ in identities}
        matched = []
        issue = "ambiguous_call_marker" if shared else None
        seen = set()
        for x in self.exits:
            key = _process_identity_key(x.pid, x.process_start_ns)
            if key is None:
                if x.pid in pids:
                    issue = "ambiguous_exit_missing_start"
                continue
            if key not in identities or key in shared:
                continue
            if x.start_time_unit not in (None, "ns") or any(
                e.start_time_unit not in (None, "ns") or
                not _clocks_compatible(e.start_time_clock, x.start_time_clock)
                for e in identities[key]
            ):
                issue = "ambiguous_clock_mismatch"
                continue
            matched.append(x)
            if _observed_exit_code(x) is not None:
                seen.add(key)
        if not matched:
            return [], issue or "no_exit"
        if missing or issue or seen != identities.keys():
            return matched, "partial_unknown_identity"
        return matched, "known"

    def identity_status_for_call(self, call_id: str) -> str:
        return self._matched_exits(call_id)[1]

    def exits_for_call(self, call_id: str | None) -> list[int]:
        if not call_id:
            return []
        matched, _ = self._matched_exits(call_id)
        return [code for x in matched if (code := _observed_exit_code(x)) is not None]

    def verify_claim(self, call_id: str | None, claimed_exit_code: int) -> Discrepancy | UnknownClaim | None:
        """Prefer a recorded root. Never substitute a child for an unresolved root."""
        if not call_id:
            raise ValueError("call_id is required to verify a claim")
        if any(e.call_id == call_id and e.ppid == 0 for e in self.execs):
            return self.verify_root_claim(call_id, claimed_exit_code)
        return self.verify_call_claim(call_id, claimed_exit_code)

    def to_json(self, indent: int = 2) -> str:
        data = self.canonical_payload()
        data["bundle_sha256"] = self.bundle_sha256
        return json.dumps(data, indent=indent, sort_keys=True)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "EvidenceBundle":
        """Reload a bundle dict (including legacy exports without process start fields)."""
        execs = [
            ExecEvent(
                pid=int(e["pid"]),
                ppid=e.get("ppid"),
                call_id=e.get("call_id"),
                session_id=e.get("session_id"),
                exe=str(e.get("exe", "")),
                argv=[str(a) for a in e.get("argv", [])],
                at_ns=e.get("at_ns"),
                process_start_ns=_normalize_start_ns(e.get("process_start_ns")),
                start_time_source=e.get("start_time_source"),
                start_time_clock=e.get("start_time_clock"),
                start_time_unit=e.get("start_time_unit"),
                lifetime_id=e.get("lifetime_id"),
            )
            for e in data.get("execs", [])
        ]
        exits = [
            ProcessExit(
                pid=int(x["pid"]),
                process=x.get("process"),
                exit_code=x.get("exit_code"),
                signal=x.get("signal"),
                at_ns=x.get("at_ns"),
                process_start_ns=_normalize_start_ns(x.get("process_start_ns")),
                start_time_source=x.get("start_time_source"),
                start_time_clock=x.get("start_time_clock"),
                start_time_unit=x.get("start_time_unit"),
                lifetime_id=x.get("lifetime_id"),
            )
            for x in data.get("exits", [])
        ]
        facts = [
            Fact(
                fact_id=str(f["fact_id"]),
                kind=str(f["kind"]),
                effect=f.get("effect"),
                path=f.get("path"),
                host=f.get("host"),
                ip=f.get("ip"),
                port=f.get("port"),
                guard=f.get("guard"),
                certainty=f.get("certainty"),
                process=f.get("process"),
                command=f.get("command"),
                pid=f.get("pid"),
                call_id=f.get("call_id"),
                count=int(f.get("count", 1)),
                raw=dict(f.get("raw") or {}),
            )
            for f in data.get("facts", [])
        ]
        return cls(
            provider=str(data["provider"]),
            sandbox_id=str(data["sandbox_id"]),
            session_id=str(data["session_id"]),
            container_id=str(data["container_id"]),
            assurance_level=str(data["assurance_level"]),
            collector_healthy=bool(data["collector_healthy"]),
            event_counts=dict(data.get("event_counts") or {}),
            execs=execs,
            exits=exits,
            facts=facts,
            bundle_sha256=str(data.get("bundle_sha256") or ""),
        )

    @classmethod
    def from_json(cls, raw: str) -> "EvidenceBundle":
        """Reload a serialized EvidenceBundle JSON string without losing nanosecond precision."""
        return cls.from_dict(json.loads(raw))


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
                       if event.call_id and event.call_id != call_id}
        matched, _ = self._matched_exits(call_id)
        observed = tuple(matched)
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

    def verify_root_claim(self, call_id: str, claimed_exit_code: int) -> Discrepancy | UnknownClaim | None:
        """Verify the recorded root, returning UnknownClaim for unavailable evidence."""
        assessment = self.assess_exits(call_id)
        if assessment.root_exit_code is None:
            return UnknownClaim(call_id, claimed_exit_code, [], assessment.root_reason)
        return self._compare_claim(call_id, claimed_exit_code, [assessment.root_exit_code])

    def verify_call_claim(self, call_id: str, claimed_exit_code: int) -> Discrepancy | UnknownClaim | None:
        """Retain the historical conservative comparison of all call exits."""
        if not call_id:
            raise ValueError("call_id is required to verify a claim")
        if not self.collector_healthy or not self.verify_integrity():
            return UnknownClaim(call_id, claimed_exit_code, [], "unhealthy or invalid evidence")
        matched, status = self._matched_exits(call_id)
        observed = [code for x in matched if (code := _observed_exit_code(x)) is not None]
        if status != "known":
            reasons = {
                "unknown_missing_exec_start": "process start identity missing/unknown for call_id",
                "ambiguous_exit_missing_start": "matching PID exit missing process_start_ns",
                "ambiguous_clock_mismatch": "exec and exit clocks disagree or units differ",
            }
            return UnknownClaim(call_id, claimed_exit_code, observed, reasons.get(status, status))
        return self._compare_claim(call_id, claimed_exit_code, observed)

    def verify_process_claim(self, call_id: str, pid: int, claimed_exit_code: int) -> Discrepancy | UnknownClaim | None:
        """Verify a specific process only when its recorded identity is unambiguous."""
        if not call_id:
            raise ValueError("call_id is required to verify a claim")
        identities = {_process_identity(event) for event in self.execs
                      if event.call_id == call_id and event.pid == pid
                      and event.process_start_ns is not None}
        other = {_process_identity(event) for event in self.execs if event.call_id and event.call_id != call_id}
        observed = []
        if len(identities) == 1 and not identities & other and self.collector_healthy and self.verify_integrity():
            matched, _ = self._matched_exits(call_id)
            codes = {_observed_exit_code(event) for event in matched
                     if _process_identity(event) in identities}
            if len(codes) == 1 and None not in codes:
                observed = [next(iter(codes))]
        if not observed:
            return UnknownClaim(call_id, claimed_exit_code, [],
                               "no unambiguous kernel process exit recorded for pid")
        return self._compare_claim(call_id, claimed_exit_code, observed)

    @staticmethod
    def _compare_claim(call_id: str, claimed_exit_code: int, observed: list[int]) -> Discrepancy | UnknownClaim | None:
        if not observed:
            return UnknownClaim(call_id, claimed_exit_code, [],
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
                start_ns, start_source, start_clock, start_unit = _extract_start_metadata(payload, d)
                if kind == "exec_succeeded":
                    markers = payload.get("markers") or {}
                    argv = payload.get("argv") or []
                    if isinstance(argv, str):
                        try:
                            argv = json.loads(argv)
                        except ValueError:
                            argv = [argv]
                    pid = int(payload.get("pid") or d.get("pid") or 0)
                    execs.append(
                        ExecEvent(
                            pid=pid,
                            ppid=payload.get("ppid"),
                            call_id=markers.get("RAYTRACE_CALL_ID") or payload.get("call_id"),
                            session_id=markers.get("RAYTRACE_SESSION") or payload.get("session_id"),
                            exe=str(payload.get("executable") or payload.get("exe") or payload.get("pathname") or ""),
                            argv=[str(a) for a in argv],
                            at_ns=str(payload.get("timestamp_ns") or payload.get("time_ns") or d.get("at_ns") or ""),
                            process_start_ns=start_ns,
                            start_time_source=start_source,
                            start_time_clock=start_clock,
                            start_time_unit=start_unit,
                            lifetime_id=_format_lifetime_id(
                                provider=provider,
                                sandbox_id=sandbox_id,
                                session_id=session_id,
                                container_id=container_id,
                                pid=pid,
                                process_start_ns=start_ns,
                            ),
                        )
                    )
                elif kind == "process_exit":
                    pid = int(payload.get("pid") or d.get("pid") or 0)
                    exits.append(
                        ProcessExit(
                            pid=pid,
                            process=payload.get("process_name") or payload.get("proc"),
                            exit_code=payload.get("exit_code"),
                            signal=payload.get("signal"),
                            at_ns=str(payload.get("timestamp_ns") or payload.get("time_ns") or d.get("at_ns") or ""),
                            process_start_ns=start_ns,
                            start_time_source=start_source,
                            start_time_clock=start_clock,
                            start_time_unit=start_unit,
                            lifetime_id=_format_lifetime_id(
                                provider=provider,
                                sandbox_id=sandbox_id,
                                session_id=session_id,
                                container_id=container_id,
                                pid=pid,
                                process_start_ns=start_ns,
                            ),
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
