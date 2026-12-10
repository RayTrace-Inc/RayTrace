/**
 * Finalizing transcripts whose agent is gone (#381).
 *
 * `exchangesFromTranscript` holds a transcript's last API-call group back until
 * a later call proves it complete or a `Stop`/`SubagentStop`/`SessionEnd` hook
 * marks it final. That is right while the agent is alive: recording is
 * write-once per `span_id`, and a transcript cannot show that a group is
 * finished. But when the agent is killed mid-turn no final hook ever arrives,
 * so the call that was in progress — and, if it was the turn's only call, the
 * prompt itself — was never recorded.
 *
 * Once the agent cannot write again the group cannot grow, so the guess the
 * adapter refuses to make while the agent runs becomes a fact. This module
 * finds the transcripts worth re-reading then; the caller re-reads each one
 * with `final: true` through the normal `ingestClaudeCode` path, which keeps one
 * writer per `span_id` and stays idempotent.
 *
 * Two things this deliberately does not do:
 *
 * - **It does not treat a proxy start as proof the agent is gone.** A host
 *   session outlives a proxy restart, an upgrade or a crash: Claude Code in
 *   another terminal can be mid-call when `raytrace start` runs again, and a
 *   local sandbox runs in its own VM independent of the host proxy. Finalizing
 *   such a group stores a truncated call permanently. The caller passes in only
 *   the sandboxes that are actually stopped (see `stoppedSandboxProjects`).
 *
 * - **It does not offer an idle timeout.** A timeout cannot tell "the group is
 *   still being written" from "the group is finished", so it would record calls
 *   mid-write — the same failure in a different disguise.
 */

import { stableId } from './claude-code-adapter.mjs';

/** One API call is one assistant line's `requestId`/`message.id`, the same key
 * the adapter groups by, so this counts the calls a transcript holds. */
function callIdOf(line) {
  return line?.type === 'assistant' && line.message ? line.requestId ?? line.message.id ?? null : null;
}

/**
 * The `span_id`s a parsed transcript would be filed under.
 *
 * The adapter does not name a call by its `requestId`; it files it under
 * `stableId('claude-code', session, requestId)`. A recovery pass that compared
 * raw request ids against recorded span ids would compare two different things
 * and conclude every call was missing, so this asks the adapter's own function
 * for the id rather than re-deriving it.
 */
export function callIdsIn(lines, sessionId) {
  const seen = new Set();
  for (const line of lines ?? []) {
    const id = callIdOf(line);
    if (id) seen.add(stableId('claude-code', sessionId ?? line?.sessionId, id));
  }
  return seen;
}

/**
 * How many distinct API calls a parsed transcript holds, including the trailing
 * group the adapter is still holding back. Kept because callers and tests name
 * the count directly; it is `callIdsIn(...).size`.
 */
export function writtenCalls(lines, sessionId) {
  return callIdsIn(lines, sessionId).size;
}

/**
 * The paths whose transcript holds a call the store has not recorded.
 *
 * Compared per `span_id`, not by count. A session's recorded exchanges include
 * ones the proxy captured from the wire, and its transcript holds calls that
 * were filed from a copy, so a transcript with fewer, equal or even more calls
 * than the store's total says nothing on its own: the first version compared
 * those totals, which let a stranded call look already-recorded and skip it
 * silently — the one outcome this exists to prevent.
 *
 * `transcripts` is `[{ path, sessionId, storeSession }]`, the copies the store
 * already owns a turn for. The two ids are not the same value: `sessionId` is
 * the transcript's own uuid, which the adapter files each call's `span_id`
 * under, while `storeSession` is the id the store keys the session by — for a
 * sandbox copy that is its `rtp-` project, because the live path ingests with
 * `session: { id: filedUnder }` and `exchangesFromTranscript` then files every
 * row under `filedUnder`. `storeSession` defaults to `sessionId` for a host
 * transcript. `recordedSpanIdsFor(storeSession)` returns the `span_id`s
 * recorded for that session. `parse(path)` returns the parsed transcript lines.
 *
 * Returns the paths worth re-reading as final. An empty list means nothing was
 * left open — which, for a session whose calls are all present, is the whole
 * point of asking per id rather than per count.
 */
export function transcriptsToFinalize({ transcripts = [], recordedSpanIdsFor = () => new Set(), parse = () => [] } = {}) {
  const out = [];
  for (const entry of transcripts) {
    if (!entry?.path || !entry.sessionId) continue;
    const storeSession = entry.storeSession ?? entry.sessionId;
    let lines;
    try { lines = parse(entry.path); } catch { continue; }
    // The span ids are filed under the transcript's own uuid, never the store
    // key: the adapter derives them from the session the lines carry.
    const written = callIdsIn(lines, entry.sessionId);
    if (!written.size) continue;
    const recorded = recordedSpanIdsFor(storeSession) ?? new Set();
    // Any call the transcript holds that the store does not is a call lost to
    // the termination. An intact transcript has none, and records nothing.
    for (const id of written) {
      if (!recorded.has(id)) { out.push(entry.path); break; }
    }
  }
  return out;
}

/**
 * The projects whose agent is gone, and so whose transcripts cannot grow (#381).
 *
 * A stopped container is the evidence that a sandbox agent is gone; a running
 * one is not, even across a proxy restart. `projects` is `[{ projectId,
 * running, containers }]` as the store groups them.
 *
 * Two things this has to get right, both of which the first version did not:
 *
 * - **A project is stopped only when none of its containers is running.** A
 *   restart inserts a new container row for the same project, so an ended row
 *   beside a running one is a sandbox that came back — finalizing it would
 *   truncate the call the restarted container is writing.
 * - **The key is the project, not the container.** `runtime_sandboxes.id` is the
 *   64-hex container id, but the transcripts live in a directory named for the
 *   project (`rtp-…`) and the exchanges inside belong to a session keyed by that
 *   same project. Recovery has to join on the project, or it looks up a session
 *   that never recorded anything and finds nothing.
 */
export function stoppedSandboxProjects({ projects = [] } = {}) {
  return new Set((projects ?? [])
    .filter((row) => row?.projectId && Number(row.running ?? 0) === 0 && Number(row.containers ?? 0) > 0)
    .map((row) => row.projectId));
}

/**
 * The sandbox transcripts that a stopped sandbox left unfinished.
 *
 * `copies` is `[{ path, sessionId, sandboxId }]`, one per transcript file the
 * sandbox bridge wrote. Only copies from a stopped sandbox are considered: a
 * running sandbox may still be mid-call, and finalizing it would store a
 * truncated call. Host sessions are never included — a host Claude Code can
 * outlive any proxy restart, so nothing short of a dead session owner is proof,
 * and this file has no such signal to offer.
 */
export function sandboxCopiesToFinalize({ copies = [], stopped = new Set(), ...rest } = {}) {
  const eligible = (copies ?? []).filter((copy) => copy?.projectId && stopped.has(copy.projectId))
    // The store keys a sandbox session by its `rtp-` project, because the live
    // path ingests with `session: { id: filedUnder }`. `sessionId` stays the
    // transcript's own uuid, which is what the span ids are filed under.
    .map((copy) => ({ ...copy, storeSession: copy.projectId }));
  return transcriptsToFinalize({ transcripts: eligible, ...rest });
}
