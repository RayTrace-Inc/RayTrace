import test from 'node:test';
import assert from 'node:assert/strict';
import { rulesOnlySummary } from './summaries.mjs';

test('rulesOnlySummary detects Exit code: N, exit status N, and Process exited with code N', () => {
  const entry = {
    payload: { model: 'gpt', input: [] },
    response: { status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' }] },
  };
  for (const out of ['Exit code: 1', 'exit status 2', 'Process exited with code 127']) {
    const s = rulesOnlySummary(entry, 'ex-1', [{ from: 'Bash', output: out }]);
    assert.match(s.text, /Hit an issue in Bash: command returned a non-zero exit/);
  }
});
