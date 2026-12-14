import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function hasVirtualizationPrerequisites() {
  if (process.platform === 'linux') {
    const qemu = process.arch === 'arm64' ? 'qemu-system-aarch64' : 'qemu-system-x86_64';
    const hasQemu = spawnSync('which', [qemu], { stdio: 'ignore' }).status === 0;
    if (!hasQemu || !existsSync('/dev/kvm')) return false;
    try {
      accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    const ver = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).stdout?.trim() || '';
    const [major = 0, minor = 0] = ver.split('.').map(Number);
    if (major > 13 || (major === 13 && minor >= 5)) return true;
    const qemu = process.arch === 'arm64' ? 'qemu-system-aarch64' : 'qemu-system-x86_64';
    return spawnSync('which', [qemu], { stdio: 'ignore' }).status === 0;
  }
  return false;
}

async function runBranchSandboxScenario(t, { mockVirtualization }) {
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
    'const args = process.argv.slice(2);',
    "if (args[0] === '--version') {",
    "  process.stdout.write('limactl version 2.2.1\\n');",
    '  process.exit(0);',
    '}',
    "if (args[0] === 'list' && args.includes('--json')) {",
    "  process.stdout.write(JSON.stringify({ name: 'raytrace-app', status: 'Running' }) + '\\n');",
    "  process.stdout.write(JSON.stringify({ name: 'raytrace-app-branch', status: 'Running' }) + '\\n');",
    '  process.exit(0);',
    '}',
    'process.exit(0);',
  ].join('\n'));
  await chmod(fakeLima, 0o755);

  const env = {
    ...process.env,
    HOME: home,
    RAYTRACE_HOME: home,
    PATH: `${binDir}:${process.env.PATH || ''}`,
    RAYTRACE_API_KEY: 'test-only-key',
  };

  if (mockVirtualization) {
    for (const qemuBin of ['qemu-system-x86_64', 'qemu-system-aarch64']) {
      const stub = join(binDir, qemuBin);
      await writeFile(stub, '#!/bin/sh\nexit 0\n');
      await chmod(stub, 0o755);
    }
    const preload = join(home, 'kvm-stub.mjs');
    await writeFile(preload, [
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const origAccess = fs.accessSync;',
      "fs.accessSync = (p, m) => (p === '/dev/kvm' ? undefined : origAccess(p, m));",
      'syncBuiltinESMExports();',
    ].join('\n'));
    const existingNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
    env.NODE_OPTIONS = `${existingNodeOpts}--import=${pathToFileURL(preload).href}`;
  }

  const child = spawn(process.execPath, ['bin/raytrace.mjs', 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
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
}

test('branch_sandbox without name selects newly created sibling branch instead of oldest branch (deterministic)', async (t) => {
  await runBranchSandboxScenario(t, { mockVirtualization: true });
});

test('branch_sandbox without name selects newly created sibling branch when host supports virtualization', async (t) => {
  if (!hasVirtualizationPrerequisites()) {
    t.skip('Host lacks local virtualization prerequisites (QEMU / /dev/kvm)');
    return;
  }
  await runBranchSandboxScenario(t, { mockVirtualization: false });
});
