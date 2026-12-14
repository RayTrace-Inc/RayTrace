import assert from 'node:assert/strict';
import test from 'node:test';

import { parseEnvFile } from '../src/env-profile.mjs';

test('parseEnvFile strips export followed by tab or multiple spaces without corrupting key names', () => {
  assert.deepEqual(
    parseEnvFile('export\tAPI_KEY=secret123\nexport   SECOND_KEY="quoted val"\nexportNAME=keep_prefix\n'),
    {
      API_KEY: 'secret123',
      SECOND_KEY: 'quoted val',
      exportNAME: 'keep_prefix',
    },
  );
});
