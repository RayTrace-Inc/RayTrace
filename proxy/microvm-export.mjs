import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startGvisorForwarder, sandboxFactPage } from './gvisor-forwarder.mjs';
import { ingestExecutions, attributeLateProcesses } from './runtime-attribution.mjs';
import { exchangesFromTranscript, parseTranscript, toolResultsFromTranscript } from './claude-code-adapter.mjs';
import { formatSandboxSessionId, parseSandboxSessionId } from './sandbox-session.mjs';
import { redact } from './capture.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const EVIDENCE_FACT_KINDS = ['network', 'dns']; // what evidence.db keeps; runtime.db has every kind
const FACT_KINDS = [...EVIDENCE_FACT_KINDS, 'file', 'summary', 'identity', 'package'];
const SAME_PAGE_LIMIT = 3;
const CLOCK_RETRIES = 3;
// For progress that cannot be used again: what the caller can still do.
const RECOVER = 'what the VM holds is in the downloaded runtime.db; a fresh sandbox starts clean';

/** Why a page could not be used: `unavailable`, `malformed`, `repeated`, `behind` or `store`. */
class SourceFailure extends Error {
  constructor(kind, detail) { super(detail); this.kind = kind; }
}
const malformed = (detail) => new SourceFailure('malformed', detail);
const isRowId = (value) => Number.isSafeInteger(value) && value >= 0;

/** One source's time: the whole read, each request, and going without
 * progress. Monotonic, so a clock change in the VM cannot end or extend it. */
function sourceClock({ sourceTimeoutMs, requestTimeoutMs, noProgressMs, pollDelayMs }) {
  const started = performance.now();
  let moved = started;
  const left = () => started + sourceTimeoutMs - performance.now();
  return {
    expired: () => left() <= 1, // a timer may fire up to a millisecond early
    stalled: () => performance.now() - moved >= noProgressMs,
    progressed: () => { moved = performance.now(); },
    pause: () => sleep(Math.max(0, Math.min(pollDelayMs, left()))),
    requestMs: () => Math.max(1, Math.min(requestTimeoutMs, left())),
    elapsedMs: () => Math.round(performance.now() - started),
  };
}

/** Fetches JSON within `ms`, body included, even from a fetch that ignores its signal. */
async function readJson(fetchImpl, url, init, ms) {
  const controller = new AbortController();
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new SourceFailure('unavailable', `no answer within ${Math.round(ms)} ms`));
      controller.abort();
    // Node truncates fractional delays. Rounding down a source-limited
    // request can misclassify its deadline as an ordinary fetch failure.
    }, Math.ceil(ms));
  });
  const answer = async () => {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return response?.ok
      ? { ok: true, status: response.status, body: await response.json() }
      : { ok: false, status: response?.status ?? 0, body: null };
  };
  try {
    return await Promise.race([answer(), limit]);
  } catch (error) {
    throw error instanceof SourceFailure ? error : new SourceFailure('unavailable', error?.message ?? 'fetch threw');
  } finally { clearTimeout(timer); }
}

/** Checks a page's rows before anything is stored or any cursor moves: a row
 * passed over here would be a gap nobody hears of. */
function checkRows(rows, key, { nextAfter, limit, containerId, rowContainer }) {
  if (!Array.isArray(rows)) throw malformed('page has no list of rows');
  if (rows.length > limit) throw malformed(`${rows.length} rows for a limit of ${limit}`);
  let last = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') throw malformed(`row after ${last} is not an object`);
    if (!isRowId(row[key]) || row[key] <= last) throw malformed(`row after ${last} has no later id`);
    last = row[key];
    if (typeof row.kind !== 'string' || !row.kind) throw malformed(`row ${last} has no kind`);
    if ((row.container_id ?? rowContainer) !== containerId) throw malformed(`row ${last} is not of this container`);
  }
  if (nextAfter !== null && (!isRowId(nextAfter) || nextAfter === 0 || (rows.length && nextAfter !== last))) {
    throw malformed('next_after is neither null nor the last row');
  }
}

/** Counts how often in a row the same page came without moving the cursor. */
function repeatCounter(key) {
  let page = null;
  let count = 0;
  return (rows, cursor) => {
    const repeated = rows.length > 0 && rows.at(-1)[key] <= cursor;
    const mark = repeated ? `${rows[0][key]}:${rows.at(-1)[key]}:${rows.length}` : null;
    count = !repeated ? 0 : mark === page ? count + 1 : 1;
    page = mark;
    return count;
  };
}

/**
 * The viewer as the forwarder sees it during an export: every answer is
 * bounded in time and checked before the forwarder may act on it. An answer
 * that fails throws, which the forwarder treats as an outage: its cursor stays.
 * Also notes where the events end: the container's last id when first asked,
 * and whether a recorder had reported this container by then. No events and no
 * recorder is not the same as a recorder that saw nothing.
 */
function watchEvents({ fetchImpl, containerId, clock }) {
  const seen = { boundary: null, sourceId: null, recorderGaps: null, recorded: false, engine: null,
    pages: 0, read: 0, repeats: 0, failure: null };
  const repeats = repeatCounter('event_id');
  const noteCoverage = (coverage) => {
    if (!coverage || typeof coverage !== 'object' || !isRowId(coverage.latest)) throw malformed('coverage has no latest event id');
    const streams = (Array.isArray(coverage.streams) ? coverage.streams : [])
      .filter((stream) => stream && (stream.container_id ?? containerId) === containerId);
    if (seen.boundary === null) Object.assign(seen, { boundary: coverage.latest, recorded: coverage.latest > 0 || streams.length > 0 });
    if (typeof coverage.source_instance_id === 'string') seen.sourceId = coverage.source_instance_id;
    if (isRowId(coverage.gaps)) seen.recorderGaps = coverage.gaps;
    const files = streams.at(-1)?.capabilities?.files;
    seen.engine = typeof files === 'boolean' ? files : null;
  };
  const check = (url, body) => {
    if (url.pathname.endsWith('/coverage')) { noteCoverage(body); return; }
    if (!url.pathname.endsWith('/events')) return;
    const after = Number(url.searchParams.get('after'));
    checkRows(body?.events, 'event_id', { nextAfter: body?.next_after, limit: Number(url.searchParams.get('limit')), containerId });
    if (body.coverage !== undefined) noteCoverage(body.coverage);
    seen.pages += 1;
    seen.read += body.events.filter((row) => row.event_id > after).length;
    seen.repeats = repeats(body.events, after);
    if (seen.repeats) throw new SourceFailure('repeated', `page repeated at cursor ${after}`);
    seen.failure = null;
  };
  const fetchChecked = async (target, init) => {
    const url = new URL(target);
    try {
      const { ok, status, body } = await readJson(fetchImpl, target, init, clock.requestMs());
      // Also a 404 for coverage: a viewer that old answers `after=0` with its newest events, not its first.
      if (!ok) throw new SourceFailure('unavailable', `HTTP ${status}`);
      check(url, body);
      return { ok, status, json: async () => body };
    } catch (error) {
      if (!url.pathname.endsWith('/time')) seen.failure = error;
      throw error;
    }
  };
  return { seen, fetchChecked };
}

