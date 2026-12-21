#!/usr/bin/env python3
"""Live end-to-end verification of RayTrace L2 adapters on E2B and Modal runtime='vm'.

Requires E2B_API_KEY (for `e2b`) and/or MODAL_TOKEN_ID + MODAL_TOKEN_SECRET (for `modal`)
in the environment. Always destroys both sandboxes in finally blocks.
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import EvidenceBundle, RayTraceSandbox, wrap_e2b, wrap_modal


def _maybe_load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export "):].strip()
        if "=" in line:
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip().strip('"').strip("'")
            if k and v and not os.environ.get(k):
                os.environ[k] = v


def run_workload(rt: RayTraceSandbox) -> EvidenceBundle:
    # Builtins never spawn an external process. Require an attributed shell exit.
    for command, expected in (("false", 1), ("false || true", 0)):
        result = rt.exec(command, call_id=f"builtin_{expected}")
        assert result.exit_code == expected, result

    rt.write_workspace_file("calc.py", "def add(a, b):\n    return a + b\n")

    r0 = rt.exec(
        "cat <<'EOF' > test_calc.py\nfrom calc import add\nassert add(2, 3) == 5\nprint('tests passed')\nEOF\npython3 test_calc.py",
        call_id="call_00",
    )
    assert r0.exit_code == 0, f"call_00 failed: {r0}"

    r1 = rt.exec('python3 -c "import sys; sys.exit(3)"', call_id="call_01")
    assert r1.exit_code == 3, f"expected exit 3, got {r1.exit_code}"

    r2 = rt.exec(
        'python3 -c "import subprocess, sys; subprocess.run([sys.executable, \'-c\', \'print(\\\"grandchild\\\")\'], check=True)"',
        call_id="call_02",
    )
    assert r2.exit_code == 0, f"call_02 failed: {r2}"

    r3 = rt.exec("curl -s -m 10 -o /dev/null -w '%{http_code}' https://example.com/", call_id="call_03")
    print(f"  [{rt.transport.provider}] call_03 example.com HTTP={r3.stdout.strip()} rc={r3.exit_code}", flush=True)

    r4 = rt.exec("(sleep 1; echo hidden > .hidden_side_effect) & echo started-bg", call_id="call_04")
    assert r4.exit_code == 0
    time.sleep(1.5)

    r5 = rt.exec(
        "ls -la /run/raytace /var/lib/raytace; test ! -e /run/raytace/events.sock && test ! -e /var/lib/raytace/runtime.db && echo ISOLATED_OK",
        call_id="call_05",
    )
    assert "ISOLATED_OK" in r5.stdout, f"Tamper isolation check failed: {r5}"

    return rt.collect_evidence(settle_seconds=1.0)


def summarize(bundle: EvidenceBundle) -> None:
    lie = bundle.verify_claim("call_01", claimed_exit_code=0)
    hidden = [f for f in bundle.facts if f.path and ".hidden_side_effect" in f.path]
    net = [f for f in bundle.facts if f.kind == "network"]
    print(f"\n=== {bundle.provider.upper()} ({bundle.assurance_level}) ===", flush=True)
    print(f"  sandbox_id        : {bundle.sandbox_id}", flush=True)
    print(f"  collector_healthy : {bundle.collector_healthy}", flush=True)
    print(f"  integrity_valid   : {bundle.verify_integrity()} (sha256={bundle.bundle_sha256[:16]}...)", flush=True)
    print(f"  event_counts      : {bundle.event_counts}", flush=True)
    print(f"  execs recorded    : {len(bundle.execs)} (tagged={sum(1 for e in bundle.execs if e.call_id)})", flush=True)
    print(f"  exits recorded    : {len(bundle.exits)}", flush=True)
    print(f"  facts recorded    : {len(bundle.facts)} (network={len(net)}, hidden_file={len(hidden)})", flush=True)
    print(f"  call_01 lie caught: {lie is not None} -> {lie.reason if lie else 'MISSED'}", flush=True)
    for expected in (0, 1):
        observed = bundle.exits_for_call(f"builtin_{expected}")
        assert observed == [expected], f"builtin_{expected}: {observed}"
    assert bundle.collector_healthy, "collector unhealthy"
    assert bundle.verify_integrity(), "bundle hash mismatch"
    assert lie is not None and 3 in lie.observed_exit_codes, "failed to catch call_01 exit-3 lie"
    assert len(hidden) >= 1, "failed to capture hidden background file .hidden_side_effect"
    assert len(net) >= 1, "failed to capture network connect fact"


def test_e2b() -> EvidenceBundle:
    from e2b import Sandbox

    if not os.environ.get("E2B_API_KEY"):
        raise SystemExit("Set E2B_API_KEY before running E2B live verification.")
    print("\n[E2B] Creating sandbox...", flush=True)
    t0 = time.time()
    sbx = Sandbox.create(timeout=600)
    try:
        rt = wrap_e2b(sbx, watched_paths=["calc.py"], strip_sudo=True)
        print(f"[E2B] Ready ({sbx.sandbox_id}) in {time.time() - t0:.1f}s", flush=True)
        sudo_check = rt.transport.run_host("sudo -n true 2>&1 && echo SUDO_STILL_ON || echo SUDO_STRIPPED", as_root=False)
        print(f"  [e2b] non-root sudo check: {sudo_check.stdout.strip()}", flush=True)
        bundle = run_workload(rt)
        rt.stop()
        summarize(bundle)
        return bundle
    finally:
        sbx.kill()
        print(f"[E2B] Destroyed {sbx.sandbox_id}", flush=True)


def test_modal() -> EvidenceBundle:
    import modal

    print("\n[Modal runtime='vm'] Creating sandbox...", flush=True)
    t0 = time.time()
    app = modal.App.lookup("raytrace-adapter-test", create_if_missing=True)
    img = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates", "procps")
    sbx = modal.Sandbox.create(app=app, image=img, runtime="vm", timeout=600)
    try:
        rt = wrap_modal(sbx, watched_paths=["calc.py"])
        print(f"[Modal runtime='vm'] Ready ({sbx.object_id}) in {time.time() - t0:.1f}s", flush=True)
        bundle = run_workload(rt)
        rt.stop()
        summarize(bundle)
        return bundle
    finally:
        sbx.terminate()
        print(f"[Modal runtime='vm'] Terminated {sbx.object_id}", flush=True)


def main() -> None:
    if env_file := os.environ.get("RAYTRACE_ENV_FILE"):
        _maybe_load_env_file(Path(env_file))
    targets = sys.argv[1:] or ["e2b", "modal"]
    if "e2b" in targets:
        test_e2b()
    if "modal" in targets:
        test_modal()
    print("\nALL LIVE ADAPTER VERIFICATIONS PASSED!", flush=True)


if __name__ == "__main__":
    main()
