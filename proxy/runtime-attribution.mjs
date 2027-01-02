/**
 * Ties sandbox processes the gVisor forwarder observed to the tool calls they
 * ran for. Shared by the local proxy (raytace-proxy.mjs, its SQLite store)
 * and the hosted evidence service (RayTrace's cloud, a
 * Postgres store bound to one org); `db` is either, and every call into it is
 * awaited, which a synchronous store answers at once.
 */
import { matchBatch, OPEN_WINDOW_CAP_MS } from './execution-correlation.mjs';
import { sourceStreamId } from './capture-health.mjs';
import { commandMarker } from './gvisor-forwarder.mjs';

// Tools that run a command. Only their calls are matched to a process by its
// text: Claude Code's Read reads the file itself, so a `cat` that ran nearby
// (its own shell setup runs several) is never that call. A call recorded
// without a tool name is still considered, as before. Call-id markers are
// exact and need no such check.
const COMMAND_TOOLS = /^(bash|powershell|shell|shell_command|exec_command|local_shell|container\.exec|unified_exec|run_shell_command|run_terminal_cmd|run_command|execute_command|terminal)$/i;
const runsCommands = (candidate) => !candidate.tool_name || COMMAND_TOOLS.test(candidate.tool_name);

/** What a later process is checked against. `event_id` is the stored event's. */
const markerRoot = (raw, eventId) => ({ method: 'marker', stream: sourceStreamId(raw.container_id, raw),
  sequence: Number(raw.event_id), session: raw.markers?.RAYTRACE_SESSION ?? null,
  event_id: eventId, in_environment: Boolean(raw.markers?.RAYTRACE_CALL_ID) });

// A fork without exec leaves no parent row. An environment marker can
// still corroborate a later process in the same stream. Never promote it
// to a second exact launch or reuse a command string as child evidence.
function markerMethod(candidate, raw, claimed, eventId) {
  if (!candidate) return null;
  const root = candidate.root ?? claimed.get(candidate.call_id);
  if (root === null) return 'inherited'; // Legacy stores without stream metadata.
  if (!root) {
    // Remember the same boundaries for subsequent events in this batch.
    claimed.set(candidate.call_id, raw?.container_id && raw.event_id != null ? markerRoot(raw, eventId) : null);
    return 'marker';
  }
  if (root.method !== 'marker' || raw?.markers?.RAYTRACE_CALL_ID !== candidate.external_call_id
      || (raw.markers.RAYTRACE_SESSION ?? null) !== root.session
      || sourceStreamId(raw.container_id, raw) !== root.stream
      || !(Number(raw.event_id) > root.sequence)) return null;
  return 'inherited';
}

/** The call's current root, when `raw` ran before it and should be the root
 * instead: a call recorded late can be tied first to a helper its shell
 * started. Only a root that got the call id from its environment can be
 * replaced. The shell that exported the id is where the id begins. */
function laterRoot(candidate, raw, claimed) {
  const root = candidate.root ?? claimed.get(candidate.call_id);
  return root?.method === 'marker' && root.in_environment && root.event_id
    && raw?.container_id && raw.event_id != null
    && (raw.markers?.RAYTRACE_SESSION ?? null) === root.session
    && sourceStreamId(raw.container_id, raw) === root.stream
    && Number(raw.event_id) < root.sequence ? root : null;
}

/**
 * Records sandbox processes the gVisor forwarder observed and ties each to
 * the proposed tool call it ran for, when one can be identified. Every
 * process is recorded whether or not it matches: a process with no
 * attribution is what "ran, but no tool call accounts for it" means.
 *
 * Candidates are the session's proposed calls not yet tied to a process,
 * each with its causal window (proposal -> result sent back). A process
 * carrying RAYTRACE_CALL_ID needs no matching: the call id travelled with
 * it, so that join is exact and overrides the text match. It is still
 * checked against this session's own candidates, so a forged or stale
 * marker cannot attach a process to a call in another session.
 * Returns exec id -> match for whatever matched; see
 * execution-correlation.mjs for why this is not a plain id lookup.
 */
export async function ingestExecutions(db, events, { sessionId = null } = {}) {
  const matches = new Map();
  if (!Array.isArray(events) || !events.length) return matches;
  const recorded = new Map();
  for (const event of events) {
    recorded.set(event.id, await db.recordProcessStart({
      containerId: event.container_id, projectId: sessionId, raw: event.raw, startedMs: event.timestamp }));
  }
  const timestamps = events.map((e) => e.timestamp).filter(Number.isFinite);
  if (!sessionId || !timestamps.length) return matches;
  // Exact marker joins bypass tight timestamp windows and can supersede weak
  // window/text attributions; unmarked events only compete via text matching.
  const markedEvents = events.filter((e) => Boolean(e.call_marker));
  const unmarkedEvents = events.filter((e) => !e.call_marker);
  const byExternalId = new Map();
  if (markedEvents.length) {
    const markerPool = db.markerCandidates
      ? await db.markerCandidates({ sessionId, includeRoots: true, externalCallIds: markedEvents.map((e) => e.call_marker) })
      : await db.candidatesInWindow(0, Number.MAX_SAFE_INTEGER, { sessionId });
    for (const c of markerPool) byExternalId.set(c.external_call_id, c);
  }
  const claimedByMarker = new Map();
  for (const event of markedEvents) {
    const eventId = recorded.get(event.id)?.eventId;
    const candidate = byExternalId.get(event.call_marker);
    if (!eventId) continue;
    const method = markerMethod(candidate, event.raw, claimedByMarker, eventId);
    if (!method) continue;
    const markedCall = candidate.call_id;
    await db.attribute({
      toolCallId: markedCall, eventId, method,
      confidence: method === 'marker' ? 'exact' : 'corroborated',
      score: method === 'marker' ? 1 : null,
      windowStartMs: null, windowEndMs: null,
    });
    matches.set(event.id, { call_id: markedCall, score: 1, basis: method === 'marker' ? 'marker' : 'inherited' });
  }
  if (!unmarkedEvents.length) return matches;
  // The pool reaches back as far as an open window may stay open, plus the
  // clock margin between the proxy and the sandbox.
  const margin = Math.max(0, ...unmarkedEvents.map((e) => e.margin).filter(Number.isFinite));
  const unmarkedTimes = unmarkedEvents.map((e) => e.timestamp).filter(Number.isFinite);
  const candidates = (await db.candidatesInWindow(Math.min(...unmarkedTimes) - OPEN_WINDOW_CAP_MS - margin, Math.max(...unmarkedTimes) + margin, { sessionId }))
    .filter((c) => !claimedByMarker.has(c.call_id));
  const found = matchBatch(unmarkedEvents, candidates.filter(runsCommands));
  for (const event of unmarkedEvents) {
    const eventId = recorded.get(event.id)?.eventId;
    const match = found.get(event.id);
    if (!match || !eventId) continue; // no confident match: the process stays recorded, unattributed -- never a guess
    await db.attribute({ toolCallId: match.call_id, eventId, method: match.basis === 'id' ? 'marker' : match.basis,
      // A marker join is exact; a text match that gVisor itself observed is
      // corroborated. Recorded at capture, never promoted later.
      confidence: 'corroborated', score: match.score,
      windowStartMs: match.window_start ?? null, windowEndMs: match.window_end ?? null });
    matches.set(event.id, match);
  }
  return matches;
}

