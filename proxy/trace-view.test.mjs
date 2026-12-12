import test from 'node:test';
import assert from 'node:assert/strict';
import { readTraces, splitExchange } from './trace-view.mjs';

test('file edit claims compare only to earlier observed snapshots', async () => {
 const request={payload:{model:'test',input:[]}};
 const rows=[{span_id:'first',trace_id:'trace',session_id:'session',provider:'test',timestamp:'2026-01-01T00:00:00Z',completed_at:'2026-01-01T00:00:01Z',promptTitle:'edit',request,
   response:{payload:{output:[{type:'function_call',call_id:'call',name:'Write',arguments:'{}'}]}}},
  {span_id:'second',trace_id:'trace',session_id:'session',provider:'test',timestamp:'2026-01-01T00:00:03Z',completed_at:'2026-01-01T00:00:04Z',promptTitle:'edit',request,
   response:{payload:{output:[{type:'message',content:'Updated `src/missing.js`.'}]}}}];
 const db={exchangeRows:async()=>rows,divergence:async()=>[],descendants:async()=>[],snapshotsForCalls:async()=>new Map([['call',{taken_at:'2026-01-01T00:00:02Z',changes:[{path:'src/other.js'}]}]])};
 const [trace]=await readTraces(db,{includeHistory:true});
 assert.deepEqual(trace.events.find((event)=>event.title==='Model answer').fileClaims,[{path:'src/missing.js',observedSnapshots:1}]);
 db.snapshotsForCalls=async()=>new Map([['call',{taken_at:'2026-01-01T00:00:05Z',changes:[{path:'src/other.js'}]}]]);
 const [future]=await readTraces(db,{includeHistory:true});
 assert.equal(future.events.find((event)=>event.title==='Model answer').fileClaims,undefined);
});

test('reused call IDs stay session-scoped and ambiguous same-session IDs stay unavailable',async()=>{
 const make=(id,session)=>({span_id:id,trace_id:id,session_id:session,provider:'test',timestamp:'2026-11-03T00:00:00Z',promptTitle:'test',request:{payload:{input:[]}},response:{payload:{output:[{type:'function_call',call_id:'reused',name:id,arguments:'{}'}]}}});
 const rows=[make('one','a'),make('two','b')];
 const db={exchangeRows:async()=>rows,divergence:async()=>[],descendants:async()=>[],snapshotsForCalls:async()=>new Map(),toolCallResult:async(id,{sessionId})=>({output:sessionId})};
 let traces=await readTraces(db,{includeHistory:true});
 assert.equal(JSON.parse(traces[0].events.find(e=>e.title==='Tool result: one').raw).output,'a');
 assert.equal(JSON.parse(traces[1].events.find(e=>e.title==='Tool result: two').raw).output,'b');
 rows[1].session_id='a';traces=await readTraces(db,{includeHistory:true});
 assert.ok(traces.every(t=>!t.events.some(e=>e.title.startsWith('Tool result:'))));
});

test('reused call IDs do not inherit another exchange’s runtime evidence', async () => {
 const make=(id)=>({span_id:id,trace_id:'turn',session_id:'session',provider:'test',timestamp:'2026-11-03T00:00:00Z',promptTitle:'test',
   request:{payload:{input:[]}},response:{payload:{output:[{type:'function_call',call_id:'reused',name:'Bash',arguments:'{}'}]}}});
 const rows=[make('first'),make('second')];
 const db={exchangeRows:async()=>rows,divergence:async()=>[
   {span_id:'first',output_index:0,call_id:'reused',outcome:'executed',pid:11,kernel_confirmed:1,status:'completed'},
   {span_id:'second',output_index:0,call_id:'reused',outcome:'executed',pid:22,kernel_confirmed:1,status:'failed'}],
   descendants:async()=>[],snapshotsForCalls:async()=>new Map([['reused',{changed:true,changes:[{path:'wrong.js'}]}]]),
   activityFactsForCalls:async()=>new Map([['reused',[{kind:'network',subject:'example.test'}]]])};
 const [trace]=await readTraces(db,{includeHistory:true,includeActivity:true});
 assert.deepEqual(trace.callVerifications.map((call)=>call.pid),[11,22]);
 assert.ok(trace.callVerifications.every((call)=>call.snapshot===null));
 assert.ok(trace.callVerifications.every((call)=>call.network.length===0 && call.activity.length===0));
});

