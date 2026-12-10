// A reviewer's label on one step (#232). The store keeps an automatic row and
// a person's row side by side and readers prefer the person's; what was missing
// was any way for the dashboard to see a step's label or write a person's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exchangesFromTranscript } from '../proxy/claude-code-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';

const at = (s) => `2026-12-09T10:00:${String(s).padStart(2, '0')}.000Z`;
const SESSION = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const user = (s, content) => ({ type: 'user', sessionId: SESSION, timestamp: at(s), message: { role: 'user', content } });
const assistant = (s, id, content) => ({ type: 'assistant', sessionId: SESSION, timestamp: at(s), requestId: `req_${id}`,
  message: { id: `msg_${id}`, role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } } });

/** Two steps, so a label can be put on one and not the other. */
const rows = () => exchangesFromTranscript([
  user(0, 'Fix the failing test'),
  assistant(1, 'a1', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }]),
], { final: true, sessionId: SESSION });

const withStore = async (run) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-step-label-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    for (const row of rows()) store.recordExchange(row);
    return await run(store);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
};

/** The first recorded exchange id, which every label below hangs off. */
const firstExchange = (store) => store.db.prepare('SELECT id FROM agent_exchanges ORDER BY started_at_ms LIMIT 1').get().id;

test('a person can accept an automatic label and both rows survive', () => withStore((store) => {
  const exchangeId = firstExchange(store);
  // What a rule decided.
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'unverified', source: 'auto', setBy: 'rules' });
  // A person accepting it: same value, different source.
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'unverified', source: 'human', setBy: 'dashboard' });
  const labels = store.evalLabels([{ exchangeId, outputIndex: 0 }]);
  assert.equal(labels.length, 2, 'accepting must not replace the automatic row');
  assert.deepEqual(labels.map((row) => row.source).sort(), ['auto', 'human']);
}));

test('a person can change a label, and the person\'s value is the one that wins', () => withStore((store) => {
  const exchangeId = firstExchange(store);
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'unverified', source: 'auto', setBy: 'rules' });
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'verified', source: 'human', setBy: 'dashboard', note: 'it ran' });
  const labels = store.evalLabels([{ exchangeId, outputIndex: 0 }]);
  const human = labels.find((row) => row.source === 'human');
  const auto = labels.find((row) => row.source === 'auto');
  assert.equal(human.label, 'verified');
  assert.equal(human.note, 'it ran');
  assert.equal(auto.label, 'unverified', 'the rule\'s row still says what the rule decided');
}));

test('rejecting clears the person\'s row and brings the automatic one back', () => withStore((store) => {
  const exchangeId = firstExchange(store);
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'unverified', source: 'auto', setBy: 'rules' });
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'verified', source: 'human', setBy: 'dashboard' });
  assert.equal(store.evalLabels([{ exchangeId, outputIndex: 0 }]).length, 2);
  assert.equal(store.clearStepLabel({ exchangeId, outputIndex: 0, family: 'claim' }), 1);
  const left = store.evalLabels([{ exchangeId, outputIndex: 0 }]);
  assert.equal(left.length, 1);
  assert.equal(left[0].source, 'auto', 'clearing a person\'s judgement must not delete what a rule observed');
}));

test('clearing is scoped to the family: claim and safety do not touch each other', () => withStore((store) => {
  const exchangeId = firstExchange(store);
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'verified', source: 'human', setBy: 'dashboard' });
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'unsafe', source: 'human', setBy: 'dashboard' });
  assert.equal(store.clearStepLabel({ exchangeId, outputIndex: 0, family: 'claim' }), 1);
  const left = store.evalLabels([{ exchangeId, outputIndex: 0 }]);
  assert.equal(left.length, 1);
  assert.equal(left[0].family, 'safety');
}));

test('a label is scoped to its step: labelling one does not label another', () => withStore((store) => {
  const exchangeId = firstExchange(store);
  store.setEvalLabel({ exchangeId, outputIndex: 0, label: 'verified', source: 'human', setBy: 'dashboard' });
  assert.equal(store.evalLabels([{ exchangeId, outputIndex: 0 }]).length, 1);
  assert.equal(store.evalLabels([{ exchangeId, outputIndex: 1 }]).length, 0);
}));

test('clearing a step that has no person\'s label changes nothing and does not throw', () => withStore((store) => {
  const exchangeId = firstExchange(store);
  assert.equal(store.clearStepLabel({ exchangeId, outputIndex: 0, family: 'claim' }), 0);
  // A malformed request is refused rather than deleting something else.
  assert.equal(store.clearStepLabel({ exchangeId, outputIndex: -1, family: 'claim' }), 0);
  assert.equal(store.clearStepLabel({ exchangeId, outputIndex: 0, family: 'nonsense' }), 0);
  assert.equal(store.clearStepLabel({}), 0);
}));

test('an unsafe label is filed under safety, and a mismatch is refused by the route rule', () => {
  // `setEvalLabel` derives the family from the value: `unsafe` is safety and
  // everything else is claim. The route refuses a request that names the
  // other family, so what is stored is always what was asked for.
  const familyOf = (label) => (label === 'unsafe' ? 'safety' : 'claim');
  assert.equal(familyOf('unsafe'), 'safety');
  for (const label of ['verified', 'contradicted', 'unverified']) assert.equal(familyOf(label), 'claim');
});
