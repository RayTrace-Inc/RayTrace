import test from 'node:test';
import assert from 'node:assert/strict';

import { callCategory, shellCategory } from './call-category.mjs';

/** The category a shell command is given, or null when none is placed. */
const categoryOf = (command) => callCategory('Bash', { command })?.category ?? null;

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
  for (const sub of ['audit', 'ls', 'outdated', 'view', 'info', 'why', 'doctor']) {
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

test('npm decides config, cache and pkg by the noun after them', () => {
  // `npm config set registry ...` edits the user's ~/.npmrc. Deciding from
  // `config` alone reported it as a read.
  assert.equal(categoryOf('npm config set registry https://registry.npmjs.org'), 'write');
  assert.equal(categoryOf('npm config delete some-key'), 'write');
  assert.equal(categoryOf('npm config edit'), 'write');
  assert.equal(categoryOf('npm cache clean --force'), 'write');
  assert.equal(categoryOf('npm pkg set name=example'), 'write');
  // Reading is still reading.
  assert.equal(categoryOf('npm config get registry'), 'read');
  assert.equal(categoryOf('npm config list'), 'read');
});

test('npm pack writes: it builds a tarball in the working directory', () => {
  assert.equal(categoryOf('npm pack'), 'write');
  assert.equal(categoryOf('npm pack --dry-run'), 'write');
});

test("npm's verbs are not applied to yarn, pnpm or bun", () => {
  // Those three run a package script named without `run`, so `yarn version`
  // runs the project's version script. Applying npm's vocabulary to them made
  // `yarn version` read as a publish.
  for (const command of ['yarn version', 'yarn docs', 'pnpm search', 'bun search', 'yarn publish']) {
    assert.notEqual(categoryOf(command), 'write', `${command} was treated as an npm verb`);
  }
});

test('npm audit fix repairs the tree, so it builds; a bare audit reads', () => {
  // `audit` was in the read list, so `npm audit fix` — which rewrites
  // package-lock.json and node_modules — reported as a read. It is decided by
  // the word after it, like `config`.
  assert.equal(categoryOf('npm audit'), 'read');
  assert.equal(categoryOf('npm audit --json'), 'read');
  assert.equal(categoryOf('npm audit fix'), 'build');
  assert.equal(categoryOf('npm audit fix --force'), 'build');
});
