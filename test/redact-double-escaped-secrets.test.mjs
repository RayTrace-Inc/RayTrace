// A secret can arrive behind more than one level of escaping.
//
// #734 taught both redactors to read a value that starts on `\"` -- one
// backslash escaping the quote, which is what a JSON string of a command looks
// like. Nest that one level and the run in front of the quote is even:
//
//   docker login -p "Tr0ub4dor3x"          the command
//   docker login -p \"Tr0ub4dor3x\"        inside a JSON string   (#734)
//   docker login -p \\"Tr0ub4dor3x\\"      inside a JSON string of a JSON string
//
// The `\\` is a literal backslash that escapes nothing, so the quote after it is
// live and the value starts there. Both redactors read a run of any length as
// "an escaped quote" and started the value on a backslash they could not
// consume, so the secret went through verbatim.
//
// The nested form is what a shell wrapper produces. `bash -c "docker login -p
// \"...\""` is one command whose own quotes are escaped for the wrapper; a tool
// call then carries it as `arguments`, which is itself a JSON string.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact, redactValue } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRETS = ['Tr0ub4dor3x', 'hunter2', 's3cr3t'];

function leaks(text) {
  return SECRETS.filter((secret) => text.includes(secret));
}

test('a value behind two levels of escaping is masked by both redactors', () => {
  const cases = [
    'docker login -p \\"Tr0ub4dor3x\\" registry.io',
    'redis-cli -a \\"s3cr3t\\" ping',
    'curl -u \\"admin:hunter2\\" https://example.test',
  ];
  for (const command of cases) {
    assert.deepEqual(leaks(redact(command).text), [], `proxy kept it: ${command}`);
    assert.deepEqual(leaks(redactSecrets(command).text), [], `report kept it: ${command}`);
  }
});

test('the one-level form #734 fixed still works', () => {
  for (const command of [
    'docker login -p \\"Tr0ub4dor3x\\" registry.io',
    'curl -u \\"admin:hunter2\\" https://example.test',
  ]) {
    assert.deepEqual(leaks(redact(command).text), [], `proxy kept it: ${command}`);
    assert.deepEqual(leaks(redactSecrets(command).text), [], `report kept it: ${command}`);
  }
});

test('the unescaped form is unaffected', () => {
  for (const command of [
    'docker login -p "Tr0ub4dor3x" registry.io',
    'curl -u "admin:hunter2" https://example.test',
    'redis-cli -a s3cr3t ping',
  ]) {
    assert.deepEqual(leaks(redact(command).text), [], `proxy kept it: ${command}`);
    assert.deepEqual(leaks(redactSecrets(command).text), [], `report kept it: ${command}`);
  }
});

test('every escaping level keeps its quotes, so the text still parses', () => {
  // The mask must not eat the quotes around the value: the stored arguments are
  // re-parsed by the dashboard and by `raytrace export`, and the report text is
  // pasted into PR comments.
  const escaped = 'docker login -p \\"Tr0ub4dor3x\\" registry.io';
  const out = redact(escaped).text;
  assert.equal(out, 'docker login -p \\"[REDACTED:secret]\\" registry.io');
  // Still the same number of quotes as before the mask.
  assert.equal((out.match(/"/g) ?? []).length, 2, out);

  const reportOut = redactSecrets(escaped).text;
  assert.equal(reportOut, 'docker login -p \\"[REDACTED]\\" registry.io');
  assert.equal((reportOut.match(/"/g) ?? []).length, 2, reportOut);
});

test('the user name and the surrounding command stay readable', () => {
  const command = 'curl -u \\"admin:hunter2\\" https://example.test';
  assert.match(redact(command).text, /admin:/);
  assert.match(redact(command).text, /https:\/\/example\.test/);
});

test('a shell wrapper around a quoted secret is masked end to end', () => {
  // This is the shape the bug arrives in: the wrapper escapes the inner quotes,
  // and the tool call carries the whole thing as a JSON string.
  const inner = 'docker login -p "Tr0ub4dor3x" registry.io';
  const wrapped = `bash -c "${inner.replace(/"/g, '\\"')}"`;
  const args = JSON.stringify({ command: wrapped });
  const out = redactValue({ arguments: args }).value.arguments;
  assert.deepEqual(leaks(JSON.parse(out).command), [], `proxy kept it: ${out}`);
  // The wrapper's own quoting survives, so the log still shows what ran.
  assert.match(JSON.parse(out).command, /^bash -c "/);
});

test('an empty quoted value is still empty', () => {
  // Skipping a backslash run must not swallow the rest of the line.
  for (const command of ['ssh-keygen -N "" -f /tmp/k', 'ssh-keygen -N \\"\\" -f /tmp/k']) {
    assert.equal(redact(command).text, command);
    assert.equal(redactSecrets(command).text, command);
  }
});

test('a literal backslash in a path is not read as an escape', () => {
  // `C:\\Users\\me` and `\\\\server\\share` are paths, not quoting.
  for (const command of ['net use Z: \\\\server\\share hunter2', 'docker login -p C:\\Users\\me\\pw.txt']) {
    assert.doesNotThrow(() => redact(command));
    assert.doesNotThrow(() => redactSecrets(command));
  }
});
