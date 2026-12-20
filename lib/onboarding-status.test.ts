import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasFinishedOnboarding } from './onboarding-status';

const defaults = {
  budget: '30-50',
  foodGenres: ['Italian', 'French'],
  activityGenres: ['Walking Tours', 'Museums'],
  eventGenres: ['Concerts', 'Comedy Shows'],
};

test('no user means not onboarded', () => {
  assert.equal(hasFinishedOnboarding(null), false);
});

test('a brand-new account with the starting preferences is not onboarded', () => {
  assert.equal(hasFinishedOnboarding({ preferences: defaults }), false);
});

test('same defaults in a different order still count as untouched', () => {
  assert.equal(hasFinishedOnboarding({
    preferences: { ...defaults, foodGenres: ['French', 'Italian'] },
  }), false);
});

test('the explicit stamp wins', () => {
  assert.equal(hasFinishedOnboarding({ onboardingCompletedAt: '2026-12-20T10:00:00Z', preferences: defaults }), true);
});

test('an older account whose tastes were changed by onboarding counts as onboarded', () => {
  assert.equal(hasFinishedOnboarding({
    preferences: { foodGenres: ['Japanese', 'Thai'], activityGenres: [], eventGenres: [] },
  }), true);
});

test('onboarding that sent only some lists still counts', () => {
  assert.equal(hasFinishedOnboarding({
    preferences: { ...defaults, eventGenres: ['Festivals'] },
  }), true);
});

test('no preferences at all is not onboarded', () => {
  assert.equal(hasFinishedOnboarding({ email: 'x' }), false);
});
