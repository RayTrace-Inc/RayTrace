/**
 * Centralized sandbox-to-agent session identity helpers.
 *
 * A single local or cloud sandbox (`rtp-...` or `rtf-...`) can host multiple
 * concurrent Claude Code agent sessions. Each agent session is stored in
 * `agent_sessions.external_session_id` under `<sandboxId>:<agentUuid>`, while
 * sandbox-scoped runtime evidence (`runtime_sandboxes.project_id`,
 * `workspace_snapshots.session_id`, capture streams) stays keyed by `<sandboxId>`.
 */

export const SANDBOX_ID_RE = /^rt[pf]-[a-f0-9]{32}$/;
export const AGENT_UUID_RE = /^[0-9a-f-]{36}$/;
export const COMPOUND_SANDBOX_SESSION_RE = /^(rt[pf]-[a-f0-9]{32})(?::([0-9a-f-]{36}))?$/;

/** Build the `agent_sessions.external_session_id` key for an agent inside a sandbox. */
export function formatSandboxSessionId(sandboxId, agentSessionId = null) {
  if (typeof sandboxId !== 'string' || !sandboxId) return sandboxId;
  if (typeof agentSessionId === 'string' && AGENT_UUID_RE.test(agentSessionId) && SANDBOX_ID_RE.test(sandboxId)) {
    return `${sandboxId}:${agentSessionId}`;
  }
  return sandboxId;
}

/** Parse a bare sandbox ID or compound `<sandboxId>:<agentUuid>` session ID. */
export function parseSandboxSessionId(value) {
  if (typeof value !== 'string' || !value) return { sandboxId: null, agentSessionId: null };
  const match = COMPOUND_SANDBOX_SESSION_RE.exec(value);
  if (!match) return { sandboxId: null, agentSessionId: null };
  return { sandboxId: match[1], agentSessionId: match[2] ?? null };
}

/** Return the owning `rtp-`/`rtf-` sandbox ID for a bare or compound session ID, or null. */
export function sandboxIdFromSession(value) {
  return parseSandboxSessionId(value).sandboxId;
}

/** True when `value` is a bare sandbox ID or compound `<sandboxId>:<agentUuid>`. */
export function isSandboxSessionId(value) {
  return sandboxIdFromSession(value) !== null;
}

/** True when `sessionId` is equal to `targetId` or is a compound session belonging to bare sandbox `targetId`. */
export function matchesSandboxSession(sessionId, targetId) {
  if (typeof sessionId !== 'string' || typeof targetId !== 'string' || !sessionId || !targetId) return false;
  if (sessionId === targetId) return true;
  if (SANDBOX_ID_RE.test(targetId)) return sandboxIdFromSession(sessionId) === targetId;
  return false;
}

/** True when `sessionId` belongs to any ID in `keepIds` (exact or compound child of a kept bare sandbox). */
export function belongsToAnySandbox(sessionId, keepIds) {
  if (!Array.isArray(keepIds) || !keepIds.length) return false;
  return keepIds.some((id) => matchesSandboxSession(sessionId, id));
}
