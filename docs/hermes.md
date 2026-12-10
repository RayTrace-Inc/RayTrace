# Hermes Agent Support

RayTrace supports **Hermes Agent** (`hermes-agent`) in local sandboxes and via `raytrace hermes` on the host, recording prompts, model responses, and tool calls over its OpenAI-compatible API path.

## Launching in a Sandbox

```sh
raytrace sandbox create --local --agent hermes
raytrace connect --hermes
```

`AGENTS.hermes` (`src/agents.mjs`) starts `hermes chat` inside the sandbox container. `worker/sandbox/Dockerfile` installs `hermes-agent` (pinned in `worker/sandbox/agents.json` via `HERMES_VERSION`) inside its own isolated virtual environment at `/opt/env/hermes` with a `/usr/local/bin/hermes` symlink, leaving the user's `/opt/env/venv` untouched.

## Model Calls & Credential Isolation

- **In a sandbox:** `mechanics.shell()` exports `OPENAI_BASE_URL` pointing at `/raytace/hermes/<sandbox-token>/v1` on the sandbox bridge (`proxy/sandbox-bridge.mjs`), which validates the sandbox token, strips client `x-raytace-*` headers, stamps session identity headers, and relays `/v1/models`, `/v1/chat/completions`, and `/v1/responses` to the host proxy.
- **Host launcher (`raytrace hermes [args...]`):** `proxy/hermes-config.mjs` (`hermesEnv`) strips configured provider keys (`OPENROUTER_API_KEY`, `RAYTRACE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`) so Hermes cannot call providers directly and skip recording, passing only the local proxy URL and token.

## Tool Call Recording & Classification

Hermes OpenAI Chat Completions responses are normalized into RayTrace's `function_call` items by the proxy adapter, and `proxy/call-category.mjs` maps Hermes built-in tools (`terminal`, `read_file`, `write_file`, `patch`, `search_files`, `web_extract`, `delegate_task`, `execute_code`, `process`, `todo`, `clarify`) for verification and dashboard display.
