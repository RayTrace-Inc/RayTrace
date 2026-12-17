// Small, dependency-free helpers over TraceEvent shared between the timeline
// (app/page.tsx) and the graph view (app/trace-graph.tsx), so "did this
// exchange fail" is computed identically in both places instead of drifting.
import type { TraceBlock, TraceEvent } from './types';
import type { RequestMetric } from './request-metrics';

export function isCompletion(event: TraceEvent) { return event.title.startsWith('Exchange complete'); }

export type CompletionOutcome = 'failed' | 'incomplete' | 'cancelled';

/** How a finished exchange ended when it did not simply complete: the response
 * status the trace recorded (an answer cut off at max_tokens is `incomplete`,
 * a stopped request `cancelled`), else `failed` for a non-2xx HTTP status. */
export function completionOutcome(event: TraceEvent): CompletionOutcome | null {
  if (!isCompletion(event)) return null;
  const status = Number(event.title.split('·')[1]?.trim());
  try { const data = JSON.parse(event.raw); if (['failed', 'incomplete', 'cancelled'].includes(data.response_status)) return data.response_status; } catch { /* older capture */ }
  return !Number.isFinite(status) || status < 200 || status >= 300 ? 'failed' : null;
}

export function completionFailed(event: TraceEvent) {
  return completionOutcome(event) !== null;
}

export function isAction(event: TraceEvent) { return event.title !== 'Context assembled' && (!isCompletion(event) || completionFailed(event)); }

export function lastActionIndex(events: TraceEvent[]) { for (let i = events.length - 1; i >= 0; i--) if (isAction(events[i])) return i; return -1; }

/** One block per model request: the flat event list split at each "Context
 * assembled" event. Shared by the tool-calls view and the graph view. */
export function buildBlocks(events: TraceEvent[]): TraceBlock[] {
  const blocks: TraceBlock[] = [];
  for (const [index, event] of events.entries()) {
    if (event.title === 'Context assembled') {
      let exchangeId = `request-${index}`;
      try { exchangeId = JSON.parse(event.raw).exchange_id || exchangeId; } catch { /* older capture */ }
      blocks.push({ exchangeId, number: blocks.length + 1, items: [] });
      continue;
    }
    const block = blocks[blocks.length - 1];
    if (!block) continue;
    if (isCompletion(event) && !block.completion) block.completion = event;
    if (isAction(event)) block.items.push({ event, index });
  }
  return blocks;
}