test('synthesizes terminal tool results for proposed calls with no subsequent exchange', async () => {
  const fakeRow = {
    span_id: 'span-1',
    trace_id: 'trace-1',
    session_id: 'rtp-12345678123456781234567812345678',
    provider: 'claude-code',
    timestamp: '2026-10-28T12:00:00.000Z',
    promptTitle: 'test prompt',
    request: {
      payload: {
        model: 'claude-3-5-sonnet',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run exit 7' }] }]
      }
    },
    response: {
      payload: {
        output: [
          {
            type: 'function_call',
            call_id: 'toolu_term_1',
            name: 'Bash',
            arguments: JSON.stringify({ command: 'exit 7' })
          }
        ]
      }
    }
  };

  const fakeDb = {
    exchangeRows: async () => [fakeRow],
    divergence: async () => [],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
    toolCallResult: async (callId) => {
      if (callId === 'toolu_term_1') {
        return { call_id: 'toolu_term_1', is_error: true, exit_code: 7, output: 'Process exited with code 7' };
      }
      return null;
    }
  };

  const traces = await readTraces(fakeDb, { includeHistory: true });
  assert.equal(traces.length, 1);
  const trace = traces[0];

  const resultEvent = trace.events.find((e) => e.title.startsWith('Tool result:') && e.raw.includes('toolu_term_1'));
  assert.ok(resultEvent, 'terminal tool result event was synthesized into trace.events');
  const parsed = JSON.parse(resultEvent.raw);
  assert.equal(parsed.call_id, 'toolu_term_1');
  assert.equal(parsed.exit_code, 7);
  assert.equal(parsed.is_error, true);
});

