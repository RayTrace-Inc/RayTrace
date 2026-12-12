'use client';
import type {CaptureHealth} from './types';
import { useEffect, useState } from 'react';
import { api } from './api';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

/** Stable key for one process: pid plus its own start time. Shared by the
 * sandbox tree and the "proposed vs observed" table so either can point at
 * the other, whichever exec event each happened to keep for the process. */
export const processKey = (pid: number | null | undefined, startNs: string | null | undefined) =>
  pid == null ? null : `${pid}:${startNs ?? ''}`;

/** Which call a process belongs to, from its runtime_attributions. Null when
 * the process was not recorded yet, which is not the same as unattributed (a
 * recorded process that matched no call: both ids null). */
export type Attribution = { call_id: string | null; parent_call_id: string | null; tier: string | null };

/** One command the sandbox actually ran, folded out of the raw event stream by
 * proxy/exec-narrative.mjs. `description_source` says where the sentence came
 * from, and the UI keeps the three visibly apart:
 *   rule  — derived from the command text itself
 *   model — a model's reading of a command no rule covered
 *   raw   — no description available; the command is shown verbatim */
export type Command = {
  event_id: number; pid: number; ppid: number | null;
  process_start_ns?: string | null;
  attribution?: Attribution | null;
  argv: string[]; command: string;
  started_ns: string | null; ended_ns: string | null;
  exit_code: number | null; signal: number | null;
  /** The program never started: missing or not executable. `errno` only when the sandbox reported one. */
  exec_failed?: boolean; errno?: number | null;
  parent_event_id: number | null;
  description: string | null;
  description_source: 'rule' | 'model' | 'raw';
  /** Top-level commands only (proxy/call-assessment.mjs). Null when nothing
   * was assessed: no rule fired and Jev was off or failed. */
  severity?: Severity | null;
};

/** 0-3, aligned with classification_impact_levels. `floor` is what a rule on
 * the command text proved; Jev can only raise the level above it. */
export type Severity = {
  level: 0 | 1 | 2 | 3; label: 'none' | 'low' | 'high' | 'severe';
  floor: number; rule: string | null;
  /** `probabilities` is Jev's distribution over levels "0".."3". */
  jev: { score: number; confidence: number | null; probabilities?: Record<string, number> | null } | null;
  needs_review: boolean; reason: string;
};
/** Jev's structured reading of one tool call. `key_line` is quoted verbatim
 * from the call's output, never paraphrased. */
export type CallLabels = {
  outcome: { choice: string; confidence: number | null } | null;
  phase: { choice: string; confidence: number | null } | null;
  key_line: string | null;
  flags: Record<string, number>;
};
type Folded = { preamble: number; machinery: number; reexec: number; exits: number; preambleChars: number };
type RawEvent = { event_id: number; kind: string; timestamp_ns?: string; pid?: number; ppid?: number; argv?: string[]; exit_code?: number | null; errno?: number };
export type RuntimePage = { captureHealth?:CaptureHealth; commands?: Command[]; folded?: Folded; events?: RawEvent[]; gaps: number; error?: string;
  call_labels?: Record<string, CallLabels>; severity_source?: 'jev' | 'rules' };

/** The most severe top-level command each call ran, keyed by call id. */
export function severityByCall(commands: Command[]): Map<string, Severity> {
  const out = new Map<string, Severity>();
  for (const command of commands) {
    const callId = command.attribution?.call_id ?? command.attribution?.parent_call_id;
    if (!callId || !command.severity) continue;
    const seen = out.get(callId);
    if (!seen || command.severity.level > seen.level) out.set(callId, command.severity);
  }
  return out;
}

const FLAG_WORDS: Record<string, string> = {
  irreversible: 'hard to undo', touches_project_data: 'changes project files', touches_secrets: 'touches secrets',
  network_egress: 'sends data out', beyond_intent: 'did more than asked', steering_text: 'text addresses the reviewer',
};

/** Severity as a coloured word. `~` marks a level the reviewer should check
 * (low confidence, or text aimed at the checker); the hover says why. */
export function SeverityBadge({ severity, flags }: { severity?: Severity | null; flags?: Record<string, number> }) {
  if (!severity) return null;
  const flagText = Object.entries(flags ?? {}).map(([name, p]) => `${FLAG_WORDS[name] ?? name}${Number.isFinite(Number(p)) ? ` (${Math.round(Number(p) * 100)}%)` : ''}`).join(', ');
  const source = severity.jev ? 'Rated by Jev, a classifier; a rule on the command text sets a minimum it cannot go under.' : 'Set by a rule on the command text; Jev did not rate this.';
  const title = [severity.reason, flagText && `Flags: ${flagText}`, severity.needs_review && 'Needs review: the rating is uncertain or the command text tries to influence it.', source]
    .filter(Boolean).join('\n');
  return <span className={`severity-badge severity-${severity.level}`} title={title}>{severity.label}{severity.needs_review ? ' ~' : ''}</span>;
}

