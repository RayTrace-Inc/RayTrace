import test from 'node:test';
import assert from 'node:assert/strict';

import { shellCategory } from './call-category.mjs';

test('plain > writes and >> appends', () => {
  assert.equal(shellCategory('echo hi > a.txt'), 'write');
  assert.equal(shellCategory('echo hi >> a.txt'), 'edit');
});

test('&> and &>> redirect stdout+stderr to a file, so they write and append too', () => {
  // These used to fall through to `run`: the redirect regex excluded a `>`
  // preceded by `&`, so the file write was never recognized.
  assert.equal(shellCategory('echo hi &> a.txt'), 'write');
  assert.equal(shellCategory('echo hi &>> a.txt'), 'edit');
  assert.equal(shellCategory('npm run build &> build.log'), 'write');
});

test('descriptor duplication and /dev targets are not file writes', () => {
  assert.equal(shellCategory('ls &> /dev/null'), 'search');
  assert.equal(shellCategory('foo 2>&1'), null);
  assert.equal(shellCategory('cat x >&2'), 'read');
});
