export const LAUNCH_ID_PATTERN = /^rtlaunch-[a-f0-9]{32}$/;
const CLAUDE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Persist explicit hook capture disclosures (`hook_state_reset` after
 * `/tmp/raytace-claude` state loss and `409` offset recovery, or
 * `final_reply_missing` when a final hook exits without reading a complete
 * final reply) into evidence.db so they are queryable and reported by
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
