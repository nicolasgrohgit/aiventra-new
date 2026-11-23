import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findTripOverlaps, formatDayRange, overlapMessage, overlapNotificationKey, sameCity, visiblePresence,
  type CircleIndex, type PresenceTrip, type PresenceUser,
} from './presence-overlap';

const d = (s: string) => new Date(s);
const NOW = d('2026-11-20T00:00:00Z');
const ALEX = 'a'.repeat(24);
const SAM = 'b'.repeat(24);

const myTrip: PresenceTrip = {
  id: 't-alex', userId: ALEX, destination: 'Lisbon, Portugal',
  start: d('2026-12-01T00:00:00Z'), end: d('2026-12-04T00:00:00Z'), sharedWithCircles: ['Work'],
};
const sam: PresenceUser = { id: SAM, name: 'Sam', homebase: 'Berlin', homebaseSharedCircles: [] };
const samTrip: PresenceTrip = {
  id: 't-sam', userId: SAM, destination: 'Lisbon', start: d('2026-12-03T00:00:00Z'), end: d('2026-12-06T00:00:00Z'),
  sharedWithCircles: ['Family and Friends'],
};
const idx = (entries: Record<string, string[]>): CircleIndex =>
  new Map(Object.entries(entries).map(([k, v]) => [k, new Set(v)]));

test('city matching tolerates a country suffix and case', () => {
  assert.ok(sameCity('Lisbon, Portugal', 'lisbon'));
  assert.ok(!sameCity('Lisbon', 'Porto'));
  assert.ok(!sameCity('', 'Porto'));
});

test('both sides are told when both share with each other', () => {
  const [o] = findTripOverlaps({
    trip: myTrip, others: [sam], otherTrips: [samTrip],
    circlesOthersPutOwnerIn: idx({ [SAM]: ['Family and Friends'] }),
    circlesOwnerPutOthersIn: idx({ [SAM]: ['Work'] }),
    now: NOW,
  });
  assert.equal(o.otherUserId, SAM);
  assert.deepEqual(o.toOwner, { kind: 'visiting', from: d('2026-12-03T00:00:00Z'), to: d('2026-12-04T00:00:00Z'), otherTripId: 't-sam' });
  assert.equal(o.toOther?.kind, 'visiting');
});

test("each direction follows the sharer's choice only", () => {
  // Sam shares nothing with Alex; Alex shares the trip with Sam's circle.
  const [o] = findTripOverlaps({
    trip: myTrip, others: [sam], otherTrips: [samTrip],
    circlesOthersPutOwnerIn: idx({ [SAM]: ['Work'] }), // Sam's trip is shared with Family only
    circlesOwnerPutOthersIn: idx({ [SAM]: ['Work'] }),
    now: NOW,
  });
  assert.equal(o.toOwner, null, 'Alex must not learn about a trip Sam did not share with them');
  assert.equal(o.toOther?.kind, 'visiting');
  // And when Alex does not share with Sam either, there is nothing to send.
  const none = findTripOverlaps({
    trip: { ...myTrip, sharedWithCircles: [] }, others: [sam], otherTrips: [samTrip],
    circlesOthersPutOwnerIn: idx({ [SAM]: ['Work'] }), circlesOwnerPutOthersIn: idx({ [SAM]: ['Work'] }), now: NOW,
  });
  assert.deepEqual(none, []);
});

test('a friend who lives there and shares their home city', () => {
  const local: PresenceUser = { ...sam, homebase: 'Lisbon', homebaseSharedCircles: ['Family and Friends'] };
  const [o] = findTripOverlaps({
    trip: myTrip, others: [local], otherTrips: [],
    circlesOthersPutOwnerIn: idx({ [SAM]: ['Family and Friends'] }),
    circlesOwnerPutOthersIn: idx({ [SAM]: ['Work'] }),
    now: NOW,
  });
  assert.equal(o.toOwner?.kind, 'lives_here');
  assert.equal(o.toOther?.kind, 'lives_here');
});

test('no alert for trips that do not overlap, participant copies, past trips, or pairs already told', () => {
  const base = {
    others: [sam], circlesOthersPutOwnerIn: idx({ [SAM]: ['Family and Friends'] }),
    circlesOwnerPutOthersIn: idx({ [SAM]: ['Work'] }), now: NOW,
  };
  const later = { ...samTrip, start: d('2026-12-10T00:00:00Z'), end: d('2026-12-12T00:00:00Z') };
  assert.deepEqual(findTripOverlaps({ ...base, trip: myTrip, otherTrips: [later] }), []);
  assert.deepEqual(findTripOverlaps({ ...base, trip: myTrip, otherTrips: [{ ...samTrip, linkedTripId: 't-x' }] }), []);
  assert.deepEqual(findTripOverlaps({ ...base, trip: { ...myTrip, linkedTripId: 't-x' }, otherTrips: [samTrip] }), []);
  assert.deepEqual(findTripOverlaps({ ...base, trip: myTrip, otherTrips: [samTrip], now: d('2026-12-05T00:00:00Z') }), []);
  assert.deepEqual(findTripOverlaps({
    ...base, trip: myTrip, otherTrips: [samTrip], notifiedKeys: [overlapNotificationKey(SAM, 'Lisbon')],
  }), []);
});

test('friends-nearby matching sees only what was shared with the viewer', () => {
  const local: PresenceUser = { ...sam, homebase: 'Lisbon', homebaseSharedCircles: ['Work'] };
  assert.deepEqual(visiblePresence(local, [samTrip], 'Lisbon', new Set(['Work'])), [{ type: 'lives_here' }]);
  const both = visiblePresence(local, [samTrip], 'Lisbon', new Set(['Work', 'Family and Friends']));
  assert.equal(both.length, 2);
  const outOfRange = visiblePresence(sam, [samTrip], 'Lisbon', new Set(['Family and Friends']),
    { start: d('2026-12-10T00:00:00Z'), end: d('2026-12-11T00:00:00Z') });
  assert.deepEqual(outOfRange, []);
});

test('date ranges read naturally', () => {
  assert.equal(formatDayRange(d('2026-12-01T10:00:00Z'), d('2026-12-03T10:00:00Z'), 'Europe/Lisbon'), 'Tue 1 – Thu 3 Dec');
  assert.equal(formatDayRange(d('2026-11-30T10:00:00Z'), d('2026-12-02T10:00:00Z')), 'Mon 30 Nov – Wed 2 Dec');
  assert.equal(formatDayRange(d('2026-12-01T10:00:00Z'), d('2026-12-01T12:00:00Z'), 'Not/AZone'), 'Tue 1 Dec');
});

test('messages', () => {
  const n = { kind: 'visiting' as const, from: d('2026-12-03T12:00:00Z'), to: d('2026-12-04T12:00:00Z') };
  assert.deepEqual(overlapMessage('Sam', 'Lisbon, Portugal', n, 'owner', 'Europe/Lisbon'), {
    title: 'Sam in Lisbon', body: 'Sam will be in Lisbon Thu 3 – Fri 4 Dec, same as you.',
  });
  assert.match(overlapMessage('Alex', 'Lisbon', { ...n, kind: 'lives_here' }, 'other').body, /your city/);
});
