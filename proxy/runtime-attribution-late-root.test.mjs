import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openEvidenceStore } from './evidence-store.mjs';
import { ingestExecutions, attributeLateProcesses } from './runtime-attribution.mjs';
import { toExecutionEvent } from './gvisor-forwarder.mjs';
import { readTraces } from './trace-view.mjs';

// One command starts a server in the background, then a helper reads its log.
const CALL = 'toolu_server';
const COMMAND = '(nohup node server.js > /tmp/server.log 2>&1 &); sleep 2; cat /tmp/server.log';
const CONTAINER = 'a'.repeat(64);
const SESSION = 'rtp-' + '1'.repeat(32);
const NS = (ms) => String(BigInt(ms) * 1_000_000n);
const quiet = () => {};

function scenario(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raytace-late-root-'));
    const store = openEvidenceStore(join(dir, 'evidence.db'));
    const t0 = Date.now() - 10_000;
    const event = (id, pid, ppid, argv, extra = {}) => ({
      event_id: id, kind: 'exec_succeeded', pid, ppid, argv, container_id: CONTAINER, cwd: '/workspace',
      process_start_ns: NS(t0 + id * 10), timestamp_ns: NS(t0 + id * 10),
      markers: { RAYTRACE_SESSION: SESSION, RAYTRACE_CALL_ID: CALL }, ...extra,
    });
    const events = {
      // The shell exports the id itself, so it has it in its command and not in its environment.
      shell: event(10, 50, 5, ['/bin/bash', '-c', `eval 'export RAYTRACE_CALL_ID=${CALL}\n${COMMAND}'`], { markers: { RAYTRACE_SESSION: SESSION } }),
      server: event(11, 51, 1, ['nohup', 'node', 'server.js']),
      sleep: event(12, 52, 50, ['sleep', '2']),
      helper: event(13, 53, 50, ['cat', '/tmp/server.log']),
    };
    const s = {
      store, t0, event, events,
      ingest: async (...raws) => { for (const raw of raws) await ingestExecutions(store, [toExecutionEvent(raw)], { sessionId: SESSION }); },
      late: () => attributeLateProcesses(store, SESSION, quiet),
      exit: (raw, endedMs, code) => store.recordProcessExit({ containerId: CONTAINER, projectId: SESSION, endedMs, exit_code: code,
        raw: { event_id: raw.event_id + 100, kind: 'process_exit', pid: raw.pid, container_id: CONTAINER,
          process_start_ns: raw.process_start_ns, timestamp_ns: NS(endedMs) } }),
      recordCall: () => store.recordExchange({
        event_type: 'model.exchange', session_id: SESSION, session_started_at: new Date(t0).toISOString(),
        trace_id: 'trace-1', span_id: 'span-1', timestamp: new Date(t0).toISOString(), completed_at: new Date(t0 + 500).toISOString(),
        provider: 'claude-code', route: '/claude-code/v1/messages', method: 'POST',
        request: { payload: { model: 'claude-sonnet-4', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'start the server' }] }] } },
        response: { status: 200, payload: { status: 'completed', output: [{ type: 'function_call', call_id: CALL, name: 'Bash', arguments: JSON.stringify({ command: COMMAND }) }] } },
      }),
      /** Every accepted link, as `program: method/confidence`, in event order. */
      links: () => store.db.prepare(`SELECT json_extract(e.payload_json, '$.argv[0]') AS program, a.method, a.confidence
        FROM runtime_attributions a JOIN runtime_events e ON e.id = a.event_id WHERE a.status = 'accepted' ORDER BY e.stream_id, e.stream_sequence`)
        .all().map((row) => `${row.program}: ${row.method}/${row.confidence}`),
      call: async () => (await readTraces(store, { includeHistory: true }))[0].callVerifications.find((c) => c.call_id === CALL),
    };
    try { await fn(s); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  };
}

const IN_ORDER = ['/bin/bash: marker/exact', 'nohup: inherited/corroborated', 'sleep: inherited/corroborated', 'cat: inherited/corroborated'];

