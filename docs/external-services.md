# External Service Connectors (`#178`)

Local sandboxes access external services through host-side connectors behind the sandbox bridge (`/raytace/external/<service>/...`) so credentials stay on the host and every call is recorded.

- **GitHub relay (`proxy/connectors/github.mjs`)**: authenticates via host `gh auth token`, scopes clones/fetches/pushes to the sandbox's attached `repo` in `sandboxes.json`, restricts pushes to `refs/heads/raytrace/<8chars>/*`, configures `/home/node/.gitconfig` via `set_token`, and streams packs.
- **Audit evidence**: bridge dispatches persist rows in `external_access`, served via `GET /raytace/sandboxes/:id/external-access` and shown in the dashboard's **External access** panel.
