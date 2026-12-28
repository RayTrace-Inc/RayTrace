// Where an export ends, how long it may take, and what it may call complete (#873).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { exportSandboxEvidence } from './microvm-export.mjs';
import { sandboxFactPage } from './gvisor-forwarder.mjs';

const CONTAINER = 'a'.repeat(64);
const PROJECT = 'rtp-' + '1'.repeat(32);
const BASE_NS = 1_700_000_000_000_000_000n;
const HANG = () => new Promise(() => {});
// Short limits, so a test of a limit does not wait for the real one.
const FAST = { pollDelayMs: 1, noProgressMs: 40, requestTimeoutMs: 40, sourceTimeoutMs: 2000 };

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const range = (count, make) => Array.from({ length: count }, (_, index) => make(index + 1));
const event = (id, extra = {}) => ({
  event_id: id, source_instance_id: 'boot-1', source_connection_id: 'conn-1', container_id: CONTAINER,
  kind: 'exec_succeeded', pid: 1000 + id, ppid: 1, process_start_ns: String(BASE_NS + BigInt(id)),
  timestamp_ns: String(BASE_NS + BigInt(id) * 1_000_000n), executable: '/bin/echo', argv: ['/bin/echo', String(id)], ...extra,
});
const fact = (id, kind = 'dns', extra = {}) => ({
  id, fact_id: `${kind}-${id}`, kind, name: `host-${id}.example.test`, effect: 'looked_up',
  first_ns: String(BASE_NS), last_ns: String(BASE_NS + BigInt(id)), ...extra,
});

const stream = (capabilities) => ({ id: 'conn-1', collector_id: 'boot-1', container_id: CONTAINER, started_ms: 1, heartbeat_ms: 2, ended_ms: null, capabilities });

/** viewer.py's three endpoints over arrays. A hook may answer a request instead: it gets the cursor and the request's number. */
function viewer({ events = [], facts = [], onEvents, onFacts, onCoverage, files = true, gaps = 0, hostLatest, removedThrough, streams, sourceId = 'boot-1' } = {}) {
  const asked = { events: [], facts: [], coverage: 0 };
  const last = (rows, key) => rows.at(-1)?.[key] ?? 0;
  const coverage = () => ({ source_instance_id: sourceId, latest: last(events, 'event_id'), gaps,
    streams: streams ?? [stream({ processes: true, files, network: files })] });
  const page = (rows, key, after, limit) => {
    const rest = rows.filter((row) => row[key] > after);
    const taken = rest.slice(0, limit);
    return { taken, next_after: rest.length > limit ? taken.at(-1)[key] : null };
  };
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url);
    const after = Number(searchParams.get('after'));
    const limit = Number(searchParams.get('limit'));
    if (pathname === '/time') return json({ realtime_ns: String(BigInt(Date.now()) * 1_000_000n) });
    if (pathname === '/coverage') {
      asked.coverage += 1;
      return (await onCoverage?.(asked.coverage)) ?? json(coverage());
    }
    if (pathname === '/events') {
      asked.events.push(after);
      const { taken, next_after } = page(events, 'event_id', after, limit);
      return (await onEvents?.(after, asked.events.length)) ?? json({ events: taken, next_after, coverage: coverage() });
    }
    asked.facts.push(after);
    const own = await onFacts?.(after, asked.facts.length);
    if (own) return own;
    const { taken, next_after } = page(facts, 'id', after, limit);
    const payload = { facts: taken, next_after, latest: hostLatest ?? last(facts, 'id'), container_latest: last(facts, 'id'), available: true };
    if (removedThrough !== undefined) payload.removed_through = removedThrough;
    return json(payload);
  };
  return { fetchImpl, asked, coverage };
}

async function withStore(work) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-873-'));
  const db = openEvidenceStore(join(dir, 'evidence.db'));
  const run = (source, options = {}) => exportSandboxEvidence({ db, viewerBase: 'http://viewer.local',
    fetchImpl: source.fetchImpl, containerId: CONTAINER, projectId: PROJECT, ...FAST, ...options });
  const stored = (kind, path) => db.db.prepare(
    `SELECT json_extract(payload_json, '${path}') AS id FROM runtime_events WHERE event_kind = ? ORDER BY stream_sequence`).all(kind).map((row) => row.id);
  try { return await work({ db, run, events: () => stored('exec_succeeded', '$.event_id'), facts: () => stored('activity_fact', '$.fact_id') }); }
  finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

const LIMIT = { timeout: 10_000 };
// What a reset or an unusable cursor tells the caller to do.
const RECOVER = /downloaded runtime\.db.*fresh sandbox starts clean/;

test('P1: an event page without its events is malformed, and never moves the cursor to the end', LIMIT, () => withStore(async ({ db, run, events }) => {
  const source = viewer({ events: range(50, event) });
  const broken = viewer({ events: range(50, event), onEvents: () => json({ next_after: null, coverage: source.coverage() }) });
  const status = await run(broken);
  assert.equal(status.complete, false);
  assert.equal(status.events.reason, 'events_malformed_page');
  assert.equal(status.events.cursor, 0);
  assert.equal(db.captureCheckpoint(CONTAINER, 'boot-1'), 0);

  const retry = await run(source);
  assert.equal(retry.complete, true, JSON.stringify(retry.incomplete_reasons));
  assert.deepEqual(events(), range(50, (id) => id), 'the events the broken page hid are read by the retry');
}));

