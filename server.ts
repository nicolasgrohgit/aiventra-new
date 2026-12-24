// Must stay the first import: Sentry has to load before the modules it instruments.
import './instrument';
import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import rateLimit from 'express-rate-limit';
import pino from 'pino';
import pinoHttp from 'pino-http';
import * as Sentry from '@sentry/node';
import mongoose, { type PipelineStage } from 'mongoose';
import type { Logger } from 'pino';
import connectToDatabase from './lib/mongodb';
import {
  isMealWindow, flattenPreferenceTags, buildCityDurationMatchStage, buildCityDurationQuery,
  buildGeoNearStage, resolveAnchorForDate, escapeRegExp, cityNeedle, tieredShuffle,
  SOURCE_RANK_BONUS, DEFAULT_MAX_DISTANCE_KM, resolveSearchRadiusKm, GeoPoint
} from './lib/place-matching';
import { guessTimezoneForCity } from './lib/timezones';
import { encryptWithKey, decryptWithKey, isEncryptedValue } from './lib/field-encryption';
import { getOrCreateUserDataKey, getUserDataKeyIfExists } from './lib/user-data-key';
import User, { type IUser } from './models/User';
import Trip, { type ITrip } from './models/Trip';
import Contact from './models/Contact';
import Event, { PopulatedEventCreator } from './models/Event';
import FriendRequest from './models/FriendRequest';
import Place from './models/Place';
import Suggestion from './models/Suggestion';
import TripCreationEvent from './models/TripCreationEvent';
import AccountDeletionRequest from './models/AccountDeletionRequest';
import { ensurePlacesForCity, refreshNearbyPlacesLive } from './lib/places-population';
import { fetchFreshPhotoRef } from './lib/google-places-client';
import { getTripQuotaForUser, isPremiumEntitled, getMonthlyTripCap, setMonthlyTripCap, getCurrentMonthBoundaries } from './lib/trip-quota';
import { summarizeSubscriptions, parseTripCap, MAX_MONTHLY_TRIP_CAP } from './lib/subscription';
import { DEFAULT_CIRCLES, type CircleOwner, circleNameError, normalizeCircleName, renameInList, withoutInactiveCircles } from './lib/circles';
import { mapRevenueCatEvent, resolveOdysUserId } from './lib/revenuecat-events';
import { searchCities } from './lib/geocoding';
import { sendPushNotification } from './lib/push-notifications';
import { sendMail } from './lib/mailer';
import {
  buildAccountDeletionPlan, isObjectIdString, isValidDeletionRequestEmail, normalizeDeletionRequestEmail, DeletionModel,
  ACCOUNT_GONE_ERROR,
} from './lib/account-deletion';
import { quotaCarryoverKey, carryoverRowCount } from './lib/quota-carryover';
import { deleteRevenueCatCustomer } from './lib/revenuecat-customer';
import QuotaCarryover from './models/QuotaCarryover';
import { parseFeedbackKind, sanitizeFeedbackContext } from './lib/feedback';
import {
  findTripOverlaps, overlapMessage, overlapNotificationKey, sharesWith, visiblePresence, type PresenceTrip, type PresenceUser
} from './lib/presence-overlap';
import {
  freeTimeVisibleBetween, intersectWindows, minutesOf, parseFreeWindowsPayload, serializeWindows, windowKey,
  MUTUAL_PUSH_MIN_MINUTES, type TimeWindow
} from './lib/window-overlap';
import { interpretVibe, normalizeVibeText, vibeClient } from './lib/vibe-interpreter';
import { AI_FREE_MONTHLY_LIMIT, aiUsesRemaining, reserveAiUse, releaseAiUse } from './lib/ai-quota';
import { isCompleteParse, normalizeConfirmationText, parseConfirmation } from './lib/confirmation-parser';
import { confirmationClient, interpretConfirmationWithClaude } from './lib/confirmation-interpreter';
import { errorSummary } from './lib/errors';

dotenv.config({ quiet: true });

// Sentry is initialised in ./instrument (first import above), inert until SENTRY_DSN is set.

// Authorization is a live bearer token — never let it reach a log sink verbatim. Security
// review ahead of the GCP migration found this logged in full in server.log's request lines
// (pino-http's default req serializer includes every header); harmless-ish while that file
// only exists on this laptop, but Cloud Run ships request logs straight into Google Cloud
// Logging, readable by anyone with a Logging/Viewer role on the project — a much bigger
// exposure for a real user's session token. redact must live on the pino instance itself
// (pino-http forwards to whichever logger it's given, but redaction happens in pino's own
// serialization pipeline, not as a pino-http-level option).
const logger = pino({ level: process.env.LOG_LEVEL || 'info', redact: ['req.headers.authorization'] });

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required to start the server.');
}

// Google Sign-In, added alongside the existing email-only login (POST /api/auth/login) rather
// than replacing it — no migration needed for already-registered accounts, and lets testing
// with quick throwaway Google accounts happen without touching the existing flow at all. Not a
// required env var (unlike JWT_SECRET): the /api/auth/google route below fails closed with a
// clear 503 if it's unset, rather than the server refusing to start, so an environment that
// hasn't configured Google Sign-In yet is otherwise unaffected. This is the "Web application"
// type OAuth Client ID from Google Cloud Console (see docs/self-hosted-mongo-ops.md's sibling
// migration docs for the project) — safe to be non-secret/public, unlike a client *secret*,
// which this flow never needs since it only ever verifies an ID token, not the auth-code
// exchange a client secret would gate.
const GOOGLE_WEB_CLIENT_ID = process.env.GOOGLE_WEB_CLIENT_ID;
const googleOAuthClient = new OAuth2Client(GOOGLE_WEB_CLIENT_ID);

// POST /api/auth/login hands out a session for whatever email address is typed: no password,
// no verification, so anyone could sign in as anyone. Retired now that Google Sign-In works on
// Android (2026-12-18) — it answers 410 unless ALLOW_EMAIL_LOGIN=true, which is only for a
// local dev backend (Expo Go can't run native Google Sign-In). Never set it on Cloud Run.
const ALLOW_EMAIL_LOGIN = process.env.ALLOW_EMAIL_LOGIN === 'true';

const app = express();
const port = process.env.PORT || 3000;

// Both the current cloudflared tunnel and the planned Cloud Run deployment put exactly one
// reverse proxy hop in front of this app — without this, Express's req.ip (what
// express-rate-limit keys on below) resolves to that proxy's own address, not the real
// client's, so every requester gets bucketed under the same key. `1` trusts only the
// first hop's X-Forwarded-For entry (the proxy's own, not further attacker-supplied hops
// prepended before it) — the correct setting for exactly one trusted proxy in the chain.
app.set('trust proxy', 1);

// Cheap insurance across the whole app — generous enough to never bother a real client,
// there specifically to blunt scripted abuse now that the app is reachable over the public
// beta tunnel, not just localhost. The two concrete enumeration/brute-force vectors from the
// security audit (POST /api/auth/login handing out a session from an email alone with no
// password, and POST /api/friend-requests distinguishing "no account" via a 404) get their
// own much stricter limiter below, applied on top of this one.
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false
});
app.use(globalLimiter);

const strictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

// For the /admin/api/* routes: the shared-secret check has no account to lock out, so
// throttling is the brute-force defense — but only *failed* attempts need throttling.
// strictLimiter counted every call, so a single admin page load (several requests) burned
// through its 10-per-15-min budget almost immediately. skipSuccessfulRequests keeps the
// same 10-failures ceiling on token guessing while letting a valid token use the page freely.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

app.use(cors());
app.use(express.json());
// Local-only admin tool for curating vetted places (see /admin/api/places below). Was
// "no auth by design" — that assumption didn't survive the beta tunnel making this
// internet-reachable; the /admin/api/places routes below now require ADMIN_TOKEN (see
// requireAdminToken). admin.html itself still can't be gated at this express.static level
// without restructuring, but it's inert without a valid token either way now that the API
// routes it calls are locked down — it prompts for the token client-side and sends it as a
// header on every admin API call it makes.
app.use(express.static('public'));
app.use(pinoHttp({
  logger,
  // Attaches userId to the request log once auth middleware has run, so every log line
  // for an authenticated request is traceable back to who made it.
  customProps: (req) => ({ userId: (req as AuthedRequest).userId })
}));

// Initialize MongoDB connection. Deliberately not awaited before app.listen() below, so the
// startup probe and /health answer at once; requireDatabaseReady (registered after /health
// further down) makes the other routes wait for it instead.
let dbConnectionReady = false;
const dbConnection = connectToDatabase()
  .then(() => {
    dbConnectionReady = true;
    logger.info('Connected to MongoDB database successfully.');
  })
  .catch((err) => logger.error({ err }, 'MongoDB connection error'));

// Cold-start gate: Mongoose's `bufferCommands: false` (lib/mongodb.ts) makes any query issued
// before the connection above resolves throw, which every route would turn into an opaque 500.
// A request that arrives in that window waits for the connection, up to DB_READY_WAIT_MS, so
// the user who woke the instance (e.g. the first sign-in of the morning, landing ~0.1s before
// Mongo connected) just sees a slightly slower response instead of an error. Only if the
// connection is still not up after the wait does it answer a retryable 503 + Retry-After.
// Registered after the /health route so startup probes are never gated on Mongo. Once
// dbConnectionReady is true this is a single boolean read per request.
const DB_READY_WAIT_MS = 15_000;
async function requireDatabaseReady(_req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!dbConnectionReady) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([dbConnection, new Promise((resolve) => { timer = setTimeout(resolve, DB_READY_WAIT_MS); })]);
    clearTimeout(timer);
  }
  if (dbConnectionReady) {
    return next();
  }
  res.set('Retry-After', '5');
  res.status(503).json({ error: 'Server is starting up, please try again shortly.' });
}

// Every protected route trusts req.userId (set here from a verified token) instead of
// any userId a client sends in a query string or body — that's what actually stops one
// user from reading/writing another user's data by just changing an id.
interface AuthedRequest extends express.Request {
  userId?: string;
}

// A signature check alone would keep a deleted account's 30-day token working until it
// expired, so the user behind the token must also still exist. Positive answers are cached per
// instance for a minute (one indexed lookup per user per minute, not per request); deleting
// on this instance evicts at once, other instances within USER_EXISTS_TTL_MS.
const USER_EXISTS_TTL_MS = 60_000;
const userExistsCache = new Map<string, number>();

function forgetUserExists(userId: string) {
  userExistsCache.delete(userId);
}

async function userStillExists(userId: string): Promise<boolean> {
  const checkedAt = userExistsCache.get(userId);
  if (checkedAt && Date.now() - checkedAt < USER_EXISTS_TTL_MS) return true;
  if (!isObjectIdString(userId)) return false;
  const exists = !!(await User.exists({ _id: userId }));
  if (exists) {
    if (userExistsCache.size > 10_000) userExistsCache.clear();
    userExistsCache.set(userId, Date.now());
  } else {
    userExistsCache.delete(userId);
  }
  return exists;
}

async function authenticate(req: AuthedRequest, res: express.Response, next: express.NextFunction) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing authentication token' });
  }
  let userId: string;
  try {
    const payload = jwt.verify(token, JWT_SECRET as string) as { userId: string };
    userId = payload.userId;
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  try {
    if (!(await userStillExists(userId))) {
      // The app signs out on this exact code (lib/account-deletion.ts, isAccountGoneResponse).
      return res.status(401).json({ error: ACCOUNT_GONE_ERROR });
    }
  } catch (error) {
    reportError(error, req, 'session user lookup failed');
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }
  req.userId = userId;
  next();
}

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
// Shared secret RevenueCat sends as the Authorization header on every webhook (configured in
// RevenueCat → Integrations → Webhooks, see docs/play-beta-setup.md step 5). Unset = the
// webhook endpoint refuses everything (fails closed, like ADMIN_TOKEN).
const REVENUECAT_WEBHOOK_SECRET = process.env.REVENUECAT_WEBHOOK_SECRET;

// Plain !== leaks how many leading bytes matched via response-time differences (a textbook
// timing side-channel) — low-stakes while this only sits behind an unguessable tunnel
// subdomain, worth closing before it sits at a stable, public Cloud Run URL instead.
// timingSafeEqual throws on a byteLength mismatch rather than returning false, so length is
// checked first; that early return does leak the correct token's length, but a length alone
// (unlike a byte-by-byte match signal) isn't something an attacker can incrementally exploit
// to recover the token's content.
function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Shared-secret gate for the /admin/api/places routes (see the express.static comment above).
// Deliberately not JWT/`authenticate` — this is a single ops tool for curating vetted places,
// not a per-user resource, so a single shared token compared header-to-env-var is the right
// weight of protection, not a second full auth system. `admin.html`'s own JS prompts for this
// token and echoes it back on every admin API call (see public/admin.html) — this is what
// actually stops that page from being useful to anyone who doesn't have the token, since the
// page itself can't be gated at the express.static level without restructuring. Every route
// using this also goes through adminLimiter (see its call sites below) — this shared-secret
// check has no per-user account to lock out, so throttling attempts is the only brute-force
// defense available.
function requireAdminToken(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!ADMIN_TOKEN) {
    // Fails closed, not open: an unset ADMIN_TOKEN disables the admin API entirely rather
    // than falling back to "no check" (which is exactly the bug this middleware exists to fix).
    return res.status(503).json({ error: 'Admin API is disabled: ADMIN_TOKEN is not configured on the server.' });
  }
  const provided = req.headers['x-admin-token'];
  if (typeof provided !== 'string' || !timingSafeStringEqual(provided, ADMIN_TOKEN)) {
    return res.status(401).json({ error: 'Invalid or missing admin token' });
  }
  next();
}

// Routes catch and respond to their own errors (rather than calling next(err)), so
// Express's default/Sentry error-handling middleware never sees them — this is what
// actually gets a 500 into the logs and into Sentry (when configured) instead of vanishing.
function reportError(err: unknown, req: AuthedRequest, message: string) {
  req.log.error({ err }, message);
  if (process.env.SENTRY_DSN) {
    Sentry.captureException(err);
  }
}

// Places carry `photoRef` (a Google Photo resource name, e.g. "places/xxx/photos/yyy") through
// the aggregation project stages above so GET /api/places/:id/photo below can look it up — but
// the raw resource name has no legitimate client use (only "does a photo exist, so is it worth
// requesting the proxy thumbnail" does), so this is the one place it gets collapsed to a
// boolean before crossing the wire, on every recommendation response.
// Takes Mongoose documents or plain aggregation rows.
function stripPhotoRef(places: object[]): Record<string, unknown>[] {
  return places.map((p) => {
    const plain = 'toObject' in p && typeof p.toObject === 'function' ? p.toObject() : p;
    const { photoRef, ...rest } = plain as Record<string, unknown>;
    return { ...rest, hasPhoto: !!photoRef };
  });
}

