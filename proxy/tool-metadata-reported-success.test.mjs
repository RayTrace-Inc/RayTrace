import test from 'node:test';
import assert from 'node:assert/strict';
import { reportedSuccess, toolResultFacts, toolResultStatus } from './tool-metadata.mjs';

test('reportedSuccess returns false for non-zero exit_code and Script failed results', () => {
  const nonZeroItem = { type: 'function_call_output', exit_code: 1, output: 'boom' };
  assert.equal(toolResultFacts(nonZeroItem).exitCode, 1);
  assert.equal(toolResultStatus(nonZeroItem), 'Failed');
  assert.equal(reportedSuccess(nonZeroItem), false);

  const nonZeroPayload = { type: 'function_call_output', output: { exit_code: 2, output: 'err' } };
  assert.equal(toolResultFacts(nonZeroPayload).exitCode, 2);
  assert.equal(reportedSuccess(nonZeroPayload), false);

  const scriptFailed = { type: 'function_call_output', output: 'Script failed: ENOENT' };
  assert.equal(toolResultStatus(scriptFailed), 'Failed');
  assert.equal(reportedSuccess(scriptFailed), false);

  const zeroItem = { type: 'function_call_output', exit_code: 0, output: 'ok' };
  assert.equal(toolResultFacts(zeroItem).exitCode, 0);
  assert.equal(reportedSuccess(zeroItem), true);
});
