import React, { useEffect, useState } from 'react';
import { Modal, View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { MAX_CIRCLE_NAME_LENGTH } from '@/lib/circles';

// Name prompt for creating or renaming a custom circle (Alert.prompt is iOS-only). The caller
// does the save and returns an error message to show here, or null when it worked.
export function CircleNameModal({ visible, title, initialName = '', saveLabel, onSave, onClose }: {
  visible: boolean;
  title: string;
  initialName?: string;
  saveLabel: string;
  onSave: (name: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (visible) {
      setName(initialName);
      setError(null);
      setBusy(false);
    }
  }, [visible, initialName]);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    const problem = await onSave(name);
    setBusy(false);
    if (problem) setError(problem);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          <Text style={styles.title}>{title}</Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={(t) => { setName(t); setError(null); }}
            placeholder="e.g. Book club, Climbing, Alumni"
            placeholderTextColor="#64748B"
            maxLength={MAX_CIRCLE_NAME_LENGTH}
            autoFocus
            returnKeyType="done"
            onSubmitEditing={save}
          />
          {error && <Text style={styles.error}>{error}</Text>}
          <View style={styles.actions}>
            <TouchableOpacity onPress={onClose} style={styles.cancel} disabled={busy}>
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={save} style={[styles.save, !name.trim() && styles.saveDisabled]} disabled={busy || !name.trim()}>
              {busy ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.saveText}>{saveLabel}</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: 24 },
  card: { backgroundColor: '#1E293B', borderRadius: 20, padding: 24, borderWidth: 1, borderColor: '#334155' },
  title: { color: '#FFFFFF', fontSize: 20, fontWeight: '800', marginBottom: 16 },
  input: { backgroundColor: '#0F172A', color: '#FFFFFF', borderRadius: 12, borderWidth: 1, borderColor: '#334155', paddingHorizontal: 16, paddingVertical: 14, fontSize: 16 },
  error: { color: '#F87171', fontSize: 13, marginTop: 10 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 12, marginTop: 20 },
  cancel: { paddingHorizontal: 18, paddingVertical: 12 },
  cancelText: { color: '#94A3B8', fontSize: 16, fontWeight: '600' },
  save: { backgroundColor: '#3B82F6', borderRadius: 12, paddingHorizontal: 22, paddingVertical: 12, minWidth: 90, alignItems: 'center' },
  saveDisabled: { opacity: 0.5 },
  saveText: { color: '#FFFFFF', fontSize: 16, fontWeight: '700' },
});
