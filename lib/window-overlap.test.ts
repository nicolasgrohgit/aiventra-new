import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  coarsenWindows, freeTimeVisibleBetween, intersectWindows, parseFreeWindowsPayload, serializeWindows,
} from './window-overlap';

const w = (s: string, e: string) => ({ start: new Date(s), end: new Date(e) });

test('coarsening rounds inward to 15 minutes and merges', () => {
  assert.deepEqual(serializeWindows(coarsenWindows([
    w('2026-12-01T18:07:00Z', '2026-12-01T19:52:00Z'),
    w('2026-12-01T19:45:00Z', '2026-12-01T20:10:00Z'),
    w('2026-12-01T12:05:00Z', '2026-12-01T12:14:00Z'), // nothing left after rounding
  ])), [{ start: '2026-12-01T18:15:00.000Z', end: '2026-12-01T20:00:00.000Z' }]);
});

test('intersection keeps only shared stretches of an hour or more', () => {
  const mine = [w('2026-12-03T17:00:00Z', '2026-12-03T21:00:00Z'), w('2026-12-04T12:00:00Z', '2026-12-04T13:00:00Z')];
  const theirs = [w('2026-12-03T19:00:00Z', '2026-12-03T23:00:00Z'), w('2026-12-04T12:30:00Z', '2026-12-04T14:00:00Z')];
  assert.deepEqual(serializeWindows(intersectWindows(mine, theirs)), [
    { start: '2026-12-03T19:00:00.000Z', end: '2026-12-03T21:00:00.000Z' },
  ]);
  assert.deepEqual(intersectWindows(mine, []), []);
});

test('payload validation', () => {
  const start = new Date('2026-12-01T00:00:00Z');
  const end = new Date('2026-12-04T00:00:00Z');
  assert.deepEqual(serializeWindows(parseFreeWindowsPayload([
    { start: '2026-12-02T18:00:00Z', end: '2026-12-02T20:00:00Z' },
    { start: '2027-03-01T18:00:00Z', end: '2027-03-01T20:00:00Z' }, // far outside the trip: dropped
  ], start, end)!), [{ start: '2026-12-02T18:00:00.000Z', end: '2026-12-02T20:00:00.000Z' }]);
  assert.equal(parseFreeWindowsPayload('x', start, end), null);
  assert.equal(parseFreeWindowsPayload([{ start: 'nope', end: '2026-12-02T20:00:00Z' }], start, end), null);
  assert.equal(parseFreeWindowsPayload([{ start: '2026-12-02T20:00:00Z', end: '2026-12-02T18:00:00Z' }], start, end), null);
  assert.equal(parseFreeWindowsPayload([{ start: { $gt: '' }, end: 'x' }], start, end), null);
  assert.equal(parseFreeWindowsPayload(new Array(301).fill({ start: '2026-12-02T18:00:00Z', end: '2026-12-02T20:00:00Z' }), start, end), null);
});

test('free time is visible only when both opted in for each other', () => {
  const work = new Set(['Work']);
  assert.equal(freeTimeVisibleBetween(['Work'], work, ['Work'], work), true);
  assert.equal(freeTimeVisibleBetween([], work, ['Work'], work), false, 'the viewer shares nothing');
  assert.equal(freeTimeVisibleBetween(['Work'], work, ['Family and Friends'], work), false, 'the other shares with a circle the viewer is not in');
  assert.equal(freeTimeVisibleBetween(['Work'], undefined, ['Work'], work), false);
});
