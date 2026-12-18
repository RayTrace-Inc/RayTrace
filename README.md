English | [中文](README.zh-CN.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/raytrace-dark.svg">
    <img src="docs/images/raytrace-light.svg" alt="RayTrace" width="290">
  </picture>
</p>

<p align="center">
  <strong>Run coding agents in a sandbox. Check their answers against what actually ran.</strong>
</p>

<p align="center">
  <a href="https://app.raytracer.si/demo">Try the demo</a> ·
  <a href="https://docs.raytracer.si/">Documentation</a> ·
  <a href="https://www.raytracer.si/">Website</a> ·
  <a href="https://discord.gg/k7VWV5Gac9">Discord</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/eye-dark.svg">
    <img src="docs/images/eye-light.svg" alt="The agent reports one read of ~/.bashrc. The kernel also records two writes." width="560">
  </picture>
</p>

## Why RayTrace?

When an agent says “all tests passed,” which tests did it run? Did it edit the tests, change the implementation, or skip the failing case?

- **Isolate the work.** Give the agent a copy of your Git project and keep your checkout untouched.
- **Check the result.** Compare the agent’s tool calls with process exit codes, file changes, and network connections recorded outside the sandbox.
- **Try another approach.** Fork a recorded run in Playground, change one instruction, and compare both outcomes with the same test command.

## Run your first local sandbox

Start in a Git repository on macOS or Linux with Node.js 22.16–22.x or 24+. See [setup requirements](https://docs.raytracer.si/quickstart) or the [experimental Windows guide](https://docs.raytracer.si/windows) for WSL2.

```sh
npm install -g @raytrace-cli/cli
raytrace doctor
raytrace sandbox create --local --name demo-box
raytrace connect demo-box --claude
```

Prefer Python? Replace the npm command with `pip install raytrace-cli`. The [PyPI package](https://pypi.org/project/raytrace-cli/) includes its own Node.js runtime.

The first run sets up a Linux VM and can take a few minutes. Sign in to Claude Code inside the sandbox when prompted. Claude Code and Codex run there with approval prompts disabled. Review the [isolation boundaries](https://docs.raytracer.si/how-it-works) before giving an agent access to sensitive files.

Try asking the agent to do one small task.

> Run the project’s tests. Pick one failure, explain its cause, and show me the command and exit code. Leave the files unchanged.

In another terminal on your machine, open the local dashboard.

```sh
raytrace open
```

Select your prompt, open **Sandbox evidence**, and check the exit code. Then open **Changes** to see whether the agent left any edits. When you finish, run `raytrace sandbox stop demo-box` on your machine. Closing the shell leaves the sandbox running.

## Read a trace

The [interactive demo](https://app.raytracer.si/demo) walks through a sample shop with failing cart and inventory tests. No account or installation is required.

**Tool calls** shows the agent’s side of the run. Follow the first test failure through the source inspection, two edits, and the final test run.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/tool-calls-dark.png">
    <img src="docs/images/tool-calls-light.png" alt="Five tool calls from the failing test run through the two edits and a passing run" width="860">
  </picture>
</p>

**Sandbox evidence** shows what ran. Find both `npm test` processes. The first exited with code 1 and the last with code 0. Open the [trace guide](https://docs.raytracer.si/reading-a-trace) to learn what each evidence label means.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/sandbox-evidence-dark.png">
    <img src="docs/images/sandbox-evidence-light.png" alt="Sandbox process list with exit codes for both test runs" width="860">
  </picture>
</p>

## How it works

A local sandbox runs under gVisor inside a Lima Linux VM. RayTrace brings two records together in the dashboard. The agent integration supplies the conversation and tool calls. A separate collector observes activity in the sandbox.

```mermaid
flowchart LR
  A[Git project] -->|Copy| B[Agent in sandbox]
  B -->|Prompts and tool calls| D[Dashboard]
  B -->|System calls| C[External collector]
  C -->|Processes, files and connections| D
```

## Supported agents

Replace `--claude` in the quickstart with the flag for your agent. Omit the flag for a shell.

| Agent | Launch flag | Setup and coverage |
| --- | --- | --- |
| Claude Code | `--claude` | [Local sign-in and recording](https://docs.raytracer.si/local-sandboxes) |
| Codex | `--codex` | [Local sandbox evidence](https://docs.raytracer.si/limitations) is available even when prompts are missing |
| Gemini CLI | `--gemini` | [Authentication and setup](https://docs.raytracer.si/gemini) |
| OpenCode | `--opencode` | [Provider configuration](https://docs.raytracer.si/opencode) |
| Hermes Agent | `--hermes` | [Check CLI version support](https://docs.raytracer.si/hermes) |

## Local or cloud?

| | [Local](https://docs.raytracer.si/local-sandboxes) | [Cloud](https://docs.raytracer.si/cloud-sandboxes) |
| --- | --- | --- |
| Workspace | Project copy in a VM on your machine | Selected project files uploaded to RayTrace |
| Dashboard | `raytrace open` | [Hosted dashboard](https://app.raytracer.si) |
| Recording access | Local user | Members of your organization |

## Security and privacy

Local traces live in `~/.raytrace`. Your agent still communicates with its model provider. Recording works without extra dashboard keys. Optional AI summaries can send trace content to configured providers. You can also [generate step summaries locally](https://docs.raytracer.si/limitations).

Review [what gets uploaded](https://docs.raytracer.si/cloud#what-is-uploaded), [file access rules](https://docs.raytracer.si/file-policy), and [privacy settings](https://docs.raytracer.si/privacy) before connecting a sensitive project.

## Developer guides

[CLI reference](https://docs.raytracer.si/commands) · [Editor setup (MCP) and Claude Code plugin](https://docs.raytracer.si/integrations) · [SDKs](https://docs.raytracer.si/sdk) · [Dashboard](https://docs.raytracer.si/dashboard) · [Troubleshooting](https://docs.raytracer.si/troubleshooting)

## Contributing

Read the [contribution guide](CONTRIBUTING.md) before opening a pull request. Browse [wanted features](https://github.com/RayTrace-Inc/RayTrace/issues?q=is%3Aissue+is%3Aopen+label%3Awanted) or [report a bug](https://github.com/RayTrace-Inc/RayTrace/issues).

Joining the internship challenge? See the [rules](https://github.com/RayTrace-Inc/RayTrace/discussions/186) and [leaderboard](https://github.com/RayTrace-Inc/RayTrace/discussions/185).

## License

[MIT](LICENSE)
