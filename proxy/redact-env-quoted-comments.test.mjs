import assert from 'node:assert/strict';
import test from 'node:test';

import { createRedactor, envSecretValues } from './redact.mjs';

test('envSecretValues unquotes double- and single-quoted values followed by inline comments', () => {
  const env = [
    'INTERNAL_SECRET="alpha-bravo-charlie" # prod key',
    "SESSION_SECRET='delta-echo-foxtrot' # staging",
    'HASH_SECRET="golf#hotel-india" # contains hash',
  ].join('\n');

  const values = envSecretValues(env);
  assert.deepEqual(values, [
    'alpha-bravo-charlie',
    'delta-echo-foxtrot',
    'golf#hotel-india',
  ]);

  const redactor = createRedactor({ envValues: values });
  const res = redactor.redact('curl -H "X-Test: alpha-bravo-charlie" -H "X-Sess: delta-echo-foxtrot"');
  assert.equal(res.text.includes('alpha-bravo-charlie'), false);
  assert.equal(res.text.includes('delta-echo-foxtrot'), false);
  assert.equal(res.count, 2);
});
