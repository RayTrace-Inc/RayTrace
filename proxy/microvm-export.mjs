import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startGvisorForwarder, sandboxFactPage } from './gvisor-forwarder.mjs';
import { ingestExecutions, attributeLateProcesses } from './runtime-attribution.mjs';
import { exchangesFromTranscript, parseTranscript, toolResultsFromTranscript } from './claude-code-adapter.mjs';
import { formatSandboxSessionId } from './sandbox-session.mjs';
import { redact } from './capture.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Drain paginated `/facts` from viewer.py for one container into `db`.
 * Never silently reports completion when a fetch fails, the cursor stalls,
 * or the page cap is exhausted before reaching the end of the stream.
 */
export async function drainSandboxFacts({
  db,
  viewerBase,
  fetchImpl = fetch,
  containerId,
  sessionId = null,
  factCursors = new Map(),
  maxFactPages = 500,
  pageLimit = 1000,
} = {}) {
  let cursor = factCursors.get(containerId) ?? 0;
  let pages = 0;
  let written = 0;
  let latest = null;

  for (let p = 0; p < maxFactPages; p += 1) {
    let response;
    try {
      response = await fetchImpl(
        `${viewerBase}/facts?container=${encodeURIComponent(containerId)}&after=${cursor}&limit=${pageLimit}`,
      );
    } catch (error) {
      return {
        complete: false,
        reason: 'facts_fetch_failed',
        detail: error?.message ?? 'fetch threw',
        pages,
        written,
        cursor,
        latest,
      };
    }
    if (!response || !response.ok) {
      return {
        complete: false,
        reason: 'facts_fetch_failed',
        detail: `HTTP ${response?.status ?? 'unknown'}`,
        pages,
        written,
        cursor,
        latest,
      };
    }
    let page;
    try {
      page = await response.json();
    } catch (error) {
      return {
        complete: false,
        reason: 'facts_fetch_failed',
        detail: error?.message ?? 'invalid json',
        pages,
        written,
        cursor,
        latest,
      };
    }
    if (!page || typeof page !== 'object') {
      return {
        complete: false,
        reason: 'facts_fetch_failed',
        detail: 'empty response body',
        pages,
        written,
        cursor,
        latest,
      };
    }

    pages += 1;
    const { facts, after, latest: pageLatest } = sandboxFactPage(page);
    if (pageLatest != null) latest = Math.max(latest ?? 0, pageLatest);
    if (facts.length) {
      written += db.recordActivityFacts({ containerId, projectId: sessionId ?? null, facts });
    }
    const rawCount = Array.isArray(page.facts) ? page.facts.length : 0;
    const nextCursor = Number.isInteger(after) && after > cursor ? after : cursor;
    factCursors.set(containerId, nextCursor);

    if (rawCount === 0) {
      if (latest != null && nextCursor < latest) {
        return {
          complete: false,
          reason: 'facts_cursor_behind_latest',
          detail: `cursor ${nextCursor} behind latest ${latest}`,
          pages,
          written,
          cursor: nextCursor,
          latest,
        };
      }
      return { complete: true, reason: null, detail: null, pages, written, cursor: nextCursor, latest };
    }
    if (nextCursor <= cursor) {
      return {
        complete: false,
        reason: 'facts_cursor_stalled',
        detail: `cursor stuck at ${cursor}`,
        pages,
        written,
        cursor,
        latest,
      };
    }
    cursor = nextCursor;
    if (page.next_after == null && rawCount < pageLimit) {
      if (latest != null && cursor < latest) {
        return {
          complete: false,
          reason: 'facts_cursor_behind_latest',
          detail: `cursor ${cursor} behind latest ${latest}`,
          pages,
          written,
          cursor,
          latest,
        };
      }
      return { complete: true, reason: null, detail: null, pages, written, cursor, latest };
    }
  }

  return {
    complete: false,
    reason: 'facts_page_cap_reached',
    detail: `hit maxFactPages=${maxFactPages} at cursor ${cursor}`,
    pages,
    written,
    cursor,
    latest,
  };
}

