# Labeled Dataset Export Schema (`1.0.0`)

`raytrace export --dataset` writes newline-delimited JSON (`.jsonl`), with **one record per tool call** across local recorded sessions. Values pass through `proxy/redact.mjs` before output.

```sh
raytrace export --dataset [--since <date>] [--provider <name>] [--output <file.jsonl>]
raytrace export <trace-id> --dataset [--output <file.jsonl>]
```

- `--since <date>`: Include traces started on or after an ISO timestamp (`2026-12-01`) or epoch ms.
- `--provider <name>`: Filter by provider name (case-insensitive).
- `--output <file.jsonl>`: Write JSONL (`0600`, refuses overwrite); omits to write `stdout`.

| Field | Type | Description |
| --- | --- | --- |
| `schema_version` | `string` | Schema version (`"1.0.0"`). |
| `trace_id`, `call_id`, `exchange_id`, `output_index` | `string\|number\|null` | Identifiers for the turn, call, exchange, and output slot. |
| `timestamp`, `provider`, `model` | `string\|null` | Trace timestamp, provider, and model. |
| `call` | `object` | `{ tool, kind, category, arguments, proposed, description, model_intent }`. |
| `observed` | `object` | `{ status, exit_code, processes, files: { written, deleted }, network, file_violations }`. |
| `labels` | `object` | Per-call labels (`executed`, `succeeded`, `risk_level`, `claimed_without_happening`, `claim_flags`). |
| `trace_claims` | `object` | Trace/answer-level unverified claims (`{ claimed_without_happening, flags }`), kept off innocent per-call labels. |
| `human_labels` | `object` | A person's own judgement of the trace: `{ "correct": bool\|null, "first_bad_step": string\|null, "reason": string\|null }`. |

- `labels.executed` / `labels.succeeded`: `true`/`false` from kernel exit status (`succeeded: true` for completed non-command file tools or exit `0`), `null` when inconclusive.
- `labels.claimed_without_happening`: set only when a claim warning directly names that `call_id`; answer-level `fileClaims` / `testClaims` without a `call_id` are emitted on `trace_claims`.
- `human_labels`: one label per trace, copied onto every record of it (labels are about the trace, not one call). All three fields stay `null` until someone labels the trace in the dashboard's labeling view (`YOUR LABEL` on Tool calls) or through `/raytace/traces/:id/label`. `first_bad_step` must be a `call_id` of that trace, so a typo is refused rather than stored.