/**
 * Reads one container's `/facts` from viewer.py into `db`, to the first page
 * that ends the list. A fact that grows is given a new row id, so a fixed last
 * id would miss one that moved past it; at the end of the list every fact has
 * been read under its old id or its new one. Never reports completion when
 * that end cannot be shown. With a `sourceId` (the collector's) each page's
 * cursor is saved with it, and the next export goes on from there.
 */
export async function drainSandboxFacts({
  db,
  viewerBase,
  fetchImpl = fetch,
  containerId,
  sessionId = null,
  sourceId = null,
  engine = null, // whether the recorder said its fact engine ran; null when nothing said
  maxFactPages = 500,
  pageLimit = 1000,
  clock,
} = {}) {
  const limit = Math.min(1000, pageLimit);
  const url = `${viewerBase}/facts?container=${encodeURIComponent(containerId)}`;
  const repeats = repeatCounter('id');
  const out = { pages: 0, read: 0, written: 0, alreadyStored: 0, readByKind: {}, startCursor: 0, cursor: 0, latest: null };
  const end = (state, reason = null, detail = null) => ({ ...out, state, complete: state === 'complete', reason, detail });
  let retentionGap = sourceId ? db.readFactRetentionGap(containerId, sourceId) : null;

  // The resolver writes dns facts to the same table, so rows alone do not show an engine.
  const finished = () => {
    if (engine !== true) return end('unknown', 'facts_engine_unverified', 'no recorder stream says the fact engine ran');
    if (retentionGap) {
      return end('unknown', 'facts_removed_by_retention',
        `retention removed facts through row ${retentionGap.removed_through} past cursor ${retentionGap.after_cursor}`);
    }
    return end('complete');
  };

  const readPage = async (after) => {
    const { ok, status, body } = await readJson(fetchImpl, `${url}&after=${after}&limit=${limit}`, {}, clock.requestMs());
    if (!ok) throw new SourceFailure('unavailable', `HTTP ${status}`);
    checkRows(body?.facts, 'id', { nextAfter: body?.next_after, limit, containerId, rowContainer: containerId });
    if (!isRowId(body.latest)) throw malformed('page has no latest fact id');
    if (body.container_latest !== undefined && !isRowId(body.container_latest)) throw malformed('container_latest is not an id');
    if (body.removed_through !== undefined && !isRowId(body.removed_through)) throw malformed('removed_through is not an id');
    const unnamed = body.facts.find((fact) => typeof fact.fact_id !== 'string' || !fact.fact_id || fact.fact_id.length > 64);
    if (unnamed) throw malformed(`fact ${unnamed.id} has no usable fact_id`);
    return body;
  };
  /** Stores a page and its cursor; returns the row that shows a replaced source, if any. */
  const store = (facts, pageGap = null) => {
    if (!facts.length) return null;
    const kept = sandboxFactPage({ facts }).facts;
    let written = 0;
    let reset = null;
    try {
      ({ written, reset } = db.recordActivityFactsPage({
        containerId, projectId: sessionId, sourceId, rows: facts, facts: kept, cursor: facts.at(-1).id, retentionGap: pageGap,
      }));
    } catch (error) { throw new SourceFailure('store', error?.message ?? 'facts not stored'); }
    if (reset !== null) return reset;
    out.written += written;
    out.alreadyStored += kept.length - written;
    out.read += facts.length;
    for (const { kind } of facts) {
      const known = FACT_KINDS.includes(kind) ? kind : 'unknown';
      out.readByKind[known] = (out.readByKind[known] ?? 0) + 1;
    }
    return null;
  };

  // The fact at a saved cursor, until the source has been asked for it again.
  let unproven = null;
  if (sourceId) {
    const saved = db.readCheckpoint(containerId, `facts:${sourceId}`);
    if (saved.corrupt) return end('incomplete', 'facts_checkpoint_corrupt', `the saved fact cursor is unusable; ${RECOVER}`);
    out.startCursor = out.cursor = saved.cursor;
    unproven = saved.cursor > 0 ? saved.factId : null;
  }

  for (;;) {
    if (clock.expired()) return end('incomplete', 'facts_deadline_exceeded', `stopped at row ${out.cursor}`);
    if (out.pages >= maxFactPages) return end('incomplete', 'facts_page_cap_reached', `hit maxFactPages=${maxFactPages} at cursor ${out.cursor}`);
    let failure;
    try {
      // Resuming starts one row early. A fact gone from there has grown or been
      // removed; another fact under its id means another database.
      const proving = unproven !== null;
      const page = await readPage(proving ? out.cursor - 1 : out.cursor);
      out.latest = page.latest;
      const known = page.container_latest;
      const committedBeforePage = out.cursor;
      if (page.removed_through !== undefined && page.removed_through > committedBeforePage && !retentionGap) {
        retentionGap = { removed_through: page.removed_through, after_cursor: committedBeforePage };
      }
      // `latest` is the highest id ever given, so clean-up never lowers it: with it
      // at or past the cursor, an emptied container is retention, and what it
      // removed may include facts never read. Only treat it as complete when
      // `removed_through` proves all removed rows were at or before the cursor
      // (and no unread retention gap was already recorded).
      if (out.cursor > 0 && page.latest >= out.cursor && known === 0 && !page.facts.length) {
        if (page.removed_through === undefined || page.removed_through < out.cursor || retentionGap) {
          if (retentionGap && sourceId) {
            db.recordFactRetentionGap({
              containerId, projectId: sessionId, sourceId,
              removedThrough: retentionGap.removed_through, afterCursor: retentionGap.after_cursor,
            });
          }
          return end('unknown', 'facts_removed_by_retention', `no facts of this container are left after cursor ${out.cursor}`);
        }
        return finished();
      }
      if (page.latest < out.cursor || known < out.cursor) {
        return end('incomplete', 'facts_source_reset', `source ends at ${known ?? page.latest}, before cursor ${out.cursor}; ${RECOVER}`);
      }
      if (proving) {
        const there = page.facts.find((fact) => fact.id === out.cursor);
        if (there && there.fact_id !== unproven) {
          return end('incomplete', 'facts_source_reset', `row ${out.cursor} holds a different fact; ${RECOVER}`);
        }
        unproven = null;
        // A page of that one row alone says nothing about progress.
        if (page.next_after !== null && page.facts.every((fact) => fact.id <= out.cursor)) continue;
      }
      const count = repeats(proving ? page.facts.filter((fact) => fact.id > out.cursor) : page.facts, out.cursor);
      if (count >= SAME_PAGE_LIMIT) return end('incomplete', 'facts_cursor_stalled', `cursor stuck at ${out.cursor}`);
      if (count) throw new SourceFailure('repeated', `page repeated at cursor ${out.cursor}`);
      const fresh = page.facts.filter((fact) => fact.id > out.cursor);
      const reset = store(fresh, retentionGap);
      if (reset !== null) return end('incomplete', 'facts_source_reset', `row ${reset} holds a different fact; ${RECOVER}`);
      if (!fresh.length && retentionGap && sourceId) {
        db.recordFactRetentionGap({
          containerId, projectId: sessionId, sourceId,
          removedThrough: retentionGap.removed_through, afterCursor: retentionGap.after_cursor,
        });
      }
      out.pages += 1;
      out.cursor = fresh.at(-1)?.id ?? out.cursor;
      if (page.next_after === null) {
        if (page.available === false || engine === false) return end('unknown', 'facts_source_missing', 'no fact engine is running on this host');
        if (known === undefined) {
          // Only the whole host's last id: proof when it is this container's
          // too, and 0 is also what a host without an engine answers.
          if (page.latest > 0 && page.latest === out.cursor) return finished();
          return end('unknown', 'facts_end_unverified', `host ends at ${page.latest}, cursor ${out.cursor}`);
        }
        if (out.cursor >= known) return finished();
        failure = new SourceFailure('behind', `cursor ${out.cursor} behind latest ${known}`);
      } else if (!fresh.length) failure = new SourceFailure('repeated', `empty page at cursor ${out.cursor}`);
      if (fresh.length) { clock.progressed(); continue; }
    } catch (error) {
      if (!(error instanceof SourceFailure)) throw error;
      failure = error;
    }
    if (clock.expired()) continue;
    if (clock.stalled()) {
      return end('incomplete', { malformed: 'facts_malformed_page', unavailable: 'facts_fetch_failed', store: 'facts_store_failed',
        behind: 'facts_cursor_behind_latest', repeated: 'facts_cursor_stalled' }[failure.kind], failure.message);
    }
    await clock.pause();
  }
}

