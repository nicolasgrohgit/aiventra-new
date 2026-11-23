import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSlotNudges, formatDuration, isSlotDismissed, withinHorizon, type NudgeTrip } from './slot-nudges';
import type { DaySchedule, FreeTimeSlot } from './free-time';

const TZ = 'Europe/Lisbon'; // UTC+0 in December
const slot = (startIso: string, endIso: string): FreeTimeSlot => {
  const startTime = new Date(startIso);
  const endTime = new Date(endIso);
  return { startTime, endTime, durationMinutes: Math.round((endTime.getTime() - startTime.getTime()) / 60000) };
};
const day = (dateIso: string, slots: FreeTimeSlot[]): DaySchedule =>
  ({ date: new Date(dateIso), dayLabel: '', isWeekend: false, freeSlots: slots, importedEvents: [] } as DaySchedule);
const trip: NudgeTrip = {
  id: 't1', destination: 'Lisbon, Portugal', timezone: TZ,
  baseLocations: [{ lat: 38.71, lng: -9.14, startDate: '2026-12-01T00:00:00Z', endDate: '2026-12-04T00:00:00Z' }],
};
const NOW = new Date('2026-12-01T06:00:00Z');
const lunch = slot('2026-12-01T12:00:00Z', '2026-12-01T13:30:00Z');
const evening = slot('2026-12-01T18:30:00Z', '2026-12-01T21:00:00Z');
const short = slot('2026-12-01T15:00:00Z', '2026-12-01T15:45:00Z');

test('Premium gets every window of an hour or more, 45 minutes ahead', () => {
  const n = buildSlotNudges({ trip, days: [day('2026-12-01T00:00:00Z', [evening, short, lunch])], premium: true, now: NOW });
  assert.deepEqual(n.map((x) => x.fireAt.toISOString()), ['2026-12-01T11:15:00.000Z', '2026-12-01T17:45:00.000Z']);
  assert.equal(n[1].title, 'Free 18:30–21:00 in Lisbon');
  assert.match(n[1].body, /evening is open \(2h 30m\)/);
  assert.deepEqual(n[1].data, {
    type: 'slot_nudge', tripId: 't1', start: evening.startTime.toISOString(), end: evening.endTime.toISOString(),
    cityContext: 'Lisbon, Portugal', lat: 38.71, lng: -9.14,
  });
});

test('the free plan gets the evening window only', () => {
  const n = buildSlotNudges({ trip, days: [day('2026-12-01T00:00:00Z', [lunch, evening])], premium: false, now: NOW });
  assert.equal(n.length, 1);
  assert.equal(n[0].data.start, evening.startTime.toISOString());
});

test('dismissed, already-passed and too-late windows are skipped', () => {
  const dismissed = { ...trip, dismissedSlots: [`${evening.startTime.toISOString()}-dinner`] };
  assert.equal(isSlotDismissed(evening, dismissed.dismissedSlots), true);
  assert.equal(buildSlotNudges({ trip: dismissed, days: [day('2026-12-01T00:00:00Z', [evening])], premium: true, now: NOW }).length, 0);
  const late = new Date('2026-12-01T18:00:00Z');
  assert.equal(buildSlotNudges({ trip, days: [day('2026-12-01T00:00:00Z', [evening])], premium: true, now: late }).length, 0);
});

test('never before 08:00 local, and at most three a day', () => {
  const fullDay = slot('2026-12-05T08:00:00Z', '2026-12-05T22:00:00Z');
  const [n] = buildSlotNudges({ trip, days: [day('2026-12-05T00:00:00Z', [fullDay])], premium: true, now: NOW });
  assert.equal(n.fireAt.toISOString(), '2026-12-05T08:00:00.000Z');
  const many = [9, 11, 13, 15, 17].map((h) => slot(`2026-12-02T${String(h).padStart(2, '0')}:00:00Z`, `2026-12-02T${String(h + 1).padStart(2, '0')}:30:00Z`));
  assert.equal(buildSlotNudges({ trip, days: [day('2026-12-02T00:00:00Z', many)], premium: true, now: NOW }).length, 3);
});

test('helpers', () => {
  assert.equal(formatDuration(45), '45 min');
  assert.equal(formatDuration(120), '2h');
  assert.equal(formatDuration(95), '1h 35m');
  assert.equal(withinHorizon(day('2026-12-03T00:00:00Z', []), TZ, NOW), true);
  assert.equal(withinHorizon(day('2026-12-04T00:00:00Z', []), TZ, NOW), false);
  assert.equal(withinHorizon(day('2026-11-30T00:00:00Z', []), TZ, NOW), false);
});
