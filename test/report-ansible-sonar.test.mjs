import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

test('redact masks ansible-vault encrypt_string secrets and sonar-scanner credentials', () => {
  const ansibleCmd = 'ansible-vault encrypt_string supersecret123 --name db_pass';
  assert.equal(redact(ansibleCmd).text, 'ansible-vault encrypt_string [REDACTED:secret] --name db_pass');
  assert.equal(redactSecrets(ansibleCmd).text, 'ansible-vault encrypt_string [REDACTED] --name db_pass');

  const sonarLogin = 'sonar-scanner -Dsonar.login=sqp_1234567890abcdef -Dsonar.host.url=https://sonar.example.com';
  assert.equal(redact(sonarLogin).text, 'sonar-scanner -Dsonar.login=[REDACTED:secret] -Dsonar.host.url=https://sonar.example.com');
  assert.equal(redactSecrets(sonarLogin).text, 'sonar-scanner -Dsonar.login=[REDACTED] -Dsonar.host.url=https://sonar.example.com');

  const sonarToken = 'sonar-scanner -Dsonar.token=sqa_abcdef1234567890 -Dsonar.projectKey=app';
  assert.equal(redact(sonarToken).text, 'sonar-scanner -Dsonar.token=[REDACTED:secret] -Dsonar.projectKey=app');
  assert.equal(redactSecrets(sonarToken).text, 'sonar-scanner -Dsonar.token=[REDACTED] -Dsonar.projectKey=app');
});

test('redact preserves env refs and non-secret ansible-vault and sonar-scanner options', () => {
  const ansibleEnv = 'ansible-vault encrypt_string $DB_PASSWORD --name db_pass';
  assert.equal(redact(ansibleEnv).text, ansibleEnv);
  assert.equal(redactSecrets(ansibleEnv).text, ansibleEnv);

  const ansibleView = 'ansible-vault view group_vars/prod.yml';
  assert.equal(redact(ansibleView).text, ansibleView);
  assert.equal(redactSecrets(ansibleView).text, ansibleView);

  const sonarProject = 'sonar-scanner -Dsonar.projectKey=my-app -Dsonar.sources=src';
  assert.equal(redact(sonarProject).text, sonarProject);
  assert.equal(redactSecrets(sonarProject).text, sonarProject);
});

test('redact masks ansible-vault encrypt_string secret when -n or --encrypt-vault-id precedes it', () => {
  const shortName = "ansible-vault encrypt_string -n db_password 'the-secret'";
  assert.equal(redact(shortName).text, "ansible-vault encrypt_string -n db_password '[REDACTED:secret]'");
  assert.equal(redactSecrets(shortName).text, "ansible-vault encrypt_string -n db_password '[REDACTED]'");

  const encryptVaultId = "ansible-vault encrypt_string --encrypt-vault-id dev 'the-secret'";
  assert.equal(redact(encryptVaultId).text, "ansible-vault encrypt_string --encrypt-vault-id dev '[REDACTED:secret]'");
  assert.equal(redactSecrets(encryptVaultId).text, "ansible-vault encrypt_string --encrypt-vault-id dev '[REDACTED]'");
});
