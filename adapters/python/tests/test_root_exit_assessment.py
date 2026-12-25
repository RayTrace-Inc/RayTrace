"""Root/child claims use kernel process identity, independent of exit order."""
import hashlib
import json
import unittest
from dataclasses import asdict

from raytrace_adapters import Discrepancy, UnknownClaim, EvidenceBundle, ExecEvent, ProcessExit


def event(pid, parent, start, call="run"):
    return ExecEvent(pid, parent, call, "session", "/bin/sh", ["sh"], process_start_ns=start)


def exited(pid, start, code):
    return ProcessExit(pid, "sh", code, None, process_start_ns=start)


def bundle(execs, exits, healthy=True):
    return EvidenceBundle("e2b", "sandbox", "session", "container", "L2", healthy, {}, execs, exits, [])


class RootExitAssessmentTests(unittest.TestCase):
    def test_handled_child_preserved_and_root_claim_succeeds(self):
        evidence = bundle([event(10, 0, "100"), event(11, 10, "200")],
                          [exited(11, "200", 128), exited(10, "100", 0)])
        assessment = evidence.assess_exits("run", launcher_exit_code=0)
        self.assertEqual(assessment.root_status, "succeeded")
        self.assertEqual(assessment.root_pid, 10)
        self.assertEqual(assessment.root_exit_code, 0)
        self.assertEqual([x.exit_code for x in assessment.failed_children], [128])
        self.assertIsNone(evidence.verify_claim("run", 0))
        self.assertIsNotNone(evidence.verify_call_claim("run", 0))
        self.assertIsNotNone(evidence.verify_process_claim("run", 11, 0))
        self.assertIsNone(evidence.verify_process_claim("run", 11, 128))
        self.assertEqual(evidence.exits_for_call("run"), [128, 0])
        self.assertTrue(evidence.verify_integrity())

    def test_failed_root_even_when_successful_child_exits_last(self):
        evidence = bundle([event(10, 0, "100"), event(11, 10, "200")],
                          [exited(10, "100", 9), exited(11, "200", 0)])
        self.assertEqual(evidence.assess_exits("run").root_status, "failed")
        self.assertIsNotNone(evidence.verify_claim("run", 0))
        self.assertIsNone(evidence.verify_claim("run", 9))

    def test_receipt_does_not_verify_missing_or_ambiguous_root(self):
        for execs, exits in [
            ([event(11, 10, "200")], [exited(11, "200", 0)]),
            ([event(10, 0, "100")], []),
            ([event(10, 0, "100"), event(11, 0, "200")],
             [exited(10, "100", 0), exited(11, "200", 0)]),
            ([event(10, 0, "100")], [exited(10, "100", 0), exited(10, "100", 9)]),
        ]:
            with self.subTest(execs=execs, exits=exits):
                evidence = bundle(execs, exits)
                assessment = evidence.assess_exits("run", 0)
                self.assertEqual(assessment.root_status, "unknown")
                self.assertEqual(assessment.launcher_exit_code, 0)
                self.assertIsNotNone(evidence.verify_root_claim("run", 0))

    def test_pid_reuse_and_unrelated_processes(self):
        evidence = bundle([event(10, 0, "100"), event(11, 10, "200"),
                           event(10, 0, "300", "other"), event(12, 99, "400")],
                          [exited(10, "300", 7), exited(12, "400", 2),
                           exited(11, "200", 1), exited(10, "100", 0)])
        assessment = evidence.assess_exits("run")
        self.assertEqual(assessment.root_exit_code, 0)
        # The reused parent PID cannot establish which lifetime parented 11.
        self.assertEqual(assessment.child_exits, ())
        self.assertEqual([x.pid for x in assessment.unclassified_exits], [12, 11])
        self.assertEqual(evidence.assess_exits("other").root_exit_code, 7)
        self.assertIsNone(evidence.verify_process_claim("run", 10, 0))
        self.assertIsNotNone(evidence.verify_process_claim("run", 11, 0))

    def test_legacy_hash_unchanged_and_claim_unknown(self):
        evidence = bundle([event(10, 0, None)], [exited(10, None, 3)])
        original = evidence.canonical_payload()
        original["execs"] = [{k: v for k, v in asdict(x).items() if k not in {"process_start_ns", "start_time_source", "start_time_clock", "start_time_unit", "lifetime_id"}}
                             for x in evidence.execs]
        original["exits"] = [{k: v for k, v in asdict(x).items() if k not in {"process_start_ns", "start_time_source", "start_time_clock", "start_time_unit", "lifetime_id"}}
                             for x in evidence.exits]
        digest = hashlib.sha256(json.dumps(original, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        self.assertEqual(evidence.bundle_sha256, digest)
        self.assertIsInstance(evidence.verify_claim("run", 3), UnknownClaim)
        self.assertEqual(evidence.assess_exits("run", 3).root_status, "unknown")

    def test_missing_root_cannot_inherit_reused_pid_or_child_success(self):
        for start in ("100", None):
            evidence = bundle([event(10, 0, start), event(11, 10, "200"),
                               event(10, 0, "300", "other")],
                              [exited(10, "300", 0), exited(11, "200", 0)])
            self.assertIsInstance(evidence.verify_claim("run", 0), UnknownClaim)
            self.assertIsNone(evidence.verify_claim("other", 0))
            self.assertEqual(evidence.exits_for_call("run"), [0])

    def test_clock_mismatch_blocks_root_and_process_verification(self):
        from dataclasses import replace
        evidence = bundle([replace(event(10, 0, "100"), start_time_clock="realtime")],
                          [replace(exited(10, "100", 0), start_time_clock="monotonic")])
        self.assertIsInstance(evidence.verify_claim("run", 0), UnknownClaim)
        self.assertIsInstance(evidence.verify_process_claim("run", 10, 0), UnknownClaim)
        self.assertEqual(evidence.exits_for_call("run"), [])

    def test_shared_identity_cannot_verify_two_markers(self):
        evidence = bundle([event(10, 0, "100"), event(10, 0, "100", "other")],
                          [exited(10, "100", 0)])
        for call in ("run", "other"):
            self.assertIsInstance(evidence.verify_claim(call, 0), UnknownClaim)
            self.assertEqual(evidence.exits_for_call(call), [])

    def test_marker_set_by_env_is_not_a_second_call(self):
        # `env RAYTRACE_CALL_ID=run sh` execs twice in one process, unmarked first.
        evidence = bundle([event(10, 0, "100", None), event(10, 0, "100")],
                          [exited(10, "100", 7)])
        self.assertEqual(evidence.assess_exits("run").root_status, "failed")
        for verdict in (evidence.verify_claim("run", 0), evidence.verify_process_claim("run", 10, 0)):
            self.assertIsInstance(verdict, Discrepancy)
            self.assertEqual(verdict.observed_exit_codes, [7])

    def test_unhealthy_and_tampered_bundle_cannot_verify_root(self):
        for evidence in (bundle([event(10, 0, "100")], [exited(10, "100", 0)], healthy=False),
                         bundle([event(10, 0, "100")], [exited(10, "100", 0)])):
            evidence.bundle_sha256 = "tampered"
            self.assertEqual(evidence.assess_exits("run").root_status, "unknown")
            self.assertIsNotNone(evidence.verify_root_claim("run", 0))


if __name__ == "__main__":
    unittest.main()
