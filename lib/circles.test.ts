import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CIRCLES, MAX_CUSTOM_CIRCLES, circleNameError, inactiveCircles, normalizeCircleName,
  renameInList, visibleCircles, withoutInactiveCircles,
} from './circles';

const premium = { tier: 'premium' as const, status: 'active' as const };
const lapsed = { tier: 'premium' as const, status: 'expired' as const };

test('normalizeCircleName trims, collapses spaces and rejects non-strings', () => {
  assert.equal(normalizeCircleName('  Book   club '), 'Book club');
  assert.equal(normalizeCircleName('   '), null);
  assert.equal(normalizeCircleName(42), null);
});

test('circleNameError covers empty, long, reserved, duplicate and the limit', () => {
  assert.equal(circleNameError('Book club', []), null);
  assert.match(circleNameError(null, [])!, /name/);
  assert.match(circleNameError('x'.repeat(31), [])!, /under/);
  assert.match(circleNameError('all', [])!, /All/);
  assert.match(circleNameError('work', [])!, /built-in/);
  assert.match(circleNameError('BOOK CLUB', ['Book club'])!, /already have/);
  const full = Array.from({ length: MAX_CUSTOM_CIRCLES }, (_, i) => `C${i}`);
  assert.match(circleNameError('One more', full)!, /up to 5/);
});

test('renaming may keep the same name in a different case, and is not limited by the cap', () => {
  const full = ['Book club', 'Climbing', 'Choir', 'Neighbours', 'Alumni'];
  assert.equal(circleNameError('BOOK CLUB', full, 'Book club'), null);
  assert.equal(circleNameError('Readers', full, 'Book club'), null);
  assert.match(circleNameError('Climbing', full, 'Book club')!, /already have/);
});

test('custom circles are visible and active only while Premium', () => {
  assert.deepEqual(visibleCircles({ customCircles: ['Book club'], subscription: premium }), [...DEFAULT_CIRCLES, 'Book club']);
  assert.deepEqual(visibleCircles({ customCircles: ['Book club'], subscription: lapsed }), DEFAULT_CIRCLES);
  assert.deepEqual(visibleCircles(null), DEFAULT_CIRCLES);
  assert.deepEqual([...inactiveCircles({ customCircles: ['Book club'], subscription: lapsed })], ['Book club']);
  assert.equal(inactiveCircles({ customCircles: ['Book club'], subscription: premium }).size, 0);
});

test('withoutInactiveCircles drops only the lapsed custom circles', () => {
  const owner = { customCircles: ['Book club'], subscription: lapsed };
  assert.deepEqual(withoutInactiveCircles(['Work', 'Book club', 'Legacy tag'], owner), ['Work', 'Legacy tag']);
  assert.deepEqual(withoutInactiveCircles(['Work', 'Book club'], { ...owner, subscription: premium }), ['Work', 'Book club']);
  assert.deepEqual(withoutInactiveCircles(undefined, owner), []);
});

test('renameInList renames, removes, and never duplicates', () => {
  assert.deepEqual(renameInList(['Work', 'Book club'], 'Book club', 'Readers'), ['Work', 'Readers']);
  assert.deepEqual(renameInList(['Work', 'Book club'], 'Book club', null), ['Work']);
  assert.deepEqual(renameInList(['Readers', 'Book club'], 'Book club', 'Readers'), ['Readers']);
  assert.deepEqual(renameInList(null, 'x', 'y'), []);
});
