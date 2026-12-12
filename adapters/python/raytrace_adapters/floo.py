"""Thin Floo transport adapter for RayTrace L2 Guest-Kernel evidence capture.

Floo sandboxes run commands in an isolated micro-VM (commands run as root),
and the ``floo-sandbox`` Python SDK mirrors Modal's ``Sandbox`` API, so this
adapter follows the Modal one. Requires ``FLOO_API_KEY`` in the environment
for the SDK to create the sandbox; wrapping an existing sandbox needs no key.
"""
from __future__ import annotations

import base64
import shlex
from typing import Any, Iterable

from .microvm import RayTraceSandbox
from .transport import HostCommandResult


class UnsupportedFlooRuntimeError(RuntimeError):
    """Raised when a Floo sandbox reports a gVisor kernel (nested runsc cannot run)."""


class FlooTransport:
    """Adapts a floo_sandbox.Sandbox instance to RayTrace's SandboxTransport protocol."""

    provider = "floo"

    def __init__(self, sandbox: Any) -> None:
        self._sbx = sandbox
        self.sandbox_id = str(getattr(sandbox, "object_id", "unknown"))

    def run_host(self, command: str, *, as_root: bool = True, timeout: int = 180) -> HostCommandResult:
        # Floo sandboxes run commands as root inside the micro-VM
        proc = self._sbx.exec("bash", "-lc", command, timeout=timeout)
        proc.wait()
        stdout = proc.stdout.read() or ""
        stderr = proc.stderr.read() or ""
        return HostCommandResult(
            exit_code=int(proc.returncode if proc.returncode is not None else -1),
            stdout=stdout,
            stderr=stderr,
        )

    def read_bytes(self, path: str) -> bytes:
        res = self.run_host(f"base64 -w0 {shlex.quote(path)}", as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(f"Floo read_bytes({path}) failed: {res.stderr}")
        return base64.b64decode(res.stdout.strip())

    def write_bytes(self, path: str, data: bytes) -> None:
        b64 = base64.b64encode(data).decode("ascii")
        cmd = (
            f"python3 -c \"import base64, pathlib; "
            f"p = pathlib.Path({path!r}); p.parent.mkdir(parents=True, exist_ok=True); "
            f"p.write_bytes(base64.b64decode({b64!r}))\""
        )
        res = self.run_host(cmd, as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(f"Floo write_bytes({path}) failed: {res.stderr}")


def wrap_floo(
    sandbox: Any,
    *,
    workspace: str = "/workspace",
    watched_paths: Iterable[str] = (),
    restricted_paths: Iterable[str] = (),
    strip_sudo: bool = False,
    auto_start: bool = True,
) -> RayTraceSandbox:
    """Wrap a Floo micro-VM sandbox with RayTrace L2 recording."""
    transport = FlooTransport(sandbox)
    probe = transport.run_host("uname -r", as_root=True, timeout=30)
    kernel = probe.stdout.strip().lower()
    if "gvisor" in kernel:
        raise UnsupportedFlooRuntimeError(
            f"Floo sandbox {transport.sandbox_id} is running on kernel '{probe.stdout.strip()}' "
            f"(gVisor). Nested runsc requires a guest kernel, as in a Floo micro-VM sandbox."
        )
    rt = RayTraceSandbox(
        transport,
        workspace=workspace,
        watched_paths=watched_paths,
        restricted_paths=restricted_paths,
        strip_sudo=strip_sudo,
        assurance_level="L2",
    )
    if auto_start:
        rt.start()
    return rt
