import test from 'node:test';
import assert from 'node:assert/strict';

import { extractCommandTargets } from '../src/file-policy.mjs';

test('sed --in-place=.bak and --expression= do not turn the sed script into a written file target', () => {
  assert.deepEqual(extractCommandTargets('sed --in-place=.bak s/a/b/ app.js'), [
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('sed --in-place=.bak -e s/a/b/ app.js'), [
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('sed --expression=s/a/b/ app.js'), [
    { path: 'app.js', operation: 'read', fromCommand: true },
  ]);

  assert.deepEqual(extractCommandTargets('sed --in-place=.bak --expression=s/a/b/ app.js'), [
    { path: 'app.js', operation: 'write', fromCommand: true },
  ]);
});
