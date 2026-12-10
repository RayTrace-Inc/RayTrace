import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactValue } from '../proxy/redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// Dummy passwords built from parts, like the other redaction tests.
const PASSWORD = 'Tr0ub4dor3' + 'x';
const OTHER = 'S3cr3tP4ss' + 'w0rd';

// A tool call that authenticates with a password typed on the command line.
// Both the stored trace (canonical redactor) and the report text must hide it.
const LEAKS = [
  ['curl -u user:password', `curl -u deploy:${PASSWORD} https://api.internal/releases.json`, 'curl -u deploy:[REDACTED:authorization] https://api.internal/releases.json'],
  ['curl --user user:password', `curl --user deploy:${PASSWORD} https://api.internal/x`, 'curl --user deploy:[REDACTED:authorization] https://api.internal/x'],
  ['curl --user= with a quoted pair', `curl --user="deploy:${PASSWORD}" https://api.internal/x`, 'curl --user="deploy:[REDACTED:authorization]" https://api.internal/x'],
  ['curl --proxy-user', `curl --proxy-user me:${OTHER} https://example.com`, 'curl --proxy-user me:[REDACTED:authorization] https://example.com'],
  ['password inside a URL', `git push https://u:${PASSWORD}@github.com/acme/app.git`, 'https://u:[REDACTED:url_credentials]@github.com/acme/app.git'],
  ['database URL', `psql postgres://admin:${OTHER}@db.internal:5432/prod`, 'postgres://admin:[REDACTED:url_credentials]@db.internal:5432/prod'],
];

for (const [name, command, readable] of LEAKS) {
  test(`masks a password in: ${name}`, () => {
    const canonical = redact(command);
    assert.ok(!canonical.text.includes(PASSWORD), 'canonical leaked: ' + canonical.text);
    assert.ok(!canonical.text.includes(OTHER), 'canonical leaked: ' + canonical.text);
    assert.ok(canonical.text.includes(readable), `expected "${readable}" in: ${canonical.text}`);
    assert.equal(canonical.count, 1, 'counted once');

    const report = redactSecrets(command);
    assert.ok(!report.text.includes(PASSWORD), 'report leaked: ' + report.text);
    assert.ok(!report.text.includes(OTHER), 'report leaked: ' + report.text);
  });
}

// Left readable on purpose: no password is written on the command line here.
const KEEPS = [
  ['a user without a password (curl asks for one)', `curl -u deploy https://api.internal/x`, 'https://api.internal/x'],
  ['a password read from the environment', `curl -u "$USER:$PASS" https://api.internal/x`, '"$USER:$PASS"'],
  ['a port after the colon', `curl -u admin: https://example.com`, 'admin: https://example.com'],
  ['an ordinary URL with no credentials', `curl https://github.com/acme/app`, 'https://github.com/acme/app'],
  ['a user name without a password in a URL', `git clone https://oauth2@github.com/acme/app.git`, 'https://oauth2@github.com/acme/app.git'],
  // `-u` on anything but curl/wget names a user and a group, not a password.
  ['docker run -u with a uid:gid pair', `docker run -u 1000:1000 node:22 npm test`, 'docker run -u 1000:1000 node:22 npm test'],
  ['docker exec -u with user:group', `docker exec -u root:root app sh -c 'make'`, 'docker exec -u root:root app sh -c \'make\'' ],
  ['podman run --user with a uid:gid pair', `podman run --user 1000:1000 img`, 'podman run --user 1000:1000 img'],
];

for (const [name, command, readable] of KEEPS) {
  test(`keeps readable: ${name}`, () => {
    const { text, count } = redact(command);
    assert.equal(text, command, 'changed: ' + text);
    assert.ok(text.includes(readable), 'lost: ' + readable);
    assert.equal(count, 0, 'counted a secret');
  });
}

// Chat Completions and Responses tool calls (Codex, OpenCode, Aider) carry the
// command inside a JSON string, so the whole string is redacted at once and the
// program name follows a quote rather than a space.
test('a tool call whose arguments are a JSON string is masked too', () => {
  const args = JSON.stringify({ command: `curl -u deploy:${PASSWORD} https://api.internal/x` });
  const { value, count } = redactValue({ type: 'function_call', name: 'exec_command', arguments: args });
  assert.ok(!value.arguments.includes(PASSWORD), 'leaked: ' + value.arguments);
  assert.equal(JSON.parse(value.arguments).command, 'curl -u deploy:[REDACTED:authorization] https://api.internal/x');
  assert.equal(count, 1, 'counted once');
  // The docker cases stay readable inside a JSON string as well.
  for (const command of ['docker run -u 1000:1000 node:22', 'docker exec -u root:root app sh']) {
    const arg = JSON.stringify({ command });
    assert.equal(redactValue({ type: 'function_call', arguments: arg }).value.arguments, arg, command);
  }
});
