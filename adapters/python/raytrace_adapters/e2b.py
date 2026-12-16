"""Thin E2B transport adapter for RayTrace L2 Guest-Kernel evidence capture."""
from __future__ import annotations

import base64
import posixpath
import shlex
from typing import Any, Iterable

from .microvm import RayTraceSandbox
from .transport import HostCommandResult


class E2BTransport:
    """Adapts an e2b.Sandbox instance to RayTrace's SandboxTransport protocol."""

    provider = "e2b"

    def __init__(self, sandbox: Any) -> None:
        self._sbx = sandbox
        self.sandbox_id = str(getattr(sandbox, "sandbox_id", "unknown"))

    def run_host(self, command: str, *, as_root: bool = True, timeout: int = 180) -> HostCommandResult:
        user = "root" if as_root else "user"
        try:
            res = self._sbx.commands.run(command, user=user, timeout=timeout)
            return HostCommandResult(
                exit_code=int(res.exit_code),
                stdout=res.stdout or "",
                stderr=res.stderr or "",
            )
        except Exception as err:
            # E2B raises CommandExitException on non-zero exit codes in SDK v2
            exit_code = getattr(err, "exit_code", None)
            if exit_code is not None:
                return HostCommandResult(
                    exit_code=int(exit_code),
                    stdout=getattr(err, "stdout", "") or "",
                    stderr=getattr(err, "stderr", "") or "",
                )
            raise

    def read_bytes(self, path: str) -> bytes:
        # Read via root shell + base64 because /var/lib/raytace is 0700 root-only
        res = self.run_host(f"base64 -w0 {shlex.quote(path)}", as_root=True, timeout=60)
        if res.exit_code != 0:
            raise RuntimeError(f"E2B read_bytes({path}) failed: {res.stderr}")
        return base64.b64decode(res.stdout.strip())

    def write_bytes(self, path: str, data: bytes) -> None:
        parent = posixpath.dirname(path)
        if parent and parent != "/":
            mk = self.run_host(f"mkdir -p {shlex.quote(parent)}", as_root=True, timeout=30)
            if mk.exit_code != 0:
                raise RuntimeError(f"E2B mkdir({parent}) failed: {mk.stderr}")
        self._sbx.files.write(path, data, user="root")


def wrap_e2b(
    sandbox: Any,
    *,
    workspace: str = "/workspace",
    watched_paths: Iterable[str] = (),
    restricted_paths: Iterable[str] = (),
    strip_sudo: bool = False,
    auto_start: bool = True,
) -> RayTraceSandbox:
    """Wrap an existing E2B Firecracker microVM sandbox with RayTrace L2 recording."""
    rt = RayTraceSandbox(
        E2BTransport(sandbox),
        workspace=workspace,
        watched_paths=watched_paths,
        restricted_paths=restricted_paths,
        strip_sudo=strip_sudo,
        assurance_level="L2",
    )
    if auto_start:
        rt.start()
    return rt
