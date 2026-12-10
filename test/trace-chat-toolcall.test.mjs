import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readTraces } from '../proxy/trace-view.mjs';
import { callArgs, classify, groupSteps } from '../dashboard/app/step-groups.ts';

test('readTraces preserves nested tool_call function names, file kinds, categories, and proposed targets', async () => {
  const rows = [
    {
      span_id: 'ex_1',
      trace_id: 'turn_1',
      session_id: 'sess_1',
      provider: 'openrouter',
      timestamp: '2026-12-10T10:00:00.000Z',
      completed_at: '2026-12-10T10:00:01.000Z',
      promptTitle: 'Read files',
      request: { payload: { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'Read src/app.ts' }] } },
      response: {
        payload: {
          status: 'completed',
          output: [
            { type: 'tool_call', id: 'call_nested_1', function: { name: 'Read', arguments: '{"path":"src/app.ts"}' } },
            { type: 'tool_call', id: 'call_nested_2', function: { name: 'Read', arguments: '{"path":"src/app.ts"}' } },
          ],
        },
      },
    },
  ];
  const db = {
    exchangeRows: async () => rows,
    divergence: async () => [],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
  };

  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.callVerifications.length, 2);
  const [first] = trace.callVerifications;
  assert.equal(first.name, 'Read');
  assert.equal(first.kind, 'file');
  assert.equal(first.category, 'read');
  assert.equal(first.status, 'in_agent');
  assert.equal(first.proposed, 'src/app.ts');

  const extracted = callArgs(trace, first);
  assert.deepEqual(extracted, { path: 'src/app.ts' });
  const classified = classify(first, extracted);
  assert.equal(classified.kind, 'read');
  assert.deepEqual(classified.targets, ['app.ts']);
  assert.equal(groupSteps(trace, trace.callVerifications).length, 1);
});

test('step grouping and dashboard views guard missing call names', () => {
  const unnamed = {
    call_id: 'call_x',
    exchange_id: 'ex_x',
    name: undefined,
    kind: 'command',
    verified: false,
    output_index: 0,
  };
  assert.doesNotThrow(() => classify(unnamed, {}));
  assert.doesNotThrow(() => groupSteps({ id: 't', title: 't', startedAt: '', events: [], requests: [], callVerifications: [] }, [unnamed]));

  const toolCallsSource = readFileSync(new URL('../dashboard/app/tool-calls-view.tsx', import.meta.url), 'utf8');
  const execTableSource = readFileSync(new URL('../dashboard/app/execution-table.tsx', import.meta.url), 'utf8');
  assert.match(toolCallsSource, /const name = call\.name \|\| 'tool'/);
  assert.match(execTableSource, /const raw = String\(text \?\? ''\)/);
});
