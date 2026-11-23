import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carryoverRowCount, quotaCarryoverKey } from './quota-carryover';

test('the key ignores case and surrounding spaces, like the login lookup should', () => {
  assert.equal(quotaCarryoverKey(' Sam@Example.com ', 's3cret'), quotaCarryoverKey('sam@example.com', 's3cret'));
});

test('the key is not the email, and depends on the server secret', () => {
  const key = quotaCarryoverKey('sam@example.com', 's3cret');
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.ok(!key.includes('sam'));
  assert.notEqual(key, quotaCarryoverKey('sam@example.com', 'other-secret'));
  assert.notEqual(key, quotaCarryoverKey('alex@example.com', 's3cret'));
});

test('row count is a bounded non-negative integer', () => {
  assert.equal(carryoverRowCount(3), 3);
  assert.equal(carryoverRowCount(2.7), 2);
  assert.equal(carryoverRowCount(0), 0);
  assert.equal(carryoverRowCount(-4), 0);
  assert.equal(carryoverRowCount(undefined), 0);
  assert.equal(carryoverRowCount(Number.NaN), 0);
  assert.equal(carryoverRowCount(1e9), 100);
});
