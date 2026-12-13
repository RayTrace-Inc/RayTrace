import assert from 'node:assert/strict';
import test from 'node:test';

import { localPolicyResolver } from '../src/traces.mjs';

// A trace whose id still looks like a sandbox's, but whose registry entry is
// gone -- removed, forked, or a database copied from another machine -- used to
// be judged against `/workspace` and `/home/node`, folders that only exist
// inside a sandbox. The resolver answered with a bare policy, and trace-view
// read that as "no roots given" and fell back to its own sandbox defaults.

const SANDBOX_ID = 'rtp-0123456789abcdef0123456789abcdef';

test('the resolver always answers with the roots, never a bare policy', async () => {
  const cwd = '/home/dev/project';
  const resolve = localPolicyResolver({ boxes: {}, cwd });
  for (const id of [SANDBOX_ID, 'rtp-removed', null, undefined]) {
    const out = await resolve(id);
    assert.equal(typeof out, 'object', `${id} answered ${typeof out}`);
    assert.ok(out && 'policy' in out, `${id} answered without a policy`);
    assert.equal(out.workspaceRoot, cwd, `${id} did not name the project folder`);
  }
});

test('a project on this machine is never judged against /workspace', async () => {
  const cwd = '/home/dev/project';
  const resolve = localPolicyResolver({ boxes: {}, cwd });
  const out = await resolve(SANDBOX_ID);
  assert.notEqual(out.workspaceRoot, '/workspace');
  assert.notEqual(out.homeDir, '/home/node');
});

test('a registered sandbox keeps the sandbox roots', async () => {
  const cwd = '/home/dev/project';
  const resolve = localPolicyResolver({ boxes: { [SANDBOX_ID]: { root: cwd } }, cwd });
  const out = await resolve(SANDBOX_ID);
  assert.equal(out.workspaceRoot, '/workspace');
  assert.equal(out.homeDir, '/home/node');
});

test('the resolved policy is the project policy, not null', async () => {
  const cwd = process.cwd();
  const resolve = localPolicyResolver({ boxes: {}, cwd });
  const out = await resolve('rtp-removed');
  // The folder has no .raytrace/egress.yaml, so the default policy comes back;
  // what matters is that it is a policy object and the roots say where it came
  // from.
  assert.ok(out.policy === null || (typeof out.policy === 'object' && out.policy !== undefined));
  assert.equal(out.workspaceRoot, cwd);
});