test('P2: a source that never answers ends at its limit and keeps the other source\'s result', LIMIT, () => withStore(async ({ run, events }) => {
  const quietFacts = await run(viewer({ events: range(3, event), onFacts: HANG }), { requestTimeoutMs: 5000, sourceTimeoutMs: 500 });
  assert.equal(quietFacts.complete, false);
  assert.equal(quietFacts.sources.process_events.state, 'complete');
  assert.equal(quietFacts.sources.filesystem_facts.reason, 'facts_deadline_exceeded');
  assert.deepEqual(events(), [1, 2, 3]);

  const quietEvents = await run(viewer({ events: range(3, event), facts: range(3, (id) => fact(id)), onEvents: HANG }), { requestTimeoutMs: 5000, sourceTimeoutMs: 500 });
  assert.equal(quietEvents.sources.process_events.reason, 'events_deadline_exceeded');
  assert.equal(quietEvents.sources.filesystem_facts.state, 'complete');
}));

test('P2: a response whose body never arrives is cut off too', LIMIT, () => withStore(async ({ run }) => {
  const status = await run(viewer({ onFacts: () => ({ ok: true, status: 200, json: HANG }) }));
  assert.equal(status.facts.reason, 'facts_fetch_failed');
}));

test('P6: another container\'s newer fact does not make this one incomplete', LIMIT, () => withStore(async ({ run, facts }) => {
  const status = await run(viewer({ facts: range(3, (id) => fact(id)), hostLatest: 10 }));
  assert.equal(status.complete, true, JSON.stringify(status.incomplete_reasons));
  assert.equal(facts().length, 3);
}));

test('P7: a request that fails once and then succeeds leaves the export complete', LIMIT, () => withStore(async ({ db, run }) => {
  const status = await run(viewer({ events: range(3, event), facts: [fact(1)],
    onFacts: (_after, n) => (n === 1 ? json({}, 500) : null), onEvents: (_after, n) => (n === 1 ? json({}, 503) : null) }), { noProgressMs: 2000 });
  assert.deepEqual(status.incomplete_reasons, []);
  assert.equal(status.complete, true);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM runtime_events WHERE event_kind = 'collection_error'").get().n, 0);
}));

// What ends this one is the boundary, or the poll cap if that fails: never the clock, so no time
// limit is one a busy machine could reach.
test('P8: events that never stop growing end at the boundary seen at the start', { timeout: 300_000 }, () => withStore(async ({ run, events }) => {
  const rows = range(700, event);
  const source = viewer({ events: rows, onEvents: () => { rows.push(event(rows.length + 1)); return null; } });
  const status = await run(source, { maxPolls: 50, sourceTimeoutMs: 600_000, requestTimeoutMs: 60_000, noProgressMs: 60_000 });
  assert.equal(source.asked.events.length, 2, 'two pages reach event 700; nothing after it is chased');
  assert.equal(status.sources.process_events.state, 'complete');
  assert.deepEqual(status.sources.process_events.boundary, { basis: 'latest_at_start', id: 700 });
  assert.deepEqual(events().slice(0, 700), range(700, (id) => id));
}));

test('P9: facts are read once per export, so their page cap is the export\'s cap', LIMIT, () => withStore(async ({ run }) => {
  const source = viewer({ events: range(1200, event),
    onFacts: (after) => json({ facts: [fact(after + 1)], next_after: after + 1, latest: after + 2, container_latest: after + 2, available: true }) });
  const status = await run(source, { maxFactPages: 20 });
  assert.equal(source.asked.facts.length, 20);
  assert.equal(status.facts.reason, 'facts_page_cap_reached');
  assert.equal(status.complete, false);
}));

test('P11: no fact engine is unknown coverage, however the viewer shows it', LIMIT, () => withStore(async ({ run }) => {
  const empty = { facts: [], next_after: null, latest: 0 };
  for (const [label, source, reason] of [
    ['no facts table', viewer({ onFacts: () => json({ ...empty, container_latest: 0, available: false }) }), 'facts_source_missing'],
    ['a table made by the resolver, no engine', viewer({ files: false }), 'facts_source_missing'],
    ['an older viewer\'s empty page', viewer({ onFacts: () => json(empty) }), 'facts_end_unverified'],
  ]) {
    const status = await run(source);
    assert.equal(status.complete, false, label);
    assert.equal(status.sources.filesystem_facts.state, 'unknown', label);
    assert.equal(status.sources.filesystem_facts.reason, reason, label);
  }
}));

test('no events and no recorder stream is unknown; a recorder that attached and saw nothing is complete', LIMIT, () => withStore(async ({ run }) => {
  for (const [label, streams] of [['no stream', []], ['another container\'s stream', [{ ...stream({ files: true }), container_id: 'b'.repeat(64) }]]]) {
    const status = await run(viewer({ streams }));
    assert.equal(status.complete, false, label);
    assert.equal(status.sources.process_events.state, 'unknown', label);
    assert.equal(status.events.reason, 'events_source_missing', label);
  }
  const noList = await run(viewer({ onCoverage: () => json({ source_instance_id: 'boot-1', latest: 0 }) }));
  assert.equal(noList.events.reason, 'events_source_missing');

  const quiet = await run(viewer());
  assert.equal(quiet.complete, true, JSON.stringify(quiet.incomplete_reasons));
  assert.deepEqual(quiet.sources.process_events.boundary, { basis: 'latest_at_start', id: 0 });
}));

test('a recorder that attaches after the boundary was taken does not make it complete', LIMIT, () => withStore(async ({ run }) => {
  const status = await run(viewer({ onCoverage: () => json({ source_instance_id: 'boot-1', latest: 0, streams: [] }) }));
  assert.equal(status.events.reason, 'events_source_missing');
}));

test('events without a stream, from a collector older than streams, were still recorded', LIMIT, () => withStore(async ({ run }) => {
  const status = await run(viewer({ events: range(3, event), streams: [] }));
  assert.equal(status.events.complete, true);
  assert.equal(status.facts.complete, false);
}));

