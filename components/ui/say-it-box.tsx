// "Say it" box (docs/differentiation-plan.md, D4): free text like "cheap sushi near the hotel"
// → the tags / category / radius the recommendation search understands, via
// POST /api/recommendations/interpret (keyword matcher, plus Claude when it's switched on —
// see lib/ai-quota.ts for the free plan's monthly allowance). Shared by the Smart Suggestions
// screen (app/recommendation.tsx) and the trip's Refine Your Search sheet
// (app/(tabs)/trips.tsx); each decides what to do with the result through onApply.
import { useState } from 'react';
import { StyleSheet, View, Text, TextInput, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { useEvents } from '@/hooks/useEvents';

export interface SayItVibe {
  tags: string[];
  category: 'Restaurant' | 'Activity' | null;
  maxDistanceKm: number | null;
}

export function SayItBox({ vibe, onApply, onClear, placeholder, onOpenPremium }: {
  // What's currently applied, shown as a summary chip under the box; null = nothing.
  vibe: SayItVibe | null;
  onApply: (vibe: SayItVibe) => void;
  onClear: () => void;
  placeholder?: string;
  // Tapping the "Premium" note. Defaults to opening the subscription screen; a caller inside a
  // modal passes its own so it can close the modal first (the screen would open behind it).
  onOpenPremium?: () => void;
}) {
  const router = useRouter();
  const { interpretVibe } = useEvents();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setNote(null);
    const result = await interpretVibe(trimmed);
    setBusy(false);
    if (!result.ok) {
      setNote("Couldn't read that one. Try naming a food or an activity.");
      return;
    }
    if (result.tags.length === 0 && !result.category) {
      setNote('Nothing matched. Try "cheap sushi", "rooftop view" or "live jazz".');
      return;
    }
    onApply({ tags: result.tags, category: result.category, maxDistanceKm: result.maxDistanceKm });
    if (result.aiLimited) {
      setNote("Matched on keywords: this month's free smart search is used. Premium makes them unlimited.");
    } else if (result.aiRemaining === 0) {
      setNote('That was your free smart search this month. Premium makes them unlimited.');
    }
  };

  const clear = () => {
    setText('');
    setNote(null);
    onClear();
  };

  return (
    <View>
      <View style={styles.row}>
        <TextInput
          style={styles.input}
          value={text}
          onChangeText={setText}
          placeholder={placeholder ?? 'Say it: "cheap sushi near the hotel"'}
          placeholderTextColor="#64748B"
          maxLength={200}
          returnKeyType="search"
          onSubmitEditing={submit}
        />
        <TouchableOpacity style={styles.button} onPress={submit} disabled={busy} activeOpacity={0.7}>
          {busy ? <ActivityIndicator color="#FFF" size="small" /> : <Text style={styles.buttonText}>Go</Text>}
        </TouchableOpacity>
      </View>
      {vibe && (
        <View style={styles.vibeRow}>
          <Text style={styles.vibeText} numberOfLines={2}>
            {[vibe.category === 'Restaurant' ? 'Food' : vibe.category === 'Activity' ? 'Things to do' : null, ...vibe.tags].filter(Boolean).join(' · ')}
            {vibe.maxDistanceKm !== null ? ` · within ${vibe.maxDistanceKm}km` : ''}
          </Text>
          <TouchableOpacity onPress={clear} hitSlop={8}>
            <Text style={styles.vibeClear}>Clear</Text>
          </TouchableOpacity>
        </View>
      )}
      {note && (
        <TouchableOpacity disabled={!note.includes('Premium')} onPress={onOpenPremium ?? (() => router.push('/subscription'))}>
          <Text style={styles.note}>{note}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, color: '#F8FAFC', fontSize: 15 },
  button: { backgroundColor: '#3B82F6', borderRadius: 12, paddingHorizontal: 18, paddingVertical: 12, minWidth: 56, alignItems: 'center' },
  buttonText: { color: '#FFF', fontWeight: '700', fontSize: 15 },
  vibeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 10, gap: 12 },
  vibeText: { color: '#93C5FD', fontSize: 13, fontWeight: '600', flex: 1 },
  vibeClear: { color: '#64748B', fontSize: 13, fontWeight: '700' },
  note: { color: '#FBBF24', fontSize: 13, marginTop: 8 },
});
