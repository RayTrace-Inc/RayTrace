# RayTrace Sandbox Adapters (Python)

Provider-agnostic **L2 Guest-Kernel** evidence capture for third-party Linux microVM sandboxes (**E2B** and **Modal `runtime="vm"`**).

Each adapter runs RayTrace's existing gVisor `runsc` + `collector.py` + `engine.py` recorder inside the microVM outside the agent's container boundary, without requiring `systemd` or Docker.

## Supported Providers

| Provider | Helper | Requirement | Assurance Level |
|---|---|---|---|
| **E2B** | `wrap_e2b(sandbox, ...)` | Standard E2B Firecracker microVM | **L2 (Guest-Kernel)** |
| **Modal** | `wrap_modal(sandbox, ...)` | `modal.Sandbox.create(..., runtime="vm")` *(default `runtime="gvisor"` raises `UnsupportedModalRuntimeError`)* | **L2 (Guest-Kernel)** |

## Install

```bash
# Install with E2B support
pip install -e "./adapters/python[e2b]"

# Install with Modal support
pip install -e "./adapters/python[modal]"
```

The npm CLI package and the `raytrace-cli` wheels also bundle this adapter
source. The adapter requires Python 3.10 or newer. To install it from a CLI
wheel in the same Python environment, choose the provider extra you need.

```bash
adapter=$(python -c 'from pathlib import Path; import raytrace; print(Path(raytrace.__file__).parent / "app/adapters/python")')
python -m pip install "$adapter[e2b]"  # or "$adapter[modal]"
```

Managed Claude runs currently use permission bypass. Use disposable, isolated
sandboxes and grant access only to the files and credentials needed for the task.

## Quick Start

### E2B

```python
from e2b import Sandbox
from raytrace_adapters import wrap_e2b

sbx = Sandbox.create(timeout=600)
try:
    rt = wrap_e2b(sbx, watched_paths=["calc.py"], strip_sudo=True)
    rt.exec("python3 -m unittest discover -v", call_id="run_tests")
    bundle = rt.collect_evidence()
    print(bundle.verify_integrity(), bundle.verify_claim("run_tests", claimed_exit_code=0))
finally:
    sbx.kill()
```

### Modal (`runtime="vm"`)

```python
import modal
from raytrace_adapters import wrap_modal

app = modal.App.lookup("raytrace-demo", create_if_missing=True)
img = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates")
sbx = modal.Sandbox.create(app=app, image=img, runtime="vm", timeout=600)
try:
    rt = wrap_modal(sbx, watched_paths=["calculator.py"])
    rt.upload_repo("./my-repo")
    rt.enable_dashboard_capture(sandbox_name="modal-demo")
    rt.run_claude("Fix the failing tests and run unittest to verify.")
    rt.pull_evidence_db("./out/modal-evidence")
finally:
    sbx.terminate()
```

## Claude session and tool IDs

With `enable_dashboard_capture()` or `run_claude(record_dashboard=True)`, Claude runs
with the sandbox session ID. Hooks assign individual tool IDs to shell commands
and file operations. The adapter ignores overrides for `RAYTRACE_SESSION` and
`RAYTRACE_CALL_ID` in the managed launch environment.

The returned `ExecResult.call_id` labels the launch receipt (default `claude_run`).
Use `ExecResult.exit_code` for the launch outcome and the individual tool IDs
for evidence queries. Looking up the receipt label with `exits_for_call()` or
`verify_claim()` cannot verify a managed session. Ordinary `exec()` and
`run_claude()` without managed hooks retain their process markers.

The recorder checks the resolved Node executable. Setup migrates the adapter’s
old Node symlink to a regular executable. Custom images need Node 22 or later
resolving to `/usr/local/bin/node` or `/usr/bin/node` for managed capture.

## Root and child exit claims

`assess_exits(call_id, launcher_exit_code=receipt.exit_code)` distinguishes the
launcher receipt, a kernel-observed root exit, child exits and unclassified
exits. The root must have a unique recorded namespace-boundary parent (`ppid=0`)
and a matching PID and process-start timestamp. A receipt by itself does not
verify a root; missing, conflicting or older evidence gives `root_status="unknown"`.
`failed_children` retains nonzero or signal-terminated child exits, including
failures handled by a successful shell. An exit code alone cannot prove that a
task or file outcome is correct.

```python
receipt = rt.exec("exec /bin/sh -c 'git status >/dev/null 2>&1 || true'")
bundle = rt.collect_evidence()
assessment = bundle.assess_exits(receipt.call_id, receipt.exit_code)
print(assessment.root_status, assessment.failed_children)
# Explicit root claims require a verified root; unknown is a discrepancy.
print(bundle.verify_root_claim(receipt.call_id, 0))
```

For a known root, `verify_claim(call_id, code)` compares its exit code. When
root evidence is unavailable, the default retains the historical conservative
call-level comparison for compatibility. Use `verify_root_claim(call_id, code)` to require verified root evidence,
`verify_call_claim(call_id, code)` to always use the historical comparison, or
`verify_process_claim(call_id, pid, code)` to check one specific, unambiguous recorded process.
For a managed session, use individual tool IDs as described above. Ordinary
launches without a recorded boundary exec may have no verifiable root; explicitly
re-executing the shell is one way to record it.

New bundles include `process_start_ns` when the collector provides it; that
field is included in the integrity hash. Existing records without it retain
their original canonical representation and hash. `exits_for_call()` keeps its
historical call-level list for existing consumers.

## Tests

```bash
# Offline unit tests (no credentials or network required)
python3 -m unittest discover -s adapters/python/tests -p "test_*.py" -v

# Live deterministic lie-detection + tamper suite (requires E2B_API_KEY and/or MODAL_TOKEN_ID + MODAL_TOKEN_SECRET)
python3 adapters/python/tests/live_verify_e2b_and_modal.py e2b modal

# Live Claude Code + Git repo fix suite (also requires ANTHROPIC_API_KEY or OPENROUTER_API_KEY)
python3 adapters/python/tests/live_verify_claude_repo.py e2b modal

# Live Modal VM run producing a local dashboard-ready evidence.db
python3 adapters/python/tests/run_modal_for_dashboard.py --out ./tmp/modal-evidence
```
