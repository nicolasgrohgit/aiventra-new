import React, { createContext, useContext, useState, ReactNode, useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiFetch, API_URL, setAccountGoneHandler, setAuthToken } from '@/lib/api-client';
import { registerForPushNotificationsAsync } from '@/lib/push-token';
import { identifyPurchasesUser, resetPurchasesUser } from '@/lib/purchases';
import { interpretAccountDeletionStatus } from '@/lib/account-deletion';
import { hasFinishedOnboarding } from '@/lib/onboarding-status';
import { errorField } from '@/lib/errors';
import type { AppUser, LoginInput, UserPreferences } from '@/lib/user-types';

// Step 2 of the useAuth.tsx split (see docs/useauth-split-plan.md): this is now just
// identity/session/onboarding. Trips, contacts, and events live in their own providers
// (hooks/useTrips.tsx, hooks/useContacts.tsx, hooks/useEvents.tsx) — each consumes this
// hook's `user`/`isReady` and reacts to them (syncing on login, clearing on logout) rather
// than this hook orchestrating everyone else's data directly.

interface AuthContextType {
  user: AppUser | null;
  hasCompletedOnboarding: boolean;
  login: (userData: LoginInput) => Promise<void>;
  loginWithGoogle: (idToken: string) => Promise<void>;
  logout: () => void;
  // Deletes the account on the server, then signs out. Resolves with why it didn't, if it didn't.
  deleteAccount: () => Promise<{ ok: boolean; message?: string }>;
  completeOnboarding: (preferences: UserPreferences) => void;
  // Profile's "Launch vibe circles again": sends an already-onboarded user back through the circle
  // picker. Only in memory — the stored flag stays true, so closing the app mid-way just
  // returns them to the tabs with their old picks intact.
  isRedoingOnboarding: boolean;
  restartOnboarding: () => void;
  cancelOnboardingRedo: () => void;
  updatePreferences: (newPreferences: Partial<UserPreferences>) => void;
  updateUser: (newUserData: Partial<AppUser>) => void;
  // Re-pulls the profile (incl. server-computed subscription/tripQuota) on demand — e.g. the
  // subscription screen on open, since otherwise it's only refreshed at boot.
  refreshUser: () => Promise<AppUser | null>;
  isReady: boolean;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  hasCompletedOnboarding: false,
  login: async () => {},
  loginWithGoogle: async () => {},
  logout: () => {},
  deleteAccount: async () => ({ ok: false }),
  completeOnboarding: () => {},
  isRedoingOnboarding: false,
  restartOnboarding: () => {},
  cancelOnboardingRedo: () => {},
  updatePreferences: () => {},
  updateUser: () => {},
  refreshUser: async () => null,
  isReady: false
});

