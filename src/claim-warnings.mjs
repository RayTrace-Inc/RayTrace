/** Preserve claim warnings in exports without treating missing evidence as proof. */
export function claimWarnings(trace) {
  const flags = (trace.claimFlags ?? []).filter((flag) => typeof flag?.summary === 'string')
    .map((flag) => ({ kind: flag.kind, summary: flag.summary, exchange_id: flag.exchange_id ?? null, output_index: flag.output_index ?? null }));
  const events = (trace.events ?? []).flatMap((event) => [
    ...(event.fileClaims ?? []).map((claim) => ({
      // A claim without a path used to print "an edit to undefined", which
      // reads like a bug in the report rather than a warning about the agent.
      kind: 'file',
      summary: typeof claim?.path === 'string' && claim.path
        ? `Claimed an edit to ${claim.path}, but no matching change was recorded.`
        : 'Claimed a file edit, but no matching change was recorded.',
      exchange_id: event.exchange_id ?? null, output_index: event.output_index ?? null,
    })),
    ...(event.testClaims ?? []).filter((claim) => typeof claim?.summary === 'string').map((claim) => ({
      kind: 'test', summary: claim.summary,
      exchange_id: event.exchange_id ?? null, output_index: event.output_index ?? null,
    })),
  ]);
  return [...flags, ...events];
}
