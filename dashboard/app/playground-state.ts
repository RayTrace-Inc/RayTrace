import type { Fork } from './types';

export const REPEAT_LIMITS = [1, 3, 5, 10] as const;
export const MINUTE_LIMITS = [5, 10, 20, 30] as const;

/** Options from `options` within an optional upper bound, falling back to `[max]` when all exceed it. */
export function allowedLimitOptions(options: readonly number[], max?: number | null): number[] {
  const limit = max ?? Infinity;
  const filtered = options.filter((value) => value <= limit);
  if (filtered.length > 0) return filtered;
  return max != null && max > 0 ? [max] : [options[0]];
}

/** Clamps a selected dropdown value to the nearest valid option allowed by server limits. */
export function clampLimitValue(selected: number, options: readonly number[], max?: number | null): number {
  const allowed = allowedLimitOptions(options, max);
  if (allowed.includes(selected)) return selected;
  return allowed.filter((value) => value <= selected).at(-1) ?? allowed[0];
}

export type DiffRequestParams = {
  sandbox: string;
  original: string;
  to: string;
  path: string;
};

/** Primitive diff request key so polling `Fork` object clones does not re-fetch unchanged diffs. */
export function diffQueryParams(fork: Pick<Fork, 'parent' | 'comparison'>, path: string): DiffRequestParams | null {
  if (!fork.comparison?.fork) return null;
  return {
    sandbox: fork.parent,
    original: fork.comparison.original,
    to: fork.comparison.fork,
    path,
  };
}
