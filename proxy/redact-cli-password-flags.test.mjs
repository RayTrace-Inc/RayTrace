import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';

// One password, one hex key; neither may survive in a trace.
const PW = 'Xk9vQ2mLp7Rt4wZs';
const HEX = '00112233445566778899aabbccddeeff';

// Commands an agent runs that carry a password behind a program's own flag.
// Each was stored in full before this change.
const LEAKS = [
  ['keytool -storepass', `keytool -genkeypair -alias app -keystore app.jks -storepass ${PW} -keypass ${PW}`],
  ['keytool -srcstorepass / -deststorepass', `keytool -importkeystore -srckeystore a.p12 -srcstorepass ${PW} -destkeystore b.jks -deststorepass ${PW}`],
  ['keytool -storepasswd -new', `keytool -storepasswd -keystore app.jks -storepass ${PW} -new ${PW}`],
  ['jarsigner -storepass', `jarsigner -keystore app.jks -storepass ${PW} app.apk release`],
  ['openssl enc -k', `openssl enc -aes-256-cbc -salt -k ${PW} -in a.txt -out a.enc`],
  ['openssl enc -K (raw key)', `openssl enc -aes-128-cbc -K ${HEX} -iv 0f0e0d0c0b0a09080706050403020100 -in a -out b`],
  ['zip -P', `zip -P ${PW} backup.zip notes.txt`],
  ['unzip -P', `unzip -P ${PW} backup.zip`],
  ['7z -p glued', `7z a -p${PW} -mhe=on backup.7z docs`],
  ['az login -p', `az login --service-principal -u http://app -p ${PW} --tenant t`],
  ['twine -p', `twine upload -u __token__ -p pypi-AgEIcHlwaS5vcmcCJGE4ZjE4 dist/*`],
  ['gh secret set --body', `gh secret set API_KEY --body ${PW}`],
  ['gh secret set -b', `gh secret set API_KEY -b ${PW} --repo o/r`],
  ['smbclient -U user%pass', `smbclient //files/share -U bob%${PW} -c ls`],
  ['smbclient --user=user%pass', `smbclient //files/share --user=bob%${PW}`],
  ['JSON-wrapped', JSON.stringify({ command: `keytool -list -keystore app.jks -storepass ${PW}` })],
];

for (const [name, input] of LEAKS) {
  test(`masks the password: ${name}`, () => {
    const out = redact(input).text;
    assert.ok(!out.includes(PW) && !out.includes(HEX) && !out.includes('AgEIcHlwaS5v'), out);
    assert.match(out, /\[REDACTED:secret\]/);
  });
}

test('keeps the rest of the command readable', () => {
  assert.equal(redact(`smbclient //files/share -U bob%${PW} -c ls`).text, 'smbclient //files/share -U bob%[REDACTED:secret] -c ls');
  assert.equal(redact(`openssl pkcs12 -in c.p12 -passin pass:${PW} -out c.pem`).text, 'openssl pkcs12 -in c.p12 -passin pass:[REDACTED:secret] -out c.pem');
  assert.equal(redact(`zip -P ${PW} backup.zip notes.txt`).text, 'zip -P [REDACTED:secret] backup.zip notes.txt');
  assert.equal(redact(`7z a -p${PW} backup.7z docs`).text, '7z a -p[REDACTED:secret] backup.7z docs');
});

// Same flags, no secret: these must come back unchanged.
const READABLE = [
  'openssl x509 -in cert.pem -noout -text',
  'openssl req -new -key key.pem -keyform PEM -out req.csr',
  'openssl enc -aes-256-cbc -kfile secret.txt -in a -out b',
  'openssl pkcs12 -in c.p12 -passin env:P12_PASSWORD -out c.pem',
  'openssl pkcs12 -in c.p12 -passin file:/run/secrets/p12 -out c.pem',
  'openssl rsa -in key.pem -passin stdin -out plain.pem',
  'keytool -list -v -keystore app.jks',
  'keytool -list -keystore app.jks -storepass:env STORE_PASSWORD',
  'keytool -storepasswd -keystore app.jks',
  'zip -r backup.zip src',
  'unzip -P $ZIP_PASSWORD backup.zip',
  '7z a -p backup.7z docs',
  '7z x backup.7z -oextracted',
  'az login -u bob@example.com --use-device-code',
  'az webapp up -n app -p plan-name-12345',
  'twine check dist/*',
  'gh secret list',
  'gh issue create --title secret --body "the settings page leaks state"',
  'gh pr create --body "rotate the secret before the release"',
  'smbclient -L files -U bob',
  'smbclient //files/share -U bob%$SMB_PASSWORD',
  'mkdir -p build && zip -r out.zip build',
  'curl -k https://localhost:8443/health',
];

for (const input of READABLE) {
  test(`leaves alone: ${input}`, () => {
    assert.equal(redact(input).text, input);
  });
}

test('masking is idempotent', () => {
  for (const [, input] of LEAKS) {
    const once = redact(input).text;
    assert.equal(redact(once).text, once);
  }
});

test('a long line of separator-less flags stays fast', () => {
  // Each `-U` without a `%` must not search the rest of the text for one.
  const line = 'smbclient //h/s ' + '-U bob '.repeat(40000);
  const started = process.hrtime.bigint();
  assert.equal(redact(line).text, line);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
});
