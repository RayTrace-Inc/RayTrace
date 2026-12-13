# RayTrace Sandbox Adapters (TypeScript)

**L2 Guest-Kernel** evidence capture for **E2B** sandboxes, for Node callers. This is the TypeScript counterpart of [`adapters/python`](../python): it drives the same recorder (gVisor `runsc`, `collector.py` and `engine.py`) with the same shell scripts, and seals the same `EvidenceBundle`.

A bundle sealed by either adapter verifies in the other. The seal is SHA-256 over the canonical JSON Python writes (`sort_keys=True`, `separators=(",", ":")`, `ensure_ascii=True`), and `test/evidence-parity.test.mjs` checks that byte for byte, non-ASCII paths and signal exits included.

| Provider | Helper | Requirement | Assurance level |
|---|---|---|---|
| **E2B** | `wrapE2B(sandbox, options)` | A standard E2B Firecracker microVM, `e2b` v2 SDK | **L2 (Guest-Kernel)**, only when the isolation check passes |

## Install

Node `^22.16.0 || >=24` (it reads `runtime.db` with the built-in `node:sqlite`, so there is no native dependency). The `e2b` SDK is an optional peer dependency: the evidence and parsing code never imports it.

```bash
npm install e2b
```

## Quick start

```js
import { Sandbox } from 'e2b';
import { wrapE2B } from './adapters/ts/src/index.mjs';

const sbx = await Sandbox.create({ timeoutMs: 10 * 60_000 });
try {
  const rt = await wrapE2B(sbx, { watchedPaths: ['/workspace'], stripSudo: true });
  await rt.writeWorkspaceFile('calc.py', 'def add(a, b):\n    return a + b\n');
  const run = await rt.exec('python3 -m unittest discover -v', { callId: 'run_tests' });
  const bundle = await rt.collectEvidence();
  console.log(bundle.verifyIntegrity(), bundle.verifyClaim('run_tests', 0)); // true, null when the claim holds
} finally {
  await sbx.kill();
}
```

`verifyClaim(callId, claimedExitCode)` returns `null` when the claim matches what the kernel recorded, or a `Discrepancy` with the observed exit codes (a signal reads as `128 + n`). `EvidenceBundle.fromJSON(text)` reads a bundle written by either adapter, and `rt.postEvidence(bundle, url, token)` sends one to an ingest endpoint with the `x-raytrace-bundle-sha256` header.

Other providers: implement `SandboxTransport` (`runHost`, `readBytes`, `writeBytes`, all async) and pass it to `new RayTraceSandbox(transport, options)`.

## Trust boundary

- The recorder runs on the VM as root, **outside** the gVisor container the agent's commands run in. `exec` goes through `runsc exec` with `RAYTRACE_CALL_ID` and `RAYTRACE_SESSION`, so every process (children and background jobs included) is tagged by the kernel, not by the agent.
- Commands run as **uid 1000** by default (`agentUser`, set it to `null` for the container's root). With `stripSudo: true`, passwordless sudo is removed from the VM first.
- `start()` runs an isolation check from the VM and throws `UnsupportedRuntimeError` instead of labelling weaker evidence `L2`. It checks three things: `/etc/raytace`, `/var/lib/raytace` and `/run/raytace` are root-only (`0700`), the collector socket is up, and the container masks all three directories with read-only tmpfs. It also checks that no `runsc` process carries a `--TESTONLY` flag. The check runs on the VM, not in the container, so it adds no exec to the evidence.
- `runtime.db` is copied off the VM with SQLite's online backup and parsed locally. If the collector died, the bundle says `collector_healthy: false`.

## Egress

The first `start()` on a VM downloads the pinned gVisor release (`storage.googleapis.com/gvisor`, sha512 checked) and clones `RayTrace-Inc/RayTrace` from GitHub (both skipped when prebaked into the template). The adapter never contacts cloud metadata endpoints.

## Tests

```bash
cd adapters/ts
npm test            # offline: no credentials, no network
npm run live:e2b    # live: needs E2B_API_KEY and `npm install e2b`; the sandbox is always killed
```

- `evidence-parity.test.mjs`: a fixture bundle sealed by the Python adapter verifies here, the same `runtime.db` gives that bundle byte for byte, a bundle sealed here verifies in Python, and any edited field breaks the seal.
- `commands-parity.test.mjs`: the Python and TypeScript recorders send the VM identical scripts for the same IDs and options.
- `sandbox.test.mjs`: start order, isolation-check failures, exec tagging and quoting, lie detection (exit codes, signals, missing exits), the E2B transport (`CommandExitError`, timeouts, base64 file transfer), and the ingest request.

The tests that run Python are skipped when `python3` isn't installed. `npm run fixtures` regenerates `test/fixtures/python-sealed-bundle.json` from `runtime-rows.json` with the Python adapter.

## Known limits

- **E2B only.** A Modal transport would follow `wrap_modal` and its `runtime="vm"` guard.
- **No dashboard export.** The Python-only extras are not ported: `enable_dashboard_capture`, `pull_evidence_db`, `run_claude` and `upload_repo`. `evidence.db` and the dashboard still come from the Python adapter.
- **Setup time.** The first `start()` on a fresh VM takes about 45 seconds (runsc download and repo clone); a template with both prebaked skips that.
