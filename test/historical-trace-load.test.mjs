import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('RT-BUG-015: Dashboard resolves historical traces beyond the newest 100 on demand', async () => {
  const { fetchTraceById, resolveSelectedTrace, traceLoadStatus } = await import('../dashboard/app/trace-lookup.ts');

  const recentTraces = Array.from({ length: 100 }, (_, index) => ({
    id: `turn-recent-${index}`,
    title: `Recent prompt ${index}`,
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    startedAt: '2026-12-08T00:00:00Z',
    events: [],
    evidence: [],
  }));
  const olderTrace = {
    id: 'turn-older-105',
    title: 'Older persisted prompt 105',
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    startedAt: '2026-12-01T00:00:00Z',
    events: [],
    evidence: [],
  };

  assert.equal(
    traceLoadStatus({ loaded: true, selectedId: olderTrace.id, trace: undefined, fetching: true, fetchedTraceId: null }),
    'loading',
  );

  const requested = [];
  const loaded = await fetchTraceById(olderTrace.id, async (path) => {
    requested.push(path);
    return new Response(JSON.stringify({ traces: [olderTrace] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  assert.deepEqual(requested, ['/raytace/traces?trace=turn-older-105']);
  assert.equal(loaded?.id, olderTrace.id);

  const resolved = resolveSelectedTrace(recentTraces, { id: olderTrace.id, trace: loaded }, olderTrace.id);
  assert.equal(resolved?.id, olderTrace.id);
  assert.equal(
    traceLoadStatus({ loaded: true, selectedId: olderTrace.id, trace: resolved, fetching: false, fetchedTraceId: olderTrace.id }),
    'ready',
  );

  // Unknown trace after targeted fetch settles reports missing, not premature empty state.
  const absent = await fetchTraceById('turn-missing', async () => new Response(JSON.stringify({ traces: [] }), { status: 404 }));
  assert.equal(absent, null);
  assert.equal(
    traceLoadStatus({ loaded: true, selectedId: 'turn-missing', trace: undefined, fetching: false, fetchedTraceId: 'turn-missing' }),
    'missing',
  );

  // Ensure Dashboard is wired to trace-lookup rather than scanning only history traces.
  const dashboardSource = readFileSync(new URL('../dashboard/app/dashboard.tsx', import.meta.url), 'utf8');
  assert.match(dashboardSource, /fetchTraceById/);
  assert.match(dashboardSource, /resolveSelectedTrace/);
});
