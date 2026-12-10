import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS } from '../src/agents.mjs';
import { paths } from '../src/paths.mjs';
import { callCategory } from '../proxy/call-category.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { HIDDEN_FROM_HERMES, hermesArgs, hermesEnv } from '../proxy/hermes-config.mjs';
import { providerConfig } from '../proxy/providers.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

test('hermes is registered cleanly with isolated /opt/env/hermes venv', () => {
  assert.deepEqual(AGENTS.hermes, { name: 'Hermes Agent', command: 'hermes chat' });
  assert.ok(paths.hermes.endsWith('/proxy/hermes.mjs'));
  const agentsJson = JSON.parse(readFileSync(new URL('../worker/sandbox/agents.json', import.meta.url), 'utf8'));
  assert.match(agentsJson.hermes, /^\d+\.\d+\.\d+/);
  const dockerfile = readFileSync(new URL('../worker/sandbox/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /ARG HERMES_VERSION=/);
  assert.match(dockerfile, /python3 -m venv \/opt\/env\/hermes/);
  assert.match(dockerfile, /"hermes-agent==\$\{HERMES_VERSION\}"/);
  assert.match(dockerfile, /ln -sf \/opt\/env\/hermes\/bin\/hermes \/usr\/local\/bin\/hermes/);
});

test('hermesEnv strips real provider keys and configures proxy routing', () => {
  const dirty = {
    PATH: '/usr/bin',
    OPENROUTER_API_KEY: 'sk-or-secret',
    RAYTRACE_API_KEY: 'rt-secret',
    OPENAI_API_KEY: 'sk-openai-secret',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    GEMINI_API_KEY: 'gem-secret',
    GOOGLE_API_KEY: 'goog-secret',
  };
  const clean = hermesEnv(dirty, 'local_tok_123', '8799');
  for (const key of HIDDEN_FROM_HERMES) {
    if (key === 'OPENAI_API_KEY') assert.equal(clean[key], 'local_tok_123');
    else assert.equal(key in clean, false);
  }
  assert.equal(clean.OPENAI_BASE_URL, 'http://127.0.0.1:8799/v1');
  assert.equal(clean.HERMES_INFERENCE_PROVIDER, 'custom');

  const config = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or-v1-test' });
  const args = hermesArgs(config, ['-q', 'Fix bug'], '8799');
  assert.deepEqual(args.slice(0, 5), ['chat', '--provider', 'custom', '--base-url', 'http://127.0.0.1:8799/v1']);
  assert.ok(args.includes('-q') && args.includes('Fix bug'));
  assert.throws(() => hermesArgs(config, ['--model', 'not-a-model']), /not in/);
});

test('callCategory maps Hermes Agent tool names accurately', () => {
  assert.equal(callCategory('terminal', '{"command":"pytest -q"}').category, 'test');
  assert.equal(callCategory('read_file', '{"path":"app.py"}').category, 'read');
  assert.equal(callCategory('write_file', '{"path":"app.py"}').category, 'write');
  assert.equal(callCategory('patch', '{"path":"app.py"}').category, 'edit');
  assert.equal(callCategory('search_files', '{"query":"TODO"}').category, 'search');
  assert.equal(callCategory('web_extract', '{"url":"https://example.com"}').category, 'web');
  assert.equal(callCategory('delegate_task', '{"goal":"check"}').category, 'delegate');
  assert.equal(callCategory('todo', '{"items":[]}').category, 'plan');
});

test('sandbox bridge relays /raytace/hermes requests and records tool calls in evidence.db', { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-hermes-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  let mockProxy;
  let bridge;
  t.after(async () => {
    await Promise.all([mockProxy, bridge].map((s) => new Promise((r) => {
      if (!s) return r();
      s.closeAllConnections?.();
      s.close(r);
    })));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sid = 'rtp-' + 'abcd1234'.repeat(4);
  const tok = 'htok_' + 'h'.repeat(44);
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'hbox', token: tok, created: '2026-12-10T00:00:00.000Z' } }));

  let capturedSessionId = null;
  mockProxy = createServer(async (req, res) => {
    capturedSessionId = req.headers['x-raytace-session-id'];
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const payload = {
      id: 'chatcmpl_h1',
      object: 'chat.completion',
      model: reqBody.model,
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: 'Running tests.',
          tool_calls: [{ id: 'call_h1', type: 'function', function: { name: 'terminal', arguments: '{"command":"npm test"}' } }],
        },
      }],
      usage: { prompt_tokens: 42, completion_tokens: 18 },
    };
    store.recordExchange({
      session_id: sid,
      session_started_at: String(req.headers['x-raytace-session-started-at']),
      trace_id: 'turn_hermes',
      span_id: 'ex_h1',
      timestamp: '2026-12-10T00:00:01.000Z',
      completed_at: '2026-12-10T00:00:02.000Z',
      provider: 'openai',
      route: req.url,
      method: req.method,
      request: { payload: reqBody },
      response: { status: 200, payload },
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  mockProxy.listen(0, '127.0.0.1');
  await once(mockProxy, 'listening');
  const proxyUrl = `http://127.0.0.1:${mockProxy.address().port}`;
  bridge = startSandboxBridge({ dataDir: dir, port: 0, proxyUrl, ingest: async () => ({ status: 200, body: {} }) });
  await once(bridge, 'listening');

  const response = await fetch(`http://127.0.0.1:${bridge.address().port}/raytace/hermes/${tok}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user-key', 'x-raytace-session-id': 'spoofed' },
    body: JSON.stringify({ model: 'hermes-test', messages: [{ role: 'user', content: 'Run npm test' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(capturedSessionId, sid);

  const traces = await readTraces(store, { includeHistory: true });
  const calls = traces[0]?.callVerifications ?? [];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'terminal');
  assert.equal(calls[0].call_id, 'call_h1');
});
