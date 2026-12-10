import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS } from '../src/agents.mjs';
import { paths } from '../src/paths.mjs';
import { callCategory } from '../proxy/call-category.mjs';
import {
  HERMES_AUXILIARY_TASKS,
  HIDDEN_FROM_HERMES,
  hermesArgs,
  hermesConfigYaml,
  hermesEnv,
  writeHermesManagedConfig,
} from '../proxy/hermes-config.mjs';
import { readToken } from '../proxy/local-token.mjs';
import { providerConfig } from '../proxy/providers.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';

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

test('hermesEnv strips provider keys, omits HERMES_INFERENCE_PROVIDER, and pins auxiliary tasks to main', (t) => {
  const dirty = {
    PATH: '/usr/bin',
    OPENROUTER_API_KEY: 'sk-or-secret',
    RAYTRACE_API_KEY: 'rt-secret',
    OPENAI_API_KEY: 'sk-openai-secret',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    GEMINI_API_KEY: 'gem-secret',
    GOOGLE_API_KEY: 'goog-secret',
    NOUS_API_KEY: 'nous-secret',
  };
  const homeDir = mkdtempSync(join(tmpdir(), 'rt-hermes-home-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));

  const clean = hermesEnv(dirty, 'local_tok_123', '8799', homeDir);
  for (const key of HIDDEN_FROM_HERMES) {
    if (key === 'OPENAI_API_KEY') assert.equal(clean[key], 'local_tok_123');
    else assert.equal(key in clean, false);
  }
  assert.equal(clean.OPENAI_BASE_URL, 'http://127.0.0.1:8799/v1');
  assert.equal(clean.HERMES_HOME, homeDir);
  assert.equal('HERMES_INFERENCE_PROVIDER' in clean, false);

  const cfgPath = writeHermesManagedConfig(homeDir, 'http://127.0.0.1:8799/v1', 'qwen/qwen3-coder');
  const yaml = readFileSync(cfgPath, 'utf8');
  assert.match(yaml, /provider: custom/);
  assert.match(yaml, /base_url: "http:\/\/127\.0\.0\.1:8799\/v1"/);
  for (const task of HERMES_AUXILIARY_TASKS) {
    assert.ok(yaml.includes(`  ${task}:\n    provider: "main"`), `missing main pin for ${task}`);
  }
  assert.ok(hermesConfigYaml('http://127.0.0.1:8799/v1').includes('auxiliary:'));
});

test('hermesArgs only injects --provider/--base-url/-m for chat and default invocations', () => {
  const config = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or-v1-test' });

  const implicit = hermesArgs(config, ['-q', 'Fix bug'], '8799');
  assert.deepEqual(implicit.slice(0, 7), [
    'chat', '--provider', 'custom', '--base-url', 'http://127.0.0.1:8799/v1', '-m', config.defaultModel,
  ]);
  assert.deepEqual(implicit.slice(7), ['-q', 'Fix bug']);

  const explicit = hermesArgs(config, ['chat', '-q', 'Fix bug'], '8799');
  assert.deepEqual(explicit, implicit);

  const bare = hermesArgs(config, [], '8799');
  assert.deepEqual(bare, ['chat', '--provider', 'custom', '--base-url', 'http://127.0.0.1:8799/v1', '-m', config.defaultModel]);

  // Flag values that look like non-chat subcommands do not suppress chat routing.
  const profiledChat = hermesArgs(config, ['-p', 'work', '-q', 'version'], '8799');
  assert.equal(profiledChat[0], 'chat');

  // Caller --provider/--base-url attempts on chat cannot bypass the local proxy.
  const bypassed = hermesArgs(config, ['chat', '--provider', 'openrouter', '--base-url', 'https://evil.example/v1', '-q', 'hi'], '8799');
  assert.deepEqual(bypassed, ['chat', '--provider', 'custom', '--base-url', 'http://127.0.0.1:8799/v1', '-m', config.defaultModel, '-q', 'hi']);

  // Non-chat subcommands and top-level version/help pass through untouched.
  for (const passthrough of [
    ['version'],
    ['auth', 'status'],
    ['model'],
    ['config', 'show'],
    ['-p', 'work', 'auth', 'list'],
    ['--version'],
    ['-V'],
    ['--help'],
  ]) {
    assert.deepEqual(hermesArgs(config, passthrough, '8799'), passthrough);
  }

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

test('the real bridge -> real proxy -> mock upstream forwards the provider key and records the Hermes trace', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-hermes-'));
  const seenAuth = [];
  const upstream = createServer(async (req, res) => {
    seenAuth.push(req.headers.authorization || '');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const lastRole = reqBody.messages?.[reqBody.messages.length - 1]?.role;
    const message = lastRole === 'tool'
      ? { role: 'assistant', content: 'All tests passed.' }
      : {
          role: 'assistant',
          content: 'Running tests.',
          tool_calls: [{ id: 'call_h1', type: 'function', function: { name: 'terminal', arguments: '{"command":"npm test"}' } }],
        };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: lastRole === 'tool' ? 'chatcmpl_h2' : 'chatcmpl_h1',
      object: 'chat.completion',
      model: reqBody.model,
      choices: [{
        index: 0,
        finish_reason: lastRole === 'tool' ? 'stop' : 'tool_calls',
        message,
      }],
      usage: { prompt_tokens: 42, completion_tokens: 18 },
    }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const proxyChild = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: {
      ...process.env,
      RAYTACE_PORT: '0',
      RAYTACE_PROVIDER: 'native',
      RAYTACE_GVISOR_FORWARDER: '0',
      RAYTACE_DATA_DIR: dir,
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proxyExited = once(proxyChild, 'exit');
  const proxyUrl = await new Promise((resolve, reject) => {
    proxyChild.stdout.on('data', (data) => {
      const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
    proxyChild.stderr.on('data', (data) => reject(new Error(String(data))));
    proxyChild.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });

  const sid = 'rtp-' + 'abcd1234'.repeat(4);
  const tok = 'htok_' + 'h'.repeat(44);
  const providerKey = 'sk-hermes-provider-test';
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'hbox', token: tok, created: '2026-12-10T00:00:00.000Z' } }));

  const bridge = startSandboxBridge({ dataDir: dir, port: 0, proxyUrl, ingest: async () => ({ status: 202, body: {} }) });
  await once(bridge, 'listening');

  t.after(async () => {
    bridge.closeAllConnections?.();
    bridge.close();
    upstream.closeAllConnections();
    upstream.close();
    if (proxyChild.exitCode === null) proxyChild.kill('SIGTERM');
    await proxyExited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const post = (messages) => fetch(`http://127.0.0.1:${bridge.address().port}/raytace/hermes/${tok}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${providerKey}`, 'x-raytace-session-id': 'spoofed' },
    body: JSON.stringify({ model: 'fixture-model', messages }),
  });

  const first = await post([{ role: 'user', content: 'Run npm test' }]);
  assert.equal(first.status, 200);
  const second = await post([
    { role: 'user', content: 'Run npm test' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_h1', type: 'function', function: { name: 'terminal', arguments: '{"command":"npm test"}' } }] },
    { role: 'tool', tool_call_id: 'call_h1', content: '10 tests passed' },
  ]);
  assert.equal(second.status, 200);
  assert.deepEqual(seenAuth, [`Bearer ${providerKey}`, `Bearer ${providerKey}`]);
  assert.equal(seenAuth.some((h) => h.includes(tok)), false);

  const apiToken = readToken(dir);
  const { traces } = await fetch(`${proxyUrl}/raytace/traces?scope=history`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  const trace = traces[0];
  assert.equal(trace.sandboxId, sid);
  assert.equal(trace.model, 'fixture-model');
  const calls = trace.callVerifications ?? [];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'terminal');
  assert.equal(calls[0].call_id, 'call_h1');
  assert.equal(calls[0].category, 'test');
  assert.equal(calls[0].proposed, 'npm test');
});
