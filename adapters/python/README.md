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
from raytrace_adapters import IncompleteEvidenceError, wrap_modal

app = modal.App.lookup("raytrace-demo", create_if_missing=True)
img = modal.Image.debian_slim().apt_install("curl", "git", "ca-certificates")
sbx = modal.Sandbox.create(app=app, image=img, runtime="vm", timeout=600)
try:
    rt = wrap_modal(sbx, watched_paths=["calculator.py"])
    rt.upload_repo("./my-repo")
    rt.enable_dashboard_capture(sandbox_name="modal-demo")
    rt.run_claude("Fix the failing tests and run unittest to verify.")
    rt.pull_evidence_db("./out/modal-evidence")
except IncompleteEvidenceError as error:
    print("Evidence is incomplete:", error.status.get("incomplete_reasons"))
    print("Saved files:", *error.files.values())
    raise SystemExit(1)
finally:
    sbx.terminate()
```

## Exporting evidence

**"Complete" means the download got everything that was recorded. It does not mean the recorder saw
everything that happened.** Anything the recorder missed is missing from a complete export too. Known losses
are in `recorder_gaps`.

`pull_evidence_db()` reads two sources from the VM: process events and file/network facts. It returns
only when both were read to their end. Otherwise it saves what it has and raises `IncompleteEvidenceError`:

```python
from raytrace_adapters import IncompleteEvidenceError

try:
    files = rt.pull_evidence_db("./out/evidence", collect_timeout_seconds=120)
except IncompleteEvidenceError as error:
    files = error.files
    for name, source in error.status.get("sources", {}).items():
        print(name, source["state"], source["reason"], source["progress"])
```

`collect_timeout_seconds` (default 60) is the limit for each source. The status is also kept in
`rt.last_export_status`. Each entry in `sources` has:

- `state`: `complete`; `incomplete` (the end was not reached); or `unknown` (the end cannot be shown, for
  example `events_source_missing` when there are no events and no recorder reported this container, or
  `facts_source_missing` when no fact engine ran in the VM).
- `reason` and `detail`: why it is not complete, such as `facts_deadline_exceeded`.
- `boundary`: where it ends. Process events end at the last one present when the export began. Facts end at
  the end of their list, because a fact that changes moves to a new row.
- `progress`: the cursor, and the pages and rows read by this export.
- `recorder_gaps` (process events): losses the recorder itself reported.

Calling it again continues process events from the saved cursor and reads facts from the start. Neither is
stored twice.

- **File facts are only in `runtime.db`.** `evidence.db` keeps network and DNS facts; `read_by_kind` and
  `stored_in` give the counts and the place. The export is incomplete if the `runtime.db` copy ends before
  either boundary.
- **Old facts are removed in the VM** after 14 days, or beyond the newest 50,000 per container. Facts removed
  before an export are not reported as missing, so export long runs in time.
- A workload that keeps changing the same facts may never reach the end of the list. Stop it before exporting.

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
