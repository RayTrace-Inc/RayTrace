import test from 'node:test';
import assert from 'node:assert/strict';

import { extractCommandTargets } from '../src/file-policy.mjs';

test('extractCommandTargets classifies tar --file=<archive> and --file <archive> as write on create and read on extract', () => {
  const createEq = extractCommandTargets('tar -c --file=/tmp/out.tar .env');
  assert.ok(createEq.some((t) => t.path === '/tmp/out.tar' && t.operation === 'write'));

  const createSpaced = extractCommandTargets('tar -c --file /tmp/out.tar .env');
  assert.ok(createSpaced.some((t) => t.path === '/tmp/out.tar' && t.operation === 'write'));

  const extractSpaced = extractCommandTargets('tar -x --file /tmp/out.tar');
  assert.deepEqual(extractSpaced.map((t) => [t.path, t.operation]), [['/tmp/out.tar', 'read']]);

  const extractEq = extractCommandTargets('tar -x --file=/tmp/out.tar');
  assert.deepEqual(extractEq.map((t) => [t.path, t.operation]), [['/tmp/out.tar', 'read']]);
});
