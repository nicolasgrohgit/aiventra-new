// Mutual free windows (docs/differentiation-plan.md, D3) — pure (lib/window-overlap.test.ts).
// The app uploads only *when* it is free on a trip, never what fills the rest of the day:
// `[{ start, end }]` per trip, coarsened to 15 minutes so exact meeting edges don't leak.
// The server intersects two people's windows to answer "both free Thu 19:00–21:00".

export interface TimeWindow {
  start: Date;
  end: Date;
}

export const WINDOW_GRANULARITY_MINUTES = 15;
export const MUTUAL_MIN_MINUTES = 60;
export const MUTUAL_PUSH_MIN_MINUTES = 90;
export const MAX_WINDOWS_PER_TRIP = 300;

const STEP_MS = WINDOW_GRANULARITY_MINUTES * 60_000;

export function minutesOf(w: TimeWindow): number {
  return Math.round((w.end.getTime() - w.start.getTime()) / 60_000);
}

// Rounded inward (start up, end down) so a coarsened window never claims time that wasn't free,
// then sorted and merged.
export function coarsenWindows(windows: TimeWindow[]): TimeWindow[] {
  const rounded = windows
    .map((w) => ({
      start: new Date(Math.ceil(w.start.getTime() / STEP_MS) * STEP_MS),
      end: new Date(Math.floor(w.end.getTime() / STEP_MS) * STEP_MS),
    }))
    .filter((w) => w.end.getTime() > w.start.getTime())
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: TimeWindow[] = [];
  for (const w of rounded) {
    const last = merged[merged.length - 1];
    if (last && w.start.getTime() <= last.end.getTime()) {
      if (w.end.getTime() > last.end.getTime()) last.end = w.end;
    } else {
      merged.push({ ...w });
    }
  }
  return merged;
}

// Validates PUT /api/trips/:id/free-windows. Anything malformed → null (400). Windows are kept
// only if they fall around the trip (a day either side, for timezone slack).
export function parseFreeWindowsPayload(raw: unknown, tripStart: Date, tripEnd: Date): TimeWindow[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_WINDOWS_PER_TRIP) return null;
  const lo = tripStart.getTime() - 86_400_000;
  const hi = tripEnd.getTime() + 2 * 86_400_000;
  const parsed: TimeWindow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const { start, end } = item as Record<string, unknown>;
    if (typeof start !== 'string' || typeof end !== 'string') return null;
    const s = new Date(start);
    const e = new Date(end);
    if (isNaN(s.getTime()) || isNaN(e.getTime()) || e.getTime() <= s.getTime()) return null;
    if (e.getTime() < lo || s.getTime() > hi) continue;
    parsed.push({ start: s, end: e });
  }
  return coarsenWindows(parsed);
}

export function intersectWindows(a: TimeWindow[], b: TimeWindow[], minMinutes = MUTUAL_MIN_MINUTES): TimeWindow[] {
  const out: TimeWindow[] = [];
  const A = coarsenWindows(a);
  const B = coarsenWindows(b);
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    const start = Math.max(A[i].start.getTime(), B[j].start.getTime());
    const end = Math.min(A[i].end.getTime(), B[j].end.getTime());
    if (end - start >= minMinutes * 60_000) out.push({ start: new Date(start), end: new Date(end) });
    if (A[i].end.getTime() < B[j].end.getTime()) i++;
    else j++;
  }
  return out;
}

// Mutual windows are shown only between people who both opted in to share free time with
// each other (User.freeTimeSharedCircles): seeing someone's free time means showing yours.
export function freeTimeVisibleBetween(
  viewerSharedCircles: string[] | undefined,
  circlesViewerPutOtherIn: Set<string> | undefined,
  otherSharedCircles: string[] | undefined,
  circlesOtherPutViewerIn: Set<string> | undefined,
): boolean {
  const shares = (circles: string[] | undefined, inCircles: Set<string> | undefined) =>
    !!circles?.length && !!inCircles?.size && circles.some((c) => inCircles.has(c));
  return shares(viewerSharedCircles, circlesViewerPutOtherIn) && shares(otherSharedCircles, circlesOtherPutViewerIn);
}

export function windowKey(otherUserId: string, w: TimeWindow): string {
  return `${otherUserId}:${w.start.toISOString()}`;
}

export function serializeWindows(windows: TimeWindow[]): { start: string; end: string }[] {
  return windows.map((w) => ({ start: w.start.toISOString(), end: w.end.toISOString() }));
}
