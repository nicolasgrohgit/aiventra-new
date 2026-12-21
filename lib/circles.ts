// Circles: the three built-in ones everyone has, plus up to MAX_CUSTOM_CIRCLES of the user's
// own (Premium). A circle is just a name — Contact.circle_tags, Trip.sharedWithCircles and the
// user's homebaseSharedCircles/freeTimeSharedCircles all store names — so renaming or deleting
// a custom circle rewrites those lists (server.ts, renameCircleEverywhere).
//
// When Premium lapses the custom circles are kept but hidden, and they stop sharing anything:
// withoutInactiveCircles drops them from a user's sharing lists wherever visibility is decided.
// Re-subscribing brings them back as they were.
import { isPremiumEntitled, type SubscriptionState } from './subscription';

export const DEFAULT_CIRCLES = ['Family and Friends', 'Relatives', 'Work'];
export const MAX_CUSTOM_CIRCLES = 5;
export const MAX_CIRCLE_NAME_LENGTH = 30;

export interface CircleOwner {
  customCircles?: string[] | null;
  subscription?: SubscriptionState | null;
}

const sameName = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

/** Trims and collapses inner whitespace; null when there's nothing left or it isn't a string. */
export function normalizeCircleName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  return name ? name : null;
}

/**
 * Why `name` can't become a new custom circle (or the new name of `renaming`), or null if it
 * can. Names are compared case-insensitively against the built-in and the user's own circles.
 */
export function circleNameError(name: string | null, existingCustom: string[], renaming?: string): string | null {
  if (!name) return 'Give the circle a name.';
  if (name.length > MAX_CIRCLE_NAME_LENGTH) return `Keep the name under ${MAX_CIRCLE_NAME_LENGTH + 1} characters.`;
  if (name.toLowerCase() === 'all') return '"All" is already used for the full list.';
  if (DEFAULT_CIRCLES.some((c) => sameName(c, name))) return 'That name is already a built-in circle.';
  const others = existingCustom.filter((c) => !renaming || !sameName(c, renaming));
  if (others.some((c) => sameName(c, name))) return 'You already have a circle with that name.';
  if (!renaming && existingCustom.length >= MAX_CUSTOM_CIRCLES) return `You can have up to ${MAX_CUSTOM_CIRCLES} circles of your own.`;
  return null;
}

export function isCustomCircle(owner: CircleOwner | null | undefined, name: string): boolean {
  return !!owner?.customCircles?.includes(name);
}

/** Circles the user can see and pick right now: built-in ones, plus their own while Premium. */
export function visibleCircles(owner: CircleOwner | null | undefined, now: Date = new Date()): string[] {
  const custom = owner?.customCircles ?? [];
  return isPremiumEntitled(owner, now) ? [...DEFAULT_CIRCLES, ...custom] : [...DEFAULT_CIRCLES];
}

/** The user's custom circles that are switched off because Premium has lapsed. */
export function inactiveCircles(owner: CircleOwner | null | undefined, now: Date = new Date()): Set<string> {
  return isPremiumEntitled(owner, now) ? new Set() : new Set(owner?.customCircles ?? []);
}

/** `tags` minus the owner's lapsed custom circles. Any other tag passes through unchanged. */
export function withoutInactiveCircles(tags: string[] | null | undefined, owner: CircleOwner | null | undefined, now: Date = new Date()): string[] {
  const inactive = inactiveCircles(owner, now);
  return (tags ?? []).filter((t) => !inactive.has(t));
}

/** Replaces `from` with `to` in a list of circle names, or removes it when `to` is null. */
export function renameInList(list: string[] | null | undefined, from: string, to: string | null): string[] {
  const out: string[] = [];
  for (const t of list ?? []) {
    const next = t === from ? to : t;
    if (next !== null && !out.includes(next)) out.push(next);
  }
  return out;
}
