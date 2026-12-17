import test from 'node:test';
import assert from 'node:assert/strict';

import { matchBatch, similarity } from './execution-correlation.mjs';

test('similarity and matchBatch correlate commands wrapped with sudo, time, exec, and command', () => {
  const wrappers = [
    'sudo -E npm test',
    'sudo -u root npm test',
    '/usr/bin/sudo -n -u deploy /bin/bash -c "npm test"',
    'time -p npm test',
    '/usr/bin/time npm test',
    'exec npm test',
    'command npm test',
  ];

  for (const wrapped of wrappers) {
    assert.equal(similarity(wrapped, { command: 'npm test' }), 1);
  }

  const matched = matchBatch(
    [{ id: 'e1', command: 'sudo -u root /bin/bash -c "npm test"', timestamp: 1000 }],
    [{ call_id: 'c1', args: JSON.stringify({ command: 'npm test' }), timestamp: 950 }],
  );
  assert.equal(matched.get('e1')?.call_id, 'c1');
});

test('does not leave bare wrapper names empty or false-match different commands', () => {
  assert.equal(similarity('sudo', { command: 'sudo' }), 1);
  assert.equal(similarity('sudo -u root npm run build', { command: 'npm test' }) < 0.6, true);
});
