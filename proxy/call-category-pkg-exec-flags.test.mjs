import test from 'node:test';
import assert from 'node:assert/strict';
import { shellCategory } from './call-category.mjs';

test('shellCategory preserves inner binary flags under npm/pnpm/yarn/bun exec, dlx, and x', () => {
  assert.equal(shellCategory('pnpm exec prettier --write .'), 'edit');
  assert.equal(shellCategory('npm exec -- eslint --fix .'), 'edit');
  assert.equal(shellCategory('pnpm exec node --test'), 'test');
  assert.equal(shellCategory('pnpm dlx prettier --write .'), 'edit');
  assert.equal(shellCategory('bun x eslint --fix .'), 'edit');
  assert.equal(shellCategory('pnpm exec python -m pytest'), 'test');
  assert.equal(shellCategory('pnpm exec sed -i s/a/b/ f'), 'edit');
  assert.equal(shellCategory('pnpm exec eslint .'), 'test');
});
