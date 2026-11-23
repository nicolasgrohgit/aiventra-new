// Who is in the same city at the same time — pure, no database (lib/presence-overlap.test.ts).
// Used by GET /api/friends-nearby (what I can see right now) and by the overlap alerts sent
// when a trip is created or changed (docs/differentiation-plan.md, D1).
//
// Visibility is sharer-driven and never symmetric: I see Sam's trip only if Sam has a contact
// pointing at me, tagged with a circle Sam shared that trip (or Sam's home city) with. How I
// filed Sam in my own contacts is irrelevant to what I see of Sam. Overlap alerts follow the
// same rule in each direction separately.

export interface PresenceTrip {
  id: string;
  userId: string;
  destination: string;
  start: Date;
  end: Date;
  sharedWithCircles: string[];
  // A participant's copy of someone else's trip (Trip.linkedTripId). Shown in friends-nearby
  // like any shared trip, but never the subject of an overlap alert: the participant joined
  // the organizer's trip, so "you'll both be there" is already known to both.
  linkedTripId?: string | null;
}

export interface PresenceUser {
  id: string;
  name: string;
  homebase?: string | null;
  homebaseSharedCircles: string[];
}

// For each other user: the circles that user filed the viewer under.
export type CircleIndex = Map<string, Set<string>>;

export function cityKey(city: string): string {
  return city.split(',')[0].trim().toLowerCase();
}

// Same tolerance as the friends-nearby regex: either value may be "City" or "City, Country".
export function sameCity(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ka = cityKey(a);
  const kb = cityKey(b);
  return ka.length > 0 && kb.length > 0 && (ka.includes(kb) || kb.includes(ka));
}

export function rangesOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart.getTime() <= bEnd.getTime() && bStart.getTime() <= aEnd.getTime();
}

export function sharesWith(sharedCircles: string[] | undefined, circlesViewerIsIn: Set<string> | undefined): boolean {
  if (!sharedCircles?.length || !circlesViewerIsIn?.size) return false;
  return sharedCircles.some((c) => circlesViewerIsIn.has(c));
}

export type PresenceMatch =
  | { type: 'lives_here' }
  | { type: 'visiting'; tripId: string; startDate: Date; endDate: Date };

// What the viewer can see of `other` in `city` (optionally limited to a date range) — the
// matching half of GET /api/friends-nearby.
export function visiblePresence(
  other: PresenceUser,
  otherTrips: PresenceTrip[],
  city: string,
  circlesOtherPutViewerIn: Set<string> | undefined,
  range?: { start: Date; end: Date } | null,
): PresenceMatch[] {
  const matches: PresenceMatch[] = [];
  if (sameCity(other.homebase, city) && sharesWith(other.homebaseSharedCircles, circlesOtherPutViewerIn)) {
    matches.push({ type: 'lives_here' });
  }
  for (const t of otherTrips) {
    if (t.userId !== other.id) continue;
    if (!sameCity(t.destination, city)) continue;
    if (range && !rangesOverlap(t.start, t.end, range.start, range.end)) continue;
    if (!sharesWith(t.sharedWithCircles, circlesOtherPutViewerIn)) continue;
    matches.push({ type: 'visiting', tripId: t.id, startDate: t.start, endDate: t.end });
  }
  return matches;
}

// One side of an overlap alert: what the recipient is told about the other person.
export interface OverlapNotice {
  kind: 'visiting' | 'lives_here';
  from: Date;
  to: Date;
  // The other person's trip, when they are visiting (so its dedup list can be updated too).
  otherTripId?: string;
}

export interface TripOverlap {
  otherUserId: string;
  // Tell the trip's owner about the other person (the other person shares with the owner).
  toOwner: OverlapNotice | null;
  // Tell the other person about the owner's trip (the owner shares this trip with them).
  toOther: OverlapNotice | null;
}

function intersect(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) {
  return {
    from: new Date(Math.max(aStart.getTime(), bStart.getTime())),
    to: new Date(Math.min(aEnd.getTime(), bEnd.getTime())),
  };
}