test('a viewer older than coverage is never complete: its first page is the newest events, not the first', LIMIT, () => withStore(async ({ run, events }) => {
  for (const rows of [[], [event(1)], range(700, event).slice(-500).reverse()]) {
    const status = await run(viewer({ onCoverage: () => json({}, 404),
      onEvents: () => json({ events: rows, next_before: rows.at(-1)?.event_id ?? null, containers: [], gaps: 0,
        coverage: 'Selected process events; completeness not certified' }),
      onFacts: () => json({ facts: [], next_after: null, latest: 0 }) }));
    assert.equal(status.complete, false);
    assert.equal(status.events.reason, 'events_source_unavailable');
    assert.equal(status.sources.process_events.state, 'unknown');
    assert.equal(status.facts.complete, false);
    assert.deepEqual(events(), [], 'storing the newest would move the cursor past the rest');
  }
}));

test('facts are complete only when a stream says the engine ran', LIMIT, () => withStore(async ({ run, facts }) => {
  for (const [label, streams] of [['no stream', []], ['a stream that does not say', [stream(undefined)]], ['a flag that is not true', [stream({ files: 'yes' })]]]) {
    const status = await run(viewer({ events: range(2, event), facts: range(3, (id) => fact(id)), streams }));
    assert.equal(status.complete, false, label);
    assert.equal(status.sources.filesystem_facts.state, 'unknown', label);
    assert.equal(status.facts.reason, 'facts_engine_unverified', label);
    assert.equal(facts().length, 3, 'what was read is kept');
  }
}));

test('a network or dns fact the store\'s filter would drop stops the page: nothing is skipped', LIMIT, async () => {
  const odd = [undefined, null, '', ' ', 0, -1, 1.5, '2', true, NaN, {}, [], 2 ** 53, 'x'.repeat(64), 'x'.repeat(65)];
  let dropped = 0;
  for (const kind of ['network', 'dns']) for (const field of ['id', 'fact_id']) for (const value of odd) {
    const row = { ...fact(2, kind), [field]: value };
    if (sandboxFactPage({ facts: [row] }).facts.length === 1) continue;
    dropped += 1;
    await withStore(async ({ run, facts }) => {
      const status = await run(viewer({ onFacts: () => json({ facts: [fact(1), row, fact(3)], next_after: null, latest: 3, container_latest: 3, available: true }) }), { noProgressMs: 5 });
      const label = `${kind} ${field}=${String(value).slice(0, 12)}`;
      assert.equal(status.complete, false, label);
      assert.equal(status.facts.reason, 'facts_malformed_page', label);
      assert.equal(status.facts.cursor, 0, label);
      assert.deepEqual(facts(), [], label);
    });
  }
  assert.ok(dropped >= 30, `only ${dropped} rows were of the kind this test is about`);
  const full = range(1000, (id) => fact(id, id % 2 ? 'dns' : 'network'));
  assert.equal(sandboxFactPage({ facts: full }).facts.length, 1000, 'the largest page an export asks for fits the filter');
});

test('every event and fact identity matches the source across many pages, including the last of each', LIMIT, () => withStore(async ({ db, run, events, facts }) => {
  const kinds = ['file', 'network', 'dns', 'summary', 'something_new'];
  const allFacts = range(2500, (id) => fact(id, kinds[id % kinds.length]));
  const source = viewer({ events: range(5600, event), facts: allFacts });
  const status = await run(source, { sourceTimeoutMs: 30_000 });
  assert.equal(status.complete, true, JSON.stringify(status.incomplete_reasons));
  assert.equal(status.coverage_version, 3);
  assert.deepEqual(events(), range(5600, (id) => id));
  assert.deepEqual(facts(), allFacts.filter((row) => ['network', 'dns'].includes(row.kind)).map((row) => row.fact_id));
  const { process_events: process, filesystem_facts: files } = status.sources;
  assert.deepEqual(process.progress, { start_cursor: 0, cursor: 5600, pages: 12, read: 5600 });
  assert.equal(process.source_id, 'boot-1');
  assert.deepEqual(files.progress, { start_cursor: 0, cursor: 2500, pages: 3, read: 2500, stored: 1000, already_stored: 0 });
  assert.deepEqual(files.read_by_kind, { file: 500, network: 500, dns: 500, summary: 500, unknown: 500 });
  assert.equal(files.stored_in.file, 'runtime_db');
  assert.equal(files.stored_in.dns, 'evidence_db');

  const again = await run(source);
  assert.equal(again.sources.process_events.progress.start_cursor, 5600, 'both sources resume');
  assert.deepEqual(again.sources.filesystem_facts.progress, { start_cursor: 2500, cursor: 2500, pages: 1, read: 0, stored: 0, already_stored: 0 });
  assert.equal(events().length + facts().length, 6600);
  assert.equal(db.captureCheckpoint(CONTAINER, 'boot-1'), 5600);
}));

test('a fact replaced under a new id while it is being paged is still read', LIMIT, () => withStore(async ({ run, facts }) => {
  const rows = range(1500, (id) => fact(id));
  const source = viewer({ facts: rows, onFacts: (_after, n) => {
    if (n === 2) { const [grown] = rows.splice(1200, 1); rows.push({ ...grown, id: 1501 }); }
    return null;
  } });
  const status = await run(source);
  assert.equal(status.complete, true);
  assert.equal(new Set(facts()).size, 1500);
  assert.equal(facts().at(-1), 'dns-1201');
}));

test('facts that change without end stop at the deadline', LIMIT, () => withStore(async ({ run }) => {
  const status = await run(viewer({ onFacts: async (after) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return json({ facts: [fact(after + 1, 'dns', { fact_id: 'same' })], next_after: after + 1, latest: after + 2, container_latest: after + 2, available: true });
  } }), { sourceTimeoutMs: 100 });
  assert.equal(status.facts.reason, 'facts_deadline_exceeded');
  assert.equal(status.sources.filesystem_facts.state, 'incomplete');
  assert.ok(status.facts.cursor > 0);
}));

