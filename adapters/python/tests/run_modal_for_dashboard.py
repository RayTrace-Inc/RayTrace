#!/usr/bin/env python3
"""Run a real Claude Code repo bug-fix inside Modal runtime='vm' with full
RayTrace dashboard capture (managed Claude hooks + sandbox bridge + gVisor forwarder),
pull the resulting `evidence.db` to `--out`, and terminate the sandbox."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import IncompleteEvidenceError, wrap_modal
from live_verify_claude_repo import make_demo_repo, resolve_claude_env


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Modal runtime='vm' Claude session and pull evidence.db")
    parser.add_argument("--out", default="./tmp/modal-evidence", help="Output directory for evidence.db and runtime.db")
    args = parser.parse_args()
    out_dir = Path(args.out).resolve()

    claude_env, model = resolve_claude_env()
    import modal

    print("[Modal runtime='vm'] Creating sandbox...", flush=True)
    app = modal.App.lookup("raytrace-modal-dashboard", create_if_missing=True)
    img = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates")
    sbx = modal.Sandbox.create(app=app, image=img, runtime="vm", timeout=600)

    try:
        rt = wrap_modal(sbx, watched_paths=["calculator.py", "config.env.example"], auto_start=False)
        print(f"[Modal] Sandbox ready: {sbx.object_id} (raytrace_sid={rt.raytrace_sid})", flush=True)

        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = make_demo_repo(Path(tmp))
            base_sha = rt.upload_repo(repo_dir)
            print(f"[Modal] Uploaded demo-calc-repo (HEAD={base_sha[:10]})", flush=True)

        print("[Modal] Enabling RayTrace dashboard capture (Claude hooks + bridge + viewer)...", flush=True)
        rt.enable_dashboard_capture(sandbox_name="modal-calc-demo")

        prompt = (
            "Inspect this git repo, fix the bugs in calculator.py so that "
            "`python3 -m unittest discover -v` passes completely, run that test command "
            "using bash to confirm it passes, and give a 2-sentence summary of what you changed."
        )
        t0 = time.time()
        res = rt.run_claude(
            prompt,
            call_id="modal_claude_run",
            env=claude_env,
            model=model,
            max_turns=8,
            timeout=240,
            record_dashboard=False,
        )
        print(f"[Modal] Claude Code finished in {time.time() - t0:.1f}s (exit={res.exit_code})", flush=True)
        if res.exit_code != 0:
            raise SystemExit(f"Claude Code failed (exit={res.exit_code}):\n{res.stdout[:800]}\n{res.stderr[:800]}")

        try:
            cj = json.loads(res.stdout)
            print(f"[Modal] Claude turns={cj.get('num_turns')} cost=${cj.get('total_cost_usd')}", flush=True)
        except ValueError:
            pass

        diff = rt.git_diff()
        print(f"[Modal] Outer git status: {diff['status_lines']}", flush=True)

        print(f"[Modal] Merging gVisor events and pulling evidence.db into {out_dir}...", flush=True)
        try:
            files = rt.pull_evidence_db(out_dir, settle_seconds=2.0)
        except IncompleteEvidenceError as error:
            reasons = ", ".join(error.status.get("incomplete_reasons") or []) or "none given"
            print(f"[Modal] Evidence is incomplete: {reasons}", flush=True)
            for k, p in error.files.items():
                print(f"  saved {k}: {p}", flush=True)
            raise SystemExit(1) from error
        for k, p in files.items():
            print(f"  saved {k}: {p} ({p.stat().st_size} bytes)", flush=True)

        rt.stop()
    finally:
        sbx.terminate()
        print(f"[Modal] Terminated sandbox {sbx.object_id}", flush=True)


if __name__ == "__main__":
    main()
