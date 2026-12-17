import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSearchQuery, pathsFromText } from './search.mjs';

test('parseSearchQuery accepts timechart span= before count, after count, and at the end', () => {
  const before = parseSearchQuery('* | timechart span=1h count by model');
  assert.deepEqual(before.errors, []);
  assert.deepEqual(before.pipe, { type: 'timechart', by: 'model', spanMs: 3_600_000 });

  const middle = parseSearchQuery('* | timechart count span=15m by tool');
  assert.deepEqual(middle.errors, []);
  assert.deepEqual(middle.pipe, { type: 'timechart', by: 'tool', spanMs: 15 * 60_000 });

  const duplicate = parseSearchQuery('* | timechart span=1h count by model span=2h');
  assert.equal(duplicate.pipe, null);
  assert.equal(duplicate.pipeErrors.length, 1);
});

test('pathsFromText extracts anchored extensionless paths and dotfiles without matching URLs or versions', () => {
  assert.deepEqual(
    [...pathsFromText('cat /etc/passwd && cat /app/.env && cat .ssh/id_rsa && cat ./Makefile')],
    ['/etc/passwd', '/app/.env', '.ssh/id_rsa', './Makefile'],
  );
  assert.deepEqual([...pathsFromText('GET https://api.github.com/repos/org/repo; echo v1.2')], []);
  assert.deepEqual([...pathsFromText('cmd 2>/dev/null; ls /tmp; cp a.txt /var/log/; find / -not -path "*/node_modules/*"')], []);
  assert.deepEqual([...pathsFromText('git checkout feature/x; sed s/a/b/g f; echo "and/or" yes/no 1/2 3/4/5; git log origin/main..HEAD; kubectl get pods/foo')], []);
  assert.deepEqual([...pathsFromText('scp ssh host:/srv/data/f.txt ./out.log')], ['/srv/data/f.txt', './out.log']);

  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.repeat(3200);
  const t0 = performance.now();
  pathsFromText(`echo ${b64} | base64 -d`);
  pathsFromText('a/'.repeat(20_000));
  pathsFromText('/'.repeat(20_000));
  assert.ok(performance.now() - t0 < 50);
});
