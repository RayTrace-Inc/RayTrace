// A rules-only summary (no model call) reads a step's own output to decide
// whether it failed. It only looks at steps whose tool name is a shell, and it
// kept its own copy of the shell-tool list -- a copy missing `powershell` and
// `terminal`, the two names Claude Code on Windows and Hermes Agent report.
//
//   Bash        -> Hit an issue in Bash: Error: missing file foo.mjs
//   PowerShell  -> Used PowerShell touching foo.mjs.        (it failed)
//   terminal    -> Used terminal touching foo.mjs.          (it failed)
//
// So a failed PowerShell or Hermes step read as a normal one that touched a
// file, which is the opposite of what the summary is for: it is the only layer
// that needs no model to say a step went wrong.
//
// The names are one list in call-category.mjs. This file imports it, so the two
// cannot drift apart again.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { rulesOnlySummary } from './summaries.mjs';

const entry = { payload: { model: 'gpt', input: [] }, response: { status: 'completed', output: [] } };
const summary = (from, output) => rulesOnlySummary(entry, 'ex-1', [{ from, output }]).text;

const FAILING = 'ok\nError: missing file foo.mjs\ndone';

test('a failed PowerShell step reads as an issue, like Bash', () => {
  assert.equal(summary('Bash', FAILING), 'Hit an issue in Bash: Error: missing file foo.mjs');
  assert.equal(summary('PowerShell', FAILING), 'Hit an issue in PowerShell: Error: missing file foo.mjs');
});

test('a failed Hermes terminal step reads as an issue', () => {
  assert.equal(summary('terminal', FAILING), 'Hit an issue in terminal: Error: missing file foo.mjs');
});

test('PowerShell exit code syntax counts as a failure', () => {
  // PowerShell reports `Exit code 1`; the old pattern expected `exit 1` and
  // missed it, so the step was summarised as `Used PowerShell (1 step).`
  assert.equal(summary('PowerShell', 'Exit code 1'), 'Hit an issue in PowerShell: command returned a non-zero exit');
  assert.equal(summary('terminal', 'Exit code 1'), 'Hit an issue in terminal: command returned a non-zero exit');
  assert.equal(summary('Bash', 'exit 1'), 'Hit an issue in Bash: command returned a non-zero exit');
});

test('a zero exit code is not a failure', () => {
  assert.equal(summary('PowerShell', 'Exit code 0'), 'Used PowerShell (1 step).');
  assert.equal(summary('Bash', 'all good, exit 0'), 'Used Bash (1 step).');
});

test('a successful PowerShell step is summarised as it was', () => {
  assert.equal(summary('PowerShell', 'Listing C:\\work\n    main.mjs'), 'Used PowerShell touching main.mjs.');
});

test('a non-shell tool is not read for exit codes', () => {
  // Only a shell's output is a command result; a Read's text may quote anything.
  assert.equal(summary('Read', 'exit 1'), 'Used Read (1 step).');
});

test('the shell-tool list is not duplicated', () => {
  // The bug was a third copy that fell behind. Assert the file has one import
  // instead of its own pattern.
  const source = readFileSync(new URL('./summaries.mjs', import.meta.url), 'utf8');
  assert.match(source, /import \{ SHELL_TOOLS \} from '\.\/call-category\.mjs'/);
  assert.doesNotMatch(source, /const SHELL_TOOLS = \//, 'summaries.mjs must not keep its own copy');
});