app.get('/health', (_req: express.Request, res: express.Response) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// Everything registered below this needs the database; /health above is intentionally
// registered before this gate so it always reflects the process being up, not Mongo.
app.use(requireDatabaseReady);

// Every :tripId is a Mongo ObjectId. Anything else (e.g. the app's local `mock_…` id for a trip
// whose create hasn't come back yet) can't be a trip of yours, so answer 404 here rather than
// letting Mongoose throw a CastError that surfaces as a 500 and a Sentry issue.
app.param('tripId', (req, res, next, tripId) => {
  if (!mongoose.isValidObjectId(tripId)) return res.status(404).json({ error: 'Trip not found' });
  next();
});

// REST API Endpoints

// Shared between POST /api/auth/login and POST /api/auth/google — both create a brand-new
// User with the same starting preferences when no account exists yet for that identity.
function defaultPreferences() {
  return {
    budget: '30-50',
    currency: 'USD',
    dateFormat: 'MM/DD/YYYY',
    activityLevel: 'Medium',
    dietary: [],
    foodGenres: ['Italian', 'French'],
    activityGenres: ['Walking Tours', 'Museums'],
    eventGenres: ['Concerts', 'Comedy Shows']
  };
}

// 1. Auth & Profiles
app.post('/api/auth/login', strictLimiter, async (req: AuthedRequest, res: express.Response) => {
  if (!ALLOW_EMAIL_LOGIN) {
    return res.status(410).json({
      error: 'Email sign-in has been retired. Please use Continue with Google.',
      code: 'EMAIL_LOGIN_DISABLED',
    });
  }
  try {
    const { email, name, firstName, lastName, dob, homebase, avatarUrl, preferences } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    let user = await User.findOne({ email });
    const isNewUser = !user;
    if (!user) {
      // Create user with provided details or default values
      user = await User.create({
        email,
        full_name: name || `${firstName || ''} ${lastName || ''}`.trim(),
        avatar_url: avatarUrl || `https://i.pravatar.cc/150?u=${email}`,
        homebase: homebase || 'New York, USA',
        preferences: preferences || defaultPreferences(),
        // Save other custom fields since strict: false is active
        firstName: firstName || name?.split(' ')[0] || '',
        lastName: lastName || name?.split(' ')[1] || '',
        dob: dob || '1990-01-01'
      });
    }
    if (isNewUser) await applyQuotaCarryover(user, req.log);
    const token = jwt.sign({ userId: user._id.toString() }, JWT_SECRET as string, { expiresIn: '30d' });
    req.log.info({ event: 'user_login', userId: user._id.toString(), isNewUser }, 'user login');
    res.json({ user, token });
  } catch (error) {
    reportError(error, req, 'login failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Google Sign-In — added alongside POST /api/auth/login above, not replacing it (see
// GOOGLE_WEB_CLIENT_ID's own comment). The client sends only the Google-issued ID token; this
// route is the one place that ever verifies it (against Google's own public keys, via
// google-auth-library — never trusting a client-asserted email the way that's structurally
// impossible to avoid with the email-only login above, since there's no password/token to
// verify there at all). Matching-by-google_id-then-by-email (rather than google_id alone) is
// what links a Google sign-in to an already-registered email-only account instead of creating
// a confusing second, duplicate account for the same person.
app.post('/api/auth/google', strictLimiter, async (req: AuthedRequest, res: express.Response) => {
  try {
    if (!GOOGLE_WEB_CLIENT_ID) {
      return res.status(503).json({ error: 'Google Sign-In is not configured on the server.' });
    }
    const { idToken } = req.body;
    if (!idToken) {
      return res.status(400).json({ error: 'idToken is required' });
    }

    let payload;
    try {
      const ticket = await googleOAuthClient.verifyIdToken({ idToken, audience: GOOGLE_WEB_CLIENT_ID });
      payload = ticket.getPayload();
    } catch {
      return res.status(401).json({ error: 'Invalid Google token' });
    }
    if (!payload?.email || !payload.sub) {
      return res.status(401).json({ error: 'Invalid Google token' });
    }
    // The email is what links this sign-in to an existing account below, and what friends find
    // you by — so only trust it once Google itself has verified the address.
    if (payload.email_verified !== true) {
      return res.status(401).json({ error: 'Your Google account email is not verified.' });
    }
    const { sub: googleId, email } = payload;

    let user = await User.findOne({ google_id: googleId });
    const isNewUser = !user;
    if (!user) {
      user = await User.findOne({ email });
      if (user && !user.google_id) {
        // A returning email-only user signing in with Google for the first time — link
        // rather than create a second account for the same person.
        user.google_id = googleId;
        await user.save();
      }
    }
    if (!user) {
      user = await User.create({
        email,
        google_id: googleId,
        full_name: payload.name || email,
        avatar_url: payload.picture || `https://i.pravatar.cc/150?u=${email}`,
        homebase: 'New York, USA',
        preferences: defaultPreferences(),
        firstName: payload.given_name || payload.name?.split(' ')[0] || '',
        lastName: payload.family_name || payload.name?.split(' ')[1] || '',
        dob: '1990-01-01'
      });
      await applyQuotaCarryover(user, req.log);
    }

    const token = jwt.sign({ userId: user._id.toString() }, JWT_SECRET as string, { expiresIn: '30d' });
    req.log.info({ event: 'user_login', userId: user._id.toString(), isNewUser, provider: 'google' }, 'user login');
    res.json({ user, token });
  } catch (error) {
    reportError(error, req, 'google login failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/users/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    if (req.params.id !== req.userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Computed via the same shared function POST /api/trips gates against (lib/trip-quota.ts)
    // so the two can never report different numbers. See hooks/useAuth.tsx's
    // syncProfileFromServer (the client-side consumer) and app/(tabs)/trips.tsx (the display).
    const tripQuota = await getTripQuotaForUser(user);
    res.json({ ...user.toObject(), tripQuota });
  } catch (error) {
    reportError(error, req, 'get user failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Explicit allowlist, not `$set: req.body` — the schema is `strict: false` (see
// models/User.ts) specifically to allow ad hoc top-level fields like firstName/homebase, which
// means an unfiltered $set would let a client set ANY top-level field on their own account,
// including ones that don't exist yet (a real privilege-escalation vector the moment a role/
// isAdmin-type field is ever added). Covers every field the real client callers actually send
// (verified against hooks/useAuth.tsx's completeOnboarding/updatePreferences/updateUser and
// every updateUser(...) call site in app/onboarding.tsx and app/(tabs)/profile.tsx): profile
// edits (firstName, lastName, dob, name, homebase), the homebase-sharing toggle
// (homebaseSharedCircles), the avatar picker (avatarUrl — a client-side base64 data URI, see
// lib/avatar.ts, deliberately camelCase and distinct from the snake_case `avatar_url` set at
// account creation in POST /api/auth/login), and preferences (onboarding + the Profile tab's
// preference pills). Mirrors the same explicit-allowlist pattern already used in
// POST /api/trips / PUT /api/trips/:id above.
// `email` is deliberately NOT here: it comes from Google Sign-In and is the account's identity
// (POST /api/auth/google links by it, friend requests look people up by it). If it were
// editable, someone could set theirs to another person's address before that person signs up,
// and the other person's first Google sign-in would be linked into the wrong account.
const USER_UPDATABLE_FIELDS = [
  'firstName', 'lastName', 'name', 'dob', 'homebase',
  'homebaseSharedCircles', 'freeTimeSharedCircles', 'avatarUrl', 'preferences',
  'onboardingCompletedAt'
] as const;

app.put('/api/users/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    if (req.params.id !== req.userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const updateData: Record<string, unknown> = {};
    for (const field of USER_UPDATABLE_FIELDS) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $set: updateData },
      { new: true, runValidators: true }
    );
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Stopped sharing free time with everyone: drop the stored windows rather than just hiding
    // them, so nothing about when they're free stays on the server.
    if (Array.isArray(req.body.freeTimeSharedCircles) && req.body.freeTimeSharedCircles.length === 0) {
      await Trip.updateMany({ user_id: req.userId }, { $set: { freeWindows: [], mutualNotifiedKeys: [] } });
    }
    res.json(user);
  } catch (error) {
    reportError(error, req, 'update user failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Custom circles (Premium, lib/circles.ts). A circle is a name stored in several lists, so a
// rename or delete rewrites every one of this user's copies: their contacts' circle_tags, their
// trips' sharedWithCircles, their own homebase/free-time sharing lists, and the circle picked
// on friend requests they've sent that are still pending. `to: null` deletes.
async function renameCircleEverywhere(userId: string, from: string, to: string | null) {
  const user = await User.findById(userId);
  if (!user) return null;
  user.customCircles = renameInList(user.customCircles, from, to);
  user.homebaseSharedCircles = renameInList(user.homebaseSharedCircles, from, to);
  user.freeTimeSharedCircles = renameInList(user.freeTimeSharedCircles, from, to);
  await user.save();
  const rewrite = (field: string) => to === null
    ? { $pull: { [field]: from } }
    : { $set: { [`${field}.$[c]`]: to } };
  const options = to === null ? {} : { arrayFilters: [{ c: from }] };
  await Promise.all([
    Contact.updateMany({ owner_user_id: userId, circle_tags: from }, rewrite('circle_tags'), options),
    Trip.updateMany({ user_id: userId, sharedWithCircles: from }, rewrite('sharedWithCircles'), options),
    FriendRequest.updateMany(
      { from_user_id: userId, status: 'pending', circle_tag: from },
      { $set: { circle_tag: to ?? DEFAULT_CIRCLES[0] } }
    )
  ]);
  return user;
}

async function sendUserProfile(res: express.Response, user: mongoose.HydratedDocument<IUser>) {
  const tripQuota = await getTripQuotaForUser(user);
  res.json({ ...user.toObject(), tripQuota });
}

app.post('/api/users/me/circles', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!isPremiumEntitled(user)) return res.status(403).json({ error: 'PREMIUM_REQUIRED' });
    const name = normalizeCircleName(req.body?.name);
    const problem = circleNameError(name, user.customCircles || []);
    if (problem) return res.status(400).json({ error: problem });
    user.customCircles = [...(user.customCircles || []), name!];
    await user.save();
    req.log.info({ event: 'circle_created', count: user.customCircles.length }, 'custom circle created');
    await sendUserProfile(res, user);
  } catch (error) {
    reportError(error, req, 'create circle failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/users/me/circles/:name', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const from = String(req.params.name);
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!isPremiumEntitled(user)) return res.status(403).json({ error: 'PREMIUM_REQUIRED' });
    if (!(user.customCircles || []).includes(from)) return res.status(404).json({ error: 'Circle not found' });
    const to = normalizeCircleName(req.body?.name);
    const problem = circleNameError(to, user.customCircles || [], from);
    if (problem) return res.status(400).json({ error: problem });
    if (to === from) return sendUserProfile(res, user);
    const updated = await renameCircleEverywhere(req.userId!, from, to);
    if (!updated) return res.status(404).json({ error: 'User not found' });
    req.log.info({ event: 'circle_renamed' }, 'custom circle renamed');
    await sendUserProfile(res, updated);
  } catch (error) {
    reportError(error, req, 'rename circle failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Not Premium-gated: removing your own data is always allowed.
app.delete('/api/users/me/circles/:name', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const name = String(req.params.name);
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!(user.customCircles || []).includes(name)) return res.status(404).json({ error: 'Circle not found' });
    const updated = await renameCircleEverywhere(req.userId!, name, null);
    if (!updated) return res.status(404).json({ error: 'User not found' });
    req.log.info({ event: 'circle_deleted', count: updated.customCircles.length }, 'custom circle deleted');
    await sendUserProfile(res, updated);
  } catch (error) {
    reportError(error, req, 'delete circle failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Stores this user's Expo push token (see lib/push-token.ts client-side, lib/push-
// notifications.ts server-side). Deliberately its own endpoint rather than folded into PUT
// /api/users/:id above — that route does an unscoped `$set: req.body` against a
// strict:false schema (flagged in this changelog's security audit as needing a field
// allowlist) and is being locked down independently elsewhere; adding push-token storage
// here instead avoids touching it. Scoped to req.userId (never a client-supplied id), same
// as every other authenticated route in this file.
app.post('/api/users/me/push-token', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { token } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'token is required' });
    }
    await User.findByIdAndUpdate(req.userId, { $set: { expoPushToken: token } });
    res.json({ success: true });
  } catch (error) {
    reportError(error, req, 'save push token failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Bumps this user's lastAppAccess counter (see models/User.ts, docs/auto-trip-discovery-plan.md
// Part B) — called from the first-calendar-permission-grant path and, when it decides to
// actually scan, the ~weekly foreground-gated path (both in app/(tabs)/index.tsx). Same
// "deliberately its own endpoint, not folded into PUT /api/users/:id" reasoning as
// POST /api/users/me/push-token above: lastAppAccess is a server-observed fact, never a
// client-editable preference, so it must never go through USER_UPDATABLE_FIELDS. Scoped to
// req.userId (never a client-supplied id), same as every other authenticated route here.
app.post('/api/users/me/app-access', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const lastAppAccess = new Date();
    await User.findByIdAndUpdate(req.userId, { $set: { lastAppAccess } });
    res.json({ success: true, lastAppAccess });
  } catch (error) {
    reportError(error, req, 'save app access timestamp failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Account deletion (Google Play requires both an in-app path and a web one). What gets removed
// is decided by lib/account-deletion.ts; this just runs that plan, in order, against the real
// models. Not a transaction: the plan deletes the User document last, so a run that dies
// partway leaves an account that can still authenticate and call this again — and every step
// is a deleteMany/$pull, so a second run is harmless.
const ACCOUNT_DELETION_MODELS: Record<DeletionModel, any> = {
  Event, Trip, Contact, FriendRequest, Suggestion, TripCreationEvent, AccountDeletionRequest, User
};

// Before the deletes: this month's trip count, kept against a keyed hash of the email until the
// month ends (lib/quota-carryover.ts), so a new account with the same email doesn't get a fresh
// free-tier allowance. $max so a second deletion in one month can't lower it.
async function saveQuotaCarryover(userId: string, email: string | null | undefined) {
  if (!email) return;
  const { start, end } = getCurrentMonthBoundaries();
  const count = await TripCreationEvent.countDocuments({ user_id: userId, createdAt: { $gte: start, $lt: end } });
  if (count === 0) return;
  await QuotaCarryover.updateOne(
    { key: quotaCarryoverKey(email, JWT_SECRET as string), periodStart: start },
    { $max: { count }, $set: { expireAt: end } },
    { upsert: true }
  );
}

// The other half, for a brand-new account: re-create that many TripCreationEvent rows so the
// cap, the Subscription screen and the admin counts all see them, then drop the carryover (the
// rows now carry it, and would carry it again if this account is deleted too). Best-effort:
// failing here must not fail the sign-up.
async function applyQuotaCarryover(user: { _id: mongoose.Types.ObjectId | string; email?: string | null }, log: Logger) {
  try {
    if (!user.email) return;
    const { start } = getCurrentMonthBoundaries();
    const carry = await QuotaCarryover.findOneAndDelete({ key: quotaCarryoverKey(user.email, JWT_SECRET as string), periodStart: start });
    const rows = carryoverRowCount(carry?.count);
    if (rows === 0) return;
    await TripCreationEvent.insertMany(Array.from({ length: rows }, () => ({ user_id: user._id, createdAt: start })));
    log.info({ event: 'quota_carryover_applied', rows }, 'trip count carried over from a deleted account');
  } catch (err) {
    log.warn({ err }, 'quota carryover failed');
  }
}

async function deleteAccountData(userId: string, log: Logger): Promise<Record<string, number> | null> {
  const user = await User.findById(userId).select('email');
  if (!user) return null;
  await saveQuotaCarryover(userId, user.email);
  const ownTripIds = (await Trip.find({ user_id: userId }).distinct('_id')).map((id) => id.toString());
  const affected: Record<string, number> = {};
  for (const step of buildAccountDeletionPlan(userId, ownTripIds, user.email)) {
    const model = ACCOUNT_DELETION_MODELS[step.model];
    const result = step.op === 'updateMany'
      ? await model.updateMany(step.filter, step.update)
      : await model.deleteMany(step.filter);
    const n = step.op === 'updateMany' ? result.modifiedCount : result.deletedCount;
    affected[step.model] = (affected[step.model] || 0) + (n || 0);
  }
  forgetUserExists(userId);
  // After Mongo, and never fatal: the account is already gone, and a RevenueCat outage
  // shouldn't turn that into an error the user sees. A failure is reported so it can be
  // removed by hand (RevenueCat dashboard → Customers → the Odys user id).
  try {
    const rc = await deleteRevenueCatCustomer(userId);
    affected.RevenueCatCustomer = rc === 'deleted' ? 1 : 0;
    if (rc === 'failed') log.error({ event: 'revenuecat_customer_delete_failed', userId }, 'RevenueCat customer not deleted — remove by hand');
  } catch (err) {
    log.error({ err, event: 'revenuecat_customer_delete_failed', userId }, 'RevenueCat customer not deleted — remove by hand');
  }
  return affected;
}

// In-app "Delete account" (Profile). Scoped to req.userId — there is deliberately no
// DELETE /api/users/:id. strictLimiter because it's irreversible and, while login is still
// email-only, a session is cheap to obtain.
app.delete('/api/users/me', strictLimiter, authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    if (!isObjectIdString(req.userId)) {
      return res.status(400).json({ error: 'This account only exists on the device' });
    }
    const affected = await deleteAccountData(req.userId, req.log);
    if (!affected) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Counts only — the point of the log line is "it happened and what it touched", not who.
    req.log.info({ event: 'account_deleted', via: 'app', affected }, 'account deleted');
    res.json({ success: true });
  } catch (error) {
    reportError(error, req, 'delete account failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// The form on public/delete-account.html. Records the request and nothing more (see
// models/AccountDeletionRequest.ts for why it can't delete directly). Same response whether
// or not an account exists for that address, so it can't be used to probe for accounts.
app.post('/api/account-deletion-requests', strictLimiter, async (req: AuthedRequest, res: express.Response) => {
  try {
    const email = normalizeDeletionRequestEmail(req.body?.email);
    if (!isValidDeletionRequestEmail(email)) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    await AccountDeletionRequest.updateOne({ email }, { $setOnInsert: { email, createdAt: new Date() } }, { upsert: true });
    req.log.info({ event: 'account_deletion_requested' }, 'account deletion requested via web form');
    res.json({ success: true });
  } catch (error) {
    reportError(error, req, 'create account deletion request failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Validates + converts the client's baseLocations payload (date strings) into the shape
// Trip.baseLocations expects — never throws on malformed input, just drops invalid entries,
// since a bad anchor point should degrade to "no anchor for this trip" (the existing
// static-distanceKm fallback), not fail the whole trip create/update.
function parseBaseLocations(raw: unknown): ITrip['baseLocations'] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(b => b && typeof b.lat === 'number' && typeof b.lng === 'number'
      && (b.source === 'hotel' || b.source === 'city') && b.startDate && b.endDate)
    .map(b => ({
      label: typeof b.label === 'string' ? b.label : '',
      lat: b.lat,
      lng: b.lng,
      source: b.source,
      startDate: new Date(b.startDate),
      endDate: new Date(b.endDate)
    }));
}

// 2. Trips
app.get('/api/trips', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const trips = await Trip.find({ user_id: req.userId });
    res.json(trips);
  } catch (error) {
    reportError(error, req, 'list trips failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/trips', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { destination, startDate, endDate, timezone, sharedWithCircles, baseLocations } = req.body;
    if (!destination || !startDate || !endDate) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Free-tier monthly trip cap (docs/monetization-strategy.md's "Finalized decisions"
    // section). Premium users (including a billing-retry grace period) skip this entirely —
    // isPremiumEntitled/getTripQuotaForUser (lib/trip-quota.ts) are the single shared source
    // of truth this and GET /api/users/:id both call, so they can never disagree. Checked
    // against a fresh User doc (not req.userId alone) since subscription state lives there.
    const requester = await User.findById(req.userId);
    if (!requester) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!isPremiumEntitled(requester)) {
      const quota = await getTripQuotaForUser(requester);
      if (quota.remaining !== null && quota.remaining <= 0) {
        return res.status(403).json({
          error: 'TRIP_LIMIT_REACHED',
          limit: quota.limit,
          periodEnd: quota.resetsAt
        });
      }
    }

    const trip = await Trip.create({
      user_id: req.userId,
      destination,
      start_date: new Date(startDate),
      end_date: new Date(endDate),
      timezone,
      sharedWithCircles: sharedWithCircles || [],
      baseLocations: parseBaseLocations(baseLocations)
    });
    // Logged for every trip creation regardless of tier — a uniform history costs nothing and
    // is what the cap above counts against (see models/TripCreationEvent.ts: append-only,
    // deliberately never touched by DELETE /api/trips/:id, so deleting a trip does NOT free up
    // that month's quota slot).
    await TripCreationEvent.create({ user_id: req.userId });
    // Best-effort: a thin/uncovered destination shouldn't block trip creation, just miss
    // out on having candidate places ready until the next trip to that city tries again.
    await ensurePlacesForCity(destination).catch((err) => req.log.warn({ err }, 'places population failed'));
    req.log.info({ event: 'trip_created', userId: req.userId, tripId: trip._id.toString(), destination }, 'trip created');
    res.json(trip);
    // After the response: alerts are a side effect, not something the creator waits on.
    void notifyTripOverlaps(trip, req.log);
  } catch (error) {
    reportError(error, req, 'create trip failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// "Paste a confirmation" (docs/differentiation-plan.md, D5). The app parses on the phone first
// (lib/confirmation-parser.ts) and only calls this when that found no destination. Same regex
// pass here, then Claude if ANTHROPIC_API_KEY is set. Returns a prefill for the create-trip
// form — nothing is created. The text is neither stored nor logged.
app.post('/api/trips/parse-confirmation', strictLimiter, authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const text = normalizeConfirmationText(req.body?.text);
    if (!text) return res.status(400).json({ error: 'text is required (10-5000 characters)' });
    const regex = parseConfirmation(text);
    let result = regex;
    let source: 'regex' | 'claude' = 'regex';
    const client = confirmationClient();
    // Same monthly Claude allowance as the "Say it" box (lib/ai-quota.ts): only taken when the
    // regex pass falls short and Claude would actually be asked.
    let aiLimited = false;
    let reserved = false;
    if (!isCompleteParse(regex) && client) {
      const user = await User.findById(req.userId).select('subscription');
      if (!isPremiumEntitled(user)) {
        reserved = await reserveAiUse(req.userId!);
        aiLimited = !reserved;
      }
    }
    if (!isCompleteParse(regex) && client && !aiLimited) {
      try {
        const claude = await interpretConfirmationWithClaude(text, client);
        if (claude) {
          // Regex-found airport coordinates and hotel beat nothing; Claude fills the gaps.
          result = {
            ...claude,
            ...(regex?.hotel && !claude.hotel ? { hotel: regex.hotel } : {}),
          };
          source = 'claude';
        }
      } catch (err) {
        req.log.warn({ err: errorSummary(err) }, 'confirmation interpretation fell back to regex');
      }
    }
    if (reserved && source !== 'claude') await releaseAiUse(req.userId!);
    req.log.info({ event: 'confirmation_parsed', source, found: !!result, hasDestination: !!result?.destination }, 'confirmation parsed');
    if (!result) return res.status(422).json({ error: 'NOTHING_FOUND', aiLimited });
    res.json({ ...result, startDate: result.startDate.toISOString(), endDate: result.endDate.toISOString(), source, aiLimited });
  } catch (error) {
    reportError(error, req, 'parse confirmation failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/trips/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { destination, startDate, endDate, timezone, sharedWithCircles, baseLocations } = req.body;
    const updateData: Partial<ITrip> = {};
    if (destination !== undefined) updateData.destination = destination;
    if (startDate !== undefined) updateData.start_date = new Date(startDate);
    if (endDate !== undefined) updateData.end_date = new Date(endDate);
    if (timezone !== undefined) updateData.timezone = timezone;
    if (sharedWithCircles !== undefined) updateData.sharedWithCircles = sharedWithCircles;
    if (baseLocations !== undefined) updateData.baseLocations = parseBaseLocations(baseLocations);

    // Scoping the query to user_id (not just _id) is what stops one authenticated
    // user from updating another user's trip by guessing/enumerating its id.
    const trip = await Trip.findOneAndUpdate(
      { _id: req.params.id, user_id: req.userId },
      { $set: updateData },
      { new: true }
    );
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }

    res.json(trip);
    if (destination !== undefined || startDate !== undefined || endDate !== undefined || sharedWithCircles !== undefined) {
      void notifyTripOverlaps(trip, req.log);
    }
  } catch (error) {
    reportError(error, req, 'update trip failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/trips/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const trip = await Trip.findOneAndDelete({ _id: req.params.id, user_id: req.userId });
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }
    // Events belong to the trip via trip_id (not embedded) — deleting the trip
    // doesn't cascade automatically, so clean up orphaned events explicitly.
    await Event.deleteMany({ trip_id: trip._id });
    // A participant's "shadow" trip (Trip.linkedTripId, see PUT /api/events/:id/respond)
    // mirrors this trip but has no other tie to it — without this, deleting the organizer's
    // trip leaves the participant with a permanently empty trip pointing at a now-404ing id.
    await Trip.deleteMany({ linkedTripId: trip._id });
    res.json({ success: true, message: 'Trip deleted successfully' });
  } catch (error) {
    reportError(error, req, 'delete trip failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// AI Schedule Proposals slots the user has explicitly hidden as not applicable (trips.tsx's
// per-slot "✕" control) — a pure display filter, not a data deletion, hence the symmetric
// add/remove pair rather than a single destructive action. slotKey matches the identifier
// shape trips.tsx already uses to cache recommendations per proposal
// (`${proposal.startTime.toISOString()}-${proposal.type}`).
app.post('/api/trips/:tripId/dismissed-slots', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { slotKey } = req.body;
    if (!slotKey || typeof slotKey !== 'string') {
      return res.status(400).json({ error: 'slotKey is required' });
    }
    const trip = await Trip.findOneAndUpdate(
      { _id: req.params.tripId, user_id: req.userId },
      { $addToSet: { dismissedSlots: slotKey } },
      { new: true }
    );
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }
    res.json({ dismissedSlots: trip.dismissedSlots });
  } catch (error) {
    reportError(error, req, 'dismiss slot failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/trips/:tripId/dismissed-slots/:slotKey', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const trip = await Trip.findOneAndUpdate(
      { _id: req.params.tripId, user_id: req.userId },
      { $pull: { dismissedSlots: req.params.slotKey } },
      { new: true }
    );
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }
    res.json({ dismissedSlots: trip.dismissedSlots });
  } catch (error) {
    reportError(error, req, 'restore dismissed slot failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// `owner` (the trip's user, with customCircles + subscription) drops their lapsed custom
// circles from the trip's sharing — see lib/circles.ts.
function toPresenceTrip(t: Pick<ITrip, '_id' | 'user_id' | 'destination' | 'start_date' | 'end_date' | 'sharedWithCircles' | 'linkedTripId'>, owner?: CircleOwner | null): PresenceTrip {
  return {
    id: t._id.toString(),
    userId: t.user_id.toString(),
    destination: t.destination,
    start: t.start_date,
    end: t.end_date,
    sharedWithCircles: withoutInactiveCircles(t.sharedWithCircles, owner),
    linkedTripId: t.linkedTripId ? t.linkedTripId.toString() : null
  };
}

function toPresenceUser(u: Pick<IUser, '_id' | 'full_name' | 'email' | 'homebase' | 'homebaseSharedCircles' | 'customCircles' | 'subscription'>): PresenceUser {
  return { id: u._id.toString(), name: u.full_name || u.email, homebase: u.homebase, homebaseSharedCircles: withoutInactiveCircles(u.homebaseSharedCircles, u) };
}

// Overlap alerts (docs/differentiation-plan.md, D1): after a trip is created, or its city,
// dates or sharing change, push "Sam will be in Lisbon Tue–Thu, same as you" to each side that
// is allowed to know. Each pair is recorded on both trips involved (Trip.overlapNotifiedKeys)
// so neither trip re-announces it. Best-effort, never fails the trip request; free for
// everyone. Pushes go only to users with a push token, but the pair is recorded either way.
async function notifyTripOverlaps(tripDoc: ITrip, log: Logger) {
  try {
    const trip = toPresenceTrip(tripDoc);
    if (trip.linkedTripId || trip.end.getTime() < Date.now()) return;
    const [pointingAtOwner, ownerContacts] = await Promise.all([
      Contact.find({ contact_user_id: trip.userId }).select('owner_user_id circle_tags'),
      Contact.find({ owner_user_id: trip.userId, contact_user_id: { $exists: true, $ne: null } }).select('contact_user_id circle_tags')
    ]);
    const index = (rows: { circle_tags?: string[]; owner_user_id?: unknown; contact_user_id?: unknown }[], idField: 'owner_user_id' | 'contact_user_id') => {
      const m = new Map<string, Set<string>>();
      for (const r of rows) {
        const id = r[idField]?.toString();
        if (!id) continue;
        if (!m.has(id)) m.set(id, new Set());
        for (const tag of r.circle_tags || []) m.get(id)!.add(tag);
      }
      return m;
    };
    const circlesOthersPutOwnerIn = index(pointingAtOwner, 'owner_user_id');
    const circlesOwnerPutOthersIn = index(ownerContacts, 'contact_user_id');
    const otherIds = Array.from(new Set([...circlesOthersPutOwnerIn.keys(), ...circlesOwnerPutOthersIn.keys()]))
      .filter(id => id !== trip.userId);
    if (otherIds.length === 0) return;

    const cityRegex = { $regex: escapeRegExp(cityNeedle(trip.destination)), $options: 'i' };
    const [others, otherTripDocs, owner] = await Promise.all([
      User.find({ _id: { $in: otherIds } }).select('full_name email homebase homebaseSharedCircles customCircles subscription expoPushToken'),
      Trip.find({
        user_id: { $in: otherIds }, destination: cityRegex, linkedTripId: null,
        start_date: { $lte: trip.end }, end_date: { $gte: trip.start }
      }),
      User.findById(trip.userId).select('full_name email expoPushToken customCircles subscription')
    ]);
    if (!owner) return;
    trip.sharedWithCircles = withoutInactiveCircles(trip.sharedWithCircles, owner);
    const othersById = new Map(others.map((u) => [u._id.toString(), u]));
    const overlaps = findTripOverlaps({
      trip,
      others: others.map(toPresenceUser),
      otherTrips: otherTripDocs.map((t) => toPresenceTrip(t, othersById.get(t.user_id.toString()))),
      circlesOthersPutOwnerIn,
      circlesOwnerPutOthersIn,
      notifiedKeys: tripDoc.overlapNotifiedKeys || []
    });
    if (overlaps.length === 0) return;

    const ownerName = owner.full_name || owner.email;
    const sends: Promise<void>[] = [];
    const ownKeys: string[] = [];
    for (const o of overlaps) {
      const other = othersById.get(o.otherUserId);
      if (!other) continue;
      ownKeys.push(overlapNotificationKey(o.otherUserId, trip.destination));
      if (o.toOwner && owner.expoPushToken) {
        const msg = overlapMessage(other.full_name || other.email, trip.destination, o.toOwner, 'owner', tripDoc.timezone);
        sends.push(sendPushNotification(owner.expoPushToken, msg.title, msg.body, { type: 'trip_overlap', tripId: trip.id, friendUserId: o.otherUserId }));
      }
      if (o.toOther && other.expoPushToken) {
        const msg = overlapMessage(ownerName, trip.destination, o.toOther, 'other', tripDoc.timezone);
        sends.push(sendPushNotification(other.expoPushToken, msg.title, msg.body, {
          type: 'trip_overlap', friendUserId: trip.userId, ...(o.toOther.otherTripId ? { tripId: o.toOther.otherTripId } : {})
        }));
      }
      // The other person's trip learns about this pair too, so editing it later doesn't re-announce.
      const theirTripId = o.toOwner?.otherTripId || o.toOther?.otherTripId;
      if (theirTripId) {
        await Trip.updateOne({ _id: theirTripId }, { $addToSet: { overlapNotifiedKeys: overlapNotificationKey(trip.userId, trip.destination) } });
      }
    }
    await Trip.updateOne({ _id: trip.id }, { $addToSet: { overlapNotifiedKeys: { $each: ownKeys } } });
    await Promise.all(sends);
    log.info({ event: 'trip_overlaps_notified', tripId: trip.id, pairs: ownKeys.length, pushes: sends.length }, 'trip overlap alerts');
  } catch (err) {
    log.warn({ err }, 'trip overlap alerts failed');
  }
}

function windowsOf(trip: Pick<ITrip, 'freeWindows'> | null | undefined): TimeWindow[] {
  return (trip?.freeWindows || []).map((w) => ({ start: new Date(w.start), end: new Date(w.end) }));
}

// Circles each of `ids` filed the given user under (their Contact rows pointing at the user).
async function circlesTheyPutMeIn(myId: string, ids: string[]) {
  const rows = await Contact.find({ contact_user_id: myId, owner_user_id: { $in: ids } }).select('owner_user_id circle_tags');
  const m = new Map<string, Set<string>>();
  for (const r of rows) {
    const id = r.owner_user_id.toString();
    if (!m.has(id)) m.set(id, new Set());
    for (const t of r.circle_tags || []) m.get(id)!.add(t);
  }
  return m;
}

// Circles the given user filed each of `ids` under (the user's own Contact rows).
async function circlesIPutThemIn(myId: string, ids: string[]) {
  const rows = await Contact.find({ owner_user_id: myId, contact_user_id: { $in: ids } }).select('contact_user_id circle_tags');
  const m = new Map<string, Set<string>>();
  for (const r of rows) {
    const id = r.contact_user_id!.toString();
    if (!m.has(id)) m.set(id, new Set());
    for (const t of r.circle_tags || []) m.get(id)!.add(t);
  }
  return m;
}

// The app's free windows for one trip (start/end only; lib/window-overlap.ts coarsens them to
// 15 minutes). Refused unless the owner shares free time with someone — there's no reason to
// hold the data otherwise.
app.put('/api/trips/:id/free-windows', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const [trip, me] = await Promise.all([
      Trip.findOne({ _id: req.params.id, user_id: req.userId }),
      User.findById(req.userId).select('freeTimeSharedCircles')
    ]);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    if (!me?.freeTimeSharedCircles?.length) {
      return res.status(409).json({ error: 'FREE_TIME_SHARING_OFF' });
    }
    const windows = parseFreeWindowsPayload(req.body?.windows, trip.start_date, trip.end_date);
    if (!windows) return res.status(400).json({ error: 'windows must be an array of { start, end } ISO strings' });
    trip.freeWindows = windows;
    await trip.save();
    res.json({ freeWindows: serializeWindows(windows) });
    void notifyMutualWindows(trip, req.log);
  } catch (error) {
    reportError(error, req, 'update free windows failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Push "You and Sam are both free Thu 19:00–21:00 in Lisbon" when an upload creates a mutual
// window of 90+ minutes. Each recipient only hears about someone whose trip there they can
// already see (sharer-driven, like overlap alerts), and only when both share free time with
// each other. Free plan: told a window exists, without the times. One push per pair per window
// (Trip.mutualNotifiedKeys on the recipient's trip). Best-effort.
async function notifyMutualWindows(tripDoc: ITrip, log: Logger) {
  try {
    const trip = toPresenceTrip(tripDoc);
    const mine = windowsOf(tripDoc);
    if (mine.length === 0 || trip.end.getTime() < Date.now()) return;
    const cityRegex = { $regex: escapeRegExp(cityNeedle(trip.destination)), $options: 'i' };
    const theirTrips = await Trip.find({
      user_id: { $ne: trip.userId }, destination: cityRegex, 'freeWindows.0': { $exists: true },
      start_date: { $lte: trip.end }, end_date: { $gte: trip.start }
    });
    if (theirTrips.length === 0) return;
    const otherIds = Array.from(new Set(theirTrips.map((t) => t.user_id.toString())));
    const [owner, others, theyPutOwnerIn, ownerPutThemIn] = await Promise.all([
      User.findById(trip.userId).select('full_name email expoPushToken freeTimeSharedCircles customCircles subscription'),
      User.find({ _id: { $in: otherIds } }).select('full_name email expoPushToken freeTimeSharedCircles customCircles subscription'),
      circlesTheyPutMeIn(trip.userId, otherIds),
      circlesIPutThemIn(trip.userId, otherIds)
    ]);
    if (!owner) return;
    const othersById = new Map(others.map((u) => [u._id.toString(), u]));
    let pushes = 0;
    for (const theirTrip of theirTrips) {
      const otherId = theirTrip.user_id.toString();
      const other = othersById.get(otherId);
      if (!other) continue;
      if (!freeTimeVisibleBetween(withoutInactiveCircles(owner.freeTimeSharedCircles, owner), ownerPutThemIn.get(otherId), withoutInactiveCircles(other.freeTimeSharedCircles, other), theyPutOwnerIn.get(otherId))) continue;
      const mutual = intersectWindows(mine, windowsOf(theirTrip)).filter(w => minutesOf(w) >= MUTUAL_PUSH_MIN_MINUTES && w.end.getTime() > Date.now());
      if (mutual.length === 0) continue;
      const first = mutual[0];
      const place = cityNeedle(trip.destination);
      const sides = [
        // The owner hears about the other person only if that person's trip is shared with them.
        { recipient: owner, recipientTrip: tripDoc, about: other, aboutId: otherId,
          visible: sharesWith(withoutInactiveCircles(theirTrip.sharedWithCircles, other), theyPutOwnerIn.get(otherId)), tz: tripDoc.timezone },
        { recipient: other, recipientTrip: theirTrip, about: owner, aboutId: trip.userId,
          visible: sharesWith(withoutInactiveCircles(tripDoc.sharedWithCircles, owner), ownerPutThemIn.get(otherId)), tz: theirTrip.timezone }
      ];
      for (const side of sides) {
        if (!side.visible) continue;
        const key = windowKey(side.aboutId, first);
        if ((side.recipientTrip.mutualNotifiedKeys || []).includes(key)) continue;
        await Trip.updateOne({ _id: side.recipientTrip._id }, { $addToSet: { mutualNotifiedKeys: key } });
        if (!side.recipient.expoPushToken) continue;
        const name = side.about.full_name || side.about.email;
        const body = isPremiumEntitled(side.recipient)
          ? `You and ${name} are both free ${formatWindow(first, side.tz)} in ${place}.`
          : `You and ${name} have free time in common in ${place}. Open the trip to plan something.`;
        await sendPushNotification(side.recipient.expoPushToken, `Free at the same time as ${name}`, body, {
          type: 'mutual_window', tripId: side.recipientTrip._id.toString(), friendUserId: side.aboutId
        });
        pushes++;
      }
    }
    if (pushes > 0) log.info({ event: 'mutual_windows_notified', tripId: trip.id, pushes }, 'mutual window alerts');
  } catch (err) {
    log.warn({ err }, 'mutual window alerts failed');
  }
}

function formatWindow(w: TimeWindow, tz?: string | null): string {
  const zone = tz || 'UTC';
  const fmt = (d: Date, o: Intl.DateTimeFormatOptions) => {
    try { return new Intl.DateTimeFormat('en-GB', { timeZone: zone, ...o }).format(d); }
    catch { return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...o }).format(d); }
  };
  return `${fmt(w.start, { weekday: 'short' })} ${fmt(w.start, { hour: '2-digit', minute: '2-digit', hour12: false })}–${fmt(w.end, { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}

// Friend discovery for trip planning — sharer-driven, not symmetric: whether I can see
// someone's shared presence depends on THEIR contact list (do they have a Contact pointing
// at me, tagged with a circle they've shared that presence with), never on how I've
// categorized them. Location is private by default; this only surfaces people who've
// explicitly opted a circle into visibility (see homebaseSharedCircles / Trip.sharedWithCircles).
app.get('/api/friends-nearby', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
    if (!city) {
      return res.status(400).json({ error: 'city is required' });
    }
    const startDate = typeof req.query.startDate === 'string' ? new Date(req.query.startDate) : null;
    const endDate = typeof req.query.endDate === 'string' ? new Date(req.query.endDate) : null;
    // Substring, not exact-anchored, and reduced to the name-only prefix — same reasoning as
    // buildCityDurationMatchStage/cityNeedle in lib/place-matching.ts: either side of the
    // comparison (query or stored value) might be a bare city name or "City, Country", and a
    // plain substring match only catches the case where the stored value is the longer one.
    const cityRegex = { $regex: escapeRegExp(cityNeedle(city)), $options: 'i' };

    // Who has ME as a contact, and under which of THEIR circles? Only these people are even
    // candidates — everyone else's sharing, however broad, is invisible to me by construction.
    const contactsPointingAtMe = await Contact.find({ contact_user_id: req.userId });
    const circlesByOwner = new Map<string, Set<string>>();
    for (const c of contactsPointingAtMe) {
      const ownerId = c.owner_user_id.toString();
      if (!circlesByOwner.has(ownerId)) circlesByOwner.set(ownerId, new Set());
      for (const tag of c.circle_tags) circlesByOwner.get(ownerId)!.add(tag);
    }
    const candidateIds = Array.from(circlesByOwner.keys()).filter(id => id !== req.userId);
    if (candidateIds.length === 0) {
      return res.json([]);
    }

    // Candidates who live there or have a shared trip there; lib/presence-overlap.ts decides
    // what of each is visible to me (the same rule the overlap alerts use).
    const range = startDate && endDate && !isNaN(startDate.getTime()) && !isNaN(endDate.getTime())
      ? { start: startDate, end: endDate } : null;
    const tripFilter: Record<string, unknown> = {
      user_id: { $in: candidateIds },
      destination: cityRegex,
      sharedWithCircles: { $ne: [] }
    };
    if (range) {
      tripFilter.start_date = { $lte: range.end };
      tripFilter.end_date = { $gte: range.start };
    }
    const [homebaseUsers, tripDocs] = await Promise.all([
      User.find({ _id: { $in: candidateIds }, homebase: cityRegex, homebaseSharedCircles: { $ne: [] } }),
      Trip.find(tripFilter)
    ]);
    const ownerIds = new Set([...homebaseUsers.map((u) => u._id.toString()), ...tripDocs.map((t) => t.user_id.toString())]);
    const owners = await User.find({ _id: { $in: Array.from(ownerIds) } });
    const ownersById = new Map(owners.map((u) => [u._id.toString(), u]));
    const presenceTrips = tripDocs.map((t) => toPresenceTrip(t, ownersById.get(t.user_id.toString())));

    // Mutual free windows (D3): only between people who share free time with each other, and
    // only against trips of theirs I can already see here. Free plan: the count; Premium: the times.
    const myTripFilter: Record<string, unknown> = { user_id: req.userId, destination: cityRegex, 'freeWindows.0': { $exists: true } };
    if (range) {
      myTripFilter.start_date = { $lte: range.end };
      myTripFilter.end_date = { $gte: range.start };
    }
    const [me, myTrips, iPutThemIn] = await Promise.all([
      User.findById(req.userId).select('freeTimeSharedCircles customCircles subscription'),
      Trip.find(myTripFilter).select('freeWindows'),
      circlesIPutThemIn(req.userId as string, Array.from(ownerIds))
    ]);
    const myWindows = myTrips.flatMap(windowsOf);
    const tripDocById = new Map(tripDocs.map((t) => [t._id.toString(), t]));
    const viewerIsPremium = isPremiumEntitled(me);

    const results = new Map<string, NearbyFriendEntry>();
    for (const u of owners) {
      const id = u._id.toString();
      const visible = visiblePresence(toPresenceUser(u), presenceTrips, city, circlesByOwner.get(id), range);
      const matches = visible.map(m => m.type === 'visiting' ? { type: m.type, startDate: m.startDate, endDate: m.endDate } : m);
      if (matches.length === 0) continue;
      const entry: NearbyFriendEntry = { userId: id, name: u.full_name || u.email, avatarUrl: u.avatar_url, matches };
      if (myWindows.length > 0 && freeTimeVisibleBetween(withoutInactiveCircles(me?.freeTimeSharedCircles, me), iPutThemIn.get(id), withoutInactiveCircles(u.freeTimeSharedCircles, u), circlesByOwner.get(id))) {
        const theirWindows = visible.flatMap(m => m.type === 'visiting' ? windowsOf(tripDocById.get(m.tripId)) : []);
        const mutual = intersectWindows(myWindows, theirWindows).filter(w => w.end.getTime() > Date.now());
        if (mutual.length > 0) {
          entry.mutualWindowCount = mutual.length;
          if (viewerIsPremium) entry.mutualWindows = serializeWindows(mutual);
        }
      }
      results.set(id, entry);
    }

    res.json(Array.from(results.values()));
  } catch (error) {
    reportError(error, req, 'friends nearby lookup failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// --- Per-user field encryption for Event.title / .location / .place_name — the local-only
// stopgap from docs/data-encryption-plan.md (see lib/field-encryption.ts for the full design
// writeup). Every helper below is a clean no-op — fields read/write as plain strings, current
// behavior unchanged — until ENCRYPTION_MASTER_KEY is actually set, so this is safe to ship
// without requiring every environment to configure it immediately. getOrCreateUserDataKey/
// getUserDataKeyIfExists live in lib/user-data-key.ts (not inline here) so
// scripts/migrate-encrypt-events.ts can share the exact same key-lookup logic instead of
// re-deriving its own copy that could quietly drift from what the live routes do.

function encryptField(value: string | undefined, key: Buffer | null): string | undefined {
  if (value === undefined || key === null) return value;
  return encryptWithKey(value, key);
}

function decryptField(value: string | undefined, key: Buffer | null): string | undefined {
  if (value === undefined || key === null || !isEncryptedValue(value)) return value;
  return decryptWithKey(value, key);
}

// Decrypts title/location/place_name on a batch of Event documents — each potentially
// created by a different user (e.g. GET /api/events/invited spans many organizers) — fetching
// each unique creator's data key at most once. Returns plain objects, not Mongoose documents,
// since the encrypted fields are being rewritten with their decrypted values.
// created_by is normally a bare ObjectId, but GET /api/events/invited populates it (to
// return the organizer's name/avatar alongside each event) — in that case it's a
// sub-document with its own _id instead. Handle both shapes so this stays the one shared
// decrypt path for every route above rather than forking per-route.
// An event as decryptEvents sees it — `created_by` may be populated (see the note above).
type EventRow = { created_by: { _id?: unknown; toString(): string }; title?: string; location?: string; place_name?: string } & Record<string, unknown>;

// One entry of GET /api/friends-nearby (the client's NearbyFriend in lib/trip-types.ts).
interface NearbyFriendEntry {
  userId: string;
  name?: string;
  avatarUrl?: string;
  matches: unknown[];
  mutualWindowCount?: number;
  mutualWindows?: { start: string; end: string }[];
}

function creatorIdOf(createdBy: { _id?: unknown; toString(): string }): string {
  return (createdBy && createdBy._id ? createdBy._id : createdBy).toString();
}

// Takes event documents or lean rows; returns plain objects with the text fields decrypted.
async function decryptEvents(events: object[]): Promise<Record<string, unknown>[]> {
  const uniqueCreatorIds = Array.from(new Set((events as EventRow[]).map(e => creatorIdOf(e.created_by))));
  const keysByCreator = new Map<string, Buffer | null>();
  for (const id of uniqueCreatorIds) {
    keysByCreator.set(id, await getUserDataKeyIfExists(id));
  }
  return events.map(e => {
    const obj = ('toObject' in e && typeof e.toObject === 'function' ? e.toObject() : e) as EventRow;
    const key = keysByCreator.get(creatorIdOf(obj.created_by)) ?? null;
    return {
      ...obj,
      title: decryptField(obj.title, key),
      location: decryptField(obj.location, key),
      place_name: decryptField(obj.place_name, key)
    };
  });
}

// 3. Events (created and, in the future, calendar-imported — see models/Event.ts)
// Kept as their own collection rather than embedded in Trip specifically so "events I'm
// invited to" (a participant querying across other people's trips) is a normal indexed
// query instead of a full scan.
app.get('/api/events/invited', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const events = await Event.find({ 'participants.user_id': req.userId })
      .sort({ start_time: 1 })
      .populate<{ created_by: PopulatedEventCreator }>('created_by', 'full_name avatar_url');
    res.json(await decryptEvents(events));
  } catch (error) {
    reportError(error, req, 'list invited events failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/trips/:tripId/events', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const trip = await Trip.findOne({ _id: req.params.tripId, user_id: req.userId });
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }
    // A linked (shadow) trip — see Trip.linkedTripId — has no events of its own by default: its
    // events actually live under the ORIGINAL organizer's trip_id, filtered to just what this
    // participant is invited to (never the organizer's full itinerary, which would leak every
    // other guest's plans). Still unions in trip._id itself in case the participant creates
    // their own event directly under their shadow trip — that's a normal, independently-owned
    // event with this trip's own id, unrelated to the organizer's.
    const query = trip.linkedTripId
      ? { $or: [
          { trip_id: trip.linkedTripId, 'participants.user_id': req.userId },
          { trip_id: trip._id }
        ] }
      : { trip_id: trip._id };
    const events = await Event.find(query).sort({ start_time: 1 });
    res.json(await decryptEvents(events));
  } catch (error) {
    reportError(error, req, 'list trip events failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/trips/:tripId/events', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const trip = await Trip.findOne({ _id: req.params.tripId, user_id: req.userId });
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }

    const { title, startTime, endTime, placeId, placeName, location, participantContactIds } = req.body;
    if (!title || !startTime || !endTime) {
      return res.status(400).json({ error: 'title, startTime, and endTime are required' });
    }

    let participants: { user_id: mongoose.Types.ObjectId; invited_by: string; status: string }[] = [];
    if (Array.isArray(participantContactIds) && participantContactIds.length > 0) {
      const contacts = await Contact.find({
        _id: { $in: participantContactIds },
        owner_user_id: req.userId
      });
      if (contacts.length !== participantContactIds.length) {
        return res.status(400).json({ error: 'One or more contacts not found in your circle' });
      }
      // Blind joint-matching needs a real account with real preferences on the other
      // side — a contact who hasn't joined yet has nothing to match against, so they're
      // rejected here rather than silently invited as an inert placeholder.
      const unlinked = contacts.filter(c => !c.contact_user_id);
      if (unlinked.length > 0) {
        return res.status(400).json({
          error: `These contacts haven't joined Odys.ai yet, so they can't be invited to an event: ${unlinked.map(c => c.name).join(', ')}`
        });
      }
      participants = contacts.map(c => ({
        user_id: c.contact_user_id!,
        invited_by: req.userId as string,
        status: 'pending'
      }));
    }

    const dataKey = await getOrCreateUserDataKey(req.userId as string);
    const event = await Event.create({
      trip_id: trip._id,
      created_by: req.userId,
      source: 'created',
      title: encryptField(title, dataKey),
      start_time: new Date(startTime),
      end_time: new Date(endTime),
      place_id: placeId,
      place_name: encryptField(placeName, dataKey),
      location: encryptField(location, dataKey),
      participants
    });

    req.log.info(
      { event: 'event_created', userId: req.userId, tripId: trip._id.toString(), eventId: event._id.toString(), participantCount: participants.length },
      'event created'
    );

    // Best-effort push notifications to invited participants — never blocks/fails event
    // creation. Same defense-in-depth wrapping as the friend-request push send above:
    // sendPushNotification (lib/push-notifications.ts) already never throws on its own, this
    // try/catch just covers the User lookups around it.
    if (participants.length > 0) {
      try {
        const participantUsers = await User.find({
          _id: { $in: participants.map(p => p.user_id) },
          expoPushToken: { $exists: true, $ne: null }
        }).select('expoPushToken');
        if (participantUsers.length > 0) {
          const organizer = await User.findById(req.userId).select('full_name');
          await Promise.all(participantUsers.map(u => sendPushNotification(
            u.expoPushToken as string,
            'New event invite',
            `${organizer?.full_name || 'Someone'} invited you to "${title}"`,
            { type: 'event_invite', eventId: event._id.toString(), tripId: trip._id.toString() }
          )));
        }
      } catch (err) {
        req.log.warn({ err }, 'event invite push send failed');
      }
    }

    // Return the plaintext values already in hand rather than re-decrypting — this request
    // already knows them, so there's no need for a second data-key lookup.
    res.json({ ...event.toObject(), title, place_name: placeName, location });
  } catch (error) {
    reportError(error, req, 'create event failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Opportunistic device-calendar sync (see lib/calendar.ts's getDeviceEventsForDateRange) —
// upserts a batch of device calendar events as source: 'imported' Event documents, keyed on
// the device event's own id so repeated syncs update rather than duplicate. Imported events
// are never shareable (no participants ever set here) — that's a 'created'-only concept.
app.post('/api/trips/:tripId/events/import', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const trip = await Trip.findOne({ _id: req.params.tripId, user_id: req.userId });
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }

    const { events } = req.body;
    if (!Array.isArray(events)) {
      return res.status(400).json({ error: 'events must be an array' });
    }

    // Computed once, not per-event — every imported event in this batch shares the same
    // created_by (req.userId), so this is one data-key lookup/creation for the whole batch.
    const dataKey = await getOrCreateUserDataKey(req.userId as string);

    const imported = [];
    for (const evt of events) {
      const { id, title, startTime, endTime, location, allDay } = evt || {};
      if (!id || !title || !startTime || !endTime) continue; // skip malformed entries rather than failing the whole batch

      const doc = await Event.findOneAndUpdate(
        { trip_id: trip._id, google_event_id: id, source: 'imported' },
        {
          $set: {
            trip_id: trip._id,
            created_by: req.userId,
            source: 'imported',
            title: encryptField(title, dataKey),
            start_time: new Date(startTime),
            end_time: new Date(endTime),
            location: encryptField(location, dataKey),
            google_event_id: id,
            allDay: !!allDay
          }
        },
        { upsert: true, new: true, runValidators: true }
      );
      imported.push(doc);
    }

    req.log.info(
      { event: 'events_imported', userId: req.userId, tripId: trip._id.toString(), count: imported.length },
      'calendar events imported'
    );
    res.json(await decryptEvents(imported));
  } catch (error) {
    reportError(error, req, 'import events failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/events/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { title, startTime, endTime, placeId, placeName, location, participantContactIds } = req.body;

    // Organizer-only: scoping to created_by (not just _id) is what stops an invited
    // participant from editing the event — they can only respond to it (see /respond).
    // Loaded (rather than updated in one shot like before) because rebuilding the
    // participants list below needs to see the event's *current* list, to preserve each
    // existing invitee's accepted/declined status instead of resetting everyone back to
    // pending just because the organizer re-saved the event. Not-found is returned for
    // both "doesn't exist" and "exists but isn't yours", same ownership-scoping pattern
    // used throughout this file, so existence isn't leaked.
    const event = await Event.findOne({ _id: req.params.id, created_by: req.userId });
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const dataKey = await getOrCreateUserDataKey(req.userId as string);
    if (title !== undefined) event.title = encryptField(title, dataKey) as string;
    if (startTime !== undefined) event.start_time = new Date(startTime);
    if (endTime !== undefined) event.end_time = new Date(endTime);
    if (placeId !== undefined) event.place_id = placeId;
    if (placeName !== undefined) event.place_name = encryptField(placeName, dataKey);
    if (location !== undefined) event.location = encryptField(location, dataKey);

    // participantContactIds, when present, replaces the invite list wholesale — same
    // Contact -> User resolution (and the same "must be a joined, linked contact" rule) as
    // POST /api/trips/:tripId/events. Existing invitees who are still in the new list keep
    // their current accepted/declined status rather than being bounced back to pending;
    // anyone dropped from the list is simply removed.
    if (Array.isArray(participantContactIds)) {
      const contacts = await Contact.find({
        _id: { $in: participantContactIds },
        owner_user_id: req.userId
      });
      if (contacts.length !== participantContactIds.length) {
        return res.status(400).json({ error: 'One or more contacts not found in your circle' });
      }
      const unlinked = contacts.filter(c => !c.contact_user_id);
      if (unlinked.length > 0) {
        return res.status(400).json({
          error: `These contacts haven't joined Odys.ai yet, so they can't be invited to an event: ${unlinked.map(c => c.name).join(', ')}`
        });
      }
      event.participants = contacts.map(c => {
        const existing = event.participants.find((p) => p.user_id.toString() === c.contact_user_id!.toString());
        return {
          user_id: c.contact_user_id!,
          invited_by: existing ? existing.invited_by : new mongoose.Types.ObjectId(req.userId),
          status: existing ? existing.status : 'pending' as const
        };
      });
    }

    await event.save();
    const [decrypted] = await decryptEvents([event]);
    res.json(decrypted);
  } catch (error) {
    reportError(error, req, 'update event failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/events/:id/respond', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { status } = req.body;
    if (status !== 'accepted' && status !== 'declined') {
      return res.status(400).json({ error: 'status must be "accepted" or "declined"' });
    }

    // Scoping the outer query to participants.user_id, and the arrayFilter to the same id,
    // is what stops a participant from responding on behalf of someone else in the list.
    // If everyone ends up declined, that's fine — the event just sits there, no auto-cancel.
    const event = await Event.findOneAndUpdate(
      { _id: req.params.id, 'participants.user_id': req.userId },
      { $set: { 'participants.$[elem].status': status } },
      { new: true, arrayFilters: [{ 'elem.user_id': req.userId }] }
    );
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    // Find-or-create a "shadow" trip for the accepting participant, linked to the organizer's
    // trip — see Trip.linkedTripId's doc comment for why this exists (an Event always requires
    // a trip_id, so a participant who owns no trip of their own had nowhere for an accepted
    // invite to live). Exact-id lookup, not fuzzy destination/date matching — idempotent, so
    // accepting a second invite from the same organizer trip reuses the one shadow trip rather
    // than multiplying. Declining never creates one; there's nothing to hold on the invitee's
    // side for something they're not attending.
    if (status === 'accepted') {
      const existingShadow = await Trip.findOne({ user_id: req.userId, linkedTripId: event.trip_id });
      if (!existingShadow) {
        const organizerTrip = await Trip.findById(event.trip_id);
        if (organizerTrip) {
          await Trip.create({
            user_id: req.userId,
            destination: organizerTrip.destination,
            start_date: organizerTrip.start_date,
            end_date: organizerTrip.end_date,
            timezone: organizerTrip.timezone,
            baseLocations: organizerTrip.baseLocations,
            linkedTripId: organizerTrip._id
          });
        }
      }
    }

    res.json(event);
  } catch (error) {
    reportError(error, req, 'respond to event failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/events/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const event = await Event.findOneAndDelete({ _id: req.params.id, created_by: req.userId });
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }
    // Narrower case of the same cascade as DELETE /api/trips/:id above: deleting this event
    // may have been the trip's last one, which empties it out for any participant's shadow
    // trip (Trip.linkedTripId) mirroring it just as fully as deleting the trip itself would.
    const remainingEvents = await Event.countDocuments({ trip_id: event.trip_id });
    if (remainingEvents === 0) {
      await Trip.deleteMany({ linkedTripId: event.trip_id });
    }
    res.json({ success: true, message: 'Event deleted successfully' });
  } catch (error) {
    reportError(error, req, 'delete event failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Shared by both recommendation endpoints below. Resolves how far "near me" should actually
// reach for this request, then — best-effort, live, every single call, not gated on existing
// coverage — refreshes the Place collection with genuinely nearby Google results at that radius
// before the caller's aggregation runs. Exists because a city can look well-covered in
// aggregate (Paris: 18+ curated places) while a specific hotel has nothing walkable nearby at
// all; ensurePlacesForCity's city-wide "is there enough, period" check can't see that gap, only
// an anchor-centered live query can. See docs/ad-monetization.md-adjacent reasoning captured in
// CHANGELOG.md for the real case (a central Paris hotel) that surfaced this.
//
// No anchor -> nothing to search "nearby" of, so this is a no-op returning the flat
// DEFAULT_MAX_DISTANCE_KM, identical to every request's behavior before this existed.
async function resolveRadiusAndRefreshLive(
  city: string,
  anchor: GeoPoint | null,
  mealWindow: boolean,
  req: AuthedRequest
): Promise<number> {
  if (!anchor) return DEFAULT_MAX_DISTANCE_KM;

  // Open-Meteo's city geocoder (already used for the destination-search autocomplete) returns
  // population for free — reused here rather than adding a second provider. A lookup failure
  // degrades to DEFAULT_MAX_DISTANCE_KM's tier (population: null), not a failed request.
  let population: number | null = null;
  try {
    const results = await searchCities(cityNeedle(city));
    population = results[0]?.population ?? null;
  } catch (err) {
    req.log.warn({ err }, 'city population lookup failed, using default radius tier');
  }

  const liveCategory = mealWindow ? 'Restaurant' : 'Activity';
  const radiusKm = resolveSearchRadiusKm(population, liveCategory);
  await refreshNearbyPlacesLive(city, anchor, radiusKm, liveCategory);
  return radiusKm;
}

// The blind joint-matching endpoint: ranks places against every participant's preference
// tags via a Mongo $setIntersection aggregation, without ever returning a per-participant
// breakdown — nobody's individual preferences leave this function, only the combined score.
app.post('/api/events/:id/recommendations', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const isOrganizer = event.created_by.toString() === req.userId;
    const isParticipant = event.participants.some((p) => p.user_id.toString() === req.userId);
    if (!isOrganizer && !isParticipant) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const trip = await Trip.findById(event.trip_id);
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }

    const participantUserIds = Array.from(new Set([
      event.created_by.toString(),
      ...event.participants.map((p) => p.user_id.toString())
    ]));
    const users = await User.find({ _id: { $in: participantUserIds } });

    const durationMinutes = Math.round((event.end_time.getTime() - event.start_time.getTime()) / 60000);
    const timezone = trip.timezone || 'UTC';
    // Organizer's meal-time preference decides the window, not each participant's — they're
    // the one who picked this event's time, and there's no single "meal time" that could
    // represent multiple people's preferences at once anyway.
    const organizer = users.find(u => u._id.toString() === event.created_by.toString());
    const mealWindow = isMealWindow(event.start_time, timezone, organizer?.preferences);
    const query = buildCityDurationQuery(trip.destination, durationMinutes, mealWindow);
    const anchor = resolveAnchorForDate(trip.baseLocations || [], event.start_time);
    const radiusKm = await resolveRadiusAndRefreshLive(trip.destination, anchor, mealWindow, req);

    // Per-participant intersection-size fields are computed here but deliberately never
    // included in the final $project below — only the combined jointScore leaves this
    // aggregation, so no participant's individual match strength is ever attributable.
    const scoreFields: Record<string, unknown> = {};
    const scoreFieldNames: string[] = [];
    users.forEach((u, idx) => {
      const field = `_matchCount${idx}`;
      scoreFields[field] = { $size: { $setIntersection: ['$tags', flattenPreferenceTags(u.preferences)] } };
      scoreFieldNames.push(`$${field}`);
    });

    const firstStage = anchor
      ? buildGeoNearStage(anchor, radiusKm, query)
      : { $match: { ...query, distanceKm: { $lte: radiusKm } } };

    const places = await Place.aggregate([
      firstStage,
      { $addFields: scoreFields },
      { $addFields: { jointScore: scoreFieldNames.length > 0 ? { $add: scoreFieldNames } : 0 } },
      { $addFields: { rankScore: { $add: ['$jointScore', SOURCE_RANK_BONUS] } } },
      { $sort: { rankScore: -1, rating: -1 } },
      { $limit: 10 },
      { $project: { name: 1, city: 1, category: 1, genre: 1, rating: 1, description: 1, estimatedDuration: 1, distanceKm: 1, jointScore: 1, source: 1, location: 1, address: 1, photoRef: 1 } }
    ]);

    // Tiered shuffle among the top-10 pool: still varies order within a source tier so this
    // doesn't always surface the identical place first, but keeps curated/google ahead of
    // generated filler rather than fully randomizing across the source-priority ordering above.
    res.json(stripPhotoRef(tieredShuffle(places)));
  } catch (error) {
    reportError(error, req, 'joint recommendation failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Solo recommendation endpoint — same real Place collection and deterministic tag-scoring
// as the joint endpoint above (via the shared lib/place-matching helpers), replacing the
// old client-side lib/recommendations.ts path that ran against a static mock array with
// Math.random()-based scoring. No privacy concern here (it's the caller's own preferences),
// so this just scores against one tag set instead of aggregating across participants.
// "Say it" box (docs/differentiation-plan.md, D4): free text → { tags, category, maxDistanceKm }
// for the client to pass straight back to POST /api/recommendations (tagOverride,
// categoryOverride, maxDistanceKm). lib/vibe-interpreter.ts: keyword matcher, plus Claude when
// ANTHROPIC_API_KEY is set. Claude is Premium, with AI_FREE_MONTHLY_LIMIT uses a month on the
// free plan (lib/ai-quota.ts); once that's used, free users get the keyword matcher, which is
// always unlimited. The text is neither stored nor logged.
app.post('/api/recommendations/interpret', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const text = normalizeVibeText(req.body?.text);
    if (!text) return res.status(400).json({ error: 'text is required (1-200 characters)' });
    const user = await User.findById(req.userId).select('subscription aiMonth aiCount');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const premium = isPremiumEntitled(user);
    const client = vibeClient();
    // Free plan: take a use up front (atomic, so parallel requests can't both get through) and
    // hand it back below if Claude wasn't what answered.
    const reserved = !!client && !premium && await reserveAiUse(req.userId!);
    const useClaude = !!client && (premium || reserved);
    const result = await interpretVibe(text, {
      client: useClaude ? client : null,
      onClaudeError: (err) => req.log.warn({ err: errorSummary(err) }, 'vibe interpretation fell back to keywords')
    });
    if (reserved && result.source !== 'claude') await releaseAiUse(req.userId!);
    req.log.info({ event: 'vibe_interpreted', source: result.source, tagCount: result.tags.length }, 'vibe interpreted');
    // aiLimited: Claude is on but this free user's monthly use is spent, so this was keywords.
    const aiLimited = !!client && !premium && !reserved;
    const counters = reserved ? await User.findById(req.userId).select('aiMonth aiCount') : user;
    const aiRemaining = premium || !client ? null : aiUsesRemaining(counters ?? {});
    res.json({ ...result, aiLimited, aiRemaining, aiLimit: AI_FREE_MONTHLY_LIMIT });
  } catch (error) {
    reportError(error, req, 'vibe interpretation failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/recommendations', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { city, durationMinutes, startTimeIso, timezone, maxDistanceKm, tagOverride, categoryOverride, tripId, anchorLat, anchorLng } = req.body;
    if (!city || !durationMinutes || !startTimeIso) {
      return res.status(400).json({ error: 'city, durationMinutes, and startTimeIso are required' });
    }

    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Unlike POST /api/trips, nothing else ever populates places for wherever the user
    // currently is — the Home tab's "Smart Suggestions" queries by live location, which was
    // never necessarily used to create a trip. Best-effort: a population failure shouldn't
    // block the request, just leave it returning fewer/no results.
    await ensurePlacesForCity(city).catch((err) => req.log.warn({ err }, 'places population failed'));

    const zone = timezone || guessTimezoneForCity(city);
    // categoryOverride comes from the "say it" box (POST /api/recommendations/interpret):
    // "dinner with a view" is a restaurant search even at 15:00.
    const mealWindow = categoryOverride === 'Restaurant' ? true
      : categoryOverride === 'Activity' ? false
      : isMealWindow(new Date(startTimeIso), zone, user.preferences);
    // tagOverride lets the "Refine Your Search" flow (trips.tsx) score against a specific set
    // of tags the user picks in the moment ("just show me Museums") instead of always falling
    // back to their saved preference profile — same $setIntersection scoring either way.
    const tags = Array.isArray(tagOverride) && tagOverride.length > 0
      ? tagOverride.filter((t) => typeof t === 'string')
      : flattenPreferenceTags(user.preferences);

    // Real anchor point resolution, highest-precision first: an explicit override (the Home
    // tab's live device location) beats resolving from a trip's baseLocations, which beats
    // falling back to the static-distanceKm path for trips with no anchor yet.
    let anchor: { lat: number; lng: number } | null = null;
    if (typeof anchorLat === 'number' && typeof anchorLng === 'number') {
      anchor = { lat: anchorLat, lng: anchorLng };
    } else if (tripId) {
      const trip = await Trip.findOne({ _id: tripId, user_id: req.userId });
      if (trip) anchor = resolveAnchorForDate(trip.baseLocations || [], new Date(startTimeIso));
    }

    // An explicit maxDistanceKm (recommendation.tsx's "Expand Search Radius") always wins over
    // the population-derived tier — still triggers a live refresh, just at the caller's chosen
    // radius instead of computing one. Otherwise resolveRadiusAndRefreshLive sizes the radius by
    // how dense the destination actually is and live-refreshes nearby Google results at it.
    let effectiveMaxDistanceKm: number;
    if (typeof maxDistanceKm === 'number') {
      effectiveMaxDistanceKm = maxDistanceKm;
      if (anchor) await refreshNearbyPlacesLive(city, anchor, maxDistanceKm, mealWindow ? 'Restaurant' : 'Activity');
    } else {
      effectiveMaxDistanceKm = await resolveRadiusAndRefreshLive(city, anchor, mealWindow, req);
    }

    // location included so the client can chain the next free-time slot's anchor off this
    // slot's top pick (trips.tsx) instead of always anchoring every slot on the trip's static
    // hotel/city location — see the anchor-chaining note in trips.tsx's recommendation-fetch
    // effect for why (e.g. proposing dinner near the afternoon activity, not just near the hotel).
    const projectStage = { $project: { name: 1, city: 1, category: 1, genre: 1, rating: 1, description: 1, estimatedDuration: 1, distanceKm: 1, matchScore: 1, source: 1, location: 1, address: 1, photoRef: 1 } };
    const pipeline: PipelineStage[] = anchor
      ? [
          buildGeoNearStage(anchor, effectiveMaxDistanceKm, buildCityDurationQuery(city, durationMinutes, mealWindow)),
          { $addFields: { matchScore: { $size: { $setIntersection: ['$tags', tags] } } } },
          { $addFields: { rankScore: { $add: ['$matchScore', SOURCE_RANK_BONUS] } } },
          { $sort: { rankScore: -1, rating: -1 } },
          { $limit: 10 },
          projectStage
        ]
      : [
          { $match: buildCityDurationMatchStage(city, durationMinutes, mealWindow, effectiveMaxDistanceKm) },
          { $addFields: { matchScore: { $size: { $setIntersection: ['$tags', tags] } } } },
          { $addFields: { rankScore: { $add: ['$matchScore', SOURCE_RANK_BONUS] } } },
          { $sort: { rankScore: -1, rating: -1 } },
          { $limit: 10 },
          projectStage
        ];

    const places = await Place.aggregate(pipeline);

    // Tiered shuffle among the top-10 pool — still varies order within a source tier (so
    // repeated slots on a trip don't always show the identical top place), but keeps
    // curated/google ranked ahead of generated filler rather than erasing that ordering.
    res.json(stripPhotoRef(tieredShuffle(places)));
  } catch (error) {
    reportError(error, req, 'solo recommendation failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Server-side photo proxy: GOOGLE_PLACES_API_KEY lives only in this process's env and is never
// sent to the client. Places API (New) has no direct image URL — a place's photoRef (a resource
// name, see models/Place.ts) has to be exchanged for actual bytes via Google's Photo Media
// endpoint, which requires the key as a query param. Building that URL client-side (or handing
// the client a pre-built one) would leak the key into the app's own network traffic, so this
// route does the exchange here and streams the result back instead — the client only ever sees
// `${API_URL}/api/places/:id/photo`, never googleapis.com.
//
// Deliberately no `authenticate` here (unlike every other /api route): it's keyed by an opaque
// Mongo ObjectId, serves nothing more sensitive than a tourist-attraction photo Google already
// serves publicly, and React Native's <Image> doesn't attach custom headers without extra
// plumbing — not worth the complexity for content that was never secret to begin with. The
// actual secret (the API key) never reaches this response either way.
app.get('/api/places/:id/photo', async (req: AuthedRequest, res: express.Response) => {
  try {
    const place = await Place.findById(req.params.id);
    if (!place || !place.photoRef) {
      return res.status(404).json({ error: 'No photo available for this place' });
    }
    const apiKey = process.env.GOOGLE_PLACES_API_KEY;
    if (!apiKey) {
      return res.status(404).json({ error: 'Photos are not configured' });
    }

    // maxWidthPx=480 is plenty for a card thumbnail (rendered well under 100px in trips.tsx/
    // recommendation.tsx) while keeping the proxied payload small — Places API bills/sizes by
    // the requested width, not the original asset.
    const fetchPhoto = (photoRef: string) => fetch(
      `https://places.googleapis.com/v1/${photoRef}/media?maxWidthPx=480&key=${apiKey}`,
      { signal: AbortSignal.timeout(8000) }
    );
    let photoRes = await fetchPhoto(place.photoRef);
    // Google's photo names expire, so one stored when the place was cached (weeks ago) gets a
    // 400/404. Look up the place's current photo once, save it, and retry.
    if ((photoRes.status === 400 || photoRes.status === 404) && place.googlePlaceId) {
      const freshRef = await fetchFreshPhotoRef(place.googlePlaceId);
      if (freshRef === null) {
        // Google confirms the place has no photo any more: drop the dead ref so it isn't looked
        // up again and the place stops being picked as a city hero photo.
        await Place.updateOne({ _id: place._id }, { $unset: { photoRef: 1 } });
        req.log.info({ placeId: String(place._id) }, 'place photo ref removed (no photo at Google)');
        return res.status(404).json({ error: 'No photo available for this place' });
      }
      if (freshRef && freshRef !== place.photoRef) {
        await Place.updateOne({ _id: place._id }, { $set: { photoRef: freshRef } });
        photoRes = await fetchPhoto(freshRef);
        req.log.info({ placeId: String(place._id), ok: photoRes.ok }, 'place photo ref refreshed');
      }
    }
    if (!photoRes.ok || !photoRes.body) {
      req.log.warn({ status: photoRes.status, placeId: String(place._id) }, 'place photo fetch from Google failed');
      return res.status(502).json({ error: 'Failed to fetch photo' });
    }

    res.set('Content-Type', photoRes.headers.get('content-type') || 'image/jpeg');
    // Google's own photo bytes for a given photoRef don't change on any timescale that matters
    // here — safe to let clients/CDNs cache this aggressively instead of re-proxying on every
    // card render.
    res.set('Cache-Control', 'public, max-age=86400');
    const buffer = Buffer.from(await photoRes.arrayBuffer());
    res.send(buffer);
  } catch (error) {
    reportError(error, req, 'place photo proxy failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// City hero photo for a trip card: a real Google photo of a landmark in that city (an Eiffel
// Tower for Paris, in the literal example this was built for) — no dedicated Google call
// needed, this rides on the same per-city Place cache every recommendation query already fills
// (ensurePlacesForCity). Tiered rather than a flat "highest-rated place with a photo" query:
// live-tested against Paris, that flat query's #1 result was a 5-star spa — accurate, but not
// what a city's hero photo should be. Landmark-ish Activity genres are tried first, sorted by
// rating; only falls through to "any Activity" then "anything with a photo at all" (a real
// restaurant/spa photo, worse than nothing? no — still beats a blank card) if the city has no
// landmark coverage yet. Returns a Place id the client feeds straight into the existing
// GET /api/places/:id/photo proxy — no new photo plumbing, no API key exposure. No
// `authenticate`, matching that route's own reasoning: an opaque id, a tourist photo Google
// already serves publicly, nothing sensitive.
const CITY_PHOTO_LANDMARK_GENRES = ['Monuments', 'Viewpoints', 'Museums', 'Galleries', 'Parks'];

app.get('/api/places/city-photo', async (req: AuthedRequest, res: express.Response) => {
  try {
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
    if (!city) return res.status(400).json({ error: 'city is required' });

    await ensurePlacesForCity(city).catch((err) => req.log.warn({ err }, 'places population failed'));

    const cityFilter = { city: { $regex: escapeRegExp(cityNeedle(city)), $options: 'i' } };
    const hasPhotoFilter = { photoRef: { $exists: true, $ne: null } };

    const place =
      await Place.findOne({ ...cityFilter, ...hasPhotoFilter, genre: { $in: CITY_PHOTO_LANDMARK_GENRES } }).sort({ rating: -1 })
      ?? await Place.findOne({ ...cityFilter, ...hasPhotoFilter, category: 'Activity' }).sort({ rating: -1 })
      ?? await Place.findOne({ ...cityFilter, ...hasPhotoFilter }).sort({ rating: -1 });

    if (!place) return res.status(404).json({ error: 'No photo available for this city' });
    res.json({ placeId: place._id });
  } catch (error) {
    reportError(error, req, 'city photo lookup failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Single place by id, same field shape as a /api/recommendations entry (via stripPhotoRef).
// Needed so a slot whose OWN recommendation query came back empty can still render a place
// that got scheduled into its time window through a different path (e.g. "Looking for
// something else?" refine search, which queries independently) — trips.tsx falls back to this
// when a scheduled event's place isn't already sitting in that slot's cached recommendations.
// No `authenticate`, same reasoning as the photo proxy: an opaque id, nothing sensitive.
//
// Registered AFTER the literal /api/places/city-photo route above: Express matches routes in
// registration order, and this single-segment `:id` wildcard would otherwise shadow it
// (matching id="city-photo" and never reaching the real handler) if it came first.
app.get('/api/places/:id', async (req: AuthedRequest, res: express.Response) => {
  try {
    const place = await Place.findById(req.params.id);
    if (!place) return res.status(404).json({ error: 'Place not found' });
    const [result] = stripPhotoRef([place]);
    res.json({ ...result, matchScore: 0 });
  } catch (error) {
    reportError(error, req, 'place lookup failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 4. Contacts
app.get('/api/contacts', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const contacts = await Contact.find({ owner_user_id: req.userId });
    res.json(contacts);
  } catch (error) {
    reportError(error, req, 'list contacts failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/contacts', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { name, email, circleTags, contactUserId } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }
    // A contact created with an email but no contactUserId is "pending" — visible in the
    // circle, but not yet a real linked account, so it can't be invited to events (see
    // POST /api/trips/:tripId/events). Auto-linking contactUserId when that email
    // eventually signs up is a deliberately separate, not-yet-built pass.
    const contact = await Contact.create({
      owner_user_id: req.userId,
      name,
      email: email || undefined,
      circle_tags: circleTags || [],
      contact_user_id: contactUserId || null
    });
    req.log.info({ event: 'contact_invited', userId: req.userId, contactId: contact._id.toString(), hasEmail: !!email }, 'contact invited');
    res.json(contact);
  } catch (error) {
    reportError(error, req, 'create contact failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/contacts/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { name, circleTags, contactUserId } = req.body;
    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name;
    if (circleTags !== undefined) updateData.circle_tags = circleTags;
    if (contactUserId !== undefined) updateData.contact_user_id = contactUserId;

    const contact = await Contact.findOneAndUpdate(
      { _id: req.params.id, owner_user_id: req.userId },
      { $set: updateData },
      { new: true }
    );
    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    res.json(contact);
  } catch (error) {
    reportError(error, req, 'update contact failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/contacts/:id', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const contact = await Contact.findOneAndDelete({ _id: req.params.id, owner_user_id: req.userId });
    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    res.json({ success: true, message: 'Contact deleted successfully' });
  } catch (error) {
    reportError(error, req, 'delete contact failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 4a. Suggestions — the "Have a suggestion for Odys.ai?" form on Profile (see
// components/profile/suggestion-form-modal.tsx). The suggestion is durably saved to Mongo the
// moment this succeeds; the admin-notification email is best-effort on top of that (see
// lib/mailer.ts — a safe no-op until a real mail relay is configured), never a precondition
// for a 200 here. Read the user from the authenticated request, never a client-supplied name —
// same hardening as every other write route in this file.
app.post('/api/suggestions', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) {
      return res.status(400).json({ error: 'text is required' });
    }
    if (text.length > 1500) {
      return res.status(400).json({ error: 'text must be 1500 characters or fewer' });
    }

    // The suggestion itself is the one thing that must succeed for a 200 here — it's the
    // durable source of truth (see models/Suggestion.ts). Any failure below this point (the
    // best-effort admin-notification email) is caught separately and never turns into a
    // client-facing error, per the doc's explicit call: the user shouldn't see an error for
    // an email-relay gap that isn't their problem to know about.
    const kind = parseFeedbackKind(req.body?.kind);
    const context = sanitizeFeedbackContext(req.body?.context);
    const suggestion = await Suggestion.create({ user: req.userId, text, kind, ...(context ? { context } : {}) });

    try {
      const user = await User.findById(req.userId).select('full_name email');
      const { sent } = await sendMail({
        to: 'admin@odys.ai',
        subject: kind === 'problem' ? 'New Odys.ai problem report' : 'New Odys.ai suggestion',
        text: `From: ${user?.full_name || user?.email || req.userId}\n${context ? `${Object.values(context).join(' · ')}\n` : ''}\n${text}`
      });
      if (sent) {
        suggestion.emailed = true;
        await suggestion.save();
      }
      req.log.info({ event: 'suggestion_submitted', userId: req.userId, suggestionId: suggestion._id.toString(), kind, emailed: sent }, 'suggestion submitted');
    } catch (mailError) {
      reportError(mailError, req, 'suggestion email notification failed');
    }

    res.json({ success: true });
  } catch (error) {
    reportError(error, req, 'create suggestion failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 4b. Friend requests — real-account-to-real-account consent step for becoming contacts.
// Deliberately separate from POST /api/contacts (the invite-by-email flow for someone who
// doesn't have an account yet, see app/(tabs)/social.tsx's Invite modal): a FriendRequest
// only ever targets an existing User, looked up by email, and requires the recipient to
// accept before any Contact document is created — invite-by-email stays unilateral by
// design, this is not.
app.post('/api/friend-requests', strictLimiter, authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { toEmail, circleTag } = req.body;
    if (!toEmail || !circleTag) {
      return res.status(400).json({ error: 'toEmail and circleTag are required' });
    }

    const toUser = await User.findOne({ email: toEmail });
    if (!toUser) {
      // Real-account-to-real-account only, by design (see models/FriendRequest.ts) — if
      // nobody has signed up with this email yet, tell the sender clearly rather than
      // silently creating a request nobody can ever see. The invite-by-email flow (POST
      // /api/contacts) is the right tool for that case instead.
      return res.status(404).json({ error: 'No Odys.ai account exists for that email yet. Invite them by email instead — you can send a friend request once they join.' });
    }
    if (toUser._id.toString() === req.userId) {
      return res.status(400).json({ error: "You can't send a friend request to yourself" });
    }

    // Block duplicate pending requests in EITHER direction between these two users, rather
    // than treating an opposite-direction pending request as an implicit accept — accepting
    // is a deliberate act that also requires the recipient to choose their own circle_tag
    // (see /respond below), so it shouldn't happen implicitly as a side effect of someone
    // else also trying to add them.
    const existing = await FriendRequest.findOne({
      status: 'pending',
      $or: [
        { from_user_id: req.userId, to_user_id: toUser._id },
        { from_user_id: toUser._id, to_user_id: req.userId }
      ]
    });
    if (existing) {
      return res.status(400).json({ error: 'You already have a pending friend request with this person' });
    }

    const request = await FriendRequest.create({
      from_user_id: req.userId,
      to_user_id: toUser._id,
      circle_tag: circleTag,
      status: 'pending'
    });
    req.log.info({ event: 'friend_request_sent', userId: req.userId, toUserId: toUser._id.toString(), requestId: request._id.toString() }, 'friend request sent');

    // Best-effort push notification — never blocks/fails the friend request itself. See
    // lib/push-notifications.ts; failure (missing token, network error, bad token) is
    // caught and logged there already, but this is wrapped again here for defense in depth,
    // same as every ensurePlacesForCity call site in this file.
    try {
      if (toUser.expoPushToken) {
        const fromUser = await User.findById(req.userId).select('full_name');
        await sendPushNotification(
          toUser.expoPushToken,
          'New friend request',
          `${fromUser?.full_name || 'Someone'} wants to connect with you on Odys.ai`,
          { type: 'friend_request', requestId: request._id.toString() }
        );
      }
    } catch (err) {
      req.log.warn({ err }, 'friend request push send failed');
    }

    res.json(request);
  } catch (error) {
    reportError(error, req, 'send friend request failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/friend-requests/incoming', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const requests = await FriendRequest.find({ to_user_id: req.userId, status: 'pending' })
      .populate('from_user_id', 'full_name email avatar_url')
      .sort({ createdAt: -1 });
    res.json(requests);
  } catch (error) {
    reportError(error, req, 'list incoming friend requests failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/friend-requests/sent', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const requests = await FriendRequest.find({ from_user_id: req.userId, status: 'pending' })
      .populate('to_user_id', 'full_name email avatar_url')
      .sort({ createdAt: -1 });
    res.json(requests);
  } catch (error) {
    reportError(error, req, 'list sent friend requests failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/friend-requests/:id/respond', authenticate, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { status, circleTag } = req.body;
    if (status !== 'accepted' && status !== 'declined') {
      return res.status(400).json({ error: 'status must be "accepted" or "declined"' });
    }
    if (status === 'accepted' && !circleTag) {
      return res.status(400).json({ error: 'circleTag is required to accept a friend request' });
    }

    // Scoped to to_user_id so only the recipient can respond — mirrors the participant
    // scoping on PUT /api/events/:id/respond.
    const request = await FriendRequest.findOne({ _id: req.params.id, to_user_id: req.userId, status: 'pending' });
    if (!request) {
      return res.status(404).json({ error: 'Friend request not found' });
    }

    if (status === 'declined') {
      request.status = 'declined';
      await request.save();
      return res.json(request);
    }

    // Accepted: create the reciprocal Contact pair in one go. Each side gets to file the
    // other under their own choice of circle — the sender already chose theirs when they
    // sent the request (request.circle_tag), the recipient chooses theirs right now
    // (circleTag from the request body), independently. This is the one place in the app
    // that links two real accounts as contacts of each other automatically.
    const [fromUser, toUser] = await Promise.all([
      User.findById(request.from_user_id),
      User.findById(request.to_user_id)
    ]);
    if (!fromUser || !toUser) {
      return res.status(404).json({ error: 'One of the users in this request no longer exists' });
    }

    // Upsert rather than unconditional create: an unlink-then-re-friend (one side deletes
    // their own Contact document via DELETE /api/contacts/:id, then a fresh FriendRequest is
    // sent and accepted — allowed since the /api/friend-requests POST above only guards
    // against a duplicate PENDING request, not an existing Contact) must not leave the OTHER
    // side, whose original Contact was never touched, with two Contact docs for the same
    // person. Matching on owner_user_id + contact_user_id and using $addToSet for circle_tags
    // means: no existing Contact -> create it (the normal case); existing Contact -> just make
    // sure it carries the newly-chosen circle tag, without duplicating the document or the tag.
    await Promise.all([
      Contact.findOneAndUpdate(
        { owner_user_id: request.from_user_id, contact_user_id: request.to_user_id },
        {
          $set: { name: toUser.full_name || toUser.email, email: toUser.email },
          $addToSet: { circle_tags: request.circle_tag }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ),
      Contact.findOneAndUpdate(
        { owner_user_id: request.to_user_id, contact_user_id: request.from_user_id },
        {
          $set: { name: fromUser.full_name || fromUser.email, email: fromUser.email },
          $addToSet: { circle_tags: circleTag }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )
    ]);

    request.status = 'accepted';
    await request.save();
    req.log.info({ event: 'friend_request_accepted', userId: req.userId, requestId: request._id.toString() }, 'friend request accepted');
    res.json(request);
  } catch (error) {
    reportError(error, req, 'respond to friend request failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 5. Admin — local-only tool for curating vetted places (public/admin.html). No
// `authenticate` middleware anywhere in this section, by design: this is a local dev tool,
// never meant to be exposed beyond localhost. Every write here is forced to
// source: 'curated' server-side, regardless of what a client sends, so this is the one and
// only path that can create permanent, vetted entries — everything else in the app only
// ever produces source: 'generated' filler (see lib/places-population.ts).
app.get('/admin/api/places', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const filter: Record<string, unknown> = {};
    if (typeof req.query.city === 'string' && req.query.city.trim()) {
      filter.city = { $regex: `^${escapeRegExp(req.query.city.trim())}$`, $options: 'i' };
    }
    const places = await Place.find(filter).sort({ city: 1, name: 1 });
    res.json(places);
  } catch (error) {
    reportError(error, req, 'list admin places failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/admin/api/places', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { name, city, category, genre, rating, description, estimatedDuration, distanceKm } = req.body;
    if (!name || !city || !category || !genre) {
      return res.status(400).json({ error: 'name, city, category, and genre are required' });
    }
    const place = await Place.create({
      name,
      city,
      category,
      genre,
      tags: [category, genre],
      rating: rating ?? 4.5,
      description: description || '',
      estimatedDuration: estimatedDuration ?? 60,
      distanceKm: distanceKm ?? 1,
      source: 'curated'
    });
    res.json(place);
  } catch (error) {
    reportError(error, req, 'create admin place failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/admin/api/places/:id', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { name, city, category, genre, rating, description, estimatedDuration, distanceKm } = req.body;
    const updateData: Record<string, unknown> = { source: 'curated' };
    if (name !== undefined) updateData.name = name;
    if (city !== undefined) updateData.city = city;
    if (rating !== undefined) updateData.rating = rating;
    if (description !== undefined) updateData.description = description;
    if (estimatedDuration !== undefined) updateData.estimatedDuration = estimatedDuration;
    if (distanceKm !== undefined) updateData.distanceKm = distanceKm;
    if (category !== undefined) updateData.category = category;
    if (genre !== undefined) updateData.genre = genre;
    // Tags are re-derived whenever category/genre change, so they never drift out of sync.
    if (category !== undefined || genre !== undefined) {
      const existing = await Place.findById(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Place not found' });
      }
      updateData.tags = [category ?? existing.category, genre ?? existing.genre];
    }

    const place = await Place.findByIdAndUpdate(req.params.id, { $set: updateData }, { new: true });
    if (!place) {
      return res.status(404).json({ error: 'Place not found' });
    }
    res.json(place);
  } catch (error) {
    reportError(error, req, 'update admin place failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/admin/api/places/:id', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const place = await Place.findByIdAndDelete(req.params.id);
    if (!place) {
      return res.status(404).json({ error: 'Place not found' });
    }
    res.json({ success: true, message: 'Place deleted successfully' });
  } catch (error) {
    reportError(error, req, 'delete admin place failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Manual subscription override — the actual entitlement-testing lever this feature exists
// for (docs/monetization-strategy.md: "manual/admin way to mark a test account as 'paid' so
// multiple test users can validate the whole flow end-to-end", explicitly WITHOUT a real
// RevenueCat/Play Billing/Stripe integration, which is separate future work). Same
// requireAdminToken shared-secret gate as /admin/api/places above — a single ops tool, not a
// per-user resource. Writes directly via User.findByIdAndUpdate, bypassing
// USER_UPDATABLE_FIELDS entirely (same reasoning as expoPushToken/lastAppAccess's own
// dedicated routes: `subscription` must never be reachable through the client-facing
// PUT /api/users/:id).
const VALID_SUBSCRIPTION_TIERS = ['free', 'premium'] as const;
const VALID_SUBSCRIPTION_STATUSES = ['active', 'grace_period', 'canceled', 'expired'] as const;
const VALID_SUBSCRIPTION_PLATFORMS = ['ios', 'android', 'web'] as const;

app.get('/admin/api/users/:id/subscription', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const user = await User.findById(req.params.id).select('email subscription');
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ userId: user._id, email: user.email, subscription: user.subscription || null });
  } catch (error) {
    reportError(error, req, 'get admin user subscription failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/admin/api/users/:id/subscription', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const { tier, status, platform, currentPeriodEnd } = req.body;
    if (!VALID_SUBSCRIPTION_TIERS.includes(tier)) {
      return res.status(400).json({ error: `tier must be one of: ${VALID_SUBSCRIPTION_TIERS.join(', ')}` });
    }
    if (!VALID_SUBSCRIPTION_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${VALID_SUBSCRIPTION_STATUSES.join(', ')}` });
    }
    if (platform !== undefined && !VALID_SUBSCRIPTION_PLATFORMS.includes(platform)) {
      return res.status(400).json({ error: `platform must be one of: ${VALID_SUBSCRIPTION_PLATFORMS.join(', ')}` });
    }
    const subscription: Record<string, any> = { tier, status, source: 'admin' };
    if (platform !== undefined) subscription.platform = platform;
    if (currentPeriodEnd !== undefined) subscription.currentPeriodEnd = new Date(currentPeriodEnd);

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $set: { subscription } },
      { new: true, runValidators: true }
    ).select('email subscription');
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    req.log.info({ event: 'admin_subscription_override', userId: user._id.toString(), subscription: user.subscription }, 'admin set user subscription');
    res.json({ userId: user._id, email: user.email, subscription: user.subscription || null });
  } catch (error) {
    reportError(error, req, 'set admin user subscription failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// RevenueCat webhook — the only writer of real (non-admin) subscription state. Maps each event
// through lib/revenuecat-events.ts and writes User.subscription. Responds 200 to anything it
// deliberately ignores (unknown user, other entitlement, stale event) so RevenueCat doesn't
// retry it; a 5xx (DB error, or requireDatabaseReady during a cold start) makes RevenueCat retry
// with backoff, which is what we want there. No `authenticate`: RevenueCat isn't a user — the
// shared Authorization secret is the auth.
app.post('/api/webhooks/revenuecat', async (req: AuthedRequest, res: express.Response) => {
  if (!REVENUECAT_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'RevenueCat webhook is disabled: REVENUECAT_WEBHOOK_SECRET is not configured on the server.' });
  }
  const header = req.headers.authorization;
  // Accept the secret as-is or "Bearer <secret>", whichever way it was entered in RevenueCat.
  const provided = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : '';
  if (!provided || !timingSafeStringEqual(provided, REVENUECAT_WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Invalid authorization' });
  }

  try {
    const event = req.body?.event;
    const logBase = { event: 'revenuecat_webhook', rcEventId: event?.id, rcType: event?.type, rcEnvironment: event?.environment };
    const userId = event ? resolveOdysUserId(event) : null;
    if (!userId) {
      req.log.warn({ ...logBase, appUserId: event?.app_user_id }, 'revenuecat webhook: no Odys user id on event, ignored');
      return res.json({ ok: true, ignored: 'no matching user id' });
    }
    const user = await User.findById(userId).select('subscription');
    if (!user) {
      req.log.warn({ ...logBase, userId }, 'revenuecat webhook: user not found, ignored');
      return res.json({ ok: true, ignored: 'user not found' });
    }

    const result = mapRevenueCatEvent(event, user.subscription?.lastEventAt);
    if (result.action === 'ignore') {
      req.log.info({ ...logBase, userId, reason: result.reason }, 'revenuecat webhook ignored');
      return res.json({ ok: true, ignored: result.reason });
    }

    // Conditional write, so two concurrent deliveries can't apply out of order between the read
    // above and this update.
    const eventAt = result.subscription.lastEventAt;
    const write = await User.updateOne(
      { _id: userId, $or: [{ 'subscription.lastEventAt': { $exists: false } }, { 'subscription.lastEventAt': { $lte: eventAt } }] },
      { $set: { subscription: result.subscription } },
      { runValidators: true }
    );
    req.log.info({ ...logBase, userId, applied: write.modifiedCount > 0, subscription: result.subscription }, 'revenuecat webhook processed');
    res.json({ ok: true });
  } catch (error) {
    reportError(error, req, 'revenuecat webhook failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin user list + billing overview for public/admin.html's "Users & Billing" tab. Read-only
// here; plan changes go through PUT /admin/api/users/:id/subscription above. Explicit field
// selection — avatar_url is a base64 data URI (see lib/avatar.ts) and would bloat a list
// response, and encryptedDataKey has no business leaving the server.
const ADMIN_USER_LIST_FIELDS = 'email full_name firstName lastName google_id createdAt lastAppAccess subscription';
const ADMIN_USER_LIST_LIMIT = 200;

app.get('/admin/api/users', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const filter: Record<string, unknown> = {};
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      const rx = { $regex: escapeRegExp(q), $options: 'i' };
      filter.$or = [{ email: rx }, { full_name: rx }, { firstName: rx }, { lastName: rx }];
    }
    const plan = typeof req.query.plan === 'string' ? req.query.plan : '';
    if (plan === 'free') {
      filter.$and = [{ $or: [{ 'subscription.tier': { $ne: 'premium' } }, { subscription: { $exists: false } }] }];
    } else if (plan === 'premium') {
      filter['subscription.tier'] = 'premium';
    }
    const users = await User.find(filter)
      .select(ADMIN_USER_LIST_FIELDS)
      .sort({ createdAt: -1 })
      .limit(ADMIN_USER_LIST_LIMIT)
      .lean();

    // One aggregation for this month's trip-creation counts across the whole page, instead
    // of a getTripQuotaForUser round-trip per row.
    const { start, end } = getCurrentMonthBoundaries();
    const counts = await TripCreationEvent.aggregate([
      { $match: { user_id: { $in: users.map((u) => u._id) }, createdAt: { $gte: start, $lt: end } } },
      { $group: { _id: '$user_id', n: { $sum: 1 } } }
    ]);
    const countByUser = new Map(counts.map((c) => [c._id.toString(), c.n]));

    res.json({
      users: users.map((u) => ({
        ...u,
        tripsThisMonth: countByUser.get(u._id.toString()) || 0,
        premiumEntitled: isPremiumEntitled(u)
      })),
      truncated: users.length === ADMIN_USER_LIST_LIMIT
    });
  } catch (error) {
    reportError(error, req, 'list admin users failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/admin/api/billing/summary', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const users = await User.find({}).select('subscription').lean();
    const summary = summarizeSubscriptions(users.map((u) => u.subscription));
    const tripCap = await getMonthlyTripCap();

    // Free (non-entitled) users who've already used this month's full allowance — the
    // people most likely to hit the paywall, so worth watching during the beta.
    const { start, end } = getCurrentMonthBoundaries();
    const atCapGroups = await TripCreationEvent.aggregate([
      { $match: { createdAt: { $gte: start, $lt: end } } },
      { $group: { _id: '$user_id', n: { $sum: 1 } } },
      { $match: { n: { $gte: tripCap } } }
    ]);
    const entitledIds = new Set(users.filter((u) => isPremiumEntitled(u)).map((u) => u._id.toString()));
    const freeUsersAtCap = atCapGroups.filter((g) => !entitledIds.has(g._id.toString())).length;

    res.json({ ...summary, tripCap, freeUsersAtCap, monthStart: start.toISOString(), monthEnd: end.toISOString() });
  } catch (error) {
    reportError(error, req, 'admin billing summary failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// The free-tier monthly cap, previously only changeable via a direct Mongo edit of the
// AppConfig doc (see lib/trip-quota.ts).
app.get('/admin/api/app-config/trip-cap', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    res.json({ value: await getMonthlyTripCap(), max: MAX_MONTHLY_TRIP_CAP });
  } catch (error) {
    reportError(error, req, 'get admin trip cap failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/admin/api/app-config/trip-cap', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const value = parseTripCap(req.body?.value);
    if (value === null) {
      return res.status(400).json({ error: `value must be a whole number between 1 and ${MAX_MONTHLY_TRIP_CAP}` });
    }
    await setMonthlyTripCap(value);
    req.log.info({ event: 'admin_trip_cap_change', value }, 'admin set free-tier monthly trip cap');
    res.json({ value, max: MAX_MONTHLY_TRIP_CAP });
  } catch (error) {
    reportError(error, req, 'set admin trip cap failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// What testers send from Profile ("Have a suggestion" / "Report a problem"). The emailed
// notification is inert without a mail relay (lib/mailer.ts), so this list is where feedback
// actually gets read.
app.get('/admin/api/feedback', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const filter = req.query.kind === 'problem' ? { kind: 'problem' } : {};
    const items = await Suggestion.find(filter)
      .sort({ createdAt: -1 })
      .limit(ADMIN_USER_LIST_LIMIT)
      .populate<{ user: { email?: string; full_name?: string } | null }>('user', 'email full_name')
      .lean();
    res.json({
      feedback: items.map((s) => ({
        _id: s._id,
        kind: s.kind || 'suggestion',
        text: s.text,
        context: s.context || null,
        createdAt: s.createdAt,
        user: s.user ? { email: s.user.email, full_name: s.user.full_name } : null
      }))
    });
  } catch (error) {
    reportError(error, req, 'list admin feedback failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Web deletion requests (POST /api/account-deletion-requests) wait here for a human: confirm
// with the address's owner out of band, then delete the account or dismiss the request.
app.get('/admin/api/deletion-requests', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    const requests = await AccountDeletionRequest.find().sort({ createdAt: 1 }).limit(ADMIN_USER_LIST_LIMIT).lean();
    // Stored lowercased, but account emails are kept as typed at signup — match case-insensitively.
    const withAccounts = await Promise.all(requests.map(async (r) => {
      const user = await User.findOne({ email: { $regex: `^${escapeRegExp(r.email)}$`, $options: 'i' } })
        .select('email full_name')
        .lean();
      return { _id: r._id, email: r.email, createdAt: r.createdAt, user: user ? { _id: user._id, email: user.email, full_name: user.full_name } : null };
    }));
    res.json({ requests: withAccounts });
  } catch (error) {
    reportError(error, req, 'list account deletion requests failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/admin/api/deletion-requests/:id', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    if (!isObjectIdString(req.params.id)) {
      return res.status(400).json({ error: 'Invalid request id' });
    }
    const removed = await AccountDeletionRequest.findByIdAndDelete(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: 'Request not found' });
    }
    res.json({ success: true });
  } catch (error) {
    reportError(error, req, 'dismiss account deletion request failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/admin/api/users/:id', adminLimiter, requireAdminToken, async (req: AuthedRequest, res: express.Response) => {
  try {
    if (!isObjectIdString(req.params.id)) {
      return res.status(400).json({ error: 'Invalid user id' });
    }
    const affected = await deleteAccountData(req.params.id, req.log);
    if (!affected) {
      return res.status(404).json({ error: 'User not found' });
    }
    req.log.info({ event: 'account_deleted', via: 'admin', affected }, 'account deleted');
    res.json({ success: true, affected });
  } catch (error) {
    reportError(error, req, 'admin delete account failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Catches anything a route throws without handling (most routes catch their own and call
// reportError above). Must come after every route.
Sentry.setupExpressErrorHandler(app);

// Last stop for an unhandled error, after Sentry has captured it: log it and answer with a plain
// JSON 500. Without this, Express's own error page would echo the stack trace to the caller
// whenever NODE_ENV isn't "production".
app.use((err: unknown, req: AuthedRequest, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  req.log.error({ err }, 'unhandled route error');
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(port, () => {
  logger.info({ port }, 'Express API server running');
});
