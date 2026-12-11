import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSearchQuery } from '../proxy/search.mjs';

test('exit: alias uses the typed name in the error, not the internal exit_code', () => {
  const result = parseSearchQuery('exit:bad');
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^Invalid exit number:/);
  assert.doesNotMatch(result.errors[0], /exit_code/);
});

test('http: alias uses the typed name in the error, not the internal http_status', () => {
  const result = parseSearchQuery('http:bad');
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^Invalid http number:/);
  assert.doesNotMatch(result.errors[0], /http_status/);
});

test('exit_code: spelled out shows exit_code in the error', () => {
  const result = parseSearchQuery('exit_code:bad');
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^Invalid exit_code number:/);
});

test('a valid exit filter produces no error', () => {
  const result = parseSearchQuery('exit:127');
  assert.equal(result.errors.length, 0);
  assert.equal(result.filters.length, 1);
  assert.equal(result.filters[0].field, 'exit_code');
  assert.equal(result.filters[0].value, '127');
});
