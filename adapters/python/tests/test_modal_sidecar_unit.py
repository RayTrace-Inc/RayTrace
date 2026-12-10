"""Offline unit tests for the L1 gVisor perimeter adapter (`modal_sidecar`).

No Modal SDK, no credentials, no network: the sidecar is a fake double, so the
suite runs in CI exactly as it does here. The point of these tests is the
honesty of the bundle -- what it records, and what it refuses to record.
"""
from __future__ import annotations

import base64
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters.evidence import Discrepancy
from raytrace_adapters.modal_sidecar import (
    ASSURANCE_LEVEL,
    GvisorPerimeterRecorder,
    ModalSidecarTransport,
    UnsupportedModalGvisorError,
    UnreachableSidecarError,
    dump_bundle,
    wrap_modal_gvisor,
)


class FakeProc:
    """Modal's proc-style handle: wait(), then read stdout/stderr."""

    def __init__(self, stdout: str = "", stderr: str = "", returncode: int = 0) -> None:
        self._stdout = stdout
        self._stderr = stderr
        self.returncode = returncode

    def wait(self) -> int:
        return self.returncode

    @property
    def stdout(self):
        return self

    @property
    def stderr(self):
        return self

    def read(self) -> str:
        # stdout/stderr are properties returning self, so identify by request order
        if not hasattr(self, "_read_stdout"):
            self._read_stdout = True
            return self._stdout
        return self._stderr


class FakeSidecar:
    """A stand-in for a Modal sidecar: records commands, replays canned results."""

    def __init__(self, *, results=None, healthy: bool = True) -> None:
        self.commands: list[str] = []
        self._results = list(results or [])
        self.healthy = healthy
        self.sandbox_id = "sb-fake-1"

    def exec(self, *args, timeout: int = 180):
        cmd = args[-1] if args else ""
        self.commands.append(cmd)
        if not self.healthy:
            raise RuntimeError("sidecar unreachable")
        if self._results:
            return self._results.pop(0)
        if "raytrace-sidecar-ok" in cmd:
            return FakeProc(stdout="raytrace-sidecar-ok", returncode=0)
        return FakeProc(returncode=0)


class FakeVM:
    """A sandbox that is a Modal microVM, so the guard must fire."""

    runtime = "vm"
    object_id = "sb-vm-1"


class FakeGvisorSandbox:
    runtime = "gvisor"
    object_id = "sb-gvisor-1"


class TransportTests(unittest.TestCase):
    def test_run_host_records_the_wrapper_exit_code_not_the_agents_claim(self):
        sidecar = FakeSidecar(results=[FakeProc(stdout="boom", stderr="", returncode=1)])
        transport = ModalSidecarTransport(sidecar)
        res = transport.run_host("pytest -q")
        self.assertEqual(res.exit_code, 1)
        self.assertEqual(res.stdout, "boom")
        self.assertEqual(sidecar.commands, ["pytest -q"])

    def test_nonzero_exit_is_returned_not_raised(self):
        sidecar = FakeSidecar(results=[FakeProc(returncode=127)])
        transport = ModalSidecarTransport(sidecar)
        self.assertEqual(transport.run_host("nope").exit_code, 127)

    def test_empty_output_is_fine(self):
        sidecar = FakeSidecar(results=[FakeProc(stdout="", stderr="", returncode=0)])
        res = ModalSidecarTransport(sidecar).run_host("true")
        self.assertEqual((res.exit_code, res.stdout, res.stderr), (0, "", ""))

    def test_read_bytes_goes_through_the_sidecar_as_base64(self):
        payload = b"evidence\x00bytes"
        sidecar = FakeSidecar(
            results=[FakeProc(stdout=base64.b64encode(payload).decode("ascii"), returncode=0)]
        )
        self.assertEqual(ModalSidecarTransport(sidecar).read_bytes("/var/lib/x.db"), payload)

    def test_read_bytes_raises_with_the_path_on_failure(self):
        sidecar = FakeSidecar(results=[FakeProc(stderr="no such file", returncode=1)])
        with self.assertRaises(RuntimeError) as ctx:
            ModalSidecarTransport(sidecar).read_bytes("/missing.db")
        self.assertIn("/missing.db", str(ctx.exception))

    def test_write_bytes_writes_base64_through_the_sidecar(self):
        sidecar = FakeSidecar(results=[FakeProc(returncode=0)])
        ModalSidecarTransport(sidecar).write_bytes("/tmp/a.bin", b"hi")
        self.assertIn("/tmp/a.bin", sidecar.commands[0])

    def test_unreachable_sidecar_is_a_distinct_error(self):
        transport = ModalSidecarTransport(FakeSidecar(healthy=False))
        with self.assertRaises(UnreachableSidecarError):
            transport.run_host("true")

    def test_probe_is_false_when_the_sidecar_is_unreachable_and_does_not_raise(self):
        transport = ModalSidecarTransport(FakeSidecar(healthy=False))
        self.assertFalse(transport.probe())

    def test_probe_is_false_when_the_round_trip_exits_nonzero(self):
        sidecar = FakeSidecar(results=[FakeProc(stdout="", returncode=3)])
        self.assertFalse(ModalSidecarTransport(sidecar).probe())

    def test_probe_is_true_on_a_healthy_round_trip(self):
        self.assertTrue(ModalSidecarTransport(FakeSidecar()).probe())


