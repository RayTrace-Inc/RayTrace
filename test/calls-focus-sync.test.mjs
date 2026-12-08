import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCallFocusState, selectCallFocus, syncCallFocusState } from '../dashboard/app/call-focus.ts';

test('RT-BUG-021: call focus syncs when focusCall changes on the same trace and preserves manual toggles otherwise', () => {
  // Initial mount with call_1 focused
  let state = createCallFocusState('call_1');
  assert.equal(state.activeCall, 'call_1');

  // Same focusCall prop after user manually collapsed/switched to call_3 keeps manual selection
  state = selectCallFocus(state, 'call_3');
  state = syncCallFocusState(state, 'call_1');
  assert.equal(state.activeCall, 'call_3');

  // Browser Back/Forward or intra-trace navigation changes focusCall to call_2 -> updates activeCall
  state = syncCallFocusState(state, 'call_2');
  assert.equal(state.activeCall, 'call_2');

  // Navigating back to the trace root without ?call= clears activeCall
  state = syncCallFocusState(state, null);
  assert.equal(state.activeCall, null);

  // Both ToolCallsView and ChainOfThoughtView wire syncCallFocusState inside their [focusCall] effect
  const toolCallsSource = readFileSync(new URL('../dashboard/app/tool-calls-view.tsx', import.meta.url), 'utf8');
  const cotSource = readFileSync(new URL('../dashboard/app/chain-of-thought-view.tsx', import.meta.url), 'utf8');
  assert.match(toolCallsSource, /syncCallFocusState\(/);
  assert.match(cotSource, /syncCallFocusState\(/);
});
