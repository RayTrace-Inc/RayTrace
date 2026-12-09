import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  INITIAL_SCAN_PAGE,
  applyReloadedScanFiles,
  applySavedScanFiles,
  isActiveScanBox,
  isCurrentScanRequest,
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

test('RT-BUG-033: InitialScanView wires filter resets and epoch/sequence stale-response guards on box change and change()', () => {
  const source = readFileSync(new URL('../dashboard/app/initial-scan-view.tsx', import.meta.url), 'utf8');
  assert.match(source, /resetScanViewFilters\(/);
  assert.match(source, /isCurrentScanRequest\(/);
  assert.match(source, /applyReloadedScanFiles\(/);
  assert.match(source, /boxEpoch/);
  assert.match(source, /saveSeq/);
  assert.match(source, /pathSaveSeq/);
  assert.match(source, /setSearch\(/);
  assert.match(source, /setLevel\(/);
  assert.match(source, /setOnly\(/);
});

test('RT-BUG-033: isCurrentScanRequest rejects stale A -> B -> A responses returning to the same sandbox', () => {
  const boxA = 'rtp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const boxB = 'rtp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  assert.equal(isCurrentScanRequest(boxA, boxA, 1, 1), true);
  assert.equal(isCurrentScanRequest(boxB, boxA, 2, 1), false);
  // Rapid A -> B -> A changes boxEpoch (1 -> 3+) even though activeBox is boxA again.
  assert.equal(isCurrentScanRequest(boxA, boxA, 3, 1), false);
  assert.equal(isCurrentScanRequest('', boxA, 1, 1), false);
});

test('RT-BUG-033: out-of-order concurrent save/reload responses do not overwrite newer path updates or guardrails', () => {
  const scan = {
    id: 'rtp-1',
    name: 'alpha',
    scan: null,
    guardrails: { restricted: 1, hook: true, read_only: ['b.ts'] },
    files: [
      { path: 'a.ts', level: 2, scanned_level: 2, edited: false, reach: null, hazard: null, flags: [], reasons: [], notify: false, notify_set: false, restricted: false },
      { path: 'b.ts', level: 5, scanned_level: 5, edited: true, reach: null, hazard: null, flags: [], reasons: [], notify: false, notify_set: false, restricted: true },
    ],
  };
  const pathSeq = new Map([['a.ts', 2], ['b.ts', 3]]);

  // Stale save #1 for a.ts arrives after save #2 (a.ts) and save #3 (b.ts): must not clobber guardrails or a.ts.
  const afterStaleSave = applySavedScanFiles(
    scan,
    {
      guardrails: { restricted: 0, hook: true, read_only: [] },
      files: [{ ...scan.files[0], level: 4, restricted: true }],
    },
    { reqSeq: 1, latestSeq: 3, pathSeq },
  );
  assert.equal(afterStaleSave?.guardrails?.restricted, 1);
  assert.equal(afterStaleSave?.files[0].level, 2);

  // Stale rollback reload triggered by failed save #1 on a.ts (when save #2 superseded a.ts and #3 updated b.ts): must NOT overwrite a.ts, b.ts, or guardrails.
  const reloadedSuperseded = applyReloadedScanFiles(
    scan,
    {
      ...scan,
      guardrails: { restricted: 0, hook: true, read_only: [] },
      files: [
        { ...scan.files[0], level: 1, restricted: false },
        { ...scan.files[1], level: 2, edited: false, restricted: false },
      ],
    },
    { reqSeq: 1, latestSeq: 3, pathSeq },
  );
  assert.equal(reloadedSuperseded.guardrails?.restricted, 1);
  assert.equal(reloadedSuperseded.files[0].level, 2);
  assert.equal(reloadedSuperseded.files[1].level, 5);

  // Rollback reload for failed save #1 on a.ts while newer save #2 touched b.ts: rolls back a.ts (1 <= 1), preserves b.ts (2 > 1) and guardrails.
  const reloadedOtherPath = applyReloadedScanFiles(
    scan,
    {
      ...scan,
      guardrails: { restricted: 0, hook: true, read_only: [] },
      files: [
        { ...scan.files[0], level: 1, restricted: false },
        { ...scan.files[1], level: 2, edited: false, restricted: false },
      ],
    },
    { reqSeq: 1, latestSeq: 2, pathSeq: new Map([['a.ts', 1], ['b.ts', 2]]) },
  );
  assert.equal(reloadedOtherPath.guardrails?.restricted, 1);
  assert.equal(reloadedOtherPath.files[0].level, 1);
  assert.equal(reloadedOtherPath.files[1].level, 5);
});
