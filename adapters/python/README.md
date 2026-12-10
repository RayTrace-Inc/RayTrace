# RayTrace Sandbox Adapters (Python)

Provider-agnostic evidence capture for third-party sandboxes: **L2 Guest-Kernel** for Linux microVMs (**E2B** and **Modal `runtime="vm"`**), and **L1 Perimeter** for Modal's default **`runtime="gvisor"`** sandboxes.

Each adapter runs RayTrace's existing gVisor `runsc` + `collector.py` + `engine.py` recorder inside the microVM outside the agent's container boundary, without requiring `systemd` or Docker.

## Supported Providers

| Provider | Helper | Requirement | Assurance Level |
|---|---|---|---|
| **E2B** | `wrap_e2b(sandbox, ...)` | Standard E2B Firecracker microVM | **L2 (Guest-Kernel)** |
| **Modal** | `wrap_modal(sandbox, ...)` | `modal.Sandbox.create(..., runtime="vm")` *(default `runtime="gvisor"` raises `UnsupportedModalRuntimeError`)* | **L2 (Guest-Kernel)** |
| **Modal default** | `wrap_modal_gvisor(sidecar, ...)` | `modal.Sandbox.create()` + a Sidecar *(the assistant's own container is the agent boundary)* | **L1 (Perimeter)** |

## Install

```bash
# Install with E2B support
pip install -e "./adapters/python[e2b]"

# Install with Modal support
pip install -e "./adapters/python[modal]"
```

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

### Modal default (`runtime="gvisor"`) — L1 perimeter

`wrap_modal()` needs `runtime="vm"`, because `runsc` cannot nest inside gVisor.
That leaves a plain `modal.Sandbox.create()` with no evidence, so this adapter
records from **outside** the agent container instead, over a Modal **Sidecar**,
and labels the result `L1`.

```python
import modal
from raytrace_adapters import wrap_modal_gvisor

sbx = modal.Sandbox.create(app=app, image=img, timeout=600)  # default gVisor
sidecar = modal.Sandbox.create(app=app, image=img)           # outside the agent

rec = wrap_modal_gvisor(
    sidecar,
    sandbox=sbx,                       # so the runtime="vm" guard can fire
    session_id="sess-1",
    outbound_proxy_url="http://egress:8080",   # optional
)
res = rec.run("call_1", "pytest -q")
bundle = rec.bundle()                  # assurance_level == "L1"
```

**What L1 means here.** This is perimeter evidence, not kernel evidence. The
bundle says so in `assurance_level`, and the table below is what the adapter
will and will not claim:

| Fact family | Where it comes from | Honest limit |
|---|---|---|
| `execs`, `exits` | The outer exec wrapper in the sidecar, host-side | Not kernel-observed. A compromised sidecar channel is invisible to it |
| `facts` (file changes) | A host-side workspace diff around each call | Misses a change reverted within one call; no in-container watcher |
| `facts` (network) | The `outbound_proxy_url` egress log, when supplied | **Omitted**, never guessed, when no proxy is given |
| `collector_healthy` | A sidecar health round-trip | `false` when the round-trip fails, so a broken perimeter degrades visibly |

`verify_claim()` works here for the same reason it works at L2: the exit code
comes from the wrapper, not from the agent's message, so an agent that claims
`exit 0` for a failing run is caught.

**What it does not do.** It does not claim `L2`, it does not report kernel
facts the gVisor boundary cannot give it, and it does not synthesise `execs`
from the agent's own tool-call log. Passing a `runtime="vm"` sandbox raises
`UnsupportedModalGvisorError` and points at `wrap_modal()`, because silently
recording a microVM as perimeter evidence would overclaim the other way.

The adapter, the transport and `wrap_modal_gvisor()` do not import `modal` at
all — pass a fake sidecar in tests and nothing provider-specific is needed.
Provider SDKs stay an optional extra, and `sdk/` is untouched.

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
