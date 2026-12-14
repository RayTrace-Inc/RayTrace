// `kubectl create secret` always stores a secret, regardless of key name.
// `--from-literal=db=PASS` and `--from-literal=connection=PASS` were left
// unmasked by both redactors when the key name did not contain a secret word.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const SECRET = 'Sup3rSecret99';
const both = (command) => [redact(command).text, redactSecrets(command).text];

test('kubectl create secret --from-literal masks values under any key name in proxy and report', () => {
  for (const command of [
    `kubectl create secret generic s --from-literal=db=${SECRET}`,
    `kubectl create secret generic s --from-literal=connection=${SECRET}`,
    `kubectl -n prod create secret generic s --from-literal db=${SECRET}`,
    `kubectl create secret generic s --from-literal=conn="host=db;pw=${SECRET}"`,
    `kubectl create secret generic s --from-literal=db='${SECRET};x'`,
    `kubectl create secret generic s --from-literal=url='postgres://h/db?a=1&k=${SECRET}'`,
    `kubectl create secret generic s --from-literal=conn="a;b" --from-literal=db=${SECRET}`,
    `kubectl create secret generic s --from-literal='db=my secret pass'`,
    `kubectl create secret generic s --from-literal="db=my secret pass"`,
    `kubectl create secret tls my-tls --from-literal=tls.key=${SECRET}`,
  ]) {
    for (const text of both(command)) {
      assert.equal(text.includes(SECRET) || text.includes('secret pass'), false, `kept secret: ${command} -> ${text}`);
      assert.match(text, /\[REDACTED/, `missing marker: ${command} -> ${text}`);
    }
  }
});

test('kubectl --from-file, $VAR, --docker-username, and configmap stay readable', () => {
  for (const command of [
    'kubectl create secret generic s --from-file=db=./secret.txt',
    'kubectl create secret generic s --from-literal=db=$DB_PASS',
    "kubectl create secret generic s --from-literal='db=$DB_PASS'",
    'kubectl create secret docker-registry reg --docker-username=deploy',
    `kubectl create configmap cfg --from-literal=db=${SECRET}`,
  ]) {
    for (const text of both(command)) {
      assert.equal(text, command, `masked non-secret: ${command} -> ${text}`);
    }
  }
});

test('long lines with repeated non-secret kubectl mentions stay linear', () => {
  const longLine = 'run kubectl get pods, '.repeat(20000) + '--from-literal';
  const started = Date.now();
  const [traceOut, reportOut] = both(longLine);
  const elapsed = Date.now() - started;
  assert.equal(traceOut, longLine);
  assert.equal(reportOut, longLine);
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
});
