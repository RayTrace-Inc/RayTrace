# Session-only launch: local before/after evidence

The real Python adapter was run twice against the same disposable local
Docker/gVisor container in a WSL Ubuntu Lima VM. The baseline adapter was loaded
from `e2c9eb9`; the patched adapter was loaded from `1b70144`.

- **Before:** ordinary `exec(command)` gives the harness a generated call ID.
  The unrelated `sleep 1` child inherits `call_00`.
- **After:** `exec(command, session_only=True)` retains the session but leaves
  that child without a call marker. The returned `call_00` is a receipt only.
- In both runs, two concurrent identical `sleep 2` commands inherit distinct
  explicit tool markers. Each recorded child has its own exact process start.

![Before: baseline adapter](before.png)
![After: session-only adapter](after.png)

These are browser screenshots of the accompanying evidence report, rendered
from sanitized live recorder rows in `recorded.json`. They are not dashboard
screenshots or screenshots of unit tests. The raw database remains local and
is not committed. No credentials or unrelated session data are included.

## Reproduce

Start a disposable local sandbox using `raytrace sandbox create --local`.
Find its full container ID with `limactl shell raytrace sudo docker ps --no-trunc`.
From a Linux checkout, run:

```sh
python3 adapters/python/tests/live_session_only_lima.py \
  --limactl /path/to/limactl --vm raytrace \
  --container FULL_DISPOSABLE_CONTAINER_ID \
  --output docs/evidence/session-only-872/recorded.json
python3 docs/evidence/session-only-872/render.py
```

Open `before.html` and `after.html` in a browser and capture each page at
1400 x 950. The checked-in PNGs were captured with headless Microsoft Edge.
Stop the disposable sandbox afterward.

The demo reuses the existing container by setting the adapter's runsc root to
Docker's runtime root and supplying a minimal Lima host transport. It exercises
the actual `exec()` and generated `runsc exec` commands, not provider bootstrap,
E2B/Modal SDKs, a Claude session, or the dashboard. Identity is read from recorded
markers and process start fields, never inferred from command similarity or
wrapper exit status. These are #872 demonstration cases, not substitutes for
the 72 recordings required by evals #4.
