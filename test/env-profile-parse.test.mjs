// A `.env` file is a place secrets are typed by hand, so the parser must not
// quietly turn a typo into a different value: `KEY="` used to become an empty
// value, which then ran as empty instead of failing where the person could see
// it. `parseEnvFile` had no tests at all before this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvFile, parseVarPairs } from '../src/env-profile.mjs';

test('parseEnvFile: reads KEY=VALUE, export, comments and blank lines', () => {
  const text = [
    '# a comment',
    '',
    'PLAIN=value',
    'export EXPORTED=1',
    '  SPACED  =  kept  ',
    'EQUALS=a=b=c',
    'EMPTY=',
  ].join('\n');
  assert.deepEqual(parseEnvFile(text), {
    PLAIN: 'value',
    EXPORTED: '1',
    // The key is trimmed; the value keeps its space and loses the line's
    // trailing whitespace, which `trim()` removed before the split.
    SPACED: '  kept',
    EQUALS: 'a=b=c',
    EMPTY: '',
  });
});

test('parseEnvFile: unquotes a matching pair, including an empty one', () => {
  assert.deepEqual(parseEnvFile('A="quoted value"'), { A: 'quoted value' });
  assert.deepEqual(parseEnvFile("B='single'"), { B: 'single' });
  assert.deepEqual(parseEnvFile('C=""'), { C: '' });
  // Inner quotes that are not the delimiters are kept.
  assert.deepEqual(parseEnvFile('D="a\'b"'), { D: "a'b" });
});

test('parseEnvFile: an unbalanced quote is an error, not an empty secret', () => {
  // The bug: `startsWith` and `endsWith` are both true on one character, so
  // `KEY="` became ''. A secret silently running empty is worse than a stop.
  for (const line of ['TOKEN="', "TOKEN='", 'TOKEN=abc"', 'TOKEN="abc', "TOKEN=abc'"]) {
    assert.throws(() => parseEnvFile(line), /unbalanced quote/i, line);
  }
});

test('parseEnvFile: a broken line names the line, never the value', () => {
  // The message is shown at a terminal and can end up in a log, so it must not
  // echo what came after the `=`.
  const secret = 'sk-live-abcdef123456';
  assert.throws(() => parseEnvFile(`TOKEN="${secret}`), (err) => !err.message.includes(secret));
});

test('parseEnvFile: a line without `=` is rejected', () => {
  assert.throws(() => parseEnvFile('NOEQUALS'), /expected KEY=VALUE/i);
  assert.throws(() => parseEnvFile('=novalue'), /expected KEY=VALUE/i);
});

test('parseVarPairs: reads repeated --var flags the same way', () => {
  assert.deepEqual(parseVarPairs(['A=1', 'B=two=2']), { A: '1', B: 'two=2' });
  assert.throws(() => parseVarPairs(['NOEQUALS']), /Invalid --var/);
});