export const useAuth = () => useContext(AuthContext);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [isReady, setIsReady] = useState(false);
  const [user, setUser] = useState<AppUser | null>(null);
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState(false);
  const [isRedoingOnboarding, setIsRedoingOnboarding] = useState(false);

  const saveState = async (key: string, value: unknown) => {
    try {
      await AsyncStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      console.error('Failed to save to local storage', e);
    }
  };

  // Re-fetches just the profile (not trips/contacts — those providers sync themselves)
  // so a returning user's data reflects anything changed server-side since their last visit.
  const syncProfileFromServer = async (userId: string): Promise<any | null> => {
    try {
      const userRes = await apiFetch(`${API_URL}/api/users/${userId}`);
      if (userRes.ok) {
        const userData = await userRes.json();
        setUser(userData);
        await AsyncStorage.setItem('@user', JSON.stringify(userData));
        return userData;
      }
    } catch (err) {
      console.warn("Could not sync profile with backend server. Offline mode active:", err);
    }
    return null;
  };

  const refreshUser = async () => {
    const id = user?._id || user?.id;
    // Offline/mock users have no server record to refresh (see the mock_ ID convention).
    if (!id || String(id).startsWith('mock_')) return null;
    return syncProfileFromServer(id);
  };

  useEffect(() => {
    const loadStorage = async () => {
      try {
        const storedToken = await AsyncStorage.getItem('@authToken');
        if (storedToken) setAuthToken(JSON.parse(storedToken));

        const storedUser = await AsyncStorage.getItem('@user');
        const storedOnboarding = await AsyncStorage.getItem('@hasCompletedOnboarding');

        if (storedUser) {
          const parsedUser = JSON.parse(storedUser);
          setUser(parsedUser);
          // Sync fresh profile data in background
          syncProfileFromServer(parsedUser._id || parsedUser.id);
        }
        if (storedOnboarding) setHasCompletedOnboarding(JSON.parse(storedOnboarding));
      } catch (e) {
        console.error('Failed to load local storage', e);
      } finally {
        setIsReady(true);
      }
    };
    loadStorage();
  }, []);

  // Keeps RevenueCat's app user id = the Odys user id (see lib/purchases.ts) across boot with a
  // stored session, login, account switch, and logout — one effect keyed on the id rather than
  // calls sprinkled through each path. No-op in builds without a RevenueCat key.
  const userId = user?._id || user?.id || null;
  useEffect(() => {
    if (userId) identifyPurchasesUser(String(userId));
    else resetPurchasesUser();
  }, [userId]);

  // Shared by both login paths (email-only below, and loginWithGoogle) once the server has
  // actually returned a real {user, token} pair — persists the session and best-effort
  // registers for push notifications, identically either way.
  const completeLogin = async (backendUser: AppUser, token: string) => {
    // The account remembers onboarding, not just this phone: logout wipes the local flag, so
    // without this a returning user would be sent through onboarding again on every sign-in.
    // Set before `user` so the redirect in app/_layout.tsx never sees the user without it.
    const onboarded = hasFinishedOnboarding(backendUser);
    setHasCompletedOnboarding(onboarded);
    setAuthToken(token);
    setUser(backendUser);
    await saveState('@hasCompletedOnboarding', onboarded);
    await saveState('@user', backendUser);
    await saveState('@authToken', token);

    // Best-effort push-token registration (see lib/push-token.ts and the new
    // POST /api/users/me/push-token). Deliberately fire-and-forget, NOT awaited: this
    // triggers a native permission prompt, which must never block/delay the login flow
    // itself — a user who dismisses or never sees that prompt should still be logged in
    // exactly as before this existed. Any failure (denied permission, no push capability,
    // network error posting the token) is caught and logged, never surfaced to the UI.
    registerForPushNotificationsAsync()
      .then((pushToken) => {
        if (!pushToken) return;
        return apiFetch(`${API_URL}/api/users/me/push-token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: pushToken })
        });
      })
      .catch((err) => console.warn('Failed to register push token:', err));
  };

  const login = async (userData: LoginInput) => {
    try {
      const res = await apiFetch(`${API_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(userData)
      });

      if (res.ok) {
        const { user: backendUser, token } = await res.json();
        await completeLogin(backendUser, token);
        return;
      }
      // The server has retired email sign-in (server.ts's ALLOW_EMAIL_LOGIN): say so instead
      // of quietly dropping into the offline mock account below.
      if (res.status === 410) {
        const body = await res.json().catch(() => ({}));
        throw Object.assign(new Error(body.error || 'Email sign-in is not available.'), { retired: true });
      }
      throw new Error('Failed to login via server');
    } catch (err) {
      if (errorField(err, 'retired')) throw err;
      console.warn("Backend login failed, using offline login mode:", err);
      setAuthToken(null);
      // Offline fallback
      const newUser = {
        ...userData,
        _id: 'mock_user_id',
        firstName: userData.name?.split(' ')[0] || userData.name || '',
        lastName: userData.name?.split(' ')[1] || '',
        dob: '1990-01-01',
        homebase: userData.homebase || 'New York, USA',
        avatarUrl: `https://i.pravatar.cc/150?u=${userData.name?.split(' ')[0] || 'me'}`,
        preferences: userData.preferences || {
          budget: '30-50',
          currency: 'USD',
          dateFormat: 'MM/DD/YYYY',
          activityLevel: 'Medium',
          dietary: [],
          foodGenres: ['Italian', 'French'],
          activityGenres: ['Walking Tours', 'Museums'],
          eventGenres: ['Concerts', 'Comedy Shows']
        }
      };
      setUser(newUser);
      saveState('@user', newUser);
    }
  };

  // Added alongside `login` above, not replacing it — see server.ts's POST /api/auth/google
  // comment. Deliberately no offline-mock fallback the way `login` has: an ID token is either
  // genuinely verifiable against Google's own keys or it isn't, unlike the email-only flow's
  // {name, email} which can never really "fail" server-side validation — silently fabricating
  // a local account on a Google auth failure would hide a real problem (bad/expired token, no
  // network, Google Sign-In not configured server-side) instead of surfacing it. Callers
  // (app/login.tsx) are expected to catch and show this.
  const loginWithGoogle = async (idToken: string) => {
    const res = await apiFetch(`${API_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken })
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || 'Google sign-in failed');
    }
    const { user: backendUser, token } = await res.json();
    await completeLogin(backendUser, token);
  };

  const logout = () => {
    setUser(null);
    setHasCompletedOnboarding(false);
    setIsRedoingOnboarding(false);
    setAuthToken(null);
    AsyncStorage.removeItem('@user');
    AsyncStorage.removeItem('@hasCompletedOnboarding');
    AsyncStorage.removeItem('@authToken');
    // Trips/contacts clear themselves reactively — see hooks/useTrips.tsx and
    // hooks/useContacts.tsx, each of which watches `user` from this hook and resets its own
    // state/storage when it goes null, rather than this hook reaching into their concerns.
  };

  // Account deleted elsewhere (another device, or an admin working a web deletion request):
  // the server answers this session with ACCOUNT_NOT_FOUND, and the right response is the same
  // as a local sign-out. logout only touches state setters/storage, so a stale closure is fine.
  useEffect(() => {
    setAccountGoneHandler(() => logout());
    return () => setAccountGoneHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The one mutator here that is deliberately NOT offline-first: local data is only wiped once
  // the server confirms the account is gone (lib/account-deletion.ts decides what counts), so a
  // failed request leaves the user signed in with everything intact.
  const deleteAccount = async (): Promise<{ ok: boolean; message?: string }> => {
    const id = user?._id || user?.id;
    // An offline/mock user has no server record — deleting it is just clearing the device.
    if (id && !String(id).startsWith('mock_')) {
      try {
        const res = await apiFetch(`${API_URL}/api/users/me`, { method: 'DELETE' });
        const body = await res.clone().json().catch(() => null);
        const outcome = interpretAccountDeletionStatus(res.status, body);
        if (!outcome.deleted) return { ok: false, message: outcome.message };
      } catch (err) {
        console.warn('Account deletion request failed:', err);
        return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
      }
    }
    logout();
    return { ok: true };
  };

  const completeOnboarding = async (preferences: UserPreferences) => {
    if (user) {
      // Merge rather than replace — onboarding only collects a subset of preference fields
      // (diet, pace, genre tastes); replacing wholesale would wipe out the budget/currency/
      // dateFormat defaults the server set at account creation.
      const onboardingCompletedAt = new Date().toISOString();
      const updatedUser = { ...user, onboardingCompletedAt, preferences: { ...user.preferences, ...preferences } };
      setUser(updatedUser);
      saveState('@user', updatedUser);

      // Save to server
      try {
        const id = user._id || user.id;
        if (id && !String(id).startsWith('mock_')) {
          await apiFetch(`${API_URL}/api/users/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            // The merged preferences, not just the onboarding subset: the server $sets
            // `preferences` as a whole, so sending the subset wiped budget/currency/dateFormat.
            body: JSON.stringify({ preferences: updatedUser.preferences, onboardingCompletedAt })
          });
        }
      } catch (err) {
        console.warn("Failed to save onboarding preferences to server:", err);
      }
    }
    setIsRedoingOnboarding(false);
    setHasCompletedOnboarding(true);
    saveState('@hasCompletedOnboarding', true);
  };

  // Flipping the in-memory flag is all it takes: app/_layout.tsx's redirect then sends the user
  // to /onboarding, and back to the tabs once it's true again.
  const restartOnboarding = () => {
    setIsRedoingOnboarding(true);
    setHasCompletedOnboarding(false);
  };

  const cancelOnboardingRedo = () => {
    setIsRedoingOnboarding(false);
    setHasCompletedOnboarding(true);
  };

  const updatePreferences = async (newPreferences: Partial<UserPreferences>) => {
    if (user) {
      const updatedUser = {
        ...user,
        preferences: {
          ...user.preferences,
          ...newPreferences
        }
      };
      setUser(updatedUser);
      saveState('@user', updatedUser);

      // Save to server
      try {
        const id = user._id || user.id;
        if (id && !String(id).startsWith('mock_')) {
          await apiFetch(`${API_URL}/api/users/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ preferences: updatedUser.preferences })
          });
        }
      } catch (err) {
        console.warn("Failed to update preferences on server:", err);
      }
    }
  };

  const updateUser = async (newUserData: Partial<AppUser>) => {
    if (user) {
      const updatedUser = { ...user, ...newUserData };
      setUser(updatedUser);
      saveState('@user', updatedUser);

      // Save to server
      try {
        const id = user._id || user.id;
        if (id && !String(id).startsWith('mock_')) {
          await apiFetch(`${API_URL}/api/users/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(newUserData)
          });
        }
      } catch (err) {
        console.warn("Failed to update user data on server:", err);
      }
    }
  };

  return (
    <AuthContext.Provider value={{
      user,
      hasCompletedOnboarding,
      login,
      loginWithGoogle,
      logout,
      deleteAccount,
      completeOnboarding,
      isRedoingOnboarding,
      restartOnboarding,
      cancelOnboardingRedo,
      updatePreferences,
      updateUser,
      refreshUser,
      isReady
    }}>
      {children}
    </AuthContext.Provider>
  );
};
