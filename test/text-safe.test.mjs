// `formatAge` reports how old a sandbox is in a list a person reads. Rounding
// to whole minutes said `0 min` for a sandbox created seconds ago, and `1 min`
// while it was still under a minute old, so two sandboxes a person had just
// created in a row looked the same age.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAge, safeOneLine, safeSlice } from '../src/text-safe.mjs';

test('formatAge: under a minute is seconds, never 0 min', () => {
  assert.equal(formatAge(0), '0 s');
  assert.equal(formatAge(1_000), '1 s');
  assert.equal(formatAge(40_000), '40 s');
  assert.equal(formatAge(59_999), '59 s');
  for (const ms of [0, 1, 15_000, 30_000, 59_000]) {
    assert.doesNotMatch(formatAge(ms), /min/, `${ms} ms must not read as minutes`);
  }
});

test('formatAge: floors at each boundary instead of rounding up', () => {
  assert.equal(formatAge(60_000), '1 min');
  assert.equal(formatAge(119_999), '1 min'); // not 2 min
  assert.equal(formatAge(3_599_000), '59 min'); // not 60 min
  assert.equal(formatAge(3_600_000), '1 h');
  assert.equal(formatAge(86_399_000), '23 h'); // not 24 h
  assert.equal(formatAge(86_400_000), '1 d');
});

test('formatAge: a negative or junk value cannot print a minus', () => {
  assert.equal(formatAge(-5_000), '0 s');
  assert.equal(formatAge(Number.NaN), '0 s');
  assert.equal(formatAge(undefined), '0 s');
  assert.doesNotMatch(formatAge(-5_000), /-/);
});

test('safeSlice: never splits a surrogate pair', () => {
  const emoji = '\u{1F600}'; // one code point, two UTF-16 units
  assert.equal(safeSlice(`${emoji}ab`, 1), '');
  assert.equal(safeSlice(`${emoji}ab`, 2), emoji);
  assert.equal(safeSlice(`a${emoji}b`, 2), 'a');
  assert.equal(safeSlice(`a${emoji}b`, 3), `a${emoji}`);
  // Walk UTF-16 units, not code points: no result may end on a lone high
  // surrogate, which is what a plain slice(max) would leave behind.
  for (let max = 0; max <= `a${emoji}b`.length; max += 1) {
    const out = safeSlice(`a${emoji}b`, max);
    const last = out.charCodeAt(out.length - 1);
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), `max=${max} left a high surrogate unpaired`);
  }
});

test('safeOneLine: collapses whitespace and keeps the ellipsis within max', () => {
  assert.equal(safeOneLine('  a\n\n b\tc  '), 'a b c');
  assert.equal(safeOneLine('abcdef', 1), '…');
  assert.equal(safeOneLine('abcdefgh', 5), 'abcd…');
});
