import type { Trace } from './types';

export type FetchedTraceState = { id: string; trace: Trace | null; failed?: boolean };
export type TraceLoadStatus = 'none' | 'loading' | 'ready' | 'missing' | 'error';

/** Returns the selected trace from recent history, or from an on-demand targeted fetch when older than the 100-trace history window. */
export function resolveSelectedTrace(
  traces: Trace[],
  fetchedTrace: FetchedTraceState | null,
  selectedId: string,
): Trace | undefined {
  if (!selectedId) return undefined;
  const recent = traces.find((item) => item.id === selectedId);
  if (recent) return recent;
  return fetchedTrace?.id === selectedId && fetchedTrace.trace ? fetchedTrace.trace : undefined;
}

/** Classifies whether the currently selected trace is ready, still loading, confirmed missing, or unset. */
export function traceLoadStatus({
  loaded,
  selectedId,
  trace,
  fetching,
  fetchedTraceId,
  failed,
}: {
  loaded: boolean;
  selectedId: string;
  trace: Trace | undefined;
  fetching: boolean;
  fetchedTraceId: string | null;
  failed?: boolean;
}): TraceLoadStatus {
  if (!selectedId) return 'none';
  if (trace) return 'ready';
  if (!loaded || fetching || fetchedTraceId !== selectedId) return 'loading';
  return failed ? 'error' : 'missing';
}

/** Fetches a single trace by ID from /raytace/traces?trace=<id>, returning null on 404 or empty result. */
export async function fetchTraceById(
  traceId: string,
  fetcher: (path: string, init?: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<Trace | null> {
  const response = await fetcher(`/raytace/traces?trace=${encodeURIComponent(traceId)}`, {
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Trace lookup returned ${response.status}`);
  const data = (await response.json()) as { traces?: Trace[] };
  return data.traces?.find((item) => item.id === traceId) ?? null;
}
