import test from 'node:test';
import assert from 'node:assert/strict';

import { callCategory, shellCategory } from './call-category.mjs';
import { isTestRunnerCommand } from './test-claims.mjs';

test('pnpm --dir skips directory argument to classify script and binary commands', () => {
  assert.equal(shellCategory('pnpm --dir app test'), 'test');
  assert.equal(shellCategory('pnpm --dir apps/web test'), 'test');
  assert.equal(shellCategory('pnpm --dir apps/web build'), 'build');
  assert.equal(shellCategory('pnpm --dir apps/web run lint'), 'test');
  assert.equal(shellCategory('pnpm --dir apps/web exec vitest run'), 'test');
  assert.equal(shellCategory('pnpm --dir app unknown-script'), null);
});

test('uv and poetry runner invocations skip launcher flags and preserve inner command flags', () => {
  for (const command of [
    'uv --directory app run pytest',
    'uv --project app run pytest',
    'uv run --directory app pytest',
    'uv run --no-sync pytest -q',
    'uv run --frozen pytest',
    'uv run --no-dev pytest',
    'uv run --all-extras pytest',
    'uv run --package core pytest',
    'uv run --with pytest-cov pytest -q',
    'uv --directory apps/api run --extra dev pytest',
    'uv run -p 3.12 pytest',
    'uv run -m pytest',
    'uv run -m unittest discover',
    'uv run -- pytest',
    'poetry --directory app run pytest',
    'poetry -C app run pytest',
    'poetry run --directory app pytest',
  ]) {
    assert.equal(shellCategory(command), 'test', command);
    assert.equal(callCategory('Bash', { command }).category, 'test', command);
  }
  for (const command of [
    'uv run --frozen pytest',
    'uv run --with pytest-cov pytest -q',
    'uv --directory apps/api run --extra dev pytest',
    'poetry --directory app run pytest',
  ]) {
    assert.equal(isTestRunnerCommand(command), true, `${command} agrees with test-claims`);
    assert.equal(shellCategory(command), 'test', command);
  }
  assert.equal(shellCategory('uv run cargo fmt --check'), 'test');
  assert.equal(shellCategory('uv run cargo fmt'), 'edit');
  assert.equal(shellCategory('uv run -m http.server 8000'), 'run');
  assert.equal(shellCategory('uv unknown-subcmd'), null);
});

test('make/gmake and docker compose skip directory, file, and job flags cleanly', () => {
  assert.equal(shellCategory('task -f test'), 'test');
  assert.equal(shellCategory('task --force test'), 'test');
  assert.equal(shellCategory('make -O test'), 'test');
  assert.equal(shellCategory('make --output-sync test'), 'test');
  assert.equal(shellCategory('make -Oline test'), 'test');
  assert.equal(shellCategory('make --output-sync=line test'), 'test');
  assert.equal(shellCategory('just -f Justfile test'), 'test');
  assert.equal(shellCategory('task -t Taskfile.yml test'), 'test');
  assert.equal(shellCategory('make -C backend test'), 'test');
  assert.equal(shellCategory('make --directory backend test'), 'test');
  assert.equal(shellCategory('make -f Makefile.test test'), 'test');
  assert.equal(shellCategory('make -j 4 test'), 'test');
  assert.equal(shellCategory('make -j build'), 'build');
  assert.equal(shellCategory('gmake -C sub build'), 'build');
  assert.equal(shellCategory('make -C sub unknown-target'), null);

  assert.equal(shellCategory('docker compose -f compose.yml run --rm app pytest'), 'run');
  assert.equal(shellCategory('docker compose -p proj exec -T app pytest'), 'run');
  assert.equal(shellCategory('docker compose -f compose.yml build'), 'build');
  assert.equal(shellCategory('docker compose -f compose.yml down'), 'delete');
});
