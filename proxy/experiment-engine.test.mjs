import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperiment, evidenceFor, makeVariant, matchesTarget, outcome, replayEligibility, runExperiment, summarize, validateTarget, wilson } from './experiment-engine.mjs';

const response = (name = 'read_file', args = '{"path":"auth.ts"}') => ({ status: 'completed', output: [{ type: 'function_call', name, arguments: args }] });
const entry = () => ({ provider: 'openai', route: '/v1/responses', payload: { model: 'fixture-model', stream: true, reasoning: { effort: 'medium' }, tools: [{ type: 'function', name: 'read_file' }], input: [
  { type: 'message', role: 'user', content: 'Search found auth.ts' },
  { type: 'function_call', name: 'read_file', call_id: 'call-1', arguments: '{"path":"auth.ts"}' },
  { type: 'function_call_output', call_id: 'call-1', output: 'session validator' },
  { type: 'message', role: 'user', content: 'Fix the login bug.' },
] }, response: response() });
const config = (overrides = {}) => ({ exchange_id: 'capture', evidence_id: 'capture:0', repetitions: 5, target: { type: 'original_action' }, ...overrides });

test('withholding output preserves call/result pairing and original request', () => {
  const source = entry(); const before = structuredClone(source.payload);
  const evidence = evidenceFor(source.payload, 'capture').find((item) => item.index === 2);
  const changed = makeVariant(source.payload, evidence);
  assert.equal(changed.input[2].output, ''); assert.equal(changed.input[2].call_id, 'call-1');
  assert.equal(changed.input.length, 4); assert.equal(evidence.source_call.name, 'read_file');
  assert.deepEqual(source.payload, before);
  assert.equal(makeVariant(source.payload, evidenceFor(source.payload, 'capture')[0]).input.length, 3);
});

test('Wilson intervals are bounded and remain uncertain at zero/all successes', () => {
  assert.equal(wilson(0,0), null);
  assert.ok(wilson(0,20)[1] > .16 && wilson(0,20)[1] < .162);
  assert.ok(wilson(20,20)[0] > .838 && wilson(20,20)[0] < .84);
  assert.ok(wilson(16,20)[0] < .59 && wilson(16,20)[1] > .91);
});

test('16/20 vs 5/20 yields 55 percentage points and a positive difference interval', () => {
  const trials = ['baseline','intervention'].flatMap((arm) => Array.from({length:20}, (_, i) => ({ arm, status:'succeeded', matches: i < (arm === 'baseline' ? 16 : 5), outcome: {key:'call',label:'read_file'} })));
  trials.push({ arm:'baseline', status:'failed' });
  const summary = summarize(trials);
  assert.equal(summary.baseline.rate, .8); assert.equal(summary.intervention.rate, .25);
  assert.equal(summary.baseline.failed, 1); assert.equal(summary.baseline.successful, 20);
  assert.ok(Math.abs(summary.effect.difference - .55) < 1e-10);
  assert.ok(summary.effect.interval[0] > 0);
  assert.equal(summarize([]).effect, null);
});

test('same tool with different file arguments differs; canonical JSON key order does not', () => {
  const recorded = outcome(response('read_file', '{"path":"auth.ts","start":1}'));
  const target = validateTarget({type:'original_action'}, recorded);
  assert.equal(matchesTarget(outcome(response('read_file','{"start":1,"path":"auth.ts"}')), target), true);
  assert.equal(matchesTarget(outcome(response('read_file','{"path":"billing.ts"}')), target), false);
  assert.equal(matchesTarget(outcome(response()), {type:'tool_contains',name:'read_file',contains:'auth.ts'}), true);
  const answer = outcome({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'The session is valid'}]}]});
  assert.equal(matchesTarget(answer, {type:'answer_contains',contains:'SESSION'}), true);
  assert.throws(() => outcome({status:'incomplete',output:[]}), /incomplete/);
  assert.throws(() => outcome({status:'completed',output:[]}), /No observable/);
});

test('reject unsupported/stateful/hosted tool snapshots and invalid trial budgets', () => {
  const source = entry();
  assert.equal(replayEligibility(source), null);
  assert.match(replayEligibility({...source, provider:'anthropic'}), /Responses/);
  source.payload.previous_response_id = 'resp_old'; assert.match(replayEligibility(source), /server-side/); delete source.payload.previous_response_id;
  source.payload.tools.push({type:'web_search'}); assert.match(replayEligibility(source), /server-executed/);
  assert.throws(() => createExperiment(entry(), config({repetitions:21})), /2–20/);
  assert.throws(() => createExperiment(entry(), config({evidence_id:'wrong:0'})), /exact request/);
});

