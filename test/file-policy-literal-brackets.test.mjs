// A literal path may hold glob characters: Next.js routes live in
// `app/[id]/page.tsx`. `pushPath` dropped any path matching `[*?[\]{}]` before
// checking where it came from, so a `Read`/`Write`/`Edit` on such a file was
// never evaluated against the policy at all -- a deny rule on
// `/work/proj/app/**` or `/work/proj/**` let it through.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCommandTargets,
  extractToolFileTargets,
  parseFilePolicy,
  evaluateCallFileViolations,
} from '../src/file-policy.mjs';

const LITERAL = '/work/proj/app/[id]/page.tsx';

test('a file tool literal path with bracket characters is extracted', () => {
  for (const [tool, operation] of [['Read', 'read'], ['Write', 'write'], ['Edit', 'write']]) {
    const targets = extractToolFileTargets(tool, { file_path: LITERAL });
    assert.equal(targets.length, 1, `${tool} dropped ${LITERAL}`);
    assert.equal(targets[0].path, LITERAL);
    assert.equal(targets[0].operation, operation);
  }
});

test('a glob word in a shell command is still dropped', () => {
  // A shell glob is not a file the call touched.
  assert.deepEqual(extractCommandTargets('cat /work/proj/app/*.tsx'), []);
  assert.deepEqual(extractCommandTargets('rm /work/proj/app/[id]/*.tsx'), []);
});

test('a deny rule now sees the bracketed literal path', () => {
  const parsed = parseFilePolicy('version: 1\ndefault_action: allow\nrules:\n  - pattern: "/work/proj/**"\n    action: deny\n');
  const violations = evaluateCallFileViolations({
    toolName: 'Write',
    args: { file_path: LITERAL },
    filePolicy: parsed,
    workspaceRoot: '/work',
    virtualRoots: ['/work'],
  });
  assert.equal(violations.length, 1, 'the deny rule did not see the path');
  assert.equal(violations[0].action, 'deny');
});
