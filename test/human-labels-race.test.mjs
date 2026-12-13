import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyFetchedLabelState, applySavedLabelState, isCurrentLabelWrite } from '../dashboard/app/human-labels-state.ts';

test('a pending write cannot update a different visit to the same trace', () => {
  assert.equal(isCurrentLabelWrite('A', 'A', 1, 1), true);
  assert.equal(isCurrentLabelWrite('B', 'A', 2, 1), false);
  assert.equal(isCurrentLabelWrite('A', 'A', 3, 1), false);
});

test('a completed save preserves later edits but updates the draft when there are none', () => {
  const saved = { correct: false, firstBadStep: null, reason: 'first' };
  const newer = { ...saved, reason: 'later unsaved edit' };
  assert.deepEqual(applySavedLabelState(newer, saved, true), newer);
  assert.deepEqual(applySavedLabelState(newer, saved, false), saved);
  assert.deepEqual(applySavedLabelState(newer, null, true), newer);
  assert.equal(applySavedLabelState(saved, null, false), null);
});

test('applyFetchedLabelState keeps in-progress draft and saved mutations intact when late GET resolves', () => {
  const userDraft = { correct: false, firstBadStep: null, reason: 'ran wrong suite' };
  const resolved = applyFetchedLabelState(
    { label: null, draft: userDraft, edited: true, mutated: false },
    null,
  );
  assert.equal(resolved.label, null);
  assert.deepEqual(resolved.draft, userDraft);

  const savedLabel = { correct: true, firstBadStep: null, reason: 'ok' };
  const afterSave = applyFetchedLabelState(
    { label: savedLabel, draft: savedLabel, edited: false, mutated: true },
    null,
  );
  assert.deepEqual(afterSave.label, savedLabel);
  assert.deepEqual(afterSave.draft, savedLabel);

  const freshLoad = applyFetchedLabelState(
    { label: null, draft: null, edited: false, mutated: false },
    savedLabel,
  );
  assert.deepEqual(freshLoad.label, savedLabel);
  assert.deepEqual(freshLoad.draft, savedLabel);

  const src = readFileSync(new URL('../dashboard/app/human-labels.tsx', import.meta.url), 'utf8');
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /setLabel\(null\)/);
});
