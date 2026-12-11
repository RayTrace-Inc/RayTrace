import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTimeLeft, sharePrompt, revokeShare } from '../src/share.mjs';

test('formatTimeLeft: formats remaining duration correctly', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  t.after(() => t.mock.timers.reset());
  const now = Date.now() / 1000;
  assert.equal(formatTimeLeft(now - 10), 'expired');
  // Mid-bucket, not exact multiples: formatTimeLeft floors, so +1800 reads
  // '29 min' after any elapsed time.
  assert.equal(formatTimeLeft(now + 1830), '30 min');
  assert.equal(formatTimeLeft(now + 7260), '2 h');
});

test('sharePrompt: rejects empty trace ID', async () => {
  await assert.rejects(
    async () => sharePrompt(''),
    /Trace ID is required/,
  );
  await assert.rejects(
    async () => sharePrompt('   '),
    /Trace ID is required/,
  );
});

test('revokeShare: rejects empty share ID', async () => {
  await assert.rejects(
    async () => revokeShare(''),
    /Share ID is required/,
  );
  await assert.rejects(
    async () => revokeShare('   '),
    /Share ID is required/,
  );
});

test('formatTimeLeft: a link with seconds left does not read as a fresh minute', (t) => {
  // Rounding said `0 min` for 10 s and `1 min` for 40 s, so a link that had
  // just been created and one about to expire could print the same thing.
  // Mock the clock: exact-second assertions race real elapsed time otherwise.
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  t.after(() => t.mock.timers.reset());
  const now = Date.now() / 1000;
  assert.equal(formatTimeLeft(now + 10), '10 s');
  assert.equal(formatTimeLeft(now + 59), '59 s');
  assert.equal(formatTimeLeft(now + 61), '1 min');
  assert.equal(formatTimeLeft(now + 119), '1 min');
  assert.equal(formatTimeLeft(now + 3599), '59 min');
  assert.equal(formatTimeLeft(now + 3601), '1 h');
  // Never `0 min`.
  for (let s = 1; s < 60; s += 1) assert.doesNotMatch(formatTimeLeft(now + s), /^0 /, `${s} s`);
});
