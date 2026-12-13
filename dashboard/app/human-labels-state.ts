export type HumanLabel = { correct: boolean | null; firstBadStep: string | null; reason: string | null } | null;

/** Keep edits made after a save started; the confirmed label still updates separately. */
export function applySavedLabelState(draft: HumanLabel, saved: HumanLabel, editedSinceSave: boolean) {
  return editedSinceSave ? draft : saved;
}

/** The same trace may be reopened while an earlier save is still pending. */
export function isCurrentLabelWrite(activeTrace: string, targetTrace: string, generation: number, startedGeneration: number) {
  return activeTrace === targetTrace && generation === startedGeneration;
}

/** Decides whether an initial `GET /label` response should apply `fetched` into
 * `label` and/or `draft`, preventing stale fetches from overwriting local edits
 * or a newer `POST`/`DELETE` save. */
export function applyFetchedLabelState(
  current: { label: HumanLabel; draft: HumanLabel; edited: boolean; mutated: boolean },
  fetched: HumanLabel,
): { label: HumanLabel; draft: HumanLabel } {
  const nextLabel = current.mutated ? current.label : fetched;
  const nextDraft = current.edited || current.mutated ? current.draft : fetched;
  return { label: nextLabel, draft: nextDraft };
}
