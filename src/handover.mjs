import { inlineCode } from './export.mjs';
import { netFileChanges } from './report.mjs';
import { shellCategory } from '../proxy/call-category.mjs';
import { createRedactor, redactionSettings } from '../proxy/redact.mjs';

// Same wording the Markdown and HTML exports use for a file's change.
const CHANGE_WORDS = { A: 'added', D: 'deleted', M: 'modified', T: 'type changed', U: 'unmerged', X: 'unknown', '?': 'changed' };
const MAX_NOTE_CHARS = 20000;
const MAX_NEXT_STEP_CHARS = 2000;
const MAX_GOAL_CHARS = 4000;

/** The command a recorded call ran, as text, or null when none was recorded. */
function commandText(call) {
  if (typeof call.proposed === 'string' && call.proposed.trim()) return call.proposed.trim();
  if (Array.isArray(call.argv) && call.argv.length) return call.argv.join(' ').trim();
  return null;
}

/**
 * Test, lint and type-check runs in the order they were recorded. Each keeps
 * its own command, observed exit code and call id, so the reviewer can check
 * a claim such as "all tests passed" against what actually exited 0.
 */
export function testAttempts(calls) {
  const attempts = [];
  for (const call of Array.isArray(calls) ? calls : []) {
    if (call?.kind !== 'command') continue;
    const command = commandText(call);
    if (!command || shellCategory(command) !== 'test') continue;
    attempts.push({
      command,
      callId: call.call_id ?? null,
      exitCode: Number.isInteger(call.exit_code) ? call.exit_code : null,
    });
  }
  return attempts;
}

function clip(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}\n\n[truncated]` : text;
}

function exitWords(exitCode) {
  if (exitCode === null) return 'exit code not recorded';
  return exitCode === 0 ? 'passed (exit 0)' : `failed (exit ${exitCode})`;
}

/**
 * One editable Markdown draft with two labelled sections. It is built from
 * the trace alone: no model call. `trace` should already be the trace the
 * export command reads, redacted. The finished text is masked again here, so
 * a secret in the outgoing agent's note, which the trace does not hold, is
 * hidden too. Unlike an export, masking here cannot be switched off with
 * RAYTACE_REDACT=off: a handover is pasted into a new agent session.
 *
 * Throws a plain Error for input it cannot use, so a caller can show it.
 */
export function buildHandoverDraft(trace, { agentNote = null, nextStep = '' } = {}) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) throw new Error('A trace is required to prepare a handover.');
  if (typeof trace.id !== 'string' || !trace.id.trim()) throw new Error('The trace has no id, so the handover could not refer back to it.');
  if (agentNote !== null && agentNote !== undefined && typeof agentNote !== 'string') throw new Error('The agent note must be text.');
  if (typeof nextStep !== 'string') throw new Error('The next step must be text.');

  const calls = Array.isArray(trace.callVerifications) ? trace.callVerifications : [];
  const goal = clip(trace.promptRaw || trace.title, MAX_GOAL_CHARS);
  const files = netFileChanges(calls, { includeUnsnapshotted: false });
  const attempts = testAttempts(calls);
  const note = clip(agentNote, MAX_NOTE_CHARS);
  const next = clip(nextStep, MAX_NEXT_STEP_CHARS);

  const lines = [`# Handover from trace ${inlineCode(trace.id)}`, ''];
  lines.push('## Observed by RayTrace', '');
  lines.push('### Goal', '', goal || '*Not recorded. Add the goal here.*', '');
  lines.push('### Files changed', '');
  if (!files.size) lines.push('*No file changes were recorded.*');
  for (const [path, file] of files) {
    const delta = [file.added != null ? `+${file.added}` : '', file.removed != null ? `−${file.removed}` : ''].filter(Boolean).join(' ');
    lines.push(`- ${inlineCode(path)} — ${CHANGE_WORDS[file.status] ?? 'changed'}${delta ? ` · ${delta}` : ''}`);
  }
  lines.push('', '### Test attempts, in order', '');
  if (!attempts.length) lines.push('*No test runs were recorded.*');
  attempts.forEach((attempt, index) => {
    lines.push(`${index + 1}. ${inlineCode(attempt.command)} — ${exitWords(attempt.exitCode)}${attempt.callId ? ` · call ${inlineCode(attempt.callId)}` : ''}`);
  });
  lines.push('', '*Exit codes above are what the sandbox observed, not what the agent reported.*', '');
  lines.push('## Notes from the outgoing agent', '');
  lines.push(note || '*No handover note was recorded.*', '');
  lines.push('## Next step', '', next || '*Add your next step here.*', '');

  const redactor = createRedactor({ ...redactionSettings(process.env).options, enabled: true });
  const markdown = redactor.redact(lines.join('\n')).text;
  return { markdown, goal: goal || null, files: [...files.keys()], testAttempts: attempts, hasAgentNote: Boolean(note) };
}