test('a malformed fact page or row stores nothing and does not move the cursor', LIMIT, async () => {
  const good = { facts: [fact(1), fact(2)], next_after: null, latest: 2, container_latest: 2, available: true };
  for (const [label, body] of Object.entries({
    'not an object': 'text',
    'no facts list': { ...good, facts: undefined },
    'no next_after': { ...good, next_after: undefined },
    'zero next_after': { ...good, next_after: 0 },
    'text next_after': { ...good, next_after: '2' },
    'next_after past the last row': { ...good, next_after: 9 },
    'no latest': { ...good, latest: undefined },
    'text container_latest': { ...good, container_latest: '2' },
    'row is null': { ...good, facts: [fact(1), null] },
    'row without an id': { ...good, facts: [fact(1), { ...fact(2), id: undefined }] },
    'row id is text': { ...good, facts: [fact(1), { ...fact(2), id: '2' }] },
    'fact_id is a number': { ...good, facts: [fact(1), { ...fact(2), fact_id: 12345 }] },
    'row without a kind': { ...good, facts: [fact(1), { ...fact(2), kind: undefined }] },
    'rows out of order': { ...good, facts: [fact(2), fact(1)] },
    'another container\'s row': { ...good, facts: [fact(1), fact(2, 'dns', { container_id: 'b'.repeat(64) })] },
    'more rows than asked for': { ...good, facts: range(1001, (id) => fact(id)), next_after: 1001, latest: 1001 },
  })) {
    await withStore(async ({ run, facts }) => {
      const status = await run(viewer({ onFacts: () => json(body) }));
      assert.equal(status.facts.reason, 'facts_malformed_page', label);
      assert.equal(status.facts.cursor, 0, label);
      assert.deepEqual(facts(), [], label);
    });
  }
});

test('a malformed event page or row stores nothing and does not move the cursor', LIMIT, async () => {
  const coverage = viewer({ events: range(50, event) }).coverage();
  const good = { events: [event(1), event(2)], next_after: null, coverage };
  for (const [label, body] of Object.entries({
    'no next_after': { ...good, next_after: undefined },
    'zero next_after': { ...good, next_after: 0 },
    'empty text next_after': { ...good, next_after: '' },
    'false next_after': { ...good, next_after: false },
    'next_after past the last row': { ...good, next_after: 40 },
    'row is not an event': { ...good, events: [{ bad: true }] },
    'row is null': { ...good, events: [event(1), null] },
    'row without a kind': { ...good, events: [event(1), event(2, { kind: undefined })] },
    'rows out of order': { ...good, events: [event(2), event(1)] },
    'another container\'s row': { ...good, events: [event(1), event(2, { container_id: 'b'.repeat(64) })] },
    'text latest': { ...good, coverage: { ...coverage, latest: '50' } },
    'more rows than asked for': { ...good, events: range(501, event), next_after: 501 },
  })) {
    await withStore(async ({ db, run, events }) => {
      const status = await run(viewer({ events: range(50, event), onEvents: () => json(body) }));
      assert.equal(status.events.reason, 'events_malformed_page', label);
      assert.equal(status.events.cursor, 0, label);
      assert.equal(db.captureCheckpoint(CONTAINER, 'boot-1'), 0, label);
      assert.deepEqual(events(), [], label);
    });
  }
});

test('the same page three times is a stall; a repeat that then moves on is not', LIMIT, () => withStore(async ({ run, events }) => {
  const slow = { noProgressMs: 5000 };
  const stuckFacts = viewer({ facts: range(3, (id) => fact(id)), onFacts: () =>
    json({ facts: [fact(1)], next_after: 1, latest: 3, container_latest: 3, available: true }) });
  const factStatus = await run(stuckFacts, slow);
  assert.equal(factStatus.facts.reason, 'facts_cursor_stalled');
  assert.equal(stuckFacts.asked.facts.length, 4, 'one page that moved, then the same page three times');

  const firstPage = () => json({ events: [event(1)], next_after: 1, coverage: viewer({ events: range(3, event) }).coverage() });
  const stuckEvents = viewer({ events: range(3, event), onEvents: firstPage });
  assert.equal((await run(stuckEvents, slow)).events.reason, 'events_cursor_behind_latest');
  assert.equal(stuckEvents.asked.events.length, 4);

  const recovers = await run(viewer({ events: range(3, event), onEvents: (_after, n) => (n <= 2 ? firstPage() : null) }), slow);
  assert.equal(recovers.events.complete, true);
  assert.deepEqual(events(), [1, 2, 3]);
}));

test('a repeated last page does not carry the event cursor past rows never read', LIMIT, () => withStore(async ({ run }) => {
  const coverage = viewer({ events: range(50, event) }).coverage();
  const status = await run(viewer({ events: range(50, event), onEvents: (_after, n) =>
    json({ events: [event(1)], next_after: n === 1 ? 1 : null, coverage }) }));
  assert.equal(status.events.complete, false);
  assert.equal(status.events.cursor, 1);
}));

test('fact pages below or past the container\'s own end are not complete', LIMIT, () => withStore(async ({ run }) => {
  // A collector id each, so no case starts from another's saved cursor.
  const short = await run(viewer({ onFacts: (after) => json({ facts: after ? [] : [fact(1)], next_after: null, latest: 5, container_latest: 5, available: true }) }));
  assert.equal(short.facts.reason, 'facts_cursor_behind_latest');
  const replaced = await run(viewer({ sourceId: 'boot-2', onFacts: (after) => json(after
    ? { facts: [], next_after: null, latest: 1, container_latest: 1, available: true }
    : { facts: [fact(7)], next_after: 7, latest: 9, container_latest: 9, available: true }) }));
  assert.equal(replaced.facts.reason, 'facts_source_reset');
  const older = (latest) => run(viewer({ sourceId: `boot-old-${latest}`, onFacts: () => json({ facts: [fact(1), fact(2)], next_after: null, latest }) }));
  assert.equal((await older(2)).facts.complete, true, 'the host\'s last fact is this container\'s');
  assert.equal((await older(3)).facts.reason, 'facts_end_unverified');
}));

