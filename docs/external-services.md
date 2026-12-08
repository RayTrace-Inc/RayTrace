# External Service Access for Local Sandboxes

Local sandboxes reach external services through the host's authenticated sandbox bridge (`/raytace/external/<service>/...`) so long-lived credentials never enter the VM.

## Connector Interface (`proxy/external-services.mjs`)

Each service connector implements `{ service, handle(req, res, ctx) }` and is registered with `createExternalServiceRegistry()`:
- `ctx.sandboxId` & `ctx.sandbox`: authenticated via `x-raytace-sandbox-token` against `~/.raytrace/sandboxes.json`.
- `ctx.recordAccess(entry)`: records `{ timestamp, sandbox_id, service, action, target, allowed, status, detail }` without logging credentials.

## GitHub Relay (`proxy/connectors/github.mjs`)

Routes `/raytace/external/github/<owner>/<repo>.git/{info/refs,git-upload-pack,git-receive-pack}`:
- **Zero tokens in VM**: injects the host's `gh auth token` only when forwarding upstream to `https://github.com`.
- **Repo scope**: rejects repositories not attached to the sandbox (`403`), and rejects `git-receive-pack` on read-only repos.
- **Branch scope**: parses raw and gzipped `git-receive-pack` pkt-line commands and allows pushes only to `refs/heads/raytrace/<sandbox-id-8>/...`, blocking `main`, other branches, and ref deletions (`0000...`).
