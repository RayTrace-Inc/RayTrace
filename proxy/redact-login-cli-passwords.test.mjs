import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';

const PW = 'Xk9vQ2mLp7Rt4wZs';

// Passwords that login and admin CLIs take behind their own flag or as an
// operand. Each was stored in full before this change.
const LEAKS = [
  ['cf login -p', `cf login -a api.example.com -u bob -p ${PW}`],
  ['cf auth NAME PASSWORD', `cf auth bob ${PW}`],
  ['oc login -p', `oc login https://api.example.com:6443 -u bob -p ${PW}`],
  ['ssh-keygen -N', `ssh-keygen -t ed25519 -N ${PW} -f deploy_key`],
  ['ssh-keygen -p -P old -N new', `ssh-keygen -p -P ${PW} -N new${PW} -f deploy_key`],
  ['ldapsearch -w', `ldapsearch -x -H ldap://dc -D cn=admin,dc=example -w ${PW} -b dc=example`],
  ['ldapmodify -w', `ldapmodify -D cn=admin -w ${PW} -f change.ldif`],
  ['ldappasswd -w -a -s', `ldappasswd -D cn=admin -w ${PW} -a old${PW} -s new${PW} uid=bob`],
  ['xfreerdp /p:', `xfreerdp /u:bob /p:${PW} /v:host.example`],
  ['wlfreerdp /gp: (gateway)', `wlfreerdp /v:host /u:bob /gp:${PW}`],
  ['net use with a drive', `net use Z: \\\\srv\\share ${PW} /user:bob`],
  ['net use without a drive', `net use \\\\srv\\share ${PW} /persistent:no`],
  ['net user NAME PASSWORD /add', `net user deploy ${PW} /add`],
  ['net user, repeated word', `net user bob bob${PW}`],
  ['psexec -p', `psexec \\\\host -u bob -p ${PW} cmd`],
  ['mongosh -p', `mongosh "mongodb://h:27017/db" -u bob -p ${PW}`],
  ['mosquitto_pub -P', `mosquitto_pub -h broker -u bob -P ${PW} -t t -m on`],
  ['ncftp -p', `ncftp -u bob -p ${PW} ftp.example`],
  ['plink -pw', `plink -ssh -pw ${PW} bob@host`],
  ['pscp -pw', `pscp -pw ${PW} build.zip bob@host:/srv`],
  ['lftp -u NAME,PASSWORD', `lftp -u bob,${PW} sftp://host`],
  ['rabbitmqctl add_user', `rabbitmqctl add_user app ${PW}`],
  ['rabbitmqctl -n change_password', `rabbitmqctl -n rabbit@h change_password app ${PW}`],
  ['sqlplus NAME/PASSWORD@db', `sqlplus scott/${PW}@//db:1521/ORCL @migrate.sql`],
  ['rman target NAME/PASSWORD@db', `rman target sys/${PW}@orcl`],
  ['rman target / catalog NAME/PASSWORD@db', `rman target / catalog rco/${PW}@rcat`],
  ['rman target=NAME/PASSWORD@db', `rman TARGET=sys/${PW}@orcl cmdfile=backup.rman`],
  ['rman auxiliary NAME/PASSWORD@db', `rman target / auxiliary sys/${PW}@dup`],
  ['expdp NAME/PASSWORD', `expdp system/${PW} schemas=app`],
  ['mc alias set', `mc alias set minio https://minio.example AKIAEXAMPLE ${PW}`],
  ['mc config host add', `mc config host add minio https://minio.example AKIAEXAMPLE ${PW}`],
  ['nmcli password', `nmcli dev wifi connect office password ${PW}`],
  ['nmcli wifi-sec.psk', `nmcli con modify office wifi-sec.psk ${PW}`],
  ['wpa_passphrase', `wpa_passphrase office ${PW}`],
  ['rclone obscure', `rclone obscure ${PW}`],
  ['after another command', `cd infra && cf login -u bob -p ${PW} && cf push`],
  ['JSON-wrapped', JSON.stringify({ cmd: `ldapsearch -x -D cn=admin -w ${PW}` })],
  ['JSON-wrapped, operand', JSON.stringify({ cmd: `xfreerdp /u:bob /p:${PW} /v:h` })],
];

for (const [name, input] of LEAKS) {
  test(`masks the password: ${name}`, () => {
    const out = redact(input).text;
    assert.ok(!out.includes(PW), out);
    assert.match(out, /\[REDACTED:secret\]/);
  });
}

test('keeps the option name, the user and the rest of the command', () => {
  assert.equal(redact(`xfreerdp /u:bob /p:${PW} /v:host.example`).text, 'xfreerdp /u:bob /p:[REDACTED:secret] /v:host.example');
  assert.equal(redact(`sqlplus scott/${PW}@//db:1521/ORCL`).text, 'sqlplus scott/[REDACTED:secret]@//db:1521/ORCL');
  assert.equal(redact(`lftp -u bob,${PW} sftp://host`).text, 'lftp -u bob,[REDACTED:secret] sftp://host');
  assert.equal(redact(`net use Z: \\\\srv\\share ${PW} /user:bob`).text, 'net use Z: \\\\srv\\share [REDACTED:secret] /user:bob');
  assert.equal(redact(`cd infra && cf login -u bob -p ${PW} && cf push -p ./dist`).text,
    'cd infra && cf login -u bob -p [REDACTED:secret] && cf push -p ./dist');
});

