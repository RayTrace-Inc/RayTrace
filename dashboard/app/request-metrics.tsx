export type RequestMetric = { id: string; model: string; startedAt: string; completedAt: string | null; input: number | null; output: number | null; cost: number | null; durationMs: number | null;
  // Claude Code: computed from token counts and list prices, not a reported bill.
  costEstimated?: boolean; cacheRead?: number; cacheWrite?: number };
// Exported so the per-request breakdown can render inline on each timeline
// block (see app/page.tsx) instead of a separate dropdown.
export const money = (value: number | null, estimated = false) => value === null ? 'Unavailable' : `${estimated ? '≈ ' : ''}${value === 0 ? '$0' : value < .000001 ? '<$0.000001' : `$${value.toFixed(6)}`}`;
export const duration = (value: number | null) => value === null ? 'Unavailable' : `${(value / 1000).toFixed(2)} s`;
export const count = (value: number | null) => value === null ? '—' : value.toLocaleString();
