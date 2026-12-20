import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidTimeZone, pickCityTimezone, TimezoneCandidate } from './timezones';

// What Open-Meteo actually returns for "San Francisco, United States" (top 3), plus others
// sharing the name.
const sanFranciscos: TimezoneCandidate[] = [
  { name: 'San Francisco', country: 'United States', latitude: 37.77, longitude: -122.42, timezone: 'America/Los_Angeles' },
  { name: 'San Francisco', country: 'United States', latitude: 37.6, longitude: -105.3, timezone: 'America/Denver' },
  { name: 'San Francisco Coacalco', country: 'Mexico', latitude: 19.63, longitude: -99.09, timezone: 'America/Mexico_City' },
  { name: 'San Francisco', country: 'Philippines', latitude: 8.5, longitude: 125.97, timezone: 'Asia/Manila' },
];

test('isValidTimeZone accepts real IANA zones only', () => {
  assert.equal(isValidTimeZone('America/Los_Angeles'), true);
  assert.equal(isValidTimeZone('Mars/Olympus_Mons'), false);
  assert.equal(isValidTimeZone(''), false);
  assert.equal(isValidTimeZone(undefined), false);
});

test('San Francisco, United States resolves to Pacific time', () => {
  assert.equal(pickCityTimezone(sanFranciscos, 'San Francisco, United States'), 'America/Los_Angeles');
});

test('the country in the destination picks between same-name places', () => {
  assert.equal(pickCityTimezone(sanFranciscos, 'San Francisco, Philippines'), 'Asia/Manila');
});

test('the trip city coordinates win over result order', () => {
  // Coordinates of San Francisco, Colorado.
  assert.equal(pickCityTimezone(sanFranciscos, 'San Francisco, United States', { lat: 37.6, lng: -105.3 }), 'America/Denver');
});

test('falls back to the first result when nothing matches the name', () => {
  assert.equal(pickCityTimezone(sanFranciscos, 'Frisco'), 'America/Los_Angeles');
});

test('results without a usable zone are ignored; none at all gives null', () => {
  const noZone = sanFranciscos.map(c => ({ ...c, timezone: undefined }));
  assert.equal(pickCityTimezone(noZone, 'San Francisco, United States'), null);
  assert.equal(pickCityTimezone([], 'Anywhere'), null);
  assert.equal(
    pickCityTimezone([{ ...sanFranciscos[0], timezone: 'Not/AZone' }, sanFranciscos[3]], 'San Francisco, United States'),
    'Asia/Manila'
  );
});
