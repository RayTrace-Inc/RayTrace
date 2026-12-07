import test from 'node:test';
import assert from 'node:assert/strict';
import { providerConfig } from './providers.mjs';
import { AIDER_PREFIX, aiderArgs, aiderEnv } from './aider-config.mjs';

const config = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'router-test' });

test('aider starts on the configured default model behind its openai/ prefix', () => {
  assert.deepEqual(aiderArgs(config, []), ['--model', `${AIDER_PREFIX}${config.defaultModel}`]);
  assert.equal(AIDER_PREFIX, 'openai/');
});

test('aider keeps a caller-chosen model and its own arguments', () => {
  assert.deepEqual(aiderArgs(config, ['--model', 'openai/gpt-oss-120b', 'src']),
    ['--model', 'openai/gpt-oss-120b', 'src']);
  assert.deepEqual(aiderArgs(config, ['--model=qwen/qwen3-coder', '--yes-always']),
    ['--model=qwen/qwen3-coder', '--yes-always']);
});

test('aider points its key and base URL only at the local proxy', () => {
  const env = aiderEnv({ PATH: '/usr/bin', OPENROUTER_API_KEY: 'real-router-key', TYPESAFE_API_KEY: 'real-typesafe-key' }, { token: 'local-token', port: '9123' });
  assert.equal(env.OPENAI_API_BASE, 'http://127.0.0.1:9123/v1');
  assert.equal(env.OPENAI_BASE_URL, 'http://127.0.0.1:9123/v1');
  assert.equal(env.OPENAI_API_KEY, 'local-token');
  assert.equal(env.PATH, '/usr/bin');
  // The provider keys stay in the proxy's own environment, never Aider's:
  // with them Aider could call the provider directly and skip recording.
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(env.TYPESAFE_API_KEY, undefined);
});
