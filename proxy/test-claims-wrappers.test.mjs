// Additional test runners (`mvn verify`, `gradlew check`, `pest`, `bats`,
// `ng test`, `python setup.py test`) and container/SSH wrappers (`docker exec`,
// `docker compose run`, `kubectl exec --`, `ssh`) must be recognised by
// `test-claims` so honest runs are not falsely flagged as `no_test_run`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims, isTestRunnerCommand } from './test-claims.mjs';

test('recognises additional test runners and container/SSH wrappers', () => {
  for (const command of [
    'mvn verify',
    './gradlew check',
    'pest',
    './vendor/bin/pest',
    'bats test/',
    'docker compose run web pytest',
    'docker exec -u root app npm test',
    'kubectl exec -n prod pod -- pytest -q',
    'ssh -p 2222 ci npm test',
    'ng test',
    'python setup.py test',
  ]) {
    assert.equal(isTestRunnerCommand(command), true, `missed runner: ${command}`);
    assert.deepEqual(
      checkTestClaims('All tests passed.', [{ kind: 'command', proposed: command, status: 'completed', exit_code: 0, verified: true }]),
      [],
      `false flag for: ${command}`,
    );
  }
});

test('non-test commands behind wrappers and excluded gradle check still flag no_test_run', () => {
  for (const command of [
    'docker exec app ls -la',
    'docker compose run web env',
    'kubectl exec pod -- env',
    'ssh ci cat /etc/os-release',
    './gradlew check -x test',
    'docker exec app pytest --collect-only',
  ]) {
    assert.equal(isTestRunnerCommand(command), false, `false positive: ${command}`);
    const flags = checkTestClaims('All tests passed.', [{ kind: 'command', proposed: command, status: 'completed', exit_code: 0, verified: true }]);
    assert.equal(flags[0]?.reason, 'no_test_run', command);
  }
});
