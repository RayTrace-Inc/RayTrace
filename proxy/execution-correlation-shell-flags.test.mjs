import test from 'node:test';
import assert from 'node:assert/strict';
import { similarity } from './execution-correlation.mjs';

test('stripCommandWrapper strips -o pipefail, ksh, -- after -c, and inner wrappers inside eval', () => {
  assert.equal(similarity('bash -eo pipefail -c "npm test"', { command: 'npm test' }), 1);
  assert.equal(similarity('/bin/bash -o pipefail -lc "pytest -q"', { command: 'pytest -q' }), 1);
  assert.equal(similarity('ksh -o errexit -c "npm test"', { command: 'npm test' }), 1);
  assert.equal(similarity('/bin/bash -c -- "ls -la"', { command: 'ls -la' }), 1);
  assert.equal(
    similarity("eval 'export RAYTRACE_CALL_ID=c1\ntimeout 30 npm test'", { command: 'npm test' }),
    1,
  );
  assert.equal(
    similarity("eval 'export RAYTRACE_CALL_ID=c2\nbash -eo pipefail -c \"pytest -q\"'", { command: 'pytest -q' }),
    1,
  );
});
