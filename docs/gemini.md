# Gemini CLI Support

RayTrace supports **Google Gemini CLI** (`@google/gemini-cli`) in sandboxes and trace recording.

## Launching in a Sandbox

```sh
raytrace sandbox create --local --agent gemini
raytrace connect --gemini
```

`AGENTS.gemini` (`src/agents.mjs`) starts `gemini --yolo` inside the sandbox container, where `@google/gemini-cli` is installed alongside Claude Code and Codex (`worker/sandbox/agents.json` & `worker/sandbox/Dockerfile`).

## Trace & Tool-Call Recording

`proxy/gemini-adapter.mjs` normalizes Gemini `generateContent` / `streamGenerateContent` exchanges (`contents`, `systemInstruction`, `candidates`, `usageMetadata`) into RayTrace's standard trace shape and maps Gemini CLI tool calls (`run_shell_command` → `Bash`, `read_file` → `Read`, `write_file` → `Write`, `replace` → `Edit`, `glob` → `Glob`, `search_file_content` → `Grep`) so runtime attribution and file-policy checks work identically.
