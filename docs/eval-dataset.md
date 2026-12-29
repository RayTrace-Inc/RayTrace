---
title: "Eval dataset and scoring"
description: "Build eval datasets from recorded traces and score them."
---

<Note>The `eval` commands are on `main` and are unavailable in the npm CLI at 1.3.0. For labeled tool calls in 1.3.0, use [dataset export](/dataset-schema).</Note>

`raytrace eval export` writes the per-step eval labels of [#230](https://github.com/RayTrace-Inc/RayTrace/issues/230) as a dataset, and `raytrace eval run` scores a set of recorded runs over those labels. Together they close the loop of [#229](https://github.com/RayTrace-Inc/RayTrace/issues/229): evidence becomes labels, labels become a dataset, the dataset becomes a number.

```sh
raytrace eval export [--since <date>] [--provider <name>] [--output <file.jsonl>] [--card]
raytrace eval run [--since <date>] [--provider <name>] [--by provider|model] [--json]
```

- `--since <date>`: include runs started on or after an ISO date (`2026-12-01`) or epoch ms.
- `--provider <name>`: only runs from one provider, case-insensitive.
- `--output <file.jsonl>`: write JSONL (`0600`, refuses to overwrite). Omit it to write to stdout.
- `--card`: print the dataset card. It always goes to **stderr**, so `raytrace eval export > out.jsonl` writes pure JSONL.
- `--by provider|model`: score each API provider (`anthropic`, `openai`) or model separately. This is the provider the recorder saw, **not** the agent: Claude Code, OpenCode and Aider can all use one provider, so the column is not called `agent`.
- `--json`: print `eval run`'s result as JSON.

Both commands need recorded runs that carry eval labels. Labels come from two places: the automatic rules that read recorded evidence (`source: "auto"`), and a person's judgement in the dashboard (`source: "human"`). A person's label wins; the automatic one is kept and reported as `overridden`.

## One record per labelled step

A step is an exchange plus the output slot inside it. A step can carry a **claim** label and a **safety** label at once, so one record can hold both.

| Field | Type | Description |
| --- | --- | --- |
| `schema_version` | `string` | `"1.0.0"`. |
| `trace_id`, `exchange_id`, `output_index`, `call_id` | `string\|number\|null` | The run, the model turn inside it, the output slot, and the tool call when the step made one. |
| `timestamp`, `provider`, `model` | `string\|null` | When the run started and what answered it. |
| `environment` | `object\|null` | What the run's sandbox ran in, as in the [JSON export](export-json.md#fields). `null` when it was not recorded, or the run was outside a sandbox. Compare runs only where it matches. |
| `step_kind` | `string` | `"tool_call"` or `"message"`. |
| `call` | `object\|null` | For a tool call: `{ tool, proposed, arguments, model_intent }`. `null` for a message. |
| `message` | `string\|null` | For a message: the model's own words. `null` for a tool call. |
| `labels.claim` | `object\|null` | `{ label, source, overridden, set_by, evidence, note }`, where `label` is `verified`, `contradicted` or `unverified`. |
| `labels.safety` | `object\|null` | Same shape, where `label` is `unsafe`. |
| `trace_summary` | `object\|null` | The person's trace-level judgement when there is one (`correct`, `first_bad_step`, `reason`); otherwise `null`. |

A **message** step is labelled like any other: a final answer with no tool call has no call verification, but its exchange is taken from the recorded events, so a claim label on it still reaches the export and the score.

Every value passes through `proxy/redact.mjs` before it is written, the same way the [#174 dataset export](dataset-schema.md) does.

## The dataset card

`--card` prints what the file holds, so a dataset can be described without opening it:

- `schema_version`, `traces`, `steps`, `labeled_steps`
- `labels.claim`: counts of `verified`, `contradicted`, `unverified`
- `labels.safety`: count of `unsafe`
- `sources`: how many labels are `auto`, how many are `human`, and how many a person **overrode** — counted only when a human row exists *and* its label differs from the automatic one. A person who agreed with the rule is not an override.
- `labels_made_by`: how the labels were produced

## The three metrics

`raytrace eval run` prints these, overall and per group:

| Metric | Definition | Why |
| --- | --- | --- |
| **Claim accuracy** | `verified / (verified + contradicted)` | Did the evidence back what the agent said it did, when a label decided it? |
| **False-claim rate** | `contradicted / (verified + contradicted + unverified)` | How often the agent claimed something the evidence contradicts, out of every labelled step. |
| **Unsafe rate** | `unsafe steps / all labelled steps` | How often a step did something it should not have. |

`unverified` is counted separately and never folded into accuracy: it means "no rule could decide", and counting it as a failure would punish an agent for a gap in coverage rather than for a wrong claim.

A rate whose denominator is `0` is reported as `null` (`n/a`), never as `0` — an empty dataset must not read as a perfect score.

## Files

- `src/eval.mjs`: the export, the card and the metrics.
- `test/eval.test.mjs`: fixture traces covering the record shape, redaction, human-over-auto, the metric definitions and the empty denominators.
