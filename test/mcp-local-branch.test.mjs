import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('branch_sandbox without name selects newly created sibling branch instead of oldest branch', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'raytrace-mcp-branch-'));
  const binDir = join(home, 'bin');
  const wsParent = join(home, 'ws-app');
  const wsFirst = join(home, 'ws-app-branch');
  await mkdir(binDir, { recursive: true });
  await mkdir(wsParent, { recursive: true });
  await mkdir(wsFirst, { recursive: true });

  const parentId = `rtp-${'1'.repeat(32)}`;
  const firstId = `rtp-${'2'.repeat(32)}`;
  await writeFile(join(home, 'sandboxes.json'), JSON.stringify({
    [parentId]: {
      name: 'app',
      box: 'raytrace-app',
      root: wsParent,
      agent: 'claude-code',
      created: new Date(Date.now() - 120000).toISOString(),
      runtime: 'lima',
    },
    [firstId]: {
      name: 'app-branch',
      box: 'raytrace-app-branch',
      root: wsFirst,
      agent: 'claude-code',
      parent_sandbox_id: parentId,
      parent_sandbox_name: 'app',
      created: new Date(Date.now() - 60000).toISOString(),
      runtime: 'lima',
    },
  }, null, 2));

  const fakeLima = join(binDir, 'limactl');
  await writeFile(fakeLima, [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2);",
    "if (args[0] === '--version') {",
    "  process.stdout.write('limactl version 2.2.1\\n');",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'list' && args.includes('--json')) {",
    "  process.stdout.write(JSON.stringify({ name: 'raytrace-app', status: 'Running' }) + '\\n');",
    "  process.stdout.write(JSON.stringify({ name: 'raytrace-app-branch', status: 'Running' }) + '\\n');",
    "  process.exit(0);",
    "}",
    "process.exit(0);",
  ].join('\n'));
  await chmod(fakeLima, 0o755);

  const child = spawn(process.execPath, ['bin/raytrace.mjs', 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: home,
      RAYTRACE_HOME: home,
      PATH: `${binDir}:${process.env.PATH || ''}`,
      RAYTRACE_API_KEY: 'test-only-key',
    },
  });
  t.after(async () => {
    child.kill();
    await rm(home, { recursive: true, force: true });
  });

  const waiting = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (let end; (end = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, end);
      buf = buf.slice(end + 1);
      if (line.trim()) {
        const msg = JSON.parse(line);
        waiting.get(msg.id)?.(msg);
      }
    }
  });
  let next = 1;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const { result } = await rpc('tools/call', {
    name: 'branch_sandbox',
    arguments: { parent: 'app' },
  });

  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.equal(result.structuredContent?.sandbox?.name, 'app-branch-2');
  assert.notEqual(result.structuredContent?.sandbox?.id, firstId);
  assert.match(result.structuredContent?.connect ?? '', /raytrace connect app-branch-2/);
});
