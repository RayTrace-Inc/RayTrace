// A long run of backslashes used to be quadratic in two places.
//
// `docker_auth` had an unbounded `\\*` on each side of `"auth"`, so a line of
// backslashes was rescanned for every position:
//
//   docker config: '"auth":' + '\\'.repeat(40000)      1261 ms
//
// and `backslashRun` walked the rest of the run from each position it was asked
// at, while the flag scanner asks at every backslash:
//
//   redact('\\'.repeat(40000))                          3944 ms
//
// Both are linear now, and every input takes milliseconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';

test('a long backslash run is linear, not quadratic', () => {
  for (const input of ['\\'.repeat(40000), '"auth":' + '\\'.repeat(40000) + '"x"', '\\'.repeat(40000) + '"auth":"x"']) {
    const started = Date.now();
    redact(input);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `${input.length} chars took ${elapsed} ms`);
  }
});

test('a docker auth entry still masks at each escaping depth', () => {
  const value = 'dXNlcjpwYXNz';
  for (const text of [
    `{"auths":{"r":{"auth":"${value}"}}}`,
    `{\\"auths\\":{\\"r\\":{\\"auth\\":\\"${value}\\"}}}`,
    `{\\\\\\"auth\\\\\\":\\\\\\"${value}\\\\\\"}`,
    `{${'\\'.repeat(7)}"auth${'\\'.repeat(7)}":${'\\'.repeat(7)}"${value}${'\\'.repeat(7)}"}`,
  ]) {
    assert.equal(redact(text).text.includes(value), false, text);
  }
});
