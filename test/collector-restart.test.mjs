import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PYTHON_BIN, pythonSkip } from './helpers.mjs';

// The collector runs in the VM under Python; its tests are Python too (collector_restart.py).
const script = fileURLToPath(new URL('./collector_restart.py', import.meta.url));
test('a restarted collector ends the streams the stopped one left open', { skip: pythonSkip() }, () => {
  const run = spawnSync(PYTHON_BIN, ['-B', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