/**
 * Drain gVisor process events and paginated `/facts` from viewer.py into `db`,
 * explicitly recording and returning machine-readable completion status.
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
  maxFactPages = 500,
  maxPolls = 500,
  maxStagnantPolls = 3,
  maxBehindStagnantPolls = 8,
  pollDelayMs = 0,
  pageLimit = 1000,
} = {}) {
  const factCursors = new Map();
  const progressState = new Map();
  const incompleteReasons = [];
  let lastFactsResult = { complete: false, reason: 'facts_not_polled', detail: null, pages: 0, written: 0, cursor: 0, latest: null };
  let totalFactPages = 0;
  let totalFactWritten = 0;
  let captureSeq = 1;

  const recordExportIssue = (reason, detail) => {
    if (!incompleteReasons.includes(reason)) incompleteReasons.push(reason);
    db.recordCaptureEvent({
      containerId,
      projectId,
      raw: {
        kind: 'collection_error',
        source_instance_id: 'microvm-export',
        source_connection_id: containerId,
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

  const fwd = startGvisorForwarder({
    listProjects: async () => [{
      id: projectId,
      name: sessionName,
      container_id: containerId,
      status: 'running',
    }],
    recordCapture: (row) => db.recordCaptureEvent(row),
    loadCheckpoint: (container, source) => db.captureCheckpoint(container, source),
    saveProgress: (row) => {
      progressState.set(row.containerId, {
        cursor: Number(row.cursor) || 0,
        latest: Number(row.coverage?.latest) || 0,
        unavailable: Boolean(row.coverage?.unavailable),
      });
      return db.saveCaptureProgress(row);
    },
    onPoll: ({ sessionId, counts }) => {
      if (counts?.unattributed) return attributeLateProcesses(db, sessionId);
    },
    onSandbox: async ({ sessionId, containerId: cid }) => {
      const res = await drainSandboxFacts({
        db,
        viewerBase,
        fetchImpl,
        containerId: cid,
        sessionId,
        factCursors,
        maxFactPages,
        pageLimit,
      });
      totalFactPages += res.pages;
      totalFactWritten += res.written;
      lastFactsResult = res;
      if (!res.complete && res.reason) {
        recordExportIssue(res.reason, res.detail);
      }
    },
    viewerBase,
    fetchImpl,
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
  let prevCursor = -1;
  let stagnant = 0;
  let eventsComplete = false;
  let eventsReason = null;

  try {
    await fwd.discover();
    for (let i = 0; i < maxPolls; i += 1) {
      polls += 1;
      await fwd.poll();
      const st = progressState.get(containerId);
      const cur = st ? st.cursor : -1;
      const latest = st ? st.latest : 0;
      const behind = !st || st.unavailable || cur < latest;

      if (cur === prevCursor) stagnant += 1;
      else { stagnant = 0; prevCursor = cur; }

      if (!behind && stagnant >= 1) {
        eventsComplete = true;
        break;
      }
      const budget = behind ? maxBehindStagnantPolls : maxStagnantPolls;
      if (stagnant >= budget) {
        eventsComplete = false;
        eventsReason = !st || st.unavailable
          ? 'events_source_unavailable'
          : (cur < latest ? 'events_cursor_behind_latest' : 'events_stalled');
        recordExportIssue(eventsReason, `stagnant=${stagnant}, cursor=${cur}, latest=${latest}`);
        break;
      }
      if (pollDelayMs > 0 && stagnant > 0) await sleep(pollDelayMs);
    }

    if (!eventsComplete && !eventsReason) {
      const st = progressState.get(containerId);
      if (st && !st.unavailable && st.cursor >= st.latest) {
        eventsComplete = true;
      } else {
        eventsReason = 'events_poll_cap_reached';
        recordExportIssue(eventsReason, `hit maxPolls=${maxPolls}, cursor=${st?.cursor ?? -1}, latest=${st?.latest ?? 0}`);
      }
    }
  } finally {
    fwd.stop();
  }

  let bridgeStatus = null;
  if (bridgeBase) {
    try {
      const res = await fetchImpl(`${bridgeBase.replace(/\/+$/, '')}/raytace/identity`);
      if (!res || !res.ok) {
        const detail = `HTTP ${res?.status ?? 'unknown'}`;
        bridgeStatus = { healthy: false, reason: 'bridge_unavailable', detail };
        recordExportIssue('bridge_unavailable', detail);
      } else {
        bridgeStatus = { healthy: true, reason: null, detail: null };
      }
    } catch (error) {
      const detail = error?.message ?? 'bridge check threw';
      bridgeStatus = { healthy: false, reason: 'bridge_unavailable', detail };
      recordExportIssue('bridge_unavailable', detail);
    }
  }

  let transcriptStatus = null;
  if (transcriptsDir && projectId) {
    const dir = join(transcriptsDir, projectId);
    let scanned = 0;
    let finalized = 0;
    const errors = [];
    if (existsSync(dir)) {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        scanned += 1;
        const agentSessionId = entry.name.slice(0, -'.jsonl'.length);
        const sessionKey = formatSandboxSessionId(projectId, agentSessionId);
        const filePath = join(dir, entry.name);
        try {
          const lines = parseTranscript(readFileSync(filePath, 'utf8'));
          const rows = exchangesFromTranscript(lines, { final: true, sessionId: sessionKey });
          const existing = db.recordedSpanIdsForSession ? db.recordedSpanIdsForSession(sessionKey) : new Set();
          let added = 0;
          for (const row of rows) {
            if (!existing.has(row.span_id)) added += 1;
            db.recordExchange({
              ...row,
              request: { ...row.request, payload: redact(row.request.payload) },
              response: { ...row.response, payload: redact(row.response.payload) },
            });
          }
          for (const [callId, item] of toolResultsFromTranscript(lines)) {
            db.recordToolResult?.(callId, item, { sessionId: sessionKey });
          }
          await attributeLateProcesses(db, sessionKey);
          if (added > 0) finalized += 1;
        } catch (error) {
          const detail = `${entry.name}: ${error?.message ?? error}`;
          errors.push(detail);
          recordExportIssue('transcript_finalize_failed', detail);
        }
      }
    }
    transcriptStatus = { scanned, finalized, errors };
  }

  const finalState = progressState.get(containerId) ?? { cursor: 0, latest: 0, unavailable: true };
  return {
    complete: Boolean(
      eventsComplete
      && lastFactsResult.complete
      && (bridgeStatus === null || bridgeStatus.healthy)
      && incompleteReasons.length === 0,
    ),
    facts: {
      complete: Boolean(lastFactsResult.complete),
      reason: lastFactsResult.reason ?? null,
      pages: totalFactPages,
      written: totalFactWritten,
      cursor: factCursors.get(containerId) ?? 0,
      latest: lastFactsResult.latest ?? null,
    },
    events: {
      complete: Boolean(eventsComplete),
      reason: eventsReason,
      polls,
      cursor: finalState.cursor,
      latest: finalState.latest,
    },
    ...(bridgeStatus ? { bridge: bridgeStatus } : {}),
    ...(transcriptStatus ? { transcripts: transcriptStatus } : {}),
    incomplete_reasons: incompleteReasons,
  };
}
