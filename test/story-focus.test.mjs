import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keyMoments, momentForCall } from '../dashboard/app/story-data.ts';
import { createCallFocusState, selectCallFocus, syncCallFocusState } from '../dashboard/app/call-focus.ts';

test('momentForCall builds a story moment for low-scoring steps omitted from keyMoments', () => {
  const calls = Array.from({ length: 10 }, (_, idx) => {
    const i = idx + 1;
    const isRead = i === 2;
    return {
      call_id: `call_${i}`,
      exchange_id: `ex_${i}`,
      name: isRead ? 'Read' : 'Write',
      category: isRead ? 'read' : 'write',
      proposed: isRead ? 'src/settings.ts' : `src/mod${i}.ts`,
      reported_check: 'agrees',
      snapshot: isRead ? undefined : { commit: `c${i}`, changed: true, changes: [{ path: `src/mod${i}.ts`, status: 'M', insertions: 5, deletions: 1 }] },
      verified: !isRead,
      status: 'completed',
    };
  });
  const trace = {
    id: 'tr_story',
    title: 'Fix 9 modules',
    events: [],
    callVerifications: calls,
  };

  const moments = keyMoments(trace);
  assert.equal(moments.some((m) => m.call.call_id === 'call_2'), false);

  const readMoment = momentForCall(trace, 'call_2');
  assert.ok(readMoment);
  assert.equal(readMoment.step, 2);
  assert.equal(readMoment.label, 'src/settings.ts');
  assert.equal(momentForCall(trace, 'missing'), null);
});

test('StoryView wires call-focus synchronization for Browser Back navigation', () => {
  let state = createCallFocusState('call_2');
  state = selectCallFocus(state, 'call_5');
  assert.equal(state.activeCall, 'call_5');
  state = syncCallFocusState(state, null);
  assert.equal(state.activeCall, null);

  const storySource = readFileSync(new URL('../dashboard/app/story-view.tsx', import.meta.url), 'utf8');
  assert.match(storySource, /syncCallFocusState\(/);
  assert.match(storySource, /momentForCall\(/);
});