/**
 * Drain gVisor process events and paginated `/facts` from viewer.py into `db`,
 * explicitly recording and returning machine-readable completion status.
 * Each source is read to its own end, within its own time.
 */
export async function exportSandboxEvidence({
  db,
  viewerBase = 'http://127.0.0.1:8798',
  bridgeBase = null,
  transcriptsDir = null,
  fetchImpl = fetch,
  containerId,
  projectId,
  sessionName = 'sandbox',
  agentHomes = [],
  workspaceSlug = '-workspace',
  expectedSessionIds = null,
  watchEndIds = [],
  expectedSessionCount = null,
  expectedLaunchIds = null,
  reconciledSessionIds = null,
  setupSessionIds = null,
  sessionStartedAfterMs = null,
  requireTranscripts = false,
  requireClosedTurns = false,
  finalizeWaitMs = 0,
  finalizePollMs = 200,
  bridgeTimeoutMs = 10_000,
  maxFactPages = 500,
  maxPolls = 500,
  sourceTimeoutMs = 60_000,
  requestTimeoutMs = 8_000,
  noProgressMs = 5_000,
  pollDelayMs = 250,
  pageLimit = 1000,
} = {}) {
  const limits = { sourceTimeoutMs, requestTimeoutMs, noProgressMs, pollDelayMs };
  // The event cursor as last saved, not as far as the forwarder has read.
  const saved = { cursor: 0, startCursor: null, latest: 0, current: false };
  const incompleteReasons = [];
  let captureSeq = 1;
  // Its own stream: a later export's problems must not look already stored.
  const exportId = `${containerId}:${randomUUID()}`;

  const recordExportIssue = (reason, detail) => {
    if (!incompleteReasons.includes(reason)) incompleteReasons.push(reason);
    db.recordCaptureEvent({
      containerId,
      projectId,
      raw: {
        kind: 'collection_error',
        source_instance_id: 'microvm-export',
        source_connection_id: exportId,
        event_id: captureSeq++,
        recorded_at_ms: Date.now(),
        reason,
        detail: detail ?? null,
      },
    });
  };

  const recordExit = (row) => db.recordProcessExit({
    containerId: row.container_id,
    projectId: row.session_id ?? null,
    raw: row.raw,
    endedMs: row.ended_ms ?? null,
    exit_code: row.exit_code ?? null,
    signal: row.signal ?? null,
  });

  const eventClock = sourceClock(limits);
  const { seen, fetchChecked } = watchEvents({ fetchImpl, containerId, clock: eventClock });
  const fwd = startGvisorForwarder({
    listProjects: async () => [{
      id: projectId,
      name: sessionName,
      container_id: containerId,
      status: 'running',
    }],
    recordCapture: (row) => db.recordCaptureEvent(row),
    watchEndIds: new Set(watchEndIds),
    loadCheckpoint: (container, source) => {
      const { cursor, corrupt } = db.readCheckpoint(container, source);
      if (corrupt) {
        saved.corrupt = true;
        throw new Error('the saved event cursor is unusable');
      }
      saved.cursor = cursor;
      saved.startCursor ??= cursor;
      return cursor;
    },
    saveProgress: (row) => {
      try { db.saveCaptureProgress(row); }
      catch (error) { seen.failure = new SourceFailure('store', error?.message ?? 'cursor not saved'); throw error; }
      saved.cursor = Number(row.cursor) || 0;
      saved.latest = Number(row.coverage?.latest) || saved.latest;
      saved.current = !row.coverage?.unavailable;
    },
    onPoll: ({ sessionId, counts }) => {
      if (counts?.unattributed) return attributeLateProcesses(db, sessionId);
    },
    viewerBase,
    fetchImpl: fetchChecked,
    ingest: (events, { sessionId }) => ingestExecutions(db, events, { sessionId }),
    finish: recordExit,
    finishByProcess: recordExit,
    lose: (row) => db.loseOpenProcesses({
      containerId: row.container_id,
      reason: row.reason,
      raw: row.raw ?? null,
      ended: row.ended === true,
    }),
    descend: ({ exec, parent_call_id, session_id }) => {
      const started = db.recordProcessStart({
        containerId: exec.container_id,
        projectId: session_id ?? null,
        raw: exec.raw,
        startedMs: exec.timestamp,
      });
      if (parent_call_id && started?.eventId) {
        db.attribute({
          toolCallId: parent_call_id,
          eventId: started.eventId,
          method: 'inherited',
          confidence: 'corroborated',
        });
      }
    },
    initialDelayMs: 60_000,
    discoverMs: 60_000,
    pollMs: 60_000,
  });

  let polls = 0;
  const eventsEnd = (reason = null, detail = null) => ({ reason, detail, complete: reason === null,
    state: reason === null ? 'complete' : seen.boundary === null || !seen.recorded ? 'unknown' : 'incomplete' });
  const drainEvents = async () => {
    await fwd.discover();
    // A watch end needs the sandbox clock to be placed, and often this is the
    // only export before the sandbox is stopped: one failed read is retried.
    const needsClock = watchEndIds.length > 0 || (db.placeWatchEnds?.(containerId, null) ?? 0) > 0;
    for (let retry = 0; needsClock && retry < CLOCK_RETRIES && !fwd.clock().measured && !eventClock.expired(); retry += 1) {
      await eventClock.pause();
      await fwd.discover();
      eventClock.progressed();
    }
    for (;;) {
      const at = `cursor=${saved.cursor}, boundary=${seen.boundary ?? 'unknown'}`;
      if (eventClock.expired()) return eventsEnd('events_deadline_exceeded', at);
      if (polls >= maxPolls) return eventsEnd('events_poll_cap_reached', `hit maxPolls=${maxPolls}, ${at}`);
      polls += 1;
      const before = saved.cursor;
      saved.current = false;
      await fwd.poll();
      if (saved.corrupt) return eventsEnd('events_checkpoint_corrupt', `the saved event cursor is unusable; ${RECOVER}`);
      if (seen.boundary !== null && saved.startCursor > seen.boundary) {
        return eventsEnd('events_source_reset', `source ends at ${seen.boundary}, before the saved cursor ${saved.startCursor}; ${RECOVER}`);
      }
      if (seen.boundary !== null && saved.current && saved.cursor >= seen.boundary) {
        return seen.recorded ? eventsEnd() : eventsEnd('events_source_missing', 'no events, and no recorder stream for this container');
      }
      if (seen.repeats >= SAME_PAGE_LIMIT) return eventsEnd('events_cursor_behind_latest', seen.failure.message);
      if (saved.cursor > before) { eventClock.progressed(); continue; }
      if (eventClock.expired()) continue;
      if (eventClock.stalled()) {
        const reason = { malformed: 'events_malformed_page', unavailable: 'events_source_unavailable', store: 'events_checkpoint_failed' }[seen.failure?.kind]
          ?? (seen.boundary === null ? 'events_source_unavailable' : 'events_cursor_behind_latest');
        return eventsEnd(reason, seen.failure?.message ?? at);
      }
      await eventClock.pause();
    }
  };
  let events;
  try { events = await drainEvents(); }
  finally { fwd.stop(); }
  const eventsElapsedMs = eventClock.elapsedMs();
  if (!events.complete) recordExportIssue(events.reason, events.detail);
  // Not a recording problem, so only the status says it: exporting again can still place the end.
  if (db.placeWatchEnds?.(containerId, fwd.clock())) incompleteReasons.push('watch_end_clock_unavailable');

  // After the events: the engine draws facts from them, a moment later.
  const factClock = sourceClock(limits);
  const facts = await drainSandboxFacts({
    db, viewerBase, fetchImpl, containerId, sessionId: projectId, sourceId: seen.sourceId, engine: seen.engine, maxFactPages, pageLimit, clock: factClock,
  });
  const factsElapsedMs = factClock.elapsedMs();
  if (!facts.complete) recordExportIssue(facts.reason, facts.detail);

  let bridgeStatus = null;
  if (bridgeBase) {
    try {
      const init = typeof AbortSignal?.timeout === 'function' && bridgeTimeoutMs > 0
        ? { signal: AbortSignal.timeout(bridgeTimeoutMs) }
        : {};
      const res = await fetchImpl(`${bridgeBase.replace(/\/+$/, '')}/raytace/identity`, init);
      if (!res || !res.ok) {
        const detail = `HTTP ${res?.status ?? 'unknown'}`;
        bridgeStatus = { healthy: false, reason: 'bridge_unavailable', detail };
        recordExportIssue('bridge_unavailable', detail);
      } else {
        let identity = null;
        if (typeof res.json === 'function') {
          try { identity = await res.json(); } catch { identity = null; }
        }
        if (identity && typeof identity === 'object' && 'service' in identity && identity.service !== 'raytrace-bridge') {
          const detail = `unexpected service=${String(identity.service)}`;
          bridgeStatus = { healthy: false, reason: 'bridge_wrong_service', detail };
          recordExportIssue('bridge_wrong_service', detail);
        } else {
          bridgeStatus = { healthy: true, reason: null, detail: null };
        }
      }
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout|aborted/i.test(String(error?.message ?? ''));
      const reason = timedOut ? 'bridge_timeout' : 'bridge_unavailable';
      const detail = error?.message ?? 'bridge check threw';
      bridgeStatus = { healthy: false, reason, detail };
      recordExportIssue(reason, detail);
    }
  }

  // Discover and reconcile transcripts with strict workspace-slug scoping,
  // session provenance validation, and prefix/requestId consistency checks.
  const expectedIdsSet = Array.isArray(expectedSessionIds) && expectedSessionIds.length > 0
    ? new Set(expectedSessionIds.map((id) => parseSandboxSessionId(String(id)).agentSessionId ?? String(id)))
    : null;
  const expectedLaunchIdsSet = Array.isArray(expectedLaunchIds) && expectedLaunchIds.length > 0
    ? new Set(expectedLaunchIds.map((id) => String(id).trim()).filter(Boolean))
    : null;
  const explicitReconciledIdsSet = Array.isArray(reconciledSessionIds) && reconciledSessionIds.length > 0
    ? new Set(reconciledSessionIds.map((id) => parseSandboxSessionId(String(id)).agentSessionId ?? String(id)))
    : null;
  const setupIdsSet = Array.isArray(setupSessionIds) && setupSessionIds.length > 0
    ? new Set(setupSessionIds.map((id) => parseSandboxSessionId(String(id)).agentSessionId ?? String(id)))
    : null;
  const expectedCount = Number.isInteger(expectedSessionCount) && expectedSessionCount > 0
    ? expectedSessionCount
    : null;

  const canonicalJson = (val) => {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`;
    const keys = Object.keys(val).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`;
  };

  const extractSignature = (lines) => {
    const requestIds = new Set();
    const toolCalls = new Map();
    const toolResults = new Map();
    const assistantTexts = new Map();
    const stopReasons = new Map();
    let sessionId = null;
    let firstTsMs = null;
    for (const line of lines) {
      if (!sessionId && typeof line?.sessionId === 'string' && line.sessionId) sessionId = line.sessionId;
      if (firstTsMs === null && line?.timestamp) {
        const parsed = Date.parse(line.timestamp);
        if (Number.isFinite(parsed)) firstTsMs = parsed;
      }
      if (line?.type === 'assistant' && line.message) {
        const rid = line.requestId ?? line.message.id;
        if (rid) {
          requestIds.add(rid);
          if (typeof line.message.stop_reason === 'string' && line.message.stop_reason) {
            stopReasons.set(rid, line.message.stop_reason);
          }
        }
        if (Array.isArray(line.message.content)) {
          for (const block of line.message.content) {
            if (block?.type === 'tool_use' && block.id) {
              toolCalls.set(block.id, canonicalJson({ name: block.name ?? null, input: block.input ?? null }));
            } else if (block?.type === 'text' && typeof block.text === 'string' && block.text && rid) {
              if (!assistantTexts.has(rid)) assistantTexts.set(rid, []);
              assistantTexts.get(rid).push(block.text);
            }
          }
        }
      }
    }
    for (const [callId, item] of toolResultsFromTranscript(lines)) {
      toolResults.set(callId, canonicalJson({ output: item.output ?? null, is_error: Boolean(item.is_error) }));
    }
    return { sessionId, firstTsMs, requestIds, toolCalls, toolResults, assistantTexts, stopReasons };
  };

  const isSignatureSubset = (small, big) => {
    for (const rid of small.requestIds) {
      if (!big.requestIds.has(rid)) return false;
    }
    for (const [cid, expectedCall] of small.toolCalls.entries()) {
      if (!big.toolCalls.has(cid) || big.toolCalls.get(cid) !== expectedCall) return false;
    }
    for (const [cid, expectedResult] of small.toolResults.entries()) {
      if (!big.toolResults.has(cid) || big.toolResults.get(cid) !== expectedResult) return false;
    }
    for (const [rid, texts] of small.assistantTexts.entries()) {
      const bigTexts = big.assistantTexts.get(rid);
      if (!bigTexts || bigTexts.length < texts.length) return false;
      for (let i = 0; i < texts.length; i += 1) {
        if (bigTexts[i] !== texts[i]) return false;
      }
    }
    for (const [rid, reason] of small.stopReasons.entries()) {
      if (!big.stopReasons.has(rid) || big.stopReasons.get(rid) !== reason) return false;
    }
    return true;
  };

  const compareTranscriptCopies = (proxyLines, guestLines, expectedAgentUuid) => {
    const pSig = extractSignature(proxyLines);
    const gSig = extractSignature(guestLines);
    if (gSig.sessionId && gSig.sessionId !== expectedAgentUuid) return { consistent: false, preferGuest: false };
    if (pSig.sessionId && gSig.sessionId && pSig.sessionId !== gSig.sessionId) return { consistent: false, preferGuest: false };
    const pSubsetOfG = isSignatureSubset(pSig, gSig);
    const gSubsetOfP = isSignatureSubset(gSig, pSig);
    if (!pSubsetOfG && !gSubsetOfP) return { consistent: false, preferGuest: false };
    return { consistent: true, preferGuest: pSubsetOfG && !gSubsetOfP };
  };

  const scanWorkspaceProjectDir = (homeDir, slug) => {
    const out = [];
    const targetDir = join(homeDir, '.claude', 'projects', slug);
    if (!existsSync(targetDir)) return out;
    let entries = [];
    try { entries = readdirSync(targetDir, { withFileTypes: true }); } catch { return out; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      out.push({
        agentSessionId: entry.name.slice(0, -'.jsonl'.length),
        filePath: join(targetDir, entry.name),
      });
    }
    return out;
  };

  const reconcileTranscriptsPass = async () => {
    const proxyFiles = new Map();
    const guestCandidates = new Map();
    const knownDbUuids = db.knownAgentSessionIdsForProject ? db.knownAgentSessionIdsForProject(projectId) : new Set();
    const launchBindings = db.launchSessionBindingsForProject ? db.launchSessionBindingsForProject(projectId) : new Map();
    const reconciledLaunchIds = [];
    const reconciledSessionIdsSet = new Set(explicitReconciledIdsSet ?? []);
    if (expectedLaunchIdsSet) {
      for (const launchId of [...expectedLaunchIdsSet].sort((a, b) => a.localeCompare(b))) {
        const bound = launchBindings.get(launchId);
        // Require a unique 1-to-1 launch_id -> session_id binding; refuse ambiguous bindings.
        if (!bound || bound.size !== 1) continue;
        const [boundSid] = [...bound];
        if (setupIdsSet && setupIdsSet.has(boundSid) && !(expectedIdsSet && expectedIdsSet.has(boundSid))) continue;
        reconciledLaunchIds.push(launchId);
        reconciledSessionIdsSet.add(boundSid);
      }
    }

    if (transcriptsDir && projectId) {
      const dir = join(transcriptsDir, projectId);
      if (existsSync(dir)) {
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const sid = entry.name.slice(0, -'.jsonl'.length);
          const fp = join(dir, entry.name);
          try { proxyFiles.set(sid, { filePath: fp, size: statSync(fp).size }); } catch { /* vanished */ }
        }
      }
    }

    let skippedUnrelated = 0;
    const divergentCopies = [];
    if (Array.isArray(agentHomes) && agentHomes.length > 0 && projectId) {
      const slug = workspaceSlug || '-workspace';
      const rawGuest = [];
      for (const homeRoot of agentHomes) {
        if (!homeRoot || !existsSync(homeRoot)) continue;
        rawGuest.push(...scanWorkspaceProjectDir(homeRoot, slug));
        let subdirs = [];
        try { subdirs = readdirSync(homeRoot, { withFileTypes: true }); } catch { subdirs = []; }
        for (const sub of subdirs) {
          if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
          rawGuest.push(...scanWorkspaceProjectDir(join(homeRoot, sub.name), slug));
        }
      }
      for (const item of rawGuest) {
        let size = 0;
        let lines = [];
        try {
          size = statSync(item.filePath).size;
          lines = parseTranscript(readFileSync(item.filePath, 'utf8'));
        } catch { continue; }
        const sig = extractSignature(lines);
        // Session provenance check: accept guest transcript ONLY if it belongs to a known session
        // of this sandbox (proxy cache, DB, expectedSessionIds) or started within this sandbox window.
        const knownToSandbox = proxyFiles.has(item.agentSessionId)
          || knownDbUuids.has(item.agentSessionId)
          || (expectedIdsSet ? expectedIdsSet.has(item.agentSessionId) : false)
          || reconciledSessionIdsSet.has(item.agentSessionId)
          || (setupIdsSet ? setupIdsSet.has(item.agentSessionId) : false);
        const withinWindow = !expectedIdsSet
          && typeof sessionStartedAfterMs === 'number'
          && sig.firstTsMs !== null
          && sig.firstTsMs >= (sessionStartedAfterMs - 2000);
        if (!knownToSandbox && !withinWindow) {
          skippedUnrelated += 1;
          continue;
        }
        if (sig.sessionId && sig.sessionId !== item.agentSessionId) {
          skippedUnrelated += 1;
          continue;
        }
        const prev = guestCandidates.get(item.agentSessionId);
        if (!prev) {
          guestCandidates.set(item.agentSessionId, { filePath: item.filePath, size, lines });
        } else {
          const cmp = compareTranscriptCopies(prev.lines, lines, item.agentSessionId);
          if (!cmp.consistent) {
            if (!divergentCopies.includes(item.agentSessionId)) divergentCopies.push(item.agentSessionId);
          } else if (cmp.preferGuest) {
            guestCandidates.set(item.agentSessionId, { filePath: item.filePath, size, lines });
          }
        }
      }
    }

    const chosen = new Map();
    for (const [sid, pInfo] of proxyFiles.entries()) {
      let pLines = null;
      try { pLines = parseTranscript(readFileSync(pInfo.filePath, 'utf8')); } catch { pLines = []; }
      const gInfo = guestCandidates.get(sid);
      if (gInfo) {
        const cmp = compareTranscriptCopies(pLines, gInfo.lines, sid);
        if (!cmp.consistent) {
          if (!divergentCopies.includes(sid)) divergentCopies.push(sid);
          chosen.set(sid, { filePath: pInfo.filePath, lines: pLines, source: 'proxy_cache' });
        } else if (cmp.preferGuest) {
          chosen.set(sid, { filePath: gInfo.filePath, lines: gInfo.lines, source: 'agent_home' });
        } else {
          chosen.set(sid, { filePath: pInfo.filePath, lines: pLines, source: 'proxy_cache' });
        }
      } else {
        chosen.set(sid, { filePath: pInfo.filePath, lines: pLines, source: 'proxy_cache' });
      }
    }
    for (const [sid, gInfo] of guestCandidates.entries()) {
      if (!chosen.has(sid)) {
        chosen.set(sid, { filePath: gInfo.filePath, lines: gInfo.lines, source: 'agent_home' });
      }
    }

    let scanned = 0;
    let finalized = 0;
    let updated = 0;
    let resultsLinked = 0;
    const usableSessions = new Set();
    const emptyTranscripts = [];
    const requiredEmptyTranscripts = [];
    const setupEmptyTranscripts = [];
    const unownedEmptyTranscripts = [];
    const emptyClassifications = {};
    const unreconciledSessions = [];
    const warnings = [];
    const errors = [];
    const hasUnresolvedExpectedLaunches = Boolean(
      expectedCount !== null
      && (!expectedIdsSet || expectedCount > expectedIdsSet.size),
    );
    const sortedSessions = [...chosen.keys()].sort((a, b) => a.localeCompare(b));
    for (const agentSessionId of sortedSessions) {
      const { lines } = chosen.get(agentSessionId);
      scanned += 1;
      const sessionKey = formatSandboxSessionId(projectId, agentSessionId);
      try {
        const rows = exchangesFromTranscript(lines, { final: true, sessionId: sessionKey });
        const sig = extractSignature(lines);
        const isExpected = Boolean(
          (expectedIdsSet && expectedIdsSet.has(agentSessionId))
          || reconciledSessionIdsSet.has(agentSessionId),
        );
        const isKnownDb = knownDbUuids.has(agentSessionId);
        const isConfirmedSetup = Boolean(setupIdsSet && setupIdsSet.has(agentSessionId) && !isExpected && !isKnownDb);
        if (lines.length === 0 || rows.length === 0) {
          emptyTranscripts.push(agentSessionId);
          if (isExpected || isKnownDb) {
            requiredEmptyTranscripts.push(agentSessionId);
            emptyClassifications[agentSessionId] = 'required_empty';
          } else if (isConfirmedSetup) {
            setupEmptyTranscripts.push(agentSessionId);
            emptyClassifications[agentSessionId] = 'setup_empty';
            warnings.push({
              code: 'setup_empty_transcript',
              session_id: agentSessionId,
              detail: `confirmed setup-only empty transcript excluded from blocking checks: ${agentSessionId}`,
            });
          } else {
            unownedEmptyTranscripts.push(agentSessionId);
            emptyClassifications[agentSessionId] = 'unowned_empty';
          }
          continue;
        }
        // Provenance checks for usable transcripts: never allow pre-launch setup,
        // mismatched-ID, or overlapping-timestamp unrelated transcripts to conceal a missing launch.
        if (sig.sessionId && sig.sessionId !== agentSessionId) {
          skippedUnrelated += 1;
          continue;
        }
        if (isConfirmedSetup) {
          skippedUnrelated += 1;
          warnings.push({
            code: 'setup_transcript_excluded',
            session_id: agentSessionId,
            detail: `confirmed pre-launch setup transcript excluded from managed session count: ${agentSessionId}`,
          });
          continue;
        }
        if (hasUnresolvedExpectedLaunches && !isExpected) {
          skippedUnrelated += 1;
          unreconciledSessions.push(agentSessionId);
          continue;
        }
        if (!isExpected && !isKnownDb) {
          if (typeof sessionStartedAfterMs === 'number' && (sig.firstTsMs === null || sig.firstTsMs < (sessionStartedAfterMs - 2000))) {
            skippedUnrelated += 1;
            continue;
          }
        }
        usableSessions.add(agentSessionId);
        const existing = db.recordedSpanIdsForSession ? db.recordedSpanIdsForSession(sessionKey) : new Set();
        const beforeCalls = db.exportCoverageSummary ? db.exportCoverageSummary(sessionKey).toolCallsCaptured : 0;
        let added = 0;
        for (const row of rows) {
          if (!existing.has(row.span_id)) added += 1;
          db.recordExchange({
            ...row,
            request: { ...row.request, payload: redact(row.request.payload) },
            response: { ...row.response, payload: redact(row.response.payload) },
          });
        }
        let linkedHere = 0;
        for (const [callId, item] of toolResultsFromTranscript(lines)) {
          if (db.recordToolResult?.(callId, item, { sessionId: sessionKey })) linkedHere += 1;
        }
        resultsLinked += linkedHere;
        const afterCalls = db.exportCoverageSummary ? db.exportCoverageSummary(sessionKey).toolCallsCaptured : beforeCalls;
        await attributeLateProcesses(db, sessionKey);
        if (added > 0) finalized += 1;
        else if (afterCalls > beforeCalls || linkedHere > 0) updated += 1;
      } catch (error) {
        const detail = `${agentSessionId}.jsonl: ${error?.message ?? error}`;
        errors.push(detail);
        recordExportIssue('transcript_finalize_failed', detail);
      }
    }
    const requiredSessionIds = new Set(expectedIdsSet ?? []);
    for (const id of reconciledSessionIdsSet) requiredSessionIds.add(id);
    if (requireTranscripts && !hasUnresolvedExpectedLaunches) {
      for (const id of knownDbUuids) requiredSessionIds.add(id);
    }
    const missingSessions = requiredSessionIds.size > 0
      ? [...requiredSessionIds].filter((id) => !usableSessions.has(id)).sort((a, b) => a.localeCompare(b))
      : [];
    const missingSessionCount = expectedCount !== null
      ? Math.max(0, expectedCount - usableSessions.size)
      : 0;
    return {
      scanned,
      usable: usableSessions.size,
      expected_count: expectedCount,
      finalized,
      updated,
      results_linked: resultsLinked,
      skipped_unrelated: skippedUnrelated,
      divergent_copies: divergentCopies,
      empty_transcripts: emptyTranscripts,
      required_empty_transcripts: requiredEmptyTranscripts,
      setup_empty_transcripts: setupEmptyTranscripts,
      unowned_empty_transcripts: unownedEmptyTranscripts,
      empty_classifications: emptyClassifications,
      reconciled_launch_ids: reconciledLaunchIds,
      reconciled_session_ids: [...reconciledSessionIdsSet].sort((a, b) => a.localeCompare(b)),
      unreconciled_sessions: unreconciledSessions,
      warnings,
      missing_sessions: missingSessions,
      missing_session_count: missingSessionCount,
      errors,
    };
  };

  let transcriptStatus = null;
  let cov = null;
  const hasTranscriptSources = Boolean(projectId && (transcriptsDir || (Array.isArray(agentHomes) && agentHomes.length > 0) || requireTranscripts || expectedIdsSet || expectedLaunchIdsSet || expectedCount !== null));
  const deadlineMs = Date.now() + Math.max(0, Number(finalizeWaitMs) || 0);
  while (true) {
    if (hasTranscriptSources) {
      const pass = await reconcileTranscriptsPass();
      if (!transcriptStatus) {
        transcriptStatus = pass;
      } else {
        transcriptStatus = {
          scanned: pass.scanned,
          usable: pass.usable,
          expected_count: pass.expected_count,
          finalized: transcriptStatus.finalized + pass.finalized,
          updated: transcriptStatus.updated + pass.updated,
          results_linked: transcriptStatus.results_linked + pass.results_linked,
          skipped_unrelated: pass.skipped_unrelated,
          divergent_copies: pass.divergent_copies,
          empty_transcripts: pass.empty_transcripts,
          required_empty_transcripts: pass.required_empty_transcripts,
          setup_empty_transcripts: pass.setup_empty_transcripts,
          unowned_empty_transcripts: pass.unowned_empty_transcripts,
          empty_classifications: pass.empty_classifications,
          reconciled_launch_ids: pass.reconciled_launch_ids,
          reconciled_session_ids: pass.reconciled_session_ids,
          unreconciled_sessions: pass.unreconciled_sessions,
          warnings: pass.warnings,
          missing_sessions: pass.missing_sessions,
          missing_session_count: pass.missing_session_count,
          errors: [...transcriptStatus.errors, ...pass.errors],
        };
      }
    }
    cov = projectId && db.exportCoverageSummary ? db.exportCoverageSummary(projectId) : null;
    const missingExpected = Boolean(transcriptStatus && (transcriptStatus.missing_sessions.length > 0 || transcriptStatus.missing_session_count > 0));
    const hasBlockingEmpty = Boolean(
      requireTranscripts
      && transcriptStatus
      && (transcriptStatus.required_empty_transcripts.length > 0 || transcriptStatus.unowned_empty_transcripts.length > 0),
    );
    const missingRequiredTranscripts = Boolean(requireTranscripts && (!transcriptStatus || transcriptStatus.usable === 0) && (!cov || cov.toolCallsCaptured === 0));
    const missingResults = Boolean(cov && (cov.missingToolResults > 0 || cov.unresolvedResultPayloads > 0));
    const hasOpenRequiredTurns = Boolean(requireClosedTurns && cov && cov.activeTurns > 0);
    if ((!missingExpected && !hasBlockingEmpty && !missingRequiredTranscripts && !missingResults && !hasOpenRequiredTurns) || Date.now() >= deadlineMs) {
      break;
    }
    if (finalizePollMs > 0) await sleep(Math.min(finalizePollMs, Math.max(1, deadlineMs - Date.now())));
  }

  if (transcriptStatus?.divergent_copies?.length) {
    recordExportIssue('transcript_divergent_copy', `guest transcript diverged from proxy cache for: ${transcriptStatus.divergent_copies.join(', ')}`);
  }
  if (transcriptStatus?.missing_sessions?.length) {
    recordExportIssue('missing_expected_sessions', `missing expected session transcript(s): ${transcriptStatus.missing_sessions.join(', ')}`);
  }
  if (transcriptStatus?.missing_session_count > 0) {
    recordExportIssue(
      'missing_expected_sessions',
      `captured ${transcriptStatus.usable}/${expectedCount} expected Claude session transcript(s)`,
    );
  }
  if (requireTranscripts && transcriptStatus?.required_empty_transcripts?.length) {
    recordExportIssue('empty_transcript', `required empty or unusable transcript file(s): ${transcriptStatus.required_empty_transcripts.join(', ')}`);
  }
  if (requireTranscripts && transcriptStatus?.unowned_empty_transcripts?.length) {
    const legacySingleEmpty = !expectedIdsSet && expectedCount === null && transcriptStatus.usable === 0;
    recordExportIssue(
      legacySingleEmpty ? 'empty_transcript' : 'unowned_empty_transcript',
      `unowned empty transcript file(s) without setup provenance: ${transcriptStatus.unowned_empty_transcripts.join(', ')}`,
    );
  }
  if (requireTranscripts && (!transcriptStatus || transcriptStatus.usable === 0) && (!cov || cov.toolCallsCaptured === 0)) {
    recordExportIssue('missing_transcripts', 'expected Claude transcript(s) for managed session but none were captured');
  }
  if (cov) {
    if (cov.missingToolResults > 0) {
      recordExportIssue(
        'missing_tool_results',
        `${cov.missingToolResults}/${cov.toolCallsCaptured} tool calls lack reported_result_sha (${cov.unlinkedCallIds.join(', ')})`,
      );
    }
    if (cov.unresolvedResultPayloads > 0) {
      recordExportIssue(
        'unresolved_result_payloads',
        `${cov.unresolvedResultPayloads} tool call results reference missing agent_payloads rows`,
      );
    }
    if (requireClosedTurns && cov.activeTurns > 0) {
      recordExportIssue(
        'active_turns_remaining',
        `${cov.activeTurns}/${cov.totalTurns} turn(s) remained active after finalization`,
      );
    }
  }

  const coverage = {
    runtime_events: {
      state: events.complete ? 'complete' : 'incomplete',
      cursor: saved.cursor,
      latest: saved.latest,
    },
    facts: {
      state: facts.complete ? 'complete' : 'incomplete',
      cursor: facts.cursor,
      latest: facts.latest,
    },
    bridge: bridgeStatus
      ? { state: bridgeStatus.healthy ? 'healthy' : 'unhealthy', reason: bridgeStatus.reason }
      : { state: 'not_applicable' },
    transcripts: transcriptStatus
      ? {
          state: (transcriptStatus.errors.length > 0
            || transcriptStatus.divergent_copies.length > 0
            || transcriptStatus.missing_sessions.length > 0
            || transcriptStatus.missing_session_count > 0
            || (requireTranscripts && (
              transcriptStatus.required_empty_transcripts.length > 0
              || transcriptStatus.unowned_empty_transcripts.length > 0
              || transcriptStatus.usable === 0
            )))
            ? 'incomplete'
            : (transcriptStatus.usable > 0 ? 'complete' : 'not_applicable'),
          scanned: transcriptStatus.scanned,
          usable: transcriptStatus.usable,
          expected_count: transcriptStatus.expected_count,
          finalized: transcriptStatus.finalized,
          updated: transcriptStatus.updated,
          missing_sessions: transcriptStatus.missing_sessions,
          empty_transcripts: transcriptStatus.empty_transcripts,
          required_empty_transcripts: transcriptStatus.required_empty_transcripts,
          setup_empty_transcripts: transcriptStatus.setup_empty_transcripts,
          unowned_empty_transcripts: transcriptStatus.unowned_empty_transcripts,
          warnings: transcriptStatus.warnings,
        }
      : { state: 'not_applicable' },
    tool_calls: cov ? { captured: cov.toolCallsCaptured } : { captured: 0 },
    tool_results: cov
      ? {
          expected: cov.toolCallsCaptured,
          linked: cov.toolResultsLinked,
          missing: cov.missingToolResults,
          unresolved_payloads: cov.unresolvedResultPayloads,
          state: cov.toolCallsCaptured === 0
            ? 'not_applicable'
            : (cov.missingToolResults === 0 && cov.unresolvedResultPayloads === 0 ? 'complete' : 'incomplete'),
        }
      : { expected: 0, linked: 0, missing: 0, unresolved_payloads: 0, state: 'not_applicable' },
    turns: cov
      ? {
          total: cov.totalTurns,
          active: cov.activeTurns,
          state: cov.totalTurns === 0 ? 'not_applicable' : (cov.activeTurns === 0 ? 'complete' : 'active'),
        }
      : { total: 0, active: 0, state: 'not_applicable' },
  };

  return {
    coverage_version: 3,
    complete: Boolean(
      events.complete
      && facts.complete
      && (bridgeStatus === null || bridgeStatus.healthy)
      && incompleteReasons.length === 0,
    ),
    sources: {
      process_events: {
        state: events.state,
        complete: events.complete,
        reason: events.reason,
        detail: events.detail,
        source_id: seen.sourceId,
        boundary: { basis: 'latest_at_start', id: seen.boundary },
        progress: { start_cursor: saved.startCursor ?? 0, cursor: saved.cursor, pages: seen.pages, read: seen.read },
        recorder_gaps: seen.recorderGaps,
        elapsed_ms: eventsElapsedMs,
      },
      filesystem_facts: {
        state: facts.state,
        complete: facts.complete,
        reason: facts.reason,
        detail: facts.detail,
        source_id: seen.sourceId,
        boundary: { basis: 'end_of_list', id: facts.complete ? facts.cursor : null },
        progress: { start_cursor: facts.startCursor, cursor: facts.cursor, pages: facts.pages, read: facts.read,
          stored: facts.written, already_stored: facts.alreadyStored },
        read_by_kind: facts.readByKind,
        stored_in: Object.fromEntries(FACT_KINDS.map((kind) => [kind, EVIDENCE_FACT_KINDS.includes(kind) ? 'evidence_db' : 'runtime_db'])),
        elapsed_ms: factsElapsedMs,
      },
    },
    facts: {
      complete: facts.complete,
      reason: facts.reason,
      pages: facts.pages,
      written: facts.written,
      cursor: facts.cursor,
      latest: facts.latest,
    },
    events: {
      complete: events.complete,
      reason: events.reason,
      polls,
      cursor: saved.cursor,
      latest: saved.latest,
    },
    ...(bridgeStatus ? { bridge: bridgeStatus } : {}),
    ...(transcriptStatus ? { transcripts: transcriptStatus } : {}),
    coverage,
    incomplete_reasons: incompleteReasons,
  };
}
