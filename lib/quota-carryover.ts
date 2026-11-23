// Server-only (node:crypto). Keeps "delete account, sign up again with the same email" from
// resetting the free-tier monthly trip cap (lib/trip-quota.ts). On deletion, this month's
// trip count is kept against a keyed hash of the email — not the email itself, and nothing else
// about the person — until the month ends (TTL in models/QuotaCarryover.ts). A new account with
// that email in the same month starts with that count instead of zero.
//
// Kept out of lib/account-deletion.ts on purpose: that file is also imported by the app
// (hooks/useAuth.tsx), and node:crypto doesn't exist in the React Native bundle.
import crypto from 'node:crypto';

// HMAC, not a plain hash: an email address is guessable, so an unkeyed SHA-256 of one is
// effectively the email. The key is derived from the server secret with a fixed label, so it
// is never the JWT signing key itself. Rotating that secret orphans existing carryover rows,
// which only means a re-signup that month starts at zero — the pre-fix behaviour, not a leak.
export function quotaCarryoverKey(email: string, secret: string): string {
  const normalized = email.trim().toLowerCase();
  const derived = crypto.createHmac('sha256', secret).update('odys:quota-carryover:v1').digest();
  return crypto.createHmac('sha256', derived).update(normalized).digest('hex');
}

// Rows to re-create for a new account. Capped so a corrupt row can't insert thousands of
// documents; nobody on the free tier can legitimately have more than the cap (≤ 100).
export function carryoverRowCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return 0;
  return Math.min(Math.floor(count), 100);
}