// The overlaps a trip creates, for overlap alerts. `notifiedKeys` is the trip's dedup list
// (overlapNotificationKey); pairs already in it are skipped, so each pair hears about a trip
// once per city — changing the dates in the same city doesn't re-notify, moving it does.
export function findTripOverlaps(input: {
  trip: PresenceTrip;
  others: PresenceUser[];
  otherTrips: PresenceTrip[];
  circlesOthersPutOwnerIn: CircleIndex;
  circlesOwnerPutOthersIn: CircleIndex;
  notifiedKeys?: string[];
  now?: Date;
}): TripOverlap[] {
  const { trip, others, otherTrips, circlesOthersPutOwnerIn, circlesOwnerPutOthersIn } = input;
  const now = input.now ?? new Date();
  if (trip.linkedTripId || trip.end.getTime() < now.getTime()) return [];
  const notified = new Set(input.notifiedKeys ?? []);
  const results: TripOverlap[] = [];

  for (const other of others) {
    if (other.id === trip.userId) continue;
    if (notified.has(overlapNotificationKey(other.id, trip.destination))) continue;

    // The other person's own trips there, at the same time (not participant copies).
    const theirTrips = otherTrips.filter((t) =>
      t.userId === other.id && !t.linkedTripId && sameCity(t.destination, trip.destination)
      && rangesOverlap(t.start, t.end, trip.start, trip.end));
    const livesThere = sameCity(other.homebase, trip.destination);

    // Owner's side: only what the other person chose to share with the owner.
    let toOwner: OverlapNotice | null = null;
    const sharedTrip = theirTrips.find((t) => sharesWith(t.sharedWithCircles, circlesOthersPutOwnerIn.get(other.id)));
    if (sharedTrip) {
      toOwner = { kind: 'visiting', ...intersect(trip.start, trip.end, sharedTrip.start, sharedTrip.end), otherTripId: sharedTrip.id };
    } else if (livesThere && sharesWith(other.homebaseSharedCircles, circlesOthersPutOwnerIn.get(other.id))) {
      toOwner = { kind: 'lives_here', from: trip.start, to: trip.end };
    }

    // Other side: the owner shares this trip with them, and they will be there (their own
    // trip or home city — things they know about themselves, so no sharing check on their side).
    let toOther: OverlapNotice | null = null;
    if (sharesWith(trip.sharedWithCircles, circlesOwnerPutOthersIn.get(other.id))) {
      const ownTrip = theirTrips[0];
      if (ownTrip) {
        toOther = { kind: 'visiting', ...intersect(trip.start, trip.end, ownTrip.start, ownTrip.end), otherTripId: ownTrip.id };
      } else if (livesThere) {
        toOther = { kind: 'lives_here', from: trip.start, to: trip.end };
      }
    }

    if (toOwner || toOther) results.push({ otherUserId: other.id, toOwner, toOther });
  }
  return results;
}

export function overlapNotificationKey(otherUserId: string, city: string): string {
  return `${otherUserId}:${cityKey(city)}`;
}

// "Tue 3 Dec" / "Tue 3 – Thu 5 Dec" / "Sat 30 Nov – Tue 3 Dec", in the trip's timezone.
export function formatDayRange(from: Date, to: Date, timeZone?: string | null): string {
  const tz = timeZone || 'UTC';
  const fmt = (d: Date, opts: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...opts }).format(d);
    } catch {
      return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...opts }).format(d);
    }
  };
  const day = (d: Date) => fmt(d, { weekday: 'short', day: 'numeric' }).replace(',', '');
  const month = (d: Date) => fmt(d, { month: 'short' });
  const sameDay = fmt(from, { dateStyle: 'short' }) === fmt(to, { dateStyle: 'short' });
  if (sameDay) return `${day(from)} ${month(from)}`;
  if (month(from) === month(to)) return `${day(from)} – ${day(to)} ${month(to)}`;
  return `${day(from)} ${month(from)} – ${day(to)} ${month(to)}`;
}

export function overlapMessage(
  aboutName: string,
  city: string,
  notice: OverlapNotice,
  recipientRole: 'owner' | 'other',
  timeZone?: string | null,
): { title: string; body: string } {
  const place = city.split(',')[0].trim();
  const when = formatDayRange(notice.from, notice.to, timeZone);
  const title = `${aboutName} in ${place}`;
  if (recipientRole === 'owner') {
    return notice.kind === 'visiting'
      ? { title, body: `${aboutName} will be in ${place} ${when}, same as you.` }
      : { title, body: `${aboutName} lives in ${place} — you'll be there ${when}.` };
  }
  return notice.kind === 'visiting'
    ? { title, body: `${aboutName} will be in ${place} ${when}, same as you.` }
    : { title, body: `${aboutName} will be in ${place} ${when} — your city.` };
}
