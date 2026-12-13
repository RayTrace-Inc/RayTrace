import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiderEnv, aiderArgs, HIDDEN_FROM_AIDER, TOKEN_ENV } from './aider-config.mjs';
import { openrouterModels } from './providers.mjs';

const BASE_ENV = {
  PATH: '/usr/bin',
  HOME: '/home/user',
  OPENROUTER_API_KEY: 'sk-or-secret',
  RAYTRACE_API_KEY: 'rt-secret',
  ANTHROPIC_API_KEY: 'ant-secret',
  SOME_OTHER_VAR: 'kept',
};

const OR_CONFIG = { mode: 'openrouter', defaultModel: 'qwen/qwen3-coder', models: openrouterModels };
const NATIVE_CONFIG = { mode: 'native' };
const TOKEN = 'rt-local-token';
const PORT = '8797';

test('aiderEnv strips all provider keys', () => {
  const env = aiderEnv(BASE_ENV, TOKEN, PORT);
  for (const key of HIDDEN_FROM_AIDER) {
    assert.equal(env[key], undefined, `${key} must be stripped`);
  }
});

test('aiderEnv sets OPENAI_API_BASE and OPENAI_API_KEY', () => {
  const env = aiderEnv(BASE_ENV, TOKEN, PORT);
  assert.equal(env.OPENAI_API_BASE, `http://127.0.0.1:${PORT}/v1`);
  assert.equal(env.OPENAI_API_KEY, TOKEN);
  assert.equal(env[TOKEN_ENV], TOKEN);
});

test('aiderEnv preserves unrelated env vars', () => {
  const env = aiderEnv(BASE_ENV, TOKEN, PORT);
  assert.equal(env.SOME_OTHER_VAR, 'kept');
  assert.equal(env.HOME, '/home/user');
});

test('aiderArgs injects --openai-api-base and default model', () => {
  const args = aiderArgs(OR_CONFIG, [], PORT);
  assert.ok(args.includes('--openai-api-base'), 'must include --openai-api-base');
  assert.ok(args.includes(`http://127.0.0.1:${PORT}/v1`), 'must include proxy URL');
  assert.ok(args.includes('--model'), 'must include --model when not supplied');
  assert.ok(args.includes(`openai/${OR_CONFIG.defaultModel}`), 'must route default model through OpenAI-compatible proxy');
});

test('aiderArgs respects caller --model flag', () => {
  const args = aiderArgs(OR_CONFIG, ['--model', 'qwen/qwen3-coder'], PORT);
  const idx = args.indexOf('--model');
  assert.ok(idx >= 0);
  assert.equal(args[idx + 1], 'openai/qwen/qwen3-coder');
  // Only one --model flag
  assert.equal(args.filter((a) => a === '--model').length, 1);
});

test('aiderArgs forwards the -m message without treating it as a model', () => {
  for (const flag of ['-m', '--message', '--msg']) {
    for (const message of ['fix the bug', '--model']) {
      const args = aiderArgs(OR_CONFIG, [flag, message], PORT);
      const idx = args.indexOf(flag);
      assert.equal(args[idx + 1], message);
      assert.equal(args[args.indexOf('--model') + 1], `openai/${OR_CONFIG.defaultModel}`);
    }
  }
  const explicit = aiderArgs(OR_CONFIG, ['-m', 'fix the bug', '--model', 'qwen/qwen3-coder'], PORT);
  assert.equal(explicit[explicit.indexOf('-m') + 1], 'fix the bug');
  assert.equal(explicit[explicit.indexOf('--model') + 1], 'openai/qwen/qwen3-coder');
});

test('aiderArgs blocks --openai-api-base bypass', () => {
  const args = aiderArgs(OR_CONFIG, ['--openai-api-base', 'https://evil.example/v1', 'somefile.py'], PORT);
  assert.ok(!args.includes('https://evil.example/v1'), 'bypass URL must be stripped');
  assert.ok(args.includes(`http://127.0.0.1:${PORT}/v1`), 'proxy URL must be present');
  assert.ok(args.includes('somefile.py'), 'other args pass through');
});

test('aiderArgs blocks --openai-api-key bypass', () => {
  const args = aiderArgs(OR_CONFIG, ['--openai-api-key=sk-leaked'], PORT);
  assert.ok(!args.some((a) => a.includes('sk-leaked')), 'leaked key must not appear');
});

test('aiderArgs is a no-op in native mode', () => {
  const userArgs = ['--model', 'ollama/llama3'];
  const args = aiderArgs(NATIVE_CONFIG, userArgs, PORT);
  assert.deepEqual(args, userArgs);
});

test('aiderArgs passes remaining args through', () => {
  const args = aiderArgs(OR_CONFIG, ['--no-auto-commits', 'src/main.py'], PORT);
  assert.ok(args.includes('--no-auto-commits'));
  assert.ok(args.includes('src/main.py'));
});

test('aiderArgs blocks --env-file, --api-key and --set-env bypasses', () => {
  const args = aiderArgs(OR_CONFIG, [
    '--env-file', '.env.secret',
    '--api-key', 'anthropic=sk-leaked',
    '--set-env', 'ANTHROPIC_API_KEY=sk-leaked',
    'src/main.py',
  ], PORT);
  assert.ok(!args.some((a) => a.includes('.env.secret')), '--env-file value must be stripped');
  assert.ok(!args.some((a) => a.includes('sk-leaked')), 'leaked key must not appear');
  assert.ok(args.includes('src/main.py'), 'other args pass through');
});
