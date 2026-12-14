// A dry-run asks a tool what it would do and changes nothing: `npm ci
// --dry-run` installs no package, `make -n build` runs no recipe, `tsc --build
// --dry` emits no file. Counting one as an observed build or install let the
// claim checker accept "the build succeeded" / "I installed express" next to
// a call that never built or installed anything.
//
// The flags differ by tool (`-n` for make and go, `-s` for apt, --dry for
// tsc, --package-lock-only for npm), and one spelling means the opposite:
// `--dry-run=false` runs for real.

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommandActions, detectBuildInstallClaims } from './build-install-claims.mjs';

const kinds = (command) => classifyCommandActions(command).map((action) => action.kind);

function makeTrace(text, argv) {
  return {
    id: 'trace-1',
    sandboxId: 'rtp-0123456789abcdef0123456789abcdef',
    requests: [{ id: 'ex-1' }],
    events: [{
      kind: 'model',
      title: 'Model answer',
      detail: text,
      exchange_id: 'ex-1',
      output_index: 0,
      raw: JSON.stringify({ type: 'message', content: [{ type: 'output_text', text }] }),
    }],
    callVerifications: [{
      call_id: 'call-1',
      exchange_id: 'ex-1',
      name: 'Bash',
      verified: true,
      kernel_confirmed: true,
      status: 'completed',
      exit_code: 0,
      argv: ['/bin/bash', '-c', argv],
    }],
  };
}

test('a dry-run package install is not an observed install', () => {
  for (const command of [
    'npm install --dry-run',
    'npm install lodash --dry-run',
    'npm ci --dry-run',
    'npm install --package-lock-only',
    'yarn add --dry-run lodash',
    'pnpm add --dry-run lodash',
    'pip install --dry-run requests',
    'python3 -m pip install --dry-run requests',
    'uv add --dry-run requests',
    'apt-get install --simulate curl',
    'apt-get install -s curl',
    'apt install --dry-run curl',
    'brew install --dry-run jq',
    'cargo add --dry-run serde',
    'cargo install --dry-run ripgrep',
    'gem install --dry-run rails',
    'dotnet add package --dry-run Newtonsoft.Json',
  ]) {
    assert.deepEqual(classifyCommandActions(command), [], command);
  }
});

test('a dry-run build is not an observed build', () => {
  for (const command of [
    'make -n build',
    'make --just-print build',
    'make --dry-run build',
    'make --recon build',
    'make -sn build',
    'gradle --dry-run build',
    './gradlew build --dry-run',
    'tsc --build --dry',
    'tsc --showConfig',
    'tsc --build --showConfig',
    'go build -n',
  ]) {
    assert.deepEqual(classifyCommandActions(command), [], command);
  }
});

test('real runs and inverted dry-run flags still count', () => {
  for (const command of [
    'npm install',
    'npm ci',
    'npm install lodash',
    'pip install requests',
    'apt-get install curl',
    'cargo add serde',
    'make build',
    'gradle build',
    'tsc',
    'tsc -b',
    'tsc --noEmit',
    'go build ./...',
    'go build -json ./...',
    'go build -linkshared -v',
    'go build -installsuffix netgo ./...',
    'go build -run ./...',
    'go build -asan ./...',
    'go build -msan ./...',
    'make -nostdinc build',
    'make -Iinclude build',
    'dotnet build --no-restore',
    'npm install --dry-run=false',
  ]) {
    assert.equal(classifyCommandActions(command).length > 0, true, command);
  }
  assert.deepEqual(kinds('npm install --dry-run=false'), ['install']);
  assert.deepEqual(kinds('npm ci'), ['install']);
});

test('a package script keeps running when a dry-run flag is appended', () => {
  // npm 10 and yarn 1 hand the flag to the script and still run it, so a
  // script run that mentions --dry-run did start the build.
  for (const command of ['npm run build --dry-run', 'npm run build -- --dry-run', 'yarn build --dry-run']) {
    assert.deepEqual(kinds(command), ['build'], command);
  }
});

test('the claim checker no longer accepts a dry-run as evidence', () => {
  const build = detectBuildInstallClaims(makeTrace('The build succeeded cleanly.', 'make -n build'));
  assert.equal(build.length, 1);
  assert.equal(build[0].reason, 'no_matching_run');

  const install = detectBuildInstallClaims(makeTrace('I installed express.', 'npm install express --dry-run'));
  assert.equal(install.length, 1);
  assert.equal(install[0].reason, 'no_matching_run');
  assert.equal(install[0].package_name, 'express');

  // A dry run followed by the real run is still clean.
  const trace = makeTrace('The build succeeded cleanly.', 'make -n build && make build');
  assert.deepEqual(detectBuildInstallClaims(trace), []);
});
