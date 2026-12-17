import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeWritePath } from './trace-view.mjs';

test('nativeWritePath extracts IDE and agent write path keys across native write tools', () => {
  assert.equal(nativeWritePath({ succeeded: true, category: 'edit', name: 'Edit', args: { file: 'src/app.ts' } }), 'src/app.ts');
  assert.equal(nativeWritePath({ succeeded: true, category: 'write', name: 'write_file', args: { target_file: 'src/b.ts' } }), 'src/b.ts');
  assert.equal(nativeWritePath({ succeeded: true, category: 'edit', name: 'replace_file_content', args: { TargetFile: 'src/c.ts' } }), 'src/c.ts');
  assert.equal(nativeWritePath({ succeeded: true, category: 'write', name: 'write_to_file', args: { AbsolutePath: '/ws/d.ts' } }), '/ws/d.ts');
  assert.equal(nativeWritePath({ succeeded: true, category: 'edit', name: 'edit_file', args: { absolute_path: '/ws/e.ts' } }), '/ws/e.ts');
  assert.equal(nativeWritePath({ succeeded: true, category: 'read', name: 'Edit', args: { file: 'src/app.ts' } }), null);
  assert.equal(nativeWritePath({ succeeded: false, category: 'edit', name: 'Edit', args: { file: 'src/app.ts' } }), null);
});
