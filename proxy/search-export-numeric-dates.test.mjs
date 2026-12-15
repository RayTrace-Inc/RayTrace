// Compact numeric date strings like `20261201` or `2026` must not be parsed
// as 1970 epoch milliseconds in `after:`/`before:` or `--since`; real epoch ms
// timestamps have at least 12 digits.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSearchQuery } from './search.mjs';
import { exportDatasetCommand } from '../src/dataset-export.mjs';

test('search rejects short numeric after:/before: values like 20261201 and 2026', () => {
  for (const q of ['after:20261201', 'before:20261201', 'after:2026', 'before:12345']) {
    const parsed = parseSearchQuery(q);
    assert.equal(parsed.errors.length > 0, true, `expected error for ${q}`);
  }
  const epoch = parseSearchQuery('after:1767225600000');
  assert.deepEqual(epoch.errors, []);
  const zero = parseSearchQuery('after:0');
  assert.deepEqual(zero.errors, []);
});

test('dataset export rejects short numeric --since values like 20261201 while keeping 0', async () => {
  for (const since of ['20261201', '2026', '12345']) {
    await assert.rejects(() => exportDatasetCommand({ since }, { traces: [] }), /Invalid --since/);
  }
  await assert.doesNotReject(() => exportDatasetCommand({ since: '0' }, { traces: [], stdout: { write: () => {} } }));
});
