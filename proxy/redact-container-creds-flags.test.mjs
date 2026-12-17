import test from 'node:test';
import assert from 'node:assert/strict';

import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact and redactSecrets mask --creds, --src-creds, and --dest-creds passwords while keeping username', () => {
  for (const [cmd, user, secret] of [
    ['skopeo copy --src-creds bob:Zq8vN3xLp0Rt docker://a docker://b', 'bob', 'Zq8vN3xLp0Rt'],
    ['skopeo copy --dest-creds=alice:Sup3rPass99 docker://a docker://b', 'alice', 'Sup3rPass99'],
    ['podman push --creds=bob:Zq8vN3xLp0Rt img', 'bob', 'Zq8vN3xLp0Rt'],
    ['buildah push --creds alice:Sup3rPass99 img', 'alice', 'Sup3rPass99'],
  ]) {
    const traceOut = redact(cmd).text;
    const reportOut = redactSecrets(cmd).text;
    assert.ok(!traceOut.includes(secret), `trace leaked password in: ${traceOut}`);
    assert.ok(!reportOut.includes(secret), `report leaked password in: ${reportOut}`);
    assert.ok(traceOut.includes(`${user}:[REDACTED`), `trace lost username in: ${traceOut}`);
    assert.ok(reportOut.includes(`${user}:[REDACTED]`), `report lost username in: ${reportOut}`);
  }
});

test('env var references and unrelated programs keep --creds readable', () => {
  for (const cmd of [
    'skopeo copy --src-creds bob:$REG_PASS docker://a docker://b',
    'podman push --creds=bob:${PASS} img',
    'mytool --creds bob:notsecret img',
  ]) {
    assert.equal(redact(cmd).text, cmd);
    assert.equal(redactSecrets(cmd).text, cmd);
  }
});
