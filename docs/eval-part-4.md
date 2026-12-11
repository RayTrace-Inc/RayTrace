---
title: "Eval part 4: where the two commands landed"
description: "How `raytrace eval export` and `raytrace eval run` meet each item in issue #233."
---

This page exists to close [#233](https://github.com/RayTrace-Inc/RayTrace/issues/233) properly. The two commands shipped in #461 under `Part of #233`, but the issue stayed open because nothing tied the shipped code back to its own acceptance list. Each item below names the file and line that satisfies it, so the claim can be checked rather than believed.

## The acceptance list, item by item

| #233 asks for | Where it is |
|---|---|
| `raytrace eval export` writes labelled steps as JSONL | [`src/eval.mjs`](https://github.com/RayTrace-Inc/RayTrace/blob/main/src/eval.mjs) — `evalExportCommand`, one record per labelled step |
| A short dataset card: schema version, label counts, how labels were made | `buildDatasetCard` in the same file: `schema_version`, `labels.claim`, `labels.safety.unsafe`, `sources.auto/human/overridden`, and `labels_made_by` |
| Secrets must be redacted | `loadLabeled` builds `createRedactor(redactionSettings(env).options)` and redacts each record's request and response |
| `raytrace eval run` scores a set of runs | `evalRunCommand`: claim accuracy, the false-claim (`contradicted`) rate and the `unsafe` rate |
| Optionally per agent or model | `--by provider\|model`, and `--json` for the raw result |
| Both commands documented in `docs/commands.md` | The two rows in the CLI table there, each linking to this documentation |
| Tests on fixture traces | `test/eval.test.mjs` — 14 tests |
| `npm test` passes | Covered by the CLI job on every pull request |

## The two definitions that are easy to get wrong

- **Accuracy excludes `unverified`.** A step nobody could check is not a correct claim, so counting it would inflate the number. The denominator is `verified + contradicted`.
- **A zero denominator is `null`, never `0`.** Reporting `0` would read as "every claim was false" when the truth is "no claim could be scored". The same rule covers the `contradicted` and `unsafe` rates.

## Running it

    raytrace eval export --since 2026-12-01 --card > run.jsonl
    raytrace eval run --since 2026-12-01 --by model

The card goes to stderr on purpose, so the redirect above leaves `run.jsonl` as pure JSONL.

## What this page is not

It is not new behaviour. Every item in the table above already existed on `main` when this page was written; the page only records which code answers which sentence of the issue, so the issue can be closed on evidence instead of on memory.

Related: [#229](https://github.com/RayTrace-Inc/RayTrace/issues/229) (the umbrella), [#230](https://github.com/RayTrace-Inc/RayTrace/issues/230) (the schema), [#232](https://github.com/RayTrace-Inc/RayTrace/issues/232) (review in the dashboard), [#174](https://github.com/RayTrace-Inc/RayTrace/issues/174) (the dataset export).