// A new program here groups its quoted arguments; a command quoted inside
// one must still be scanned, as on main (the same check #608 was reviewed for).
const QUOTED_COMMANDS = [
  `cf ssh app -c "npm config set //reg.example/:_authToken ${PW}"`,
  `mc admin config set s "git config github.token ${PW}"`,
  `nmcli con up office && sh -c "aws configure set aws_secret_access_key ${PW}"`,
  JSON.stringify({ cmd: `cf ssh app -c "git config github.token ${PW}"` }),
];

for (const input of QUOTED_COMMANDS) {
  test(`still masks a positional secret quoted after a new program: ${input.slice(0, 40)}`, () => {
    const out = redact(input);
    assert.ok(!out.text.includes(PW), out.text);
    assert.equal(out.count, 1);
  });
}

test('a quoted password after a new program is one value, counted once', () => {
  assert.equal(redact(`net use \\\\srv\\share "a;b ${PW}" /user:bob`).text, 'net use \\\\srv\\share "[REDACTED:secret]" /user:bob');
  assert.equal(redact(`sqlplus "scott/${PW}@db"`).count, 1);
});

// Same programs, nothing secret: unchanged.
const READABLE = [
  'cf push app -p ./dist',
  'oc get pods -p x',
  'ssh-keygen -t ed25519 -N "" -f deploy_key',
  'ssh-keygen -l -f deploy_key.pub',
  'ldapsearch -x -W -D cn=admin',
  'ldapsearch -x -w $LDAP_PW -D cn=admin',
  'xfreerdp /u:bob /v:host /p:$RDP_PASS',
  'xfreerdp /u:bob /v:host',
  'net use Z: \\\\srv\\share * /user:bob',
  'net use Z: /delete',
  'net user bob',
  'net user bob /active:no',
  'psexec \\\\host cmd',
  'mongosh --port 27017 -p',
  'mosquitto_pub -t t -m hello',
  'rabbitmqctl list_users',
  'sqlplus /nolog',
  'sqlplus / as sysdba',
  'sqlplus scott@db',
  'rman target /',
  'rman target / nocatalog',
  'rman target sys@orcl',
  'rman target / catalog rco@rcat',
  'mc alias list',
  'mc cp a minio/bucket',
  'nmcli con show',
  'wpa_passphrase office',
  'lftp -u bob ftp.example',
  'plink host',
  'rclone obscure',
  'cp -p a b',
];

for (const input of READABLE) {
  test(`leaves alone: ${input}`, () => {
    assert.equal(redact(input).text, input);
  });
}

test('masking is idempotent and counted once per password', () => {
  for (const [, input] of LEAKS) {
    const once = redact(input);
    assert.equal(redact(once.text).text, once.text);
    assert.equal(redact(once.text).count, 0);
  }
  assert.equal(redact(`ldappasswd -D cn=admin -w ${PW} -a old${PW} -s new${PW}`).count, 3);
});

test('rman masks each connection\'s password and keeps the names', () => {
  assert.deepEqual(
    redact(`rman target sys/${PW}@orcl catalog rco/c${PW}@rcat`),
    { text: 'rman target sys/[REDACTED:secret]@orcl catalog rco/[REDACTED:secret]@rcat', count: 2, counts: { secret: 2 } },
  );
});

// A short program name earlier in the command (a network called `net`, an
// image called `mc`) finds nothing, and the program after it is still read.
for (const [input, expected] of [
  [`docker run --network net node npm config set //r/:_authToken ${PW}`, 'docker run --network net node npm config set //r/:_authToken [REDACTED:secret]'],
  [`docker run --rm mc npm config set //r/:_authToken ${PW}`, 'docker run --rm mc npm config set //r/:_authToken [REDACTED:secret]'],
  [`kubectl exec deploy/net -- git config --global github.token ${PW}`, 'kubectl exec deploy/net -- git config --global github.token [REDACTED:secret]'],
  [`podman run nmcli-tools aws configure set aws_secret_access_key ${PW}`, 'podman run nmcli-tools aws configure set aws_secret_access_key [REDACTED:secret]'],
  [`ssh cf-host cf auth bob ${PW}`, 'ssh cf-host cf auth bob [REDACTED:secret]'],
  [`docker run --network net app net use Z: \\\\srv\\s ${PW}`, 'docker run --network net app net use Z: \\\\srv\\s [REDACTED:secret]'],
]) {
  test(`a program name that finds nothing does not hide a later one: ${input.slice(0, 50)}`, () => {
    assert.equal(redact(input).text, expected);
  });
}

// A command quoted inside a grouped argument is read by both passes, so a
// secret piped into a stdin reader inside `sh -c "…"` is masked too.
test('a stdin secret inside a quoted script is masked', () => {
  assert.equal(
    redact(`docker exec app sh -c "echo ${PW} | docker login --password-stdin"`).text,
    'docker exec app sh -c "echo [REDACTED:secret] | docker login --password-stdin"',
  );
});

test('long lines stay fast', () => {
  for (const line of ['net user ' + 'a '.repeat(60000), 'xfreerdp ' + '/p:x '.repeat(60000), 'nmcli ' + 'password '.repeat(60000), 'cf ssh a -c ' + '"x y" '.repeat(40000), 'net ' + 'mc '.repeat(60000), 'docker exec a sh -c ' + '"echo x | docker login" '.repeat(20000)]) {
    const started = process.hrtime.bigint();
    redact(line);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000, line.slice(0, 20));
  }
});
