import test from 'node:test';
import assert from 'node:assert/strict';

import { failureSignature } from './failure-signature.mjs';

test('omits trailing separator when errorText normalizes to empty with an exitCode', () => {
  const empty = failureSignature({ errorText: '', exitCode: 1, toolName: 'Bash' });
  assert.equal(empty.label, 'exit 1');

  const whitespaceOnly = failureSignature({ errorText: '   \n\t  ', exitCode: 2, toolName: 'Bash' });
  assert.equal(whitespaceOnly.label, 'exit 2');
});

test('keeps separator when errorText produces a non-empty label without exit', () => {
  const res = failureSignature({ errorText: 'EACCES: permission denied', exitCode: 1, toolName: 'Bash' });
  assert.equal(res.label, 'exit 1 · eacces: permission denied');
});
