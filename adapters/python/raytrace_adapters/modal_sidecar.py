"""L1 Perimeter transport for Modal's default `runtime="gvisor"` sandboxes.

Modal's default sandbox already runs inside gVisor, so `runsc` cannot nest and
`microvm.RayTraceSandbox` (which needs kernel visibility) cannot be used there.
That leaves the default sandbox -- the one you get from a plain
`modal.Sandbox.create()` -- with no evidence at all.

This module is the honest smaller answer: record from **outside** the agent
container, over Modal **Sidecars**, and label the result `L1`.

What "L1" means here, and what it does not:

  - `execs` / `exits` come from the outer exec wrapper running in the sidecar,
    host-side. The agent's own message is never the observation.
  - file-change facts come from a host-side workspace diff around the call.
  - network facts come from the caller's `outbound_proxy_url` egress log, and
    are **omitted** -- not guessed -- when no proxy is supplied.
  - `collector_healthy` is false when the sidecar health round-trip fails, so a
    broken perimeter shows up as degraded evidence instead of silently passing.

Nothing here claims kernel visibility. If you need `L2`, use
`modal.wrap_modal()` with `modal.Sandbox.create(..., runtime="vm")` instead.
"""
from __future__ import annotations

import base64
import json
import shlex
from typing import Any, Iterable

from .evidence import EvidenceBundle, ExecEvent, Fact, ProcessExit
from .transport import HostCommandResult

ASSURANCE_LEVEL = "L1"

#: Refuse anything that looks like a real microVM. `wrap_modal()` is the right
#: adapter for those, and silently downgrading to perimeter evidence would be
#: the exact overclaim this module exists to avoid.
_VM_RUNTIME = "vm"


class UnsupportedModalGvisorError(RuntimeError):
    """Raised when a sandbox is not the default gVisor runtime this adapter covers."""


class UnreachableSidecarError(RuntimeError):
    """Raised when the sidecar cannot be reached, so no host-side observation is possible."""


def _read_attr(obj: Any, *names: str, default: Any = None) -> Any:
    """Read the first attribute or mapping key that exists.

    Modal's Sandbox objects are pydantic-ish and differ across SDK versions; a
    fake double in the tests is a plain dict. Both should work.
    """
    for name in names:
        if isinstance(obj, dict) and name in obj:
            return obj[name]
        if hasattr(obj, name):
            return getattr(obj, name)
    return default


def _runtime_kind(sandbox: Any) -> str:
    return str(_read_attr(sandbox, "runtime", "runtime_kind", default="") or "").lower()