/**
 * Ties a sandbox's processes to the calls they ran for, after the fact.
 * Claude Code starts a tool before its answer has finished streaming, and a
 * call is only recorded once the answer is complete, so the gVisor forwarder
 * has usually seen the process before the call it belongs to exists. Once
 * the call is recorded, the same rules apply as at exec time: the call id the
 * process carries (checked against this session's own calls — superseding any
 * earlier weak text match, and becoming the call's root if it ran before a
 * root that only inherited the id), else a process started by one already tied to a
 * call inherits it, else the text match.
 */
export async function attributeLateProcesses(db, sessionId, log = console.log) {
  const now = Date.now();
  const sinceWindow = now - 24 * 3_600_000;
  const candidates = await db.candidatesInWindow(sinceWindow, now + 60_000, { sessionId });
  const markerPool = db.markerCandidates
    ? await db.markerCandidates({ sessionId, includeRoots: true, sinceMs: sinceWindow })
    : candidates;
  if (!candidates.length && !markerPool.length) return 0;
  const margin = 2_000;
  const earliest = Math.min(...[...candidates, ...markerPool].map((c) => c.window_start).filter(Number.isFinite));
  if (!Number.isFinite(earliest)) return 0;
  const processes = await db.unattributedProcesses({ sessionId, sinceMs: earliest - margin });
  const byExternalId = new Map(markerPool.map((c) => [c.external_call_id, c]));
  const claimed = new Map();
  const callOfProcess = new Map(); // process id -> call id, for children within this pass
  const unmatched = [];
  let tied = 0;
  for (const proc of processes) {
    const argv = Array.isArray(proc.raw.argv) ? proc.raw.argv.filter((part) => typeof part === 'string') : [];
    const command = argv.join(' ').trim();
    const marker = proc.raw.markers?.RAYTRACE_CALL_ID ?? commandMarker(command);
    const marked = marker ? byExternalId.get(marker) : null;
    const parentCall = proc.parent_call_id ?? callOfProcess.get(proc.parent_process_id);
    let call = null; let method = null;
    if (marked) {
      const replaced = db.replaceMarkerRoot ? laterRoot(marked, proc.raw, claimed) : null;
      if (replaced) {
        if (!await db.replaceMarkerRoot({ toolCallId: marked.call_id, eventId: proc.event_id, previousEventId: replaced.event_id })) continue;
        marked.root = markerRoot(proc.raw, proc.event_id);
        callOfProcess.set(proc.process_id, marked.call_id);
        tied += 1;
        continue;
      }
      method = markerMethod(marked, proc.raw, claimed, proc.event_id);
      if (!method) continue;
      call = marked.call_id;
    } else if (parentCall) { call = parentCall; method = 'inherited'; }
    if (call) {
      await db.attribute({ toolCallId: call, eventId: proc.event_id, method, confidence: method === 'marker' ? 'exact' : 'corroborated', score: method === 'marker' ? 1 : null });
      callOfProcess.set(proc.process_id, call);
      tied += 1;
    } else if (!marker && command && Number.isFinite(proc.first_seen_ms)) {
      // Never text-match a process carrying an unresolved RAYTRACE_CALL_ID:
      // its own call has not been ingested yet, so leave it unattributed.
      unmatched.push({ id: proc.event_id, command, timestamp: proc.first_seen_ms, margin, process_id: proc.process_id });
    }
  }
  const found = matchBatch(unmatched, candidates.filter((c) => !claimed.has(c.call_id) && runsCommands(c)));
  for (const exec of unmatched) {
    const match = found.get(exec.id);
    if (!match) continue;
    await db.attribute({ toolCallId: match.call_id, eventId: exec.id, method: match.basis === 'id' ? 'marker' : match.basis, confidence: 'corroborated',
      score: match.score, windowStartMs: match.window_start ?? null, windowEndMs: match.window_end ?? null });
    tied += 1;
  }
  if (tied) log(`[raytace][claude-code] ${sessionId.slice(0, 12)}: tied ${tied} sandbox process(es) to calls recorded after they ran`);
  return tied;
}
