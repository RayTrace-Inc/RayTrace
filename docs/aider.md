# Aider Support

RayTrace installs Aider (`aider-chat`) in the sandbox image and records its OpenAI-compatible chat requests in the same session as sandbox runtime evidence.

## Start Aider

```sh
raytrace sandbox create --local --agent aider
# or, in an existing sandbox:
raytrace connect --aider
```

`--agent aider` starts Aider with the `openai/gpt-4o` model, `diff-func` edit format, and `--yes-always`. The last option accepts Aider confirmations; the sandbox contains its commands. Provide `OPENAI_API_KEY` inside the sandbox before starting Aider; cloud users can attach a RayTrace Env Profile. RayTrace sets Aider's OpenAI API base to its authenticated sandbox bridge, which forwards requests to the local RayTrace proxy and records prompts, responses, and function-call edits. See [Aider's API key docs](https://aider.chat/docs/config/api-keys.html) for provider configuration.

The proxy maps Aider's `replace_lines` function calls to RayTrace `Edit` tool calls. The sandbox collector records the processes and file changes Aider produces alongside the model trace.
