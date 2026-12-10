import test from 'node:test';
import assert from 'node:assert/strict';
import { sandboxLabel } from '../dashboard/app/call-labels.ts';

test('OpenCode write, edit, and patch calls get file_changed or no_change labels instead of in_agent', () => {
  const trace = {
    id: 't1',
    title: 'Update files',
    model: 'anthropic/claude-sonnet-4-5',
    provider: 'openai',
    startedAt: '2026-12-10T00:00:00.000Z',
    sandboxId: 'rtp-1234567890abcdef1234567890abcdef',
    events: [],
    evidence: [],
  };
  const reported = { state: 'ok', text: 'ok', tone: 'ok' };

  const writeCall = {
    call_id: 'c_w',
    exchange_id: 'ex_1',
    name: 'write',
    kind: 'file',
    file_confirmed: true,
    snapshot: { changed: true, changes: [{ path: 'src/app.ts', status: 'A' }], too_big: [] },
  };
  const editCall = {
    call_id: 'c_e',
    exchange_id: 'ex_1',
    name: 'edit',
    kind: 'file',
    file_confirmed: false,
    snapshot: { changed: false, changes: [], too_big: [] },
  };
  const patchCall = {
    call_id: 'c_p',
    exchange_id: 'ex_1',
    name: 'patch',
    kind: 'file',
    file_confirmed: false,
    snapshot: { changed: false, changes: [], too_big: [] },
  };
  trace.callVerifications = [writeCall, editCall, patchCall];
  assert.equal(sandboxLabel(trace, writeCall, reported, '/workspace/src/app.ts').id, 'file_changed');
  assert.equal(sandboxLabel(trace, editCall, reported, '/workspace/src/util.ts').id, 'no_change');
  assert.equal(sandboxLabel(trace, patchCall, reported, '/workspace/src/config.ts').id, 'no_change');
});
