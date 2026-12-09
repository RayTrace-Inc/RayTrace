import type { FileScore, Guardrails, Scan } from './file-scan';
import type { ScanTab } from './scan-tabs';

export const INITIAL_SCAN_PAGE = 200;

export type ScanFilterState = {
  tab: ScanTab;
  level: number | null;
  only: 'restricted' | 'notify' | null;
  search: string;
  closedLevels: ReadonlySet<number>;
  shown: number;
};

/** Resets per-sandbox filter/tab state so switching sandboxes never carries
 * search text, severity filters, or tabs from the previous sandbox. */
export function resetScanViewFilters(): ScanFilterState {
  return {
    tab: 'files',
    level: null,
    only: null,
    search: '',
    closedLevels: new Set([5, 4, 3, 2, 1]),
    shown: INITIAL_SCAN_PAGE,
  };
}

/** True only while an in-flight request's target sandbox is still active. */
export function isActiveScanBox(activeBox: string, targetBox: string): boolean {
  return Boolean(targetBox) && activeBox === targetBox;
}

/** True only when both the sandbox ID and per-visit epoch match, blocking A -> B -> A races. */
export function isCurrentScanRequest(
  activeBox: string,
  targetBox: string,
  activeEpoch: number,
  targetEpoch: number,
): boolean {
  return isActiveScanBox(activeBox, targetBox) && activeEpoch === targetEpoch;
}

export type SaveOrder = {
  reqSeq: number;
  latestSeq: number;
  pathSeq: ReadonlyMap<string, number>;
};

/** Merges server-confirmed guardrail/file updates onto the active scan without letting stale concurrent responses overwrite newer edits. */
export function applySavedScanFiles(
  prev: Scan | null,
  saved: { guardrails: Guardrails | null; files: FileScore[] },
  order?: SaveOrder,
): Scan | null {
  if (!prev) return null;
  const kept = new Map(
    saved.files
      .filter((file) => !order || (order.pathSeq.get(file.path) ?? 0) === order.reqSeq)
      .map((file) => [file.path, file]),
  );
  const canUpdateGuardrails = !order || order.reqSeq === order.latestSeq;
  if (!canUpdateGuardrails && kept.size === 0) return prev;
  return {
    ...prev,
    guardrails: canUpdateGuardrails ? (saved.guardrails ?? prev.guardrails) : prev.guardrails,
    files: prev.files.map((file) => kept.get(file.path) ?? file),
  };
}

/** Restores failed mutation state from loadScan without overwriting newer concurrent edits on other files. */
export function applyReloadedScanFiles(
  prev: Scan | null,
  reloaded: Scan,
  order: SaveOrder,
): Scan {
  if (!prev || order.reqSeq === order.latestSeq) return reloaded;
  const byPath = new Map(reloaded.files.map((file) => [file.path, file]));
  return {
    ...prev,
    files: prev.files.map((file) =>
      (order.pathSeq.get(file.path) ?? 0) <= order.reqSeq ? (byPath.get(file.path) ?? file) : file,
    ),
  };
}
