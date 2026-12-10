// Claim warnings are what a person reads when an agent says it did something
// the evidence does not back up, so a missing field must not turn the warning
// into a message about the report itself. `claim-warnings.mjs` had no tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWarnings } from '../src/claim-warnings.mjs';

test('claimWarnings: keeps trace-level claim flags, and drops ones without a summary', () => {
  const warnings = claimWarnings({
    claimFlags: [
      { kind: 'test', summary: 'Claimed tests pass.', exchange_id: 'e1', output_index: 0 },
      { kind: 'test' }, // no summary: nothing to show a person
      { kind: 'test', summary: 42 }, // not a string
    ],
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], { kind: 'test', summary: 'Claimed tests pass.', exchange_id: 'e1', output_index: 0 });
});

test('claimWarnings: a file claim with no path does not read "an edit to undefined"', () => {
  // The bug: `claim.path` was interpolated straight into the sentence, so a
  // claim the recorder could not name printed
  // "Claimed an edit to undefined, ...".
  for (const fileClaims of [[{}], [{ path: '' }], [{ path: null }], [{ path: 7 }], [undefined]]) {
    const [warning] = claimWarnings({ events: [{ exchange_id: 'e1', output_index: 2, fileClaims }] });
    assert.ok(warning, `no warning for ${JSON.stringify(fileClaims)}`);
    assert.equal(warning.summary, 'Claimed a file edit, but no matching change was recorded.');
    assert.doesNotMatch(warning.summary, /undefined|null|\b7\b/);
    // The step it came from is still attached, so the warning stays actionable.
    assert.equal(warning.exchange_id, 'e1');
    assert.equal(warning.output_index, 2);
  }
});

test('claimWarnings: a named file keeps the path in the sentence', () => {
  const [warning] = claimWarnings({ events: [{ exchange_id: 'e1', fileClaims: [{ path: 'src/app.mjs' }] }] });
  assert.equal(warning.summary, 'Claimed an edit to src/app.mjs, but no matching change was recorded.');
  assert.equal(warning.kind, 'file');
});

test('claimWarnings: test claims keep their own summary and drop nameless ones', () => {
  const warnings = claimWarnings({
    events: [{
      exchange_id: 'e1',
      testClaims: [{ summary: 'Claimed a passing test run with no test executed.' }, {}, { summary: 9 }],
    }],
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'test');
  assert.equal(warnings[0].summary, 'Claimed a passing test run with no test executed.');
});

test('claimWarnings: file warnings come before test warnings, per event', () => {
  const warnings = claimWarnings({
    events: [{
      exchange_id: 'e1',
      fileClaims: [{ path: 'a.js' }],
      testClaims: [{ summary: 'test claim' }],
    }],
  });
  assert.deepEqual(warnings.map((w) => w.kind), ['file', 'test']);
});

test('claimWarnings: an empty or partial trace yields nothing, never throws', () => {
  assert.deepEqual(claimWarnings({}), []);
  assert.deepEqual(claimWarnings({ claimFlags: [], events: [] }), []);
  assert.deepEqual(claimWarnings({ events: [{}, { fileClaims: [] }, { testClaims: [] }] }), []);
  // An event with no exchange id still produces a warning, just unattached.
  const [warning] = claimWarnings({ events: [{ fileClaims: [{ path: 'a.js' }] }] });
  assert.equal(warning.exchange_id, null);
  assert.equal(warning.output_index, null);
});
