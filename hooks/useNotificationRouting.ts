import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import { routeForNotification } from '@/lib/notification-routes';

// Opens the screen a tapped notification points at (lib/notification-routes.ts) — both server
// pushes and the device-local free-window nudges. Mounted once in app/_layout.tsx, and only
// once the user is signed in and onboarded (`enabled`), so a tap can't race the auth redirect.
// Also handles the tap that launched the app from a killed state (getLastNotificationResponseAsync).
export function useNotificationRouting(enabled: boolean) {
  const router = useRouter();
  const handled = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!enabled || Platform.OS === 'web') return;
    let sub: { remove: () => void } | null = null;
    let cancelled = false;

    (async () => {
      const Notifications = await import('expo-notifications');
      // Show notifications that arrive while the app is open (a nudge can fire mid-session).
      Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false,
        }),
      });
      const open = (response: import('expo-notifications').NotificationResponse) => {
        const id = response?.notification?.request?.identifier;
        if (id) {
          if (handled.current.has(id)) return;
          handled.current.add(id);
        }
        const route = routeForNotification(response?.notification?.request?.content?.data);
        if (route) router.push(route as Href);
      };
      const last = await Notifications.getLastNotificationResponseAsync().catch(() => null);
      if (cancelled) return;
      if (last) open(last);
      sub = Notifications.addNotificationResponseReceivedListener(open);
    })().catch((err) => console.warn('Notification routing unavailable:', err));

    return () => {
      cancelled = true;
      sub?.remove();
    };
  }, [enabled, router]);
}
