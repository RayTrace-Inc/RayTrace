import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { checkPolicy, displayPath } from '../src/policy.mjs';

// `join` uses the platform separator, so on Windows the relative path it
// produces contains backslashes. displayPath must still render it with forward
// slashes, matching the CLI output the policy commands promise on every OS.
test('displayPath renders nested relative paths with forward slashes on every platform', () => {
  const root = resolve('project');
  const file = join(root, '.raytrace', 'files.yaml');
  const shown = displayPath(file, root);
  assert.equal(shown, '.raytrace/files.yaml');
  assert.ok(!shown.includes('\\'), 'display path must not contain a backslash separator');
});

test('displayPath leaves a path outside the root as an absolute fallback', () => {
  const root = resolve('project');
  const outside = resolve('elsewhere', 'files.yaml');
  assert.equal(displayPath(outside, root), outside);
});

test('checkPolicy multi-op result includes the access operation', () => {
  const result = checkPolicy('src/main.mjs', { projectRoot: resolve('.'), json: true });
  assert.ok('operations' in result, 'result must have an operations map');
  assert.ok('access' in result.operations, '"access" must be one of the checked operations');
});
