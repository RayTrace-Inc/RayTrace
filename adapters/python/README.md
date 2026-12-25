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

## Process start identity (E2B and Modal)

Both E2B and Modal `runtime="vm"` run the same gVisor `collector.py` recorder and expose
optional process start identity on `ExecEvent` and `ProcessExit`:

| Provider | Start-time field | Source | Clock | Unit |
|---|---|---|---|---|
| **E2B** (`provider="e2b"`) | `process_start_ns` | `gvisor_seccheck.thread_group_start_time` | `realtime` | `ns` |
| **Modal VM** (`provider="modal_vm"`) | `process_start_ns` | `gvisor_seccheck.thread_group_start_time` | `realtime` | `ns` |

- `process_start_ns` is stored as a decimal string so 64-bit nanosecond values keep exact
  precision across `to_json()` and `EvidenceBundle.from_json()`.
- `lifetime_id` scopes identity to `provider:sandbox_id:session_id:container_id:pid:process_start_ns`.
- `exits_for_call()` joins strictly on `(pid, process_start_ns)` (and rejects incompatible
  known clocks). Missing, zero, or invalid start times stay `None` and are never inferred
  from event timestamps or PID alone; `identity_status_for_call()` reports
  `unknown_missing_exec_start`, `ambiguous_exit_missing_start`, `ambiguous_clock_mismatch`,
  or `partial_unknown_identity`.
- Legacy bundles without these optional fields remain readable and retain their original
  SHA-256 digests (`canonical_payload()` omits unset optional identity fields).
- When `source` is not `"gvisor_seccheck"` and no explicit `start_time_source` /
  `start_time_clock` is present, those fields are recorded as `"unknown"`.

Verification returns `None` for a match, `Discrepancy` for a contradiction,
or `UnknownClaim` when the recording cannot establish the result. Missing
identities and conflicting markers cannot establish a contradiction.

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

### Seeding workspace files

`write_workspace_file` replaces the destination with a file owned by UID/GID
1000 and mode 0644. The workload user can edit it. Other guest users can read
it, so keep secrets out of seeded files. Parent directories retain their own
permissions. Use the host helper to replace a seed again, since an unprivileged
container root may lack permission to write the workload user's file directly.
