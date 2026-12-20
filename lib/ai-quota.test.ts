import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_FREE_MONTHLY_LIMIT, aiMonthKey, aiUsesRemaining } from './ai-quota';

const now = new Date('2026-12-20T12:00:00Z');

test('free plan gets one Claude use a month', () => {
  assert.equal(AI_FREE_MONTHLY_LIMIT, 1);
});

test('month key is the UTC year-month', () => {
  assert.equal(aiMonthKey(new Date('2026-12-31T23:30:00Z')), '2026-12');
  assert.equal(aiMonthKey(new Date('2027-01-01T00:00:00Z')), '2027-01');
});

test('a user who never used it has the full allowance', () => {
  assert.equal(aiUsesRemaining({}, now), 1);
});

test('a use this month spends it', () => {
  assert.equal(aiUsesRemaining({ aiMonth: '2026-12', aiCount: 1 }, now), 0);
});

test('last month\'s use does not count', () => {
  assert.equal(aiUsesRemaining({ aiMonth: '2026-11', aiCount: 1 }, now), 1);
});

test('never negative', () => {
  assert.equal(aiUsesRemaining({ aiMonth: '2026-12', aiCount: 5 }, now), 0);
});
