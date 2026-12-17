import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDatasetRecords } from '../src/dataset-export.mjs';

test('buildDatasetRecords marks status "killed" as executed: true and succeeded: false', () => {
  const records = buildDatasetRecords({
    id: 't1',
    startedAt: '2026-01-01T00:00:00Z',
    events: [],
    callVerifications: [
      { call_id: 'c1', exchange_id: 'e1', name: 'Bash', kind: 'command', status: 'killed', exit_code: null, kernel_confirmed: true },
      { call_id: 'c2', exchange_id: 'e1', name: 'Bash', kind: 'command', status: 'killed', exit_code: null, kernel_confirmed: false },
    ],
  });

  assert.equal(records.length, 2);
  for (const r of records) {
    assert.equal(r.labels.executed, true, r.call_id);
    assert.equal(r.labels.succeeded, false, r.call_id);
  }
});
