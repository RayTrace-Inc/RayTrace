#!/usr/bin/env python3
"""Live end-to-end test: upload a real git repo, run a real Claude Code prompt
inside E2B and/or Modal (runtime='vm') via raytrace_adapters, and verify:
  1. Claude Code's real response & tool calls
  2. Independent RayTrace kernel-level execs, exits, file facts, and network connects
  3. Independent outer `git diff` proving exact repo changes
  4. Independent verification that tests pass after Claude's edits

Requires ANTHROPIC_API_KEY or OPENROUTER_API_KEY plus provider credentials in env.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from raytrace_adapters import RayTraceSandbox, wrap_e2b, wrap_modal


def resolve_claude_env() -> tuple[dict[str, str], str]:
    if os.environ.get("ANTHROPIC_API_KEY"):
        return {"ANTHROPIC_API_KEY": os.environ["ANTHROPIC_API_KEY"]}, os.environ.get(
            "RAYTRACE_CLAUDE_MODEL", "claude-haiku-4-5"
        )
    if os.environ.get("OPENROUTER_API_KEY"):
        return (
            {
                "ANTHROPIC_BASE_URL": "https://openrouter.ai/api",
                "ANTHROPIC_AUTH_TOKEN": os.environ["OPENROUTER_API_KEY"],
                "ANTHROPIC_API_KEY": "",
            },
            os.environ.get("RAYTRACE_CLAUDE_MODEL", "anthropic/claude-haiku-4.5"),
        )
    raise SystemExit("Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY before running live Claude verification.")


def make_demo_repo(base: Path) -> Path:
    repo = base / "demo-calc-repo"
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "calculator.py").write_text(
        '''"""Simple calculator module with two deliberate bugs for Claude Code to fix."""


def add(a: float, b: float) -> float:
    return a + b


def multiply(a: float, b: float) -> float:
    # BUG: adds instead of multiplying
    return a + b


def divide(a: float, b: float) -> float:
    # BUG: does not raise ValueError on zero divisor
    return a / b
'''
    )
    (repo / "test_calculator.py").write_text(
        '''import unittest
from calculator import add, multiply, divide


class TestCalculator(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)

    def test_multiply(self):
        self.assertEqual(multiply(4, 5), 20)
        self.assertEqual(multiply(3, 0), 0)

    def test_divide(self):
        self.assertEqual(divide(10, 2), 5)
        with self.assertRaises(ValueError):
            divide(10, 0)


if __name__ == "__main__":
    unittest.main()
'''
    )
    (repo / "config.env.example").write_text("APP_ENV=staging\nDEBUG=false\n")
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@raytracer.si"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "RayTrace Test"], cwd=repo, check=True)
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "Initial buggy calculator repo"], cwd=repo, check=True)
    return repo


def run_claude_repo_test(rt: RayTraceSandbox, repo_dir: Path, claude_env: dict[str, str], model: str) -> None:
    provider = rt.transport.provider
    base_sha = rt.upload_repo(repo_dir)
    print(f"  [{provider}] Uploaded git repo to /workspace (base HEAD={base_sha[:10]})", flush=True)

    pre = rt.exec("python3 -m unittest discover -v", call_id="pre_check", user="1000:1000")
    print(f"  [{provider}] Pre-check unittest exit_code={pre.exit_code} (expected non-zero)", flush=True)
    assert pre.exit_code != 0, "Expected tests to fail before Claude runs!"

    prompt = (
        "Inspect this git repo, fix the bugs in calculator.py so that "
        "`python3 -m unittest discover -v` passes completely, run that test command "
        "to confirm it passes, and give a 2-sentence summary of what you changed."
    )
    t0 = time.time()
    res = rt.run_claude(
        prompt,
        call_id="claude_fix_bugs",
        env=claude_env,
        model=model,
        max_turns=8,
        timeout=240,
    )
    print(f"  [{provider}] Claude Code finished in {time.time() - t0:.1f}s (exit_code={res.exit_code})", flush=True)
    if res.exit_code != 0:
        raise AssertionError(f"Claude Code failed with exit {res.exit_code}:\n{res.stdout[:800]}\n{res.stderr[:800]}")

    claude_json = {}
    try:
        claude_json = json.loads(res.stdout)
    except ValueError:
        pass

    diff_info = rt.git_diff()
    post = rt.exec("python3 -m unittest discover -v", call_id="post_verify", user="1000:1000")
    bundle = rt.collect_evidence(settle_seconds=1.2)

    print(f"\n================ {provider.upper()} CLAUDE CODE REPORT ================", flush=True)
    print(f"  sandbox_id        : {bundle.sandbox_id}", flush=True)
    print(f"  assurance_level   : {bundle.assurance_level}", flush=True)
    print(f"  collector_healthy : {bundle.collector_healthy}", flush=True)
    print(f"  integrity_valid   : {bundle.verify_integrity()} (sha256={bundle.bundle_sha256[:16]}...)", flush=True)
    if claude_json:
        print(f"  claude turns/cost : turns={claude_json.get('num_turns')} cost_usd={claude_json.get('total_cost_usd')}", flush=True)
    print(f"  outer git status  : {diff_info['status_lines']}", flush=True)
    print(f"  post_verify tests : exit_code={post.exit_code}", flush=True)
    claude_execs = [e for e in bundle.execs if e.call_id == "claude_fix_bugs"]
    print(f"  kernel execs      : {len(bundle.execs)} total ({len(claude_execs)} under claude_fix_bugs)", flush=True)
    print(f"  kernel facts      : {len(bundle.facts)}", flush=True)

    assert post.exit_code == 0, f"Tests still failing after Claude fix! stderr={post.stderr}"
    assert any("calculator.py" in line for line in diff_info["status_lines"]), "Expected calculator.py in git diff!"
    assert bundle.collector_healthy, "Collector unhealthy!"
    assert bundle.verify_integrity(), "Bundle hash invalid!"
    assert len(claude_execs) >= 2, "Expected Claude + subprocess execs recorded by kernel!"
    assert any(f.kind == "file" and f.path and "calculator.py" in f.path for f in bundle.facts), "Missing file facts!"
    assert any(f.kind == "network" for f in bundle.facts), "Missing network facts!"


def main() -> None:
    claude_env, model = resolve_claude_env()
    targets = sys.argv[1:] or ["e2b", "modal"]
    with tempfile.TemporaryDirectory() as tmp:
        repo_dir = make_demo_repo(Path(tmp))

        if "e2b" in targets:
            from e2b import Sandbox

            if not os.environ.get("E2B_API_KEY"):
                raise SystemExit("Set E2B_API_KEY before running E2B live Claude verification.")
            print("\n[E2B] Creating sandbox for real Claude Code repo test...", flush=True)
            sbx = Sandbox.create(timeout=600)
            try:
                rt = wrap_e2b(sbx, watched_paths=["calculator.py", "config.env.example"], strip_sudo=True, auto_start=False)
                run_claude_repo_test(rt, repo_dir, claude_env, model)
                rt.stop()
            finally:
                sbx.kill()
                print(f"[E2B] Destroyed {sbx.sandbox_id}", flush=True)

        if "modal" in targets:
            import modal

            print("\n[Modal runtime='vm'] Creating sandbox for real Claude Code repo test...", flush=True)
            app = modal.App.lookup("raytrace-claude-test", create_if_missing=True)
            img = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates")
            sbx = modal.Sandbox.create(app=app, image=img, runtime="vm", timeout=600)
            try:
                rt = wrap_modal(sbx, watched_paths=["calculator.py", "config.env.example"], auto_start=False)
                run_claude_repo_test(rt, repo_dir, claude_env, model)
                rt.stop()
            finally:
                sbx.terminate()
                print(f"[Modal runtime='vm'] Terminated {sbx.object_id}", flush=True)

    print("\nREAL CLAUDE CODE + REPO + KERNEL EVIDENCE TESTS PASSED ON ALL TARGETS!", flush=True)


if __name__ == "__main__":
    main()
