import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterPrompts, promptsEmptyMessage } from '../dashboard/app/prompts-state.ts';

test('RT-BUG-037: filterPrompts scopes by sandbox and selected day cleanly without false empty messages', () => {
  const traces = [
    { id: 't1', sandboxId: 'rtp-a', startedAt: '2026-12-08T10:00:00.000Z' },
    { id: 't2', sandboxId: 'rtp-b', startedAt: '2026-12-09T10:00:00.000Z' },
  ];

  // Filtering global or sandbox A by 2026-12-08 returns t1.
  assert.deepEqual(filterPrompts(traces, { box: 'rtp-a', day: '2026-12-08' }).map((t) => t.id), ['t1']);
  // After switching to sandbox B and resetting day to null, t2 appears instead of a false empty state.
  assert.deepEqual(filterPrompts(traces, { box: 'rtp-b', day: null }).map((t) => t.id), ['t2']);

  assert.equal(promptsEmptyMessage({ box: 'rtp-b', day: '2026-12-08', hasBoxTraces: true }), 'day');
  assert.equal(promptsEmptyMessage({ box: 'rtp-b', day: null, hasBoxTraces: false }), 'sandbox');
  assert.equal(promptsEmptyMessage({ box: '', day: null, hasBoxTraces: false }), 'all');
});

test('RT-BUG-037: PromptsView resets selected day filter when box changes', () => {
  const source = readFileSync(new URL('../dashboard/app/prompts-view.tsx', import.meta.url), 'utf8');
  assert.match(source, /useEffect\(\(\) => \{\s*setDay\(null\);\s*\}, \[box\]\)/);
  assert.match(source, /filterPrompts\(/);
  assert.match(source, /promptsEmptyMessage\(/);
});

test('activity counts only local dates from the first grid Sunday through today', async () => {
  const { activityCounts } = await import('../dashboard/app/prompts-state.ts');
  const counts = activityCounts([
    '2025-12-13T23:59', '2025-12-14T00:00', '2026-12-14T00:00',
    '2026-12-14T23:59', '2026-12-15T00:00', 'invalid',
  ], '2025-12-14', '2026-12-14');
  assert.deepEqual([...counts], [['2025-12-14', 1], ['2026-12-14', 2]]);
});
