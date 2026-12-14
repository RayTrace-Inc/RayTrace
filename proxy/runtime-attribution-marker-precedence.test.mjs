import test from 'node:test';
import assert from 'node:assert/strict';
import { attributeLateProcesses } from './runtime-attribution.mjs';

test('repeated explicit markers override a different attributed parent', async () => {
  const now = Date.now();
  const calls = [{ call_id: 'call-B', external_call_id: 'external-B', window_start: now - 100 }];
  const rows = [1, 2].map((id) => ({ event_id: id, process_id: id, parent_call_id: 'call-A', first_seen_ms: now, raw: { argv: ['cmd'], markers: { RAYTRACE_CALL_ID: 'external-B' } } }));
  const attributed = [];
  const db = { candidatesInWindow: async () => calls, markerCandidates: async () => calls, unattributedProcesses: async () => rows, attribute: async (entry) => attributed.push(entry) };
  assert.equal(await attributeLateProcesses(db, 'session', () => {}), 2);
  assert.deepEqual(attributed.map(({ toolCallId }) => toolCallId), ['call-B', 'call-B']);
});
