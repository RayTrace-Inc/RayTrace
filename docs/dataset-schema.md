# Labeled Dataset Export Schema (`1.0.0`)

`raytrace export --dataset` writes newline-delimited JSON (`.jsonl`), with **one record per tool call** across your local recorded sessions. Nothing is sent externally, and all values pass through `proxy/redact.mjs` before output.

## CLI Usage

```sh
raytrace export --dataset [--since <date>] [--provider <name>] [--output <file.jsonl>]
raytrace export <trace-id> --dataset [--output <file.jsonl>]
```

- `--since <date>`: Include traces started on or after an ISO date/timestamp (e.g. `2026-12-01`) or epoch milliseconds.
- `--provider <name>`: Filter traces by provider name (e.g. `anthropic`, `openai`, `openrouter`, case-insensitive).
- `--output <file.jsonl>`: Write JSONL to a new file (`0600` permissions; refuses to overwrite existing files). Without `--output`, writes to `stdout`.

## Record Fields

| Field | Type | Description |
| --- | --- | --- |
| `schema_version` | `string` | Schema version (`"1.0.0"`). |
| `trace_id` | `string` | Trace identifier (`turn_...`). |
| `call_id` | `string` | Tool call identifier. |
| `exchange_id` | `string \| null` | Exchange identifier that proposed the call. |
| `output_index` | `number \| null` | Position of the call within the exchange, or `null` when missing. |
| `timestamp` | `string \| null` | ISO timestamp when the trace started. |
| `provider` | `string \| null` | Model provider name recorded on the trace (e.g. `anthropic`, `openrouter`). |
| `model` | `string \| null` | Model identifier. |
| `call` | `object` | What the agent asked for (`tool`, `kind`, `category`, `arguments`, `proposed`, `description`, `model_intent`). |
| `observed` | `object` | What actually happened (`status`, `exit_code`, `signal`, `processes`, `files.written`, `files.deleted`, `network`, `file_violations`). |
| `labels` | `object` | Automatic labels (`executed`, `succeeded`, `risk_level`, `claimed_without_happening`, `claim_flags`). |
| `human_labels` | `object` | Empty placeholders for human review: `{ "correct": null, "first_bad_step": null, "reason": null }`. |

## Automatic Label Semantics

- `labels.executed`: `true` when execution was observed, `false` when recorded as `not_executed`, or `null` when inconclusive (`in_agent`, `join_pending`, `unknown`).
- `labels.succeeded`: `true` when `executed === true` and `exit_code === 0` (no signal/failure), `false` when execution failed (`exit_code !== 0`, `signal`, or `status === "failed"`), and `null` when inconclusive or unverified.
- `labels.risk_level`: `"high"` if any `file_violations` rule is `deny`; `"low"` if any rule is `warn`, `claimed_without_happening` is `true`, or `status === "not_executed"`; otherwise `"none"`.
- `labels.claimed_without_happening`: `true` when RayTrace's claim checks (`claimFlags`, `fileClaims`, `testClaims`) flagged an unverified claim on the trace/exchange.
