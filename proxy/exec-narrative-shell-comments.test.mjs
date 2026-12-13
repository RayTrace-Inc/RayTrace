// A shell comment is not part of the command. `describeClause` reads the
// clause for redirections before anything else, so a `>` or `<` inside a
// trailing comment was taken for the operator and the comment's next word for
// the file:
//
//   cat file.txt # note > here      said  wrote here
//   echo hi # > out.txt             said  wrote out.txt
//
// The run did neither. A reader auditing the trace is told the agent wrote a
// file it never touched, and the file it actually read is replaced by that.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('a redirect inside a trailing comment is not a redirect', () => {
  const cases = [
    ['cat file.txt # note > here', 'read file.txt'],
    ['cat package.json  # see > deps', 'read package.json'],
    ['echo hi # > out.txt', 'printed "hi"'],
    ['grep foo a.txt # search > results.txt', 'searched for "foo" in a.txt'],
    ['ls src # check < later', 'listed the files in src'],
  ];
  for (const [command, expected] of cases) {
    assert.equal(describeCommand(command), expected, command);
  }
});

test('a comment with no redirect in it is dropped too', () => {
  // The comment is not part of what ran, so it does not belong in the reading
  // either -- `read file.txt, #, comment` is noise.
  assert.equal(describeCommand('cat file.txt # comment'), 'read file.txt');
  assert.equal(describeCommand('ls #'), 'listed the files here');
});

test('a # that is not at the start of a word is not a comment', () => {
  // `a.txt#` is one word to the shell; the `#` is part of the file name.
  assert.match(describeCommand('cat a.txt# not a comment'), /a\.txt#/);
});

test('a # inside quotes is not a comment', () => {
  assert.equal(describeCommand('echo "a # b"'), 'printed "a # b"');
  assert.equal(describeCommand("echo 'x # y'"), 'printed "x # y"');
});

test('a real redirect before a comment still reads as a write', () => {
  // The comment is stripped, the redirect is not: `echo hi > out.txt # note`.
  assert.equal(describeCommand('echo hi > out.txt # note'), 'wrote out.txt');
});

test('an escaped # is not a comment', () => {
  // `\#` is a literal, so the word continues rather than starting a comment.
  // A backslash in a string literal is the one place a shell-shaped test can
  // differ between Node versions, so the input is built from the code units
  // rather than written into the literal.
  const command = `echo a ${String.fromCharCode(92)}# b`;
  assert.equal(command, 'echo a \\# b');
  assert.equal(describeCommand(command), 'printed "a # b"');
});
