"""run_claude() must return when Claude exits, even if Claude left a background process running."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import HostCommandResult, RayTraceSandbox

RUNSC = "/usr/local/bin/runsc"

# Stands in for `runsc exec`. Its child inherits stdout and stderr, as a server started by the agent can.
FAKE_RUNSC = """#!/bin/sh
sleep 20 &
echo $! > "$FAKE_DIR/child"
cat > "$FAKE_DIR/stdin"
printf '%s' "$FAKE_STDOUT"
printf '%s' 'a warning' >&2
exit "$FAKE_EXIT"
"""


class PipeTransport:
    """Runs host commands for real and, like a provider's stream, reads both pipes to the end."""

    provider = "test"
    sandbox_id = "sb-stdio"

    def __init__(self, folder: Path, stdout: str, exit_code: int) -> None:
        self.folder = folder
        self.commands: list[str] = []
        self.env = {**os.environ, "FAKE_DIR": str(folder), "FAKE_STDOUT": stdout, "FAKE_EXIT": str(exit_code)}
        self.runsc = folder / "runsc"
        self.runsc.write_text(FAKE_RUNSC)
        self.runsc.chmod(0o755)

    def run_host(self, command: str, *, as_root: bool = True, timeout: int = 180) -> HostCommandResult:
        self.commands.append(command)
        if f"{RUNSC} " not in command:
            return HostCommandResult(0, "2.1.322 (Claude Code)\n", "")
        local = command.replace(RUNSC, str(self.runsc)).replace("/tmp/raytrace-", f"{self.folder}/raytrace-")
        # An open stdin: without a redirect, a command that reads it would wait forever.
        read_end, write_end = os.pipe()
        try:
            proc = subprocess.Popen(["bash", "-c", local], stdin=read_end, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True, env=self.env)
            try:
                out, err = proc.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.stdout.close()
                proc.stderr.close()
                proc.wait()
                raise
        finally:
            os.close(read_end)
            os.close(write_end)
        return HostCommandResult(proc.returncode, out, err)


@unittest.skipIf(os.name == "nt", "needs a POSIX shell")
class RunClaudeStdio(unittest.TestCase):
    def sandbox(self, stdout: str = "{}", exit_code: int = 0) -> tuple[RayTraceSandbox, PipeTransport]:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        transport = PipeTransport(Path(folder.name), stdout, exit_code)
        self.addCleanup(self.stop_child, transport.folder / "child")
        sandbox = RayTraceSandbox(transport)
        sandbox._bootstrapped = True
        return sandbox, transport

    @staticmethod
    def stop_child(pid_file: Path) -> None:
        if pid_file.exists():
            try:
                os.kill(int(pid_file.read_text()), 9)
            except ProcessLookupError:
                pass

    def test_returns_while_a_background_child_is_still_running(self) -> None:
        sandbox, transport = self.sandbox()
        started = time.monotonic()
        sandbox.run_claude("start the server", timeout=8)
        self.assertLess(time.monotonic() - started, 8)
        os.kill(int((transport.folder / "child").read_text()), 0)  # raises if it is gone
        self.assertEqual((transport.folder / "stdin").read_text(), "")

    def test_keeps_output_streams_and_exit_code(self) -> None:
        for exit_code in (0, 7):
            with self.subTest(exit_code=exit_code):
                # Larger than a pipe buffer, with quoting and no final newline.
                answer = json.dumps({"session_id": "s-1", "result": "it's \"$HOME\" \\n é " + "x" * 90_000})
                sandbox, _ = self.sandbox(answer, exit_code)
                result = sandbox.run_claude("hello", timeout=8)
                self.assertEqual(result.stdout, answer)
                self.assertEqual(result.stderr, "a warning")
                self.assertEqual(result.exit_code, exit_code)

    def test_removes_its_temporary_files(self) -> None:
        sandbox, transport = self.sandbox()
        sandbox.run_claude("hello", timeout=8)
        self.assertEqual(list(transport.folder.glob("raytrace-*")), [])


if __name__ == "__main__":
    unittest.main()
