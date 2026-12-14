import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateClaimStep } from './eval-auto-labels.mjs';

test('evaluateClaimStep matches snapshot paths across workspace/sandbox prefixes on whole path boundaries', () => {
  const verified = evaluateClaimStep({
    text: 'Updated `src/app.ts`.',
    sessionId: 's1',
    claimAt: 2000,
    snapshots: [{
      id: 'snap1',
      sessionId: 's1',
      at: 1500,
      changes: [{ path: '/workspace/src/app.ts', status: 'M' }],
    }],
  });
  assert.deepEqual(verified, {
    label: 'verified',
    evidence: { table: 'workspace_snapshots', id: 'snap1' },
  });

  // Whole-segment boundary check: lib/ab.ts must NOT satisfy a claim for b.ts
  const partial = evaluateClaimStep({
    text: 'Updated `b.ts`.',
    sessionId: 's1',
    claimAt: 2000,
    snapshots: [{
      id: 'snap2',
      sessionId: 's1',
      at: 1500,
      changes: [{ path: 'lib/ab.ts', status: 'M' }],
    }],
  });
  assert.deepEqual(partial, { label: 'unverified' });
});
