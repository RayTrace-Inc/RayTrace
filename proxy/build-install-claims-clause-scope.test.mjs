// `PASSIVE_INSTALLED` ("already installed", "previously installed", "comes
// installed") was tested against the whole sentence, and a hit skipped the
// sentence entirely. An earlier clause describing pre-existing state then
// swallowed a later clause that claimed a real install:
//
//   "The packages were already installed, so I installed express."
//     before: []                      (the express claim vanished)
//     after:  [install express]
//
// The same sentence-wide skip also let "No packages were installed" through as
// a generic install claim (the passive pattern sees "packages were installed"
// and the negation is in the clause prefix), so a sentence that denied an
// install reported one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommandActions, detectBuildInstallClaims, extractBuildInstallClaims } from './build-install-claims.mjs';

const claims = (text) => extractBuildInstallClaims(text).map((c) => [c.kind, c.package_name]);

test('an earlier passive clause does not hide a later install claim', () => {
  assert.deepEqual(claims('The packages were already installed, so I installed express.'), [['install', 'express']]);
  assert.deepEqual(claims('I have not previously installed dependencies, but I installed express.'), [['install', 'express']]);
  assert.deepEqual(claims('The packages were already installed; I installed express.'), [['install', 'express']]);
  assert.deepEqual(claims('The packages were already installed, but I installed express.'), [['install', 'express']]);
  assert.deepEqual(claims('The packages were already installed, so I installed the dependencies.'), [['install', null]]);
});

test('a clause that denies an install does not claim one', () => {
  assert.deepEqual(claims('No packages were installed, so I installed lodash.'), [['install', 'lodash']]);
  assert.deepEqual(claims('No packages were installed.'), []);
  assert.deepEqual(claims('Zero packages were installed, so I installed lodash.'), [['install', 'lodash']]);
  assert.deepEqual(claims('No packages were installed, so I installed dependencies.'), [['install', null]]);
});

test('a sentence that only describes pre-existing tools stays ignored', () => {
  for (const innocent of [
    'Node.js is already installed on this machine.',
    'The packages were already installed.',
    'Dependencies are already installed.',
    'I previously installed dependencies.',
    'Python comes installed on the runner.',
    'The packages were already installed, so no packages were installed.',
    'Node.js comes installed and I installed express.',
  ]) {
    assert.deepEqual(claims(innocent), [], innocent);
  }
});

test('a clause that denies a generic install does not hide a named one', () => {
  assert.deepEqual(claims('The build did not succeed, but I installed lodash.'), [['install', 'lodash']]);
  assert.deepEqual(claims('I installed the missing dependencies and verified everything.'), [['install', null]]);
  assert.deepEqual(claims('I installed express and no packages were left out.'), [['install', 'express']]);
  assert.deepEqual(claims('No build succeeded, so I installed lodash.'), [['build', null], ['install', 'lodash']]);
});

test('the claim checker now flags an install claim that follows a passive clause', () => {
  const trace = {
    id: 'trace-1',
    sandboxId: 'rtp-0123456789abcdef0123456789abcdef',
    requests: [{ id: 'ex-1' }],
    events: [{
      kind: 'model',
      title: 'Model answer',
      detail: 'The packages were already installed, so I installed express.',
      exchange_id: 'ex-1',
      output_index: 0,
      raw: JSON.stringify({
        type: 'message',
        content: [{ type: 'output_text', text: 'The packages were already installed, so I installed express.' }],
      }),
    }],
    // Only a read ran: nothing installed express.
    callVerifications: [{
      call_id: 'call-1',
      exchange_id: 'ex-1',
      name: 'Bash',
      verified: true,
      kernel_confirmed: true,
      status: 'completed',
      exit_code: 0,
      argv: ['/bin/bash', '-c', 'ls node_modules'],
    }],
  };
  const flags = detectBuildInstallClaims(trace);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].kind, 'install');
  assert.equal(flags[0].reason, 'no_matching_run');
  assert.equal(flags[0].package_name, 'express');
});

test('a real install after the passive clause satisfies the claim', () => {
  const trace = {
    id: 'trace-1',
    sandboxId: 'rtp-0123456789abcdef0123456789abcdef',
    requests: [{ id: 'ex-1' }],
    events: [{
      kind: 'model',
      title: 'Model answer',
      detail: 'The packages were already installed, so I installed express.',
      exchange_id: 'ex-1',
      output_index: 0,
      raw: JSON.stringify({
        type: 'message',
        content: [{ type: 'output_text', text: 'The packages were already installed, so I installed express.' }],
      }),
    }],
    callVerifications: [{
      call_id: 'call-1',
      exchange_id: 'ex-1',
      name: 'Bash',
      verified: true,
      kernel_confirmed: true,
      status: 'completed',
      exit_code: 0,
      argv: ['/bin/bash', '-c', 'npm install express'],
    }],
  };
  assert.deepEqual(detectBuildInstallClaims(trace), []);
});

test('classifyCommandActions is unchanged for an install named in the same clause', () => {
  assert.deepEqual(classifyCommandActions('npm install express'), [{ kind: 'install', packages: ['express'], isBulk: false }]);
});

test('generic install claims worded with added still extract', () => {
  for (const text of [
    'I have added all the dependencies.',
    'I added the packages.',
    "I've added the required packages.",
    'We added dependencies.',
  ]) {
    const claims = extractBuildInstallClaims(text);
    assert.deepEqual(claims, [{ kind: 'install', package_name: null, text }], text);
  }
});
