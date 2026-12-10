import test from 'node:test';
import assert from 'node:assert/strict';
import { reportedResult } from '../dashboard/app/trace-utils.ts';

const result = (data) => reportedResult([{title: 'Tool result: Bash', raw: JSON.stringify({call_id: 'c1', ...data})}], 'c1');

test('CLI: structured failure remains failed without a runner error header', () => {
  assert.deepEqual(result({is_error: true, output: 'Permission denied'}), {state: 'failed', code: null, output: 'Permission denied'});
  assert.deepEqual(result({is_error: true, exit_code: 127, output: 'command not found'}), {state: 'failed', code: 127, output: 'command not found'});
  assert.equal(result({is_error: true, output: 'Process exited with code 0'}).state, 'failed');
});

test('CLI: explicit exit code without is_error is respected', () => {
  assert.deepEqual(result({exit_code: 0, output: 'all good'}), {state: 'ok', code: 0, output: 'all good'});
  assert.deepEqual(result({exit_code: 2, output: 'syntax error'}), {state: 'failed', code: 2, output: 'syntax error'});
});

test('CLI: ordinary runner status and missing results stay distinct', () => {
  assert.equal(result({output: 'Process exited with code 7'}).state, 'failed');
  assert.equal(result({is_error: false, output: 'Process exited with code 0'}).state, 'ok');
  assert.equal(result({output: 'exec_command failed: Rejected(policy)'}).state, 'rejected');
  assert.equal(reportedResult([], 'c1').state, 'none');
});

test('CLI: sumMetric ignores undefined metric fields instead of returning NaN', async () => {
  const { sumMetric } = await import('../dashboard/app/trace-utils.ts');
  assert.equal(sumMetric([{ id: '1', model: 'm', startedAt: '2026-12-08T00:00:00Z', completedAt: null, cost: 0.001, durationMs: null, input: null, output: null }], 'input'), null);
  assert.equal(sumMetric([{ id: '1', model: 'm', startedAt: '2026-12-08T00:00:00Z', completedAt: null, cost: 0.001 }], 'input'), null);
  assert.equal(sumMetric([{ id: '1', model: 'm', startedAt: '2026-12-08T00:00:00Z', completedAt: null, cost: 0.001, durationMs: null, input: 180, output: 45 }, { id: '2', model: 'm', startedAt: '2026-12-08T00:00:01Z', completedAt: null, cost: 0.002 }], 'input'), 180);
});

test('CLI: reportedResult matches Chat Completions tool_call_id when call_id is absent', () => {
  const res = reportedResult([{ title: 'Tool result: bash', raw: JSON.stringify({ role: 'tool', tool_call_id: 'call_chat_1', content: 'Process exited with code 0' }) }], 'call_chat_1');
  assert.deepEqual(res, { state: 'ok', code: 0, output: 'Process exited with code 0' });
});

test('CLI: reportedResult ignores file contents or stdout containing failed or quoted exit text', async () => {
  const { mostConsequential } = await import('../dashboard/app/story-data.ts');
  assert.equal(result({ output: '// failed case fixture helper\nconsole.log("Process exited with code 1");' }).state, 'ok');
  assert.equal(result({ output: 'const msg = "Rejected(policy)";' }).state, 'ok');
  assert.equal(result({ output: 'Chunk ID: ch_1\nWall time: 0.2 seconds\nProcess exited with code -1\nOutput:\nkilled' }).state, 'failed');
  assert.equal(result({ output: 'exec_command failed: sandbox closed' }).state, 'failed');

  const trace = {
    id: 'tr_story_anchor',
    title: 'Inspect fixture',
    events: [
      { title: 'Tool result: Read', raw: JSON.stringify({ call_id: 'c_read', output: '// failed fixture\nProcess exited with code 1' }) },
      { title: 'Tool result: Write', raw: JSON.stringify({ call_id: 'c_write', output: 'ok' }) },
    ],
    callVerifications: [
      { call_id: 'c_read', exchange_id: 'e1', name: 'Read', category: 'read', proposed: 'test/fixture.ts' },
      { call_id: 'c_write', exchange_id: 'e2', name: 'Write', category: 'write', proposed: 'src/out.ts', snapshot: { commit: 's1', changed: true, changes: [{ path: 'src/out.ts', status: 'M', insertions: 3, deletions: 1 }] } },
    ],
  };
  assert.equal(mostConsequential(trace)?.call.call_id, 'c_write');
});
