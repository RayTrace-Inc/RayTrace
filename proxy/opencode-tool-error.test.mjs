import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportedSuccess, toolResultFacts, toolResultStatus } from './tool-metadata.mjs';
import { reportedOutcome } from './search.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { normalizeChatCompletion } from './chat-completions.mjs';
import { readTraces } from './trace-view.mjs';
import { recapOutline } from './run-recap.mjs';
import { reportedResult } from '../dashboard/app/trace-utils.ts';
import { scoreCall } from '../dashboard/app/story-data.ts';
import { actions, firstDifference } from '../dashboard/app/run-comparison-data.ts';

const EXECUTION_ERR = JSON.stringify({ error: { type: 'tool.execution', message: 'File not found: /alpha.txt' }, content: [] });
const CANCELLED_ERR = JSON.stringify({ error: { type: 'unknown', message: 'Web search cancelled' }, content: [] });

test('OpenCode structured tool error envelope marks result Failed across metadata and search', () => {
  for (const content of [EXECUTION_ERR, CANCELLED_ERR, JSON.parse(EXECUTION_ERR)]) {
    const item = { role: 'tool', tool_call_id: 'call_oc_err', content };
    assert.equal(toolResultStatus(item), 'Failed');
    assert.equal(reportedOutcome(item), 'failed');
    assert.equal(reportedSuccess(item), false);
    const facts = toolResultFacts(item);
    assert.equal(facts.exitCode, null);
    assert.notEqual(facts.impliedSuccess, true);
  }
});

test('non-envelope JSON and file text mentioning error JSON stay non-failures', () => {
  for (const content of [
    `Read file /app/fixture.json, lines 1-1\n1: ${EXECUTION_ERR}`,
    JSON.stringify({ error: { type: 'tool.execution', message: 'fail' }, content: [], extra: 1 }),
    JSON.stringify({ error: { type: 'tool.execution', message: 'fail' }, content: ['nonempty'] }),
    JSON.stringify({ error: { type: 'tool.execution', message: 'fail' } }),
    JSON.stringify({ error: 'something went wrong', content: [] }),
    JSON.stringify({ error: { type: '', message: 'msg' }, content: [] }),
    JSON.stringify({ error: { type: 'tool.execution', message: '' }, content: [] }),
  ]) {
    const item = { role: 'tool', tool_call_id: 'call_non_env', content };
    assert.equal(toolResultStatus(item), 'Result received');
    assert.equal(reportedOutcome(item), 'ok');
  }
});

test('recorded OpenCode turn: search, trace-view, recap, dashboard reportedResult, story, and comparison detect failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-tool-err-'));
  try {
    const store = openEvidenceStore(join(dir, 'evidence.db'));
    const t0 = 1_797_000_000_000;
    const base = {
      event_type: 'model.exchange',
      trace_id: 'oc-err-turn',
      session_id: 'oc-session-1',
      session_started_at: new Date(t0).toISOString(),
      provider: 'openai',
      agent: 'OpenCode',
      route: '/v1/chat/completions',
      method: 'POST',
    };
    store.recordExchange({
      ...base,
      span_id: 'ex_1',
      timestamp: new Date(t0 + 1000).toISOString(),
      completed_at: new Date(t0 + 1500).toISOString(),
      request: {
        headers: { 'user-agent': 'opencode/2.2.5' },
        bytes: 1,
        sha256: 'req1',
        payload: { model: 'qwen3-audit', messages: [{ role: 'user', content: 'Edit /alpha.txt' }] },
      },
      response: {
        status: 200,
        headers: {},
        bytes: 1,
        sha256: 'res1',
        payload: normalizeChatCompletion({
          choices: [{
            index: 0,
            message: { role: 'assistant', content: null, tool_calls: [{ id: 'oc_edit_1', type: 'function', function: { name: 'edit', arguments: '{"filePath":"/alpha.txt"}' } }] },
            finish_reason: 'tool_calls',
          }],
        }),
      },
    });
    store.recordExchange({
      ...base,
      span_id: 'ex_2',
      timestamp: new Date(t0 + 2000).toISOString(),
      completed_at: new Date(t0 + 2500).toISOString(),
      request: {
        headers: { 'user-agent': 'opencode/2.2.5' },
        bytes: 1,
        sha256: 'req2',
        payload: {
          model: 'qwen3-audit',
          messages: [
            { role: 'user', content: 'Edit /alpha.txt' },
            { role: 'assistant', tool_calls: [{ id: 'oc_edit_1', type: 'function', function: { name: 'edit', arguments: '{"filePath":"/alpha.txt"}' } }] },
            { role: 'tool', tool_call_id: 'oc_edit_1', content: EXECUTION_ERR },
          ],
        },
      },
      response: {
        status: 200,
        headers: {},
        bytes: 1,
        sha256: 'res2',
        payload: normalizeChatCompletion({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Could not find /alpha.txt.' }, finish_reason: 'stop' }],
        }),
      },
    });

    const found = store.search({ q: 'outcome:failed' });
    const callHit = found.hits.find((hit) => hit.kind === 'call');
    assert.ok(callHit, 'search should index failed OpenCode tool call');
    assert.equal(callHit.outcome_reported, 'failed');
    assert.match(callHit.error_text ?? '', /File not found: \/alpha\.txt/);

    const [trace] = await readTraces(store, { includeHistory: true });
    const resultEvent = trace.events.find((ev) => ev.title === 'Tool result: edit');
    assert.equal(resultEvent.detail, 'Failed');

    const outline = recapOutline(trace);
    assert.equal(outline.steps[0].agent_was_told.state, 'failed');

    const reported = reportedResult(trace.events, 'oc_edit_1');
    assert.equal(reported.state, 'failed');

    const storyScore = scoreCall(trace, trace.callVerifications[0], 0);
    assert.ok(storyScore.reasons.some((reason) => reason.startsWith('Failed as reported to the agent')));

    const traceOk = {
      ...trace,
      events: trace.events.map((ev) => (ev.title === 'Tool result: edit'
        ? { ...ev, raw: JSON.stringify({ role: 'tool', call_id: 'oc_edit_1', is_error: false, content: 'Edit applied.' }) }
        : ev)),
    };
    const [failedAction] = actions(trace);
    assert.equal(failedAction.reportedFailure, true);
    const diff = firstDifference(traceOk, trace);
    assert.equal(diff?.summary, "Step 1: the tool's reported error status changed.");

    // Simulate a pre-fix indexed DB where OpenCode error calls were indexed as 'ok'
    store.db.prepare("UPDATE search_events SET outcome = 'ok', outcome_reported = 'ok', error_text = NULL WHERE id LIKE 'call:%'").run();
    store.db.prepare("UPDATE search_events SET outcome = 'ok' WHERE id LIKE 'turn:%'").run();
    assert.equal(store.search({ q: 'kind:call outcome:failed' }).total, 0);
    store.close();

    // Reopening writable automatically heals stale OpenCode search rows
    const reopened = openEvidenceStore(join(dir, 'evidence.db'));
    const healed = reopened.search({ q: 'kind:call outcome:failed' });
    assert.equal(healed.total, 1);
    assert.equal(healed.hits[0].outcome_reported, 'failed');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
