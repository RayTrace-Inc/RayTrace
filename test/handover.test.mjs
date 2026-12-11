import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHandoverDraft, testAttempts } from '../src/handover.mjs';

const FAILED_TEST = { kind: 'command', call_id: 'call_1', proposed: 'node --test test/a.test.mjs', exit_code: 1 };
const EDIT = { kind: 'command', call_id: 'call_2', proposed: 'sed -i s/a/b/ src/x.js', exit_code: 0,
  snapshot: { changes: [{ path: 'src/x.js', status: 'M', added: 1, removed: 1 }] } };
const PASSED_TEST = { kind: 'command', call_id: 'call_3', proposed: 'node --test test/a.test.mjs', exit_code: 0 };
const TRACE = { id: 'trace_1', promptRaw: 'Fix the failing parser test', callVerifications: [FAILED_TEST, EDIT, PASSED_TEST] };

test('the draft has both labelled sections, the goal, changed files and ordered test attempts', () => {
  const { markdown, files, testAttempts: attempts } = buildHandoverDraft(TRACE, { agentNote: 'Parser was off by one.' });
  assert.match(markdown, /## Observed by RayTrace/);
  assert.match(markdown, /## Notes from the outgoing agent/);
  assert.match(markdown, /Fix the failing parser test/);
  assert.match(markdown, /`src\/x\.js` — modified · \+1 −1/);
  assert.match(markdown, /Parser was off by one\./);
  assert.deepEqual(files, ['src/x.js']);
  assert.deepEqual(attempts.map((a) => [a.callId, a.exitCode]), [['call_1', 1], ['call_3', 0]]);
  assert.ok(markdown.indexOf('exit 1') < markdown.indexOf('exit 0'), 'failed attempt listed before the passing retry');
  assert.match(markdown, /call `call_1`/);
});

test('an empty trace still gives an editable draft', () => {
  const { markdown, goal, files, testAttempts: attempts, hasAgentNote } = buildHandoverDraft({ id: 'empty' });
  assert.match(markdown, /Not recorded\. Add the goal here\./);
  assert.match(markdown, /No file changes were recorded\./);
  assert.match(markdown, /No test runs were recorded\./);
  assert.match(markdown, /No handover note was recorded\./);
  assert.equal(goal, null);
  assert.deepEqual([files, attempts, hasAgentNote], [[], [], false]);
});

test('incomplete calls are kept without guessing: a missing exit code is said to be missing', () => {
  const attempts = testAttempts([{ kind: 'command', call_id: 'c', proposed: 'npm test' }, { kind: 'command', call_id: 'd' }, null, { kind: 'file', proposed: 'pytest' }]);
  assert.deepEqual(attempts, [{ command: 'npm test', callId: 'c', exitCode: null }]);
  assert.match(buildHandoverDraft({ id: 't', callVerifications: [{ kind: 'command', call_id: 'c', proposed: 'npm test' }] }).markdown, /exit code not recorded/);
});

test('non-test commands are not listed as test attempts', () => {
  assert.deepEqual(testAttempts([{ kind: 'command', call_id: 'c', proposed: 'ls', exit_code: 0 }]), []);
});

test('an agent claim of success does not change the observed exit codes', () => {
  const { markdown } = buildHandoverDraft(TRACE, { agentNote: 'All tests passed.' });
  assert.match(markdown, /All tests passed\./);
  assert.match(markdown, /failed \(exit 1\)/);
});

test('secrets in the agent note and the goal are masked', () => {
  const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCD';
  const { markdown } = buildHandoverDraft({ id: 't', promptRaw: `Use ${key}` }, { agentNote: `token ghp_abcdefghijklmnopqrstuvwxyz0123456789` });
  assert.doesNotMatch(markdown, /sk-ant-api03|ghp_abcdef/);
  assert.match(markdown, /\[REDACTED:/);
});

test('secrets are masked even when masking is switched off for exports', () => {
  const key = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const before = process.env.RAYTACE_REDACT;
  process.env.RAYTACE_REDACT = 'off';
  try {
    const { markdown } = buildHandoverDraft({ id: 't', promptRaw: `Use ${key}` }, { agentNote: `token ${key}`, nextStep: `rotate ${key}` });
    assert.doesNotMatch(markdown, /ghp_abcdef/);
    assert.match(markdown, /\[REDACTED:github_token\]/);
  } finally {
    if (before === undefined) delete process.env.RAYTACE_REDACT;
    else process.env.RAYTACE_REDACT = before;
  }
});

test('the next step the user adds appears in the draft', () => {
  assert.match(buildHandoverDraft(TRACE, { nextStep: 'Run the full suite next.' }).markdown, /## Next step\n\nRun the full suite next\./);
});

test('a command with backticks cannot break out of its code span', () => {
  const { markdown } = buildHandoverDraft({ id: 't', callVerifications: [{ kind: 'command', call_id: 'c', proposed: 'pytest -k "a`b"', exit_code: 1 }] });
  assert.match(markdown, /1\. ``pytest -k "a`b"`` — failed \(exit 1\)/);
});

test('invalid input is refused with a readable error', () => {
  assert.throws(() => buildHandoverDraft(null), /trace is required/);
  assert.throws(() => buildHandoverDraft([]), /trace is required/);
  assert.throws(() => buildHandoverDraft({}), /no id/);
  assert.throws(() => buildHandoverDraft({ id: 't' }, { agentNote: 5 }), /must be text/);
  assert.throws(() => buildHandoverDraft({ id: 't' }, { nextStep: 5 }), /must be text/);
});

test('a very long note is cut instead of growing without limit', () => {
  const { markdown } = buildHandoverDraft({ id: 't' }, { agentNote: 'x'.repeat(50000) });
  assert.ok(markdown.length < 25000);
  assert.match(markdown, /\[truncated\]/);
});
