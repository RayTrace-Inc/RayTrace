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
 * adapter refuses to make while the agent runs becomes a fact. A stopped
 * container and a dead proxy are both facts of that kind. This module finds
 * the transcripts worth re-reading then; the caller re-reads each one with
 * `final: true` through the normal `ingestClaudeCode` path, which keeps one
 * writer per `span_id` and stays idempotent.
 *
 * An idle timeout is deliberately not offered: it cannot tell "the group is
 * still being written" from "the group is finished", so it would record calls
 * mid-write.
 */

/** One API call is one assistant line's `requestId`/`message.id`, the same key
 * the adapter groups by, so this counts the calls a transcript holds. */
function callIdOf(line) {
  return line?.type === 'assistant' && line.message ? line.requestId ?? line.message.id ?? null : null;
}

/**
 * How many distinct API calls a parsed transcript holds, including the trailing
 * group the adapter is still holding back. Used to skip a transcript that has
 * nothing new, and to tell "no calls" from "calls that never got recorded".
 */
export function writtenCalls(lines) {
  const seen = new Set();
  for (const line of lines ?? []) {
    const id = callIdOf(line);
    if (id) seen.add(id);
  }
  return seen.size;
}

/**
 * The transcripts that could still be holding an unrecorded call.
 *
 * `transcripts` is `[{ path, sessionId }]`, the copies the store already owns a
 * turn for; a transcript from a session RayTrace never recorded is not this
 * proxy's to file. `recordedCalls` says how many calls the store has for that
 * session, so a transcript with no more calls is skipped rather than re-read.
 *
 * Returns the paths whose transcript holds a call the store has not seen. An
 * empty list means there is nothing to finalize.
 */
export function transcriptsToFinalize({ transcripts = [], recordedCallsFor = () => 0, parse = () => [] } = {}) {
  const out = [];
  for (const entry of transcripts) {
    if (!entry?.path || !entry.sessionId) continue;
    let lines;
    try { lines = parse(entry.path); } catch { continue; }
    const written = writtenCalls(lines);
    if (!written) continue;
    // Never re-read a transcript the store already has every call of.
    if (written <= (recordedCallsFor(entry.sessionId) ?? 0)) continue;
    out.push(entry.path);
  }
  return out;
}
