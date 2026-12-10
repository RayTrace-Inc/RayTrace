// The "Did you mean" line under an unknown command must not depend on the
// order of the command list: the same typo has to suggest the same command
// every time, or the help output changes for no reason. `command-suggestion.mjs`
// had no tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closestCommand } from '../src/command-suggestion.mjs';

const COMMANDS = ['sandbox', 'sandboxes', 'search', 'share', 'start', 'status', 'stop'];

test('closestCommand: a short completion wins over a further edit', () => {
  assert.equal(closestCommand('shar', COMMANDS), 'share');
  assert.equal(closestCommand('shre', COMMANDS), 'share');
  assert.equal(closestCommand('statu', COMMANDS), 'status');
  // One trailing character is a completion, and the shortest one wins.
  assert.equal(closestCommand('sandboxe', COMMANDS), 'sandboxes');
});

test('closestCommand: equally close candidates give the same answer in any order', () => {
  // `stare` is one edit from both `share` and `start`. Before the fix the loop
  // kept whichever it met first, so the suggestion flipped with the order.
  const one = ['share', 'start'];
  const two = ['start', 'share'];
  const first = closestCommand('stare', one);
  assert.equal(first, closestCommand('stare', two), 'the suggestion depends on command order');
  // Deterministic across the full list too.
  assert.equal(closestCommand('stare', COMMANDS), closestCommand('stare', [...COMMANDS].reverse()));
});

test('closestCommand: ties resolve the same way every call', () => {
  const results = new Set();
  for (let i = 0; i < 20; i += 1) results.add(closestCommand('stare', COMMANDS));
  assert.equal(results.size, 1, `got ${[...results].join(', ')}`);
});

test('closestCommand: nothing close enough suggests nothing', () => {
  assert.equal(closestCommand('zzzzzzzz', COMMANDS), undefined);
  assert.equal(closestCommand('', COMMANDS), undefined);
  assert.equal(closestCommand(undefined, COMMANDS), undefined);
  assert.equal(closestCommand('share', []), undefined);
});

test('closestCommand: an exact command is not a typo', () => {
  // It is a completion of itself with a distance of zero.
  assert.equal(closestCommand('start', COMMANDS), 'start');
});

test('closestCommand: a candidate far in length is skipped, not scored', () => {
  // `sandbox-create` is 10 characters away from a 3-character input; it must
  // never be suggested as a typo fix.
  assert.equal(closestCommand('she', ['sandbox-create']), undefined);
});
