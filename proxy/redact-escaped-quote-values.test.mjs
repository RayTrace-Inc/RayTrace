import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactValue } from './redact.mjs';

test('redact and redactValue mask quoted secrets containing escaped quotes or backslashes across bare and JSON-serialized inputs', () => {
  const bareAssign = redact('PASSWORD="ab\\"cdef123456"').text;
  assert.equal(bareAssign.includes('cdef123456'), false);
  assert.match(bareAssign, /\[REDACTED(?::|\])/);

  const jsonAssign = redact(JSON.stringify({ command: 'PASSWORD="ab\\cdef123456"' })).text;
  assert.equal(jsonAssign.includes('cdef123456'), false);
  assert.match(jsonAssign, /\[REDACTED(?::|\])/);

  const jsonSpacedFlag = redact(JSON.stringify({ command: 'mytool --password "ab\\cdef123456"' })).text;
  assert.equal(jsonSpacedFlag.includes('cdef123456'), false);
  assert.match(jsonSpacedFlag, /\[REDACTED(?::|\])/);

  const bareDocker = redact('docker login -p "ab\\"cdef123456" ghcr.io').text;
  assert.equal(bareDocker.includes('cdef123456'), false);
  assert.match(bareDocker, /\[REDACTED(?::|\])/);

  const jsonDocker = redact(JSON.stringify({ command: 'docker login -p "ab\\"cdef123456" ghcr.io' })).text;
  assert.equal(jsonDocker.includes('cdef123456'), false);
  assert.match(jsonDocker, /\[REDACTED(?::|\])/);

  const argvDocker = redactValue(['docker', 'login', '-p', 'abc "def" ghi']).value;
  assert.equal(argvDocker[3].includes('def'), false);
  assert.match(argvDocker[3], /\[REDACTED(?::|\])/);
});
