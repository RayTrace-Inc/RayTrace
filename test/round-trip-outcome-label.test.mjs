import test from 'node:test';
import assert from 'node:assert/strict';
import * as utils from '../dashboard/app/trace-utils.ts';

const done = (responseStatus, http = 200) => ({ title: `Exchange complete · ${http}`, raw: JSON.stringify({ response_status: responseStatus, http_status: http }) });

test('a round trip says how it ended: an answer cut off at max_tokens is incomplete, not failed', () => {
  assert.equal(utils.completionOutcome(done('completed')), null);
  assert.equal(utils.completionOutcome(done('incomplete')), 'incomplete');
  assert.equal(utils.completionOutcome(done('cancelled')), 'cancelled');
  assert.equal(utils.completionOutcome(done('failed')), 'failed');
  assert.equal(utils.completionOutcome(done(undefined, 500)), 'failed');
  assert.equal(utils.completionOutcome({ title: 'Model answer', raw: '{}' }), null);
});

test('every outcome still counts as an action, as before', () => {
  for (const status of ['incomplete', 'cancelled', 'failed']) assert.equal(utils.completionFailed(done(status)), true);
  assert.equal(utils.completionFailed(done('completed')), false);
});
