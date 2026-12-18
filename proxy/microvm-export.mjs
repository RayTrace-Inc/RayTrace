import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startGvisorForwarder, sandboxFactPage } from './gvisor-forwarder.mjs';
import { ingestExecutions, attributeLateProcesses } from './runtime-attribution.mjs';
import { exchangesFromTranscript, parseTranscript, toolResultsFromTranscript } from './claude-code-adapter.mjs';
import { formatSandboxSessionId, parseSandboxSessionId } from './sandbox-session.mjs';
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
  agentHomes = [],
  workspaceSlug = '-workspace',
  expectedSessionIds = null,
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

  const finalState = progressState.get(containerId) ?? { cursor: 0, latest: 0, unavailable: true };
  const coverage = {
    runtime_events: {
      state: eventsComplete ? 'complete' : 'incomplete',
      cursor: finalState.cursor,
      latest: finalState.latest,
    },
    facts: {
      state: lastFactsResult.complete ? 'complete' : 'incomplete',
      cursor: factCursors.get(containerId) ?? 0,
      latest: lastFactsResult.latest ?? null,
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
    coverage_version: 2,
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
    coverage,
    incomplete_reasons: incompleteReasons,
  };
}
