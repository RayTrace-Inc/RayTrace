import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDatasetRecords } from '../src/dataset-export.mjs';

test('dataset export extracts tool_args for tool_use_id and nested function.arguments tool_call shapes', () => {
  const trace = {
    id: 'trace-ds-ids',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    events: [
      {
        title: 'Tool call: Bash',
        exchange_id: 'ex-1',
        raw: JSON.stringify({ type: 'tool_use', tool_use_id: 'tu-1', name: 'Bash', input: { command: 'npm test' } }),
      },
      {
        title: 'Tool call: Bash',
        exchange_id: 'ex-2',
        raw: JSON.stringify({ type: 'tool_call', tool_call_id: 'tc-2', function: { name: 'Bash', arguments: '{"command":"pytest -q"}' } }),
      },
    ],
    callVerifications: [
      { call_id: 'tu-1', exchange_id: 'ex-1', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0, verified: true },
      { call_id: 'tc-2', exchange_id: 'ex-2', name: 'Bash', kind: 'command', status: 'completed', exit_code: 0, verified: true },
    ],
  };

  const records = buildDatasetRecords(trace);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].call.arguments, { command: 'npm test' });
  assert.deepEqual(records[1].call.arguments, { command: 'pytest -q' });
});

test('same-exchange reused IDs retain each output’s arguments, without guessing legacy positions', () => {
  const events = ['client', 'server'].map((dir, output_index) => ({
    title: 'Tool call: exec_command', exchange_id: 'e', output_index,
    raw: JSON.stringify({ call_id: 'shared', arguments: JSON.stringify({ cmd: 'cd ' + dir }) }),
  }));
  const calls = [1, 0, undefined, 2].map(output_index => ({ exchange_id: 'e', call_id: 'shared', output_index }));
  const args = rows => buildDatasetRecords({ events: rows, callVerifications: calls }).map(r => r.call.arguments);
  assert.deepEqual(args(events), [{cmd:'cd server'}, {cmd:'cd client'}, null, null]);
  assert.deepEqual(args(events.map(({output_index, ...row}) => row)), [null, null, null, null]);
  assert.deepEqual(args([events[0]]), [null, {cmd:'cd client'}, null, null]);
});

test('a single unpositioned argument cannot be shared between multiple calls', () => {
  const event = { title: 'Tool call: read', exchange_id: 'e', raw: JSON.stringify({ id: 'a', input: { path: 'one' } }) };
  const calls = [0, 1].map(output_index => ({ exchange_id: 'e', call_id: 'a', output_index }));
  const args = rows => buildDatasetRecords({ events: [event], callVerifications: rows }).map(r => r.call.arguments);
  assert.deepEqual(args(calls), [null, null]);
  assert.deepEqual(args(calls.slice(0, 1)), [{ path: 'one' }]);
});
