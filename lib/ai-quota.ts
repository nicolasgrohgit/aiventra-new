// Free plan's monthly Claude allowance, shared by the two Claude-backed features: the "Say it"
// box (POST /api/recommendations/interpret, lib/vibe-interpreter.ts) and "Paste a
// confirmation" (POST /api/trips/parse-confirmation, lib/confirmation-interpreter.ts).
//
// Decided 2026-12-20: 1 use a month on the free plan, unlimited on Premium, one allowance
// across both features. Only requests that actually reach Claude count. The keyword/regex
// fallbacks stay free and unlimited, so while ANTHROPIC_API_KEY is unset nothing is ever counted.
//
// Calendar month in UTC, same boundary as the trip cap (lib/trip-quota.ts).
import User from '../models/User';

export const AI_FREE_MONTHLY_LIMIT = 1;

// "YYYY-MM" in UTC: the bucket a use counts against.
export function aiMonthKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

// Uses left this month for a free user, from the stored counter. Pure, for responses/tests.
export function aiUsesRemaining(
  user: { aiMonth?: string | null; aiCount?: number | null },
  now: Date = new Date()
): number {
  const used = user.aiMonth === aiMonthKey(now) ? user.aiCount || 0 : 0;
  return Math.max(0, AI_FREE_MONTHLY_LIMIT - used);
}

/**
 * Atomically takes one use from this month's allowance. True if one was available. Done before
 * calling Claude (not after) so two requests at once can't both slip under the limit; hand it
 * back with releaseAiUse if Claude ends up not being used.
 */
export async function reserveAiUse(userId: string, now: Date = new Date()): Promise<boolean> {
  const month = aiMonthKey(now);
  const sameMonth = await User.updateOne(
    { _id: userId, aiMonth: month, aiCount: { $lt: AI_FREE_MONTHLY_LIMIT } },
    { $inc: { aiCount: 1 } }
  );
  if (sameMonth.modifiedCount === 1) return true;
  // First use this month (or ever): start the month's counter at 1.
  const newMonth = await User.updateOne(
    { _id: userId, aiMonth: { $ne: month } },
    { $set: { aiMonth: month, aiCount: 1 } }
  );
  return newMonth.modifiedCount === 1;
}

// Returns a reserved use when Claude failed or wasn't needed after all.
export async function releaseAiUse(userId: string, now: Date = new Date()): Promise<void> {
  await User.updateOne(
    { _id: userId, aiMonth: aiMonthKey(now), aiCount: { $gt: 0 } },
    { $inc: { aiCount: -1 } }
  );
}