test('without coverage no event page is read: its end could not be known', LIMIT, () => withStore(async ({ run }) => {
  const source = viewer({ events: range(3, event), onCoverage: () => json({}, 404) });
  const status = await run(source);
  assert.equal(status.sources.process_events.state, 'unknown');
  assert.equal(status.events.reason, 'events_source_unavailable');
  assert.deepEqual(source.asked.events, []);
}));

test('a saved event cursor past the source\'s end means a replaced database', LIMIT, () => withStore(async ({ db, run }) => {
  db.saveCaptureProgress({ containerId: CONTAINER, projectId: PROJECT, sourceId: 'boot-1', cursor: 90, coverage: { streams: [] } });
  const status = await run(viewer({ events: range(5, event) }));
  assert.equal(status.events.reason, 'events_source_reset');
  assert.match(status.sources.process_events.detail, RECOVER);
  assert.equal(status.complete, false);
}));

test('events are complete only once their last checkpoint is saved', LIMIT, () => withStore(async ({ db, run, events }) => {
  const save = db.saveCaptureProgress;
  db.saveCaptureProgress = () => { throw new Error('disk full'); };
  const failed = await run(viewer({ events: range(3, event) }));
  assert.equal(failed.events.reason, 'events_checkpoint_failed');
  assert.equal(failed.events.cursor, 0, 'reports the cursor that was saved');

  let failures = 2;
  db.saveCaptureProgress = (row) => { if (failures-- > 0) throw new Error('database is locked'); return save(row); };
  const recovered = await run(viewer({ events: range(3, event) }), { noProgressMs: 2000 });
  assert.equal(recovered.events.complete, true);
  assert.equal(db.captureCheckpoint(CONTAINER, 'boot-1'), 3);
  assert.deepEqual(events(), [1, 2, 3]);
}));

test('drops the recorder reported are shown, and are not a download gap', LIMIT, () => withStore(async ({ run }) => {
  const status = await run(viewer({ events: range(2, event), gaps: 4 }));
  assert.equal(status.sources.process_events.recorder_gaps, 4);
  assert.equal(status.sources.process_events.complete, true);
}));

// Retries: what a second export does after the first one stopped part-way.

/** Like withStore, but the database can be closed and opened again between exports. */
async function withReopen(work) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-873-'));
  let db = openEvidenceStore(join(dir, 'evidence.db'));
  const reopen = () => { db.close(); db = openEvidenceStore(join(dir, 'evidence.db')); };
  const run = (source, options = {}) => exportSandboxEvidence({ db, viewerBase: 'http://viewer.local',
    fetchImpl: source.fetchImpl, containerId: CONTAINER, projectId: PROJECT, ...FAST, ...options });
  const all = (sql) => db.db.prepare(sql).all().map((row) => ({ ...row }));
  const column = (kind, path) => all(`SELECT json_extract(payload_json, '${path}') AS id FROM runtime_events WHERE event_kind = '${kind}' ORDER BY stream_sequence`).map((row) => row.id);
  try {
    return await work({ get db() { return db; }, run, reopen, all, events: () => column('exec_succeeded', '$.event_id'),
      facts: () => column('activity_fact', '$.fact_id'), checkpoints: () => all('SELECT source_id, cursor FROM runtime_capture_checkpoints ORDER BY source_id') });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

const mixed = (count) => range(count, (id) => fact(id, ['dns', 'network', 'file'][id % 3]));
const keptIds = (rows) => rows.filter((row) => row.kind !== 'file').map((row) => row.fact_id);
// For tests of what gets stored that read many pages: no time limit a busy machine could reach.
const UNHURRIED = { sourceTimeoutMs: 600_000, requestTimeoutMs: 60_000 };
const SLOW_OK = { timeout: 120_000 };
const failPast = (at) => (after) => (after >= at ? json({}, 500) : null);

test('interrupted facts resume at the saved cursor after the database is reopened', LIMIT, () => withReopen(async (t) => {
  const rows = mixed(2500);
  const first = await t.run(viewer({ facts: rows, onFacts: failPast(1000) }));
  assert.equal(first.facts.reason, 'facts_fetch_failed');
  t.reopen();
  const source = viewer({ facts: rows });
  const retry = await t.run(source);
  assert.equal(retry.complete, true, JSON.stringify(retry.incomplete_reasons));
  assert.equal(source.asked.facts[0], 999, 'one row early, to see the fact at the cursor');
  assert.deepEqual(retry.sources.filesystem_facts.progress, { start_cursor: 1000, cursor: 2500, pages: 2, read: 1500, stored: 1000, already_stored: 0 });
  assert.deepEqual(t.facts(), keptIds(rows), 'every kept identity once, none skipped');
  const again = viewer({ facts: rows });
  assert.equal((await t.run(again)).complete, true);
  assert.deepEqual(again.asked.facts, [2499]);
}));

test('a last page of only file facts still moves the saved cursor', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: range(3, (id) => fact(id, 'file')) }));
  assert.deepEqual(t.checkpoints().filter((row) => row.source_id.startsWith('facts:')), [{ source_id: 'facts:boot-1', cursor: 3 }]);
}));

test('interrupted events resume at the saved cursor after the database is reopened', SLOW_OK, () => withReopen(async (t) => {
  const rows = range(1200, event);
  const first = await t.run(viewer({ events: rows, onEvents: failPast(500) }), UNHURRIED);
  assert.equal(first.events.complete, false);
  t.reopen();
  const source = viewer({ events: rows });
  assert.equal((await t.run(source, UNHURRIED)).complete, true);
  assert.equal(source.asked.events[0], 500);
  assert.deepEqual(t.events(), range(1200, (id) => id));
}));

