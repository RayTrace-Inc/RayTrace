/** YYYY-MM-DD in local time, matching ActivityGraph day buckets. */
export function localDayKey(value: string | number | Date): string {
  const at = new Date(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** Filters traces for PromptsView by active sandbox and optional selected local day. */
export function filterPrompts<T extends { sandboxId?: string | null; startedAt: string }>(
  traces: readonly T[],
  { box = '', day = null }: { box?: string; day?: string | null },
): T[] {
  const mine = box ? traces.filter((trace) => trace.sandboxId === box) : traces;
  return mine
    .filter((trace) => !day || localDayKey(trace.startedAt) === day)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Distinguishes an empty day filter from a sandbox with no recorded prompts. */
export function promptsEmptyMessage({
  box,
  day,
  hasBoxTraces,
}: {
  box: string;
  day: string | null;
  hasBoxTraces: boolean;
}): 'day' | 'sandbox' | 'all' {
  if (day && hasBoxTraces) return 'day';
  return box ? 'sandbox' : 'all';
}

/** Count only the local days represented by the activity grid. */
export function activityCounts(dates: readonly string[], first: string, today: string) {
  const counts = new Map<string, number>();
  for (const date of dates) {
    const key = localDayKey(date);
    if (key >= first && key <= today) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
