/** Pure focus-selection transitions for views keyed by trace ID (`ToolCallsView`, `ChainOfThoughtView`). */
export type CallFocusState = {
  focusProp: string | null;
  activeCall: string | null;
};

/** Initializes local active call state from the initial `focusCall` URL prop. */
export function createCallFocusState(focusCall: string | null): CallFocusState {
  return { focusProp: focusCall, activeCall: focusCall };
}

/** Syncs local active call state when `focusCall` changes on the same trace (e.g., Back/Forward). */
export function syncCallFocusState(state: CallFocusState, nextFocusCall: string | null): CallFocusState {
  if (state.focusProp === nextFocusCall) return state;
  return { focusProp: nextFocusCall, activeCall: nextFocusCall };
}

/** Applies a manual row/step click without overwriting the tracked prop value. */
export function selectCallFocus(state: CallFocusState, nextActiveCall: string | null): CallFocusState {
  return { ...state, activeCall: nextActiveCall };
}
