import { test } from 'node:test';
import assert from 'node:assert/strict';

test('ambiguous file fact stays visible without linking to one call', async (t) => {
  const { createServer } = await import('vite');
  const { fileURLToPath } = await import('node:url');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const server = await createServer({
    configFile: fileURLToPath(new URL('../dashboard/vite.config.mjs', import.meta.url)),
    server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true }, logLevel: 'silent',
  });
  t.after(() => server.close());
  const { FileFactRow, factChips } = await server.ssrLoadModule('/app/sandbox-activity.tsx');
  const fact = {
    id: 'ambiguous', at: 1_700_000_000, count: 1, first_ns: '1', pid: null,
    process_start_ns: null, process: null, command: null, call_id: null,
    path: 'shared.txt', guard: 'project', effect: 'changed', certainty: 'one_of',
    basis: { candidates: [{ pid: 6, process: 'python3.11', call_id: 'first' },
                          { pid: 8, process: 'python3.11', call_id: 'second' }] },
  };
  const activity = { files: [fact], network: [], packages: [], lookups: [], bulk: [], identity: [] };
  const chips = factChips(activity);
  assert.equal(chips.byCall.size, 0);
  assert.equal(chips.byProcess.size, 0);

  const calls = [];
  const row = renderToStaticMarkup(createElement('table', null, createElement('tbody', null,
    createElement(FileFactRow, { fact, stepFor: (id) => { calls.push(id); return null; }, onOpenCall: () => {} }))));
  assert.deepEqual(calls, [null]);
  assert.match(row, /shared\.txt/);
  assert.match(row, /Changed/);
  assert.match(row, /one of several/);
  assert.match(row, /Possible writers: python3\.11 \(call first\), python3\.11 \(call second\)/);
  assert.doesNotMatch(row, /Open the step/);
});
