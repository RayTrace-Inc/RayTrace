import test from 'node:test';
import assert from 'node:assert/strict';
import { ancestorEventIds, resolveFocusTarget } from '../dashboard/app/sandbox-focus.ts';

test('resolveFocusTarget finds direct or inherited child processes and expands ancestor rows', () => {
  const commands = [
    { event_id: 10, parent_event_id: null, attribution: { call_id: 'call_parent' } },
    { event_id: 12, parent_event_id: 10, attribution: { call_id: 'call_child', parent_call_id: 'call_parent' } },
    { event_id: 14, parent_event_id: 12, attribution: { call_id: null, parent_call_id: 'call_grandparent' } },
  ];

  const child = resolveFocusTarget(commands, 'call_child');
  assert.equal(child?.event_id, 12);
  assert.deepEqual(ancestorEventIds(commands, child), [10]);

  const grandchild = resolveFocusTarget(commands, 'call_grandparent');
  assert.equal(grandchild?.event_id, 14);
  assert.deepEqual(ancestorEventIds(commands, grandchild), [12, 10]);

  assert.equal(resolveFocusTarget(commands, 'missing'), null);
  assert.equal(resolveFocusTarget(commands, null), null);
});
