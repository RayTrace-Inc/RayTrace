import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  INITIAL_SCAN_PAGE,
  applySavedScanFiles,
  isActiveScanBox,
  resetScanViewFilters,
} from '../dashboard/app/initial-scan-state.ts';

test('RT-BUG-033: resetScanViewFilters clears search, level, only, tab, and pagination across sandbox switches', () => {
  const fresh = resetScanViewFilters();
  assert.equal(fresh.tab, 'files');
  assert.equal(fresh.level, null);
  assert.equal(fresh.only, null);
  assert.equal(fresh.search, '');
  assert.equal(fresh.shown, INITIAL_SCAN_PAGE);
  assert.deepEqual([...fresh.closedLevels], [5, 4, 3, 2, 1]);
});

test('RT-BUG-033: isActiveScanBox rejects stale in-flight mutations after switching sandboxes or opening chooser', () => {
  const boxA = 'rtp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const boxB = 'rtp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  assert.equal(isActiveScanBox(boxA, boxA), true);
  assert.equal(isActiveScanBox(boxB, boxA), false);
  assert.equal(isActiveScanBox('', boxA), false);
  assert.equal(isActiveScanBox('', ''), false);
});

test('RT-BUG-033: applySavedScanFiles merges server-confirmed files and guardrails', () => {
  const scan = {
    id: 'rtp-1',
    name: 'alpha',
    scan: null,
    guardrails: { restricted: 0, hook: true, read_only: [] },
    files: [
      { path: 'a.ts', level: 2, scanned_level: 2, edited: false, reach: null, hazard: null, flags: [], reasons: [], notify: false, notify_set: false, restricted: false },
      { path: 'b.ts', level: 1, scanned_level: 1, edited: false, reach: null, hazard: null, flags: [], reasons: [], notify: false, notify_set: false, restricted: false },
    ],
  };
  const updated = applySavedScanFiles(scan, {
    guardrails: { restricted: 1, hook: true, read_only: ['a.ts'] },
    files: [{ ...scan.files[0], level: 5, edited: true, notify: true, restricted: true }],
  });
  assert.equal(updated?.guardrails?.restricted, 1);
  assert.equal(updated?.files[0].level, 5);
  assert.equal(updated?.files[1].level, 1);
  assert.equal(applySavedScanFiles(null, { guardrails: null, files: [] }), null);
});

test('RT-BUG-033: InitialScanView wires filter resets and stale-sandbox guards on box change and change()', () => {
  const source = readFileSync(new URL('../dashboard/app/initial-scan-view.tsx', import.meta.url), 'utf8');
  assert.match(source, /resetScanViewFilters\(/);
  assert.match(source, /isActiveScanBox\(/);
  assert.match(source, /setSearch\(/);
  assert.match(source, /setLevel\(/);
  assert.match(source, /setOnly\(/);
});
