'use client';

// "Proposed vs observed": one row per tool call a model request proposed,
// next to the process the sandbox actually ran for it. The left side is what
// the model asked for; everything to the right is observation (gVisor, via
// runtime_processes and runtime_attributions), except the last column, which is the agent's own report
// checked against that observation.

/** HH:MM:SS.mmm in the viewer's timezone: commands in one turn land
 * milliseconds apart, so whole seconds would hide their order. */
export function clockTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const at = new Date(ms);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.${pad(at.getMilliseconds(), 3)}`;
}
export const parsed = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
export function span(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
export const nsToMs = (ns: string | null | undefined) => (ns ? Number(BigInt(ns) / BigInt(1_000_000)) : NaN);

/** A command on one line: long ones (heredocs, env preambles, pipelines)
 * are cut with an ellipsis, and the full text is one hover away. Newlines
 * are shown as ⏎ so a multi-line command still reads as one line. */
export function CommandText({ text }: { text: string }) {
  const oneLine = text.replace(/\s*\n\s*/g, ' ⏎ ');
  return <code className="exec-cmd" title={text}>{oneLine}</code>;
}

export type PlainOutcome = { label: string; code: string | null; tone: 'ok' | 'fail' | 'muted'; title: string };

const SUCCESS_CAVEAT = 'The program reported success. That is not proof it did what was intended: `rm -f` also succeeds when there was nothing to delete.';
// Exit codes with a conventional meaning. Anything else non-zero is the
// program's own error code.
const EXIT_MEANING: Record<number, [string, string]> = {
  1: ['Failed', 'A general error — the most common failure code.'],
  2: ['Failed', 'Usually a wrongly used command or invalid arguments.'],
  126: ["Couldn't run", 'The file exists but is not executable (a permission problem).'],
  127: ["Couldn't run", 'Command not found.'],
  130: ['Interrupted', 'Stopped by an interrupt (Ctrl-C).'],
  137: ['Killed', 'Forcibly killed — often out of memory or a timeout.'],
  143: ['Stopped', 'Asked to terminate.'],
};
const SIGNAL_MEANING: Record<number, [string, string]> = {
  2: ['Interrupted', 'Stopped by an interrupt (Ctrl-C).'],
  6: ['Crashed', 'Aborted by the program itself.'],
  9: ['Killed', 'Forcibly killed — often out of memory or a timeout.'],
  11: ['Crashed', 'Crashed accessing invalid memory.'],
  15: ['Stopped', 'Asked to terminate.'],
};

/** How a process ended, in words a non-programmer can act on, with the raw
 * code kept alongside. Never turns missing evidence into an outcome. */
export function plainOutcome({ observed, status, exitCode = null, signal = null, error = null }: {
  observed: boolean; status?: string | null; exitCode?: number | null; signal?: number | null; error?: string | null;
}): PlainOutcome {
  if (!observed) return { label: '—', code: null, tone: 'muted', title: 'Nothing was observed for this call. Missing evidence is not proof it did not run.' };
  const errno = error?.match(/^exec failed: errno (\d+)/)?.[1];
  if (errno) return { label: "Couldn't start", code: `errno ${errno}`, tone: 'fail', title: 'The program never launched: the attempt to start it failed.' };
  if (status === 'running') return { label: 'Still running', code: null, tone: 'muted', title: 'The sandbox saw it start and has not seen it end yet.' };
  if (status === 'unknown' || (!status && exitCode == null && !signal)) {
    return { label: 'Unknown', code: error?.startsWith('evidence lost') ? 'evidence lost' : null, tone: 'muted',
      title: error?.startsWith('evidence lost') ? `The sandbox stopped reporting before this ended (${error.slice('evidence lost: '.length)}). That is not proof it failed.` : 'How this ended was not recorded.' };
  }
  const sig = signal ?? Number(error?.match(/^killed by signal (\d+)/)?.[1] ?? NaN);
  if (Number.isFinite(sig) && sig > 0) {
    const [label, meaning] = SIGNAL_MEANING[sig] ?? ['Killed', `Stopped by signal ${sig}.`];
    return { label, code: `signal ${sig}`, tone: 'fail', title: meaning };
  }
  // Rows that only carry the error text ('exit 2') still get the meaning.
  const code = exitCode ?? (error?.match(/^exit (\d+)$/) ? Number(error.slice(5)) : status === 'completed' ? 0 : null);
  if (code === 0) return { label: 'Succeeded', code: 'exit 0', tone: 'ok', title: SUCCESS_CAVEAT };
  if (code != null) {
    const [label, meaning] = EXIT_MEANING[code] ?? (code > 128 && code < 160 ? ['Killed', `Stopped by signal ${code - 128}.`] : ['Failed', "The program's own error code."]);
    return { label, code: `exit ${code}`, tone: 'fail', title: meaning };
  }
  return { label: 'Failed', code: null, tone: 'fail', title: error || 'The program reported a failure.' };
}

/** The outcome as the Result cell shows it: the word, then the raw code. */
export function OutcomeText({ outcome }: { outcome: PlainOutcome }) {
  return <span title={outcome.title}>{outcome.label}{outcome.code && <span className="exec-code"> {outcome.code}</span>}</span>;
}
