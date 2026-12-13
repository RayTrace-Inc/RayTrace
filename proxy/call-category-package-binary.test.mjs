// pnpm, yarn and bun run a local binary when no package script has that name:
// `pnpm vitest run` runs node_modules/.bin/vitest. The package-manager branch
// only knew script *names* (`test`, `lint`, `build`, `dev`), so every one of
// these was left uncategorised, while the same tool behind `npx` or
// `pnpm exec` was placed correctly:
//
//   npx vitest run          test
//   pnpm exec vitest run    test
//   pnpm vitest run         null    <- the bug
//   yarn jest               null
//   bun vitest              null
//   pnpm playwright test    null
//
// proxy/test-claims.mjs already counts these as test runs (it learned the
// launchers in #311), so the trace disagreed with itself: a null category is a
// bare "Bash" in the Tool column, a model call to classify the line, and test
// runs missing from category-based views.

import test from 'node:test';
import assert from 'node:assert/strict';

import { shellCategory } from './call-category.mjs';
import { isTestRunnerCommand } from './test-claims.mjs';

test('a test runner behind pnpm, yarn or bun is a test', () => {
  for (const command of [
    'pnpm vitest run', 'yarn jest', 'bun vitest', 'pnpm playwright test', 'yarn mocha',
    'pnpm vitest', 'yarn jest --watch', 'pnpm --filter web vitest run', 'yarn --cwd app jest',
  ]) {
    assert.equal(shellCategory(command), 'test', command);
  }
});

test('the trace now agrees with test-claims on the same command', () => {
  // The two used to disagree: test-claims said test run, the category said null.
  for (const command of ['pnpm vitest run', 'yarn jest', 'bun vitest', 'pnpm playwright test']) {
    assert.equal(isTestRunnerCommand(command), true, command);
    assert.notEqual(shellCategory(command), null, command);
  }
});

test('the binary keeps its own flags, so its own rule still applies', () => {
  assert.equal(shellCategory('pnpm prettier --write .'), 'edit');
  assert.equal(shellCategory('pnpm prettier --check .'), 'test');
  assert.equal(shellCategory('pnpm eslint --fix .'), 'edit');
  assert.equal(shellCategory('pnpm eslint .'), 'test');
});

test('a script name still wins over a binary fallback', () => {
  // `pnpm build` is the project's build script, not the `build` binary.
  assert.equal(shellCategory('pnpm build'), 'build');
  assert.equal(shellCategory('pnpm dev'), 'run');
  assert.equal(shellCategory('pnpm start'), 'run');
  assert.equal(shellCategory('pnpm test'), 'test');
  assert.equal(shellCategory('pnpm lint'), 'test');
});

test('npm is unchanged: it needs exec or npx to run a binary', () => {
  assert.equal(shellCategory('npm vitest run'), null);
  assert.equal(shellCategory('npx vitest run'), 'test');
  assert.equal(shellCategory('pnpm exec vitest run'), 'test');
  assert.equal(shellCategory('pnpm dlx vitest'), 'test');
});

test('a bare package manager and an install are unchanged', () => {
  assert.equal(shellCategory('yarn'), 'build');
  assert.equal(shellCategory('pnpm install'), 'build');
  assert.equal(shellCategory('bun install'), 'build');
  assert.equal(shellCategory('yarn add lodash'), 'build');
});

test("the package manager's own verbs are not read as programs", () => {
  // `pnpm unlink html` undoes a `link`, which is a build like installing; it
  // used to fall into the binary fallback and match the `unlink` program, a
  // delete. `ls` matched the `ls` program (a search) and `patch` the `patch`
  // program (an edit). A dependency manager's undo is not a file deletion.
  for (const command of ['pnpm unlink html', 'yarn unlink html', 'bun unlink html']) {
    assert.equal(shellCategory(command), 'build', command);
  }
  // These only report.
  for (const command of ['pnpm ls', 'yarn ls', 'pnpm why react', 'yarn outdated', 'pnpm root']) {
    assert.equal(shellCategory(command), 'read', command);
  }
  // These write a patch file or the store, so they are builds, not edits.
  for (const command of ['pnpm patch left-pad@1.0.0', 'pnpm patch-commit /tmp/x', 'pnpm patch-remove left-pad']) {
    assert.equal(shellCategory(command), 'build', command);
  }
  assert.equal(shellCategory('pnpm link html'), 'build');
});

test('a dependency manager never reports a delete or a file edit', () => {
  // A delete or an edit here would claim the call removed or rewrote a file.
  for (const command of ['pnpm unlink html', 'yarn unlink html', 'pnpm patch', 'pnpm ls', 'yarn why react']) {
    assert.doesNotMatch(String(shellCategory(command)), /^(?:delete|edit|write)$/, command);
  }
});

test('an unknown binary is still unplaced', () => {
  // A program no rule knows stays null rather than being guessed at.
  assert.equal(shellCategory('pnpm some-unknown-tool'), null);
  assert.equal(shellCategory('pnpm rimraf dist'), null);
});

test('pnpm store is decided by the word after it, not by `store` alone', () => {
  // `store path` and `store status` only report where the store is and what
  // it holds; `store prune` deletes packages from it and `store add` downloads
  // into it. Read as one word, `store` made both of those a read -- the same
  // mistake npm's `config` and `cache` were already handled for.
  assert.equal(shellCategory('pnpm store path'), 'read');
  assert.equal(shellCategory('pnpm store status'), 'read');
  assert.equal(shellCategory('pnpm store prune'), 'build');
  assert.equal(shellCategory('pnpm store add lodash'), 'build');
  // A bare `pnpm store` prints the same summary `store status` does.
  assert.equal(shellCategory('pnpm store'), 'read');
  // npm's own sub-verb rule is untouched.
  assert.equal(shellCategory('npm config set registry https://r.example'), 'write');
  assert.equal(shellCategory('npm config get registry'), 'read');
});
