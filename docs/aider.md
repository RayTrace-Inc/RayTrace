# Aider Support

RayTrace installs Aider (`aider-chat`) in the sandbox image and records its OpenAI-compatible chat requests in the same session as sandbox runtime evidence.

## Start Aider

```sh
raytrace sandbox create --local --agent aider
# or, in an existing sandbox:
raytrace connect --aider
```

`--agent aider` starts Aider with `--edit-format diff-func --yes-always` (no model is hardcoded, so Aider uses the model configured via `AIDER_MODEL` or its default OpenAI-compatible provider). `--yes-always` accepts Aider confirmations; the sandbox contains its commands. Sign in with your own provider key inside the sandbox (`OPENAI_API_KEY`, or OpenRouter/custom key via `AIDER_MODEL`; cloud users can attach a RayTrace Env Profile). RayTrace sets `AIDER_OPENAI_API_BASE` to its authenticated sandbox bridge, which forwards allowed requests (`/v1/models`, `/v1/chat/completions`, `/v1/responses`) to the local RayTrace proxy and records prompts and responses verbatim. See [Aider's API key docs](https://aider.chat/docs/config/api-keys.html) for provider configuration.

At read time, the dashboard adapts Aider's `replace_lines` function calls to RayTrace `Edit` tool calls (mapping `path` / `edits[0].path` to `file_path`) while keeping the stored model response unchanged. The sandbox collector records the processes and file changes Aider produces alongside the model trace.
