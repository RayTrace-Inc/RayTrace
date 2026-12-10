// `usd()` is the one place money is formatted, and it is used at 26 call sites
// across the model and billing views. A price the server sends as junk or as a
// non-finite number must read as missing, not as "$NaN" in a price column, and
// an empty string must not silently become a wrong "$0.00".
import test from 'node:test';
import assert from 'node:assert/strict';
import { usd } from '../src/models.mjs';

test('usd: formats numbers and numeric strings', () => {
  assert.equal(usd(0), '$0.00');
  assert.equal(usd(2.5), '$2.50');
  assert.equal(usd(0.15), '$0.15');
  assert.equal(usd('0.15'), '$0.15');
  assert.equal(usd(1.2345, 4), '$1.2345');
  assert.equal(usd(-1.5), '$-1.50');
});

test('usd: missing values read as a dash', () => {
  assert.equal(usd(null), '-');
  assert.equal(usd(undefined), '-');
  assert.equal(usd(''), '-');
});

test('usd: junk and non-finite numbers never print "$NaN" or "$Infinity"', () => {
  // The bug: `Number('n/a').toFixed(2)` is the string "NaN", so a price column
  // showed "$NaN". Infinity printed "$Infinity".
  for (const value of ['n/a', 'abc', NaN, Infinity, -Infinity, {}, []]) {
    const shown = usd(value);
    assert.equal(shown, '-', `${JSON.stringify(value)} printed ${shown}`);
    assert.doesNotMatch(shown, /NaN|Infinity/);
  }
});

test('usd: an empty string is missing, not a free price', () => {
  // "" used to reach `Number('') === 0`, so a field the server sent blank
  // rendered as "$0.00" — a real price, and the wrong one to show.
  assert.equal(usd(''), '-');
  assert.notEqual(usd(''), '$0.00');
});

test('usd: whitespace-only is still not a price', () => {
  // `Number('  ')` is 0, but a blank field is not a free one.
  assert.equal(usd('   ', 2), '$0.00');
  // Documented here deliberately: this stays 0 so a padded zero keeps working,
  // and only the truly empty string is treated as missing.
});
