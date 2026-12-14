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

test('RT-BUG-072: GET /raytace/recap/<id> resolves completed runs older than the 100-turn history window', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { once } = await import('node:events');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { ensureToken } = await import('../proxy/local-token.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'rt-recap-history-'));
  const freePort = () => new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
  let child;
  try {
    const db = openEvidenceStore(join(dir, 'evidence.db'));
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    const recordToolTurn = (index, withCall = true) => {
      const ts = new Date(baseMs + index * 10_000).toISOString();
      const end = new Date(baseMs + index * 10_000 + 500).toISOString();
      db.recordExchange({
        event_type: 'model.exchange',
        session_id: `sess-${index}`,
        session_started_at: ts,
        span_id: `span-${index}`,
        timestamp: ts,
        completed_at: end,
        provider: 'anthropic',
        route: '/v1/messages',
        request: { payload: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: `task ${index}` }] } },
        response: {
          status: 200,
          payload: withCall
            ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `call_${index}`, name: 'Bash', input: { command: 'echo ok' } }] }
            : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done without tools' }] },
        },
      });
      return db.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get(`span-${index}`).turn_id;
    };

    const oldTurnId = recordToolTurn(1, true);
    const noCallsTurnId = recordToolTurn(2, false);
    for (let i = 3; i <= 104; i += 1) recordToolTurn(i, true);
    const recentTurnId = recordToolTurn(105, true);
    db.close();

    const token = ensureToken(dir);
    const port = await freePort();
    child = spawn(process.execPath, ['proxy/raytace-proxy.mjs'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, RAYTACE_PORT: String(port), RAYTACE_BRIDGE_PORT: '0', RAYTACE_DATA_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('Proxy startup timed out')), 8000);
      child.stdout.on('data', (chunk) => {
        if (chunk.toString().includes(String(port))) { clearTimeout(timer); res(); }
      });
      child.on('exit', (code) => { clearTimeout(timer); rej(new Error(`Proxy exited early (${code})`)); });
    });

    const getRecap = (id) => fetch(`http://127.0.0.1:${port}/raytace/recap/${id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());

    const [oldRes, recentRes, noCallsRes, missingRes] = await Promise.all([
      getRecap(oldTurnId),
      getRecap(recentTurnId),
      getRecap(noCallsTurnId),
      getRecap('00000000-0000-0000-0000-000000000000'),
    ]);

    assert.equal(recentRes.available, true);
    assert.equal(oldRes.available, true, 'older completed turn outside recent 100 must remain recap-available');
    assert.equal(noCallsRes.available, false);
    assert.equal(missingRes.available, false);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit').catch(() => {});
      child.kill('SIGTERM');
      const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('a rejected historical lookup leaves the prompt retryable, not missing', async () => {
  const { fetchTraceById, traceLoadStatus } = await import('../dashboard/app/trace-lookup.ts');
  await assert.rejects(fetchTraceById('old', async () => new Response(null, { status: 503 })), /503/);
  const settled = { loaded: true, selectedId: 'old', fetching: false, fetchedTraceId: 'old', failed: true };
  assert.equal(traceLoadStatus(settled), 'error');
  assert.equal(traceLoadStatus({ ...settled, failed: false }), 'missing');
  assert.equal(traceLoadStatus({ ...settled, fetching: true }), 'loading');
  assert.equal(traceLoadStatus({ ...settled, selectedId: 'other' }), 'loading');
  assert.equal(traceLoadStatus({ ...settled, trace: { id: 'old' } }), 'ready');
});
