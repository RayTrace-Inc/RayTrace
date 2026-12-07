import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATASET_SCHEMA_VERSION, buildDatasetRecords, exportDatasetCommand } from '../src/dataset-export.mjs';

function makeTrace(overrides = {}) {
  return {
    id: 'turn_1',
    startedAt: '2026-12-05T10:00:00.000Z',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    claimFlags: [],
    events: [
      {
        exchange_id: 'ex_1',
        output_index: 0,
        title: 'Tool call: Bash',
        raw: JSON.stringify({
          call_id: 'call_shared',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'npm test' }),
          content: [{ type: 'text', text: 'Running unit tests now.' }],
        }),
      },
      {
        exchange_id: 'ex_1',
        output_index: 1,
        title: 'Model answer',
        raw: JSON.stringify({ content: [{ type: 'text', text: 'Tests passed and updated app.js.' }] }),
        fileClaims: [{ path: 'app.js' }],
        testClaims: [],
      },
      {
        exchange_id: 'ex_2',
        output_index: 0,
        title: 'Tool call: Bash',
        raw: JSON.stringify({
          call_id: 'call_shared',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'npm run lint' }),
        }),
      },
    ],
    callVerifications: [
      {
        call_id: 'call_shared',
        exchange_id: 'ex_1',
        output_index: 0,
        name: 'Bash',
        kind: 'command',
        category: 'test',
        proposed: 'npm test',
        description: 'Run npm test',
        status: 'failed',
        exit_code: 1,
        signal: null,
        kernel_confirmed: true,
        command: 'npm test',
        descendants: [{ command: 'node --test', exit_code: 1 }],
        snapshot: {
          changes: [
            { path: 'src/index.mjs', status: 'M' },
            { path: 'old.mjs', status: 'D' },
          ],
        },
        network: ['registry.npmjs.org'],
        file_violations: [{ action: 'warn', rule: '**/.env*', path: '/workspace/.env' }],
      },
      {
        call_id: 'call_shared',
        exchange_id: 'ex_2',
        output_index: 0,
        name: 'Bash',
        kind: 'command',
        proposed: 'npm run lint',
        status: 'completed',
        exit_code: 0,
        kernel_confirmed: true,
      },
    ],
    ...overrides,
  };
}

test('buildDatasetRecords scopes arguments by (exchange_id, call_id) and claims by (exchange_id, output_index)', () => {
  const [first, second] = buildDatasetRecords(makeTrace({
    claimFlags: [{ exchange_id: null, summary: 'Trace-wide flag without step position' }],
  }));
  assert.equal(first.schema_version, DATASET_SCHEMA_VERSION);
  assert.equal(first.trace_id, 'turn_1');
  assert.equal(first.call_id, 'call_shared');
  assert.equal(first.provider, 'anthropic');
  assert.deepEqual(first.call.arguments, { command: 'npm test' });
  assert.deepEqual(second.call.arguments, { command: 'npm run lint' });
  assert.equal(first.call.model_intent, 'Running unit tests now.');
  assert.equal(first.observed.exit_code, 1);
  assert.equal(first.observed.processes.length, 2);
  assert.deepEqual(first.observed.files, { written: ['src/index.mjs'], deleted: ['old.mjs'] });
  assert.deepEqual(first.observed.network, ['registry.npmjs.org']);
  assert.equal(first.labels.executed, true);
  assert.equal(first.labels.succeeded, false);
  assert.equal(first.labels.risk_level, 'low');
  // Model-answer claim at (ex_1, output_index: 1) and positionless claim must not attach to tool call at output_index: 0.
  assert.equal(first.labels.claimed_without_happening, false);
  assert.deepEqual(first.labels.claim_flags, []);
  assert.deepEqual(first.human_labels, { correct: null, first_bad_step: null, reason: null });
});

test('buildDatasetRecords sets output_index and labels.succeeded to null when missing or inconclusive', () => {
  const trace = makeTrace({
    events: [],
    callVerifications: [
      {
        call_id: 'call_in_agent',
        exchange_id: 'ex_1',
        name: 'Read',
        kind: 'file',
        status: 'in_agent',
        exit_code: null,
      },
      {
        call_id: 'call_not_exec',
        exchange_id: 'ex_2',
        output_index: 0,
        name: 'Bash',
        kind: 'command',
        status: 'not_executed',
        exit_code: null,
      },
    ],
  });
  const [inAgent, notExec] = buildDatasetRecords(trace);
  assert.equal(inAgent.output_index, null);
  assert.equal(inAgent.labels.executed, null);
  assert.equal(inAgent.labels.succeeded, null);
  assert.equal(notExec.output_index, 0);
  assert.equal(notExec.labels.executed, false);
  assert.equal(notExec.labels.succeeded, null);
  assert.equal(notExec.labels.risk_level, 'low');
});

test('exportDatasetCommand filters by --since and --provider, redacts secrets, and writes JSONL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-dataset-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const secret = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
  const traces = [
    makeTrace({
      id: 'turn_old',
      startedAt: '2026-11-01T00:00:00.000Z',
      provider: 'openai',
    }),
    makeTrace({
      id: 'turn_new',
      startedAt: '2026-12-06T12:00:00.000Z',
      provider: 'anthropic',
      callVerifications: [
        {
          call_id: 'call_secret',
          exchange_id: 'ex_1',
          output_index: 0,
          name: 'Bash',
          kind: 'command',
          proposed: `curl -H "Authorization: Bearer ${secret}" https://api.example.com`,
          status: 'completed',
          exit_code: 0,
          kernel_confirmed: true,
          file_violations: [{ action: 'deny', rule: '~/.ssh/**', path: '/home/node/.ssh/id_rsa' }],
        },
      ],
    }),
  ];

  const outFile = join(dir, 'dataset.jsonl');
  const content = await exportDatasetCommand(
    { since: '2026-12-01', provider: 'Anthropic', output: outFile },
    { traces, env: {} },
  );

  const lines = readFileSync(outFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(content.trim(), lines[0]);
  assert.equal(lines[0].includes(secret), false, 'secret must be redacted');
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.trace_id, 'turn_new');
  assert.equal(parsed.provider, 'anthropic');
  assert.equal(parsed.labels.succeeded, true);
  assert.equal(parsed.labels.risk_level, 'high');

  await assert.rejects(
    exportDatasetCommand({ output: outFile }, { traces, env: {} }),
    /Refusing to overwrite/,
  );

  await assert.rejects(
    exportDatasetCommand({ since: 'not-a-date' }, { traces, env: {} }),
    /Invalid --since/,
  );

  const written = [];
  await exportDatasetCommand(
    { traceId: 'turn_old' },
    { traces, env: {}, stdout: { write: (chunk) => written.push(chunk) } },
  );
  const outLines = written.join('').trim().split('\n');
  assert.equal(outLines.length, 2);
  assert.equal(JSON.parse(outLines[0]).trace_id, 'turn_old');
});
