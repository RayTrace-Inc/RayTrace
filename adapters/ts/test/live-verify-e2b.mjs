#!/usr/bin/env node
// Live end-to-end run of the TypeScript L2 adapter on a disposable E2B sandbox.
// Needs E2B_API_KEY and the `e2b` package (npm install e2b). The sandbox is always killed.
import assert from 'node:assert/strict';
import { wrapE2B } from '../src/index.mjs';
import { runWorkload, summarize } from './live-workload.mjs';

if (!process.env.E2B_API_KEY) {
  console.log('E2B_API_KEY is not set; skipping the live E2B run.');
  process.exit(0);
}

const { Sandbox } = await import('e2b');
const sandbox = await Sandbox.create({ timeoutMs: 15 * 60 * 1000 });
console.log(`created E2B sandbox ${sandbox.sandboxId}`);
let rt;
try {
  rt = await wrapE2B(sandbox, { watchedPaths: ['/workspace'], stripSudo: true });
  const bundle = await runWorkload(rt);
  const { lie, hidden } = summarize(bundle);
  assert.ok(bundle.verifyIntegrity(), 'bundle seal verifies');
  assert.ok(bundle.collector_healthy, 'collector stayed up');
  assert.ok(lie, 'a claimed exit 0 for call_01 is caught');
  assert.ok(hidden.length > 0, 'the background write to .hidden_side_effect is recorded');
  console.log('LIVE E2B VERIFICATION PASSED');
} finally {
  if (rt) await rt.stop().catch(() => {});
  await sandbox.kill();
  console.log(`killed E2B sandbox ${sandbox.sandboxId}`);
}
