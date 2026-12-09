# OpenCode Support

RayTrace supports **OpenCode** (`@opencode/cli`) in sandboxes and trace recording, over both of its wire formats.

## Launching in a Sandbox

```sh
raytrace sandbox create --local --agent opencode
raytrace connect --opencode
```

`AGENTS.opencode` (`src/agents.mjs`) starts `opencode` inside the sandbox container, where `@opencode/cli` is installed alongside Claude Code, Codex, and Gemini CLI (`worker/sandbox/agents.json` & `worker/sandbox/Dockerfile`, pinned by `OPENCODE_VERSION`).

## Model Calls

`mechanics.py` writes OpenCode's system config (`/etc/opencode/opencode.json`, root-owned, which a project file cannot widen) with two providers that both point at this machine's sandbox bridge:

- `raytace` (`@ai-sdk/openai-compatible`) — OpenAI Chat Completions, the format `proxy/chat-completions.mjs` normalizes;
- `raytace-anthropic` (`@ai-sdk/anthropic`) — the Messages format, which the proxy routes to Anthropic.

`shell()` exports `RAYTACE_OPENCODE_KEY` (the sandbox's token, `/home/node/.raytace/sandbox-token`) as the key both providers send, and both providers' `settings.baseURL` ends in `/raytace/opencode/v1`, the path `proxy/sandbox-bridge.mjs` relays. That relay accepts `/v1/{responses,chat/completions,messages}`, resolves the sandbox from the token, drops the credential before the proxy sees it, and stamps the session headers, so a sandbox's traffic is never filed under another's.

## Trace & Tool-Call Recording

`proxy/opencode-adapter.mjs` normalizes either wire format into RayTrace's trace shape. OpenCode's own tool names (`bash`, `read`, `write`, `edit`, `patch`, `grep`, `glob`, `list`, `webfetch`, `task`) are kept as sent, and `proxy/call-category.mjs` and `src/file-policy.mjs` classify them, so a trace shows the call the agent made and runtime attribution and file-policy checks work identically.

A chat response's `tool_calls` and a Messages response's `tool_use` blocks (or their streamed deltas) become `function_call` items, which is what `agent_tool_calls` rows are made from; a tool result the agent sends back is recorded as that call's report, never as evidence of its own.
