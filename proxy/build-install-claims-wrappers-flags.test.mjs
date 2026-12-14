import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommandActions, detectBuildInstallClaims } from './build-install-claims.mjs';

test('recognises inline shell scripts under npx/exec/dlx and subcommands after leading tool flags', () => {
  assert.deepEqual(classifyCommandActions('npx bash -c "npm run build"'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('pnpm exec sh -c "npm install express"'), [{ kind: 'install', packages: ['express'], isBulk: false }]);
  assert.deepEqual(classifyCommandActions('npm exec -- sh -c "tsc"'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('npx env NODE_ENV=production sh -c "vite build"'), [{ kind: 'build' }]);

  assert.deepEqual(classifyCommandActions('pip -q install express'), [{ kind: 'install', packages: ['express'], isBulk: false }]);
  assert.deepEqual(classifyCommandActions('pip --no-cache-dir install requests'), [{ kind: 'install', packages: ['requests'], isBulk: false }]);
  assert.deepEqual(classifyCommandActions('python3 -m pip -q install flask'), [{ kind: 'install', packages: ['flask'], isBulk: false }]);
  assert.deepEqual(classifyCommandActions('uv --quiet add pydantic'), [{ kind: 'install', packages: ['pydantic'], isBulk: false }]);
  assert.deepEqual(classifyCommandActions('poetry --no-interaction install'), [{ kind: 'install', packages: [], isBulk: true }]);
  assert.deepEqual(classifyCommandActions('cargo --manifest-path app/Cargo.toml build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('go -C app build'), [{ kind: 'build' }]);
  assert.deepEqual(classifyCommandActions('apk --no-cache add curl'), [{ kind: 'install', packages: ['curl'], isBulk: false }]);

  // Dry-runs wrapped in shell/exec runners still do not count as observed builds/installs.
  assert.deepEqual(classifyCommandActions('npx bash -c "npm ci --dry-run"'), []);

  const flags = detectBuildInstallClaims({
    requests: [{ id: 'r1' }],
    callVerifications: [
      { exchange_id: 'r1', call_id: 'c1', argv: ['npx', 'bash', '-c', 'cargo --locked build'], verified: true, kernel_confirmed: true, exit_code: 0 },
      { exchange_id: 'r1', call_id: 'c2', argv: ['pip', '-q', 'install', 'express'], verified: true, kernel_confirmed: true, exit_code: 0 },
    ],
    answer: 'I installed express and the build succeeded.',
  });
  assert.deepEqual(flags, []);
});
