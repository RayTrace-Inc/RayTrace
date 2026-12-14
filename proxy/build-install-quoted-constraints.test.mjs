import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommandActions, detectBuildInstallClaims } from './build-install-claims.mjs';

test('classifyCommandActions preserves quoted > and < version specifiers instead of stripping them as redirects', () => {
  const pipGt = classifyCommandActions('pip install "fastapi>=0.100" "uvicorn>=0.20"');
  assert.deepEqual(pipGt, [{ kind: 'install', packages: ['fastapi', 'uvicorn'], isBulk: false }]);

  const pipLt = classifyCommandActions("pip install 'django<5.0' pytest");
  assert.deepEqual(pipLt, [{ kind: 'install', packages: ['django', 'pytest'], isBulk: false }]);
});

test('detectBuildInstallClaims does not flag package_not_installed when install used quoted version constraints', () => {
  const flags = detectBuildInstallClaims('I installed fastapi and uvicorn.', {
    calls: [{
      call_id: 'c-pip-1',
      command: 'pip install "fastapi>=0.100" "uvicorn>=0.20"',
      status: 'completed',
      exit_code: 0,
    }],
  });
  assert.deepEqual(flags, []);
});
