import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findDates, findHotel, isCompleteParse, normalizeConfirmationText, parseConfirmation } from './confirmation-parser';

const NOW = new Date('2026-11-23T10:00:00Z');
const iso = (d: Date) => d.toISOString().slice(0, 10);

test('airline confirmation: outbound and return', () => {
  const text = `Booking reference: X7K2PQ
Outbound  Thu 03 Dec 2026  CDG 07:10 → LIS 08:55  TP 433
Return    Sun 06 Dec 2026  LIS 18:30 → CDG 22:05  TP 438
Total EUR 212.40`;
  const p = parseConfirmation(text, NOW)!;
  assert.equal(p.destination, 'Lisbon, Portugal');
  assert.deepEqual(p.destinationCoords, { lat: 38.7813, lng: -9.1359 });
  assert.equal(iso(p.startDate), '2026-12-03');
  assert.equal(iso(p.endDate), '2026-12-06');
  assert.equal(p.endDateIsDefault, false);
  assert.ok(isCompleteParse(p));
});

test('hotel confirmation: check-in/out lines win over other dates', () => {
  const text = `Thanks for booking! Booked on November 20, 2026.
Hotel: Memmo Alfama
Check-in: Thursday, December 3, 2026 (from 15:00)
Check-out: Sunday, December 6, 2026 (until 12:00)
Free cancellation until 1 December.`;
  const p = parseConfirmation(text, NOW)!;
  assert.equal(p.hotel?.label, 'Memmo Alfama');
  assert.equal(iso(p.startDate), '2026-12-03');
  assert.equal(iso(p.endDate), '2026-12-06');
  assert.equal(p.destination, '', 'no airport: the destination is left for the user (or the server) to fill');
  assert.equal(isCompleteParse(p), false);
});

test('one-way flight gets the default 3-day end', () => {
  const p = parseConfirmation('Your flight LHR to BCN on 14 Jan departs at 09:40.', NOW)!;
  assert.equal(p.destination, 'Barcelona, Spain');
  assert.equal(iso(p.startDate), '2027-01-14', 'no year: the next 14 January');
  assert.equal(iso(p.endDate), '2027-01-17');
  assert.equal(p.endDateIsDefault, true);
});

test('date formats', () => {
  const ds = (t: string) => findDates(t, NOW).map((f) => f.date.toISODate());
  assert.deepEqual(ds('2026-12-03 and 05.12.2026'), ['2026-12-03', '2026-12-05']);
  assert.deepEqual(ds('Dec 3rd, 2026'), ['2026-12-03']);
  assert.deepEqual(ds('03/12/2026'), [], 'ambiguous slash dates are skipped');
  assert.deepEqual(ds('31 Feb 2026'), [], 'impossible dates are dropped');
});

test('hotel names', () => {
  assert.equal(findHotel('Your stay at The Lumiares.'), 'The Lumiares');
  assert.equal(findHotel('Confirmed: Hotel Avenida Palace, Lisbon'), 'Hotel Avenida Palace');
  assert.equal(findHotel('Seat 12A, gate B4'), null);
});

test('nothing usable, and input bounds', () => {
  assert.equal(parseConfirmation('Thanks for your order of 2 socks.', NOW), null);
  assert.equal(parseConfirmation('Flight CDG to LIS, date to be confirmed', NOW), null);
  assert.equal(normalizeConfirmationText('short'), null);
  assert.equal(normalizeConfirmationText('x'.repeat(5001)), null);
  assert.equal(normalizeConfirmationText(42), null);
});
