import mongoose, { Schema, Document } from 'mongoose';

export interface IUser extends Document {
  email: string;
  google_id?: string;
  full_name?: string;
  avatar_url?: string;
  // firstName/lastName/dob/homebase are real, actively-used fields (see profile.tsx) kept by
  // the top-level strict:false below rather than declared in the schema — typed here so
  // queries can read them.
  firstName?: string;
  lastName?: string;
  dob?: string;
  homebase?: string;
  preferences: {
    dietary?: string[];
    budget?: string;
    currency?: string;
    dateFormat?: string;
    activityLevel?: string;
    foodGenres?: string[];
    activityGenres?: string[];
    eventGenres?: string[];
    // "HH:mm", 24h — earliest this user would eat that meal. Shifts the lunch/dinner windows
    // used both for recommendation category-filtering (isMealWindow) and trip free-slot
    // labeling/splitting (labelFreeSlot, expandSlotForProposals) — see lib/place-matching.ts's
    // getMealWindows, the single source of truth. Undefined = today's fixed defaults.
    earliestLunchTime?: string;
    earliestDinnerTime?: string;
    // Free-window nudges (hooks/useSlotNudges.ts). Undefined = on; only an explicit false turns
    // them off (Profile → Free-time reminders).
    slotNudges?: boolean;
  };
  // Circles that can see this user's homebase as a standing "lives here" presence signal —
  // separate from any specific trip. Empty by default (private); opt-in only, editable
  // anytime from Profile. Formally declared (not left to strict:false) because it's read via
  // direct property access in GET /api/friends-nearby — this project was already burned once
  // by an undeclared field that stored fine but returned undefined on direct access.
  homebaseSharedCircles: string[];
  freeTimeSharedCircles: string[];
  // Premium: the user's own circles, by name (lib/circles.ts). Kept, but hidden and inert,
  // while Premium has lapsed.
  customCircles: string[];
  // Set when the user finishes onboarding (hooks/useAuth.tsx completeOnboarding), so signing
  // in again skips it — see lib/onboarding-status.ts.
  onboardingCompletedAt?: Date;
  // Free plan's monthly Claude allowance (lib/ai-quota.ts): the UTC month and uses in it.
  aiMonth?: string;
  aiCount?: number;
  // Expo push token for this user's current device, registered client-side via
  // lib/push-token.ts (expo-notifications) and stored through the dedicated
  // POST /api/users/me/push-token endpoint below — deliberately not folded into the general
  // PUT /api/users/:id update path. Formally declared for the same "direct property access"
  // reason as homebaseSharedCircles above (server.ts reads user.expoPushToken directly when
  // sending a push, see POST /api/friend-requests and POST /api/trips/:tripId/events).
  // Single device only for now (last-registered token wins) — multi-device fanout is a
  // follow-up, not needed for this build.
  expoPushToken?: string;
  // This user's random 256-bit AES data key, wrapped (encrypted) under the server's master
  // key (see lib/field-encryption.ts / ENCRYPTION_MASTER_KEY) and stored as opaque ciphertext
  // — never the raw key. Generated lazily on first write of an encrypted field (an Event this
  // user created — see getOrCreateUserDataKey in server.ts), not at account creation, so
  // existing users are unaffected until they actually create/edit an event. Absent entirely
  // for a user who has never triggered that path, or for every user if ENCRYPTION_MASTER_KEY
  // isn't configured at all.
  encryptedDataKey?: string;
  // Server-observed "last time this user's app opened trip auto-discovery counted as caught
  // up" timestamp — see docs/auto-trip-discovery-plan.md Part B. Written only by
  // POST /api/users/me/app-access (never by the generic PUT /api/users/:id — deliberately
  // NOT in USER_UPDATABLE_FIELDS below, since this is a fact the server observes, not a
  // client-editable preference), and read client-side to gate the ~weekly proactive
  // calendar-scan trigger. A real Mongo field rather than an AsyncStorage flag specifically so
  // it survives a reinstall/new device and can double as a later engagement/retention signal
  // (not built here — see the changelog entry for this feature).
  lastAppAccess?: Date;
  // Manual/entitlement subscription state (see docs/monetization-strategy.md's "Rough backend
  // sketch" and "Finalized decisions" sections). Formally declared — same "direct property
  // access" reasoning as homebaseSharedCircles/expoPushToken/lastAppAccess above — because
  // the entitlement check in POST /api/trips (server.ts) reads user.subscription?.tier/status
  // directly. Deliberately NOT in USER_UPDATABLE_FIELDS (server.ts): a client must never be
  // able to PUT itself into premium via PUT /api/users/:id. Written only by the admin-token-
  // gated PUT /admin/api/users/:id/subscription route until real payment-processor
  // integration (RevenueCat webhooks per the doc above) replaces that manual lever — that
  // integration is explicitly out of scope for this pass. `status` includes 'grace_period'
  // now (even though nothing sets it yet) so the entitlement check's enum doesn't need a
  // migration once billing-retry webhooks exist.
  subscription?: {
    tier: 'free' | 'premium';
    status: 'active' | 'grace_period' | 'canceled' | 'expired';
    platform?: 'ios' | 'android' | 'web';
    currentPeriodEnd?: Date;
    // Provenance + RevenueCat bookkeeping (POST /api/webhooks/revenuecat, lib/revenuecat-events.ts):
    // who last wrote this, which store product, and the RevenueCat event clock used to drop
    // out-of-order webhook retries.
    source?: 'admin' | 'revenuecat';
    productId?: string;
    lastEventAt?: Date;
  };
}

