import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('short HTTP cookie values are masked in trace and report text', () => {
  for (const [input, trace, report] of [
    ['Cookie: a=1', 'Cookie: [REDACTED:secret]', 'Cookie: [REDACTED]'],
    ['Set-Cookie: sid=abc123; Path=/; HttpOnly', 'Set-Cookie: sid=[REDACTED:secret]; Path=/; HttpOnly', 'Set-Cookie: sid=[REDACTED]; Path=/; HttpOnly'],
  ]) {
    assert.equal(redact(input).text, trace);
    assert.equal(redactSecrets(input).text, report);
    assert.equal(redact(trace).text, trace);
    assert.equal(redactSecrets(report).text, report);
  }
  assert.equal(redact('Set-Cookie: sid=; Path=/').text, 'Set-Cookie: sid=; Path=/');
  assert.equal(redactSecrets('Cookie: none sent').text, 'Cookie: none sent');
});
