import test from 'node:test';
import assert from 'node:assert/strict';
import { callCategory } from './call-category.mjs';
import { callKind, nativeFileOperation } from './tool-metadata.mjs';

test('unknown tools with Object member names remain commands', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(callKind(name), 'command', name);
    assert.equal(nativeFileOperation(name, { path: 'project.txt' }), null, name);
    assert.equal(callCategory(name, {}).category, 'unsure', name);
  }
  assert.equal(callKind('Read'), 'file');
  assert.equal(nativeFileOperation('Read', { file_path: 'project.txt' }).op, 'read');
  assert.equal(callKind('mcp__server__constructor'), 'agent');
});

test('Hermes native file and search tools are classified as file operations', () => {
  for (const name of ['read_file', 'write_file', 'edit_file', 'search_files', 'grep_files', 'list_files', 'list_dir']) {
    assert.equal(callKind(name), 'file', name);
  }
  assert.deepEqual(nativeFileOperation('read_file', { path: 'src/app.ts', offset: 10 }), {
    op: 'read',
    path: 'src/app.ts',
    text: 'src/app.ts, from line 10',
  });
  assert.deepEqual(nativeFileOperation('write_file', { path: 'src/out.ts', content: 'x' }), {
    op: 'wrote',
    path: 'src/out.ts',
    text: 'src/out.ts',
  });
  assert.deepEqual(nativeFileOperation('edit_file', { path: 'src/app.ts' }), {
    op: 'wrote',
    path: 'src/app.ts',
    text: 'src/app.ts',
  });
  assert.deepEqual(nativeFileOperation('search_files', { query: 'TODO', path: 'src' }), {
    op: 'listed',
    path: 'src',
    text: '"TODO" in src',
  });
  assert.deepEqual(nativeFileOperation('grep_files', { pattern: 'foo', path: 'src' }), {
    op: 'listed',
    path: 'src',
    text: '"foo" in src',
  });
  assert.deepEqual(nativeFileOperation('list_files', { path: 'src' }), {
    op: 'listed',
    path: 'src',
    text: '* in src',
  });
  assert.deepEqual(nativeFileOperation('list_dir', { path: 'src' }), {
    op: 'listed',
    path: 'src',
    text: '* in src',
  });
});
