import assert from 'node:assert/strict';
import test from 'node:test';

import { describeCommand } from './exec-narrative.mjs';

test('non-writing stderr and /dev/null redirects on cat, echo, and printf do not report "wrote /dev/null"', () => {
  assert.equal(describeCommand('cat README.md 2>/dev/null'), 'read README.md');
  assert.equal(describeCommand('cat README.md >/dev/null'), 'read README.md');
  assert.equal(describeCommand('cat README.md &>/dev/null'), 'read README.md');
  assert.equal(describeCommand('echo ok 2>/dev/null'), 'printed "ok"');
  assert.equal(describeCommand('printf hi 2>/dev/null'), 'printed "hi"');
  assert.equal(describeCommand('printf "%s\\n" ok 2>/dev/null'), describeCommand('printf "%s\\n" ok'));
  assert.equal(describeCommand('cat README.md 2>/dev/null > out.txt'), 'wrote out.txt');
  assert.equal(describeCommand('cat README.md >/dev/null >> out.txt'), 'wrote out.txt');
  assert.equal(describeCommand('echo ok > out.txt'), 'wrote out.txt');
  assert.equal(describeCommand('echo x 2>src/config.json'), 'wrote src/config.json');
  assert.equal(describeCommand('cat README.md 2>errors.log'), 'wrote errors.log');
  assert.equal(describeCommand('cat README.md 2>>errors.log'), 'wrote errors.log');
  assert.equal(describeCommand('echo x 2>nul'), 'printed "x"');
});

test('pnpm exec and yarn exec name the binary they execute', () => {
  assert.equal(describeCommand('pnpm exec vitest run'), 'ran vitest (via pnpm exec)');
  assert.equal(describeCommand('pnpm --filter web exec vitest run'), 'ran vitest (via pnpm exec)');
  assert.equal(describeCommand('pnpm --dir apps/web exec tsc --noEmit'), 'ran tsc (via pnpm exec)');
  assert.equal(describeCommand('yarn exec vitest run'), 'ran vitest (via yarn exec)');
  assert.equal(describeCommand('npm exec vitest run'), 'ran vitest (via npm exec)');
});

test('head and tail handle -n20, --lines=20, and -- end-of-options filenames cleanly', () => {
  assert.equal(describeCommand('head -n20 README.md'), 'read the first 20 lines of README.md');
  assert.equal(describeCommand('tail -n30 app.log'), 'read the last 30 lines of app.log');
  assert.equal(describeCommand('head --lines=15 src/index.ts'), 'read the first 15 lines of src/index.ts');
  assert.equal(describeCommand('head -n 20 -- -file.txt'), 'read the first 20 lines of -file.txt');
  assert.equal(describeCommand('head -n 20'), null);
});
