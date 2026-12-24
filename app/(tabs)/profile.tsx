import React, { useState, useEffect } from 'react';
import { StyleSheet, View, ScrollView, TouchableOpacity, Text, TextInput, Alert, ActivityIndicator, Linking, Switch } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import Constants from 'expo-constants';
import * as Sentry from '@sentry/react-native';
import * as ImagePicker from 'expo-image-picker';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { ThemedText } from '@/components/themed-text';
import { useAuth } from '@/hooks/useAuth';
import { PRIVACY_POLICY_URL } from '@/lib/api-client';
import { NativeDatePicker } from '@/components/ui/NativeDatePicker';
import { searchCities, CityResult } from '@/lib/geocoding';
import { FOOD_GENRES_CATEGORIZED, ACTIVITY_GENRES_CATEGORIZED, EVENT_GENRES_CATEGORIZED } from '@/constants/preferences';
import { CircleShareSelector } from '@/components/ui/circle-share-selector';
import { getAvatarResizeActions, AVATAR_JPEG_QUALITY, isAvatarBase64SizeAcceptable, toAvatarDataUri } from '@/lib/avatar';
import { OptionRow } from '@/components/profile/option-row';
import { ConfigRowModal } from '@/components/profile/config-row-modal';
import { CategorizedSelectionModal } from '@/components/profile/categorized-selection-modal';
import { GenericSelectionModal } from '@/components/profile/generic-selection-modal';
import { VersionHistoryModal } from '@/components/profile/version-history-modal';
import { SuggestionFormModal } from '@/components/profile/suggestion-form-modal';
import { useRouter } from 'expo-router';
import { describeSubscription, isPremiumEntitled } from '@/lib/subscription';

export const COMMON_DIETS = ['Vegetarian', 'Vegan', 'Halal', 'Kosher', 'Gluten-Free', 'Keto', 'Nut-Free'];

// Major releases only, newest first, in user-facing words. Add an entry here when a release
// ships something users will notice; CHANGELOG.md keeps the full detail.
export const CHANGELOG_HISTORY = [
  {
    version: '0.0.49',
    date: 'December 2026',
    title: 'Polish',
    changes: [
      'Trip photos load reliably again.',
      'Date of birth moved up with your other personal details.',
      'This version history now lists the real releases.'
    ]
  },
  {
    version: '0.0.48',
    date: 'December 23, 2026',
    title: 'Premium on Google Play',
    changes: [
      'Buy Premium monthly or yearly right in the app.',
      'Faster first sign-in after a quiet period.'
    ]
  },
  {
    version: '0.0.47',
    date: 'December 21, 2026',
    title: 'Circles of your own',
    changes: [
      'Premium: up to 5 custom circles, which you can rename or delete.',
      'Readable crash reports, so problems get fixed faster.'
    ]
  },
  {
    version: '0.0.45',
    date: 'December 20, 2026',
    title: 'Google sign-in and plans',
    changes: [
      'Sign in with Google.',
      'Free plan with 1 trip a month; Premium is unlimited.',
      'Redo your vibe circles from Profile.'
    ]
  },
  {
    version: '0.0.44',
    date: 'November 29, 2026',
    title: 'Meet up with friends',
    changes: [
      'Alerts when a friend will be in the same city.',
      'See when you and a friend are both free.',
      '"Say it" smart search.',
      'Paste a booking confirmation to create a trip.'
    ]
  },
  {
    version: '0.0.40',
    date: 'September 6, 2026',
    title: 'Smarter trips',
    changes: [
      'Trips spotted from flights and hotels in your calendar.',
      'Suggestion form on Profile.'
    ]
  },
  {
    version: '0.0.39',
    date: 'September 3, 2026',
    title: 'Better onboarding',
    changes: [
      'Cuisine-level tastes.',
      'Share your home city.',
      'Badge for pending friend requests.'
    ]
  },
  {
    version: '0.0.32',
    date: 'August 26, 2026',
    title: 'A real look',
    changes: [
      'New app icon.',
      'Profile pictures.',
      'City photos on trip cards.',
      'Tap a suggestion to navigate there.'
    ]
  },
  {
    version: '0.0.21',
    date: 'August 20, 2026',
    title: 'Pick your vibe',
    changes: [
      'Vibe circle onboarding.',
      'Evening slots suggest an activity and a dinner.',
      'Suggestions near your hotel.'
    ]
  },
  {
    version: '0.0.1',
    date: 'August 18, 2026',
    title: 'First beta',
    changes: [
      'Trips, free time found around your calendar, nearby suggestions, weather and circles.'
    ]
  }
];

