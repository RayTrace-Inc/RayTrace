---
title: "Hermes Agent"
description: "Run and record Hermes Agent in a sandbox or on your host."
---

<Note>The Hermes launcher and `--hermes` shortcut are on `main` and are unavailable in the npm CLI at 1.3.0.</Note>

RayTrace supports **Hermes Agent** (`hermes-agent`) in local sandboxes and via `raytrace hermes` on the host, recording prompts, model responses, and tool calls over its OpenAI-compatible API path.

## Launching in a Sandbox

```sh
raytrace sandbox create --local --agent hermes
raytrace connect --hermes
```

`AGENTS.hermes` (`src/agents.mjs`) starts `hermes chat` inside the sandbox container. `worker/sandbox/Dockerfile` installs `hermes-agent` (pinned in `worker/sandbox/agents.json` via `HERMES_VERSION`) inside its own isolated virtual environment at `/opt/env/hermes` with a `/usr/local/bin/hermes` symlink, leaving the user's `/opt/env/venv` untouched.

## Model Calls & Credential Isolation

- **In a sandbox:** `mechanics.set_token()` and `mechanics.install_claude_hooks()` write a root-owned managed `/etc/hermes/config.yaml` pointing `model` (`provider: custom`, `base_url`) at `/raytace/hermes/<sandbox-token>/v1` on the sandbox bridge (`proxy/sandbox-bridge.mjs`) and pinning all `auxiliary.*` tasks to `provider: "main"`. `mechanics.shell()` copies that managed config into an isolated `HERMES_HOME=/home/node/.raytace-hermes`, exports `OPENAI_BASE_URL` (leaving `OPENAI_API_KEY` unset unless supplied by an env profile), strips direct provider keys (`OPENROUTER_API_KEY`, `NOUS_API_KEY`, etc.), and launches `hermes chat --provider custom` so env profiles or saved configs cannot bypass recording.
- **Host launcher (`raytrace hermes [args...]`):** `proxy/hermes-config.mjs` (`hermesEnv`) strips direct provider keys (`OPENROUTER_API_KEY`, `NOUS_API_KEY`, `RAYTRACE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, etc.) and isolates `HERMES_HOME` for `chat` launches with a managed `config.yaml` pinning all `auxiliary.*` tasks to `provider: "main"`. `hermesArgs` passes `chat --provider custom` (and `-m <defaultModel>` when omitted) only for `chat` (and the default invocation), leaving subcommands like `version`, `auth`, and `model` untouched.

## Tool Call Recording & Classification

Hermes OpenAI Chat Completions responses are normalized into RayTrace's `function_call` items by the proxy adapter, and `proxy/call-category.mjs` maps Hermes built-in tools (`terminal`, `read_file`, `write_file`, `patch`, `search_files`, `web_extract`, `delegate_task`, `execute_code`, `process`, `todo`, `clarify`) for verification and dashboard display.
