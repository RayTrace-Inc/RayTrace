import test from 'node:test';
import assert from 'node:assert/strict';
import { browserCommand, openExternalUrl, openTerminal, shellQuote, terminalCandidates, winQuote } from '../src/terminal.mjs';

test('shellQuote: leaves safe tokens unquoted', () => {
  for (const token of ['raytrace', './bin/raytrace.mjs', 'http://127.0.0.1:8797']) {
    assert.equal(shellQuote(token), token);
  }
});

test('shellQuote: quotes a value with spaces', () => {
  assert.equal(shellQuote('raytrace connect my-box'), "'raytrace connect my-box'");
});

test('shellQuote: escapes a single quote', () => {
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test('shellQuote: quotes the empty string', () => {
  assert.equal(shellQuote(''), "''");
});

test('winQuote: quotes spaces, metacharacters, empty strings, and trailing backslashes cleanly', () => {
  assert.equal(winQuote('connect'), 'connect');
  assert.equal(winQuote('C:\\nodejs\\node.exe'), 'C:\\nodejs\\node.exe');
  assert.equal(winQuote('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(winQuote('C:\\Users\\A&B\\raytrace.mjs'), '"C:\\Users\\A&B\\raytrace.mjs"');
  assert.equal(winQuote('C:\\Program Files\\dir\\'), '"C:\\Program Files\\dir\\\\"');
  assert.equal(winQuote(''), '""');
});

test('terminalCandidates on win32 passes args cleanly to wt and verbatim to cmd start', () => {
  const args = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\My User\\raytrace\\bin\\raytrace.mjs', 'connect', 'my-box', '--claude'];
  const withWt = terminalCandidates(args, {
    title: 'RayTrace "my-box"\n',
    env: {},
    platform: 'win32',
    hasProgram: () => false,
    hasWt: () => true,
  });
  assert.equal(withWt.length, 2);
  assert.deepEqual(withWt[0], [
    'a new Windows Terminal tab',
    'wt',
    ['new-tab', '--title', 'RayTrace my-box', '--', ...args],
    {},
  ]);
  assert.deepEqual(withWt[1], [
    'a new Command Prompt window',
    'cmd',
    ['/d', '/c', 'start "RayTrace my-box" "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\My User\\raytrace\\bin\\raytrace.mjs" connect my-box --claude'],
    { windowsVerbatimArguments: true },
  ]);

  const semi = terminalCandidates(['C:\\dir;1\\node.exe', 'script.mjs'], {
    title: 'RayTrace box',
    env: {},
    platform: 'win32',
    hasProgram: () => false,
    hasWt: () => true,
  });
  assert.equal(semi[0][2][4], 'C:\\dir\\;1\\node.exe');

  const cmdOnly = terminalCandidates(args, {
    title: 'RayTrace box',
    env: {},
    platform: 'win32',
    hasProgram: () => false,
    hasWt: () => false,
  });
  assert.equal(cmdOnly.length, 1);
  assert.equal(cmdOnly[0][1], 'cmd');
  assert.equal(cmdOnly[0][3].windowsVerbatimArguments, true);
  assert.doesNotMatch(cmdOnly[0][2][2], /\\"/);
});

test('browserCommand and openExternalUrl avoid cmd.exe on win32 and reject non-http(s) URLs', () => {
  const oauthUrl = 'https://auth.raytracer.si/device?user_code=ABCD-EFGH&token=x&cmd=calc.exe';
  assert.deepEqual(browserCommand(oauthUrl, 'win32'), [
    'rundll32',
    ['url.dll,FileProtocolHandler', oauthUrl],
  ]);
  assert.deepEqual(browserCommand(oauthUrl, 'darwin'), ['open', [oauthUrl]]);
  assert.deepEqual(browserCommand(oauthUrl, 'linux'), ['xdg-open', [oauthUrl]]);

  for (const unsafe of ['file:///etc/passwd', 'javascript:alert(1)', 'ms-msdt:id', 'not a url', '']) {
    assert.equal(browserCommand(unsafe, 'win32'), null, unsafe);
  }

  const calls = [];
  const messages = [];
  const ok = openExternalUrl(oauthUrl, {
    platform: 'win32',
    say: (line) => messages.push(line),
    spawnImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'rundll32');
  assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', oauthUrl]);
  assert.deepEqual(messages, []);

  assert.equal(openExternalUrl('file:///etc/passwd', { platform: 'win32', say: (line) => messages.push(line) }), false);
  assert.equal(messages[0], 'Open file:///etc/passwd in your browser.');
});

test('openTerminal launches Linux GUI terminals detached without blocking on spawnSync', () => {
  const candidates = terminalCandidates(['raytrace', 'connect', 'box'], {
    env: { DISPLAY: ':0' },
    platform: 'linux',
    hasProgram: (program) => program === 'kitty',
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0][1], 'kitty');
  assert.equal(candidates[0][3]?.detached, true);

  let syncCalled = 0;
  let detachedSpawn = null;
  let unreffed = false;
  let errorHandlerRegistered = false;
  const result = openTerminal(['raytrace', 'connect', 'box'], {
    env: { DISPLAY: ':0' },
    platform: 'linux',
    hasProgram: (program) => program === 'kitty',
    spawnSyncImpl: () => {
      syncCalled += 1;
      return { status: 0, stderr: '' };
    },
    spawnImpl: (program, args, opts) => {
      detachedSpawn = { program, args, opts };
      return {
        on(event) { if (event === 'error') errorHandlerRegistered = true; },
        unref() { unreffed = true; },
      };
    },
  });

  assert.equal(result.opened, true);
  assert.equal(result.how, 'a new kitty window');
  assert.equal(syncCalled, 0);
  assert.equal(detachedSpawn?.program, 'kitty');
  assert.equal(detachedSpawn?.opts?.detached, true);
  assert.equal(detachedSpawn?.opts?.stdio, 'ignore');
  assert.equal(unreffed, true);
  assert.equal(errorHandlerRegistered, true);

  const tried = [];
  const fallback = openTerminal(['raytrace', 'connect', 'box'], {
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    platform: 'linux',
    hasProgram: (program) => program === 'gnome-terminal' || program === 'xterm',
    spawnImpl: (program) => {
      tried.push(program);
      if (program === 'gnome-terminal') throw new Error('spawn ENOENT');
      return { on() {}, unref() {} };
    },
  });
  assert.deepEqual(tried, ['gnome-terminal', 'xterm']);
  assert.equal(fallback.opened, true);
  assert.equal(fallback.how, 'a new xterm window');
});
