---
title: "Command reference"
description: "Commands and options for the RayTrace CLI."
---

<Note>This page tracks the `main` branch. The npm CLI at 1.3.0 lacks `raytrace hermes`, `connect --hermes`, `raytrace eval export`, `raytrace eval run`, and the `--agent` filter on dataset exports.</Note>

Run `raytrace help` (also `raytrace --help` or `raytrace -h`) to check the commands available in your installed CLI. Use `raytrace -v` to check its version. In the examples below, replace angle-bracket placeholders and omit the square brackets around optional arguments.

Install via npm or PyPI:

```sh
npm install -g @raytrace-cli/cli
# or: pip install raytrace-cli
# or: uv tool install raytrace-cli
```

---

## Local Daemon & Setup

Commands for running RayTrace locally on your machine (proxy, Claude Code hook, local dashboard, and Lima VM diagnostics).

| Command | Description |
|---|---|
| `raytrace setup [--yes] [--no-claude-code] [--no-start] [--openrouter-key <key>]` | First-time setup: installs the Claude Code hook, writes `~/.raytrace/config.env`, and starts the local proxy. |
| `raytrace start` | Start the local RayTrace proxy and dashboard daemon. |
| `raytrace stop` | Stop the local RayTrace daemon. |
| `raytrace status` | Show local proxy status, hook state, and data directory. |
| `raytrace open` | Open the local dashboard in your browser and sign it in. |
| `raytrace doctor [--json]` | Check Node, settings, Claude Code hook, proxy, bridge, and local VM prerequisites (`--json` prints checks and problem count as JSON). |
| `raytrace uninstall [--purge] [--yes]` | Stop RayTrace and remove the Claude Code hook. `--purge` also removes `~/.raytrace` and the local Lima VM. |
| `raytrace --version` (`raytrace -v`) | Print the installed CLI version. |

---

## Authentication

| Command | Description |
|---|---|
| `raytrace auth login` | Sign in (or create a RayTrace account) via browser device flow. |
| `raytrace auth status` | Show the signed-in account and active organization. |
| `raytrace auth logout` | Remove saved cloud credentials from this machine. |
| `raytrace --code <code>` | Redeem an invite/credit code on the signed-in account. |

---

## Models and spend

| Command | Description |
|---|---|
| `raytrace models [--json]` | List the model IDs available on RayTrace and their billed prices. |
| `raytrace usage [--days 30] [--scope team\|me] [--json]` | Show compute and model spend for 1–90 days. Inside a managed sandbox, omit both filters to see its spend against its cap. |
| `raytrace sandbox model [id] [<model-id> \| none] [--model-policy pinned\|catalog] [--max-model-spend 25\|none]` | Inspect a cloud sandbox's model or change it. Pass the model positionally or with `--model <id>`. Set the model to `none` to return to your own provider sign-in. |
| `raytrace sandbox usage [id] [--json]` | Inspect the sandbox's compute and model costs, cap usage, and child branches. |

For example, check your own usage and the catalog before choosing a model.

```sh
raytrace usage --scope me --days 7
raytrace models
```

To use RayTrace credit for model calls in a cloud sandbox, select a catalog ID and set a positive dollar limit. The limit applies to model spend. Compute is billed separately.

```sh
raytrace sandbox create --model <model-id> --model-policy pinned --max-model-spend 25
raytrace sandbox usage <sandbox-id> --json
```

Use `--model-policy pinned` for one model or `catalog` for the available catalog. Use `--max-model-spend none` to remove the cap. On a new sandbox, policy and cap require a model. On a child, `--model none` selects your own sign-in. Omit the cap and policy with that choice. These options are cloud-only.

## Sandboxes (`raytrace sandbox`)

Create, derive, inspect, and manage isolated gVisor sandboxes locally (`--local`) or in RayTrace Cloud.

### Create a sandbox

```sh
# From the current Git repository (cloud or local)
raytrace sandbox create [--local [--agent <name>]] [--name <name>] \
  [--size small|medium|large | --cpus <n> --memory <amount>] [--resize-vm] \
  [--env-profile <name>] [--connect [--repo owner/name]] [--yes] \
  [--model <id> [--model-policy pinned|catalog] [--max-model-spend <usd>|none]]

# From a published org Master Sandbox (cloud; works with a repo or --empty)
raytrace sandbox create --from-master <master> [--empty] [--name <name>] \
  [--size small|medium|large] [--env-profile <name>] [--connect [--repo owner/name]]

# Child sandbox from an existing parent sandbox (cloud or local)
raytrace sandbox create --from <parent-id> [--local] [--name <name>] \
  [--size small|medium|large] [--empty] \
  [--inherit <scopes>] [--inherit-git none|read|write] \
  [--env-profile <name>] [--parent-turn <trace-id>] \
  [--model <id>|none] [--model-policy pinned|catalog] [--max-model-spend <usd>|none]
```