test('a fact page and its cursor are saved together or not at all', LIMIT, () => withReopen(async (t) => {
  t.db.db.exec("CREATE TRIGGER no_cursor BEFORE INSERT ON runtime_capture_checkpoints WHEN NEW.source_id LIKE 'facts:%' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const failed = await t.run(viewer({ facts: mixed(30) }));
  assert.equal(failed.facts.reason, 'facts_store_failed');
  assert.equal(failed.facts.cursor, 0);
  assert.deepEqual(t.facts(), []);
  t.db.db.exec('DROP TRIGGER no_cursor');
  t.reopen();
  assert.equal((await t.run(viewer({ facts: mixed(30) }))).complete, true);
  assert.deepEqual(t.facts(), keptIds(mixed(30)));
}));

test('events stored before their cursor could be saved are not stored again', LIMIT, () => withReopen(async (t) => {
  t.db.db.exec("CREATE TRIGGER no_cursor BEFORE INSERT ON runtime_capture_checkpoints WHEN NEW.source_id = 'boot-1' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const failed = await t.run(viewer({ events: range(20, event) }));
  assert.equal(failed.events.reason, 'events_checkpoint_failed');
  assert.equal(t.events().length, 20);
  t.db.db.exec('DROP TRIGGER no_cursor');
  t.reopen();
  assert.equal((await t.run(viewer({ events: range(20, event) }))).complete, true);
  assert.deepEqual(t.events(), range(20, (id) => id));
}));

test('a row id that now holds another fact means a replaced database: nothing of the page is kept', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: range(3, (id) => fact(id)) }));
  const other = [fact(2, 'dns', { fact_id: 'other-2' }), fact(4)];
  const status = await t.run(viewer({ facts: other, sourceId: 'boot-2' }));
  assert.equal(status.facts.reason, 'facts_source_reset');
  assert.match(status.sources.filesystem_facts.detail, RECOVER);
  assert.equal(status.complete, false);
  assert.deepEqual(t.facts(), ['dns-1', 'dns-2', 'dns-3']);
  assert.deepEqual(t.checkpoints().filter((row) => row.source_id === 'facts:boot-2'), []);
}));

test('a restarted collector reads facts again from the start and stores none twice', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: range(3, (id) => fact(id)) }));
  const status = await t.run(viewer({ facts: range(4, (id) => fact(id)), sourceId: 'boot-2' }));
  assert.equal(status.complete, true, JSON.stringify(status.incomplete_reasons));
  assert.equal(status.sources.filesystem_facts.progress.already_stored, 3);
  assert.deepEqual(t.facts(), ['dns-1', 'dns-2', 'dns-3', 'dns-4']);
}));

const BROKEN = [['a cursor that is not a number', "'abc'", "'{}'"], ['a cursor that is not whole', '1.5', "'{}'"],

  // Text that is not JSON cannot be stored: the schema checks it.
  ['a null body', '1', "'null'"], ['a list body', '1', "'[1]'"]];
for (const [what, cursor, body] of BROKEN) {
  test(`${what} is reported as a corrupt checkpoint, and neither used nor repaired`, LIMIT, () => withReopen(async (t) => {
    for (const [sourceId, name, other] of [['boot-1', 'events', 'facts'], ['facts:boot-1', 'facts', 'events']]) {
      t.db.db.exec('DELETE FROM runtime_capture_checkpoints');
      t.db.recordActivityFacts({ containerId: CONTAINER, projectId: PROJECT, facts: [] });
      t.db.recordCaptureEvent({ containerId: CONTAINER, projectId: PROJECT, raw: { kind: 'x', event_id: 0, source_instance_id: 'seed', source_connection_id: 'seed' } });
      t.db.db.exec(`INSERT INTO runtime_capture_checkpoints VALUES('${CONTAINER}', '${sourceId}', ${cursor}, ${body})`);
      const before = t.all('SELECT * FROM runtime_capture_checkpoints');
      const source = viewer({ events: range(3, event), facts: range(3, (id) => fact(id)) });
      const status = await t.run(source);
      assert.equal(status[name].reason, `${name}_checkpoint_corrupt`);
      assert.match(status.sources[name === 'events' ? 'process_events' : 'filesystem_facts'].detail, RECOVER);
      assert.equal(status[other].complete, true, status[other].reason);
      assert.deepEqual(source.asked[name], [], 'nothing is read from a guessed cursor');
      assert.deepEqual(t.all(`SELECT * FROM runtime_capture_checkpoints WHERE source_id = '${sourceId}'`), before);
      assert.doesNotThrow(() => { t.db.dataVersion(); t.db.captureHealth(PROJECT, { since: 0, until: 1 }); });
    }
  }));
}

const NO_FACT_ID = [['no fact_id', '{}'], ['a fact_id that is not a string', '{"fact_id":123}'], ['an empty fact_id', '{"fact_id":""}']];
for (const [what, body] of NO_FACT_ID) {
  test(`a saved fact cursor with ${what} is corrupt; an event checkpoint with it is not`, LIMIT, () => withReopen(async (t) => {
    await t.run(viewer({ events: range(3, event), facts: range(3, (id) => fact(id)) }));
    t.db.db.prepare('UPDATE runtime_capture_checkpoints SET body_json=?').run(body);
    const before = t.all("SELECT * FROM runtime_capture_checkpoints WHERE source_id LIKE 'facts:%'");
    const source = viewer({ events: range(3, event), facts: range(3, (id) => fact(id)) });
    const status = await t.run(source);
    assert.equal(status.facts.reason, 'facts_checkpoint_corrupt');
    assert.deepEqual(source.asked.facts, [], 'nothing is read past an unchecked cursor');
    assert.deepEqual(t.all("SELECT * FROM runtime_capture_checkpoints WHERE source_id LIKE 'facts:%'"), before);
    assert.equal(status.sources.process_events.state, 'complete');
    assert.equal(t.db.readCheckpoint(CONTAINER, 'boot-1').corrupt, false);
  }));
}

