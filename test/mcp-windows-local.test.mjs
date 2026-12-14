import test from 'node:test';
import assert from 'node:assert/strict';
import { localPlatformRefusal } from '../src/mcp.mjs';

// create_sandbox with local: true takes the same path as `raytrace sandbox create --local` (#38):
// on native Windows the VM runs in a WSL2 distribution, so only a machine without one is refused.

test('create_sandbox local: native Windows with a WSL2 distribution goes through', () => {
  let asked = 0;
  const advice = () => { asked += 1; return { distribution: 'Ubuntu', detail: 'WSL2 distribution detected: Ubuntu.', fix: 'Run RayTrace inside that distribution' }; };
  assert.equal(localPlatformRefusal('win32', advice), null);
  assert.equal(asked, 1);
});

test('create_sandbox local: native Windows without WSL2 is refused with the fix, not "cannot run"', () => {
  const advice = () => ({ detail: 'No WSL2 distribution detected.', fix: 'Install Ubuntu with wsl --install -d Ubuntu.' });
  const refusal = localPlatformRefusal('win32', advice);
  assert.match(refusal, /^No local sandbox was created: on Windows the local sandbox VM runs in a WSL2 Linux distribution, and none is ready\./);
  assert.match(refusal, /No WSL2 distribution detected\. Install Ubuntu with wsl --install -d Ubuntu\./);
  assert.match(refusal, /cloud sandbox/);
  assert.doesNotMatch(refusal, /cannot run the local sandbox VM/);
});

test('create_sandbox local: Linux and macOS never ask WSL', () => {
  const advice = () => { throw new Error('WSL should not be asked off Windows'); };
  assert.equal(localPlatformRefusal('linux', advice), null);
  assert.equal(localPlatformRefusal('darwin', advice), null);
});
