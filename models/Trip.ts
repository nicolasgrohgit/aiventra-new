import mongoose, { Schema, Document } from 'mongoose';

export interface ITrip extends Document {
  user_id: mongoose.Types.ObjectId;
  destination: string;
  start_date: Date;
  end_date: Date;
  timezone?: string; // IANA zone (e.g. "Europe/Paris") the destination's day/free-time math is computed in
  // Circles that can see this specific trip's destination/dates as a "traveling there"
  // presence signal. Empty by default (private); opt-in only, editable anytime (not just at
  // creation). See models/User.ts's homebaseSharedCircles for the parallel "lives there"
  // signal — these are deliberately separate, since one is date-bound and one isn't.
  sharedWithCircles: string[];
  // AI Schedule Proposals slots the user has explicitly hidden as not applicable (e.g. a
  // calendar-derived midday gap while genuinely still at work). Keyed by
  // `${proposal.startTime.toISOString()}-${proposal.type}` — see POST/DELETE
  // /api/trips/:tripId/dismissed-slots in server.ts. Purely a display filter; manually adding
  // something to a dismissed window via Propose/Refine is unaffected.
  dismissedSlots: string[];
  // Real anchor point(s) for "near me" distance filtering (see lib/place-matching.ts's
  // buildGeoNearStage) — an array from day one even though today's UI only ever produces one
  // entry, since this app is 1 trip = 1 city today but may become 1 trip = N cities later; an
  // array needs no migration when that day comes, a scalar field would. 'city' is the free
  // centroid fallback (from the destination autocomplete's own geocoding, previously
  // discarded); 'hotel' is the higher-precision geocoded accommodation point when the user
  // provides one. Query-side: pick the entry whose date range contains the slot being queried,
  // preferring 'hotel' over 'city' for that range.
  baseLocations: {
    label: string;
    lat: number;
    lng: number;
    source: 'hotel' | 'city';
    startDate: Date;
    endDate: Date;
  }[];
  // Set only on a "shadow" trip auto-created for an event participant (see PUT
  // /api/events/:id/respond in server.ts) — points at the ORGANIZER's trip this was mirrored
  // from. An Event always requires a trip_id (see models/Event.ts), so a participant who owns
  // no trip of their own had nowhere for an accepted invite to live: it only ever showed up in
  // the disconnected "Your Invites" modal, and vanished from view entirely for anyone with zero
  // trips once they'd responded to everything pending (live-reported as "can't see anything in
  // the trips"). Exact-id matching here rather than fuzzy destination/date matching, since a
  // fragile string/date join is worse than an explicit link. GET /api/trips/:tripId/events
  // resolves a linked trip's events from the ORIGINAL trip_id, filtered to events this
  // participant is actually invited to — never the organizer's full itinerary.
  linkedTripId?: mongoose.Types.ObjectId;
  overlapNotifiedKeys: string[];
  freeWindows: { start: Date; end: Date }[];
  mutualNotifiedKeys: string[];
}

const TripSchema = new Schema<ITrip>({
  user_id: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  destination: { type: String, required: true },
  start_date: { type: Date, required: true },
  end_date: { type: Date, required: true },
  timezone: { type: String },
  sharedWithCircles: { type: [String], default: [] },
  dismissedSlots: { type: [String], default: [] },
  baseLocations: {
    type: [{
      label: { type: String, required: true },
      lat: { type: Number, required: true },
      lng: { type: Number, required: true },
      source: { type: String, enum: ['hotel', 'city'], required: true },
      startDate: { type: Date, required: true },
      endDate: { type: Date, required: true }
    }],
    default: []
  },
  linkedTripId: { type: Schema.Types.ObjectId, ref: 'Trip' },
  // Overlap alerts already sent for this trip, as "<otherUserId>:<city>" (server.ts,
  // notifyTripOverlaps / lib/presence-overlap.ts) — one alert per pair per trip and city.
  overlapNotifiedKeys: { type: [String], default: [] },
  // When the owner is free on this trip — start/end only, coarsened to 15 minutes, never what
  // fills the rest of the day. Uploaded by the app (hooks/useFreeWindowSharing.ts) only while
  // the owner shares free time with at least one circle (User.freeTimeSharedCircles), cleared
  // when they stop. Read by GET /api/friends-nearby for "both free" (lib/window-overlap.ts).
  freeWindows: {
    type: [{ _id: false, start: { type: Date, required: true }, end: { type: Date, required: true } }],
    default: []
  },
  // Mutual-window pushes already sent to this trip's owner, as "<otherUserId>:<window start>".
  mutualNotifiedKeys: { type: [String], default: [] },
  // Events (created or imported) live in their own collection, queried by trip_id — see
  // models/Event.ts. They used to be embedded here, but an embedded array can't be queried
  // from the invited participant's side ("events I'm invited to") without scanning every
  // other user's trips.
}, { timestamps: true });

export default (mongoose.models.Trip as mongoose.Model<ITrip>) || mongoose.model<ITrip>('Trip', TripSchema);
