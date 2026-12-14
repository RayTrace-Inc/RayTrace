import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('netrc default password before login is redacted in traces and reports', () => {
  for (const input of [
    'default password S3cure123 login deploy',
    'default account staging password S3cure123 login deploy',
    'default\n password S3cure123\n account staging\n login deploy',
    'default\\npassword S3cure123\\nlogin deploy',
    'machine a\\ndefault password S3cure123 login deploy',
    'machine a\\n  default password S3cure123 login deploy',
    '"default password S3cure123 login deploy"',
    '`default password S3cure123 login deploy`',
    'machine example.test password S3cure123 port 443 login deploy',
  ]) {
    const trace = redact(input).text, report = redactSecrets(input).text;
    assert.doesNotMatch(trace, /S3cure123/);
    assert.doesNotMatch(report, /S3cure123/);
    assert.match(trace, /\[REDACTED:netrc_password\]/);
    assert.match(report, /\[REDACTED\]/);
    assert.equal(redact(trace).text, trace);
    assert.equal(redactSecrets(report).text, report);
  }
  for (const input of ['The default password is changed at login time.', 'Change the default password before login to the console', 'default password $PASS login deploy', 'default password is login']) {
    assert.equal(redact(input).text, input);
    assert.equal(redactSecrets(input).text, input);
  }
});