test('the shell replaces a helper that became the root because the call was recorded late', scenario(async (s) => {
  const { shell, server, sleep, helper } = s.events;
  await s.ingest(shell, server, sleep);
  s.recordCall();
  await s.ingest(helper);
  assert.deepEqual(s.links(), ['cat: marker/exact'], 'the helper is the only process tied so far');
  s.exit(helper, s.t0 + 2_200, 0);
  s.exit(shell, s.t0 + 2_210, 0);
  s.exit(server, s.t0 + 9_000, 1);

  assert.equal(await s.late(), 3);
  assert.deepEqual(s.links(), IN_ORDER);
  assert.equal(await s.late(), 0, 'a second pass changes nothing');
  assert.deepEqual(s.links(), IN_ORDER);

  const call = await s.call();
  assert.equal(call.match_basis, 'id');
  assert.equal(call.tier, 'mediated');
  assert.equal(call.exit_code, 0);
  assert.deepEqual(call.argv, shell.argv);
  assert.equal(call.descendant_count, 3);
  assert.deepEqual(call.descendants.map((d) => [d.argv[0], d.exit_code]), [['nohup', 1], ['sleep', null], ['cat', 0]]);
}));

test('the reported result is compared with the new root', scenario(async (s) => {
  const { shell, helper } = s.events;
  const checks = () => s.store.db.prepare("SELECT method, reported_check FROM runtime_attributions WHERE status = 'accepted' ORDER BY method")
    .all().map((row) => [row.method, row.reported_check]);
  await s.ingest(shell);
  s.recordCall();
  await s.ingest(helper);
  s.exit(helper, s.t0 + 2_200, 0);
  s.exit(shell, s.t0 + 2_210, 0);
  s.store.recordToolResult(CALL, { type: 'function_call_output', call_id: CALL, output: 'listening' }, { sessionId: SESSION });
  assert.deepEqual(checks(), [['marker', 'agrees']]);
  await s.late();
  assert.deepEqual(checks(), [['inherited', null], ['marker', 'agrees']]);
}));

test('a process that arrives after the promotion still inherits', scenario(async (s) => {
  const { shell, server, sleep, helper } = s.events;
  await s.ingest(shell, server, sleep);
  s.recordCall();
  await s.ingest(helper);
  await s.late();
  await s.ingest(s.event(14, 54, 50, ['head', '-5']));
  assert.deepEqual(s.links(), [...IN_ORDER, 'head: inherited/corroborated']);
}));

test('the earliest process wins even when a later one is visited first', async (t) => {
  for (const [name, root] of [['replacing a saved root', true], ['replacing a root chosen in the same pass', false]]) {
    await t.test(name, scenario(async (s) => {
      const { shell, server, sleep, helper } = s.events;
      // The pass goes by time: here the shell's clock reading is after the server's.
      const late = { timestamp_ns: NS(s.t0 + 115), process_start_ns: NS(s.t0 + 115) };
      await s.ingest({ ...shell, ...late }, server, sleep);
      if (root) s.recordCall();
      await s.ingest(helper);
      if (!root) s.recordCall();
      await s.late();
      assert.deepEqual(s.links(), IN_ORDER);
    }));
  }
});

test('a call recorded before its processes, or after all of them, is attributed as before', async (t) => {
  await t.test('before', scenario(async (s) => {
    s.recordCall();
    await s.ingest(...Object.values(s.events));
    assert.deepEqual(s.links(), IN_ORDER);
    assert.equal(await s.late(), 0);
    assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM runtime_attributions WHERE status != 'accepted'").get().n, 0);
  }));
  await t.test('after', scenario(async (s) => {
    await s.ingest(...Object.values(s.events));
    s.recordCall();
    assert.equal(await s.late(), 4);
    assert.deepEqual(s.links(), IN_ORDER);
    assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM runtime_attributions WHERE status != 'accepted'").get().n, 0);
  }));
});

test('an earlier process from another session, stream or container never replaces the root', async (t) => {
  const others = {
    session: (e) => ({ ...e, markers: { ...e.markers, RAYTRACE_SESSION: 'rtp-' + '2'.repeat(32) } }),
    'no session': (e) => ({ ...e, markers: { ...e.markers, RAYTRACE_SESSION: undefined } }),
    stream: (e) => ({ ...e, source_instance_id: 'other', source_connection_id: 'stream' }),
    container: (e) => ({ ...e, container_id: 'b'.repeat(64) }),
  };
  for (const [name, change] of Object.entries(others)) {
    await t.test(name, scenario(async (s) => {
      await s.ingest(change(s.events.shell), change(s.events.server));
      s.recordCall();
      await s.ingest(s.events.helper);
      assert.equal(await s.late(), 0);
      assert.deepEqual(s.links(), ['cat: marker/exact']);
    }));
  }
});

test('the shell that exported the id is never replaced', scenario(async (s) => {
  const stale = s.event(9, 49, 5, ['node', 'old.js']);
  await s.ingest(stale);
  s.recordCall();
  await s.ingest(s.events.shell);
  assert.equal(await s.late(), 0);
  assert.deepEqual(s.links(), ['/bin/bash: marker/exact']);
}));
