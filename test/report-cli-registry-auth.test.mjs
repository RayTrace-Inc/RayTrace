import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks cargo login tokens, poetry http-basic passwords, and etcdctl --user passwords', () => {
  const cargoCmd = 'cargo login cio1234567890abcdef';
  assert.equal(redact(cargoCmd).text, 'cargo login [REDACTED:secret]');
  assert.equal(redactSecrets(cargoCmd).text, 'cargo login [REDACTED]');

  const poetryCmd = 'poetry config http-basic.myrepo alice supersecret123';
  assert.equal(redact(poetryCmd).text, 'poetry config http-basic.myrepo alice [REDACTED:secret]');
  assert.equal(redactSecrets(poetryCmd).text, 'poetry config http-basic.myrepo alice [REDACTED]');

  const etcdCmd = 'etcdctl --user root:supersecret123 get /foo';
  assert.equal(redact(etcdCmd).text, 'etcdctl --user root:[REDACTED:authorization] get /foo');
  assert.equal(redactSecrets(etcdCmd).text, 'etcdctl --user root:[REDACTED] get /foo');
});

test('redact preserves env refs, non-credential poetry config, and etcdctl without password', () => {
  const envCargo = 'cargo login $CARGO_REGISTRY_TOKEN';
  assert.equal(redact(envCargo).text, envCargo);
  assert.equal(redactSecrets(envCargo).text, envCargo);

  const poetryOther = 'poetry config virtualenvs.create false';
  assert.equal(redact(poetryOther).text, poetryOther);
  assert.equal(redactSecrets(poetryOther).text, poetryOther);

  const etcdUserOnly = 'etcdctl --user root get /foo';
  assert.equal(redact(etcdUserOnly).text, etcdUserOnly);
  assert.equal(redactSecrets(etcdUserOnly).text, etcdUserOnly);
});
