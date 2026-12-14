import test from 'node:test';
import assert from 'node:assert/strict';
import { fold } from './exec-narrative.mjs';

test('fold separates reused PIDs across process_exit while preserving same-process re-exec folding', () => {
  const events = [
    { event_id: '1', kind: 'exec_succeeded', pid: 42, ppid: 1, argv: ['echo', 'first'], process_start_ns: '1000', timestamp_ns: '1000' },
    { event_id: '2', kind: 'process_exit', pid: 42, exit_code: 0, process_start_ns: '1000', timestamp_ns: '2000' },
    { event_id: '3', kind: 'exec_succeeded', pid: 42, ppid: 1, argv: ['npm', 'test'], process_start_ns: '3000', timestamp_ns: '3000' },
    { event_id: '4', kind: 'process_exit', pid: 42, exit_code: 1, process_start_ns: '3000', timestamp_ns: '4000' },
  ];

  const { commands, folded } = fold(events);
  assert.equal(folded.reexec, 0);
  assert.equal(commands.length, 2);
  assert.deepEqual(
    commands.map((c) => ({ command: c.command, exit_code: c.exit_code, ended_ns: c.ended_ns, process_start_ns: c.process_start_ns })),
    [
      { command: 'echo first', exit_code: 0, ended_ns: '2000', process_start_ns: '1000' },
      { command: 'npm test', exit_code: 1, ended_ns: '4000', process_start_ns: '3000' },
    ],
  );

  // Same live PID re-execing (no exit, same process_start_ns) still folds.
  const reexecEvents = [
    { event_id: '10', kind: 'exec_succeeded', pid: 99, ppid: 1, argv: ['/bin/sh', '-c', 'echo hi'], process_start_ns: '5000', timestamp_ns: '5000' },
    { event_id: '11', kind: 'exec_succeeded', pid: 99, ppid: 1, argv: ['echo', 'hi'], process_start_ns: '5000', timestamp_ns: '5100' },
    { event_id: '12', kind: 'process_exit', pid: 99, exit_code: 0, process_start_ns: '5000', timestamp_ns: '5200' },
  ];
  const reexecRes = fold(reexecEvents);
  assert.equal(reexecRes.folded.reexec, 1);
  assert.equal(reexecRes.commands.length, 1);
  assert.equal(reexecRes.commands[0].exit_code, 0);
});
