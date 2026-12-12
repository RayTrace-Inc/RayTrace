import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

let server;
let stepGroups;

before(async () => {
  server = await createServer({
    configFile: fileURLToPath(new URL('../dashboard/vite.config.mjs', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    logLevel: 'silent',
  });
  stepGroups = await server.ssrLoadModule('/app/step-groups.ts');
});

after(async () => {
  await server?.close();
});

const mkTrace = (calls, results = []) => ({
  id: 'turn_1',
  title: 'Inspect files',
  startedAt: '2026-12-10T11:00:00.000Z',
  requests: [{ id: 'ex_1', model: 'claude-sonnet-4-5', startedAt: '2026-12-10T11:00:00.000Z', completedAt: null, input: 100, output: 20, cost: 0.001, durationMs: 500 }],
  events: [
    ...calls.map((c, index) => ({
      kind: c.kind,
      title: `Tool call: ${c.name}`,
      detail: '',
      time: '2026-12-10T11:00:00.000Z',
      exchange_id: c.exchange_id,
      output_index: index,
      raw: JSON.stringify({ call_id: c.call_id, name: c.name, input: c.args }),
    })),
    ...results.map((r) => ({
      kind: 'tool',
      title: `Tool result: ${r.name}`,
      detail: '',
      time: '2026-12-10T11:00:01.000Z',
      raw: JSON.stringify({ call_id: r.call_id, output: r.output ?? 'ok', ...(r.is_error ? { is_error: true } : {}) }),
    })),
  ],
  callVerifications: calls.map((c, index) => ({
    call_id: c.call_id,
    exchange_id: c.exchange_id,
    output_index: index,
    name: c.name,
    kind: c.kind,
    category: c.category,
    proposed: c.proposed ?? null,
    verified: false,
  })),
});

test('groupSteps collapses consecutive OpenCode read (filePath) and grep calls into groups', () => {
  const calls = [
    { call_id: 'r1', exchange_id: 'ex_1', name: 'read', kind: 'file', category: 'read', args: { filePath: 'src/app.ts', offset: 1 } },
    { call_id: 'r2', exchange_id: 'ex_1', name: 'read', kind: 'file', category: 'read', args: { filePath: 'src/app.ts', offset: 81 } },
    { call_id: 'g1', exchange_id: 'ex_1', name: 'grep', kind: 'file', category: 'search', args: { pattern: 'timeout', path: 'src/' } },
    { call_id: 'g2', exchange_id: 'ex_1', name: 'grep', kind: 'file', category: 'search', args: { pattern: 'timeout', path: 'proxy/' } },
  ];
  const trace = mkTrace(calls);
  const groups = stepGroups.groupSteps(trace, trace.callVerifications);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].calls.length, 2);
  assert.equal(groups[0].kind, 'read');
  assert.equal(stepGroups.groupSummary(groups[0], trace).label, 'Read app.ts 2 times');
  assert.equal(groups[1].calls.length, 2);
  assert.equal(groups[1].kind, 'search');
  assert.equal(stepGroups.groupSummary(groups[1], trace).label, 'Searched 2 times for timeout');
});

test('classify supports Gemini dir_path/absolute_path, Hermes read_file/search_files/terminal, and Codex array command via proposed', () => {
  const gemSearch = stepGroups.classify(
    { call_id: 'c1', exchange_id: 'ex_1', name: 'Grep', kind: 'file', verified: false },
    { pattern: 'auth_token', dir_path: '/' },
  );
  assert.deepEqual(gemSearch, { kind: 'search', targets: ['authtoken'], display: ['auth_token'], wide: true });

  const gemRead = stepGroups.classify(
    { call_id: 'c2', exchange_id: 'ex_1', name: 'Read', kind: 'file', verified: false },
    { absolute_path: '/workspace/src/server.ts' },
  );
  assert.equal(gemRead.kind, 'read');
  assert.deepEqual(gemRead.targets, ['server.ts']);

  const hermesSearch = stepGroups.classify(
    { call_id: 'c3', exchange_id: 'ex_1', name: 'search_files', kind: 'command', verified: false },
    { query: 'timeoutMs', path: 'proxy' },
  );
  assert.equal(hermesSearch.kind, 'search');
  assert.deepEqual(hermesSearch.targets, ['timeoutms']);

  const shellArray = stepGroups.classify(
    { call_id: 'c4', exchange_id: 'ex_1', name: 'shell', kind: 'command', verified: false, proposed: 'rg timeout src' },
    { command: ['bash', '-lc', 'rg timeout src'] },
  );
  assert.equal(shellArray.kind, 'search');
  assert.deepEqual(shellArray.targets, ['timeout']);
});

test('callArgs and groupSteps extract nested function.arguments on type=tool_call items', () => {
  const trace = {
    id: 'turn_nested',
    title: 'Inspect files',
    startedAt: '2026-12-11T10:00:00.000Z',
    requests: [{ id: 'ex_1', model: 'gpt-5', startedAt: '2026-12-11T10:00:00.000Z', completedAt: null, input: 100, output: 20, cost: 0.001, durationMs: 500 }],
    events: [
      { kind: 'file', title: 'Tool call: read', detail: '', time: '2026-12-11T10:00:00.000Z', exchange_id: 'ex_1', output_index: 0,
        raw: JSON.stringify({ id: 'call_1', type: 'tool_call', function: { name: 'read', arguments: JSON.stringify({ filePath: 'src/app.ts', offset: 1 }) } }) },
      { kind: 'file', title: 'Tool call: read', detail: '', time: '2026-12-11T10:00:00.000Z', exchange_id: 'ex_1', output_index: 1,
        raw: JSON.stringify({ id: 'call_2', type: 'tool_call', function: { name: 'read', arguments: JSON.stringify({ filePath: 'src/app.ts', offset: 80 }) } }) },
    ],
    callVerifications: [
      { call_id: 'call_1', exchange_id: 'ex_1', output_index: 0, name: 'read', kind: 'file', category: 'read', proposed: null, verified: false },
      { call_id: 'call_2', exchange_id: 'ex_1', output_index: 1, name: 'read', kind: 'file', category: 'read', proposed: null, verified: false },
    ],
  };
  assert.deepEqual(stepGroups.callArgs(trace, trace.callVerifications[0]), { filePath: 'src/app.ts', offset: 1 });
  const groups = stepGroups.groupSteps(trace, trace.callVerifications);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].calls.length, 2);
  assert.equal(stepGroups.groupSummary(groups[0], trace).label, 'Read app.ts 2 times');
});
