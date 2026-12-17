import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact and redactSecrets mask the full URL password when it contains @', () => {
  for (const [cmd, tail] of [
    ['psql postgres://admin:Zq8v@N3xLp0Rt@db:5432/app', 'N3xLp0Rt'],
    ['curl https://:tok@enPart@api.example.com/v1', 'enPart'],
    ['curl https://user:p@ss@w0rd@host.example.com/path?email=a@b', 'w0rd'],
  ]) {
    const traceOut = redact(cmd).text;
    const reportOut = redactSecrets(cmd).text;
    assert.ok(!traceOut.includes(tail), `trace leaked @-password tail in: ${traceOut}`);
    assert.ok(!reportOut.includes(tail), `report leaked @-password tail in: ${reportOut}`);
    assert.ok(traceOut.includes('[REDACTED:url_credentials]'), traceOut);
    assert.ok(reportOut.includes('[REDACTED]'), reportOut);
  }
});

test('URLs with @ only in path or query stay readable', () => {
  const safe = 'curl https://example.com/users/a@b?email=user@example.com';
  assert.equal(redact(safe).text, safe);
  assert.equal(redactSecrets(safe).text, safe);
});
