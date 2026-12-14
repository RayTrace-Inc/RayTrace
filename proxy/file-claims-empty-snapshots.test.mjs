// An observed workspace snapshot with zero changed files (`changes: []`) is
// still a snapshot and must contradict an uncorroborated file-edit claim.
// `observedSnapshots` must count snapshots rather than individual changed paths.

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkFileClaims } from './file-claims.mjs';

test('empty snapshot contradicts uncorroborated file-edit claim', () => {
  assert.deepEqual(
    checkFileClaims('I updated `src/app.js`.', [{ changes: [] }]),
    [{ path: 'src/app.js', observedSnapshots: 1 }],
  );
  assert.deepEqual(
    checkFileClaims('I updated `src/app.js`.', [{ snapshot: { changes: [] } }]),
    [{ path: 'src/app.js', observedSnapshots: 1 }],
  );
});

test('observedSnapshots counts snapshots rather than changed paths', () => {
  const result = checkFileClaims('I updated `src/zzz.js`.', [
    { changes: [{ path: 'a.js' }, { path: 'b.js' }, { path: 'c.js' }] },
  ]);
  assert.deepEqual(result, [{ path: 'src/zzz.js', observedSnapshots: 1 }]);
});
