"""Prints, as JSON, the VM commands the *Python* RayTraceSandbox sends for fixed IDs.

Used by test/commands-parity.test.mjs to check the TypeScript recorder sends the same scripts.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "python"))
from raytrace_adapters.microvm import RayTraceSandbox  # noqa: E402
from raytrace_adapters.transport import HostCommandResult  # noqa: E402


class Recorder:
    provider = "fake"
    sandbox_id = "sbx-test"

    def __init__(self) -> None:
        self.commands: list[str] = []
        self.writes: dict[str, str] = {}

    def run_host(self, command: str, *, as_root: bool = True, timeout: int = 180) -> HostCommandResult:
        self.commands.append(command)
        return HostCommandResult(0, "", "")

    def read_bytes(self, path: str) -> bytes:
        return b""

    def write_bytes(self, path: str, data: bytes) -> None:
        self.writes[path] = data.decode("utf-8")


def main() -> None:
    opts = json.loads(sys.argv[1])
    t = Recorder()
    rt = RayTraceSandbox(t, workspace=opts["workspace"], watched_paths=opts["watched"], restricted_paths=opts["restricted"],
                         strip_sudo=opts["strip_sudo"], session_id=opts["session_id"],
                         raytrace_repo=opts["repo"], raytrace_branch=opts["branch"])
    rt.raytrace_sid = opts["raytrace_sid"]
    rt.container_id = opts["container_id"]
    rt.start()
    rt._call_seq = 0
    for call in opts["execs"]:
        rt.exec(call["command"], call_id=call.get("call_id"), cwd=call.get("cwd"), env=call.get("env"), user=call.get("user"))
    rt.collector_healthy()
    rt.stop()
    print(json.dumps({"commands": t.commands, "writes": t.writes}))


if __name__ == "__main__":
    main()
