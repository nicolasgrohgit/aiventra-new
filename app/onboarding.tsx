import React, { useState, useEffect, useRef } from 'react';
import { StyleSheet, View, Text, TouchableOpacity, SafeAreaView, TextInput, ScrollView, Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { useAuth } from '@/hooks/useAuth';
import { searchCities, CityResult } from '@/lib/geocoding';
import { VibePicker, VibePickerHandle } from '@/components/ui/vibe-picker';
import { SwipeDeck } from '@/components/ui/swipe-deck';
import { CircleShareSelector } from '@/components/ui/circle-share-selector';
import { buildSwipeCandidatePool, splitTagsByDomain, buildVibeTree, restoreVibeSelection } from '@/lib/onboarding-taste';

export const COMMON_DIETS = ['Vegetarian', 'Vegan', 'Halal', 'Kosher', 'Gluten-Free', 'Keto', 'Nut-Free'];

// `value` is what's actually stored (User.preferences.activityLevel) and matches the plain
// 'Low'/'Medium'/'High' options the rest of the app already expects — `description` is
// display-only wording, restored to match the mockup shown to the product owner.
const PACE_OPTIONS = [
  { value: 'Low', description: 'plenty of downtime' },
  { value: 'Medium', description: 'a balanced day' },
  { value: 'High', description: 'pack it in' },
];

// Replaces the old 6-step linear form (Home city, Dietary, Pace, Food, Activity, Event tastes
// as three separate 15-chip grids) with the 5-screen flow from docs/onboarding-redesign.md
// (extended per docs/taxonomy-and-social-notifications-plan.md Part 4): Home city (unchanged)
// -> Pick your vibe (circle picker) -> Share your home city (new, skippable) -> Anything else?
// (capped, skippable swipe deck) -> Essentials (dietary + pace combined). See
// docs/circles-visual-language.md for the circle motif and lib/onboarding-taste.ts for the pure
// tag/state logic behind steps 2 and 4.
const TOTAL_STEPS = 5;

export default function OnboardingScreen() {
  const router = useRouter();
  const { completeOnboarding, updateUser, user, isRedoingOnboarding, cancelOnboardingRedo } = useAuth();
  // Profile's "Launch vibe circles again" (restartOnboarding in hooks/useAuth.tsx): skip the home
  // city step and start at the circles, keeping the answers that aren't about taste.
  const redo = isRedoingOnboarding;

  const [step, setStep] = useState(redo ? 2 : 1);
  const [homebase, setHomebase] = useState<string>(redo ? user?.homebase || '' : '');
  // "I live here" presence signal — same field/mechanic as Profile's CircleShareSelector
  // (app/(tabs)/profile.tsx), just offered once, earlier, so the "friends nearby" feature isn't
  // invisible until someone happens to find it in Profile after onboarding. Saved immediately
  // on each toggle (mirrors profile.tsx's toggleHomebaseCircle — same field, same instant-save
  // convention) rather than batched into finishOnboarding, so a skip genuinely leaves it as
  // whatever it already was (empty/private by default) with nothing left half-applied.
  const [homebaseSharedCircles, setHomebaseSharedCircles] = useState<string[]>(redo ? user?.homebaseSharedCircles || [] : []);
  const [dietary, setDietary] = useState<string[]>(redo ? user?.preferences?.dietary || [] : []);
  const [activity, setActivity] = useState<string>(redo ? user?.preferences?.activityLevel || 'Medium' : 'Medium');

  // The single cross-taxonomy tag pool steps 2 and 4 (vibe picker, swipe deck) both read/write
  // — per the task spec, they treat foodGenres/activityGenres/eventGenres as one flat pool,
  // only split back into the three separate buckets completeOnboarding() expects at the very
  // end (see finishOnboarding below).
  // A redo opens the circles showing the account's current picks (restoreVibeSelection), not
  // blank; first-time onboarding starts with nothing ticked.
  const [restored] = useState(() => redo
    ? restoreVibeSelection(buildVibeTree(), [
        ...(user?.preferences?.foodGenres || []),
        ...(user?.preferences?.activityGenres || []),
        ...(user?.preferences?.eventGenres || []),
      ])
    : { selectedTags: [], engagedKeys: [] });
  const [tasteTags, setTasteTags] = useState<string[]>(restored.selectedTags);
  // Which vibe circles the user has explicitly selected/drilled into — tracked separately
  // from tasteTags because the same real tag can be seeded by more than one vibe (see
  // lib/onboarding-taste.ts's isNodeActive doc comment for why this matters).
  const [engagedVibeKeys, setEngagedVibeKeys] = useState<string[]>(restored.engagedKeys);
  // Step 2's bottom button reads "Done" while a vibe circle is open (closes it, back to all
  // the circles) and "Next" at the top level — replaces the old "tap outside a circle to go
  // back" gesture, which users never discovered.
  const vibePickerRef = useRef<VibePickerHandle>(null);
  const [vibeDepth, setVibeDepth] = useState(0);

  // Computed once when entering step 4 (the swipe deck), not recomputed on every render, so
  // swiping through the deck doesn't shuffle the remaining cards' order out from under the user.
  const [swipeCandidates, setSwipeCandidates] = useState<string[]>([]);

  // Home city validation/autocomplete — soft warning only, never blocks proceeding, since a
  // legitimate city might not appear in a partial-query top-5 from the geocoder.
  const [citySuggestions, setCitySuggestions] = useState<CityResult[]>([]);
  const [cityQueryState, setCityQueryState] = useState<'idle' | 'checking' | 'found' | 'notfound'>('idle');
  // Already true on a redo: the city is the saved one, no need to look it up again.
  const [justPickedCity, setJustPickedCity] = useState(redo);

  useEffect(() => {
    if (justPickedCity) return;
    if (!homebase || homebase.trim().length < 2) {
      setCitySuggestions([]);
      setCityQueryState('idle');
      return;
    }
    setCityQueryState('checking');
    const handle = setTimeout(async () => {
      try {
        const results = await searchCities(homebase);
        setCitySuggestions(results);
        setCityQueryState(results.length > 0 ? 'found' : 'notfound');
      } catch {
        // Network hiccup — don't punish the user for it, just drop back to no opinion.
        setCityQueryState('idle');
      }
    }, 400);
    return () => clearTimeout(handle);
  }, [homebase, justPickedCity]);

  const handlePickCity = (c: CityResult) => {
    setHomebase(`${c.name}, ${c.country}`);
    setCitySuggestions([]);
    setCityQueryState('found');
    setJustPickedCity(true);
  };

  const finishOnboarding = (finalTasteTags: string[]) => {
    const { foodGenres, activityGenres, eventGenres } = splitTagsByDomain(finalTasteTags);
    completeOnboarding({
      dietary,
      activityLevel: activity || 'Medium',
      foodGenres,
      activityGenres,
      eventGenres,
    });
    router.replace('/(tabs)');
  };

  const handleNext = () => {
    if (step === 1) {
      if (!homebase) { Alert.alert('Missing Info', 'Please enter your home city.'); return; }
      updateUser({ homebase });
      setStep(2);
    } else if (step === 2) {
      if (vibeDepth > 0) { vibePickerRef.current?.goBack(); return; }
      // The profile has to be tailored here: recommendations have nothing to go on otherwise.
      if (tasteTags.length === 0) return;
      setStep(3);
    } else if (step === 3) {
      setSwipeCandidates(buildSwipeCandidatePool(tasteTags, 10));
      setStep(4);
    } else if (step === 5) {
      // step 4 (the swipe deck) has no bottom Next button — it advances itself via
      // handleSwipeDeckComplete (its own "Skip — use my picks" button or the last card
      // resolving), so the only step that reaches here via the bottom button is step 5.
      finishOnboarding(tasteTags);
    }
  };

  // step > 1 just steps back one screen; step 1 has nowhere earlier in the flow to go back to,
  // so it defers to the router — a no-op if onboarding has no prior screen in its history (the
  // auth-gated redirect in app/_layout.tsx typically lands here directly), never a crash. Kept
  // completely separate from step 2's bottom "Done" button, which only closes the open vibe
  // circle, never the onboarding step.
  const handleBack = () => {
    // A redo starts at step 2; backing out of it drops the redo and returns to the tabs (via
    // app/_layout.tsx's redirect), leaving the old picks untouched.
    if (redo && step === 2) cancelOnboardingRedo();
    else if (step > 1) setStep(step - 1);
    else router.back();
  };

  // Same instant-save convention as profile.tsx's toggleHomebaseCircle — see the state comment
  // above for why this isn't batched into finishOnboarding.
  const toggleHomebaseCircle = (circle: string) => {
    setHomebaseSharedCircles(prev => {
      const next = prev.includes(circle) ? prev.filter(c => c !== circle) : [...prev, circle];
      updateUser({ homebaseSharedCircles: next });
      return next;
    });
  };

  const handleSwipeDeckComplete = (acceptedTags: string[]) => {
    setTasteTags(prev => {
      const merged = [...prev];
      for (const tag of acceptedTags) if (!merged.includes(tag)) merged.push(tag);
      return merged;
    });
    setStep(5);
  };

  const toggleDiet = (diet: string) => {
    if (dietary.includes(diet)) setDietary(dietary.filter(d => d !== diet));
    else setDietary([...dietary, diet]);
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.stepDots}>
        {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
          <View key={i} style={[styles.dot, i + 1 === step && styles.dotActive]} />
        ))}
      </View>

      {/* Always means "leave this step"; closing an open vibe circle is the bottom "Done". */}
      <TouchableOpacity onPress={handleBack} style={styles.backButton} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
        <Text style={styles.backButtonText}>‹ Back</Text>
      </TouchableOpacity>

      <ScrollView style={styles.content} contentContainerStyle={styles.contentInner} showsVerticalScrollIndicator={false}>

        {step === 1 && (
          <View style={styles.stepContainer}>
            <Text style={styles.title}>Home City</Text>
            <Text style={styles.subtitle}>Odys.ai uses your home base to determine when you are traveling vs running everyday errands locally.</Text>
            <TextInput
              style={styles.input}
              value={homebase}
              onChangeText={(t) => { setHomebase(t); setJustPickedCity(false); }}
              placeholder="e.g. New York, USA"
              placeholderTextColor="#64748B"
            />
            {citySuggestions.length > 0 && !justPickedCity && (
              <View style={styles.suggestionList}>
                {citySuggestions.map((c, i) => (
                  <TouchableOpacity key={`${c.name}-${i}`} style={styles.suggestionRow} onPress={() => handlePickCity(c)}>
                    <Text style={styles.suggestionText}>{c.name}{c.admin1 ? `, ${c.admin1}` : ''}, {c.country}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
            {cityQueryState === 'notfound' && (
              <Text style={styles.cityWarning}>We couldn&apos;t find a matching city — you can still continue, but double-check the spelling.</Text>
            )}
          </View>
        )}

        {step === 2 && (
          <View style={styles.stepContainer}>
            <Text style={styles.title}>Pick your vibe.</Text>
            <Text style={styles.subtitle}>Open a circle and pick what you like — as many as feel right. Pick at least one to continue.</Text>
            <VibePicker
              ref={vibePickerRef}
              selectedTags={tasteTags}
              engagedKeys={engagedVibeKeys}
              onChange={(next) => { setTasteTags(next.selectedTags); setEngagedVibeKeys(next.engagedKeys); }}
              onDepthChange={setVibeDepth}
            />
          </View>
        )}

        {step === 3 && (
          <View style={styles.stepContainer}>
            <Text style={styles.title}>Let friends know you&apos;re home.</Text>
            <Text style={styles.subtitle}>Share your home city with specific circles — people in those circles can see you&apos;re local when they&apos;re planning a trip your way. Private by default.</Text>
            <CircleShareSelector
              selected={homebaseSharedCircles}
              onToggle={toggleHomebaseCircle}
              label="Share My Home City With"
            />
            <TouchableOpacity onPress={() => setStep(4)} style={styles.skipLink}>
              <Text style={styles.skipLinkText}><Text style={styles.skipLinkBold}>Skip for now</Text> — set this anytime from Profile</Text>
            </TouchableOpacity>
          </View>
        )}

        {step === 4 && (
          <View style={styles.stepContainer}>
            <Text style={styles.title}>Anything else?</Text>
            <Text style={styles.subtitle}>A few more, if you&apos;re up for it — swipe right to add, left to skip. Totally optional.</Text>
            <SwipeDeck candidates={swipeCandidates} onComplete={handleSwipeDeckComplete} />
          </View>
        )}

        {step === 5 && (
          <View style={styles.stepContainer}>
            <Text style={styles.title}>Essentials</Text>
            <Text style={styles.subtitle}>Medium pace, no restrictions — you can change either of these anytime in Profile.</Text>

            <Text style={styles.sectionLabel}>Dietary Restrictions</Text>
            <View style={styles.optionsGrid}>
              {COMMON_DIETS.map(diet => (
                <TouchableOpacity
                  key={diet}
                  style={[styles.optionBtn, dietary.includes(diet) && styles.optionBtnActive]}
                  onPress={() => toggleDiet(diet)}
                >
                  <Text style={[styles.optionText, dietary.includes(diet) && styles.optionTextActive]}>{diet}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={[styles.sectionLabel, { marginTop: 12 }]}>Travel Pace</Text>
            {PACE_OPTIONS.map(({ value, description }) => (
              <TouchableOpacity
                 key={value}
                 style={[styles.optionBtn, activity === value && styles.optionBtnActive]}
                 onPress={() => setActivity(value)}
              >
                <Text style={[styles.optionText, activity === value && styles.optionTextActive]}>{value} — {description}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
      </ScrollView>

      {step !== 4 && (() => {
        const vibeOpen = step === 2 && vibeDepth > 0;
        const blocked = step === 2 && !vibeOpen && tasteTags.length === 0;
        const label = vibeOpen ? 'Done' : step === TOTAL_STEPS ? 'Complete Setup' : 'Next';
        return (
          <TouchableOpacity
            style={[styles.nextButton, blocked && styles.nextButtonDisabled]}
            onPress={handleNext}
            disabled={blocked}
            accessibilityState={{ disabled: blocked }}
          >
            <Text style={[styles.nextText, blocked && styles.nextTextDisabled]}>{label}</Text>
          </TouchableOpacity>
        );
      })()}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0A0A', padding: 24 },
  content: { flex: 1 },
  contentInner: { justifyContent: 'center', flexGrow: 1 },
  stepContainer: { marginBottom: 40 },
  title: { color: '#FFF', fontSize: 32, fontWeight: 'bold', marginBottom: 12 },
  subtitle: { color: '#64748B', fontSize: 16, lineHeight: 24, marginBottom: 32 },
  sectionLabel: { color: '#F8FAFC', fontSize: 14, fontWeight: '700', marginBottom: 12, textTransform: 'uppercase', letterSpacing: 0.5 },

  stepDots: { flexDirection: 'row', justifyContent: 'center', gap: 8, marginBottom: 8, marginTop: 8 },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#1E293B' },
  dotActive: { backgroundColor: '#3B82F6' },

  backButton: { alignSelf: 'flex-start', paddingVertical: 8, paddingHorizontal: 4, marginBottom: 4 },
  backButtonText: { color: '#94A3B8', fontSize: 15, fontWeight: '600' },

  skipLink: { marginTop: 4, paddingVertical: 8 },
  skipLinkText: { color: '#64748B', fontSize: 14, lineHeight: 20 },
  skipLinkBold: { color: '#3B82F6', fontWeight: '700' },

  input: { backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', borderRadius: 14, padding: 18, color: '#FFF', fontSize: 16, marginBottom: 28 },

  suggestionList: { marginTop: -20, marginBottom: 20, backgroundColor: '#1E293B', borderRadius: 12, borderWidth: 1, borderColor: '#334155', overflow: 'hidden' },
  suggestionRow: { padding: 14, borderBottomWidth: 1, borderBottomColor: '#334155' },
  suggestionText: { color: '#E2E8F0', fontSize: 15 },
  cityWarning: { color: '#F59E0B', fontSize: 13, marginTop: -20, marginBottom: 20, lineHeight: 18 },

  optionsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  optionBtn: { backgroundColor: '#1E293B', paddingVertical: 14, paddingHorizontal: 20, borderRadius: 12, borderWidth: 1, borderColor: '#334155', marginBottom: 12 },
  optionBtnActive: { backgroundColor: '#2563EB15', borderColor: '#3B82F6' },
  optionText: { color: '#94A3B8', fontSize: 16, fontWeight: '600' },
  optionTextActive: { color: '#3B82F6' },

  nextButton: { backgroundColor: '#3B82F6', paddingVertical: 18, borderRadius: 14, alignItems: 'center', marginBottom: 20 },
  nextButtonDisabled: { backgroundColor: '#1E293B' },
  nextText: { color: '#FFF', fontSize: 18, fontWeight: 'bold' },
  nextTextDisabled: { color: '#64748B' },
});
