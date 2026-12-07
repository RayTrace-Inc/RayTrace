import test from 'node:test';
import assert from 'node:assert/strict';
import { providerConfig } from './providers.mjs';
import { HERMES_PROVIDER, hermesArgs, hermesEnv } from './hermes-config.mjs';

const config = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'router-test' });

test('hermes starts in the OpenAI-compatible provider on the configured default model', () => {
  const args = hermesArgs(config, []);
  assert.deepEqual(args, ['chat', '--provider', HERMES_PROVIDER, '--model', config.defaultModel]);
  assert.equal(HERMES_PROVIDER, 'openai-api');
});

test('hermes forwards a caller-chosen model and its own arguments', () => {
  assert.deepEqual(hermesArgs(config, ['--model', 'openai/gpt-oss-120b']),
    ['chat', '--provider', HERMES_PROVIDER, '--model', 'openai/gpt-oss-120b']);
  assert.deepEqual(hermesArgs(config, ['-m', 'flash', '--resume']),
    ['chat', '--provider', HERMES_PROVIDER, '-m', 'flash', '--resume']);
  assert.deepEqual(hermesArgs(config, ['--model=flash']),
    ['chat', '--provider', HERMES_PROVIDER, '--model=flash']);
});

test('hermes points its key and base URL only at the local proxy', () => {
  const env = hermesEnv({ PATH: '/usr/bin', OPENROUTER_API_KEY: 'real-router-key', TYPESAFE_API_KEY: 'real-typesafe-key' }, { token: 'local-token', port: '9123' });
  assert.equal(env.OPENAI_BASE_URL, 'http://127.0.0.1:9123/v1');
  assert.equal(env.OPENAI_API_KEY, 'local-token');
  assert.equal(env.PATH, '/usr/bin');
  // The provider keys stay in the proxy's own environment, never Hermes':
  // with them Hermes could call the provider directly and skip recording.
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(env.TYPESAFE_API_KEY, undefined);
});
