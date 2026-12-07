import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvFile } from '../src/env-profile.mjs';

test('parseEnvFile stores only the value: no spaces around =, no quotes, no trailing comment', () => {
  const text = [
    'API_KEY = sk-123',
    'DB_URL="postgres://u:p@h/db" # production',
    "SINGLE='x y'   # note",
    'TOKEN=abc123 # rotate monthly',
    'export REGION=eu-west-1',
  ].join('\n');
  assert.deepEqual(parseEnvFile(text), {
    API_KEY: 'sk-123',
    DB_URL: 'postgres://u:p@h/db',
    SINGLE: 'x y',
    TOKEN: 'abc123',
    REGION: 'eu-west-1',
  });
});

test('parseEnvFile keeps a # that belongs to the value', () => {
  const text = 'PASSWORD=pa#ss\nQUOTED="has # hash"\nURL=https://example.com/#anchor\nEMPTY=\nBLANK_QUOTED=""';
  assert.deepEqual(parseEnvFile(text), {
    PASSWORD: 'pa#ss',
    QUOTED: 'has # hash',
    URL: 'https://example.com/#anchor',
    EMPTY: '',
    BLANK_QUOTED: '',
  });
});

test('parseEnvFile skips comments and blank lines, handles CRLF and rejects lines without a key', () => {
  assert.deepEqual(parseEnvFile('# header\r\n\r\nA=1\r\nB="2"\r\n'), { A: '1', B: '2' });
  assert.throws(() => parseEnvFile('just-a-word'), /expected KEY=VALUE/);
  assert.throws(() => parseEnvFile('=value'), /expected KEY=VALUE/);
});
