"""Opt-in #872 demo against an existing disposable local gVisor container.

Runs the baseline and current Python adapter through a Lima host transport.
Does not bootstrap a provider, call an LLM, or export unrelated recorded data.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "adapters/python"))
from raytrace_adapters import microvm
from raytrace_adapters.transport import HostCommandResult


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limactl", required=True)
    parser.add_argument("--vm", default="raytrace")
    parser.add_argument("--container", required=True)
    parser.add_argument("--baseline", default="e2c9eb9")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    host = [args.limactl, "shell", args.vm, "sudo"]

    class LimaTransport:
        provider = "local-lima"
        sandbox_id = args.container

        def run_host(self, command, *, as_root=True, timeout=180):
            result = subprocess.run(host + ["sh", "-c", command],
                                    capture_output=True, text=True, timeout=timeout)
            return HostCommandResult(result.returncode, result.stdout, result.stderr)

    baseline = subprocess.check_output(
        ["git", "show", f"{args.baseline}:adapters/python/raytrace_adapters/microvm.py"],
        cwd=ROOT, text=True)
    command = ("env RAYTRACE_CALL_ID=tool-A sh -c 'sleep 2' & "
               "env RAYTRACE_CALL_ID=tool-B sh -c 'sleep 2' & "
               "sleep 1 & wait")
    report = {"baseline_commit": subprocess.check_output(
        ["git", "rev-parse", args.baseline], cwd=ROOT, text=True).strip(),
        "patched_commit": subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
        "transport": "local Lima; existing Docker/gVisor container; actual adapter runsc exec",
        "command": command, "runs": []}
    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder) / "microvm_before.py"
        source.write_text(baseline)
        spec = importlib.util.spec_from_file_location("raytrace_adapters.microvm_before", source)
        before = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(before)
        for label, module in (("Before", before), ("After", microvm)):
            # Reuse only the explicitly selected disposable container. Bootstrap
            # and provider SDK behavior are outside this marker-boundary demo.
            module.RUNSC_ROOT = "/var/run/docker/runtime-runc/moby"
            session = "demo-872-" + uuid.uuid4().hex[:12]
            adapter = module.RayTraceSandbox(LimaTransport(), session_id=session)
            adapter.container_id = args.container
            adapter.host_home = "/home/node"
            adapter._bootstrapped = True
            result = adapter.exec(command, **({"session_only": True} if label == "After" else {}))
            if result.exit_code != 0:
                raise RuntimeError(f"{label} adapter execution failed: {result.stderr}")
            query = '''import sqlite3,json,sys
c=sqlite3.connect('file:/var/lib/raytace/runtime.db?mode=ro',uri=True)
rows=[]
for body, in c.execute("select body from runtime_events where container_id=? and kind='exec_succeeded' order by id",(sys.argv[1],)):
 d=json.loads(body)
 m=d.get('markers',{})
 if m.get('RAYTRACE_SESSION')==sys.argv[2] and d.get('argv') in (['sleep','1'],['sleep','2']):
  rows.append({k:d.get(k) for k in ('pid','ppid','process_start_ns','timestamp_ns','argv','markers')})
print(json.dumps(rows))
'''
            deadline = time.monotonic() + 15
            while True:
                fetched = subprocess.run(host + ["python3", "-", args.container, session],
                                         input=query, text=True, capture_output=True, check=True)
                rows = json.loads(fetched.stdout)
                if len(rows) >= 3 or time.monotonic() >= deadline:
                    break
                time.sleep(0.25)
            assert len(rows) == 3, f"Expected three observed sleep children; got {len(rows)}"
            tools = [r for r in rows if r['argv'] == ['sleep', '2']]
            assert {r['markers'].get('RAYTRACE_CALL_ID') for r in tools} == {'tool-A', 'tool-B'}
            assert len({(r['pid'], r['process_start_ns']) for r in tools}) == 2
            unrelated = next(r for r in rows if r['argv'] == ['sleep', '1'])
            expected = result.call_id if label == 'Before' else None
            assert unrelated['markers'].get('RAYTRACE_CALL_ID') == expected
            report['runs'].append({'label': label, 'session': session,
                'api': 'exec(command)' if label == 'Before' else 'exec(command, session_only=True)',
                'wrapper_exit': result.exit_code, 'receipt_id': result.call_id,
                'rows': rows, 'assertions_passed': True})
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    print(f"Both live adapter demonstrations passed; sanitized evidence: {args.output}")


if __name__ == '__main__':
    main()
