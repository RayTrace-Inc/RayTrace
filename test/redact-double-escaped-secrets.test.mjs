// A secret can arrive behind more than one level of escaping.
//
// #734 taught both redactors to read a value that starts on `\"` -- one
// backslash escaping the quote, which is what a JSON string of a command looks
// like. Nest that one level and the run in front of the quote grows:
//
//   docker login -p "Tr0ub4dor3x"            the command
//   docker login -p \"Tr0ub4dor3x\"          JSON.stringify once        (#734)
//   docker login -p \\\"Tr0ub4dor3x\\\"      JSON.stringify twice
//
// The inputs below are built with `JSON.stringify`, not typed as JS literals:
// a literal `'\\"x\\"'` is *one* backslash at runtime, which is the form #734
// already handles, so a literal cannot express the case this test is about.
//
// Two backslashes in front of a quote is a literal backslash that escapes
// nothing, so the quote after it is live and the value starts there. Both
// redactors read a run of any length as "an escaped quote" and started the
// value on a backslash they could not consume, so the secret went through.
//
// The nested form is what a shell wrapper produces. `bash -c "docker login -p
// \"...\""` is one command whose own quotes are escaped for the wrapper, and a
// tool call then carries it as `arguments`, which is itself a JSON string.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact, redactValue } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRETS = ['Tr0ub4dor3x', 'hunter2', 's3cr3t'];

const leaks = (text) => SECRETS.filter((secret) => text.includes(secret));
const textOf = (result) => (result && typeof result === 'object' ? result.text : result);

test('a command escaped twice is masked by both redactors', () => {
  const commands = [
    'docker login -p "Tr0ub4dor3x" registry.io',
    'redis-cli -a "s3cr3t" ping',
    'curl -u "admin:hunter2" https://example.test',
  ];
  for (const command of commands) {
    // JSON.stringify once is #734's case, twice is this one.
    const twice = JSON.stringify(JSON.stringify(command));
    assert.deepEqual(leaks(textOf(redact(twice))), [], `proxy kept it: ${twice}`);
    assert.deepEqual(leaks(textOf(redactSecrets(twice))), [], `report kept it: ${twice}`);
  }
});

test('the one-level form #734 fixed still works', () => {
  for (const command of [
    'docker login -p "Tr0ub4dor3x" registry.io',
    'curl -u "admin:hunter2" https://example.test',
  ]) {
    const once = JSON.stringify(command);
    assert.deepEqual(leaks(textOf(redact(once))), [], `proxy kept it: ${once}`);
    assert.deepEqual(leaks(textOf(redactSecrets(once))), [], `report kept it: ${once}`);
  }
});

test('the bare command is unaffected', () => {
  for (const command of [
    'docker login -p "Tr0ub4dor3x" registry.io',
    'curl -u "admin:hunter2" https://example.test',
    'redis-cli -a s3cr3t ping',
  ]) {
    assert.deepEqual(leaks(textOf(redact(command))), [], `proxy kept it: ${command}`);
    assert.deepEqual(leaks(textOf(redactSecrets(command))), [], `report kept it: ${command}`);
  }
});

test('every escaping level keeps its quotes, so the text still parses', () => {
  // The mask must not eat the quotes around the value: the stored arguments are
  // re-parsed by the dashboard and by `raytrace export`, and the report text is
  // pasted into PR comments.
  const twice = JSON.stringify(JSON.stringify('docker login -p "Tr0ub4dor3x" registry.io'));
  const proxyOut = textOf(redact(twice));
  assert.deepEqual(leaks(proxyOut), []);
  // Same number of quotes as before the mask, so the string is still JSON.
  assert.equal((proxyOut.match(/"/g) ?? []).length, (twice.match(/"/g) ?? []).length, proxyOut);
  assert.doesNotThrow(() => JSON.parse(proxyOut));

  const reportOut = textOf(redactSecrets(twice));
  assert.deepEqual(leaks(reportOut), []);
  assert.equal((reportOut.match(/"/g) ?? []).length, (twice.match(/"/g) ?? []).length, reportOut);
});

test('the user name and the surrounding command stay readable', () => {
  const twice = JSON.stringify(JSON.stringify('curl -u "admin:hunter2" https://example.test'));
  const out = textOf(redact(twice));
  assert.match(out, /admin:/);
  assert.match(out, /https:\/\/example\.test/);
});

test('a shell wrapper around a quoted secret is masked end to end', () => {
  // The shape the bug arrives in: the wrapper escapes the inner quotes, and the
  // tool call carries the whole thing as `arguments`, which is a JSON string.
  const inner = 'docker login -p "Tr0ub4dor3x" registry.io';
  const wrapped = `bash -c "${inner.replace(/"/g, '\\"')}"`;
  const args = JSON.stringify({ command: wrapped });
  const out = redactValue({ arguments: args }).value.arguments;
  assert.deepEqual(leaks(out), [], `proxy kept it: ${out}`);
  assert.doesNotThrow(() => JSON.parse(out));
  // The wrapper's own quoting survives, so the log still shows what ran.
  assert.match(JSON.parse(out).command, /^bash -c "/);
});

test('a password containing a colon is masked whole in the report', () => {
  // The user name is not the secret; the password is, and it may hold a colon.
  const out = textOf(redactSecrets('curl -u admin:Zq8:Lm2Nx4Rt6 https://example.test'));
  assert.equal(out.includes('Lm2Nx4Rt6'), false, out);
  assert.match(out, /admin:/);
});

test('an empty quoted value is still empty', () => {
  // Skipping a backslash run must not swallow the rest of the line.
  for (const command of ['ssh-keygen -N "" -f /tmp/k', 'ssh-keygen -N \\"\\" -f /tmp/k']) {
    assert.equal(textOf(redact(command)), command);
    assert.equal(textOf(redactSecrets(command)), command);
  }
});

test('a literal backslash in a path is not read as an escape', () => {
  for (const command of ['net use Z: \\\\server\\share hunter2', 'docker login -p C:\\Users\\me\\pw.txt']) {
    assert.doesNotThrow(() => redact(command));
    assert.doesNotThrow(() => redactSecrets(command));
  }
});