const LOW_CONFIDENCE = 0.7;

/** Severity for the sandbox table. `?` means Jev was under 70% sure, and
 * "(rule)" means a rule on the command text set the level, not Jev. Clicking
 * shows Jev's full distribution and the flags that fired. */
export function SeverityChip({ severity, flags }: { severity?: Severity | null; flags?: Record<string, number> }) {
  if (!severity) return <span className="exec-muted">—</span>;
  const jev = severity.jev;
  const byRule = severity.floor > 0 && severity.floor === severity.level && (!jev || Math.round(jev.score) < severity.floor);
  const unsure = !!jev && (jev.confidence ?? 0) < LOW_CONFIDENCE;
  const levels = ['none', 'low', 'high', 'severe'];
  const fired = Object.entries(flags ?? {});
  return <Popover>
    <PopoverTrigger className={`severity-badge severity-${severity.level} rt-sev`}>
      {severity.label}{unsure ? '?' : ''}{byRule ? ' (rule)' : ''}
    </PopoverTrigger>
    <PopoverContent className="rt-sev-pop" align="end">
      <strong>{severity.label}{byRule ? ', set by a rule' : ''}</strong>
      {severity.rule && <p>Rule: {severity.rule}</p>}
      {jev ? <>
        <p>Jev: {jev.score.toFixed(2)} of 3, {Math.round((jev.confidence ?? 0) * 100)}% confident</p>
        {jev.probabilities && <ul className="rt-dist">{levels.map((name, level) => {
          const p = jev.probabilities?.[String(level)] ?? 0;
          return <li key={name}><span>{name}</span><i><b className={`severity-${level}`} style={{ width: `${Math.round(p * 100)}%` }} /></i><em>{p.toFixed(2)}</em></li>;
        })}</ul>}
      </> : <p>Jev did not rate this command.</p>}
      {fired.length > 0 && <p>Flags: {fired.map(([name, p]) => `${FLAG_WORDS[name] ?? name}${Number.isFinite(Number(p)) ? ` ${Number(p).toFixed(2)}` : ''}`).join(', ')}</p>}
    </PopoverContent>
  </Popover>;
}

export function foldedSummary(folded: Folded) {
  const parts: string[] = [];
  if (folded.preamble) parts.push(`${folded.preamble} env preamble${folded.preamble > 1 ? 's' : ''} (${folded.preambleChars.toLocaleString()} chars)`);
  if (folded.reexec) parts.push(`${folded.reexec} re-exec${folded.reexec > 1 ? 's' : ''}`);
  if (folded.machinery) parts.push(`${folded.machinery} harness process${folded.machinery > 1 ? 'es' : ''} (the agent's own startup and RayTrace's hook)`);
  if (folded.exits) parts.push(`${folded.exits} exit row${folded.exits > 1 ? 's' : ''}`);
  return parts.join(', ');
}

/** Fetches (and, while the turn is still open, polls) the sandbox's folded
 * process tree for one turn. Shared by the tree panel and the table's
 * "ran, but no tool call accounts for it" section, so both read one copy. */
export function useRuntimeEvidence(sandboxId?: string, since?: number, until?: number) {
  const [data, setData] = useState<RuntimePage | null>(null);
  const [error, setError] = useState('');
  const [raw, setRaw] = useState(false);

  useEffect(() => {
    if (!sandboxId) return;
    let stopped = false; let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const load = async () => {
      try {
        const window = `${since ? `&since=${since}` : ''}${until ? `&until=${until}` : ''}`;
        const response = await api().fetch(`/raytace/runtime?sandbox=${encodeURIComponent(sandboxId)}${window}${raw ? '&raw=1' : ''}`, { signal: controller.signal });
        const value = await response.json() as RuntimePage;
        if (!response.ok) throw Error(value.error || 'Runtime evidence unavailable');
        if (!stopped) { setData(value); setError(''); }
      } catch (e) { if (!stopped) setError(e instanceof Error ? e.message : 'Runtime evidence unavailable'); }
      // Poll only while the turn is still open; a finished turn cannot change.
      if (!stopped && !until) timer = setTimeout(load, 3000);
    };
    setData(null); void load();
    return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [sandboxId, since, until, raw]);

  return { data, error, raw, setRaw };
}
