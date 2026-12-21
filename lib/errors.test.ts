import test from 'node:test';
import assert from 'node:assert/strict';
import { errorField, errorMessage, errorSummary } from './errors';

test('errorMessage reads an Error and falls back for anything else', () => {
  assert.equal(errorMessage(new Error('boom')), 'boom');
  assert.equal(errorMessage({ message: 'shaped' }), 'shaped');
  assert.equal(errorMessage('a string', 'fallback'), 'fallback');
  assert.equal(errorMessage(null, 'fallback'), 'fallback');
  assert.equal(errorMessage(new Error(''), 'fallback'), 'fallback');
  assert.equal(errorMessage({ message: 42 }, 'fallback'), 'fallback');
});

test('errorField and errorSummary never throw on odd values', () => {
  assert.equal(errorField(Object.assign(new Error('x'), { retired: true }), 'retired'), true);
  assert.equal(errorField(undefined, 'retired'), undefined);
  assert.equal(errorField(7, 'retired'), undefined);
  assert.deepEqual(errorSummary(Object.assign(new Error('x'), { status: 429 })), { name: 'Error', status: 429 });
  assert.deepEqual(errorSummary('nope'), { name: undefined, status: undefined });
});
