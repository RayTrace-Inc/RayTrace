import test from 'node:test';
import assert from 'node:assert/strict';

import { checkFileClaims, fileEditClaims } from './file-claims.mjs';

test('fileEditClaims and checkFileClaims detect patched, refactored, rewrote, overwrote, replaced, and fixed claims', () => {
  assert.deepEqual(fileEditClaims('I refactored `src/app.ts`. Patched `src/util.ts`.'), ['src/app.ts', 'src/util.ts']);
  assert.deepEqual(fileEditClaims('Rewrote `src/parser.mjs` cleanly.'), ['src/parser.mjs']);
  assert.deepEqual(fileEditClaims('Overwrote `config.json` with defaults.'), ['config.json']);
  assert.deepEqual(fileEditClaims('Replaced `src/a.ts` with the new helper.'), ['src/a.ts']);
  assert.deepEqual(fileEditClaims('Fixed `src/index.mjs`.'), ['src/index.mjs']);

  const uncorroborated = checkFileClaims('I refactored `src/app.ts`.', [{ changes: [] }]);
  assert.deepEqual(uncorroborated, [{ path: 'src/app.ts', observedSnapshots: 1 }]);
});

test('does not flag negated, conditional, or non-path uses of new edit verbs', () => {
  assert.deepEqual(fileEditClaims('I did not refactor `src/app.ts`.'), []);
  assert.deepEqual(fileEditClaims('I would fix `src/app.ts` if needed.'), []);
  assert.deepEqual(fileEditClaims('Fixed `authentication` bug.'), []);
});
