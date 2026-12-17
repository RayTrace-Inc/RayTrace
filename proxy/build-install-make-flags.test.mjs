import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyCommandActions } from './build-install-claims.mjs';

test('classifyCommandActions skips make valued flags before reading target', () => {
  for (const cmd of [
    'make -C sub test',
    'make -f Makefile.dev clean',
    'make -j 4 lint',
    'make -I include -W file.c fmt',
    'make CC=gcc help',
  ]) {
    assert.deepEqual(classifyCommandActions(cmd), [], cmd);
  }
});

test('classifyCommandActions still classifies make build targets with valued flags as build', () => {
  for (const cmd of [
    'make -C sub build',
    'make -j 4',
    'make -f Makefile.dev all',
  ]) {
    assert.deepEqual(classifyCommandActions(cmd), [{ kind: 'build' }], cmd);
  }
});
