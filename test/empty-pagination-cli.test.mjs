import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
test('empty pagination values fail before opening the evidence database', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-empty-pagination-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [command, flag] of [['traces', '--limit'], ['search', '--limit'], ['search', '--offset']]) {
    const run = spawnSync(process.execPath, [cli, command, flag, ''], { env: { ...process.env, RAYTRACE_HOME: home }, encoding: 'utf8' });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, new RegExp(`Invalid ${flag}`));
  }
});