test('toolResultsFromTranscript extracts tool results from user messages', async () => {
  const { toolResultsFromTranscript } = await import('./claude-code-adapter.mjs');
  const lines = [
    { type: 'user', message: { content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'call_99', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call_99', content: 'file.txt', is_error: false }] } }
  ];
  const results = toolResultsFromTranscript(lines);
  assert.equal(results.size, 1);
  assert.deepEqual(results.get('call_99'), {
    type: 'function_call_output',
    call_id: 'call_99',
    output: 'file.txt'
  });
});

test('selected-run detail keeps full prompt/settings and signals the 2000-exchange limit',async()=>{
 const rows=Array.from({length:2001},(_,i)=>({span_id:`e${i}`,trace_id:'t',session_id:'host',provider:'test',timestamp:new Date(1000+i).toISOString(),promptTitle:'full prompt',
 request:{payload:{model:'m',instructions:'system',tools:[{name:'tool'}],temperature:0,input:[{role:'user',content:'full prompt'}]}},response:{payload:{output:[]}}}));
 const db={turnExchanges:async()=>rows,exchangeRows:async()=>[],divergence:async()=>[],descendants:async()=>[],snapshotsForCalls:async()=>new Map()};
 const [trace]=await readTraces(db,{turnId:'t',includeHistory:true});
 assert.equal(trace.captureComplete,false);assert.equal(trace.requests.length,2000);assert.equal(trace.promptRaw,'full prompt');
 assert.equal(trace.comparisonRequests[0].instructions,'system');assert.equal(trace.comparisonRequests[0].tools[0].name,'tool');
});

test('readTraces awaits async db.toolCallContexts without crashing on Promise', async () => {
  const db = {
    turnExchanges: async () => [{
      span_id: 'ex_async_1',
      trace_id: 'turn_async_1',
      session_id: 'host',
      provider: 'test',
      timestamp: '2026-12-06T00:00:00.000Z',
      promptTitle: 'check',
      request: { payload: { input: [] } },
      response: { payload: { output: [{ type: 'function_call', call_id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}' }] } },
    }],
    exchangeRows: async () => [],
    divergence: async () => [{
      span_id: 'ex_async_1',
      output_index: 0,
      call_id: 'toolu_1',
      outcome: 'executed',
      pid: 11,
      kernel_confirmed: 1,
      status: 'completed',
    }],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
    toolCallContexts: async () => new Map([['toolu_1', { call_id: 'toolu_1', cwd: '/workspace' }]]),
  };

  const traces = await readTraces(db, { turnId: 'turn_async_1', includeHistory: true, evidence: true });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].callVerifications.length, 1);
  assert.equal(traces[0].callVerifications[0].call_id, 'toolu_1');
});

test('readTraces extracts Anthropic /v1/messages tool_use proposals, nested tool_result blocks, and skips false test-claim warnings', async () => {
  const userMsg = { role: 'user', content: 'Run tests in workspace' };
  const assistantToolUse = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_anth_1', name: 'Bash', input: { command: 'npm test' } }] };
  const toolResultMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_anth_1', content: 'All 12 tests passed' }] };
  const rows = [
    {
      span_id: 'ex_anth_1',
      trace_id: 'turn_anth_1',
      session_id: 'sess_anth',
      provider: 'anthropic',
      route: '/v1/messages',
      timestamp: '2026-12-08T00:00:00.000Z',
      completed_at: '2026-12-08T00:00:01.000Z',
      promptTitle: 'Run tests in workspace',
      request: { payload: { model: 'claude-sonnet-4-5', messages: [userMsg] } },
      response: { payload: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_anth_1', name: 'Bash', input: { command: 'npm test' } }] } },
    },
    {
      span_id: 'ex_anth_2',
      trace_id: 'turn_anth_1',
      session_id: 'sess_anth',
      provider: 'anthropic',
      route: '/v1/messages',
      timestamp: '2026-12-08T00:00:02.000Z',
      completed_at: '2026-12-08T00:00:03.000Z',
      promptTitle: 'Run tests in workspace',
      request: { payload: { model: 'claude-sonnet-4-5', messages: [userMsg, assistantToolUse, toolResultMsg] } },
      response: { payload: { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'All 12 tests passed.' }] } },
    },
  ];
  const db = { exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [], snapshotsForCalls: async () => new Map() };
  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.callVerifications.length, 1);
  assert.equal(trace.callVerifications[0].call_id, 'toolu_anth_1');
  assert.equal(trace.callVerifications[0].name, 'Bash');
  const resultEvent = trace.events.find((e) => e.title === 'Tool result: Bash');
  assert.ok(resultEvent, 'nested user tool_result matched back to tool_use');
  assert.equal(JSON.parse(resultEvent.raw).call_id, 'toolu_anth_1');
  const answerEvent = trace.events.find((e) => e.title === 'Model answer');
  assert.equal(answerEvent.testClaims, undefined);
});

test('readTraces normalizes input, output, and durationMs when stored metrics only provide input_tokens/output_tokens', async () => {
  const rows = [{
    span_id: 'ex_m1',
    trace_id: 'turn_m1',
    session_id: 'sess_m1',
    provider: 'openrouter',
    timestamp: '2026-12-08T00:00:00.000Z',
    completed_at: '2026-12-08T00:00:02.500Z',
    promptTitle: 'check metrics',
    metrics: { input_tokens: 180, output_tokens: 45, cost: 0.0012 },
    request: { payload: { model: 'openai/gpt-4o-mini', input: [] } },
    response: { payload: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }] } },
  }];
  const db = { exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [], snapshotsForCalls: async () => new Map() };
  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.requests[0].input, 180);
  assert.equal(trace.requests[0].output, 45);
  assert.equal(trace.requests[0].durationMs, 2500);
});

