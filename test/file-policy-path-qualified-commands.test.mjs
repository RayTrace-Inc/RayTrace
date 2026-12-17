import test from 'node:test';
import assert from 'node:assert/strict';

import { extractCommandTargets } from '../src/file-policy.mjs';

test('extractCommandTargets recognizes path-qualified cp, sed, and tar commands', () => {
  const cpTargets = extractCommandTargets('/opt/bin/cp /workspace/a.txt /workspace/b.txt');
  assert.deepEqual(
    cpTargets.map((t) => [t.path, t.operation]),
    [['/workspace/a.txt', 'read'], ['/workspace/b.txt', 'write']],
  );

  const sedTargets = extractCommandTargets('/opt/bin/sed -i s/a/b/ /workspace/foo.txt');
  assert.deepEqual(
    sedTargets.map((t) => [t.path, t.operation]),
    [['/workspace/foo.txt', 'write']],
  );

  const tarTargets = extractCommandTargets('/usr/bin/tar cf /tmp/out.tar .env');
  assert.ok(
    tarTargets.some((t) => t.path === '/tmp/out.tar' && t.operation === 'write'),
    `expected /tmp/out.tar:write in ${JSON.stringify(tarTargets)}`,
  );
});