class RecorderTests(unittest.TestCase):
    def _recorder(self, **kw):
        return GvisorPerimeterRecorder(
            ModalSidecarTransport(FakeSidecar()),
            session_id="sess-1",
            container_id="c" * 64,
            **kw,
        )

    def test_bundle_is_labelled_l1_and_names_the_provider(self):
        bundle = self._recorder().bundle(collector_healthy=True)
        self.assertEqual(bundle.assurance_level, "L1")
        self.assertEqual(bundle.provider, "modal_gvisor")
        self.assertEqual(bundle.assurance_level, ASSURANCE_LEVEL)

    def test_verify_integrity_passes_and_a_mutated_bundle_does_not(self):
        rec = self._recorder()
        rec.run("call_1", "true")
        bundle = rec.bundle(collector_healthy=True)
        self.assertTrue(bundle.verify_integrity())
        bundle.facts.append(
            rec.facts[0] if rec.facts else __import__("raytrace_adapters").Fact(
                fact_id="x", kind="file_write", effect="write", path="/x",
                host=None, ip=None, port=None, guard=None, certainty="perimeter",
                process=None, command=None, pid=None, call_id=None, count=1,
            )
        )
        self.assertFalse(bundle.verify_integrity())

    def test_verify_claim_catches_an_exit_code_lie(self):
        rec = self._recorder()
        rec.run("call_lie", "pytest -q")  # sidecar default exit 0
        rec.exits[-1] = rec.exits[-1].__class__(
            pid=rec.exits[-1].pid, process=None, exit_code=1, signal=None, at_ns="1"
        )
        disc = rec.bundle(collector_healthy=True).verify_claim("call_lie", 0)
        self.assertIsInstance(disc, Discrepancy)
        self.assertIn("non-zero", disc.reason)

    def test_verify_claim_is_quiet_when_claim_and_wrapper_agree(self):
        rec = self._recorder()
        rec.run("call_ok", "true")
        self.assertIsNone(rec.bundle(collector_healthy=True).verify_claim("call_ok", 0))

    def test_no_proxy_means_no_network_facts(self):
        rec = self._recorder()  # no outbound_proxy_url
        rec.record_network_facts("call_1", [{"host": "api.example", "port": 443}])
        self.assertEqual(rec.facts, [])

    def test_proxy_supplied_records_the_entries_it_was_given(self):
        rec = self._recorder(outbound_proxy_url="http://egress:8080")
        rec.record_network_facts("call_1", [{"host": "api.example", "port": 443, "count": 2}])
        self.assertEqual(len(rec.facts), 1)
        self.assertEqual(rec.facts[0].host, "api.example")
        self.assertEqual(rec.facts[0].count, 2)
        self.assertEqual(rec.facts[0].certainty, "perimeter")

    def test_proxy_supplied_but_empty_log_records_nothing(self):
        rec = self._recorder(outbound_proxy_url="http://egress:8080")
        rec.record_network_facts("call_1", [])
        rec.record_network_facts("call_1", None)
        self.assertEqual(rec.facts, [])

    def test_file_facts_come_from_a_host_side_diff_and_skip_dev_null(self):
        rec = self._recorder()
        diff = (
            "--- /dev/null\n"
            "+++ b/report.txt\n"
            "@@ -0,0 +1 @@\n"
            "+hello\n"
            "--- a/old.txt\n"
            "+++ /dev/null\n"
        )
        rec.record_file_facts("call_1", diff)
        # A created file and a removed one are both facts; the create is a
        # write, the removal a delete, and neither is invented twice.
        self.assertEqual([(f.path, f.effect) for f in rec.facts], [("report.txt", "write"), ("old.txt", "delete")])
        self.assertEqual(rec.facts[0].raw["source"], "host_side_diff")

    def test_collector_healthy_is_false_when_the_probe_fails(self):
        rec = GvisorPerimeterRecorder(
            ModalSidecarTransport(FakeSidecar(healthy=False)), session_id="s"
        )
        bundle = rec.bundle()  # no explicit override -> probes
        self.assertFalse(bundle.collector_healthy)

    def test_bundle_still_builds_and_serialises_when_the_perimeter_is_down(self):
        rec = GvisorPerimeterRecorder(
            ModalSidecarTransport(FakeSidecar(healthy=False)), session_id="s"
        )
        bundle = rec.bundle()
        blob = dump_bundle(bundle)
        self.assertIn('"collector_healthy": false', blob)
        self.assertTrue(bundle.verify_integrity())


class GuardTests(unittest.TestCase):
    def test_a_modal_microvm_is_refused_and_pointed_at_wrap_modal(self):
        with self.assertRaises(UnsupportedModalGvisorError) as ctx:
            wrap_modal_gvisor(FakeSidecar(), session_id="s", sandbox=FakeVM())
        self.assertIn("wrap_modal", str(ctx.exception))

    def test_the_default_gvisor_sandbox_is_accepted(self):
        rec = wrap_modal_gvisor(FakeSidecar(), session_id="s", sandbox=FakeGvisorSandbox())
        self.assertEqual(rec.bundle(collector_healthy=True).provider, "modal_gvisor")

    def test_sandbox_id_falls_back_to_the_sidecar_then_to_unknown(self):
        rec = wrap_modal_gvisor(FakeSidecar(), session_id="s")
        self.assertEqual(rec.bundle(collector_healthy=True).sandbox_id, "sb-fake-1")

    def test_no_modal_import_is_needed(self):
        # The whole module must work without the provider SDK installed.
        self.assertNotIn("modal", sys.modules.keys() - {"raytrace_adapters.modal", "raytrace_adapters.modal_sidecar"})


if __name__ == "__main__":
    unittest.main()
