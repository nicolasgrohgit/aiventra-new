import { useMemo } from 'react';
import { apiFetch, API_URL } from '@/lib/api-client';
import { inactiveCircles, visibleCircles } from '@/lib/circles';
import { isPremiumEntitled } from '@/lib/subscription';
import { useAuth } from './useAuth';
import { useContacts } from './useContacts';
import { useTrips } from './useTrips';

export type CircleActionResult = { ok: true } | { ok: false; premiumRequired?: boolean; message: string };

// The user's circles (lib/circles.ts) and the Premium actions on their own ones. Each action
// goes through the server, which also rewrites every copy of the name (contacts, trips, sharing
// lists), then re-pulls the profile, contacts and trips so local state doesn't keep the old name
// and later sync it back.
export function useCircles() {
  const { user, refreshUser } = useAuth();
  const { refreshContacts } = useContacts();
  const { refreshTrips } = useTrips();

  const circles = useMemo(() => visibleCircles(user), [user]);
  const hidden = useMemo(() => inactiveCircles(user), [user]);
  const customCircles = useMemo(() => (isPremiumEntitled(user) ? user?.customCircles ?? [] : []), [user]);

  const run = async (method: 'POST' | 'PUT' | 'DELETE', path: string, body?: object): Promise<CircleActionResult> => {
    try {
      const res = await apiFetch(`${API_URL}/api/users/me/circles${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.error === 'PREMIUM_REQUIRED') {
          return { ok: false, premiumRequired: true, message: 'Circles of your own are part of Premium.' };
        }
        return { ok: false, message: typeof data.error === 'string' ? data.error : 'Something went wrong. Try again.' };
      }
      await Promise.all([refreshUser(), refreshContacts(), refreshTrips()]);
      return { ok: true };
    } catch {
      return { ok: false, message: "Couldn't reach Odys. Check your connection and try again." };
    }
  };

  return {
    /** Built-in circles plus the user's own while Premium — what every picker offers. */
    circles,
    /** The user's own circles, while Premium. */
    customCircles,
    /** Own circles hidden because Premium lapsed — leave these out wherever tags are shown. */
    hidden,
    createCircle: (name: string) => run('POST', '', { name }),
    renameCircle: (from: string, to: string) => run('PUT', `/${encodeURIComponent(from)}`, { name: to }),
    deleteCircle: (name: string) => run('DELETE', `/${encodeURIComponent(name)}`),
  };
}
