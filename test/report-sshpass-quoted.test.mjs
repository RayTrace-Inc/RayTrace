import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('masks full quoted passwords with spaces for sshpass -p while keeping $VAR references', () => {
  for (const cmd of [
    'sshpass -p "my ssh pass 123" ssh user@host',
    "sshpass -p 'my ssh pass 123' scp file user@host:/tmp",
  ]) {
    const proxyOut = redact(cmd).text;
    assert.ok(!proxyOut.includes('my ssh pass 123') && !proxyOut.includes('pass 123'), `proxy leaked in: ${proxyOut}`);
    const reportOut = redactSecrets(cmd).text;
    assert.ok(!reportOut.includes('my ssh pass 123') && !reportOut.includes('pass 123'), `report leaked in: ${reportOut}`);
  }

  const ref = 'sshpass -p "$SSH_PASS" ssh user@host';
  assert.equal(redact(ref).text, ref);
  assert.equal(redactSecrets(ref).text, ref);
});
