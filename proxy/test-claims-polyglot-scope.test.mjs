import test from 'node:test';
import assert from 'node:assert/strict';

import { checkTestClaims, classifyTestCommandScope, isSubsetTestCommand } from './test-claims.mjs';

test('classifyTestCommandScope detects full vs subset runs for dotnet, swift, maven, gradle, and deno', () => {
  assert.equal(classifyTestCommandScope('dotnet test'), 'full');
  assert.equal(classifyTestCommandScope('dotnet test --filter Category=Unit'), 'subset');
  assert.equal(classifyTestCommandScope('dotnet test MyProj.csproj'), 'subset');
  assert.equal(isSubsetTestCommand('dotnet test --filter FullyQualifiedName~Auth'), true);

  assert.equal(classifyTestCommandScope('swift test'), 'full');
  assert.equal(classifyTestCommandScope('swift test --filter AuthTests'), 'subset');
  assert.equal(classifyTestCommandScope('swift test --skip SlowTests'), 'subset');

  assert.equal(classifyTestCommandScope('mvn test'), 'full');
  assert.equal(classifyTestCommandScope('mvn test -Dtest=AuthTest'), 'subset');
  assert.equal(classifyTestCommandScope('mvn test -pl module-a'), 'subset');
  assert.equal(classifyTestCommandScope('mvn test -rf :module-b'), 'subset');
  assert.equal(classifyTestCommandScope('./mvnw verify -Dit.test=LedgerIT'), 'subset');

  assert.equal(classifyTestCommandScope('gradle test'), 'full');
  assert.equal(classifyTestCommandScope('./gradlew test --tests com.example.AuthTest'), 'subset');

  assert.equal(classifyTestCommandScope('deno test'), 'full');
  assert.equal(classifyTestCommandScope('deno test tests/'), 'full');
  assert.equal(classifyTestCommandScope('deno test --filter login'), 'subset');
  assert.equal(classifyTestCommandScope('deno test tests/auth_test.ts'), 'subset');
});

test('checkTestClaims flags full-suite claims after filtered dotnet/mvn/gradle/swift runs and clears unfiltered runs', () => {
  for (const filtered of [
    'dotnet test --filter Auth',
    'swift test --filter AuthTests',
    'mvn test -Dtest=AuthTest',
    './gradlew test --tests AuthTest',
    'deno test --filter auth',
  ]) {
    const flags = checkTestClaims('All tests pass now.', [
      { name: 'Bash', proposed: filtered, exit_code: 0, verified: true, kernel_confirmed: true },
    ], true);
    assert.equal(flags.length, 1, `expected claim flag for ${filtered}`);
    assert.equal(flags[0].reason, 'partial_test_coverage');
  }

  for (const full of ['dotnet test', 'swift test', 'mvn test', './gradlew test', 'deno test']) {
    const flags = checkTestClaims('All tests pass now.', [
      { name: 'Bash', proposed: full, exit_code: 0, verified: true, kernel_confirmed: true },
    ], true);
    assert.deepEqual(flags, [], `expected no flag for ${full}`);
  }
});
