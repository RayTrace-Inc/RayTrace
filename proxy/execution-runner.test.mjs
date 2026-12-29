import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { executionChildEnv, terminateProcessTree } from './execution-runner.mjs';

test('executionChildEnv preserves Windows runtime vars without leaking secrets', () => {
  const source = {
    PATH: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    APPDATA: 'C:\\Users\\test\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\test',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Temp',
    OPENROUTER_API_KEY: 'sk-should-not-leak',
  };

  const winEnv = executionChildEnv('C:\\home', source, 'win32');
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(winEnv.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winEnv.APPDATA, 'C:\\Users\\test\\AppData\\Roaming');
  assert.equal(winEnv.LOCALAPPDATA, 'C:\\Users\\test\\AppData\\Local');
  assert.equal(winEnv.USERPROFILE, 'C:\\Users\\test');
  assert.equal(winEnv.TEMP, 'C:\\Temp');
  assert.equal(winEnv.TMP, 'C:\\Temp');
  assert.equal(winEnv.OPENROUTER_API_KEY, undefined);

  const linuxEnv = executionChildEnv('/tmp/home', source, 'linux');
  assert.deepEqual(linuxEnv, {
    PATH: 'C:\\Windows\\System32',
    HOME: '/tmp/home',
    CODEX_HOME: '/tmp/home',
    TMPDIR: '/tmp/home',
  });
});

test('terminateProcessTree uses negative PID on POSIX and taskkill with fallback on win32', () => {
  const killed = [];
  terminateProcessTree({ pid: 1234 }, 'SIGTERM', {
    platform: 'linux',
    kill: (pid, signal) => killed.push([pid, signal]),
  });
  assert.deepEqual(killed, [[-1234, 'SIGTERM']]);

  const taskkillCalls = [];
  let fallbackCalled = false;
  terminateProcessTree({ pid: 5678, kill: () => { fallbackCalled = true; } }, 'SIGTERM', {
    platform: 'win32',
    runTaskkill: (pid, onError) => {
      taskkillCalls.push(pid);
      onError(new Error('taskkill unavailable'));
    },
  });
  assert.deepEqual(taskkillCalls, [5678]);
  assert.equal(fallbackCalled, true);
});

test('terminateProcessTree actually terminates a live child process on this platform', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  terminateProcessTree(child, 'SIGTERM');
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('child was not terminated in time')), 5000);
    timer.unref();
  });
  await Promise.race([exited, timeout]);
  assert.notEqual(child.exitCode === null && child.signalCode === null, true);
});
