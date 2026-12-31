---
title: "JSON trace export"
description: "Export one recorded trace as JSON."
---

`raytrace export <trace-id> --format json [--output trace.json]` exports one recorded trace. Without `--output`, JSON is printed to standard output. An output file is created with owner-only permissions and must not already exist.

The exporter applies configured redaction to the trace, including recorded raw evidence. Review an export before sharing it: redaction depends on the configured rules and cannot guarantee removal of every sensitive value. See [redaction settings](dashboard.md).

## Example

This abbreviated CLI export comes from an actual Claude Code session transcript imported into a local RayTrace evidence store. Identifiers and session text are redacted, and the arrays of timeline events, evidence, claims and verifications are shortened to empty arrays for readability.

```json
{
  "version": "1.0.0",
  "exported_at": "2026-12-09T13:04:29.592Z",
  "trace": {
    "id": "[redacted]",
    "provider": "claude-code",
    "model": "claude-opus-4-8",
    "status": "active",
    "title": "[redacted]",
    "prompt": "[redacted]",
    "answer": "[redacted]",
    "started_at": "2026-12-07T10:06:25.296Z",
    "ended_at": "2026-12-07T10:06:29.377Z",
    "sandbox_id": null,
    "fork_id": null,
    "requests": [
      {
        "id": "[redacted]",
        "model": "claude-opus-4-8",
        "started_at": "2026-12-07T10:06:25.296Z",
        "completed_at": "2026-12-07T10:06:29.377Z",
        "cost": 0.1515085,
        "input_tokens": 44736,
        "output_tokens": 291
      }
    ],
    "events": [],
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
| `requests` | Model exchanges with `id`, `model`, `started_at`, `completed_at`, and nullable `cost`, `input_tokens` and `output_tokens`. `response_model` is the model name the provider's response reported, included only when it was captured. |
| `events` | Timeline entries with `kind`, `title`, `timestamp`, `raw`, and optional `exchange_id`, `output_index`, `detail`, `status` and `injection`. `raw` is parsed JSON when possible, otherwise its recorded string or `null`. |
| `evidence` | Recorded context and evidence items available for the trace; item fields vary with the evidence. |
| `capture_health` | Sandbox recording health: `live` (`reporting`, `catching_up`, `not_reporting`, `ended`, `unknown` or `not_applicable`), `history` (`no_known_gaps`, `gaps_detected`, `unknown` or `not_applicable`), `issues` (recording gaps and errors with `reason`, `eventId`, `at` and `dropped`; `at` is `null` when the sandbox clock could not be read; `final_reply_missing` means Claude Code never wrote a turn's final reply to its transcript, and goes away if the reply arrives later; `sandbox_out_of_memory` means the sandbox was ended for want of memory, with every process in it, so a process that stops there did not crash by itself. `memoryLimitBytes` is its limit; `exhausted` says whose memory ran out: `sandbox` for that limit, `machine` for the VM or host it shares with others, `null` if unknown; `sandbox_disk_full` means the disk all local sandboxes share was full during at least part of the run, since `at`, so a command that could not write a file may have failed for that reason. Any of the sandboxes can have filled it), `lastHeartbeatAt`, `checkedAt`, `scope` and, for sandbox runs, `capabilities` (`processes`, `files`, `network`). `checkedInterval` is the start and end of the interval checked; when a recorded watch end exists after the agent finished, the interval extends through it. `watch.endedAt` is that recorded end, or `null` if unknown: the recording closing, the next run starting, or a call to `end_watch()` in the E2B and Modal adapters; `watch.history` checks only from agent finish through watch end and remains `unknown` for an unfinished or early-ended watch. This describes selected recorded events and does not certify completeness. Runs outside a sandbox report `not_applicable`. Omitted when no health was computed. |
| `environment` | What a sandboxed run really ran in, read back from the machine: `sandbox_cpus` and `sandbox_memory_mib` (its limits), `vm_cpus` and `vm_memory_mib` (the VM or host it shares; memory as Linux reports it, a little under the configured size), `architecture`, `runtime`, `runtime_version`, `image_id`, `concurrent_sandboxes` (running when the run began, this one included) and `max_concurrent_sandboxes` (the most at any time during it). A field that could not be read is `null`; the two counts are `null` for cloud sandboxes. The whole object is `null` when nothing was recorded, as for sandboxes last started before this was added, and omitted for runs outside a sandbox. |
| `claim_flags` | Warnings where recorded activity does not support an agent's claim. |
| `file_claims`, `test_claims` | Extracted file-edit and test-run claims, with their `exchange_id` and `output_index` when available. |
| `egress_policy` | Summary of the [egress policy](egress-policy.md) that judged the run: `mode`, `default`, `enforced` (always `false`), `rules` (rule count), `destinations`, `violations` (count) and `denied` (denied destinations). Omitted when no egress policy applies. |
| `egress_policy_error` | The error message when an egress policy file exists but cannot be parsed, so the run was judged by no policy. Omitted otherwise. |
| `call_verifications` | Recorded verification information for tool calls. `descendants` lists the processes that ran underneath a call, each with its own `status`, `exit_code` and `exit_signal`, so a failure hidden by a pipe or wrapper script stays visible. A process that exited has an `exit_code`; one killed by a signal has an `exit_signal` and a `null` `exit_code`; both are `null` while it is still running or when its exit was not recorded. |

For `capture_health`, `history`, `issues` and `run.history` describe only the agent interval. `watch.history` and `watch.issues` describe the period after finish through the end of the recording active at finish, excluding the next run. Times are milliseconds. When another run starts first, `watch.endedAt` is its start and `checkedInterval.until` is the preceding millisecond. Missing, open or empty watch intervals stay unknown. The recording's own close at the end of a watch is not an issue inside it; if the collector stopped instead, the watch stays unknown.

In the E2B and Modal adapters, [`rt.end_watch()`](https://github.com/RayTrace-Inc/RayTrace/blob/main/adapters/python/README.md) also ends a watch, while the sandbox is still running. It counts only after the agent finished and before the recording closes or another run starts. If it is called more than once after a run, the first call is the end. `watch.history` is then `no_known_gaps` only when a later recorder heartbeat confirms that the recording covered the end; otherwise it is `gaps_detected` or `unknown`. Nothing after that end is described, even though the sandbox kept running, and it does not show whether a server was answering requests.

The arrays are empty when their source data is unavailable. Individual event and request fields may be omitted if they were not recorded; consumers should tolerate additional fields and missing optional data.