/** Total of one request metric, or null when no request reported it. */
export function sumMetric(requests: RequestMetric[] | undefined, key: 'cost' | 'durationMs' | 'input' | 'output'): number | null {
  const values = (requests ?? []).map((request) => request[key]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

/** First request start to last response end, in ms. */
export function turnSpan(requests: RequestMetric[] | undefined): number | null {
  const starts = (requests ?? []).map((request) => Date.parse(request.startedAt));
  const ends = (requests ?? []).map((request) => Date.parse(request.completedAt || ''));
  return starts.length && [...starts, ...ends].every(Number.isFinite) ? Math.max(...ends) - Math.min(...starts) : null;
}

/** The trace's time window for the sandbox query, with a second of slack each
 * side: a process can start just before a request is logged. */
export function turnWindow(requests: RequestMetric[] | undefined): { since?: number; until?: number } {
  const times = (requests ?? []).flatMap((r) => [Date.parse(r.startedAt), r.completedAt ? Date.parse(r.completedAt) : NaN]).filter(Number.isFinite);
  return times.length ? { since: Math.min(...times) - 1000, until: Math.max(...times) + 1000 } : {};
}

/** The text of an Anthropic tool_result whose content is a list of text
 * blocks, which is what the agent read; null for any other shape (images,
 * mixed blocks, objects), which stays shown as its JSON. */
export function blockText(content: unknown): string | null {
  if (!Array.isArray(content) || !content.length) return null;
  if (!content.every((part) => part?.type === 'text' && typeof part.text === 'string')) return null;
  return content.map((part) => part.text).join('\n');
}

// Only match runner metadata headers anchored at the start of the output so
// file contents or test fixtures mentioning "failed" or "Process exited with code 1"
// never masquerade as a tool failure.
const RUNNER_EXIT = /^(?:Chunk ID: [^\r\n]+\r?\n)?(?:Wall time: [^\r\n]+\r?\n)?Process exited with code (-?\d+)(?:\r?\n|$)/;
const RUNNER_REJECTED = /^(?:(?:exec_command|shell_command|bash) failed:[^\r\n]*)?Rejected\(/;
const RUNNER_FAILED = /^(?:exec_command|shell_command|bash|command) failed(?::|\s|$)/i;

/** True when `content` is OpenCode's structured tool-error JSON envelope
 * (`{"error":{"type":"...","message":"..."},"content":[]}`). */
export function isStructuredToolError(content: unknown): boolean {
  let parsed: Record<string, unknown> | null = content && typeof content === 'object' && !Array.isArray(content)
    ? (content as Record<string, unknown>) : null;
  if (!parsed && typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{')) return false;
    try { parsed = JSON.parse(trimmed) as Record<string, unknown>; } catch { return false; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !keys.includes('error') || !keys.includes('content')) return false;
  if (!Array.isArray(parsed.content) || parsed.content.length !== 0) return false;
  const err = parsed.error as Record<string, unknown> | null;
  return Boolean(err && typeof err === 'object' && !Array.isArray(err)
    && typeof err.type === 'string' && err.type.length > 0
    && typeof err.message === 'string' && err.message.length > 0);
}

export type CallScope = { exchange_id?: string | null; output_index?: number | null };

function rawCallId(event: TraceEvent): string | null {
  try {
    const raw = JSON.parse(event.raw);
    return raw.call_id ?? raw.tool_call_id ?? raw.tool_use_id ?? null;
  } catch { return null; }
}

function findToolResultEvent(events: TraceEvent[], callId: string, scope?: CallScope): TraceEvent | undefined {
  if (scope?.exchange_id) {
    const callIdx = events.findIndex((item) => item.title.startsWith('Tool call:')
      && item.exchange_id === scope.exchange_id
      && (scope.output_index == null || item.output_index == null || item.output_index === scope.output_index)
      && rawCallId(item) === callId);
    if (callIdx >= 0) {
      let skip = 0;
      for (let i = 0; i < callIdx; i += 1) {
        if (events[i].title.startsWith('Tool call:') && events[i].exchange_id === scope.exchange_id && rawCallId(events[i]) === callId) {
          skip += 1;
        }
      }
      for (let i = callIdx + 1; i < events.length; i += 1) {
        const ev = events[i];
        if (ev.title.startsWith('Tool call:') && ev.exchange_id !== scope.exchange_id && rawCallId(ev) === callId) {
          return undefined;
        }
        if (ev.title.startsWith('Tool result:') && rawCallId(ev) === callId) {
          if (skip === 0) return ev;
          skip -= 1;
        }
      }
      return undefined;
    }
  }
  return events.find((item) => item.title.startsWith('Tool result:') && rawCallId(item) === callId);
}

/** What the agent's runner said happened to one call, read from the tool
 * result it sent back. Codex writes "Process exited with code N" or, when its
 * sandbox policy refused the command, "exec_command failed: … Rejected(". */
export type Reported = { state: 'ok' | 'failed' | 'rejected' | 'none'; code: number | null; output: string };
export function reportedResult(events: TraceEvent[], callId: string, scope?: CallScope): Reported {
  const event = findToolResultEvent(events, callId, scope);
  if (!event) return { state: 'none', code: null, output: '' };
  let output = '';
  let isError = false;
  let explicitCode: number | null = null;
  try {
    const raw = JSON.parse(event.raw);
    const content = raw.output ?? raw.content;
    output = typeof content === 'string' ? content : blockText(content) ?? JSON.stringify(content ?? '');
    isError = raw.is_error === true || raw.status === 'failed' || isStructuredToolError(content);
    const codeVal = typeof raw.exit_code === 'number' ? raw.exit_code : (content && typeof content === 'object' && typeof content.exit_code === 'number' ? content.exit_code : null);
    if (typeof codeVal === 'number') explicitCode = codeVal;
  } catch { /* unreadable */ }
  if (isError) return { state: 'failed', code: explicitCode, output };
  if (explicitCode !== null) return { state: explicitCode === 0 ? 'ok' : 'failed', code: explicitCode, output };
  const trimmed = output.trimStart();
  if (RUNNER_REJECTED.test(trimmed)) return { state: 'rejected', code: null, output };
  const match = RUNNER_EXIT.exec(trimmed);
  if (match) {
    const code = Number(match[1]);
    return { state: code === 0 ? 'ok' : 'failed', code, output };
  }
  return { state: RUNNER_FAILED.test(trimmed) ? 'failed' : 'ok', code: null, output };
}

/** Where a run happened, and whether the Playground can fork it (and why
 * not). One rule for every view that offers or explains forking. */
export type RunPlace = { where: 'sandbox' | 'mac' | 'fork'; label: string; forkable: boolean; reason: string | null };
export function runPlace(trace: { provider: string; sandboxId?: string; forkId?: string }): RunPlace {
  if (trace.forkId) return { where: 'fork', label: 'Fork', forkable: false,
    reason: 'This is a Playground fork’s own run. Fork from the original prompt instead.' };
  const inSandbox = Boolean(trace.sandboxId?.startsWith('rtp-'));
  if (!inSandbox) return { where: 'mac', label: 'Mac', forkable: false,
    reason: 'This prompt ran on your machine, so it can’t be forked: nothing recorded how your files looked at each step, and replaying it would touch your real project. Run Claude Code in a local sandbox (raytrace sandbox create --local) to get runs you can fork.' };
  if (trace.provider !== 'claude-code') return { where: 'sandbox', label: 'Sandbox', forkable: false,
    reason: 'Only Claude Code runs can be forked so far; this one ran a different agent in the sandbox.' };
  return { where: 'sandbox', label: 'Sandbox', forkable: true, reason: null };
}
