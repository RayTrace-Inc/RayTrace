export const LAUNCH_ID_PATTERN = /^rtlaunch-[a-f0-9]{32}$/;
const CLAUDE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Persist explicit hook capture disclosures (`hook_state_reset` after
 * `/tmp/raytace-claude` state loss and `409` offset recovery, or
 * `final_reply_missing` when Claude Code never wrote a turn's final reply to
 * the transcript) into evidence.db so they are queryable and reported by
 * `captureHealth()`.
 */
export function recordHookEvents(db, { sandboxId, containerId = null, agentSessionId = null, events = [] } = {}) {
  if (!db || !sandboxId || !Array.isArray(events) || !events.length) return 0;
  let recorded = 0;
  let fallbackSeq = 1;
  for (const ev of events) {
    if (!ev || (ev.kind !== 'hook_state_reset' && ev.kind !== 'final_reply_missing')) continue;
    const isMissingReply = ev.kind === 'final_reply_missing';
    const serverOffset = Number.isInteger(Number(ev.server_offset)) && Number(ev.server_offset) >= 0
      ? Number(ev.server_offset)
      : fallbackSeq++;
    const recordedAt = Number.isFinite(Number(ev.recorded_at_ms))
      ? Number(ev.recorded_at_ms)
      : Date.now();
    const id = db.recordCaptureEvent({
      containerId: containerId || sandboxId,
      projectId: sandboxId,
      raw: {
        kind: ev.kind,
        source_instance_id: isMissingReply ? 'claude-hook-stop' : 'claude-hook',
        source_connection_id: typeof agentSessionId === 'string' && agentSessionId ? agentSessionId : sandboxId,
        event_id: serverOffset,
        recorded_at_ms: recordedAt,
        reason: typeof ev.reason === 'string'
          ? ev.reason
          : (isMissingReply ? 'final_reply_not_flushed' : 'state_dir_missing_on_409'),
        server_offset: serverOffset,
        agent_session_id: agentSessionId ?? null,
      },
    });
    if (id) recorded += 1;
  }
  return recorded;
}

/** Whether the transcript from `offset` on goes on with a final reply before the next prompt. */
function replyFollows(transcript, offset) {
  for (const raw of transcript.subarray(offset).toString('utf8').split('\n')) {
    let line; try { line = JSON.parse(raw); } catch { continue; }
    if (line?.isSidechain || !line?.message) continue;
    const blocks = Array.isArray(line.message.content) ? line.message.content : [{ type: 'text' }];
    if (line.type === 'assistant' && line.message.stop_reason !== 'tool_use' && blocks.some((block) => block?.type === 'text')) return true;
    if (line.type === 'user' && !blocks.some((block) => block?.type === 'tool_result')) return false;
  }
  return false;
}

/**
 * Withdraw each `final_reply_missing` whose reply a later hook did deliver:
 * `transcript` (a Buffer) is the session's copy as it is now. The report stays
 * in the evidence with a `final_reply_recovered` beside it, and `captureHealth()`
 * no longer counts it.
 */
export function recordRecoveredReplies(db, { sandboxId, agentSessionId, transcript } = {}) {
  if (!db?.missingReplies || !sandboxId || !agentSessionId) return 0;
  let recovered = 0;
  for (const missing of db.missingReplies(sandboxId, agentSessionId)) {
    if (!replyFollows(transcript, missing.server_offset)) continue;
    const id = db.recordCaptureEvent({
      containerId: sandboxId,
      projectId: sandboxId,
      raw: { ...missing, kind: 'final_reply_recovered', source_instance_id: 'claude-hook-recovered', recorded_at_ms: Date.now() },
    });
    if (id) recovered += 1;
  }
  return recovered;
}

/**
 * Record an explicit, non-timestamp association between a managed `run_claude()`
 * launch identifier (`RAYTRACE_LAUNCH_ID`) and the Claude session UUID observed
 * by the sandbox hook. Keyed by `(launchId, agentSessionId)` so repeated hooks
 * are idempotent while conflicting bindings remain detectable.
 */
export function recordLaunchSession(db, { sandboxId, containerId = null, agentSessionId = null, launchId = null } = {}) {
  if (!db || !sandboxId || !LAUNCH_ID_PATTERN.test(launchId ?? '') || !CLAUDE_UUID_PATTERN.test(agentSessionId ?? '')) {
    return null;
  }
  return db.recordCaptureEvent({
    containerId: containerId || sandboxId,
    projectId: sandboxId,
    raw: {
      kind: 'launch_session_bound',
      source_instance_id: 'claude-hook',
      source_connection_id: `${launchId}:${agentSessionId}`,
      event_id: 1,
      recorded_at_ms: Date.now(),
      launch_id: launchId,
      agent_session_id: agentSessionId,
    },
  });
}
