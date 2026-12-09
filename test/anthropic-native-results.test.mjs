import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { actions } from '../dashboard/app/run-comparison-data.ts';
import { blockText, reportedResult } from '../dashboard/app/trace-utils.ts';

// A native Anthropic /v1/messages run as the proxy serves it (readTraces):
// two tool_use blocks the model really returned (ids are the model server's),
// and one tool_result sent back as Anthropic text blocks with is_error.
const trace = JSON.parse(readFileSync(new URL('./fixtures/anthropic-native-trace.json', import.meta.url), 'utf8'));
const [first, second] = trace.callVerifications;

test('a native Anthropic result reads as the text the agent got back', () => {
  assert.deepEqual(reportedResult(trace.events, first.call_id), { state: 'failed', code: null, output: 'npm error Missing script: "test"' });
});

test('a call with no captured result stays without one', () => {
  assert.deepEqual(reportedResult(trace.events, second.call_id), { state: 'none', code: null, output: '' });
});

test('reading a result never marks the call as seen running in the sandbox', () => {
  reportedResult(trace.events, first.call_id);
  assert.deepEqual(trace.callVerifications.map((call) => call.verified), [false, false]);
  assert.deepEqual(actions(trace).map((action) => action.observedExit), [null, null]);
});

test('comparison links name calls the Tool calls view lists', () => {
  const listed = new Set(trace.callVerifications.map((call) => call.call_id));
  const linked = actions(trace).map((action) => action.callId);
  assert.deepEqual(linked, [first.call_id, second.call_id]);
  for (const id of linked) assert.ok(listed.has(id));
  assert.equal(actions(trace)[0].result, 'npm error Missing script: "test"');
  assert.equal(actions(trace)[0].reportedFailure, true);
});

test('Responses calls keep call_id over the item id', () => {
  const responses = { ...trace, events: [{ title: 'Tool call: exec_command', exchange_id: 'ex-1', output_index: 0,
    raw: JSON.stringify({ type: 'function_call', id: 'fc_item', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' }) }] };
  assert.equal(actions(responses)[0].callId, 'call_1');
});

test('string results and non-text blocks read as before', () => {
  const one = (raw) => reportedResult([{ title: 'Tool result: Bash', raw: JSON.stringify({ call_id: 'c1', ...raw }) }], 'c1');
  assert.deepEqual(one({ output: 'Process exited with code 2\nboom' }), { state: 'failed', code: 2, output: 'Process exited with code 2\nboom' });
  const image = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }];
  assert.equal(blockText(image), null);
  assert.equal(one({ content: image }).output, JSON.stringify(image));
  assert.equal(blockText([]), null);
  assert.equal(blockText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
});

test('two results for one call are not merged into one', () => {
  const result = trace.events.find((event) => event.title.startsWith('Tool result:'));
  const doubled = { ...trace, events: [...trace.events, { ...result }] };
  assert.equal(actions(doubled)[0].ambiguous, true);
  assert.equal(actions(doubled)[0].result, undefined);
});
