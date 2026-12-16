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

## Root and child exit verdicts

A command can succeed after a child it handled failed (Git checks that exit 128
inside a run that exits 0), and a wrapper can exit 0 after a test failed
(`pytest || true`). `bundle.assess_exits(call_id)` keeps these apart:

```python
a = bundle.assess_exits("run_tests", launcher_exit_code=result.exit_code)
a.root_status        # "succeeded" | "failed" | "unknown"
a.verified           # True only for a kernel-observed exit of the identified root
a.root_source        # "observed_root" | "launcher_receipt" | "none"
a.root_confidence    # "direct" | "sole_process" | "ambiguous" | "missing" | "no_processes"
a.failed_children    # child processes that exited non-zero, with pid, ppid, exe and argv
```

The root is the one process under the call whose parent is outside the call's
own processes. The order of exits is never used to pick it. A PID's exit is
matched only at or after its first exec, so an earlier process that reused the
PID is not counted. When the parent tree names more than one candidate, or the
root's exit was not recorded, the status is `unknown`. A launcher receipt
(`launcher_exit_code`, the host-side exit code) can fill the status, but it is
never marked `verified`.

`verify_claim(call_id, claimed_exit_code)` uses the verified root exit when
there is one, so a handled child failure no longer contradicts a successful
root. Without a verified root it keeps the previous check: any non-zero exit
contradicts a claimed 0. To check a claim about one program, pass its name:
`verify_claim(call_id, 0, process="pytest")` compares only that program's
exits, root or child.

Compatibility: `Discrepancy` gains an optional `assessment` field. The verdict is
computed from the bundle on demand and is not stored in it, so
`canonical_payload()`, `bundle_sha256` and `verify_integrity()` are unchanged
and older bundles stay readable. A PID that is reused by a second process inside
the same call is treated as one process.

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
