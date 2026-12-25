#!/usr/bin/env python3
"""Verify shell-only and masked-child exit attribution on disposable sandboxes.

Install the relevant provider SDK and set E2B_API_KEY or Modal credentials.
Run: python adapters/python/tests/live_verify_shell_exits.py e2b modal
Optionally add --evidence-dir PATH to save the evidence bundles and results.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import RayTraceSandbox, wrap_e2b, wrap_modal


def verify_shell_exits(rt: RayTraceSandbox, evidence_dir: Path | None) -> None:
    cases = (
        ("builtin_false", "false", 1, [1]),
        ("builtin_masked", "false || true", 0, [0]),
        ("masked_child", "sh -c 'exit 7' || true", 0, [0, 7]),
        ("clean_after_failure", "true", 0, [0]),
    )
    results = {}
    for call_id, command, expected_wrapper, _ in cases:
        result = rt.exec(command, call_id=call_id, cwd="/tmp")
        assert result.exit_code == expected_wrapper, result
        results[call_id] = result.exit_code

    bundle = rt.collect_evidence(settle_seconds=2.0)
    assert bundle.collector_healthy, "collector unhealthy"
    assert bundle.verify_integrity(), "bundle hash mismatch"

    # Older adapters use verify_claim for the call-wide check. Once the
    # root-aware API is available, preserve the scope of this regression.
    verify_call = getattr(bundle, "verify_call_claim", bundle.verify_claim)
    rows = []
    for call_id, command, _, expected_exits in cases:
        observed = bundle.exits_for_call(call_id)
        discrepancy = verify_call(call_id, claimed_exit_code=0)
        row = {
            "call_id": call_id,
            "command": command,
            "wrapper_exit": results[call_id],
            "observed_exits": observed,
            "call_claim_zero_flagged": discrepancy is not None,
        }
        rows.append(row)
        print(json.dumps(row), flush=True)
        assert sorted(observed) == expected_exits, row
        # The claim checker is deliberately conservative within a call: it still
        # reports a nonzero child even if the wrapper successfully handled it.
        assert (discrepancy is not None) == any(code != 0 for code in expected_exits), row

    summary = {
        "provider": bundle.provider,
        "sandbox_id": bundle.sandbox_id,
        "collector_healthy": bundle.collector_healthy,
        "integrity_valid": bundle.verify_integrity(),
        "bundle_sha256": bundle.bundle_sha256,
        "cases": rows,
    }
    print(json.dumps(summary, indent=2), flush=True)
    if evidence_dir is not None:
        evidence_dir.mkdir(parents=True, exist_ok=True)
        (evidence_dir / f"{bundle.provider}-shell-exits.json").write_text(
            json.dumps(summary, indent=2) + "\n"
        )
        (evidence_dir / f"{bundle.provider}-shell-exits-bundle.json").write_text(
            bundle.to_json() + "\n"
        )


def run_e2b(evidence_dir: Path | None) -> None:
    from e2b import Sandbox

    sandbox = Sandbox.create(timeout=300)
    try:
        verify_shell_exits(wrap_e2b(sandbox, strip_sudo=True), evidence_dir)
    finally:
        sandbox.kill()


def run_modal(evidence_dir: Path | None) -> None:
    import modal

    app = modal.App.lookup("raytrace-adapter-test", create_if_missing=True)
    image = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates")
    sandbox = modal.Sandbox.create(app=app, image=image, runtime="vm", timeout=300)
    try:
        verify_shell_exits(wrap_modal(sandbox), evidence_dir)
    finally:
        sandbox.terminate()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("providers", nargs="+", choices=("e2b", "modal"))
    parser.add_argument("--evidence-dir", type=Path)
    args = parser.parse_args()
    for provider in args.providers:
        (run_e2b if provider == "e2b" else run_modal)(args.evidence_dir)
    print("SHELL EXIT ATTRIBUTION VERIFIED", flush=True)


if __name__ == "__main__":
    main()
