import test from 'node:test';
import assert from 'node:assert/strict';

import { failureSignature, normalizeErrorLine } from './failure-signature.mjs';

test('preserves URL paths instead of rewriting them as filesystem <dir>/basename', () => {
  const line = normalizeErrorLine('GET http://127.0.0.1:49152/api/v1/runs?id=12345 failed with 500');
  assert.equal(line, 'get http://127.0.0.1:<n>/api/v1/runs?id=12345 failed with 500');

  const httpsLine = normalizeErrorLine('Request to https://api.github.com/repos/org/repo/issues failed');
  assert.equal(httpsLine, 'request to https://api.github.com/repos/org/repo/issues failed');

  assert.equal(normalizeErrorLine('at file:///home/u/a/b/c.js:12:4'), 'at file://<dir>/c.js:<n>');
  assert.equal(normalizeErrorLine('cwd:/home/u/proj/src/a.js failed'), 'cwd:<dir>/a.js failed');
  assert.equal(normalizeErrorLine('C:/x/y/z.js missing'), 'c:<dir>/z.js missing');
});

test('includes Rust panic message line so distinct panics at the same location get distinct signatures', () => {
  const panicA = failureSignature({
    errorText: "thread 'main' panicked at src/main.rs:42:9:\nindex out of bounds: the len is 2 but the index is 3",
    exitCode: 101,
    toolName: 'Bash',
  });
  const panicB = failureSignature({
    errorText: "thread 'main' panicked at src/main.rs:42:9:\ncalled Option::unwrap() on a None value",
    exitCode: 101,
    toolName: 'Bash',
  });

  assert.equal(panicA.label.includes('index out of bounds'), true);
  assert.equal(panicB.label.includes('called option::unwrap() on a none value'), true);
  assert.notEqual(panicA.signature, panicB.signature);
});
