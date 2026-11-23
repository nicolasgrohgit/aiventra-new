import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useAuth } from '@/hooks/useAuth';
import { useTrips } from '@/hooks/useTrips';
import { useEvents } from '@/hooks/useEvents';
import { apiFetch, API_URL } from '@/lib/api-client';
import { getTripDaySchedule } from '@/lib/calendar';
import { coarsenWindows, serializeWindows } from '@/lib/window-overlap';
import { toImportedCalendarEvents } from '@/lib/trip-types';

// Uploads, per current/upcoming trip, only *when* the user is free (start/end of each free
// slot, coarsened to 15 minutes) to PUT /api/trips/:id/free-windows — the input to mutual free
// windows (docs/differentiation-plan.md, D3). Never titles or busy detail. Runs only while the
// user shares free time with at least one circle (Profile → "Share When I'm Free With"); on
// launch, trip changes, and every return to the foreground. Skips a trip whose windows haven't
// changed since the last successful upload.
export function useFreeWindowSharing() {
  const { user } = useAuth();
  const { trips } = useTrips();
  const { fetchTripEvents } = useEvents();
  const lastUploaded = useRef<Record<string, string>>({});
  const running = useRef(false);

  const sharing = !!user && (user.freeTimeSharedCircles?.length ?? 0) > 0;
  const mealPrefs = {
    earliestLunchTime: user?.preferences?.earliestLunchTime,
    earliestDinnerTime: user?.preferences?.earliestDinnerTime,
  };
  const key = JSON.stringify([sharing, mealPrefs, trips.map((t: any) => [t.id, t.startDate, t.endDate, t.timezone])]);

  useEffect(() => {
    if (!sharing) {
      lastUploaded.current = {};
      return;
    }
    const sync = async () => {
      if (running.current) return;
      running.current = true;
      try {
        const now = Date.now();
        for (const trip of trips as any[]) {
          if (String(trip.id).startsWith('mock_') || trip.endDate.getTime() < now - 86_400_000) continue;
          const events = await fetchTripEvents(trip.id).catch(() => null);
          if (events === null) continue; // offline: try again next foreground
          const days = getTripDaySchedule(trip.startDate, trip.endDate, 60, trip.timezone, toImportedCalendarEvents(events), mealPrefs);
          const windows = serializeWindows(coarsenWindows(days.flatMap(d => d.freeSlots.map(s => ({ start: s.startTime, end: s.endTime })))));
          const body = JSON.stringify({ windows });
          if (lastUploaded.current[trip.id] === body) continue;
          const res = await apiFetch(`${API_URL}/api/trips/${trip.id}/free-windows`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body,
          }).catch(() => null);
          if (res?.ok) lastUploaded.current[trip.id] = body;
        }
      } catch (err) {
        console.warn('Free-window upload failed:', err);
      } finally {
        running.current = false;
      }
    };
    sync();
    const sub = AppState.addEventListener('change', (state) => { if (state === 'active') sync(); });
    return () => sub.remove();
    // `key` stands in for trips/settings (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
