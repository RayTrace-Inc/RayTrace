import test from 'node:test';
import assert from 'node:assert/strict';
import { codexTurnExchange } from './codex-turn.mjs';

const sandbox = 'rtp-0123456789abcdef0123456789abcdef';
const note = {
  session_id: 'codex-session-1',
  turn_id: 'turn-1',
  prompt: 'Fix the login page',
  answer: 'The login page is fixed.',
  model: 'gpt-5-codex',
  started_at: '2026-12-10T10:00:00.000Z',
  completed_at: '2026-12-10T10:02:00.000Z',
};

test('Codex hook turn becomes a normal recorded prompt and answer', () => {
  const row = codexTurnExchange(sandbox, note, '2026-12-01T00:00:00.000Z');
  assert.equal(row.event_type, 'model.exchange');
  assert.equal(row.provider, 'codex');
  assert.equal(row.session_id, sandbox);
  assert.equal(row.session_started_at, '2026-12-01T00:00:00.000Z');
  assert.equal(row.request.payload.input, note.prompt);
  assert.equal(row.response.payload.output[0].content[0].text, note.answer);
  assert.equal(row.response.payload.status, 'completed');
  assert.equal(codexTurnExchange(sandbox, note, '2026-12-01T00:00:00.000Z').span_id, row.span_id);
});

test('Codex hook turn records an interrupted prompt without inventing an answer', () => {
  const row = codexTurnExchange(sandbox, { ...note, answer: '', cancelled: true }, '2026-12-01T00:00:00.000Z');
  assert.equal(row.cancelled, true);
  assert.deepEqual(row.response.payload.output, []);
});

test('Codex hook turn rejects malformed identifiers, empty prompts, and oversized content', () => {
  assert.equal(codexTurnExchange('not-a-sandbox', note, note.started_at), null);
  assert.equal(codexTurnExchange(sandbox, { ...note, session_id: '../escape' }, note.started_at), null);
  assert.equal(codexTurnExchange(sandbox, { ...note, prompt: '  ' }, note.started_at), null);
  assert.equal(codexTurnExchange(sandbox, { ...note, prompt: 'x'.repeat(500_001) }, note.started_at), null);
});
