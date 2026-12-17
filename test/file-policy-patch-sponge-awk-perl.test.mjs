import test from 'node:test';
import assert from 'node:assert/strict';

import { extractCommandTargets } from '../src/file-policy.mjs';

test('extractCommandTargets handles patch, sponge, awk -i inplace, and perl -pi -e without false script targets', () => {
  assert.deepEqual(extractCommandTargets('patch -i fix.patch -o out.js app.js'), [
    { path: 'fix.patch', operation: 'read', fromCommand: true },
    { path: 'out.js', operation: 'write', fromCommand: true },
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('patch --input=fix.patch --output=out.js app.js'), [
    { path: 'fix.patch', operation: 'read', fromCommand: true },
    { path: 'out.js', operation: 'write', fromCommand: true },
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('sponge out.txt'), [
    { path: 'out.txt', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('awk -i inplace "{print}" app.js'), [
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('perl -pi -e "s/a/b/" app.js'), [
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('patch -ifix.patch app.js'), [
    { path: 'fix.patch', operation: 'read', fromCommand: true },
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('patch -ofoo/.env'), [
    { path: 'foo/.env', operation: 'write', fromCommand: true },
  ]);
});
