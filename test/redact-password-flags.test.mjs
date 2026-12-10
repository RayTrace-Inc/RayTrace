import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../proxy/redact.mjs';

// Dummy passwords built from parts, like the other redaction tests.
const PW = 'S3cretPass' + '123';

// `-p` is a password flag only in these programs. The stored trace is what
// `raytrace export` and the dashboard read, so a leak here is a stored leak.
const LEAKS = [
  ['docker login', `docker login -u me -p ${PW}`, `docker login -u me -p [REDACTED:secret]`],
  ['docker login glued', `docker login -p${PW}`, `docker login -p[REDACTED:secret]`],
  ['podman login', `podman login -p ${PW}`, `podman login -p [REDACTED:secret]`],
  ['mysql glued', `mysql -u root -p${PW}`, `mysql -u root -p[REDACTED:secret]`],
  ['mysqldump glued', `mysqldump -u admin -p${PW} db > x.sql`, `mysqldump -u admin -p[REDACTED:secret] db > x.sql`],
  ['mariadb glued', `mariadb -u root -p${PW}`, `mariadb -u root -p[REDACTED:secret]`],
  ['sshpass glued', `sshpass -p${PW} ssh host`, `sshpass -p[REDACTED:secret] ssh host`],
  ['sqlcmd -P', `sqlcmd -U sa -P ${PW}`, `sqlcmd -U sa -P [REDACTED:secret]`],
];

for (const [name, command, readable] of LEAKS) {
  test(`masks the password in: ${name}`, () => {
    const { text, count } = redact(command);
    assert.ok(!text.includes(PW), 'leaked: ' + text);
    assert.equal(text, readable);
    assert.equal(count, 1, 'counted once');
  });
}

// `-p` means parents, patch or a published port in every other program, and
// the recorder must not lose that.
const KEEPS = [
  'mkdir -p src/components',
  'mkdir -p node_modules/foo',
  'git add -p src/index.ts',
  'git commit -p -m "wip"',
  'pg_dump -p 5432 db',
  'docker run -p 8080:80 img',
  'npm i -p -D pkg',
];

for (const command of KEEPS) {
  test(`keeps readable: ${command}`, () => {
    const { text, count } = redact(command);
    assert.equal(text, command, 'changed: ' + text);
    assert.equal(count, 0, 'counted a secret');
  });
}

test('a variable after a password flag is a reference, not a password', () => {
  for (const command of ['sshpass -p $PW ssh host', 'mysql -u root -p"$PW"']) {
    assert.equal(redact(command).count, 0, command);
  }
});
