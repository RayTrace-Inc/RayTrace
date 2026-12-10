import test from 'node:test';
import assert from 'node:assert/strict';

import { callCategory, shellCategory } from './call-category.mjs';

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

test("npm's own verbs are placed instead of going to Jev", () => {
  // These were all VAGUE -> `category: null`, so the line went to Jev and the
  // dashboard's Tool column showed a bare "Bash".
  for (const sub of ['audit', 'ls', 'outdated', 'view', 'info', 'why', 'doctor', 'pack', 'config']) {
    assert.equal(callCategory('Bash', { command: `npm ${sub}` }).category, 'read', `npm ${sub}`);
  }
  for (const sub of ['publish', 'unpublish', 'deprecate', 'init', 'version']) {
    assert.equal(callCategory('Bash', { command: `npm ${sub}` }).category, 'write', `npm ${sub}`);
  }
  // Arguments do not change the verb.
  assert.equal(callCategory('Bash', { command: 'npm ls --depth=0' }).category, 'read');
  assert.equal(callCategory('Bash', { command: 'npm audit --json' }).category, 'read');
});

test('the package-manager behaviour that already worked is unchanged', () => {
  assert.equal(callCategory('Bash', { command: 'npm test' }).category, 'test');
  assert.equal(callCategory('Bash', { command: 'npm run build' }).category, 'build');
  assert.equal(callCategory('Bash', { command: 'npm install' }).category, 'build');
  assert.equal(callCategory('Bash', { command: 'npm ci' }).category, 'build');
  assert.equal(callCategory('Bash', { command: 'yarn build' }).category, 'build');
  // A script run through npm still takes the script's own category.
  assert.equal(callCategory('Bash', { command: 'npm run lint' }).category, 'test');
});
