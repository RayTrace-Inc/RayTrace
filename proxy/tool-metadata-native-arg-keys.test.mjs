import test from 'node:test';
import assert from 'node:assert/strict';

import { nativeFileOperation } from './tool-metadata.mjs';

test('nativeFileOperation extracts file, AbsolutePath, DirectoryPath, SearchPath, Query, and StartLine', () => {
  assert.deepEqual(nativeFileOperation('Edit', { file: 'src/app.ts' }), {
    op: 'wrote',
    path: 'src/app.ts',
    text: 'src/app.ts',
  });

  assert.deepEqual(nativeFileOperation('view_file', { AbsolutePath: '/work/src/app.ts', StartLine: 40 }), {
    op: 'read',
    path: '/work/src/app.ts',
    text: '/work/src/app.ts, from line 40',
  });

  assert.deepEqual(nativeFileOperation('list_dir', { DirectoryPath: '/work/src' }), {
    op: 'listed',
    path: '/work/src',
    text: '/work/src',
  });

  assert.deepEqual(nativeFileOperation('grep_search', { Query: 'token', SearchPath: 'src/' }), {
    op: 'listed',
    path: 'src/',
    text: '"token" in src/',
  });
});

test('nativeFileOperation still returns null for non-file tools or empty args', () => {
  assert.equal(nativeFileOperation('Bash', { path: 'src/app.ts' }), null);
  assert.equal(nativeFileOperation('Read', {}), null);
});
