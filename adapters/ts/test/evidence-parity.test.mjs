import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EvidenceBundle, parseRuntimeDb } from '../src/index.mjs';
import { buildDb, spec } from './fixtures/build-db.mjs';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const PYTHON_SEALED = readFileSync(fixture('python-sealed-bundle.json'), 'utf8');

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-ts-adapter-'));
  try { const path = join(dir, 'runtime.db'); buildDb(path); return fn(path, dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const parse = (path) => parseRuntimeDb(path, { provider: 'e2b', sandboxId: 'sbx-fixture', sessionId: 'sess-ts', containerId: spec.container_id });

test('a bundle sealed by the Python adapter verifies in TypeScript', () => {
  const bundle = EvidenceBundle.fromJSON(PYTHON_SEALED);
  assert.equal(bundle.verifyIntegrity(), true);
});

test('the same runtime.db gives the Python bundle byte for byte: Unicode, emoji, signals and all', () => withDb((path) => {
  const bundle = parse(path);
  assert.equal(`${bundle.toJSON(2)}\n`, PYTHON_SEALED);
  assert.equal(bundle.bundle_sha256, JSON.parse(PYTHON_SEALED).bundle_sha256);
}));

test('parsing follows Python: payload fallbacks, container filter, and raw left out of the seal', () => withDb((path) => {
  const bundle = parse(path);
  assert.deepEqual(bundle.event_counts, { exec_succeeded: 4, process_exit: 4, network_connect: 1 });
  assert.deepEqual(bundle.execs.map((e) => e.call_id), ['call_00', 'call_01', 'call_02', 'call_03']);
  assert.deepEqual(bundle.execs[1].argv, ['python3', '-c', 'import sys; sys.exit(3)']); // argv stored as a JSON string
  assert.equal(bundle.execs[1].exe, '/usr/bin/python3'); // `exe` when `executable` is missing
  assert.equal(bundle.execs[2].exe, '/bin/sleep'); // `pathname` last
  assert.equal(bundle.execs[1].at_ns, '2000'); // a numeric time_ns becomes text, as str() does
  assert.equal(bundle.exits[1].process, 'python3'); // `proc` when process_name is missing
  assert.deepEqual(bundle.facts.map((f) => f.fact_id), ['f1', 'f2']); // f3 belongs to another container
  assert.equal(bundle.facts[1].kind, 'network'); // the row's kind when the body has none
  assert.equal(bundle.facts[1].count, 2);
  const before = bundle.computeSha256();
  bundle.facts[1].raw.note = 'changed';
  assert.equal(bundle.computeSha256(), before, 'raw is not sealed');
}));

test('any change to a sealed field breaks integrity', () => {
  const edits = [
    (b) => { b.exits[1].exit_code = 0; },
    (b) => { b.execs[0].call_id = 'call_99'; },
    (b) => { b.facts[0].path = '/workspace/other.txt'; },
    (b) => { b.collector_healthy = false; },
    (b) => { b.assurance_level = 'L1'; },
    (b) => { b.event_counts.exec_succeeded += 1; },
  ];
  for (const edit of edits) {
    const bundle = EvidenceBundle.fromJSON(PYTHON_SEALED);
    edit(bundle);
    assert.equal(bundle.verifyIntegrity(), false, String(edit));
  }
});

test('a bundle sealed in TypeScript verifies in Python', { skip: !hasPython() && 'python3 not found' }, () => withDb((path, dir) => {
  const out = join(dir, 'ts-bundle.json');
  const bundle = parse(path);
  const script = `import json, sys; sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL('../../python', import.meta.url)))})
from raytrace_adapters.evidence import EvidenceBundle, ExecEvent, ProcessExit, Fact
d = json.load(open(sys.argv[1], encoding='utf-8'))
sha = d.pop('bundle_sha256')
b = EvidenceBundle(execs=[ExecEvent(**e) for e in d.pop('execs')], exits=[ProcessExit(**x) for x in d.pop('exits')],
                   facts=[Fact(**f) for f in d.pop('facts')], bundle_sha256=sha, **d)
print('VERIFIED' if b.verify_integrity() else 'MISMATCH', b.verify_claim('call_01', 0).reason)`;
  writeFileSync(out, bundle.toJSON(2));
  const run = spawnSync(pythonBin(), ['-I', '-c', script, out], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), `VERIFIED ${bundle.verifyClaim('call_01', 0).reason}`);
}));

function pythonBin() { return process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'); }
function hasPython() { return spawnSync(pythonBin(), ['--version']).status === 0; }
