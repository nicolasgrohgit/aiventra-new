import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import { useAuth } from '@/hooks/useAuth';
import { useTrips } from '@/hooks/useTrips';
import { useEvents } from '@/hooks/useEvents';
import { getTripDaySchedule } from '@/lib/calendar';
import { buildSlotNudges, NUDGE_ID_PREFIX, withinHorizon, type SlotNudge } from '@/lib/slot-nudges';
import { isPremiumEntitled } from '@/lib/subscription';
import { sameCity } from '@/lib/presence-overlap';
import { toImportedCalendarEvents } from '@/lib/trip-types';

// Keeps the device-local free-window nudges (lib/slot-nudges.ts) scheduled for the next 3 trip
// days: on launch, whenever trips or the user change, and every time the app comes back to the
// foreground. Each run cancels this hook's own previously scheduled nudges (by identifier
// prefix) and schedules the fresh set, so edits, dismissals and new calendar events are picked
// up without tracking diffs. Off when the Profile toggle is off (preferences.slotNudges === false)
// or notification permission isn't granted — this never prompts; login already asked.
export function useSlotNudges() {
  const { user } = useAuth();
  const { trips } = useTrips();
  const { fetchTripEvents } = useEvents();
  const running = useRef(false);
  const rerun = useRef(false);

  const enabled = !!user && user.preferences?.slotNudges !== false;
  const premium = isPremiumEntitled(user);
  const homebase: string | undefined = user?.homebase;
  const mealPrefs = {
    earliestLunchTime: user?.preferences?.earliestLunchTime,
    earliestDinnerTime: user?.preferences?.earliestDinnerTime,
  };
  // Stable dependency for the effect below, without re-running on every render.
  const key = JSON.stringify([enabled, premium, homebase, mealPrefs, trips.map((t: any) => [t.id, t.startDate, t.endDate, t.timezone, t.dismissedSlots])]);

  useEffect(() => {
    if (Platform.OS === 'web') return;

    const sync = async () => {
      if (running.current) { rerun.current = true; return; }
      running.current = true;
      try {
        const Notifications = await import('expo-notifications');
        const scheduled = await Notifications.getAllScheduledNotificationsAsync();
        await Promise.all(scheduled
          .filter((n) => n.identifier.startsWith(NUDGE_ID_PREFIX))
          .map((n) => Notifications.cancelScheduledNotificationAsync(n.identifier)));
        if (!enabled) return;
        const { status } = await Notifications.getPermissionsAsync();
        if (status !== 'granted') return;

        const now = new Date();
        const horizonEnd = now.getTime() + 3 * 86_400_000;
        const nudges: SlotNudge[] = [];
        for (const trip of trips as any[]) {
          if (String(trip.id).startsWith('mock_')) continue;
          if (trip.endDate.getTime() < now.getTime() - 86_400_000 || trip.startDate.getTime() > horizonEnd) continue;
          // A trip to your own city gets no "what to do here" proposals, so no nudges either.
          if (sameCity(homebase, trip.destination)) continue;
          const events = await fetchTripEvents(trip.id).catch(() => []);
          const days = getTripDaySchedule(trip.startDate, trip.endDate, 60, trip.timezone, toImportedCalendarEvents(events), mealPrefs)
            .filter((d) => withinHorizon(d, trip.timezone, now));
          nudges.push(...buildSlotNudges({ trip, days, premium, now, mealPrefs }));
        }
        for (const n of nudges) {
          await Notifications.scheduleNotificationAsync({
            identifier: n.identifier,
            content: { title: n.title, body: n.body, data: n.data as any },
            trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: n.fireAt },
          });
        }
      } catch (err) {
        console.warn('Free-window nudges not scheduled:', err);
      } finally {
        running.current = false;
        if (rerun.current) { rerun.current = false; sync(); }
      }
    };

    sync();
    const sub = AppState.addEventListener('change', (state) => { if (state === 'active') sync(); });
    return () => sub.remove();
    // `key` stands in for trips/user/settings (see above); fetchTripEvents is stable enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