Cloud-only options include `--env-profile`, `--inherit-git` and managed models. Use `--from-master` for a published toolchain and `--from` for a parent sandbox. On cloud, all three creation paths accept the [model options](#models-and-spend).

For local creation from a project, `--agent <name>` selects an agent. Run `raytrace sandbox shell [id] [--local] [--agent <name>]` to launch one in an existing sandbox. Names are `claude`, `codex`, `gemini`, `opencode`, and `hermes`. Agent shortcuts can run without approval prompts. Use a plain shell if you want to launch the agent yourself.

### Size of a local sandbox

| Option | Cores | Memory |
|---|---|---|
| none | 2 | 2 GB |
| `--size small` | 1 | 2 GB |
| `--size medium` | 2 | 4 GB |
| `--size large` | 4 | 8 GB |
| `--cpus <n>`, `--memory <amount>` | from 0.5, such as `1.5` | from `512m`, such as `3g` |

- `--cpus`, `--memory` and `--resize-vm` are for local sandboxes only. A child gets its parent's size unless you name another.
- **Going over the memory limit ends the whole sandbox,** including servers that were healthy. `raytrace sandbox list --local` then shows `ran out of memory` until you start it again, and the run's recording health says so.
- Limits are not reservations. Sandboxes that run at the same time can together use more memory than the VM has, and then any of them can be ended while within its own limit. RayTrace warns when that is possible; recording health says which of the two happened.
- All local sandboxes share one VM, 4 cores and 4 GB to begin with. A size that needs more makes the VM larger and restarts it. If sandboxes are running, RayTrace asks first, or stops with an error when it cannot ask; `--resize-vm` agrees ahead of time. If the VM does not start at the larger size, RayTrace puts its former size back and starts it again; what ran in the sandboxes has ended, and their files are kept. Other commands are refused, and Playground replays wait, while the size changes. If the command is killed part-way, the next one puts the former size back. The VM is never made smaller.
- A size that would leave this machine less than 4 GB is refused, unless it fits in the VM's original 4 GB. On a machine with less than 8 GB, that original VM leaves little for other programs, and RayTrace says so when it creates it.
- The size is fixed when the sandbox is created. For another size, branch it.
- Each run's exports carry its `environment`: the sandbox's actual limits, the VM's size, and how many sandboxes ran beside it. The VM grows and stays grown, so equal sandbox sizes alone do not make two runs comparable. See the [JSON export](export-json.md).
- `nproc` prints at least 2 inside a sandbox, even with 1 core. The limit still applies.

### `--inherit` scopes (when using `--from <parent-id>`)

`--inherit <scopes>` is an **exact comma-separated set** that **replaces** the defaults (it does not add to them):

- **Omitted:** defaults to `workspace,env` (or `env` only when `--empty` is passed).
- **Explicit:** only the listed scopes are inherited (e.g., `--inherit workspace,env,secrets`; `--inherit auth` inherits only `auth` with an empty workspace; `--inherit none` inherits nothing).
- **Conflicts:** `--empty` cannot be combined with `--inherit workspace`, and `none` cannot be combined with any other scope.

| Scope | Behavior |
|---|---|
| `workspace` | Clones `/workspace` via fast copy-on-write reflink and carries over file guardrails and blocked commands. |
| `env` | Clones `/opt/env` dependencies via copy-on-write reflink when the parent has one. |
| `secrets` | Inherits the parent's cloud **Env Profile** (re-checked against caller RBAC; exec-time only and scrubbed from traces). |
| `auth` | Copies allowlisted Claude/Codex login files only (never `.ssh`, `.aws`, `.npmrc`, or arbitrary `/home/node` files). On cloud, restricted strictly to the parent's owner. |
| `none` | Inherits nothing: empty `/workspace`, no `/opt/env`, no Env Profile, and a fresh `/home/node`. |

> `--inherit-git none|read|write` (cloud only, default `none`) is strictly attenuated to at most the parent's permission level. Children with `write` access push only to their own `raytrace/<child-id>/` branch prefix.

### Connect & manage sandboxes

| Command | Description |
|---|---|
| `raytrace connect [id] [--local] [--claude \| --codex \| --gemini \| --opencode \| --hermes]` | Open an interactive shell in a sandbox (alias: `raytrace sandbox shell [id]`). `--claude`, `--codex`, `--gemini`, `--opencode`, or `--hermes` launches that agent directly. |
| `raytrace sandbox list [--local]` | List live sandboxes with status, size, master, env profile, and parent lineage. |
| `raytrace sandbox start [id] [--local] [--size small\|medium\|large]` | Start a stopped or archived sandbox (optionally resizing on cloud). |
| `raytrace sandbox stop [id] [--local]` | Stop a running sandbox while keeping its files. |
| `raytrace sandbox keep-alive [id]` | Pause cloud idle auto-stop for 60 minutes. |
| `raytrace sandbox destroy [id] [--local] [--yes] [--keep-traces \| --delete-logs \| --keep-logs]` | Delete a sandbox. On paid cloud plans, `--keep-traces` retains recorded traces until your retention date; locally, `--keep-logs` archives logs to `~/.raytrace/archive/`. |
| `raytrace sandbox repos [id] [--add owner/name[:read\|write] ...] [--remove owner/name ...] [--connect]` | View or update attached GitHub repositories on a cloud sandbox. `--connect` with one `--add` clones it into `/workspace`. |
| `raytrace sandbox env-profile [id] [<profile> \| --detach]` | View, attach, or detach an Env Profile on a live cloud sandbox. |
| `raytrace sandbox files <name> [--restrict <path>] [--report <path>] [--clear <path>]` | View or update file guardrails on a local sandbox (cloud guardrails are configured in the dashboard's **Initial scan**). |

---

## Master Sandboxes (`raytrace master`)

Org-scoped reusable `/opt/env` dependency snapshots (Python venvs, global npm packages, Cargo/Go toolchains, CLIs) cloned into new sandboxes in `<1s` via copy-on-write. Management commands require an org admin role (individuals are admin of their personal org).

| Command | Description |
|---|---|
| `raytrace master list` | List org masters, active version, snapshot size, dependency summary, ABI rebuild recommendations, and org storage usage. |
| `raytrace master inspect <id-or-name>` | Show full snapshot version history, installed packages, setup script, and setup sandbox ID (admins). |
| `raytrace master create <name> [--size small\|medium\|large] [--description <text>] [--default-env-profile <profile>] [--setup-script <script>]` | Create a new Master and start its setup sandbox so you can install packages into `/opt/env`. |
| `raytrace master publish <id-or-name> [--no-wait]` | Scan `/opt/env` for credential leaks and installed packages, snapshot it, back it up, and promote the new active version. |
| `raytrace master update <id-or-name> [--description <text>] [--default-env-profile <profile> \| --clear-default-env-profile] [--setup-script <script>]` | Update a Master's metadata or defaults. |
| `raytrace master rollback <id-or-name> <version>` | Switch the Master's `active_version` to any earlier `ready` snapshot version. |
| `raytrace master delete <id-or-name> [--yes]` | Soft-delete the Master, destroy its setup sandbox, and free snapshot storage quota. Existing sandboxes created from it continue working. |

---

## Env Profiles (`raytrace env-profile`)

Org-scoped secrets encrypted at rest (AES-256-GCM), injected **at exec time only**, never persisted to container images or `docker inspect`, and automatically scrubbed (`[REDACTED:env:<KEY>]`) from recorded traces and command output.

| Command | Description |
|---|---|
| `raytrace env-profile list` | List usable Env Profiles (key names only; never plaintext values). |
| `raytrace env-profile create <name> [--from-file <path>] [--var KEY=VALUE ...] [--description <text>] [--admin-only]` | Create an encrypted Env Profile (prompts interactively without echo when no vars are passed). |
| `raytrace env-profile update <id-or-name> [--set KEY=VALUE ...] [--unset KEY ...] [--from-file <path>] [--description <text>] [--admin-only \| --member-usable]` | Rotate keys, add/remove variables, or update metadata. Changes take effect immediately for new shells and commands. |
| `raytrace env-profile delete <id-or-name> [--yes]` | Delete a profile and detach it from any sandboxes using it. |

For `--from-file`, a `#` after whitespace starts an inline comment. Quote a value to keep a literal space followed by `#`; a `#` inside a quoted value is preserved.

---

## Traces, Sharing & PR Reports

| Command | Description |
|---|---|
| `raytrace traces [--sandbox <name\|id>] [--limit <n>] [--json]` | List recorded local trace IDs offline (with sandbox name, model, tool call/failure/mismatch counts, and cost). |
| `raytrace search [query...] [--sandbox <name\|id>] [--signatures] [--from <date>] [--to <date>] [--limit <n>] [--offset <n>] [--json]` | Search recorded sessions offline using Splunk-style filters (`outcome:failed`, `reported:ok observed:failed`, `exit:>=1`, `file:.env`, `\| stats count by tool`) or cluster failure signatures with `--signatures`. |
| `raytrace upload logs [--sandbox <name>] [--dry-run] [--yes]` | Compress and upload a local sandbox's recorded evidence to `https://app.raytracer.si`. |
| `raytrace upload status` | Show your cloud plan's evidence storage usage. |
| `raytrace export <trace-id> [--format markdown\|json\|html\|otlp] [--output <file>]` | Export a recorded trace to Markdown, [JSON](/export-json), offline HTML, or [OTLP/JSON](/otlp-export). |
| `raytrace export --dataset [<trace-id>] [--since <date>] [--provider <name>] [--agent <name>] [--format jsonl] [--output <file.jsonl>]` | Export labeled tool calls as JSONL, comparing what the agent proposed with what happened ([dataset schema](/dataset-schema)). |
| `raytrace eval export [--since <date>] [--provider <name>] [--output <file.jsonl>] [--card]` | Write the labelled steps of recorded runs as JSONL ([eval dataset](/eval-dataset)). Refuses to overwrite an existing file; the dataset card goes to stderr so the JSONL on stdout stays clean. |
| `raytrace eval run [--since <date>] [--provider <name>] [--by provider\|model] [--json]` | Score recorded runs over their eval labels: claim accuracy, the false-claim (`contradicted`) rate, and the `unsafe` rate, overall or per provider/model ([eval dataset](/eval-dataset)). |
| `raytrace share <trace-id> [--sandbox <id>] [--fork]` | Create a time-limited cloud share link (`--fork` permits viewers to run isolated Playground replays without your credentials). |
| `raytrace share --list` | List your active share links. |
| `raytrace share --revoke <share-id>` | Revoke an active share link. |
| `raytrace report <trace-id> [--pr <number>] [--sandbox <rtp-id>] [--link] [--dry-run]` | Generate (or post via `gh`) a redacted pull-request summary of commands, exit codes, file changes, and cost. |

---

## File Access Policy (`raytrace policy`)

Scaffold, validate, and test [`.raytrace/files.yaml`](/file-policy) rules from the terminal.

| Command | Description |
|---|---|
| `raytrace policy init [--force] [--path <file>]` | Create a starter `.raytrace/files.yaml` policy in the current project. |
| `raytrace policy validate [--policy <file>] [--json]` | Validate the active policy and show its effective settings (exits `1` on errors). |
| `raytrace policy check <path> [--op read\|write\|delete\|execute\|access] [--policy <file>] [--json]` | Evaluate a path against the active policy and print the matched rule, operation decisions, and canonical path. |

---

## Editor MCP, Codex & Model Keys

| Command | Description |
|---|---|
| `raytrace mcp` | Run the stdio MCP server for Claude Code, Cursor, VS Code, or Codex (`npx -y @raytrace-cli/cli@latest mcp`). |
| `raytrace codex [args...]` | Launch Codex routed through your local RayTrace proxy. |
| `raytrace hermes [args...]` | Launch [Hermes Agent](/hermes) routed through your local RayTrace proxy. Requires an OpenRouter key (`raytrace setup --openrouter-key <key>`). |
| `raytrace key` | Show configured optional dashboard AI keys (`openrouter`, `typesafe`, `local`). |
| `raytrace key openrouter [--remove]` | Set or remove your OpenRouter key (summaries, recaps, Chain of thought proposals). |
| `raytrace key typesafe [--remove]` | Set or remove your TypeSafe (Jev) key (Chain of thought probability ranking and command severity). |
| `raytrace key local --url <url> --model <model> [--api-key <key>] [--remove]` | Set or remove a local OpenAI-compatible server for step summaries. |


## Other accepted forms

- `raytrace code <code>` and `raytrace --code=<code>` redeem a code like `raytrace --code <code>`.
- `raytrace share list` and `raytrace share -l` list links. `raytrace share revoke <share-id>` revokes one.
- `raytrace master rollback <id-or-name> --version <version>` accepts the version as a flag.
- `-n` replaces `--limit` for `traces` and `search`. `-f` replaces `--force` for `policy init`. Use `-y` for commands that accept `--yes`.
- `raytrace hook` is an internal callback invoked by Claude Code. Use `raytrace setup` to install it.
