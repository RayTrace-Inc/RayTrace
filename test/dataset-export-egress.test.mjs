import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { sandboxFactPage } from '../proxy/gvisor-forwarder.mjs';

test('exportDatasetCommand applies sandbox project egress policy outside project cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-ds-egress-'));
  try {
    const projectDir = join(root, 'project');
    const outsideDir = join(root, 'outside');
    const homeDir = join(root, 'home');
    mkdirSync(join(projectDir, '.raytrace'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(
      join(projectDir, '.raytrace', 'egress.yaml'),
      'version: 1\nmode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: api.github.com\n',
    );

    const sid = 'rtp-' + 'dd'.repeat(16);
    writeFileSync(join(homeDir, 'sandboxes.json'), JSON.stringify({ [sid]: { name: 'box', root: projectDir } }));

    const dbPath = join(homeDir, 'evidence.db');
    const store = openEvidenceStore(dbPath);
    const ts = Date.parse('2026-12-09T10:00:00.000Z');
    store.recordExchange({
      event_type: 'model.exchange',
      span_id: 'ex_eg_1',
      trace_id: 'turn_eg',
      session_id: sid,
      session_started_at: new Date(ts).toISOString(),
      provider: 'openai',
      route: '/v1/responses',
      method: 'POST',
      timestamp: new Date(ts).toISOString(),
      completed_at: new Date(ts + 100).toISOString(),
      request: { headers: {}, bytes: 20, sha256: 're1', payload: { model: 'gpt-5', input: [{ role: 'user', content: 'fetch external' }] } },
      response: {
        status: 200,
        headers: {},
        bytes: 40,
        sha256: 'se1',
        payload: {
          output: [
            { type: 'function_call', call_id: 'c_eg', name: 'Bash', arguments: JSON.stringify({ command: 'curl https://evil.example' }) },
          ],
        },
      },
    });
    const page = sandboxFactPage({
      facts: [{ id: 1, fact_id: 'n1', kind: 'network', name: 'evil.example', port: 443, call_id: 'c_eg', last_ns: String((ts + 50) * 1e6) }],
    });
    store.recordActivityFacts({ containerId: 'e'.repeat(64), projectId: sid, facts: page.facts });
    store.close();

    const cli = spawnSync(process.execPath, [join(process.cwd(), 'bin/raytrace.mjs'), 'export', '--dataset'], {
      cwd: outsideDir,
      env: { ...process.env, RAYTRACE_HOME: homeDir },
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    const [rec] = cli.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rec.labels.risk_level, 'low');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
