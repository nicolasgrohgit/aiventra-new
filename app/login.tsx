import React, { useEffect, useState } from 'react';
import { Text, StyleSheet, TouchableOpacity, TextInput, KeyboardAvoidingView, Platform, Alert, ActivityIndicator, Linking } from 'react-native';
import { GoogleSignin, isSuccessResponse, isErrorWithCode, statusCodes } from '@react-native-google-signin/google-signin';
import { useAuth } from '@/hooks/useAuth';
import { PRIVACY_POLICY_URL } from '@/lib/api-client';
import { errorMessage } from '@/lib/errors';

// Only truthy in a build that actually has this configured (see .env.example's
// EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID) — lets the button disappear cleanly in any environment
// that hasn't set it up, rather than being present but broken.
const GOOGLE_WEB_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

// Email-only sign-in has no verification at all (anyone could sign in as anyone), so release
// builds only offer Google. Dev builds keep the form for Expo Go testing — see handleLogin.
const SHOW_EMAIL_LOGIN = __DEV__;

export default function LoginScreen() {
  const { login, loginWithGoogle } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [isGoogleSigningIn, setIsGoogleSigningIn] = useState(false);

  useEffect(() => {
    if (GOOGLE_WEB_CLIENT_ID) {
      GoogleSignin.configure({ webClientId: GOOGLE_WEB_CLIENT_ID });
    }
  }, []);

  // The way in. The old email-only form below is dev-builds only (see SHOW_EMAIL_LOGIN).
  const handleGoogleSignIn = async () => {
    setIsGoogleSigningIn(true);
    try {
      await GoogleSignin.hasPlayServices();
      const response = await GoogleSignin.signIn();
      if (!isSuccessResponse(response)) return; // user cancelled — not an error, nothing to show
      const idToken = response.data.idToken;
      if (!idToken) throw new Error('Google did not return an ID token');
      await loginWithGoogle(idToken);
    } catch (err) {
      // A cancel/dismiss (user closing the account picker) isn't a real error — the same
      // "just let them try again" treatment as the isSuccessResponse check above.
      if (isErrorWithCode(err) && (err.code === statusCodes.SIGN_IN_CANCELLED || err.code === statusCodes.IN_PROGRESS)) {
        return;
      }
      Alert.alert('Google sign-in failed', errorMessage(err, 'Please try again.'));
    } finally {
      setIsGoogleSigningIn(false);
    }
  };

  // Dev-only: Expo Go can't run native Google Sign-In, so a dev build keeps the old email form,
  // which only works against a backend started with ALLOW_EMAIL_LOGIN=true (server.ts).
  const handleLogin = async () => {
    if (!name.trim() || !email.trim()) return;
    try {
      await login({ name: name.trim(), email: email.trim().toLowerCase() });
    } catch (err) {
      Alert.alert('Sign-in failed', errorMessage(err, 'Please try again.'));
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <Text style={styles.title}>Odys.ai</Text>
      <Text style={styles.subtitle}>Your Context-Aware Travel Companion</Text>

      {GOOGLE_WEB_CLIENT_ID && (
        <>
          <TouchableOpacity
            style={[styles.googleButton, isGoogleSigningIn && styles.buttonDisabled]}
            onPress={handleGoogleSignIn}
            disabled={isGoogleSigningIn}
          >
            {isGoogleSigningIn ? (
              <ActivityIndicator color="#0f172a" />
            ) : (
              <Text style={styles.googleButtonText}>Continue with Google</Text>
            )}
          </TouchableOpacity>
          {SHOW_EMAIL_LOGIN && <Text style={styles.dividerText}>or (dev builds only)</Text>}
        </>
      )}

      {!GOOGLE_WEB_CLIENT_ID && !SHOW_EMAIL_LOGIN && (
        <Text style={styles.dividerText}>Sign-in isn&apos;t configured in this build.</Text>
      )}

      {SHOW_EMAIL_LOGIN && (<>
      <TextInput
        style={styles.input}
        placeholder="Your name"
        placeholderTextColor="#94a3b8"
        value={name}
        onChangeText={setName}
        autoCapitalize="words"
      />
      <TextInput
        style={styles.input}
        placeholder="Your email"
        placeholderTextColor="#94a3b8"
        value={email}
        onChangeText={setEmail}
        keyboardType="email-address"
        autoCapitalize="none"
      />

      <TouchableOpacity
        style={[styles.button, (!name.trim() || !email.trim()) && styles.buttonDisabled]}
        onPress={handleLogin}
        disabled={!name.trim() || !email.trim()}
      >
        <Text style={styles.buttonText}>Continue</Text>
      </TouchableOpacity>
      </>)}

      <Text style={styles.legalText}>
        Read how we handle your data in our{' '}
        <Text style={styles.legalLink} onPress={() => Linking.openURL(PRIVACY_POLICY_URL).catch(() => {})}>privacy policy</Text>.
      </Text>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
    backgroundColor: '#f8fafc',
  },
  title: {
    fontSize: 46,
    fontWeight: 'bold',
    marginBottom: 10,
    color: '#2563eb',
  },
  subtitle: {
    fontSize: 16,
    color: '#64748b',
    marginBottom: 40,
    textAlign: 'center',
  },
  input: {
    width: '100%',
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderRadius: 12,
    padding: 16,
    fontSize: 16,
    color: '#0f172a',
    marginBottom: 14,
  },
  button: {
    backgroundColor: '#2563eb',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    width: '100%',
    alignItems: 'center',
    marginTop: 10,
    shadowColor: '#2563eb',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 5,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  googleButton: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    width: '100%',
    alignItems: 'center',
  },
  googleButtonText: {
    color: '#0f172a',
    fontSize: 16,
    fontWeight: '600',
  },
  dividerText: {
    color: '#94a3b8',
    fontSize: 14,
    marginVertical: 16,
  },
  buttonText: {
    color: '#fff',
    fontSize: 18,
    fontWeight: '600',
  },
  legalText: {
    marginTop: 20,
    fontSize: 13,
    color: '#64748b',
    textAlign: 'center',
  },
  legalLink: {
    color: '#2563eb',
    fontWeight: '600',
  },
});
