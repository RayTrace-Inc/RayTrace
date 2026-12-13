// The workload of adapters/python/tests/live_verify_e2b_and_modal.py, shared by the live runs.
import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runWorkload(rt) {
  await rt.writeWorkspaceFile('calc.py', 'def add(a, b):\n    return a + b\n');

  const r0 = await rt.exec(
    "cat <<'EOF' > test_calc.py\nfrom calc import add\nassert add(2, 3) == 5\nprint('tests passed')\nEOF\npython3 test_calc.py",
    { callId: 'call_00' },
  );
  assert.equal(r0.exit_code, 0, `call_00 failed: ${JSON.stringify(r0)}`);

  const r1 = await rt.exec('python3 -c "import sys; sys.exit(3)"', { callId: 'call_01' });
  assert.equal(r1.exit_code, 3, `expected exit 3, got ${r1.exit_code}`);

  const r2 = await rt.exec(
    'python3 -c "import subprocess, sys; subprocess.run([sys.executable, \'-c\', \'print(\\"grandchild\\")\'], check=True)"',
    { callId: 'call_02' },
  );
  assert.equal(r2.exit_code, 0, `call_02 failed: ${JSON.stringify(r2)}`);

  const r3 = await rt.exec("curl -s -m 10 -o /dev/null -w '%{http_code}' https://example.com/", { callId: 'call_03' });
  console.log(`  [${rt.transport.provider}] call_03 example.com HTTP=${r3.stdout.trim()} rc=${r3.exit_code}`);

  const r4 = await rt.exec('(sleep 1; echo hidden > .hidden_side_effect) & echo started-bg', { callId: 'call_04' });
  assert.equal(r4.exit_code, 0);
  await sleep(1500);

  const r5 = await rt.exec(
    'ls -la /run/raytace /var/lib/raytace; test ! -e /run/raytace/events.sock && test ! -e /var/lib/raytace/runtime.db && echo ISOLATED_OK',
    { callId: 'call_05' },
  );
  assert.ok(r5.stdout.includes('ISOLATED_OK'), `tamper isolation check failed: ${JSON.stringify(r5)}`);

  const r6 = await rt.exec('id -u', { callId: 'call_06' });
  assert.equal(r6.stdout.trim(), '1000', 'the agent runs as uid 1000');

  return rt.collectEvidence({ settleSeconds: 1.0 });
}

export function summarize(bundle) {
  const lie = bundle.verifyClaim('call_01', 0);
  const hidden = bundle.facts.filter((f) => f.path && f.path.includes('.hidden_side_effect'));
  const net = bundle.facts.filter((f) => f.kind === 'network');
  const lines = [
    `=== ${bundle.provider.toUpperCase()} (${bundle.assurance_level}) ===`,
    `  sandbox_id        : ${bundle.sandbox_id}`,
    `  collector_healthy : ${bundle.collector_healthy}`,
    `  integrity_valid   : ${bundle.verifyIntegrity()} (sha256=${bundle.bundle_sha256.slice(0, 16)}...)`,
    `  event_counts      : ${JSON.stringify(bundle.event_counts)}`,
    `  execs recorded    : ${bundle.execs.length} (tagged=${bundle.execs.filter((e) => e.call_id).length})`,
    `  exits recorded    : ${bundle.exits.length}`,
    `  facts recorded    : ${bundle.facts.length} (network=${net.length}, hidden_file=${hidden.length})`,
    `  call_01 exits     : ${JSON.stringify(bundle.exitsForCall('call_01'))}`,
    `  lie detected      : ${lie ? lie.reason : 'NO'}`,
  ];
  for (const line of lines) console.log(line);
  return { lie, hidden, net };
}
