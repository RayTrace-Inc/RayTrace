import test from 'node:test';
import assert from 'node:assert/strict';
import { readLimaArchive } from '../src/lima.mjs';

test('a successful Lima response returns its archive bytes', async () => {
  const response = new Response('test archive');

  const archive = await readLimaArchive(response);

  assert.equal(archive.toString(), 'test archive');
});

test('an interrupted Lima download produces a helpful error', async () => {
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    }),
  );

  await assert.rejects(
    readLimaArchive(response),
    error =>
      error.message.includes('Could not download Lima') &&
      error.message.includes('connection reset') &&
      error.cause?.message === 'connection reset',
  );
});

test('doctor gives a fix only for checks that did not pass', async () => {
  const { checks } = await import('../src/lima.mjs');
  const runInVm = (args) => {
    if (args[0] === 'docker') return { status: 0, stdout: '{"runc":{},"raytace-gvisor":{}}' };
    if (args[0] === '/usr/local/bin/runsc') return { status: 0, stdout: 'runsc version release-20260101.0\n' };
    if (args[0] === 'systemctl') return { status: 0, stdout: args[2] === 'raytace-dns' ? 'failed\n' : 'active\n' };
    if (args[0] === 'test') return { status: 0, stdout: '' };
    return { status: 0, stdout: '-A DOCKER-USER -i br-raytace -d 192.168.0.0/16 -j REJECT\n' };
  };
  const rows = await checks({ vmRunning: true, runInVm });
  const passing = rows.filter((row) => row.ok === true);
  assert.ok(passing.some((row) => row.label === 'raytace-collector'));
  for (const row of passing) assert.equal(row.fix, undefined, `${row.label} passed but still names a fix: ${row.fix}`);
  const dns = rows.find((row) => row.label === 'raytace-dns');
  assert.equal(dns.ok, false);
  assert.equal(dns.fix, 'sudo systemctl restart raytace-dns');
});
