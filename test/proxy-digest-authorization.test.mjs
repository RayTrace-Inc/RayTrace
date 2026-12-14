import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

const hash = 'feedcafebeef00112233445566778899';
test('proxy Digest response is masked by both trace and report redactors', () => {
  for (const name of ['Proxy-Authorization', 'proxy-authorization', 'Authorization']) {
    const input = `${name}: Digest username="alice", response="${hash}"`;
    const trace = redact(input).text, report = redactSecrets(input).text;
    assert.ok(!trace.includes(hash), trace);
    assert.ok(!report.includes(hash), report);
    assert.match(trace, /\[REDACTED:digest_authorization\]/);
    assert.equal(redact(trace).text, trace);
    assert.equal(redactSecrets(report).text, report);
  }
});

test('multiline Digest headers are masked by both trace and report redactors', () => {
  for (const input of [
    `Authorization:\n Digest username="a", response="${hash}"`,
    `Authorization: Digest\n username="a", response="${hash}"`,
    `Proxy-Authorization:\n Digest username="a", response="${hash}"`,
    `Proxy-Authorization: Digest\n username="a", response="${hash}"`,
  ]) {
    const trace = redact(input).text, report = redactSecrets(input).text;
    assert.ok(!trace.includes(hash), trace);
    assert.ok(!report.includes(hash), report);
    assert.match(trace, /\[REDACTED:digest_authorization\]/);
    assert.match(report, /\[REDACTED\]/);
  }
});

test('long whitespace in Digest headers has bounded processing time', () => {
  const samples = [
    'Proxy-Authorization: Digest ' + ' '.repeat(50_000) + 'x',
    'Proxy-Authorization: Digest username=a, response' + ' '.repeat(50_000) + '=x',
  ];
  // Warm regex compilation before checking a deliberately generous wall-clock bound.
  redact('warm up'); redactSecrets('warm up');
  for (const input of samples) {
    const start = performance.now();
    assert.equal(typeof redact(input).text, 'string');
    assert.equal(typeof redactSecrets(input).text, 'string');
    assert.ok(performance.now() - start < 1500, '50KB whitespace input took too long');
  }
});

test('proxy Digest response never reaches a recorded payload', async (t) => {
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'raytrace-proxy-digest-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = openEvidenceStore(join(home, 'evidence.db'));
  s.recordExchange({ event_type: 'model.exchange', span_id: 'ex1', trace_id: 'demo', session_id: 'demo', provider: 'openai', route: '/v1/responses', method: 'POST', timestamp: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:00:01Z', request: { headers: {}, payload: { model: 'test', input: [{ role: 'user', content: `Proxy-Authorization: Digest username="alice", response="${hash}"` }] } }, response: { status: 200, headers: {}, payload: { output: [] } } });
  const stored = s.db.prepare('select content from agent_payloads').all().map((row) => row.content).join('\n');
  s.close();
  assert.ok(!stored.includes(hash), 'credential must not be stored');
});
