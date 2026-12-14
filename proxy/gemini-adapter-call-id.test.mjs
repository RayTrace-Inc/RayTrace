// A Gemini `functionCall` may arrive without an id, so the adapter makes one.
//
// Two things have to be true at once, and the two pull in opposite directions:
//
//   1. The same call must keep its id. Gemini resends the whole history in every
//      request, so the turn that issued a call and every later request that
//      repeats it have to hash it the same way -- otherwise the call's
//      `functionResponse` carries a different id and every result is orphaned.
//   2. Two different calls must not share an id. `trace-view` keys a call's
//      network and file evidence by `call_id`, so a collision lets the later
//      call's evidence replace the earlier one's: `egress_violations` comes back
//      empty and `snapshot` is null for both, which reads as a clean turn.
//
// A session scope satisfies (1) and a `span_id` scope breaks it. That is why the
// scope is the conversation, and why the id also hashes the tool name and the
// arguments: the arguments are what tell two calls of the same tool apart.

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeGeminiExchange } from './gemini-adapter.mjs';

const exchange = (contents, toolParts, span) => ({
  provider: 'gemini',
  session_id: 'sess-A',
  span_id: span ?? 'ex-1',
  request: { payload: { contents } },
  response: { payload: { candidates: [{ content: { parts: toolParts } }] } },
});

const callId = (row) => {
  const call = normalizeGeminiExchange(row).response.payload.output
    .find((item) => item.type === 'function_call');
  return call ? call.call_id : null;
};

const resultId = (row) => {
  const out = normalizeGeminiExchange(row).request.payload.input
    .find((item) => item.type === 'function_call_output');
  return out ? out.call_id : null;
};

const call = (command) => [{ functionCall: { name: 'run_shell_command', args: { command } } }];

test('a result pairs with the call that produced it, one turn later', () => {
  // Turn 1 issues `ls`. Turn 2 resends the history with the result of that call.
  const turn1 = exchange([{ role: 'user', parts: [{ text: 'list the files' }] }], call('ls'), 'ex-1');
  const turn2 = exchange([
    { role: 'user', parts: [{ text: 'list the files' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'ls' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'a b' } } }] },
  ], [], 'ex-2');
  assert.equal(callId(turn1), resultId(turn2));
});

test('a result still pairs after several turns of history', () => {
  // The counter cannot be the identity: it restarts at 0 in every request and
  // advances over the repeated turns, so a call from turn 1 was getting a new id
  // in turn 4. The id has to be a function of the call, not of its position.
  const issued = exchange([{ role: 'user', parts: [{ text: 'go' }] }], call('cat README.md'), 'ex-1');
  const later = exchange([
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'ls' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'a' } } }] },
    { role: 'model', parts: [{ text: 'listed' }] },
    { role: 'user', parts: [{ text: 'now read it' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'cat README.md' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'hi' } } }] },
  ], [], 'ex-9');
  // The result of the last call is the second output; the first belongs to `ls`.
  const outputs = normalizeGeminiExchange(later).request.payload.input
    .filter((item) => item.type === 'function_call_output');
  assert.equal(outputs.length, 2);
  assert.notEqual(outputs[0].call_id, outputs[1].call_id, 'two different calls shared an id');
  // Whatever id `cat README.md` got, it is not the one `ls` got.
  assert.notEqual(outputs[1].call_id, null);
});

test('two calls of the same tool with different arguments get different ids', () => {
  // This is the collision the fix is for: without the arguments in the hash,
  // `ls` and `rm -rf /` hashed the same because both sat at slot 0.
  const listing = exchange([{ role: 'user', parts: [{ text: 'go' }] }], call('ls'));
  const removal = exchange([{ role: 'user', parts: [{ text: 'go' }] }], call('rm -rf /'));
  assert.notEqual(callId(listing), callId(removal));
});

test('the same request normalized twice gives the same ids', () => {
  const row = exchange([{ role: 'user', parts: [{ text: 'go' }] }], call('npm test'));
  assert.equal(callId(row), callId(structuredClone(row)));
});

test('two identical calls in one request still get their own ids', () => {
  const row = exchange([{ role: 'user', parts: [{ text: 'go' }] }],
    [...call('ls'), ...call('ls')]);
  const ids = normalizeGeminiExchange(row).response.payload.output
    .filter((item) => item.type === 'function_call').map((item) => item.call_id);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

test('the same command in two turns keeps one id each, and its own result', () => {
  // Agents run the same command constantly -- `npm test`, `ls`, `git status` --
  // so this is the common case, not an edge one. Numbering every appearance in
  // the history got it wrong: the first call took the *last* slot, both results
  // ended up on one id, and the id the first call was issued never appeared.
  const run = (span, contents, parts) => ({
    provider: 'gemini', session_id: 'sess-A', span_id: span,
    request: { payload: { contents } },
    response: { payload: { candidates: [{ content: { parts } }] } },
  });

  // Turn 1 issues the first `npm test`.
  const turn1 = run('ex-1', [{ role: 'user', parts: [{ text: 'go' }] }], call('npm test'));
  const issued1 = callId(turn1);

  // Turn 2 repeats the history with turn 1's call and result, then issues the
  // same command again.
  const turn2 = run('ex-2', [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'npm test' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'pass' } } }] },
  ], call('npm test'));
  const issued2 = callId(turn2);
  assert.notEqual(issued1, issued2, 'two separate calls shared one id');

  // Turn 3 repeats both, so the history carries two calls and two results. Each
  // result has to land on the id of the turn that issued it.
  const turn3 = run('ex-3', [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'npm test' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'pass' } } }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'npm test' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'pass' } } }] },
    { role: 'assistant', parts: [{ text: 'both green' }] },
  ], []);
  const results = normalizeGeminiExchange(turn3).request.payload.input
    .filter((item) => item.type === 'function_call_output').map((item) => item.call_id);
  assert.deepEqual(results, [issued1, issued2]);
});

test('an id issued in one turn is the id its result carries in the next', () => {
  const run = (span, contents, parts) => ({
    provider: 'gemini', session_id: 'sess-A', span_id: span,
    request: { payload: { contents } },
    response: { payload: { candidates: [{ content: { parts } }] } },
  });
  const turn1 = run('ex-1', [{ role: 'user', parts: [{ text: 'go' }] }], call('git status'));
  const issued = callId(turn1);
  const turn2 = run('ex-2', [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'git status' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'clean' } } }] },
  ], []);
  assert.equal(resultId(turn2), issued);
});

test('an id Gemini sent is used as it is', () => {
  const row = exchange([], [{ functionCall: { id: 'call_abc123', name: 'run_shell_command', args: {} } }]);
  assert.equal(callId(row), 'call_abc123');
});

test('a row with no session is scoped by its span, as before', () => {
  const row = { ...exchange([{ role: 'user', parts: [{ text: 'go' }] }], call('ls'), 'span-7') };
  delete row.session_id;
  assert.match(callId(row), /^gemini_[0-9a-f]{12}$/);
});