test('a fact cursor of 0 needs no fact_id', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: range(3, (id) => fact(id)) }));
  t.db.db.exec("UPDATE runtime_capture_checkpoints SET cursor=0, body_json='{}' WHERE source_id='facts:boot-1'");
  assert.equal(t.db.readCheckpoint(CONTAINER, 'facts:boot-1').corrupt, false);
  assert.equal((await t.run(viewer({ facts: range(3, (id) => fact(id)) }))).complete, true);
}));

test('every saved fact cursor has the fact_id at it', LIMIT, () => withReopen(async (t) => {
  // File facts are read but not stored, so the last row of a page is often one.
  const rows = [fact(1), fact(2, 'file'), fact(3, 'file')];
  await t.run(viewer({ facts: rows }), { pageLimit: 1 });
  assert.deepEqual(t.db.readCheckpoint(CONTAINER, 'facts:boot-1'), { cursor: 3, factId: rows[2].fact_id, corrupt: false });
}));

test('each export stores its own problems', LIMIT, () => withReopen(async (t) => {
  for (let n = 0; n < 2; n += 1) await t.run(viewer({ onFacts: () => json({}, 500) }));
  const rows = t.all("SELECT stream_id FROM runtime_events WHERE event_kind = 'collection_error'");
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].stream_id, rows[1].stream_id);
}));

test('a saved fact cursor does not change recording health', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ events: range(3, event) }));
  const health = () => t.db.captureHealth(PROJECT, { since: 1, until: 2, now: 1000 });
  const before = health();
  t.db.db.exec(`INSERT OR REPLACE INTO runtime_capture_checkpoints VALUES('${CONTAINER}', 'facts:boot-1', 7, '{"checked_at_ms":9999999999999,"source_instance_id":"facts"}')`);
  assert.deepEqual(health(), before);
}));

test('a resumed export attributes marked processes as a one-shot export does', SLOW_OK, async () => {
  const marked = range(1200, (id) => event(id, id % 100 === 0 ? { markers: { RAYTRACE_CALL_ID: `toolu_${id <= 600 ? 'a' : 'b'}` } } : {}));
  const attributions = (interrupt) => withReopen(async (t) => {
    const now = new Date().toISOString();
    for (const callId of ['toolu_a', 'toolu_b']) t.db.recordExchange({ session_id: PROJECT, trace_id: callId, span_id: callId, timestamp: now, completed_at: now,
      provider: 'claude-code', route: '/claude-code/v1/messages', method: 'POST', request: { payload: { input: [] } },
      response: { status: 200, payload: { output: [{ type: 'function_call', call_id: callId, name: 'Bash', arguments: '{}' }] } } });
    if (interrupt) { await t.run(viewer({ events: marked, onEvents: failPast(500) }), UNHURRIED); t.reopen(); }
    assert.equal((await t.run(viewer({ events: marked }), UNHURRIED)).events.complete, true);
    return t.all(`SELECT e.stream_sequence AS seq, a.method, a.confidence, c.external_call_id AS call FROM runtime_attributions a
      JOIN runtime_events e ON e.id = a.event_id JOIN agent_tool_calls c ON c.id = a.tool_call_id ORDER BY seq`);
  });
  const once = await attributions(false);
  assert.equal(once.length, 12);
  assert.deepEqual(await attributions(true), once);
});

test('a container emptied after its facts were saved is unknown coverage, not a replaced database', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: range(3, (id) => fact(id)) }));
  for (const hostLatest of [3, 9]) { // ids are never reused, so the host's last one does not fall
    const status = await t.run(viewer({ hostLatest }));
    assert.equal(status.sources.filesystem_facts.state, 'unknown');
    assert.equal(status.facts.reason, 'facts_removed_by_retention');
    assert.equal(status.complete, false);
    assert.equal(status.facts.cursor, 3);
  }
  const replaced = await t.run(viewer({ hostLatest: 2 }));
  assert.equal(replaced.facts.reason, 'facts_source_reset');
  assert.match(replaced.sources.filesystem_facts.detail, RECOVER);
  assert.deepEqual(t.checkpoints().filter((row) => row.source_id === 'facts:boot-1'), [{ source_id: 'facts:boot-1', cursor: 3 }]);
}));

test('a replaced database is seen through fact rows that evidence.db does not keep', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: [fact(1, 'network'), fact(2, 'network')] }));
  const other = [fact(1, 'file', { fact_id: 'other-1' }), fact(2, 'file', { fact_id: 'other-2' }), fact(3, 'network', { fact_id: 'other-3' })];
  const status = await t.run(viewer({ facts: other, sourceId: 'boot-2' }));
  assert.equal(status.facts.reason, 'facts_source_reset');
  assert.deepEqual(t.facts(), ['network-1', 'network-2']);
}));

// The collector keeps its id in memory and writes it into whatever database it has open.
for (const kind of ['dns', 'file']) {
  test(`a database replaced under the same collector id is seen at the saved cursor, a ${kind} fact`, LIMIT, () => withReopen(async (t) => {
    await t.run(viewer({ facts: range(2, (id) => fact(id, kind)) }));
    const before = t.checkpoints();
    const status = await t.run(viewer({ facts: range(3, (id) => fact(id, 'dns', { fact_id: `other-${id}` })) }));
    assert.equal(status.facts.reason, 'facts_source_reset');
    assert.match(status.sources.filesystem_facts.detail, RECOVER);
    assert.ok(!t.facts().some((id) => id.startsWith('other-')), 'nothing of the new database is kept');
    assert.deepEqual(t.checkpoints(), before);
  }));
}