// Hidden check that crash reports arrive readable: long-press the About card. Sends a handled
// error (the app keeps running) whose stack trace should show this file and function by name in
// Sentry — if it shows minified names instead, the build's source maps didn't upload.
function sendTestErrorReport(appVersion: string): boolean {
  if (!process.env.EXPO_PUBLIC_SENTRY_DSN) return false;
  const error = new Error(`Odys test error report (v${appVersion})`);
  Sentry.captureException(error, { tags: { test_report: 'true' } });
  return true;
}

function confirmTestErrorReport(appVersion: string) {
  Alert.alert('Send a test error report?', 'Checks that crash reports reach the developer. Nothing about you is included.', [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Send',
      onPress: () => Alert.alert(sendTestErrorReport(appVersion) ? 'Test report sent' : 'Error reporting is off in this build'),
    },
  ]);
}

export default function ProfileScreen() {
  const insets = useSafeAreaInsets();
  const { user, updatePreferences, updateUser, logout, deleteAccount, restartOnboarding } = useAuth();
  // Derived from app.json rather than a second hardcoded copy, so the two can't drift apart.
  const appVersion = Constants.expoConfig?.version || CHANGELOG_HISTORY[0]?.version || '1.0.0';

  const router = useRouter();
  const isPremium = isPremiumEntitled(user);
  const { statusLabel: planStatusLabel } = describeSubscription(user?.subscription);
  const tripQuotaResetLabel = user?.tripQuota?.resetsAt
    ? new Date(user.tripQuota.resetsAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })
    : null;

  const [firstName, setFirstName] = useState(user?.firstName || '');
  const [lastName, setLastName] = useState(user?.lastName || '');
  const email = user?.email || '';
  const [dob, setDob] = useState<Date>(new Date(user?.dob || '1990-01-01T12:00:00'));
  const [homebase, setHomebase] = useState(user?.homebase || '');
  // Standing "I live here" presence signal — private by default, opt-in per circle. See
  // Trip.sharedWithCircles (trips.tsx) for the parallel, date-bound "I'm traveling there"
  // signal — these are deliberately separate since one is tied to a trip and one isn't.
  const [homebaseSharedCircles, setHomebaseSharedCircles] = useState<string[]>(user?.homebaseSharedCircles || []);
  const [freeTimeSharedCircles, setFreeTimeSharedCircles] = useState<string[]>(user?.freeTimeSharedCircles || []);

  // City autocomplete/validation — catches typos before they silently fall through to
  // lib/recommendations.ts's fake "Local {typo} Cafe" placeholder content.
  const [homebaseSuggestions, setHomebaseSuggestions] = useState<CityResult[]>([]);
  const [homebaseWarning, setHomebaseWarning] = useState<string | null>(null);
  const [homebaseFocused, setHomebaseFocused] = useState(false);

  useEffect(() => {
    if (homebase.trim().length < 2) {
      setHomebaseSuggestions([]);
      setHomebaseWarning(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const results = await searchCities(homebase);
        if (cancelled) return;
        setHomebaseSuggestions(results);
        setHomebaseWarning(
          results.length === 0
            ? `We couldn't find a city matching "${homebase.trim()}" — double check the spelling, or continue if you're sure it's right.`
            : null
        );
      } catch {
        if (!cancelled) {
          setHomebaseSuggestions([]);
          setHomebaseWarning(null);
        }
      }
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [homebase]);

  const [budget, setBudget] = useState(user?.preferences?.budget || '30-50');
  const [currency, setCurrency] = useState(user?.preferences?.currency || 'USD');
  const [dateFormat, setDateFormat] = useState(user?.preferences?.dateFormat || 'MM/DD/YYYY');
  const [activityPace, setActivityPace] = useState(user?.preferences?.activityLevel || 'Medium');
  // Earliest this user would eat that meal — shifts every dinner/lunch-window calculation
  // (recommendation category filtering, trip free-slot labeling/splitting) instead of the
  // one-size-fits-all default. Empty = "no preference set" (today's fixed defaults), not a
  // pill selection of its own — OptionRow's `current` just won't match any option then.
  const [earliestLunchTime, setEarliestLunchTime] = useState(user?.preferences?.earliestLunchTime || '');
  const [earliestDinnerTime, setEarliestDinnerTime] = useState(user?.preferences?.earliestDinnerTime || '');

  const [dietary, setDietary] = useState<string[]>(user?.preferences?.dietary || []);
  const [foodGenres, setFoodGenres] = useState<string[]>(user?.preferences?.foodGenres || []);
  const [activityGenres, setActivityGenres] = useState<string[]>(user?.preferences?.activityGenres || []);
  const [eventGenres, setEventGenres] = useState<string[]>(user?.preferences?.eventGenres || []);
  // "Launch vibe circles again" replaces these on the account; pick the new ones up when it finishes
  // (it re-stamps onboardingCompletedAt), or an unrelated "Save Changes" would put the old back.
  const onboardingStamp = user?.onboardingCompletedAt;
  useEffect(() => {
    if (!onboardingStamp) return;
    setDietary(user?.preferences?.dietary || []);
    setActivityPace(user?.preferences?.activityLevel || 'Medium');
    setFoodGenres(user?.preferences?.foodGenres || []);
    setActivityGenres(user?.preferences?.activityGenres || []);
    setEventGenres(user?.preferences?.eventGenres || []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onboardingStamp]);

  const [showDietModal, setShowDietModal] = useState(false);
  const [showFoodModal, setShowFoodModal] = useState(false);
  const [showActivityModal, setShowActivityModal] = useState(false);
  const [showEventModal, setShowEventModal] = useState(false);
  const [showVersionModal, setShowVersionModal] = useState(false);
  const [showSuggestionModal, setShowSuggestionModal] = useState(false);
  const [showProblemModal, setShowProblemModal] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  // Disables the avatar tap target and swaps in a spinner while the pick -> crop -> resize ->
  // compress pipeline runs, so a slow device/large source photo can't be tapped again mid-flight
  // (which would kick off a second concurrent updateUser call).
  const [isUploadingAvatar, setIsUploadingAvatar] = useState(false);

  // Saves immediately on tap rather than waiting for the form's "Save Changes" button —
  // deliberately different from every other field on this screen. Live-reported: toggling
  // this and assuming it was saved (matching how every toggle/switch elsewhere on a phone
  // behaves — iOS Settings, notification permissions, etc. all save instantly) is exactly
  // what happened, and the change silently never reached the server since it was actually
  // sitting behind the separate Save Changes button like every text field. "I indeed
  // completely forgot about that, and so will our users" — the fix is making this control
  // actually match the instant-save behavior it already visually implies, not adding a
  // reminder/blocker for the batched-save button.
  const toggleHomebaseCircle = (circle: string) => {
    const next = homebaseSharedCircles.includes(circle)
      ? homebaseSharedCircles.filter(c => c !== circle)
      : [...homebaseSharedCircles, circle];
    setHomebaseSharedCircles(next);
    updateUser({ homebaseSharedCircles: next });
  };

  // Same instant-save as above. Turning the last circle off makes the server delete the free
  // windows it holds (PUT /api/users/:id), not just hide them.
  const toggleFreeTimeCircle = (circle: string) => {
    const next = freeTimeSharedCircles.includes(circle)
      ? freeTimeSharedCircles.filter(c => c !== circle)
      : [...freeTimeSharedCircles, circle];
    setFreeTimeSharedCircles(next);
    updateUser({ freeTimeSharedCircles: next });
  };

  // Shared by both the camera and library sources: crops+resizes+compresses whatever the
  // picker returned down to a small, bounded avatar (see lib/avatar.ts for why — no object
  // storage in this stack, so this becomes a base64 data URI stored directly on the user doc),
  // then persists it through the existing offline-first updateUser path.
  const applyPickedAvatar = async (sourceUri: string) => {
    setIsUploadingAvatar(true);
    try {
      const manipulated = await manipulateAsync(sourceUri, getAvatarResizeActions(), {
        compress: AVATAR_JPEG_QUALITY,
        format: SaveFormat.JPEG,
        base64: true
      });
      if (!manipulated.base64) {
        throw new Error('Image processing did not return base64 data');
      }
      if (!isAvatarBase64SizeAcceptable(manipulated.base64)) {
        Alert.alert('Image too large', 'That photo is too large to use as a profile picture. Please try a different one.');
        return;
      }
      updateUser({ avatarUrl: toAvatarDataUri(manipulated.base64) });
    } catch (err) {
      console.warn('Failed to process picked avatar image:', err);
      Alert.alert('Something went wrong', 'We could not update your profile picture. Please try again.');
    } finally {
      setIsUploadingAvatar(false);
    }
  };

  const pickAvatarFromLibrary = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert('Permission needed', 'Odys.ai needs access to your photos to set a profile picture.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 1
    });
    if (result.canceled || !result.assets?.[0]?.uri) return;
    await applyPickedAvatar(result.assets[0].uri);
  };

  const pickAvatarFromCamera = async () => {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      Alert.alert('Permission needed', 'Odys.ai needs camera access to take a profile picture.');
      return;
    }
    const result = await ImagePicker.launchCameraAsync({
      allowsEditing: true,
      aspect: [1, 1],
      quality: 1
    });
    if (result.canceled || !result.assets?.[0]?.uri) return;
    await applyPickedAvatar(result.assets[0].uri);
  };

  const handleChangeAvatar = () => {
    if (isUploadingAvatar) return;
    Alert.alert('Change Profile Picture', undefined, [
      { text: 'Take Photo', onPress: pickAvatarFromCamera },
      { text: 'Choose from Library', onPress: pickAvatarFromLibrary },
      { text: 'Cancel', style: 'cancel' }
    ]);
  };

  const openPrivacyPolicy = () => {
    Linking.openURL(PRIVACY_POLICY_URL).catch(() => Alert.alert('Could not open the privacy policy', PRIVACY_POLICY_URL));
  };

  const confirmDeleteAccount = async () => {
    setIsDeletingAccount(true);
    const result = await deleteAccount();
    // On success the auth redirect (app/_layout.tsx) has already left this screen.
    if (!result.ok) {
      setIsDeletingAccount(false);
      Alert.alert('Account not deleted', result.message || 'Please try again.');
    }
  };

  const handleDeleteAccount = () => {
    // Deleting the account can't cancel a store subscription — only the user can, in Google
    // Play — so someone still entitled is told first and offered the way there.
    const subscriptionNote = isPremium
      ? '\n\nYour Premium subscription is NOT cancelled by this. Cancel it in Google Play first, or you will keep being charged.'
      : '';
    Alert.alert(
      'Delete your account?',
      `This permanently deletes your profile, trips, events and circles, and removes you from your contacts' circles. It cannot be undone.${subscriptionNote}`,
      [
        { text: 'Cancel', style: 'cancel' },
        ...(isPremium ? [{ text: 'Manage subscription', onPress: () => router.push('/subscription') }] : []),
        { text: 'Delete account', style: 'destructive' as const, onPress: confirmDeleteAccount },
      ]
    );
  };

  const handleSave = () => {
    updateUser({
      firstName,
      lastName,
      homebase,
      homebaseSharedCircles,
      dob: dob.toISOString().split('T')[0],
      name: `${firstName} ${lastName}`.trim()
    });
    updatePreferences({ budget, currency, dateFormat, activityLevel: activityPace, dietary, foodGenres, activityGenres, eventGenres, earliestLunchTime, earliestDinnerTime });
    Alert.alert('Saved', 'Your profile has been updated.');
  };

  const toggleArrayItem = (item: string, stateArray: string[], setStateArray: (arr: string[]) => void) => {
    if (stateArray.includes(item)) {
      setStateArray(stateArray.filter(i => i !== item));
    } else {
      setStateArray([...stateArray, item]);
    }
  };

  // OptionRow, ConfigRowModal, CategorizedSelectionModal, GenericSelectionModal, and
  // VersionHistoryModal used to be defined inline here (re-created every render) — extracted
  // to components/profile/*.tsx. See CHANGELOG.md's cleanliness-audit entry.

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={[styles.scrollContent, { paddingTop: insets.top + 16 }]} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <TouchableOpacity
            style={styles.avatarWrapper}
            onPress={handleChangeAvatar}
            activeOpacity={0.7}
            disabled={isUploadingAvatar}
          >
            {user?.avatarUrl ? (
              <Image source={{ uri: user.avatarUrl }} style={styles.avatarImage} />
            ) : (
              <View style={styles.avatarHolder}><Text style={styles.avatarText}>{firstName ? firstName.charAt(0) : 'U'}</Text></View>
            )}
            {isUploadingAvatar ? (
              <View style={styles.avatarOverlay}><ActivityIndicator color="#FFF" /></View>
            ) : (
              <View style={styles.avatarEditBadge}><Text style={styles.avatarEditBadgeText}>✎</Text></View>
            )}
          </TouchableOpacity>
          <View>
            <ThemedText style={styles.title}>{firstName} {lastName}</ThemedText>
            <ThemedText style={styles.subtitle}>{email}</ThemedText>
          </View>
        </View>

        {/* Summary only — reads the server-computed user.subscription/tripQuota already synced
            via hooks/useAuth.tsx. The whole card opens app/subscription.tsx (plan details,
            usage, comparison, and — once RevenueCat lands — the purchase flow). */}
        <TouchableOpacity style={styles.engineConfigCard} onPress={() => router.push('/subscription')} activeOpacity={0.8}>
          {isPremium ? (
            <>
              <Text style={styles.cardHeader}>Premium Plan</Text>
              <Text style={styles.cardDesc}>{planStatusLabel ?? 'Unlimited trips and full access to every Premium feature.'}</Text>
            </>
          ) : (
            <>
              <Text style={styles.cardHeader}>Free Plan</Text>
              {user?.tripQuota && user.tripQuota.limit !== null ? (
                <Text style={styles.cardDesc}>
                  {user.tripQuota.remaining} of {user.tripQuota.limit} trips left this month
                  {tripQuotaResetLabel ? ` · resets ${tripQuotaResetLabel}` : ''}
                </Text>
              ) : (
                <Text style={styles.cardDesc}>{planStatusLabel ?? 'Scheduled trips are capped each month.'}</Text>
              )}
            </>
          )}
          <Text style={styles.seePlansButtonText}>{isPremium ? 'Manage subscription →' : 'See Premium Plans →'}</Text>
        </TouchableOpacity>

        <View style={styles.engineConfigCard}>
           <Text style={styles.cardHeader}>Personal Details</Text>
           <Text style={styles.cardDesc}>Manage your basic identity and contact information.</Text>
           <View style={styles.separator} />
           
           <Text style={styles.inputLabel}>First Name</Text>
           <TextInput style={styles.input} value={firstName} onChangeText={setFirstName} placeholderTextColor="#64748B" />

           <Text style={styles.inputLabel}>Last Name</Text>
           <TextInput style={styles.input} value={lastName} onChangeText={setLastName} placeholderTextColor="#64748B" />

           <Text style={styles.inputLabel}>Email</Text>
           {/* Read-only: it comes from Google Sign-In and is the account's identity (the server
               ignores email changes — see USER_UPDATABLE_FIELDS in server.ts). */}
           <TextInput style={[styles.input, { opacity: 0.6 }]} value={email} editable={false} placeholderTextColor="#64748B" />

           <Text style={styles.inputLabel}>Date of Birth</Text>
           <NativeDatePicker value={dob} onChange={setDob} mode="date" format="date" />

           <Text style={styles.inputLabel}>Homebase (City)</Text>
           <View style={{ marginBottom: 20 }}>
             <TextInput
               style={[styles.input, { marginBottom: 0 }]}
               value={homebase}
               onChangeText={setHomebase}
               placeholder="e.g. New York, USA"
               placeholderTextColor="#64748B"
               onFocus={() => setHomebaseFocused(true)}
               onBlur={() => setTimeout(() => setHomebaseFocused(false), 150)}
             />
             {homebaseFocused && homebaseSuggestions.length > 0 && (
               <View style={styles.citySuggestionsBox}>
                 {homebaseSuggestions.map((c, i) => (
                   <TouchableOpacity
                     key={`${c.name}-${c.latitude}-${i}`}
                     style={styles.citySuggestionRow}
                     onPress={() => {
                       setHomebase(`${c.name}, ${c.country}`);
                       setHomebaseSuggestions([]);
                       setHomebaseWarning(null);
                       setHomebaseFocused(false);
                     }}
                   >
                     <Text style={styles.citySuggestionText}>{c.name}{c.admin1 ? `, ${c.admin1}` : ''}</Text>
                     <Text style={styles.citySuggestionSub}>{c.country}</Text>
                   </TouchableOpacity>
                 ))}
               </View>
             )}
             {homebaseWarning && <Text style={styles.cityWarningText}>{homebaseWarning}</Text>}
           </View>

           <CircleShareSelector
             label="Share My Home City With"
             helperText="Lets people in these circles see you live here when they're planning a trip there. Private by default — nothing is shared until you pick a circle."
             selected={homebaseSharedCircles}
             onToggle={toggleHomebaseCircle}
           />

           <CircleShareSelector
             label="Share When I'm Free With"
             helperText="On a trip, people in these circles who share theirs with you too can see when you're both free in the same city — the times only, never what's in your calendar."
             selected={freeTimeSharedCircles}
             onToggle={toggleFreeTimeCircle}
           />

        </View>

        <View style={styles.engineConfigCard}>
           <Text style={styles.cardHeader}>Preferences & Interests</Text>
           <Text style={styles.cardDesc}>Customize your activity and dining preferences to receive better contextual recommendations.</Text>
           <View style={styles.separator} />
           
           <OptionRow label="Travel Pace" options={['Low', 'Medium', 'High']} current={activityPace} onSelect={setActivityPace} />
           <OptionRow label="Budget Range" options={['10-20', '30-50', '70+']} current={budget} onSelect={setBudget} />
           <OptionRow label="Currency" options={['USD', 'EUR', 'GBP']} current={currency} onSelect={setCurrency} />
           <OptionRow label="Date Format" options={['DD/MM/YYYY', 'MM/DD/YYYY']} current={dateFormat} onSelect={setDateFormat} />
           <OptionRow
             label="Earliest Lunch"
             options={['12:00', '12:30', '13:00', '13:30', '14:00']}
             current={earliestLunchTime}
             onSelect={setEarliestLunchTime}
             wrap
           />
           <OptionRow
             label="Earliest Dinner"
             options={['18:00', '18:30', '19:00', '19:30', '20:00', '20:30', '21:00', '21:30', '22:00']}
             current={earliestDinnerTime}
             onSelect={setEarliestDinnerTime}
             wrap
           />

           <View style={styles.separator} />

           <ConfigRowModal title="Dietary Restrictions" arrayString={dietary} openModal={() => setShowDietModal(true)} />
           <ConfigRowModal title="Restaurant Cuisines" arrayString={foodGenres} openModal={() => setShowFoodModal(true)} />
           <ConfigRowModal title="Preferred Activities" arrayString={activityGenres} openModal={() => setShowActivityModal(true)} />
           <ConfigRowModal title="Favorite Event Types" arrayString={eventGenres} openModal={() => setShowEventModal(true)} />

           <TouchableOpacity style={styles.relaunchCirclesButton} onPress={restartOnboarding} activeOpacity={0.8}>
             <Text style={styles.relaunchCirclesText}>Launch vibe circles again</Text>
           </TouchableOpacity>
        </View>

        {/* Free-window nudges (hooks/useSlotNudges.ts). Saved immediately, not with "Save
            Changes": a switch that only takes effect after another button reads as broken. */}
        <View style={[styles.engineConfigCard, styles.toggleCard]}>
          <View style={styles.toggleText}>
            <Text style={styles.cardHeader}>Free-time reminders</Text>
            <Text style={styles.cardDesc}>
              {isPremiumEntitled(user)
                ? 'A heads-up 45 minutes before each free window of an hour or more during a trip.'
                : 'A heads-up 45 minutes before a free evening during a trip. Premium adds every free window.'}
            </Text>
          </View>
          <Switch
            value={user?.preferences?.slotNudges !== false}
            onValueChange={(on) => updatePreferences({ slotNudges: on })}
            trackColor={{ false: '#334155', true: '#3B82F6' }}
          />
        </View>

        <TouchableOpacity
           style={styles.engineConfigCard}
           activeOpacity={0.7}
           onPress={() => setShowVersionModal(true)}
           onLongPress={() => confirmTestErrorReport(appVersion)}
           delayLongPress={1500}
         >
            <Text style={styles.cardHeader}>About</Text>
            <Text style={styles.cardDesc}>App Version: v{appVersion} (View Changelog)</Text>
         </TouchableOpacity>

        <TouchableOpacity
           style={styles.engineConfigCard}
           activeOpacity={0.7}
           onPress={() => setShowSuggestionModal(true)}
         >
            <Text style={styles.cardHeader}>Have a suggestion for Odys.ai?</Text>
            <Text style={styles.cardDesc}>Tell us what&apos;s missing or what could be better.</Text>
         </TouchableOpacity>

        <TouchableOpacity
           style={styles.engineConfigCard}
           activeOpacity={0.7}
           onPress={() => setShowProblemModal(true)}
         >
            <Text style={styles.cardHeader}>Report a problem</Text>
            <Text style={styles.cardDesc}>Something broken or confusing? Tell us what happened.</Text>
         </TouchableOpacity>

        <TouchableOpacity style={styles.saveButton} onPress={handleSave}>
          <Text style={styles.saveButtonText}>Save Changes</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.logoutButton} onPress={logout}>
          <Text style={styles.logoutText}>Sign Out</Text>
        </TouchableOpacity>

        <View style={styles.accountLinks}>
          <TouchableOpacity onPress={openPrivacyPolicy} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Text style={styles.accountLink}>Privacy policy</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={handleDeleteAccount} disabled={isDeletingAccount} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            {isDeletingAccount ? (
              <ActivityIndicator color="#FCA5A5" />
            ) : (
              <Text style={[styles.accountLink, styles.deleteAccountLink]}>Delete account</Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
      <GenericSelectionModal visible={showDietModal} close={() => setShowDietModal(false)} title="Dietary Limiters" description="Select any dietary restrictions to exclude matching food options from your suggestions." options={COMMON_DIETS} selected={dietary} toggle={(i:string) => toggleArrayItem(i, dietary, setDietary)} />
      <CategorizedSelectionModal visible={showFoodModal} close={() => setShowFoodModal(false)} title="Dining Contexts" description="Select your favorite cuisines to prioritize them in dining recommendations." groupedOptions={FOOD_GENRES_CATEGORIZED} selected={foodGenres} onSelectedChange={setFoodGenres} category="Restaurant" />
      <CategorizedSelectionModal visible={showActivityModal} close={() => setShowActivityModal(false)} title="Activity Genres" description="Choose the types of outdoor and indoor activities you enjoy most." groupedOptions={ACTIVITY_GENRES_CATEGORIZED} selected={activityGenres} onSelectedChange={setActivityGenres} category="Activity" />
      <CategorizedSelectionModal visible={showEventModal} close={() => setShowEventModal(false)} title="Event Types" description="Select the categories of live entertainment and events you would like to discover." groupedOptions={EVENT_GENRES_CATEGORIZED} selected={eventGenres} onSelectedChange={setEventGenres} category="Event" />
      <VersionHistoryModal visible={showVersionModal} close={() => setShowVersionModal(false)} history={CHANGELOG_HISTORY} />
      <SuggestionFormModal visible={showSuggestionModal} close={() => setShowSuggestionModal(false)} />
      <SuggestionFormModal kind="problem" visible={showProblemModal} close={() => setShowProblemModal(false)} />

    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0A0A' },
  // paddingTop is overridden inline with useSafeAreaInsets().top (see render) so the header
  // clears the device's actual status bar/notch instead of a hardcoded guess.
  scrollContent: { padding: 24, paddingBottom: 100 },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 32 },
  avatarWrapper: { width: 70, height: 70, marginRight: 16 },
  avatarHolder: { width: 70, height: 70, borderRadius: 35, backgroundColor: '#3B82F6', justifyContent: 'center', alignItems: 'center' },
  avatarText: { color: '#FFF', fontSize: 32, fontWeight: 'bold' },
  avatarImage: { width: 70, height: 70, borderRadius: 35 },
  avatarOverlay: { position: 'absolute', top: 0, left: 0, width: 70, height: 70, borderRadius: 35, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center' },
  avatarEditBadge: { position: 'absolute', bottom: -2, right: -2, width: 26, height: 26, borderRadius: 13, backgroundColor: '#3B82F6', justifyContent: 'center', alignItems: 'center', borderWidth: 2, borderColor: '#0A0A0A' },
  avatarEditBadgeText: { color: '#FFF', fontSize: 12, fontWeight: 'bold' },
  title: { color: '#FFF', fontSize: 26, fontWeight: '800' },
  subtitle: { color: '#94A3B8', fontSize: 16 },
  engineConfigCard: { backgroundColor: '#0F172A', padding: 24, borderRadius: 20, borderWidth: 1, borderColor: '#1E293B', marginBottom: 32 },
  cardHeader: { color: '#F8FAFC', fontSize: 20, fontWeight: '700', marginBottom: 8 },
  toggleCard: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  toggleText: { flex: 1 },
  cardDesc: { color: '#64748B', fontSize: 14, lineHeight: 22 },
  separator: { height: 1, backgroundColor: '#1E293B', marginVertical: 24 },
  relaunchCirclesButton: { marginTop: 16, paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: '#3B82F6', alignItems: 'center' },
  relaunchCirclesText: { color: '#3B82F6', fontSize: 16, fontWeight: '600' },
  seePlansButtonText: { color: '#3B82F6', fontSize: 15, fontWeight: '700', marginTop: 16 },
  
  inputLabel: { color: '#DBEAFE', fontSize: 13, fontWeight: '700', textTransform: 'uppercase', marginBottom: 8 },
  input: { backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#1E293B', borderRadius: 12, padding: 14, color: '#FFF', fontSize: 16, marginBottom: 20 },

  citySuggestionsBox: { backgroundColor: '#1E293B', borderRadius: 12, borderWidth: 1, borderColor: '#334155', marginTop: 8, overflow: 'hidden' },
  citySuggestionRow: { paddingVertical: 12, paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: '#0F172A' },
  citySuggestionText: { color: '#F8FAFC', fontSize: 15, fontWeight: '600' },
  citySuggestionSub: { color: '#64748B', fontSize: 12, marginTop: 2 },
  cityWarningText: { color: '#F59E0B', fontSize: 13, marginTop: 8, lineHeight: 18 },

  // optionRowContainer/optionLabel/optionsWrapper/optionPill/optionText (+ variants) and
  // dietHeaderRow/editDietBtn/dietTagsView/dietTag/dietTagText removed — those lived only
  // inside the extracted OptionRow/ConfigRowModal components (components/profile/option-row.tsx,
  // components/profile/config-row-modal.tsx), which define their own local styles now.

  saveButton: { backgroundColor: '#1E293B', paddingVertical: 18, borderRadius: 16, alignItems: 'center', marginBottom: 20, borderWidth: 1, borderColor: '#334155' },
  saveButtonText: { color: '#F8FAFC', fontSize: 16, fontWeight: '800' },
  logoutButton: { backgroundColor: 'rgba(220, 38, 38, 0.1)', paddingVertical: 18, borderRadius: 16, alignItems: 'center', borderWidth: 1, borderColor: 'rgba(220, 38, 38, 0.3)' },
  logoutText: { color: '#FCA5A5', fontSize: 16, fontWeight: '800' },
  accountLinks: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 28, paddingHorizontal: 4 },
  accountLink: { color: '#94A3B8', fontSize: 14, fontWeight: '600' },
  deleteAccountLink: { color: '#FCA5A5' },

  // modalContainer/modalHeader/modalTitle/closeButton/closeButtonText/modalSubtitle,
  // dietModalOption*/checkmark, categoryGroup/categoryTitle/bubblesContainer/bubbleOption*/
  // comingSoonBadge/categoryNote, and changelog* removed — those lived only inside the
  // extracted CategorizedSelectionModal/GenericSelectionModal/VersionHistoryModal components
  // (components/profile/{categorized-selection-modal,generic-selection-modal,
  // version-history-modal}.tsx), which define their own local styles now.
});
