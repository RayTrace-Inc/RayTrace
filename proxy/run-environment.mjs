/**
 * What a sandboxed run really ran in, from the recorder's `sandbox_environment`
 * events (worker/sandbox/collector.py): written as the sandbox starts, and again
 * whenever another one beside it starts or ends.
 *
 * Two runs with the same sandbox limits can still differ: the VM they share grows
 * and stays grown, and other sandboxes may run in it at the same time.
 */
const FACTS = ['sandbox_cpus', 'sandbox_memory_mib', 'vm_cpus', 'vm_memory_mib', 'architecture', 'runtime', 'runtime_version', 'image_id'];
const known = (value) => value ?? null;

/** The environment of the run from `since` to `until` (epoch ms), or null when
 * none was recorded for it: an older recording, or one with a clock that could not
 * be compared. `events` also holds the sandbox's `collector_disconnected`. */
export function runEnvironment(events, { since, until } = {}) {
  const from = Number(since);
  if (since == null || !Number.isFinite(from)) return null;
  const to = until != null && Number.isFinite(Number(until)) ? Number(until) : Infinity;
  const timed = events.filter((event) => Number.isFinite(event.recorded_at_ms)).sort((a, b) => a.recorded_at_ms - b.recorded_at_ms);
  const seen = timed.filter((event) => event.kind === 'sandbox_environment' && event.recorded_at_ms <= to);
  // The last word before the run holds for it, unless that recording had ended by then.
  const before = seen.filter((event) => event.recorded_at_ms <= from).at(-1);
  const over = before && timed.some((event) => event.kind === 'collector_disconnected' && event.recorded_at_ms <= from
    && event.source_connection_id === before.source_connection_id && event.source_instance_id === before.source_instance_id);
  const during = seen.filter((event) => event.recorded_at_ms > from);
  const all = before && !over ? [before, ...during] : during;
  if (!all.length) return null;
  const counts = all.map((event) => known(event.concurrent_sandboxes));
  return {
    ...Object.fromEntries(FACTS.map((key) => [key, known(all[0][key])])),
    concurrent_sandboxes: counts[0],
    max_concurrent_sandboxes: counts.includes(null) ? null : Math.max(...counts),
  };
}
