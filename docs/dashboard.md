---
title: "Dashboard"
description: "What you can do with a recorded session, page by page."
---

Run `raytrace open` to sign in to the local dashboard. For cloud sessions, open [app.raytracer.si](https://app.raytracer.si).

The calendar below shows recorded Claude Code prompts in the local dashboard. The remaining screenshots follow the [interactive demo](https://app.raytracer.si/demo), where an agent fixes failing cart and inventory tests in a sample shop.

For a shorter overview, see [What a recorded session shows](/session).

## Prompts: what you asked, and what came back

<img className="block dark:hidden" src="/images/prompts-light.png" alt="Recent prompts in a local sandbox with model, tool count and cost for each run" />
<img className="hidden dark:block" src="/images/prompts-dark.png" alt="Recent prompts in a local sandbox with model, tool count and cost for each run" />

Every prompt you gave the agent, newest first, with an activity calendar on
top. Each row shows where it ran (Mac, local sandbox or cloud sandbox), the
model, how many tool calls it took and what it cost. Open one to read the
answer and a short recap of the run.

<img className="block dark:hidden" src="/images/prompt-recap-light.png" alt="An opened prompt with the agent’s answer and run recap" />
<img className="hidden dark:block" src="/images/prompt-recap-dark.png" alt="An opened prompt with the agent’s answer and run recap" />

- **Find a session again:** click a day in the calendar, or add
  `?box=<sandbox id>` to see a single sandbox's prompts.
- **Spot the expensive ones:** the cost and tool-call count are on every row.
- **See what was hidden:** if any secrets turned up in a prompt's requests,
  the row says how many were redacted (see below).

## Tool calls: how the agent got there

The path from your prompt to the answer: one divider for each round trip to the
model, one row for each tool call it proposed, with the command and what the
agent says came back, plus tokens, time and cost at each step.

<img className="block dark:hidden" src="/images/tool-calls-light.png" alt="Five tool calls from the first failing test run through two edits and a passing test run" />
<img className="hidden dark:block" src="/images/tool-calls-dark.png" alt="Five tool calls from the first failing test run through two edits and a passing test run" />

- **Follow its reasoning step by step,** and see where it went in circles.
- **See where the tokens went:** which steps were the expensive ones.
- **Spot text that tried to steer the agent.** When a tool result (a web page,
  a README, a file the agent read) looks like a prompt injection, its round
  trip shows **⚠ Possible prompt injection**, with what kind and a short
  excerpt. RayTrace looks for four signs: text that tries to override the
  agent's instructions ("ignore previous instructions"), fake system or
  assistant messages (`<|im_start|>system`, a stray `</tool_result>`), requests
  to send secrets or `.env` to a URL, and text hidden in invisible characters
  (it decodes hidden Unicode tag text so you can read it). These are hints, not
  verdicts: nothing is blocked. The HTML export shows them too.

## Sandbox evidence: what actually ran

<img className="block dark:hidden" src="/images/sandbox-evidence-light.png" alt="Processes observed in the sandbox with exit codes and durations" />
<img className="hidden dark:block" src="/images/sandbox-evidence-dark.png" alt="Processes observed in the sandbox with exit codes and durations" />

What the agent *says* it ran is in Tool calls. This page is what the sandbox
itself saw, recorded from outside the agent where it can't be turned off or
edited. You get every process in time order, with its real exit code, the files
it read or changed, where it connected and what it installed. Each process is
tied to the tool call that started it, and anything no tool call accounts for
shows up too.

- **Check the agent's claims:** "tests pass" against the real exit code.
- **Catch side effects:** a script that phoned home, a package you didn't ask
  for, a file outside the task that got changed.

## Changes: what the prompt left different


Every file the prompt changed, with its diff, first for the whole prompt and
then step by step, so you see which tool call made which change. Download it all
as one patch and apply it to your own checkout.

- **Review the agent's work like a pull request,** before you take it.
- **Take the result home:** the sandbox works on a copy, and the patch brings
  the changes back to your machine.

## Context: what the model could see


What was in the model's context when it answered, in three parts:

- what you said earlier in the conversation;
- what the model brought in itself: its earlier answers, and the files it read,
  with how much of each actually fit;
- what the agent's harness adds to every request.

Use it to:

- **Understand a wrong answer:** was the right file never read, or cut off?
- **Test a hunch:** "Rerun without this" on any file opens the Playground with
  that file removed.

## Playground: rerun it differently, and compare

<img className="block dark:hidden" src="/images/playground-light.png" alt="Playground controls for choosing a step and changing the next run" />
<img className="hidden dark:block" src="/images/playground-dark.png" alt="Playground controls for choosing a step and changing the next run" />

Pick any step of a session and rerun from there with something changed: an
earlier tool result removed or edited, a file in the project, the model, or the
time limit. Each rerun is a fork, a sandbox of its own started from a snapshot
taken just before that step, running in parallel with the others. Add a check
such as `npm test` and every fork is graded pass or fail. Run a change several
times and you get its pass rate, cost and steps, next to the same step rerun
unchanged.

- **Find out what actually mattered:** would it still have broken the build
  without that misleading test output?
- **Compare models on your own task:** same step, same files, a different model.
- **Compare outcomes side by side:** each fork's answer, steps and files next to
  the original's.

## Story and Chain of thought: why it did what it did

<img className="block dark:hidden" src="/images/chain-of-thought-light.png" alt="Chain of thought showing the recap and likely reasons for each step" />
<img className="hidden dark:block" src="/images/chain-of-thought-dark.png" alt="Chain of thought showing the recap and likely reasons for each step" />

**Story** is the short version of a long run. It shows a timeline of only the
steps that mattered, the single most consequential command pulled out at the
top, and for each step what the agent could see, what it proposed, what really
happened and what that led to.

**Chain of thought** takes each tool call and lists its likely causes among what
the agent could see: your request, an earlier result, its own plan, or the
project's instructions.

Both are worked out from the recording alone, with nothing rerun. Some parts
use [your own key](#ai-features-on-your-own-key).

- **Explain a run to someone else** without replaying all 60 steps.
- **Trace a bad decision back** to the result or instruction that caused it.

## Search: across everything the agents did


Search every recorded session at once, failures first. Type free text, or use
filters such as `outcome:failed tool:Bash exit:>=1 file:.env`, and summarise
with a pipe: `| stats count by tool`. With no query, it shows the most common
failures lately.

- **Find patterns:** which commands fail most, and which sessions touched
  `.env`.

## Initial scan: guard the files that matter

In the cloud dashboard, open **Initial scan** to review file permissions. In the sample shop, the payment configuration is read-only and an edit to `src/cart.js` triggers an alert.

<img className="block dark:hidden" src="/images/initial-scan-light.png" alt="Sample shop files grouped by risk, with the payment configuration restricted" />
<img className="hidden dark:block" src="/images/initial-scan-dark.png" alt="Sample shop files grouped by risk, with the payment configuration restricted" />

When a project goes into a sandbox, every file is rated from 1 to 5 for how
risky it is to change, with the reason. Secrets, migrations and deploy
configuration rate highest. You can move any file up or down, choose which
files to be alerted about, and **restrict** files so the agent can't change them
at all, whatever it tries. **Alerts** lists what the agent did to those files:
changes, refused edits, reads, and commands that named them.

- **Let the agent work freely** while keeping your migrations and CI config
  off-limits.

<img className="block dark:hidden" src="/images/initial-scan-alerts-light.png" alt="An alert for an edit to src/cart.js with a link to the recorded step" />
<img className="hidden dark:block" src="/images/initial-scan-alerts-dark.png" alt="An alert for an edit to src/cart.js with a link to the recorded step" />

- **Get told** when it touches what you care about.

## Sandboxes: where it all ran

Every sandbox, grouped by the machine it runs on, with what was asked in each.
Destroyed sandboxes stay listed, because their evidence outlives them.

## Secrets stay out of your traces

Agents see a lot of secrets: a token you paste into a prompt, an API key a
command prints, a password in a config file they read. RayTrace masks them
before anything is saved, so they never land in the database, the dashboard,
exports or uploads. Each one becomes a short label that says what it was, for
example `[REDACTED:github_token]`, so the trace still makes sense.

`raytrace export` masks again on the way out, so traces recorded before this
feature (or with masking turned off) don't leak secrets when you export them.

What gets masked:

- Known key formats from dozens of providers, such as GitHub, GitLab, AWS,
  OpenAI, Anthropic, Stripe, Slack, Docker Hub, Sentry and Supabase tokens, plus
  JWTs, `Authorization` headers, session cookies and private key files.
- Long random-looking values right after words like `key`, `token`, `secret`
  or `password` (`API_KEY=...`). A name or flag that can only hold a credential,
  such as `GITHUB_TOKEN=`, `--token` or `--api-key`, is masked from 8
  characters rather than 16, as long as the value looks like a secret (for
  instance, it mixes letters and digits). Shorter values and plain words are
  not masked. Everyday settings such as `max_tokens=4096` or
  `--password-file` are left alone.
- Credentials passed to command-line tools: login passwords and tokens given
  as flags or arguments (`curl -u user:pass`, `vault login`, `cargo login`),
  and secrets piped into commands that read them from stdin
  (`docker login --password-stdin`, `gh auth login --with-token`).
- Secret values, credential-bearing URLs (`scheme://user:pass@host`), and
  high-entropy values from your project's `.env` file (ordinary settings such as
  `NODE_ENV=production` or timezones stay readable).

Git commit hashes and UUIDs stay readable, unless they sit under a name that
can only hold a credential (`DD_API_KEY=`, `--api-key`), where a hex or UUID
value is a provider key. You can change the behaviour in
`~/.raytrace/config.env`, then `raytrace stop && raytrace start`:

| Setting | What it does |
|---|---|
| `RAYTACE_REDACT=off` | Turns masking off, handy when you are debugging locally. |
| `RAYTACE_REDACT_PATTERNS=<file>` | Masks your own patterns too: a JSON list of regular expressions, or of `{ "type": "ticket", "pattern": "TKT-\\d+" }`. |
| `RAYTACE_REDACT_ENV_FILES=<a,b>` | Which `.env` files to read values from (default: `.env`). |

A setting that can't be read is skipped with a warning in the proxy log, so a
typo never stops recording.

## AI features, on your own key

Everything above works without any key. A few views can also ask a model to
explain a run, using **your own OpenRouter key**, billed to your OpenRouter
account:

```sh
raytrace key openrouter   # paste your key from https://openrouter.ai/keys (not echoed)
raytrace key              # which keys are set
```

| Feature | Where | Model (default) |
|---|---|---|
| Run recap: what the agent did and why, in a few lines | Story, Chain of thought | `anthropic/claude-sonnet-5.5` |
| Chain of thought: the likely reasons for each tool call | Chain of thought | `qwen/qwen3-coder` |
| Step summaries, and plain-English lines for commands no rule describes | Tool calls, Sandbox evidence | `openai/gpt-oss-120b` |

- **No key?** Those parts say so, and everything else works.
- **Cost:** each answer is kept, so opening the same prompt again is free.
  Nothing is sent until you open a view that needs it.
- **What's sent:** only to OpenRouter, the parts of the run the feature reads.
  Nothing goes to RayTrace.
- **Other models:** set `RAYTACE_OBSERVER_MODEL` (recap),
  `RAYTACE_ATTRIBUTION_MODEL` (Chain of thought) or `RAYTACE_SUMMARY_MODEL`
  (summaries) in `~/.raytrace/config.env`, then `raytrace stop && raytrace start`.
- **Jev (full Chain of thought):** `raytrace key typesafe` adds a
  [TypeSafe](https://typesafe.ai) key for **Jev**, which ranks Chain of
  thought's reasons with probabilities and rates how severe each command was.
  Without it, causes are listed but unranked. The default model is `jev-latest`
  (`RAYTACE_TYPESAFE_MODEL`). See [Limitations and AI features](/limitations).
- `raytrace key openrouter --remove` removes a key.
- **Local step summaries (no OpenRouter key):** point Tool calls step
  summaries at any local OpenAI-compatible server (Ollama, LM Studio,
  llama.cpp, vLLM) while keeping native agent traffic untouched:
  ```sh
  raytrace key local --url http://127.0.0.1:11434/v1 --model qwen2.5:7b
  ```
  Recommended models on a laptop: `qwen2.5:3b` or `llama3.2:3b` (~40–80
  tokens/sec, ~150–300 ms per step summary) or `qwen2.5:7b` (~20–45 tokens/sec,
  ~300–600 ms per step summary). If the local server is stopped, summaries are
  skipped cleanly without failing traces. Remove with `raytrace key local --remove`.

## Report a run on a pull request

`raytrace report <trace-id>` turns one recorded run into a short Markdown
comment: the commands with their exit codes (failures first), the files changed
with lines added and removed, the cost and the trace id.

```sh
raytrace report <trace-id>                 # print the comment
raytrace report <trace-id> --pr 42         # post it on PR 42 with the GitHub CLI, signed in as you
raytrace report <trace-id> --pr 42 --dry-run   # show what would be posted
```

- **Only command text and file paths go in**, never tool output. API keys,
  tokens and passwords are hidden, and the comment says how many were.
- **Files are compared with the start of the run.** A file created and then
  edited is listed as added, and a temporary file created and deleted is left
  out. A file that already existed and was edited in several steps shows how
  many steps changed it instead of line counts.
- **Running it again updates the same comment.** It only ever edits its own.
- **Cloud runs:** add `--sandbox <rtp-id>` (needs sign-in). `--link` adds a
  share link, which uses one of your plan's expiring links.
- **No `gh`?** It prints the comment for you to paste.