const UserSchema = new Schema<IUser>({
  email: { type: String, required: true, unique: true },
  google_id: { type: String, unique: true, sparse: true },
  full_name: { type: String },
  avatar_url: { type: String },
  preferences: {
    dietary: [{ type: String }],
    budget: { type: String },
    currency: { type: String },
    dateFormat: { type: String },
    activityLevel: { type: String },
    foodGenres: [{ type: String }],
    activityGenres: [{ type: String }],
    eventGenres: [{ type: String }],
    earliestLunchTime: { type: String },
    earliestDinnerTime: { type: String },
    slotNudges: { type: Boolean },
  },
  homebaseSharedCircles: { type: [String], default: [] },
  // Circles allowed to see *when* this user is free on a trip (mutual free windows,
  // docs/differentiation-plan.md D3). Separate from, and more sensitive than, where they are —
  // so empty (off) by default, and both people must share with each other to see anything.
  freeTimeSharedCircles: { type: [String], default: [] },
  customCircles: { type: [String], default: [] },
  // "Say it" box usage for the free plan's daily limit (POST /api/recommendations/interpret):
  // the UTC day and how many interpretations that day. A count only — the text is never stored.
  onboardingCompletedAt: { type: Date },
  aiMonth: { type: String },
  aiCount: { type: Number, default: 0 },
  expoPushToken: { type: String },
  encryptedDataKey: { type: String },
  lastAppAccess: { type: Date },
  subscription: {
    tier: { type: String, enum: ['free', 'premium'], default: 'free' },
    status: { type: String, enum: ['active', 'grace_period', 'canceled', 'expired'], default: 'active' },
    platform: { type: String, enum: ['ios', 'android', 'web'] },
    currentPeriodEnd: { type: Date },
    source: { type: String, enum: ['admin', 'revenuecat'] },
    productId: { type: String },
    lastEventAt: { type: Date }
  }
}, { timestamps: true, strict: false }); // strict: false only needed now for top-level ad hoc fields (firstName, homebase, etc.) — preferences.* is fully declared above

export default (mongoose.models.User as mongoose.Model<IUser>) || mongoose.model<IUser>('User', UserSchema);
