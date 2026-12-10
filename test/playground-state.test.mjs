import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedLimitOptions, clampLimitValue, diffQueryParams, MINUTE_LIMITS, REPEAT_LIMITS } from '../dashboard/app/playground-state.ts';

test('clampLimitValue keeps minutes and repeats within server-enforced preview limits', () => {
  assert.deepEqual(allowedLimitOptions(MINUTE_LIMITS, 5), [5]);
  assert.equal(clampLimitValue(10, MINUTE_LIMITS, 5), 5);
  assert.equal(clampLimitValue(10, MINUTE_LIMITS, 3), 3);
  assert.equal(clampLimitValue(5, REPEAT_LIMITS, 3), 3);
  assert.equal(clampLimitValue(3, REPEAT_LIMITS, 2), 1);
  assert.equal(clampLimitValue(10, MINUTE_LIMITS, undefined), 10);
});

test('diffQueryParams extracts stable primitive diff keys independent of Fork object identity', () => {
  const forkA = {
    parent: 'rtp-' + '1'.repeat(32),
    comparison: { original: 'c_orig', fork: 'c_fork', same_files: false, changes: [] },
  };
  const forkB = {
    parent: 'rtp-' + '1'.repeat(32),
    comparison: { original: 'c_orig', fork: 'c_fork', same_files: false, changes: [] },
  };
  assert.deepEqual(diffQueryParams(forkA, 'src/api.ts'), diffQueryParams(forkB, 'src/api.ts'));
  assert.equal(diffQueryParams({ parent: 'rtp-1', comparison: undefined }, 'src/api.ts'), null);
});
