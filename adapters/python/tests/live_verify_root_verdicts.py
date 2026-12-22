#!/usr/bin/env python3
"""Cloud proof for root and child outcomes (provider SDK and credentials required)."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import shlex
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from raytrace_adapters import wrap_e2b, wrap_modal


def verify(rt, out: Path) -> None:
    test_script = "import unittest\nclass FailingTest(unittest.TestCase):\n    def test_failure(self):\n        self.assertEqual(41, 42)\nunittest.main()"
    cases = {
        "handled_git": ("git rev-parse --is-inside-work-tree >/dev/null 2>&1 || true", 0, 128),
        "failed_root": ("sh -c 'exit 0'; exit 9", 9, 0),
        "failed_test": (f"python3 -c {shlex.quote(test_script)} || true", 0, 1),
    }
    receipts = {}
    for label, (command, root_code, _) in cases.items():
        # Explicit exec exposes the runsc root on main as well as on the fix.
        receipt = rt.exec("exec /bin/sh -c " + shlex.quote(command), call_id=label, cwd="/tmp")
        assert receipt.exit_code == root_code, receipt
        receipts[label] = receipt
    unknown = rt.exec("sh -c 'exit 0'; true", call_id="missing_root", cwd="/tmp")
    assert unknown.exit_code == 0
    bundle = rt.collect_evidence(settle_seconds=2.0)
    assert bundle.collector_healthy and bundle.verify_integrity()
    rows = []
    for label, (_, root_code, child_code) in cases.items():
        assessment = bundle.assess_exits(label, receipts[label].exit_code)
        child_codes = [event.exit_code for event in assessment.child_exits]
        root_ok = bundle.verify_claim(label, root_code, scope="root") is None
        old_flag = bundle.verify_claim(label, root_code, scope="call") is not None
        assert root_ok and assessment.root_exit_code == root_code, assessment
        assert child_code in child_codes, assessment
        assert bundle.verify_claim(label, root_code) is None
        row = {"case": label, "receipt": root_code, "root_pid": assessment.root_pid,
               "root": assessment.root_exit_code, "child_exits": child_codes,
               "legacy_call_flag": old_flag, "root_claim_flag": not root_ok}
        if label == "failed_test":
            child = next(event for event in assessment.child_exits if event.exit_code == child_code)
            row["false_child_success_flag"] = bundle.verify_claim(label, 0, process_pid=child.pid) is not None
            assert row["false_child_success_flag"]
        rows.append(row)
        print(json.dumps(row), flush=True)
    missing = bundle.assess_exits("missing_root", unknown.exit_code)
    if missing.root_status == "unknown":
        assert bundle.verify_claim("missing_root", 0, scope="root") is not None
    print(json.dumps({"case": "missing_root", "root_status": missing.root_status,
                      "launcher_receipt": missing.launcher_exit_code, "reason": missing.root_reason}), flush=True)
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{bundle.provider}-bundle.json").write_text(bundle.to_json() + "\n")
    (out / f"{bundle.provider}-results.json").write_text(json.dumps({"provider": bundle.provider,
        "healthy": bundle.collector_healthy, "integrity": bundle.verify_integrity(),
        "bundle_sha256": bundle.bundle_sha256, "rows": rows}, indent=2) + "\n")
    print(f"{bundle.provider}: collector healthy, bundle integrity valid; ROOT/CHILD VERIFIED", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("provider", choices=("e2b", "modal"))
    parser.add_argument("--evidence-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.provider == "e2b":
        from e2b import Sandbox
        sandbox = Sandbox.create(timeout=300)
        try:
            verify(wrap_e2b(sandbox, strip_sudo=True), args.evidence_dir)
        finally:
            sandbox.kill()
    else:
        import modal
        app = modal.App.lookup("raytrace-adapter-test", create_if_missing=True)
        image = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates", "python3")
        sandbox = modal.Sandbox.create(app=app, image=image, runtime="vm", timeout=300)
        try:
            verify(wrap_modal(sandbox), args.evidence_dir)
        finally:
            sandbox.terminate()


if __name__ == "__main__":
    main()
