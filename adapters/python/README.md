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
    rt = wrap_modal(sbx, watched_paths=["calculator.py"], auto_start=False)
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

When uploading a baseline repo, pass `auto_start=False` to `wrap_e2b()` / `wrap_modal()` and call `upload_repo()` before `start()` or `enable_dashboard_capture()`. That stages the repository into `/workspace` before the collector starts so edits to existing files are recorded as `changed` rather than `created`.

After the last agent run, keep the sandbox running for the observation period.
Then call `rt.end_watch()` before `rt.pull_evidence_db(...)` and before stopping
the sandbox. The recorded marker establishes the watch end. The adapter waits up
to about ten seconds for a later recorder heartbeat to confirm coverage. If
recording did not cover the marker, the watch remains unknown. Endpoint health
requires its own evidence.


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
        print(name, source["state"], source["reason"], source["detail"], source["progress"])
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

Calling it again continues both sources from their saved cursors, and stores nothing twice. A fact page and
its cursor are saved together.

`watch_end_clock_unavailable` in `incomplete_reasons` means the sandbox clock could not be read, so the end
from `rt.end_watch()` has no time yet. Everything read is saved. Call `pull_evidence_db()` again while the
sandbox is running: the same end is then given its time.

A reset or an unusable cursor does not clear by retrying:

- `events_source_reset`, `facts_source_reset`: the VM's `runtime.db` was replaced.
- `events_checkpoint_corrupt`, `facts_checkpoint_corrupt`: the saved cursor is unusable. It is not guessed
  or repaired.

What to do: the facts and events the VM's `runtime.db` holds are still in the downloaded copy
(`error.files["runtime_db"]`), so read them there. For an export that can complete, start a fresh sandbox:
it starts clean.

- **File facts are only in `runtime.db`.** `evidence.db` keeps network and DNS facts; `read_by_kind` and
  `stored_in` give the counts and the place. The export is incomplete if the `runtime.db` copy ends before
  either boundary.
- **Old facts are removed in the VM** after 14 days, or beyond the newest 50,000 per container. If
  retention removed unread facts of this container — either before the first export or between two exports
  — the export reports `facts_removed_by_retention` with state `unknown`: those facts are gone from both
  the export and `runtime.db`. Removing only facts already exported does not affect completeness.
- A workload that keeps changing the same facts may never reach the end of the list. Stop it before exporting.

## Claude session and tool IDs

By default, `run_claude()` gives Claude's root process the sandbox session ID
without a tool call marker, whether dashboard capture is enabled or not. With
dashboard capture, hooks assign individual tool IDs to shell commands and file
operations. A caller-supplied `call_id` deliberately marks the root. The adapter
ignores environment overrides for `RAYTRACE_SESSION` and `RAYTRACE_CALL_ID`.

The returned `ExecResult.call_id` labels the launch receipt (default `claude_run`).
Use `ExecResult.exit_code` for the launch outcome and the individual tool IDs
for evidence queries. The default receipt label is not process identity, so
looking it up with `exits_for_call()` or `verify_claim()` cannot verify a Claude
session. Ordinary `exec()` and `run_claude()` with an explicit `call_id` retain
their root process markers.

For another managed agent, use `rt.exec("agent command", session_only=True)`.
The root process receives `RAYTRACE_SESSION` but no `RAYTRACE_CALL_ID`;
tool launchers may supply distinct IDs to their own children. Pass an explicit
`call_id` to mark the root deliberately. Ordinary `exec()` still generates a
fresh call ID when none is supplied. `RAYTRACE_SESSION` and `RAYTRACE_CALL_ID`
in `env` never override these choices, and each launch builds a fresh environment.
The returned `ExecResult.call_id` for an unmarked launch is a receipt label,
not an observed process identity. A child without a marker remains unmarked.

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
# Explicit root claims require a verified root; missing evidence returns UnknownClaim.
print(bundle.verify_root_claim(receipt.call_id, 0))
```

When a boundary exec is present, `verify_claim(call_id, code)` checks only
the root. A successful wrapper can have failed children. Inspect
`assessment.failed_children` or use `verify_process_claim` for a specific test.
Without a boundary exec, the default uses `verify_call_claim` across matched
exits. Use `verify_root_claim` to require a root. Verification returns `None`
for a match, `Discrepancy` for a contradiction, or `UnknownClaim` when the
evidence cannot establish the result. Legacy bundles remain readable.
For a managed session, use individual tool IDs as described above. Ordinary
launches without a recorded boundary exec may have no verifiable root; explicitly
re-executing the shell is one way to record it.

New bundles include `process_start_ns` when the collector provides it; that
field is included in the integrity hash. Existing records without it retain
their original canonical representation and hash. `exits_for_call()` returns only exits with matching lifetimes.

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
