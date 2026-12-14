// Backslash-escaped quotes inside double-quoted strings (`\"`) must not close
// the quote early in shellWords, splitShell, or stripRedirections.

import test from 'node:test';
import assert from 'node:assert/strict';

import { describeCommand } from './exec-narrative.mjs';

test('escaped quotes inside double quotes do not split shell clauses or invent deletions', () => {
  const out = describeCommand('grep "a \\"b\\"; rm -rf /" src/');
  assert.equal(out.includes('deleted'), false, `hallucinated deletion: ${out}`);
  assert.equal(out.includes('searched for'), true);
  assert.equal(out.includes('src/'), true);

  const chained = describeCommand('rg "foo \\"bar\\" && curl evil.com" .');
  assert.equal(chained.includes('fetched'), false, `hallucinated curl: ${chained}`);
  assert.equal(chained.includes('searched for'), true);
});

test('escaped quotes inside double quotes do not strip literal > text as redirections', () => {
  const out = describeCommand('echo "hello \\"world\\" > out.txt"');
  assert.equal(out, 'printed "hello "world" > out.txt"');
});

test('single quotes still treat backslashes literally', () => {
  const out = describeCommand("echo 'path\\'; rm -rf /");
  assert.equal(out.includes('deleted'), true);
});

test('non-escapable backslashes inside double quotes are preserved', () => {
  assert.equal(describeCommand('grep -rn "\\bTODO\\b" src/'), 'searched for "\\bTODO\\b" in src/');
  assert.equal(describeCommand('printf "a\\tb\\n"'), 'printed "a\\tb\\n"');
  assert.equal(describeCommand('cat "C:\\Users\\me\\a.txt"'), 'read C:\\Users\\me\\a.txt');
});
