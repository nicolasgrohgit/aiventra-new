import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeForNotification } from './notification-routes';

test('overlap and invite notifications open the trip', () => {
  assert.deepEqual(routeForNotification({ type: 'trip_overlap', tripId: 't1' }), { pathname: '/(tabs)/trips', params: { focusTripId: 't1' } });
  assert.deepEqual(routeForNotification({ type: 'event_invite', tripId: 't2', eventId: 'e' }), { pathname: '/(tabs)/trips', params: { focusTripId: 't2' } });
  assert.deepEqual(routeForNotification({ type: 'trip_overlap', friendUserId: 'u' }), { pathname: '/(tabs)/social' });
});

test('a free-window nudge opens suggestions for that window', () => {
  const r = routeForNotification({
    type: 'slot_nudge', start: '2026-12-01T18:00:00.000Z', end: '2026-12-01T19:30:00.000Z',
    tripId: 't1', cityContext: 'Lisbon', lat: 38.7, lng: -9.1,
  });
  assert.deepEqual(r, {
    pathname: '/recommendation',
    params: { duration: '90', start: '2026-12-01T18:00:00.000Z', end: '2026-12-01T19:30:00.000Z', tripId: 't1', cityContext: 'Lisbon', lat: '38.7', lng: '-9.1' },
  });
  assert.deepEqual(routeForNotification({ type: 'slot_nudge', start: 'x', end: 'y' }), { pathname: '/(tabs)' });
});

test('unknown or malformed data goes nowhere', () => {
  assert.equal(routeForNotification(null), null);
  assert.equal(routeForNotification('x'), null);
  assert.equal(routeForNotification({ type: 'something_new' }), null);
  assert.deepEqual(routeForNotification({ type: 'friend_request' }), { pathname: '/(tabs)/social' });
});
