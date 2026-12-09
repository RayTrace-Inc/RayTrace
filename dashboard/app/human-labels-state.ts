export type HumanLabel = { correct: boolean | null; firstBadStep: string | null; reason: string | null } | null;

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