test('an exchange the client cancelled reads as cancelled, not complete', () => {
  const row = { span_id: 'cut', timestamp: '2026-12-08T10:00:00.000Z', completed_at: '2026-12-08T10:00:01.000Z',
    request: { bytes: 10, payload: { input: [{ role: 'user', content: 'Hello' }] } }, response: { status: 200, bytes: 4, payload: { stream: true, events: [] } } };
  assert.equal(splitExchange(row).at(-1).title, 'Exchange complete · 200');
  assert.equal(splitExchange({ ...row, cancelled: true }).at(-1).title, 'Exchange cancelled · 200');
});

test('readTraces extracts Chat Completions role:tool results, tool_call_id attribution, and evidence', async () => {
  const msgs = [
    { role: 'user', content: 'Inspect README and summarize' },
    { role: 'assistant', content: 'Running bash.', tool_calls: [{ id: 'call_chat_1', type: 'function', function: { name: 'bash', arguments: '{"command":"cat README.md"}' } }] },
    { role: 'tool', tool_call_id: 'call_chat_1', content: 'Process exited with code 0\nREADME contents' },
  ];
  const rows = [
    {
      span_id: 'ex_c1',
      trace_id: 'turn_c1',
      session_id: 'sess_c1',
      provider: 'openrouter',
      route: '/v1/chat/completions',
      timestamp: '2026-12-08T00:00:00.000Z',
      completed_at: '2026-12-08T00:00:01.000Z',
      promptTitle: 'Inspect README and summarize',
      request: { payload: { model: 'openai/gpt-4o-mini', messages: [msgs[0]] } },
      response: { payload: { status: 'completed', output: [{ type: 'function_call', call_id: 'call_chat_1', name: 'bash', arguments: '{"command":"cat README.md"}' }] } },
    },
    {
      span_id: 'ex_c2',
      trace_id: 'turn_c1',
      session_id: 'sess_c1',
      provider: 'openrouter',
      route: '/v1/chat/completions',
      timestamp: '2026-12-08T00:00:02.000Z',
      completed_at: '2026-12-08T00:00:03.000Z',
      promptTitle: 'Inspect README and summarize',
      request: { payload: { model: 'openai/gpt-4o-mini', messages: msgs } },
      response: { payload: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Summary.' }] }] } },
    },
  ];
  const db = { exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [], snapshotsForCalls: async () => new Map() };
  const [trace] = await readTraces(db, { includeHistory: true });
  const resultEvent = trace.events.find((e) => e.title === 'Tool result: bash');
  assert.ok(resultEvent, 'role:tool mapped back to Tool result: bash');
  assert.equal(JSON.parse(resultEvent.raw).call_id, 'call_chat_1');
  const toolEv = trace.evidence.find((item) => item.exchange_id === 'ex_c2' && item.kind === 'tool result');
  assert.ok(toolEv);
  assert.equal(toolEv.call_id, 'call_chat_1');
  assert.equal(toolEv.source_call.name, 'bash');
});

test('readTraces classifies tool_call items carrying nested function.name and attributes results properly', async () => {
  const rows = [
    {
      span_id: 'ex_fn_1',
      trace_id: 'turn_fn_1',
      session_id: 'sess_fn_1',
      provider: 'openai',
      route: '/v1/responses',
      timestamp: '2026-12-11T09:00:00.000Z',
      completed_at: '2026-12-11T09:00:01.000Z',
      promptTitle: 'Run tests and inspect README',
      request: { payload: { model: 'gpt-5', input: [{ role: 'user', content: 'Run tests and inspect README' }] } },
      response: {
        payload: {
          status: 'completed',
          output: [{ id: 'call_nested_1', type: 'tool_call', function: { name: 'Bash', arguments: '{"command":"npm test"}' } }],
        },
      },
    },
    {
      span_id: 'ex_fn_2',
      trace_id: 'turn_fn_1',
      session_id: 'sess_fn_1',
      provider: 'openai',
      route: '/v1/responses',
      timestamp: '2026-12-11T09:00:02.000Z',
      completed_at: '2026-12-11T09:00:03.000Z',
      promptTitle: 'Run tests and inspect README',
      request: {
        payload: {
          model: 'gpt-5',
          input: [
            { role: 'user', content: 'Run tests and inspect README' },
            { id: 'call_nested_1', type: 'tool_call', function: { name: 'Bash', arguments: '{"command":"npm test"}' } },
            { type: 'function_call_output', call_id: 'call_nested_1', output: 'All tests passed' },
          ],
        },
      },
      response: { payload: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Tests passed.' }] }] } },
    },
  ];
  const db = { exchangeRows: async () => rows, divergence: async () => [], descendants: async () => [], snapshotsForCalls: async () => new Map() };
  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.callVerifications[0].name, 'Bash');
  assert.equal(trace.callVerifications[0].kind, 'command');
  assert.equal(trace.callVerifications[0].category, 'test');
  assert.equal(trace.callVerifications[0].proposed, 'npm test');
  assert.ok(trace.events.some((e) => e.title === 'Tool result: Bash'));
  const toolEv = trace.evidence.find((item) => item.exchange_id === 'ex_fn_2' && item.kind === 'tool result');
  assert.ok(toolEv);
  assert.equal(toolEv.source_call.name, 'Bash');
  assert.equal(toolEv.source_call.arguments, '{"command":"npm test"}');
});

function claimRows(sandbox, callName, callArguments, answer) {
  const request = { payload: { model: 'test', input: [] } };
  return [
    { span_id: 'first', trace_id: 'trace', session_id: sandbox, provider: 'test', timestamp: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:00:01Z', promptTitle: 'edit', request,
      response: { payload: { output: [{ type: 'function_call', call_id: 'call', name: callName, arguments: callArguments }] } } },
    { span_id: 'second', trace_id: 'trace', session_id: sandbox, provider: 'test', timestamp: '2026-01-01T00:00:03Z',
      completed_at: '2026-01-01T00:00:04Z', promptTitle: 'edit', request,
      response: { payload: { output: [{ type: 'message', content: answer }] } } },
  ];
}

function claimDb(rows, targets, extra = {}) {
  return {
    exchangeRows: async () => rows,
    divergence: async () => [],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map([['call', { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/other.js' }] }]]),
    fileTargetsForCalls: async () => new Map([['call', targets]]),
    ...extra,
  };
}

const claimTarget = (overrides = {}) => ({
  id: 'target', target_role: 'target', supplied_path: null, observed_path: '/workspace/src/app.js',
  base_path: null, resolution_status: 'runtime_resolved', syscall_name: 'creat', outcome: 'succeeded',
  exit_received_at_ms: Date.parse('2026-01-01T00:00:01.500Z'), ...overrides,
});

const SANDBOX_ID = 'rtp-' + 'a'.repeat(32);

test('runtime file evidence clears a matching claim but does not contradict another path', async () => {
  const rows = claimRows(SANDBOX_ID, 'Bash', '{}', 'Updated `src/app.js`.');
  let [trace] = await readTraces(claimDb(rows, [claimTarget()]), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
  [trace] = await readTraces(claimDb(rows, [claimTarget({ observed_path: '/workspace/src/other.js' })]), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('runtime evidence matches the claim operation and is gated by the syscall exit time', async () => {
  const remove = claimRows(SANDBOX_ID, 'Bash', '{}', 'Removed `src/app.js`.');
  let [trace] = await readTraces(claimDb(remove, [claimTarget({ syscall_name: 'unlink' })]), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
  [trace] = await readTraces(claimDb(remove, [claimTarget({ syscall_name: 'unlink', exit_received_at_ms: Date.parse('2026-01-01T00:00:05Z') })]), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);

  const update = claimRows(SANDBOX_ID, 'Bash', '{}', 'Updated `src/app.js`.');
  [trace] = await readTraces(claimDb(update, [claimTarget({ syscall_name: 'unlink' })]), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

test('openat write intent and rename destinations come from the recorded syscall, not the name alone', async () => {
  const openat = (flags) => claimTarget({
    syscall_name: 'openat', observed_path: '/workspace/output.txt',
    arguments_json: JSON.stringify({ dirfd: -100, fd_path: '/workspace', pathname: 'output.txt', flags, mode: 438 }),
  });
  const rows = claimRows(SANDBOX_ID, 'Bash', '{}', 'Updated `output.txt`.');

  // 577 = O_WRONLY|O_CREAT|O_TRUNC, the flags strace records for `printf >`.
  let [trace] = await readTraces(claimDb(rows, [openat(577)]), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);

  // O_RDONLY is a read, so it cannot clear the claim.
  [trace] = await readTraces(claimDb(rows, [openat(0)]), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'output.txt', observedSnapshots: 1 }]);

  // A rename destination is the new file; the source role is a delete.
  const moved = claimRows(SANDBOX_ID, 'Bash', '{}', 'Updated `src/app.js`.');
  [trace] = await readTraces(claimDb(moved, [claimTarget({ syscall_name: 'renameat2', target_role: 'destination' })]), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
});

test('runtime evidence does not turn an unrecognized claim form into a warning', async () => {
  const rows = claimRows(SANDBOX_ID, 'Bash', '{}', 'Updated `src\\app.js`.');
  const [trace] = await readTraces(claimDb(rows, [claimTarget({ observed_path: '/workspace/src/other.js' })]), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
});

test('native write evidence needs a captured successful result', async () => {
  const rows = claimRows(SANDBOX_ID, 'Write', JSON.stringify({ file_path: 'src/app.js' }), 'Updated `src/app.js`.');
  const db = (result) => claimDb(rows, [], {
    toolCallContexts: async () => new Map([['call', { tool_name: 'Write', args: { file_path: 'src/app.js' }, result }]]),
  });

  let [trace] = await readTraces(db({ is_error: false, content: 'The file has been updated successfully.' }), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);

  [trace] = await readTraces(db(null), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);

  [trace] = await readTraces(db({ is_error: true }), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'src/app.js', observedSnapshots: 1 }]);
});

// The review's false positive: a snapshot for src/app.js must count for a
// claim that names only app.js, and the same whole-segment rule applies to
// native and runtime representations of that write.
const snapshotOf = (path) => async () => new Map([['call', {
  taken_at: '2026-01-01T00:00:02Z', changes: [{ path }],
}]]);

test('a snapshot of src/app.js suppresses a claim for app.js through readTraces', async () => {
  const rows = claimRows(SANDBOX_ID, 'Write', '{}', 'Updated `app.js`.');
  const [trace] = await readTraces(claimDb(rows, [], { snapshotsForCalls: snapshotOf('src/app.js') }), { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
});

test('a native Edit of src/app.js suppresses a claim for app.js through readTraces', async () => {
  const rows = claimRows(SANDBOX_ID, 'Edit', JSON.stringify({ file_path: 'src/app.js' }), 'Updated `app.js`.');
  const db = claimDb(rows, [], {
    snapshotsForCalls: snapshotOf('src/other.js'),
    toolCallContexts: async () => new Map([['call', {
      tool_name: 'Edit', args: { file_path: 'src/app.js' },
      result: { is_error: false, content: 'The file has been updated successfully.' },
    }]]),
  });
  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
});

test('a runtime write of /workspace/src/app.js suppresses a claim for app.js through readTraces', async () => {
  const rows = claimRows(SANDBOX_ID, 'Bash', '{}', 'Updated `app.js`.');
  const db = claimDb(rows, [claimTarget()], { snapshotsForCalls: snapshotOf('src/other.js') });
  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.events.find((event) => event.title === 'Model answer').fileClaims, undefined);
});

test('a snapshot of lib/ab.js does not suppress a claim for b.js through readTraces', async () => {
  const rows = claimRows(SANDBOX_ID, 'Write', '{}', 'Updated `b.js`.');
  const [trace] = await readTraces(claimDb(rows, [], { snapshotsForCalls: snapshotOf('lib/ab.js') }), { includeHistory: true });
  assert.deepEqual(trace.events.find((event) => event.title === 'Model answer').fileClaims,
    [{ path: 'b.js', observedSnapshots: 1 }]);
});
