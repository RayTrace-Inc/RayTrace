---
title: "How it works"
description: "Isolation, recording, snapshots and what runs inside a local sandbox."
---

## The sandbox

- **Isolation:** each sandbox is a Docker container under [gVisor](https://gvisor.dev), inside a Linux VM made with [Lima](https://lima-vm.io). It can't see your machine's files or private networks. A copy of your project goes in (picked the same way as for [cloud uploads](/cloud#what-is-uploaded)); your own files are never changed.
- **Resources:** each sandbox gets 2 GB of memory, 2 CPUs, 256 processes and a 512 MB `/tmp`. All sandboxes share the VM's 30 GiB disk. A sandbox can't take the last 256 MB of it, which is kept for the recorder and for RayTrace's own commands. A new sandbox needs about 1 GB free, plus the size of your project. If the disk does fill up, the recording says when, and you can still open a sandbox to delete files, or destroy one.
- **Recording:** a collector outside the sandbox, which the agent can't turn off, records every command, file change and network connection. Claude Code's prompts, answers and tool calls go to your local dashboard as well. Nothing leaves your machine.
- **Changes:** the project is snapshotted after every edit, so **Changes** in the dashboard shows what each prompt left different, with a patch to take home.
- **Playground:** rerun a session from any step with something changed (a tool result, a file, the model or the message) and compare the outcomes, optionally with a check such as `npm test`. Each rerun is a fork, a sandbox of its own started from the snapshot just before that step.

## Inside the sandbox

Claude Code and Codex are preinstalled. `--claude` starts Claude Code with `--dangerously-skip-permissions`, and `--codex` starts Codex with `--dangerously-bypass-approvals-and-sandbox`. For Codex, the sandbox's own settings, which the agent can't change, make this the default too, so typing `codex` yourself works the same way. Claude Code started by typing `claude` yourself keeps its normal permission prompts, so use `--claude` to skip them. The sandbox is what keeps the agent contained, and every command is recorded.

Files a project's owner restricts in the dashboard (**Initial scan**) can't be changed by the agent, whatever it tries. See also the [file access policy](/file-policy).

Sign in to Claude Code or Codex inside the sandbox, as you would on your machine; the sign-in stays until you destroy it. Exiting the agent drops you into the sandbox's shell, and exiting that leaves the sandbox running. `raytrace connect` takes you back.

<Note>
In local sandboxes, Codex's prompts don't reach the dashboard's **Prompts** page yet. Its commands, file changes and network connections are recorded.
</Note>
