import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const hash = 'feedcafebeef00112233445566778899';
test('Digest response hashes are hidden in traces and reports', () => {
  for (const text of [
    `Authorization: Digest username="alice", nonce="abc", response="${hash}"`,
    `curl -H 'Authorization: Digest username="alice", response="${hash}"' https://example.test`,
    `{"Authorization":"Digest username=\\"alice\\", response=\\"${hash}\\""}`,
    `Authorization: Digest response=${hash}, username=alice`,
  ]) {
    const a = redact(text).text, b = redactSecrets(text).text;
    assert.ok(!a.includes(hash), a);
    assert.ok(!b.includes(hash), b);
    assert.match(a, /\[REDACTED:digest_authorization\]/);
    assert.match(b, /\[REDACTED\]/);
    assert.equal(redact(a).text, a);
    assert.equal(redactSecrets(b).text, b);
  }
  const normal = `message response="${hash}"`;
  assert.equal(redact(normal).text, normal);
  assert.equal(redactSecrets(normal).text, normal);
});

test('real local trace recording masks a Digest response before storage', async (t) => {
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = mkdtempSync(join(tmpdir(), 'digest-redact-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  s.recordExchange({ event_type: 'model.exchange', span_id: 'ex1', trace_id: 'demo', session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { headers: {}, payload: { model: 'test', input: [{ role: 'user', content: `Authorization: Digest username="alice", response="${hash}"` }] } }, response: { status: 200, headers: {}, payload: { output: [] } } });
  const stored = s.db.prepare('select content from agent_payloads').all().map((row) => row.content).join('\n');
  s.close();
  assert.ok(!stored.includes(hash), 'credential must not reach stored payloads');
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'traces'], { encoding: 'utf8', env: { ...process.env, RAYTRACE_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!run.stdout.includes(hash));
  assert.match(run.stdout, /REDACTED:digest_authorization/);
});
