import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { readToken } from './local-token.mjs';

const SANDBOX_ID = 'rtp-11111111111111111111111111111111';
const CONTAINER_ID = 'a'.repeat(64);
const SECRETS = [
  'eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
  'ghp_1234567890abcdef1234567890abcdef1234',
  'MY_CUSTOM_ENV_SECRET_999',
  'CUST_ABC123DEF456',
];

function makeRawEvents() {
  return {
    events: [
      {
        id: 'evt-1',
        event_id: 1,
        container_id: CONTAINER_ID,
        type: 'execve',
        kind: 'exec_succeeded',
        pid: 42,
        process_start_ns: '1000',
        timestamp_ns: 2000,
        received_ms: 1700000000000,
        argv: [
          'custom-deploy-cli',
          '--header',
          `Authorization: Bearer ${SECRETS[0]}`,
          '--gh-token',
          SECRETS[1],
          SECRETS[2],
          SECRETS[3],
        ],
      },
    ],
  };
}

async function createSandboxPreload(directory) {
  const preload = join(directory, 'preload-sandboxes.mjs');
  await writeFile(
    preload,
    `import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/proxy/local-sandboxes.mjs')) {
      return {
        shortCircuit: true,
        format: 'module',
        source: \`export const VM = 'raytrace';
export const limactl = () => 'limactl';
export function localSandboxes() {
  return {
    list: async () => [{ id: ${JSON.stringify(SANDBOX_ID)}, name: 'box', container_id: ${JSON.stringify(CONTAINER_ID)}, status: 'running' }],
    createdAt: async () => null,
    activity: async () => ({}),
  };
}
\`,
      };
    }
    return nextLoad(url, context);
  },
});
`,
  );
  return pathToFileURL(preload).href;
}

async function launchProxy(t, extraEnv = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'raytace-runtime-redact-'));
  const envFile = join(directory, '.env');
  await writeFile(envFile, `DEPLOY_SECRET=${SECRETS[2]}\n`);
  const preloadUrl = await createSandboxPreload(directory);

  const summaryBodies = [];
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    summaryBodies.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'resp-1',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '1. Deployed service' }] }],
    }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const viewer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(makeRawEvents()));
  });
  viewer.listen(0, '127.0.0.1');
  await once(viewer, 'listening');

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', preloadUrl, 'proxy/raytace-proxy.mjs'],
    {
      env: {
        ...process.env,
        RAYTACE_PORT: '0',
        RAYTACE_DATA_DIR: directory,
        RAYTACE_STORE: join(directory, 'events.jsonl'),
        RAYTACE_GVISOR_FORWARDER: '0',
        RAYTACE_EVIDENCE_VIEWER: `http://127.0.0.1:${viewer.address().port}`,
        RAYTACE_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: 'router-secret',
        RAYTACE_OPENROUTER_MODEL: 'coder',
        RAYTACE_OPENROUTER_UPSTREAM: `http://127.0.0.1:${upstream.address().port}/api`,
        RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
        RAYTACE_REDACT_ENV_FILES: envFile,
        RAYTACE_REDACT_PATTERNS: JSON.stringify(['CUST_[A-Z0-9]{12}']),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = once(child, 'exit');

  t.after(async () => {
    try {
      if (child.exitCode === null) child.kill('SIGTERM');
      await exited;
    } finally {
      viewer.closeAllConnections();
      viewer.close();
      upstream.closeAllConnections();
      upstream.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => {
      const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
    child.stderr.on('data', (data) => reject(new Error(String(data))));
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });

  const token = readToken(directory);
  const authedFetch = (path) => fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { directory, authedFetch, summaryBodies };
}

test('GET /raytace/viewer/events and /raytace/runtime mask secrets before returning or summarizing', { timeout: 20000 }, async (t) => {
  const { directory, authedFetch, summaryBodies } = await launchProxy(t);

  const feedRes = await authedFetch('/raytace/viewer/events');
  assert.equal(feedRes.status, 200);
  const feedBody = await feedRes.text();
  for (const secret of SECRETS) assert.equal(feedBody.includes(secret), false, `viewer feed leaked ${secret}`);

  const rawRes = await authedFetch(`/raytace/runtime?sandbox=${SANDBOX_ID}&raw=1`);
  assert.equal(rawRes.status, 200);
  const rawJson = await rawRes.json();
  assert.equal(rawJson.sandbox, SANDBOX_ID);
  assert.equal(rawJson.container_id, CONTAINER_ID);
  const rawText = JSON.stringify(rawJson);
  for (const secret of SECRETS) assert.equal(rawText.includes(secret), false, `runtime raw=1 leaked ${secret}`);

  const foldedRes = await authedFetch(`/raytace/runtime?sandbox=${SANDBOX_ID}`);
  assert.equal(foldedRes.status, 200);
  const foldedJson = await foldedRes.json();
  assert.equal(foldedJson.commands.length, 1);
  const foldedText = JSON.stringify(foldedJson);
  for (const secret of SECRETS) assert.equal(foldedText.includes(secret), false, `runtime folded leaked ${secret}`);

  assert.ok(summaryBodies.length > 0, 'expected summaryModel request');
  for (const body of summaryBodies) {
    for (const secret of SECRETS) assert.equal(body.includes(secret), false, `summaryModel leaked ${secret}`);
  }

  const db = new DatabaseSync(join(directory, 'evidence.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT command FROM command_descriptions').all();
    for (const row of rows) {
      for (const secret of SECRETS) assert.equal(row.command.includes(secret), false, `command_descriptions leaked ${secret}`);
    }
  } finally {
    db.close();
  }
});

test('GET /raytace/viewer/events and /raytace/runtime respect RAYTACE_REDACT=off', { timeout: 20000 }, async (t) => {
  const { authedFetch } = await launchProxy(t, { RAYTACE_REDACT: 'off' });

  const feedBody = await (await authedFetch('/raytace/viewer/events')).text();
  for (const secret of SECRETS) assert.equal(feedBody.includes(secret), true, `expected ${secret} when RAYTACE_REDACT=off`);

  const rawBody = await (await authedFetch(`/raytace/runtime?sandbox=${SANDBOX_ID}&raw=1`)).text();
  for (const secret of SECRETS) assert.equal(rawBody.includes(secret), true, `expected ${secret} when RAYTACE_REDACT=off`);
});
