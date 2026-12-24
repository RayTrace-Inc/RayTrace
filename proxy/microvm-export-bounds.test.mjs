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
function viewer({ events = [], facts = [], onEvents, onFacts, onCoverage, files = true, gaps = 0, hostLatest, streams } = {}) {
  const asked = { events: [], facts: [], coverage: 0 };
  const last = (rows, key) => rows.at(-1)?.[key] ?? 0;
  const coverage = () => ({ source_instance_id: 'boot-1', latest: last(events, 'event_id'), gaps,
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
    return json({ facts: taken, next_after, latest: hostLatest ?? last(facts, 'id'), container_latest: last(facts, 'id'), available: true });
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
  assert.equal(again.sources.process_events.progress.start_cursor, 5600, 'events resume; facts are read again');
  assert.equal(again.sources.filesystem_facts.progress.already_stored, 1000);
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
  const short = await run(viewer({ onFacts: (after) => json({ facts: after ? [] : [fact(1)], next_after: null, latest: 5, container_latest: 5, available: true }) }));
  assert.equal(short.facts.reason, 'facts_cursor_behind_latest');
  const replaced = await run(viewer({ onFacts: (after) => json(after
    ? { facts: [], next_after: null, latest: 1, container_latest: 1, available: true }
    : { facts: [fact(7)], next_after: 7, latest: 9, container_latest: 9, available: true }) }));
  assert.equal(replaced.facts.reason, 'facts_source_reset');
  const older = (latest) => run(viewer({ onFacts: () => json({ facts: [fact(1), fact(2)], next_after: null, latest }) }));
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
