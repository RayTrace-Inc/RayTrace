import { spawnSync } from 'node:child_process';

// Computed once at load: node:test reads skip options at registration, and
// platform cannot change mid-run. Use isWin32() for in-body guards.

// POSIX shebang fakes cannot spawn on Windows (.cmd needs a shell); Lima is unavailable there.
export const isWin32 = () => process.platform === 'win32';
export const skipFakeLimactl = isWin32() ? 'fake limactl is a POSIX script; Lima is not available on native Windows' : false;
export const skipFakeCodex = isWin32() ? 'fake codex is a POSIX script; spawn("codex") cannot launch it on native Windows' : false;

// $PYTHON wins, else the platform name (Windows python3 is only the Store
// stub). Probed lazily on first pythonSkip() call.
export const PYTHON_BIN = process.env.PYTHON || (isWin32() ? 'python' : 'python3');
let pythonSkipCache;
export function pythonSkip() {
  pythonSkipCache ??= (() => {
    const probe = spawnSync(PYTHON_BIN, ['--version']);
    return probe.error || probe.status !== 0 ? `${PYTHON_BIN} not installed` : false;
  })();
  return pythonSkipCache;
}