test('a fact that moved off the saved cursor is not a replaced database', LIMIT, () => withReopen(async (t) => {
  await t.run(viewer({ facts: range(3, (id) => fact(id)) }));
  const grown = [fact(1), fact(2), fact(4, 'dns', { fact_id: 'dns-3' })];
  const status = await t.run(viewer({ facts: grown }));
  assert.equal(status.complete, true, JSON.stringify(status.incomplete_reasons));
  assert.equal(status.facts.cursor, 4);
  assert.equal((await t.run(viewer({ facts: grown }), { pageLimit: 1 })).complete, true, 'nothing new after the cursor');
}));

test('a slower export does not leave its fact beside a later cursor', LIMIT, () => withReopen(async (t) => {
  const save = (cursor) => t.db.recordActivityFactsPage({ containerId: CONTAINER, projectId: PROJECT, sourceId: 'boot-1', cursor, facts: [], rows: [fact(cursor)] });
  save(5);
  save(3);
  assert.deepEqual(t.db.readCheckpoint(CONTAINER, 'facts:boot-1'), { cursor: 5, factId: 'dns-5', corrupt: false });
}));

test('partial retention removing unread facts between exports reports unknown', LIMIT, () => withReopen(async (t) => {
  const initial = Array.from({ length: 5 }, (_, i) => fact(i + 1));
  const afterSweep = Array.from({ length: 5 }, (_, i) => fact(i + 16));
  const first = await t.run(viewer({ facts: initial }), { pageLimit: 5 });
  assert.equal(first.complete, true);
  assert.equal(first.facts.cursor, 5);

  // Retention removed facts 1..15 (6..15 were never read), leaving 16..20.
  const second = await t.run(viewer({ facts: afterSweep, removedThrough: 15 }), { pageLimit: 5 });
  assert.equal(second.complete, false);
  assert.equal(second.sources.filesystem_facts.state, 'unknown');
  assert.equal(second.facts.reason, 'facts_removed_by_retention');
  assert.equal(second.facts.cursor, 20);
}));

test('first export reports unknown when retention removed facts before it ran', LIMIT, () => withReopen(async (t) => {
  const remaining = [fact(11), fact(12)];
  const status = await t.run(viewer({ facts: remaining, removedThrough: 10 }));
  assert.equal(status.complete, false);
  assert.equal(status.sources.filesystem_facts.state, 'unknown');
  assert.equal(status.facts.reason, 'facts_removed_by_retention');
}));

test('retention removing only already-exported facts stays complete', LIMIT, () => withReopen(async (t) => {
  const initial = Array.from({ length: 15 }, (_, i) => fact(i + 1));
  assert.equal((await t.run(viewer({ facts: initial }), { pageLimit: 20 })).complete, true);

  const nextFacts = [fact(16)];
  const second = await t.run(viewer({ facts: nextFacts, removedThrough: 15 }), { pageLimit: 20 });
  assert.equal(second.complete, true);
  assert.equal(second.sources.filesystem_facts.state, 'complete');
  assert.equal(second.facts.reason, null);
}));

test('a retry after reopen still reports unknown when unread facts were removed', LIMIT, () => withReopen(async (t) => {
  const remaining = [fact(11), fact(12)];
  const first = await t.run(viewer({ facts: remaining, removedThrough: 10 }));
  assert.equal(first.complete, false);
  assert.equal(first.sources.filesystem_facts.state, 'unknown');
  assert.equal(first.facts.reason, 'facts_removed_by_retention');
  assert.equal(first.facts.cursor, 12);

  t.reopen();
  const retry = await t.run(viewer({ facts: remaining, removedThrough: 10 }));
  assert.equal(retry.complete, false);
  assert.equal(retry.sources.filesystem_facts.state, 'unknown');
  assert.equal(retry.facts.reason, 'facts_removed_by_retention');
  assert.equal(retry.facts.cursor, 12);
}));

test('an empty container whose removed facts were already exported stays complete', LIMIT, () => withReopen(async (t) => {
  const first = await t.run(viewer({ facts: [fact(1)] }));
  assert.equal(first.complete, true);
  assert.equal(first.facts.cursor, 1);

  const second = await t.run(viewer({ facts: [], hostLatest: 1, removedThrough: 1 }));
  assert.equal(second.complete, true);
  assert.equal(second.sources.filesystem_facts.state, 'complete');
  assert.equal(second.facts.reason, null);
}));

test('an empty container with removed_through below the cursor reports unknown', LIMIT, () => withReopen(async (t) => {
  const first = await t.run(viewer({ facts: [fact(5)] }));
  assert.equal(first.complete, true);
  assert.equal(first.facts.cursor, 5);

  // viewer.py returns removed_through: 0 when nothing was recorded in facts_retention
  // (e.g., rows removed by an older engine before the watermark table existed).
  const second = await t.run(viewer({ facts: [], hostLatest: 10, removedThrough: 0 }));
  assert.equal(second.complete, false);
  assert.equal(second.sources.filesystem_facts.state, 'unknown');
  assert.equal(second.facts.reason, 'facts_removed_by_retention');
}));

test('cleanup between pages of already-committed rows stays complete', LIMIT, () => withReopen(async (t) => {
  let pageCalls = 0;
  const status = await t.run(viewer({
    facts: [fact(1), fact(2)],
    onFacts: (after) => {
      pageCalls += 1;
      if (pageCalls === 1) {
        assert.equal(after, 0);
        return json({ facts: [fact(1)], next_after: 1, latest: 2, container_latest: 2, removed_through: 0, available: true });
      }
      assert.equal(after, 1);
      return json({ facts: [fact(2)], next_after: null, latest: 2, container_latest: 2, removed_through: 1, available: true });
    },
  }), { pageLimit: 1 });
  assert.equal(status.complete, true);
  assert.equal(status.sources.filesystem_facts.state, 'complete');
  assert.equal(status.facts.reason, null);
  assert.equal(status.facts.cursor, 2);
}));