class ModalSidecarTransport:
    """Adapts a Modal sidecar handle to RayTrace's `SandboxTransport` protocol.

    The sidecar is the trust boundary: it lives outside the agent container, so
    a command that the agent edits cannot also edit the record of the command.
    `run_host()` therefore always goes through the sidecar, never through the
    agent container's own exec.
    """

    provider = "modal_gvisor"

    def __init__(self, sidecar: Any, *, sandbox_id: str | None = None) -> None:
        self._sidecar = sidecar
        self.sandbox_id = str(
            sandbox_id
            or _read_attr(sidecar, "sandbox_id", "object_id", default="unknown")
        )

    # -- health -----------------------------------------------------------

    def probe(self, *, timeout: int = 30) -> bool:
        """Round-trip through the sidecar. False means the perimeter is broken.

        Never raises: a broken perimeter is evidence of its own, and the caller
        records `collector_healthy=False` rather than losing the bundle.
        """
        try:
            res = self.run_host("printf raytrace-sidecar-ok", as_root=True, timeout=timeout)
        except Exception:
            return False
        return res.exit_code == 0 and res.stdout.strip().endswith("raytrace-sidecar-ok")

    # -- SandboxTransport -------------------------------------------------

    def run_host(self, command: str, *, as_root: bool = True, timeout: int = 180) -> HostCommandResult:
        """Run a command in the sidecar -- outside the agent container."""
        try:
            res = self._sidecar.exec(
                "bash",
                "-lc",
                command,
                timeout=timeout,
            )
        except Exception as err:  # pragma: no cover - provider SDK specific
            raise UnreachableSidecarError(f"sidecar exec failed: {err}") from err

        # Support both a blocking result object and Modal's proc-style handle:
        # wait(), then read stdout/stderr, with the real exit code.
        if hasattr(res, "wait"):
            res.wait()
            stdout = _read_attr(res, "stdout")
            stdout = stdout.read() if hasattr(stdout, "read") else (stdout or "")
            stderr = _read_attr(res, "stderr")
            stderr = stderr.read() if hasattr(stderr, "read") else (stderr or "")
            code = _read_attr(res, "returncode", "exit_code", default=-1)
        else:
            stdout = _read_attr(res, "stdout", default="") or ""
            stderr = _read_attr(res, "stderr", default="") or ""
            code = _read_attr(res, "exit_code", "returncode", default=-1)

        return HostCommandResult(
            exit_code=int(code if code is not None else -1),
            stdout=str(stdout or ""),
            stderr=str(stderr or ""),
        )

    def read_bytes(self, path: str) -> bytes:
        res = self.run_host(f"base64 -w0 {shlex.quote(path)}", as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(f"modal_gvisor read_bytes({path}) failed: {res.stderr}")
        return base64.b64decode(res.stdout.strip())

    def write_bytes(self, path: str, data: bytes) -> None:
        payload = base64.b64encode(data).decode("ascii")
        cmd = (
            "python3 -c \"import base64, pathlib; "
            f"p = pathlib.Path({path!r}); p.parent.mkdir(parents=True, exist_ok=True); "
            f"p.write_bytes(base64.b64decode({payload!r}))\""
        )
        res = self.run_host(cmd, as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(f"modal_gvisor write_bytes({path}) failed: {res.stderr}")


class GvisorPerimeterRecorder:
    """Records `execs`, `exits` and perimeter facts for a gVisor sandbox.

    Small on purpose: it holds no kernel assumptions. Every observation below
    comes from the sidecar, and anything the perimeter cannot see is left empty
    rather than filled in from the agent's own account.
    """

    def __init__(
        self,
        transport: ModalSidecarTransport,
        *,
        session_id: str,
        container_id: str = "",
        outbound_proxy_url: str | None = None,
        watched_paths: Iterable[str] = (),
        workspace: str = "/workspace",
    ) -> None:
        self.transport = transport
        self.session_id = session_id
        self.container_id = container_id
        self.outbound_proxy_url = outbound_proxy_url
        self.watched_paths = list(watched_paths)
        self.workspace = workspace
        self.execs: list[ExecEvent] = []
        self.exits: list[ProcessExit] = []
        self.facts: list[Fact] = []
        self._next_pid = 1000
        self._seq = 0

    # -- recording --------------------------------------------------------

    def run(self, call_id: str, command: str, *, timeout: int = 180) -> HostCommandResult:
        """Run `command` in the sidecar and record the wrapper's observation.

        The exit code recorded is the one the wrapper saw. It is never taken
        from the agent's own claim, which is what makes `verify_claim()` below
        meaningful.
        """
        pid = self._next_pid
        self._next_pid += 1
        self._seq += 1
        at_ns = str(self._seq)

        result = self.transport.run_host(command, as_root=True, timeout=timeout)

        self.execs.append(
            ExecEvent(
                pid=pid,
                ppid=None,
                call_id=call_id,
                session_id=self.session_id,
                exe=command.split()[0] if command.split() else "",
                argv=command.split(),
                at_ns=at_ns,
            )
        )
        self.exits.append(
            ProcessExit(
                pid=pid,
                process=None,
                exit_code=result.exit_code,
                signal=None,
                at_ns=at_ns,
            )
        )
        return result

    def record_file_facts(self, call_id: str, diff: str) -> None:
        """Turn a host-side diff into file-change facts.

        Called by the caller after diffing the workspace around a call. Lines
        that are not a file header are ignored, so a partial diff cannot invent
        files.
        """
        seen: set[str] = set()
        pending_delete: str | None = None
        for line in diff.splitlines():
            if line.startswith("--- "):
                target = line[4:].strip()
                # `--- a/path` may be the header of a removal; the `+++` line
                # that follows tells us which. Remember it until then.
                pending_delete = target[2:] if target.startswith("a/") else None
                continue
            if not line.startswith("+++ "):
                continue
            target = line[4:].strip()
            if target == "/dev/null":
                # `+++ /dev/null` closes a removal: keep it as a delete fact, so
                # a call cannot hide an unlink behind a diff that names it once.
                path, effect = pending_delete, "delete"
            else:
                path = target[2:] if target.startswith("b/") else target
                effect = "write"
            pending_delete = None
            if not path or path in seen:
                continue
            seen.add(path)
            self.facts.append(
                Fact(
                    fact_id=f"file-{len(self.facts) + 1}",
                    kind="file_write" if effect == "write" else "file_delete",
                    effect=effect,
                    path=path,
                    host=None,
                    ip=None,
                    port=None,
                    guard=None,
                    certainty="perimeter",
                    process=None,
                    command=None,
                    pid=None,
                    call_id=call_id,
                    count=1,
                    raw={"source": "host_side_diff"},
                )
            )

    def record_network_facts(self, call_id: str, entries: list[dict[str, Any]] | None) -> None:
        """Turn egress-proxy log entries into network facts.

        With no proxy -- or no entries -- nothing is recorded. Fabricating
        network facts from the agent's own tool calls is exactly what this
        adapter must not do.
        """
        if not self.outbound_proxy_url:
            return
        for entry in entries or []:
            host = entry.get("host")
            if not host:
                continue
            self.facts.append(
                Fact(
                    fact_id=f"net-{len(self.facts) + 1}",
                    kind="network_connect",
                    effect="connect",
                    path=None,
                    host=str(host),
                    ip=entry.get("ip"),
                    port=entry.get("port"),
                    guard=None,
                    certainty="perimeter",
                    process=None,
                    command=None,
                    pid=None,
                    call_id=call_id,
                    count=int(entry.get("count", 1)),
                    raw={"source": "egress_proxy"},
                )
            )

    # -- bundle -----------------------------------------------------------

    def bundle(self, *, collector_healthy: bool | None = None) -> EvidenceBundle:
        if collector_healthy is None:
            collector_healthy = self.transport.probe()
        return EvidenceBundle(
            provider=self.transport.provider,
            sandbox_id=self.transport.sandbox_id,
            session_id=self.session_id,
            container_id=self.container_id,
            assurance_level=ASSURANCE_LEVEL,
            collector_healthy=collector_healthy,
            event_counts={
                "execs": len(self.execs),
                "exits": len(self.exits),
                "facts": len(self.facts),
            },
            execs=list(self.execs),
            exits=list(self.exits),
            facts=list(self.facts),
        )


def wrap_modal_gvisor(
    sidecar: Any,
    *,
    sandbox_id: str | None = None,
    session_id: str,
    container_id: str = "",
    outbound_proxy_url: str | None = None,
    watched_paths: Iterable[str] = (),
    workspace: str = "/workspace",
    sandbox: Any = None,
) -> GvisorPerimeterRecorder:
    """Wrap a Modal **default gVisor** sandbox's sidecar with L1 recording.

    Pass `sandbox=` (the `modal.Sandbox`) as well when you have it, so the
    `runtime="vm"` guard can fire: a microVM should use `wrap_modal()` and get
    L2, and silently recording it as perimeter evidence would overclaim the
    other way.

    Transport, recorder and this function do **not** import `modal`. Pass a fake
    sidecar in tests and nothing provider-specific is needed.
    """
    if sandbox is not None:
        kind = _runtime_kind(sandbox)
        if kind == _VM_RUNTIME:
            raise UnsupportedModalGvisorError(
                "this sandbox is a Modal microVM (runtime='vm'); use "
                "modal.wrap_modal() to record it at L2 with kernel evidence, "
                "rather than downgrading it to L1 perimeter evidence here."
            )
        if sandbox_id is None:
            sandbox_id = str(_read_attr(sandbox, "object_id", default="unknown"))

    transport = ModalSidecarTransport(sidecar, sandbox_id=sandbox_id)
    return GvisorPerimeterRecorder(
        transport,
        session_id=session_id,
        container_id=container_id,
        outbound_proxy_url=outbound_proxy_url,
        watched_paths=watched_paths,
        workspace=workspace,
    )


def dump_bundle(bundle: EvidenceBundle) -> str:
    """Same JSON shape the other adapters emit, for the dashboard and tests."""
    return json.dumps(json.loads(bundle.to_json()), sort_keys=True)
