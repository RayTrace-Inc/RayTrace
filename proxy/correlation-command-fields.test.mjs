import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { similarity, matchExecutionToCall, matchBatch } from './execution-correlation.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { ingestExecutions } from './runtime-attribution.mjs';

const unrelated = 'rm -rf /workspace/secrets';
const args = { command: 'ls', description: unrelated };
test('metadata text does not corroborate an unrelated command', () => {
  for (const a of [args, JSON.stringify(args), { cmd: 'ls', note: unrelated }, { script: 'ls', description: unrelated }, { description: unrelated }]) {
    assert.ok(similarity(unrelated, a) < 0.6);
    assert.equal(matchExecutionToCall({ command: unrelated, timestamp: 1000 }, [{ call_id: 'c1', timestamp: 1000, args: a }]), null);
    assert.equal(matchBatch([{ id: 'exec', command: unrelated, timestamp: 1000 }], [{ call_id: 'c1', timestamp: 1000, args: a }]).size, 0);
  }
  assert.equal(similarity('npm test', JSON.stringify({ command: 'npm test', description: unrelated })), 1);
  assert.equal(matchExecutionToCall({ id: 'c1', command: unrelated, timestamp: 1000 }, [{ call_id: 'c1', timestamp: 1000, args }]).basis, 'id');
});

test('local CLI export does not attribute a process using description text', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-correlation-fields-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db')), sid = 'rtp-' + '1'.repeat(32), time = 1796083200000;
  s.recordExchange({ event_type: 'model.exchange', span_id: 'ex1', trace_id: 'demo', session_id: sid, provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: new Date(time).toISOString(), completed_at: new Date(time + 500).toISOString(), request: { headers: {}, payload: { model: 'test', input: [{ role: 'user', content: 'List files' }] } }, response: { status: 200, headers: {}, payload: { output: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: JSON.stringify(args) }] } } });
  const raw = { event_id: 1, kind: 'exec_succeeded', pid: 100, ppid: 1, argv: ['rm', '-rf', '/workspace/secrets'], container_id: 'a'.repeat(64), timestamp_ns: String(BigInt(time + 1000) * 1000000n), process_start_ns: String(BigInt(time + 1000) * 1000000n) };
  const result = await ingestExecutions(s, [{ id: 'event1', timestamp: time + 1000, command: raw.argv.join(' '), container_id: raw.container_id, raw }], { sessionId: sid });
  assert.equal(result.size, 0);
  const id = s.db.prepare('select id from agent_turns limit 1').get().id;
  s.close();
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'export', id, '--format', 'json'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  const call = JSON.parse(run.stdout).trace.call_verifications[0];
  assert.equal(call.proposed, 'ls');
  assert.equal(call.verified, false);
  assert.equal(call.argv, null);
});
