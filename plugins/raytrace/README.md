# RayTrace plugin for Claude Code

Run risky or unattended agent work in a [RayTrace](https://www.raytracer.si) sandbox, then check what the agent claimed against what the sandbox recorded.

## Install

Inside Claude Code:

```text
/plugin marketplace add RayTrace-Inc/RayTrace
/plugin install raytrace@raytrace
```

## What it adds

- **MCP server `raytrace`**: starts `npx -y @raytrace-cli/cli@latest mcp`, so your agent can create, open, stop and destroy sandboxes and run commands in cloud sandboxes. Nothing to install first.
- **`/raytrace:verify-agent-run`**: put risky work in a sandbox, then compare the agent's report with the recorded evidence.
- **`/raytrace:audit-agent-trace`**: audit an existing trace or sandbox run for suspicious activity.

The skills are the repository's [`skills/`](../../skills) folder, linked in here, so the plugin and a manual copy stay identical.

Local sandboxes need no account and upload nothing. Docs: <https://docs.raytracer.si/integrations>
