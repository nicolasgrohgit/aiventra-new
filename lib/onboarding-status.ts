// Has this account already been through onboarding? Decided from the server's user record, so
// it survives logout, a reinstall, or signing in on a new phone — the local
// `@hasCompletedOnboarding` flag alone is wiped on logout (hooks/useAuth.tsx).
//
// Since 0.0.46 completeOnboarding stamps `onboardingCompletedAt` on the account. Accounts that
// onboarded before that have no stamp, so fall back to: are the taste lists still exactly the
// starting ones server.ts's defaultPreferences() gives every new account? Onboarding always
// overwrites them (the vibe picker requires at least one pick), so anything else means the user
// already chose their own.

type GenreKey = 'foodGenres' | 'activityGenres' | 'eventGenres';

const DEFAULT_GENRES: Record<GenreKey, string[]> = {
  foodGenres: ['Italian', 'French'],
  activityGenres: ['Walking Tours', 'Museums'],
  eventGenres: ['Concerts', 'Comedy Shows'],
};

function sameList(a: unknown, b: string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const sorted = [...a].map(String).sort();
  const expected = [...b].sort();
  return sorted.every((v, i) => v === expected[i]);
}

export interface OnboardingStatusUser {
  onboardingCompletedAt?: unknown;
  preferences?: Partial<Record<GenreKey, unknown>>;
}

export function hasFinishedOnboarding(user: OnboardingStatusUser | null | undefined): boolean {
  if (!user) return false;
  if (user.onboardingCompletedAt) return true;
  const prefs = user.preferences;
  if (!prefs) return false;
  return (Object.keys(DEFAULT_GENRES) as GenreKey[]).some((key) =>
    Array.isArray(prefs[key]) && !sameList(prefs[key], DEFAULT_GENRES[key])
  );
}
