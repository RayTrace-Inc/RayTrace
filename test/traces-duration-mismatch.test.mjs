import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { tracesCommand } from '../src/traces.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const BOX = `rtp-${'d'.repeat(32)}`;
const CONTAINER = 'e'.repeat(64);

const runCli = (home, args) => {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.ifError(res.error);
  return res;
};

// One command whose exit code agrees but whose reported run time does not:
// the agent was told the build took 0.4 s while the sandbox saw 5 s.
function makeFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-duration-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const store = openEvidenceStore(join(home, 'evidence.db'), { redaction: { enabled: false } });
  try {
    let clock = 1_796_000_000_000;
    const mk = (id, input, output) => ({
      event_type: 'model.exchange', span_id: id, trace_id: id, session_id: BOX,
      session_started_at: new Date(1_796_000_000_000).toISOString(),
      provider: 'anthropic', route: '/v1/messages', method: 'POST',
      timestamp: new Date((clock += 5000)).toISOString(),
      completed_at: new Date(clock + 400).toISOString(),
      metrics: { cost: 0.002 },
      request: { headers: {}, bytes: 10, sha256: `req-${id}`, payload: { model: 'claude-sonnet-4-5', tools: [], input } },
      response: { status: 200, headers: {}, bytes: 20, sha256: `res-${id}`, payload: { output } },
    });

    const prompt = { role: 'user', type: 'message', content: 'Build the project.' };
    const call = { type: 'function_call', call_id: 'call_duration', name: 'Bash', arguments: '{"command":"npm run build"}' };
    const result = { type: 'function_call_output', call_id: 'call_duration', output: 'Wall time: 0.4 seconds\nProcess exited with code 0\nOutput:\nok' };
    store.recordExchange(mk('dur1', [prompt], [call]));
    store.recordExchange(mk('dur2', [prompt, call, result], [{ type: 'message', content: [{ type: 'output_text', text: 'Build succeeded.' }] }]));

    const callRow = store.db.prepare('SELECT id FROM agent_tool_calls WHERE external_call_id = ?').get('call_duration');
    const started = store.recordProcessStart({
      containerId: CONTAINER, projectId: BOX, startedMs: clock,
      raw: { event_id: 1, kind: 'exec_succeeded', pid: 43, process_start_ns: '100', timestamp_ns: '100', argv: ['npm', 'run', 'build'] },
    });
    store.attribute({ toolCallId: callRow.id, eventId: started.eventId, method: 'marker', confidence: 'exact' });
    store.recordProcessExit({
      containerId: CONTAINER, projectId: BOX, endedMs: clock + 5000, exit_code: 0,
      raw: { event_id: 2, kind: 'process_exit', pid: 43, process_start_ns: '100', timestamp_ns: '200' },
    });

    assert.equal(
      store.db.prepare('SELECT reported_check FROM runtime_attributions WHERE tool_call_id = ?').get(callRow.id).reported_check,
      'duration_differs',
      'the fixture records a run-time disagreement, not an exit-code one',
    );
  } finally {
    store.close();
  }
  return home;
}

test('raytrace traces counts a run-time disagreement as a mismatch', (t) => {
  const home = makeFixture(t);
  const result = tracesCommand({ dbPath: join(home, 'evidence.db'), json: true, boxes: {} });
  assert.equal(result.traces[0].mismatches, 1);
  assert.equal(result.traces[0].failed_calls, 0, 'the exit code agreed, so the call itself did not fail');
});

test('raytrace search flags a run-time disagreement and counts it', (t) => {
  const home = makeFixture(t);
  const res = runCli(home, ['search']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /mismatched: 1/);
  assert.match(res.stdout, /DIFFERS\(duration\)/);
});
