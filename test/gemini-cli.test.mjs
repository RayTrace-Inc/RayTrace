import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AGENTS } from '../src/agents.mjs';
import { isGeminiExchange, normalizeGeminiExchange, normalizeGeminiToolName } from '../proxy/gemini-adapter.mjs';
import { readTraces } from '../proxy/trace-view.mjs';

test('AGENTS and sandbox agents.json register Gemini CLI', () => {
  assert.equal(AGENTS.gemini.name, 'Gemini CLI');
  assert.equal(AGENTS.gemini.command, 'gemini --yolo');
  const pinned = JSON.parse(readFileSync(new URL('../worker/sandbox/agents.json', import.meta.url), 'utf8'));
  assert.ok(pinned.gemini_cli);
});

test('normalizeGeminiToolName maps Gemini CLI tools to standard RayTrace names', () => {
  assert.equal(normalizeGeminiToolName('run_shell_command'), 'Bash');
  assert.equal(normalizeGeminiToolName('read_file'), 'Read');
  assert.equal(normalizeGeminiToolName('write_file'), 'Write');
  assert.equal(normalizeGeminiToolName('replace'), 'Edit');
  assert.equal(normalizeGeminiToolName('glob'), 'Glob');
  assert.equal(normalizeGeminiToolName('search_file_content'), 'Grep');
  assert.equal(normalizeGeminiToolName('custom_mcp_tool'), 'custom_mcp_tool');
});

test('normalizeGeminiExchange and readTraces record prompts, tool calls, results, and metrics from a Gemini CLI session', async () => {
  const row1 = {
    span_id: 'ex_gem_1',
    trace_id: 'turn_gem_1',
    session_id: 'host',
    provider: 'gemini',
    route: '/v1beta/models/gemini-2.5-pro:generateContent',
    timestamp: '2026-12-08T10:00:00.000Z',
    completed_at: '2026-12-08T10:00:01.500Z',
    promptTitle: 'run the tests',
    request: {
      payload: {
        systemInstruction: { parts: [{ text: 'Be concise.' }] },
        contents: [{ role: 'user', parts: [{ text: 'run the tests' }] }],
      },
    },
    response: {
      payload: {
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'internal reasoning' },
              { functionCall: { name: 'run_shell_command', args: { command: 'npm test' } } },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 25, cachedContentTokenCount: 10 },
      },
    },
  };

  const normalized = normalizeGeminiExchange(row1);
  assert.equal(isGeminiExchange(row1), true);
  assert.equal(normalized.request.payload.model, 'gemini-2.5-pro');
  assert.equal(normalized.request.payload.instructions, 'Be concise.');
  assert.equal(normalized.metrics.input_tokens, 120);
  assert.equal(normalized.metrics.output_tokens, 25);

  const row2 = {
    span_id: 'ex_gem_2',
    trace_id: 'turn_gem_1',
    session_id: 'host',
    provider: 'gemini',
    route: '/v1beta/models/gemini-2.5-pro:generateContent',
    timestamp: '2026-12-08T10:00:02.000Z',
    completed_at: '2026-12-08T10:00:03.000Z',
    promptTitle: 'run the tests',
    request: {
      payload: {
        contents: [
          { role: 'user', parts: [{ text: 'run the tests' }] },
          { role: 'model', parts: [{ functionCall: { name: 'run_shell_command', args: { command: 'npm test' } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: 'all 10 tests pass' } } }] },
        ],
      },
    },
    response: {
      payload: {
        candidates: [{
          content: { role: 'model', parts: [{ text: 'All 10 tests passed.' }] },
        }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 12 },
      },
    },
  };

  const db = {
    exchangeRows: async () => [row1, row2],
    divergence: async () => [{
      span_id: 'ex_gem_1',
      output_index: 0,
      call_id: normalized.response.payload.output[0].call_id,
      outcome: 'executed',
      pid: 42,
      kernel_confirmed: 1,
      status: 'completed',
      exit_code: 0,
    }],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
  };

  const [trace] = await readTraces(db, { includeHistory: true });
  assert.equal(trace.model, 'gemini-2.5-pro');
  assert.equal(trace.answer, 'All 10 tests passed.');
  assert.equal(trace.callVerifications.length, 1);
  assert.equal(trace.callVerifications[0].name, 'Bash');
  assert.equal(trace.callVerifications[0].kind, 'command');
  assert.equal(trace.callVerifications[0].exit_code, 0);
});
