# JSON trace export

`raytrace export <trace-id> --format json [--output trace.json]` exports one recorded trace. Without `--output`, JSON is printed to standard output. An output file is created with owner-only permissions and must not already exist.

The exporter applies configured redaction to the trace, including recorded raw evidence. Review an export before sharing it: redaction depends on the configured rules and cannot guarantee removal of every sensitive value. See [redaction settings](dashboard.md).

## Example

This abbreviated export was produced by the CLI from a synthetic recorded exchange; `events` and `evidence` are shortened for readability. It demonstrates the output structure, not a real agent session.

```json
{
  "version": "1.0.0",
  "exported_at": "2026-12-09T07:27:15.562Z",
  "trace": {
    "id": "bf42d4b4-9d79-4d1b-baaf-4497a4d252d7",
    "provider": "openai",
    "model": "example-model",
    "status": "completed",
    "title": "Summarize the project.",
    "prompt": "Summarize the project.",
    "answer": "A sample project.",
    "started_at": "2026-12-09T09:00:00.000Z",
    "ended_at": "2026-12-09T09:00:01.000Z",
    "sandbox_id": null,
    "fork_id": null,
    "requests": [{"id": "example-exchange", "model": "example-model", "started_at": "2026-12-09T09:00:00.000Z", "completed_at": "2026-12-09T09:00:01.000Z", "cost": null, "input_tokens": null, "output_tokens": null}],
    "events": [{"kind": "model", "title": "Model answer", "detail": "A sample project.", "timestamp": "2026-12-09T09:00:01.000Z", "raw": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "A sample project."}]}}],
    "evidence": [],
    "claim_flags": [],
    "file_claims": [],
    "test_claims": [],
    "call_verifications": []
  }
}
```

## Fields

The top-level object contains:

| Field | Meaning |
| --- | --- |
| `version` | JSON export format version, currently `1.0.0`. |
| `exported_at` | UTC ISO timestamp when the export was generated. |
| `trace` | The selected trace and its recorded context, described below. |

The `trace` object contains:

| Field | Meaning |
| --- | --- |
| `id` | Trace identifier used to select the export. |
| `provider`, `model` | Model provider and model name, when recorded. |
| `status` | Trace status; `unknown` if unavailable. |
| `title`, `prompt`, `answer` | Recorded title, prompt and answer, or `null` if unavailable. |
| `started_at`, `ended_at` | Recorded start and end times, or `null` if unavailable. |
| `sandbox_id`, `fork_id` | Associated sandbox and fork identifiers, or `null`. |
| `redactions` | Count of secrets hidden before storage; omitted when falsy. |
| `requests` | Model exchanges with `id`, `model`, `started_at`, `completed_at`, and nullable `cost`, `input_tokens` and `output_tokens`. |
| `events` | Timeline entries with `kind`, `title`, `timestamp`, `raw`, and optional `detail`, `status` and `injection`. `raw` is parsed JSON when possible, otherwise its recorded string or `null`. |
| `evidence` | Recorded context and evidence items available for the trace; item fields vary with the evidence. |
| `claim_flags` | Warnings where recorded activity does not support an agent's claim. |
| `file_claims`, `test_claims` | Extracted file-edit and test-run claims, with their `exchange_id` and `output_index` when available. |
| `call_verifications` | Recorded verification information for tool calls. |

The arrays are empty when their source data is unavailable. Individual event and request fields may be omitted if they were not recorded; consumers should tolerate additional fields and missing optional data.
