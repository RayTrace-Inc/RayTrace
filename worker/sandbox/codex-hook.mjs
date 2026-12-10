#!/usr/bin/env node
/**
 * Codex lifecycle hook for a RayTrace local sandbox.
 *
 * UserPromptSubmit saves the prompt under its Codex session/turn IDs. Stop
 * (or Interrupt) sends that prompt and the final assistant text through the
 * host-only sandbox bridge. The host creates one normal model.exchange row,
 * so the existing evidence store and Prompts page remain the source of truth.
 *
 * The transcript_path is deliberately not read: Codex documents its on-disk
 * transcript format as unstable, while the hook event fields are structured.
 */
import { readFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.HOME || '/home/node';
const stateDir = process.env.RAYTRACE_CODEX_STATE_DIR || '/tmp/raytace-codex';
const tokenFile = process.env.RAYTRACE_SANDBOX_TOKEN_FILE || join(home, '.raytace', 'sandbox-token');
const broker = `${process.env.RAYTRACE_BROKER || 'http://192.168.5.2:8799'}/raytace/ingest/codex`;
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;

function readInput() {
  try {
    const value = JSON.parse(readFileSync(0, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}
function statePath(sessionId, turnId) {
  if (!IDENTIFIER.test(sessionId ?? '') || !IDENTIFIER.test(turnId ?? '')) return null;
  return join(stateDir, sessionId, `${turnId}.json`);
}
function readToken() {
  try { return readFileSync(tokenFile, 'utf8').trim(); } catch { return ''; }
}
function savePrompt(input, path) {
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 500_000) return;
  mkdirSync(join(stateDir, input.session_id), { recursive: true, mode: 0o700 });
  const state = {
    session_id: input.session_id,
    turn_id: input.turn_id,
    prompt: input.prompt,
    model: typeof input.model === 'string' ? input.model.slice(0, 200) : null,
    started_at: new Date().toISOString(),
  };
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  renameSync(temporary, path);
}
async function finishTurn(input, path, cancelled) {
  let state;
  try { state = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
  const token = readToken();
  if (!token) return;
  const answer = typeof input.last_assistant_message === 'string'
    ? input.last_assistant_message.slice(0, 1_000_000) : '';
  const note = {
    ...state,
    answer,
    completed_at: new Date().toISOString(),
    cancelled,
  };
  try {
    const response = await fetch(broker, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
      body: JSON.stringify(note),
      signal: AbortSignal.timeout(cancelled ? 2500 : 4500),
    });
    if (response.ok) unlinkSync(path);
  } catch { /* RayTrace being unavailable must never stop Codex. Keep state for a later retry. */ }
}

const input = readInput();
if (input) {
  const path = statePath(input.session_id, input.turn_id);
  if (path && input.hook_event_name === 'UserPromptSubmit') {
    try { savePrompt(input, path); } catch { /* capture must not affect the agent */ }
  } else if (path && input.hook_event_name === 'Stop') {
    await finishTurn(input, path, false);
  } else if (path && input.hook_event_name === 'Interrupt') {
    await finishTurn(input, path, true);
  }
}