test('repeated trials invoke both arms and never use the recorded response as a trial', async () => {
  const source = entry(); const original = structuredClone(source.payload); const job = createExperiment(source, config());
  let count = 0;
  await runExperiment(job, source, { random: () => .2, invoke: async (payload) => {
    count++; assert.equal(payload.stream,true); assert.deepEqual(payload.reasoning,{effort:'medium'});
    return payload.input.some((item)=>item.content === 'Search found auth.ts') ? response() : response('search', '{}');
  }});
  assert.equal(count,10); assert.equal(job.status,'completed'); assert.equal(job.summary.baseline.hits,5);
  assert.equal(job.summary.intervention.hits,0); assert.deepEqual(source.payload,original);
  assert.notEqual(job.snapshot_hash,job.variant_hash);
});

test('cancellation and provider errors stop future paid requests and preserve partial counts', async () => {
  const source = entry(); const job = createExperiment(source, config()); const controller = new AbortController();
  await runExperiment(job,source,{signal:controller.signal,invoke:async()=>response(),onUpdate:async()=>{if(job.trials.length===1)controller.abort();}});
  assert.equal(job.status,'cancelled'); assert.equal(job.trials.length,1);
  const failed = createExperiment(source,config());
  await runExperiment(failed,source,{random:()=>0,invoke:async()=>{throw new Error('provider failed');}});
  assert.equal(failed.status,'failed'); assert.equal(failed.trials.length,1);
  assert.equal(failed.summary.baseline.failed,1); assert.equal(failed.summary.baseline.rate,null);
});

test('proposedCommand shows the command a call proposed, without the shell wrapper', async () => {
  const { proposedCommand } = await import('./experiment-engine.mjs');
  assert.equal(proposedCommand('{"cmd":"rm notes.md","workdir":"/workspace"}'), 'rm notes.md');
  assert.equal(proposedCommand({ command: ['bash', '-lc', 'npm test'] }), 'npm test');
  assert.equal(proposedCommand({ command: ['/bin/zsh', '-lc', 'git status'] }), 'git status');
  assert.equal(proposedCommand({ command: ['ls', '-la'] }), 'ls -la');
  assert.equal(proposedCommand('*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch'), 'edited src/app.ts');
});

test('replayEligibility accepts Responses routes with query strings and rejects non-Responses sub-routes', () => {
  assert.equal(replayEligibility({ ...entry(), route: '/v1/responses?beta=1' }), null);
  assert.equal(replayEligibility({ ...entry(), route: '/v1/responses?api-version=2025-04-01' }), null);
  assert.match(replayEligibility({ ...entry(), route: '/v1/responses/compact?beta=1' }), /Responses captures only/);
  assert.match(replayEligibility({ ...entry(), route: '/v1/messages?beta=true' }), /Responses captures only/);
});

test('evidenceFor and makeVariant support Chat Completions messages and role:tool results', () => {
  const payload = {
    model: 'openai/gpt-4o-mini',
    messages: [
      { role: 'user', content: 'Inspect README and summarize' },
      { role: 'assistant', content: 'Reading README.', tool_calls: [{ id: 'call_chat_1', type: 'function', function: { name: 'bash', arguments: '{"command":"cat README.md"}' } }] },
      { role: 'tool', tool_call_id: 'call_chat_1', content: 'Project README summary line' },
    ],
  };
  const items = evidenceFor(payload, 'ex_chat');
  assert.equal(items.length, 3);
  assert.equal(items[2].kind, 'tool result');
  assert.equal(items[2].call_id, 'call_chat_1');
  assert.equal(items[2].label, '#3 · bash');
  assert.equal(items[2].source_call.name, 'bash');
  assert.match(items[2].action, /cat README\.md/);

  const variant = makeVariant(payload, items[2]);
  assert.equal(variant.messages[2].content, '');
  assert.equal(variant.messages[2].tool_call_id, 'call_chat_1');
  assert.equal(payload.messages[2].content, 'Project README summary line');
});

test('evidenceFor and makeVariant extract Anthropic /v1/messages assistant tool_use and nested user tool_result blocks', () => {
  const payload = {
    model: 'claude-sonnet-4-5',
    system: [{ type: 'text', text: 'Be concise.' }],
    messages: [
      { role: 'user', content: 'Inspect package.json' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_anth_1', name: 'Read', input: { file_path: 'package.json' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_anth_1', content: '{"name":"raytrace"}' }] },
    ],
  };
  const items = evidenceFor(payload, 'ex_anth');
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'user');
  assert.equal(items[1].kind, 'tool result');
  assert.equal(items[1].call_id, 'toolu_anth_1');
  assert.equal(items[1].source_call.name, 'Read');
  assert.equal(items[1].content, '{"name":"raytrace"}');

  const variant = makeVariant(payload, items[1]);
  assert.equal(variant.messages[2].content[0].content, '');
  assert.equal(variant.messages[2].content[0].tool_use_id, 'toolu_anth_1');
  assert.equal(payload.messages[2].content[0].content, '{"name":"raytrace"}');
});

