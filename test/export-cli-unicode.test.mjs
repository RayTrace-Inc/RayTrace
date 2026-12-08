import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { exportCommand } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';
import { formatReport } from '../src/report.mjs';
import { tracesCommand } from '../src/traces.mjs';

const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));

function makeHomeWithUnicodeTrace(t) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-export-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dbPath = join(home, 'evidence.db');
  const store = openEvidenceStore(dbPath, { redaction: { enabled: false } });
  let turnId;
  try {
    const emojiPrompt = `${'a'.repeat(94)}🚀 more text beyond ninety-six chars`;
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_unicode_1',
      trace_id: 'ex_unicode_1',
      session_id: 'sess_unicode',
      session_started_at: '2026-12-08T00:00:00Z',
      provider: 'anthropic',
      route: '/v1/messages',
      method: 'POST',
      timestamp: '2026-12-08T00:00:01Z',
      completed_at: '2026-12-08T00:00:02Z',
      metrics: { cost: 0.001, input_tokens: 10, output_tokens: 5 },
      request: { headers: {}, bytes: 10, sha256: 'req1', payload: { model: 'claude-sonnet-4-5', input: [{ role: 'user', type: 'message', content: emojiPrompt }] } },
      response: { status: 200, headers: {}, bytes: 10, sha256: 'res1', payload: { output: [{ type: 'message', content: 'Done.' }] } },
    });
    turnId = store.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_unicode_1').turn_id;
  } finally {
    store.close();
  }
  return { home, dbPath, turnId };
}

test('RT-BUG-017: CLI export accepts case-insensitive --format and rejects empty --output', (t) => {
  const { home, turnId } = makeHomeWithUnicodeTrace(t);

  const jsonRes = spawnSync(process.execPath, [CLI, 'export', turnId, '--format', 'JSON'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.ifError(jsonRes.error);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  assert.equal(JSON.parse(jsonRes.stdout).trace.id, turnId);

  const emptyOut = spawnSync(process.execPath, [CLI, 'export', turnId, '--output', ''], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.ifError(emptyOut.error);
  assert.equal(emptyOut.status, 2);
  assert.equal(emptyOut.stdout, '');
  assert.match(emptyOut.stderr, /--output/i);
});

test('RT-BUG-017: exportCommand rejects whitespace/empty output programmatically', async () => {
  await assert.rejects(() => exportCommand('turn_1', { output: '   ' }), /output/i);
});

test('RT-BUG-017: truncation in HTML export, PR report, and traces preserves valid UTF-16 surrogate pairs', (t) => {
  const { dbPath } = makeHomeWithUnicodeTrace(t);

  // Title cut at 80: 79 ASCII chars + 🚀 puts high surrogate at index 79.
  const html = formatTraceHtml({
    id: 'turn_surrogate',
    title: `${'a'.repeat(79)}🚀 trailing`,
    promptRaw: `${'b'.repeat(19_999)}🚀 rest`,
    requests: [],
    events: [],
    callVerifications: [],
  });
  assert.equal(html.isWellFormed(), true, 'HTML export must not contain unpaired UTF-16 surrogates');

  // PR report oneLine cuts at 200 (COMMAND_CHARS) / 120: put 🚀 across index 198-199.
  const report = formatReport({
    id: 'turn_surrogate',
    status: 'completed',
    model: 'claude-sonnet-4-5',
    requests: [],
    callVerifications: [{ kind: 'command', name: 'Bash', proposed: `echo ${'x'.repeat(193)}🚀end`, verified: true, exit_code: 0 }],
  });
  assert.equal(report.isWellFormed(), true, 'PR report must not contain unpaired UTF-16 surrogates');

  // tracesCommand title oneLine(120) / oneLine(100): put 🚀 across index 118-119.
  const store = openEvidenceStore(dbPath, { redaction: { enabled: false } });
  try {
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_unicode_120',
      trace_id: 'ex_unicode_120',
      session_id: 'sess_unicode_120',
      session_started_at: '2026-12-08T00:00:10Z',
      provider: 'anthropic',
      route: '/v1/messages',
      method: 'POST',
      timestamp: '2026-12-08T00:00:11Z',
      completed_at: '2026-12-08T00:00:12Z',
      metrics: { cost: 0.001 },
      request: { headers: {}, bytes: 10, sha256: 'req2', payload: { model: 'claude-sonnet-4-5', input: [{ role: 'user', type: 'message', content: `${'c'.repeat(118)}🚀 tail` }] } },
      response: { status: 200, headers: {}, bytes: 10, sha256: 'res2', payload: { output: [] } },
    });
  } finally {
    store.close();
  }
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const out = tracesCommand({ dbPath, json: true, boxes: {} });
    for (const item of out.traces) {
      assert.equal(item.title.isWellFormed(), true, 'Trace title must not contain unpaired UTF-16 surrogates');
    }
  } finally {
    console.log = origLog;
  }
});
