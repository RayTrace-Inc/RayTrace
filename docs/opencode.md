---
title: "OpenCode"
description: "Run and record OpenCode in a sandbox."
---

RayTrace supports **OpenCode** (`@opencode/cli`) in sandboxes and trace recording, over both of its wire formats.

## Launching in a Sandbox

```sh
raytrace sandbox create --local --agent opencode
raytrace connect --opencode
```

`AGENTS.opencode` (`src/agents.mjs`) starts `opencode --auto` inside the sandbox container, where `@opencode/cli` is installed alongside Claude Code, Codex, and Gemini CLI (`worker/sandbox/agents.json` & `worker/sandbox/Dockerfile`, pinned by `OPENCODE_VERSION`). Note: we pin `@opencode/cli` rather than the older `opencode-ai` package name found in some docs — on npm, `@opencode/cli` is published by OpenCode's maintainer and points at the project's current repository.

## Model Calls

`mechanics.py` writes OpenCode's system config (`/etc/opencode/opencode.json`, root-owned, which a project file cannot widen) with two providers that both point at this machine's sandbox bridge:

- `raytace` (`@ai-sdk/openai-compatible`, using `OPENAI_API_KEY`) — OpenAI Chat Completions, the format `proxy/chat-completions.mjs` normalizes;
- `raytace-anthropic` (`@ai-sdk/anthropic`, using `ANTHROPIC_API_KEY`) — the Messages format, which the proxy routes to Anthropic.

Following the Gemini bridge design, the sandbox token (`/home/node/.raytace/sandbox-token`) travels in the URL path (`/raytace/opencode/<token>/v1`, set in `/etc/opencode/opencode.json` by `set_token()` and exported as `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` in `shell()` for `--opencode`), while the user signs in to their model provider inside the sandbox and OpenCode sends their provider key untouched. `proxy/sandbox-bridge.mjs` accepts `/raytace/opencode/<token>/v1/{models,responses,chat/completions,messages}`, resolves the sandbox from the URL token, strips client `x-raytace-*` headers, stamps the session headers, and forwards the provider credential to the host proxy.

## Trace & Tool-Call Recording

`proxy/opencode-adapter.mjs` normalizes either wire format into RayTrace's trace shape. OpenCode's own tool names (`bash`, `read`, `write`, `edit`, `patch`, `grep`, `glob`, `list`, `webfetch`, `task`) are kept as sent, and `proxy/call-category.mjs` and `src/file-policy.mjs` classify them, so a trace shows the call the agent made and runtime attribution and file-policy checks work identically.

A chat response's `tool_calls` and a Messages response's `tool_use` blocks (or their streamed deltas) become `function_call` items, which is what `agent_tool_calls` rows are made from; a tool result the agent sends back is recorded as that call's report, never as evidence of its own.
