import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeCodeSpanId, forkTranscript } from './claude-code-adapter.mjs';
import { snapshotBefore } from './playground.mjs';

const sessionId = 'test-session';
const base = Date.parse('2026-01-01T00:00:00Z');
const stamp = (ms) => new Date(base + ms).toISOString();
const prompt = (ms) => ({ sessionId, type: 'user', timestamp: stamp(ms), message: { content: 'A prompt' } });
const answer = (id, ms, content = []) => ({ sessionId, type: 'assistant', timestamp: stamp(ms), message: { id, content } });
const snapshot = (commit, ms, call_id = null) => ({ commit, taken_at_ms: base + ms, taken_on: call_id ? 'tool' : 'prompt', call_id });
const cut = (lines, answerId) => forkTranscript(lines.map((item) => JSON.stringify(item)).join('\n'), {
  spanId: claudeCodeSpanId(sessionId, answerId),
});

test('nearby prompts fork from their own snapshots, including late snapshots', () => {
  const lines = [prompt(0), answer('one', 800), prompt(2000), answer('two', 2500)];
  const snapshots = [snapshot('first', 900), snapshot('second', 1950)];
  assert.equal(snapshotBefore(snapshots, cut(lines, 'one')).commit, 'first');
  assert.equal(snapshotBefore(snapshots, cut(lines, 'two')).commit, 'second');
});

test('a missing prompt snapshot does not let a later turn supply the fork snapshot', () => {
  const lines = [prompt(0), answer('one', 800), prompt(2000), answer('two', 2500)];
  assert.equal(snapshotBefore([snapshot('second', 1950)], cut(lines, 'one')), null);
});

test('a prior tool snapshot supersedes its prompt snapshot without treating tool results as prompts', () => {
  const tool = { type: 'tool_use', id: 'tool-one' };
  const result = { ...prompt(1200), message: { content: [{ type: 'tool_result', tool_use_id: tool.id }] } };
  const lines = [prompt(0), answer('tool', 400, [tool]), result, answer('one', 1400), prompt(2000), answer('two', 2500)];
  const snapshots = [snapshot('first', 100), snapshot('after-tool', 1100, tool.id), snapshot('second', 1950)];
  assert.equal(snapshotBefore(snapshots, cut(lines, 'one')).commit, 'after-tool');
});

test('single delayed prompt and first-tool parent fallback are preserved', () => {
  const found = cut([prompt(0), answer('one', 800)], 'one');
  assert.equal(snapshotBefore([snapshot('delayed', 3000)], found).commit, 'delayed');
  assert.deepEqual(snapshotBefore([{ ...snapshot('after', 1000, 'later'), changed: true, parent: 'before' }], found),
    { ...snapshot('before', 1000, 'later'), changed: true, parent: 'before', taken_on: 'before-first-call' });
  assert.equal(snapshotBefore([], found), null);
});
