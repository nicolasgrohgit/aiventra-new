// Where tapping a notification takes the user — pure, so it's testable without expo-router
// (lib/notification-routes.test.ts). hooks/useNotificationRouting.ts feeds it the `data` of
// the tapped notification: server pushes (friend_request, event_invite, trip_overlap,
// mutual_window — see
// server.ts) and the device-local free-window nudges (slot_nudge — lib/slot-nudges.ts).

export interface NotificationRoute {
  pathname: string;
  params?: Record<string, string>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

export function routeForNotification(data: unknown): NotificationRoute | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  switch (d.type) {
    case 'friend_request':
      return { pathname: '/(tabs)/social' };
    case 'event_invite':
    case 'trip_overlap':
    case 'mutual_window': {
      const tripId = str(d.tripId);
      // A local friend (no trip of their own there) — the Circles tab is where they are.
      if (!tripId) return { pathname: '/(tabs)/social' };
      return { pathname: '/(tabs)/trips', params: { focusTripId: tripId } };
    }
    case 'slot_nudge': {
      const start = str(d.start);
      const end = str(d.end);
      if (!start || !end) return { pathname: '/(tabs)' };
      const minutes = Math.round((Date.parse(end) - Date.parse(start)) / 60_000);
      if (!Number.isFinite(minutes) || minutes <= 0) return { pathname: '/(tabs)' };
      const params: Record<string, string> = { duration: String(minutes), start, end };
      for (const k of ['tripId', 'cityContext', 'lat', 'lng'] as const) {
        const v = d[k];
        if (typeof v === 'string' && v) params[k] = v;
        else if (typeof v === 'number' && Number.isFinite(v)) params[k] = String(v);
      }
      return { pathname: '/recommendation', params };
    }
    default:
      return null;
  }
}
