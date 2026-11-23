// Free-window nudges (docs/differentiation-plan.md, D2) — pure: a trip's day schedules in,
// the device-local notifications to schedule out (lib/slot-nudges.test.ts).
// hooks/useSlotNudges.ts does the scheduling with expo-notifications; there's no server cron,
// so this works offline.
//
// Rules: one nudge 45 minutes before each free window of 60+ minutes; never before 08:00 in
// the trip's timezone (a weekend "Full Day" from 08:00 would otherwise buzz at 07:15); skip
// windows the user dismissed on the trip card; at most 3 per day. Free plan: the evening
// window only. Premium: every window — the "Proactive event alerts" row of the plan comparison.
import { DateTime } from 'luxon';
import { labelFreeSlot, type DaySchedule, type FreeTimeSlot } from './free-time';
import type { MealTimePreferences } from './place-matching';

export const NUDGE_LEAD_MINUTES = 45;
export const NUDGE_MIN_WINDOW_MINUTES = 60;
export const NUDGE_MAX_PER_DAY = 3;
export const NUDGE_EARLIEST_HOUR = 8;
export const NUDGE_ID_PREFIX = 'slot-nudge-';

export interface NudgeTrip {
  id: string;
  destination: string;
  timezone: string;
  dismissedSlots?: string[];
  baseLocations?: { lat: number; lng: number; startDate: Date | string; endDate: Date | string }[];
}

export interface SlotNudge {
  identifier: string;
  fireAt: Date;
  title: string;
  body: string;
  data: {
    type: 'slot_nudge';
    tripId: string;
    start: string;
    end: string;
    cityContext: string;
    lat?: number;
    lng?: number;
  };
}

// The trip card stores dismissals per proposal as `${proposal.startTime.toISOString()}-${type}`
// (app/(tabs)/trips.tsx); a window whose first proposal was dismissed counts as dismissed.
export function isSlotDismissed(slot: FreeTimeSlot, dismissedSlots: string[] = []): boolean {
  const prefix = `${slot.startTime.toISOString()}-`;
  return dismissedSlots.some((k) => k.startsWith(prefix));
}

export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function anchorFor(trip: NudgeTrip, at: Date): { lat: number; lng: number } | null {
  const t = at.getTime();
  const hit = (trip.baseLocations || []).find((b) => new Date(b.startDate).getTime() <= t && t <= new Date(b.endDate).getTime());
  return hit ? { lat: hit.lat, lng: hit.lng } : null;
}

export function nudgeText(label: string, city: string, slot: FreeTimeSlot, timezone: string): { title: string; body: string } {
  const place = city.split(',')[0].trim();
  const fmt = (d: Date) => DateTime.fromJSDate(d).setZone(timezone).toFormat('HH:mm');
  const title = `Free ${fmt(slot.startTime)}–${fmt(slot.endTime)} in ${place}`;
  const duration = formatDuration(slot.durationMinutes);
  if (label === 'Evening') return { title, body: `Your evening is open (${duration}). See what's nearby, or who's around.` };
  if (label === 'Lunch Break') return { title, body: `${duration} for lunch. See what's close by.` };
  return { title, body: `${duration} free. Find something nearby.` };
}

export function buildSlotNudges(input: {
  trip: NudgeTrip;
  days: DaySchedule[];
  premium: boolean;
  now: Date;
  mealPrefs?: MealTimePreferences;
}): SlotNudge[] {
  const { trip, days, premium, now } = input;
  const tz = trip.timezone;
  const nudges: SlotNudge[] = [];

  for (const day of days) {
    let perDay = 0;
    const slots = [...day.freeSlots].sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    for (const slot of slots) {
      if (perDay >= NUDGE_MAX_PER_DAY) break;
      if (slot.durationMinutes < NUDGE_MIN_WINDOW_MINUTES) continue;
      if (isSlotDismissed(slot, trip.dismissedSlots)) continue;
      const label = labelFreeSlot(slot, tz, input.mealPrefs);
      if (!premium && label !== 'Evening') continue;

      const start = DateTime.fromJSDate(slot.startTime).setZone(tz);
      const earliest = start.startOf('day').plus({ hours: NUDGE_EARLIEST_HOUR });
      let fireAt = start.minus({ minutes: NUDGE_LEAD_MINUTES });
      if (fireAt < earliest) fireAt = earliest;
      // Fired so late that less than an hour of the window is left — not worth a buzz.
      if (fireAt.toMillis() > slot.endTime.getTime() - NUDGE_MIN_WINDOW_MINUTES * 60_000) continue;
      if (fireAt.toMillis() <= now.getTime()) continue;

      const anchor = anchorFor(trip, slot.startTime);
      nudges.push({
        identifier: `${NUDGE_ID_PREFIX}${trip.id}-${slot.startTime.toISOString()}`,
        fireAt: fireAt.toJSDate(),
        ...nudgeText(label, trip.destination, slot, tz),
        data: {
          type: 'slot_nudge',
          tripId: trip.id,
          start: slot.startTime.toISOString(),
          end: slot.endTime.toISOString(),
          cityContext: trip.destination,
          ...(anchor ? { lat: anchor.lat, lng: anchor.lng } : {}),
        },
      });
      perDay++;
    }
  }
  return nudges;
}

// The next `days` calendar days in the trip's timezone, starting today — the horizon the hook
// keeps scheduled (rescheduled on every foreground, so it never needs to look further).
export function withinHorizon(day: DaySchedule, timezone: string, now: Date, days = 3): boolean {
  const today = DateTime.fromJSDate(now).setZone(timezone).startOf('day');
  const d = DateTime.fromJSDate(day.date).setZone(timezone).startOf('day');
  return d >= today && d < today.plus({ days });
}
