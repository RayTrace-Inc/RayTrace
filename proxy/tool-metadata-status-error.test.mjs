import test from 'node:test';
import assert from 'node:assert/strict';

import { reportedSuccess, toolResultFacts, toolResultStatus } from './tool-metadata.mjs';

test('treats status "error" as failed in toolResultStatus, reportedSuccess, and toolResultFacts', () => {
  const item = { status: 'error', output: 'boom' };
  assert.equal(toolResultStatus(item), 'Failed');
  assert.equal(reportedSuccess(item), false);
  assert.equal(toolResultFacts(item).impliedSuccess, undefined);
});

test('keeps status "completed" and status "failed" behaving consistently', () => {
  const completed = { status: 'completed', output: 'done' };
  assert.equal(toolResultStatus(completed), 'Result received');
  assert.equal(reportedSuccess(completed), true);

  const failed = { status: 'failed', output: 'boom' };
  assert.equal(toolResultStatus(failed), 'Failed');
  assert.equal(reportedSuccess(failed), false);
  assert.equal(toolResultFacts(failed).impliedSuccess, undefined);
});
