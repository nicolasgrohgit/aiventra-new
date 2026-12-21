// The signed-in user as the app holds it: the server's profile (models/User.ts, with
// server-computed `tripQuota`) plus the few client-side fields the offline login fallback and
// older cached profiles carry. Dates arrive as ISO strings over JSON.
import type { SubscriptionState } from './subscription';
import type { TripQuota } from './trip-quota';

export interface UserPreferences {
  dietary?: string[];
  budget?: string;
  currency?: string;
  dateFormat?: string;
  activityLevel?: string;
  foodGenres?: string[];
  activityGenres?: string[];
  eventGenres?: string[];
  earliestLunchTime?: string;
  earliestDinnerTime?: string;
  slotNudges?: boolean;
}

export interface AppUser {
  _id?: string;
  id?: string;
  email?: string;
  name?: string;
  full_name?: string;
  firstName?: string;
  lastName?: string;
  dob?: string;
  avatar_url?: string;
  avatarUrl?: string;
  homebase?: string;
  homebaseSharedCircles?: string[];
  freeTimeSharedCircles?: string[];
  // Premium: the user's own circles, by name (lib/circles.ts).
  customCircles?: string[];
  preferences?: UserPreferences;
  onboardingCompletedAt?: string;
  lastAppAccess?: string;
  subscription?: SubscriptionState & { source?: string; productId?: string };
  tripQuota?: TripQuota;
}

/** Login payload for the dev-only email sign-in (and its offline fallback). */
export interface LoginInput {
  name: string;
  email: string;
  homebase?: string;
  preferences?: UserPreferences;
}
