import { createHash } from 'node:crypto';

const SANDBOX_ID = /^rtp-[a-f0-9]{32}$/;
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;

function iso(value) {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Convert one completed Codex hook turn into the exchange shape the evidence
 * store already uses for Prompts. No Codex transcript-file format is assumed. */
export function codexTurnExchange(sandbox, note, sandboxStartedAt) {
  if (!SANDBOX_ID.test(sandbox ?? '')) return null;
  if (!IDENTIFIER.test(note?.session_id ?? '') || !IDENTIFIER.test(note?.turn_id ?? '')) return null;
  if (typeof note.prompt !== 'string' || !note.prompt.trim() || note.prompt.length > 500_000) return null;
  if (note.answer != null && (typeof note.answer !== 'string' || note.answer.length > 1_000_000)) return null;

  const startedAt = iso(note.started_at);
  const completedAt = iso(note.completed_at) ?? startedAt;
  const sessionStartedAt = iso(sandboxStartedAt) ?? startedAt;
  if (!startedAt || !completedAt || !sessionStartedAt) return null;

  const model = typeof note.model === 'string' && note.model.length <= 200 ? note.model : 'unknown model';
  const requestPayload = { model, input: note.prompt };
  const answer = typeof note.answer === 'string' ? note.answer : '';
  const responsePayload = {
    status: 'completed',
    output: answer ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }] : [],
  };
  const requestBody = Buffer.from(JSON.stringify(requestPayload));
  const responseBody = Buffer.from(JSON.stringify(responsePayload));
  // Stable across hook retries, so a repeated Stop/Interrupt cannot create a
  // second prompt in the dashboard.
  const id = createHash('sha256').update(`${sandbox}\0${note.session_id}\0${note.turn_id}`).digest('hex').slice(0, 32);

  return {
    event_type: 'model.exchange',
    trace_id: id,
    span_id: id,
    parent_span_id: null,
    session_id: sandbox,
    session_started_at: sessionStartedAt,
    timestamp: startedAt,
    completed_at: completedAt,
    provider: 'codex',
    route: '/codex/hooks',
    method: 'HOOK',
    cancelled: note.cancelled === true,
    request: { headers: {}, bytes: requestBody.length, sha256: createHash('sha256').update(requestBody).digest('hex'), payload: requestPayload },
    response: { status: 200, headers: {}, bytes: responseBody.length, sha256: createHash('sha256').update(responseBody).digest('hex'), payload: responsePayload },
    metrics: {},
  };
}
