// Every other part of the trace already knows bun is a package manager:
// call-category places `bun install` as a build and `bun test` as a test, and
// the install/test claim rules list it next to npm, yarn and pnpm. Only the
// sentence was blind to it, because the switch named three programs.
//
//   bun install     null    (npm install, yarn install, pnpm install -> installed dependencies)
//   bun add lodash  null
//   bun test        null
//   bun run build   null
//   bun x vite      null
//
// A call with no sentence is one the reader cannot check, and installs and
// test runs are exactly the rows people look for in a trace.
//
// Bun cannot share npm's branch, though: its own commands take precedence
// over the package scripts, so `bun build` is the bundler and `bun test` the
// test runner even when package.json has a script of that name (Bun's docs:
// use `bun run <script>` on a collision). Sharing the branch said "ran the
// build script" for `bun build ./index.ts --outdir out`, which ran no script.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('bun installs dependencies the way the other package managers do', () => {
  assert.equal(describeCommand('bun install'), 'installed dependencies');
  assert.equal(describeCommand('bun install --frozen-lockfile'), 'installed dependencies');
  assert.equal(describeCommand('bun i'), 'installed dependencies');
  assert.equal(describeCommand('bun add lodash'), 'added the lodash dependency');
});

test('bun names the script, by name or without it', () => {
  assert.equal(describeCommand('bun run build'), 'ran the build script');
  assert.equal(describeCommand('bun run lint'), 'ran the lint script');
  // bun runs a package script named without `run` when no built-in has the name.
  assert.equal(describeCommand('bun dev'), 'ran the dev script');
});

test('bun exec names the binary it runs', () => {
  assert.equal(describeCommand('bun x vite'), 'ran vite (via bun exec)');
  assert.equal(describeCommand('bun exec tsc'), 'ran tsc (via bun exec)');
});

test("bun's own commands are not reported as package scripts", () => {
  // The reviewer's list: each of these ran Bun's own code, not a script from
  // package.json, so "ran the build script" was a sentence about something
  // that did not happen.
  assert.equal(describeCommand('bun build ./index.ts --outdir out'), 'bundled the project');
  assert.equal(describeCommand('bun test'), 'ran the tests');
  assert.equal(describeCommand('bun remove lodash'), 'removed a dependency');
  assert.equal(describeCommand('bun update'), 'updated the dependencies');
  assert.equal(describeCommand('bun init'), 'set up a new project');
  assert.equal(describeCommand('bun create vite'), 'created a new project');
  assert.equal(describeCommand('bun link'), 'linked the package');
  // `bun pm` is a group whose verbs differ, so only the reads are named.
  assert.equal(describeCommand('bun pm ls'), 'listed the installed packages');
  assert.equal(describeCommand('bun pm cache rm'), null);
});

test('no built-in is ever called a package script', () => {
  for (const command of ['bun build', 'bun test', 'bun remove x', 'bun update', 'bun init', 'bun link', 'bun pm ls']) {
    assert.doesNotMatch(String(describeCommand(command)), /^ran the \w+ script$/, command);
  }
});

test('bun -e is inline code, not a script named after the expression', () => {
  assert.equal(describeCommand(`bun -e 'console.log("1")'`), 'printed "1"');
  assert.equal(describeCommand(`bun --eval 'console.log("2")'`), 'printed "2"');
  assert.equal(describeCommand('bun -e "await fetch(url)"'), 'ran an inline JavaScript script');
});

test('a bun file is a script path, not a package script', () => {
  assert.equal(describeCommand('bun index.ts'), 'ran index.ts');
});

test('bun run reaches a script a built-in would otherwise shadow', () => {
  // The documented form for the collision: `bun run build` is the script.
  assert.equal(describeCommand('bun run build'), 'ran the build script');
  assert.equal(describeCommand('bun run test'), 'ran the test script');
});

test('the other package managers are unchanged', () => {
  assert.equal(describeCommand('npm install'), 'installed dependencies');
  assert.equal(describeCommand('npm ci'), 'installed dependencies');
  assert.equal(describeCommand('yarn add lodash'), 'installed dependencies');
  assert.equal(describeCommand('pnpm i'), 'installed dependencies');
  assert.equal(describeCommand('npm test'), 'ran the test script');
  assert.equal(describeCommand('npm x vite'), 'ran vite (via npm exec)');
  // npm, yarn and pnpm run a package script named without `run`; bun is the
  // only one where a built-in comes first.
  assert.equal(describeCommand('pnpm build'), 'ran the build script');
  assert.equal(describeCommand('yarn build'), 'ran the build script');
});

test('an option still does not become the script name', () => {
  // `npm --prefix app run build` names the script after its options.
  assert.equal(describeCommand('bun --cwd app run build'), 'ran the build script');
});

test('flags after a subcommand are not treated as bun -e/-p inline code, and upgrade/built-ins are not scripts', () => {
  assert.equal(describeCommand('bun run dev -p 3000'), 'ran the dev script');
  assert.equal(describeCommand('bun build ./x.ts -e react'), 'bundled the project');
  assert.equal(describeCommand('bun install -p'), 'installed dependencies');
  assert.equal(describeCommand('bun upgrade'), 'upgraded Bun');
  for (const sub of ['outdated', 'publish', 'audit', 'why', 'info', 'patch']) {
    assert.equal(describeCommand(`bun ${sub}`), null, `bun ${sub}`);
  }
});
