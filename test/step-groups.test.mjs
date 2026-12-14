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
  assert.deepEqual(gemRead.targets, ['/workspace/src/server.ts']);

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

test('groupSteps keeps distinct read and edit paths separate even with matching basenames or prefixes', () => {
  for (const name of ['Read', 'Edit', 'Write', 'Bash']) {
    const paths = ['client/index.ts', 'server/index.ts', 'server/Index.ts', 'server/index.tsx', 'server/index.tsx'];
    const trace = mkTrace(paths.map((path, i) => ({
      call_id: 'r' + i, exchange_id: 'ex_1', name, kind: 'file', category: name === 'Bash' ? 'read' : name.toLowerCase(),
      args: name === 'Bash' ? { command: 'cat ' + path } : { file_path: path },
    })));
    assert.deepEqual(stepGroups.groupSteps(trace, trace.callVerifications).map(g => g.calls.length), [1, 1, 1, 2], name);
  }
});

test('shell punctuation preserves grouping and avoids duplicate or empty displayed names', () => {
  const commands = ["sed -n '1,40p' src/a.ts; echo ---", "sed -n '40,80p' src/a.ts"];
  const trace = mkTrace(commands.map((command, i) => ({ call_id: `s${i}`, exchange_id: 'ex_1', name: 'Bash', kind: 'command', category: 'read', args: { command } })));
  assert.deepEqual(stepGroups.groupSteps(trace, trace.callVerifications).map(g => g.calls.length), [2]);
  const classify = command => stepGroups.classify({ name: 'Bash', kind: 'command' }, { command });
  assert.deepEqual(classify('(cat src/a.ts)').targets, ['src/a.ts']);
  assert.deepEqual(classify('cat client/index.ts server/index.ts').display, ['index.ts']);
  assert.deepEqual(classify('cat src/a.ts; cd /').display, ['a.ts']);
});
