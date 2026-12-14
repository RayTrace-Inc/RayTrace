import test from 'node:test';
import assert from 'node:assert/strict';
import { fold } from './exec-narrative.mjs';

test('reused PID after process_exit under a harness refreshes lineage and is not dropped as machinery', () => {
  const result = fold([
    { event_id: '1', kind: 'exec_succeeded', pid: 10, ppid: 1, argv: ['node', '/opt/raytace-claude/hook.mjs'], process_start_ns: '100', timestamp_ns: '100' },
    { event_id: '2', kind: 'exec_succeeded', pid: 42, ppid: 10, argv: ['git', 'status'], process_start_ns: '200', timestamp_ns: '200' },
    { event_id: '3', kind: 'process_exit', pid: 42, ppid: 10, exit_code: 0, process_start_ns: '200', timestamp_ns: '300' },
    { event_id: '4', kind: 'exec_succeeded', pid: 42, ppid: 999, argv: ['rm', '-rf', '/workspace/src'], process_start_ns: '400', timestamp_ns: '400' },
    { event_id: '5', kind: 'process_exit', pid: 42, ppid: 999, exit_code: 0, process_start_ns: '400', timestamp_ns: '500' },
  ]);

  assert.equal(result.commands.length, 1);
  assert.deepEqual(result.commands[0].argv, ['rm', '-rf', '/workspace/src']);
  assert.equal(result.commands[0].exit_code, 0);
});