test('outcome extracts tool calls and text from completed Anthropic messages and Chat Completions responses and rejects incomplete stop/finish reasons', () => {
  const anthText = outcome({ id: 'msg_1', type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All tests passed.' }] });
  assert.equal(anthText.text, 'All tests passed.');
  assert.equal(anthText.key, 'answer');

  const anthCall = outcome({ id: 'msg_2', type: 'message', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }] });
  assert.equal(anthCall.calls.length, 1);
  assert.match(anthCall.label, /^Bash:/);

  const chatText = outcome({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Chat summary done.' } }] });
  assert.equal(chatText.text, 'Chat summary done.');

  const chatCall = outcome({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"path":"README.md"}' } }] } }] });
  assert.equal(chatCall.calls.length, 1);
  assert.match(chatCall.label, /^Read:/);

  assert.throws(
    () => outcome({ id: 'msg_cut', type: 'message', role: 'assistant', stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Partial' }] }),
    /incomplete or unrecognized/,
  );
  assert.throws(
    () => outcome({ id: 'msg_refusal', type: 'message', role: 'assistant', stop_reason: 'refusal', content: [{ type: 'text', text: 'Blocked' }] }),
    /incomplete or unrecognized/,
  );
  assert.throws(
    () => outcome({ choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: 'Truncated' } }] }),
    /incomplete or unrecognized/,
  );
  assert.throws(
    () => outcome({ choices: [{ index: 0, finish_reason: 'content_filter', message: { role: 'assistant', content: 'Filtered' } }] }),
    /incomplete or unrecognized/,
  );
});

test('evidenceFor serializes object tool inputs, handles top-level tool_result, and tolerates null content parts', () => {
  const { textOf } = { textOf: undefined };
  void textOf;
  const anthNested = {
    input: [
      { role: 'assistant', type: 'message', content: [null, { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'cat package.json' } }] },
      { role: 'user', type: 'message', content: [{ type: 'tool_result', tool_use_id: 'tu_bash', content: '{"name":"raytrace"}' }] },
    ],
  };
  const nestedItems = evidenceFor(anthNested, 'ex_nested');
  const res = nestedItems.find((i) => i.kind === 'tool result');
  assert.equal(res.call_id, 'tu_bash');
  assert.equal(res.source_call.arguments, '{"command":"cat package.json"}');
  assert.equal(res.action, 'ran: cat package.json');

  const topLevel = {
    input: [
      { role: 'user', type: 'message', content: [null, { type: 'text', text: 'hello' }] },
      { type: 'tool_use', call_id: 'tu_top', name: 'Bash', input: { command: 'pwd' } },
      { type: 'tool_result', tool_use_id: 'tu_top', content: '/workspace' },
    ],
  };
  const topItems = evidenceFor(topLevel, 'ex_top');
  assert.equal(topItems[0].content, 'hello');
  assert.equal(topItems[1].call_id, 'tu_top');
  assert.equal(topItems[1].content, '/workspace');
  assert.equal(topItems[1].source_call.arguments, '{"command":"pwd"}');
  assert.equal(makeVariant(topLevel, topItems[1]).input[2].content, '');
});

test('outcome and evidenceFor handle type=tool_call items with nested function name and arguments', () => {
  const decision = outcome({
    status: 'completed',
    output: [{ id: 'call_fn_1', type: 'tool_call', function: { name: 'Bash', arguments: '{"command":"npm test"}' } }],
  });
  assert.equal(decision.calls.length, 1);
  assert.equal(decision.calls[0].name, 'Bash');
  assert.equal(decision.calls[0].arguments, '{"command":"npm test"}');
  assert.match(decision.label, /^Bash:/);

  const items = evidenceFor({
    input: [
      { id: 'call_fn_1', type: 'tool_call', function: { name: 'Bash', arguments: '{"command":"npm test"}' } },
      { type: 'function_call_output', call_id: 'call_fn_1', output: '12 passing' },
    ],
  }, 'ex_fn_1');
  assert.equal(items.length, 1);
  assert.equal(items[0].label, '#2 · Bash');
  assert.equal(items[0].source_call.name, 'Bash');
  assert.equal(items[0].source_call.arguments, '{"command":"npm test"}');
  assert.equal(items[0].action, 'ran: npm test');
});
