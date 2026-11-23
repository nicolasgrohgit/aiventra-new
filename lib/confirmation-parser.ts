// "Paste a confirmation" (docs/differentiation-plan.md, D5): booking-confirmation text → a
// prefilled create-trip form. Pure and network-free, so it runs on the phone first (offline);
// only when it can't find a destination and dates does the app ask the server, which re-runs
// this and then tries Claude (lib/confirmation-interpreter.ts) if a key is set.
// Output has the same shape trip discovery hands the create-trip modal (InferredTrip-like), so
// every field is still reviewed and editable before anything is saved.
import { DateTime } from 'luxon';
import { resolveAirportCity } from './iata-airports';

export const CONFIRMATION_MAX_CHARS = 5000;

export interface ParsedConfirmation {
  destination: string;
  destinationCoords?: { lat: number; lng: number };
  startDate: Date;
  endDate: Date;
  endDateIsDefault: boolean;
  hotel?: { label: string };
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

// Words that look like airport codes in confirmations but aren't.
const NOT_AIRPORTS = new Set(['THE', 'AND', 'FOR', 'YOU', 'PNR', 'REF', 'VAT', 'TAX', 'EUR', 'USD', 'GBP', 'CHF', 'NON', 'ONE', 'WAY', 'SEAT', 'BAG']);

export function normalizeConfirmationText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/\r/g, '').trim();
  if (text.length < 10 || text.length > CONFIRMATION_MAX_CHARS) return null;
  return text;
}

interface FoundDate { date: DateTime; index: number }

// Dates written out with a month name ("3 Dec 2026", "December 3, 2026", "Thu 03DEC"), ISO
// ("2026-12-03") and European dotted ("03.12.2026"). Slash dates are skipped on purpose:
// 03/12 is 3 December or 12 March depending on who sent the email.
export function findDates(text: string, now: Date = new Date()): FoundDate[] {
  const found: FoundDate[] = [];
  const ref = DateTime.fromJSDate(now).toUTC().startOf('day');
  const push = (y: number | null, m: number, d: number, index: number) => {
    let dt = DateTime.utc(y === null ? ref.year : y < 100 ? 2000 + y : y, m, d);
    if (!dt.isValid) return;
    // No year given: the next such date from today (confirmations are for upcoming travel).
    if (y === null && dt < ref.minus({ days: 1 })) dt = dt.plus({ years: 1 });
    found.push({ date: dt, index });
  };
  const lower = text.toLowerCase();
  let m: RegExpExecArray | null;

  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
  while ((m = iso.exec(lower))) push(+m[1], +m[2], +m[3], m.index);

  const dotted = /\b(\d{1,2})\.(\d{1,2})\.(20\d{2}|\d{2})\b/g;
  while ((m = dotted.exec(lower))) push(+m[3], +m[2], +m[1], m.index);

  const dayMonth = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*${MONTH_RE}\\.?(?:,?\\s*(20\\d{2}))?\\b`, 'g');
  while ((m = dayMonth.exec(lower))) push(m[3] ? +m[3] : null, MONTHS[m[2]], +m[1], m.index);

  const monthDay = new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(20\\d{2}))?\\b`, 'g');
  while ((m = monthDay.exec(lower))) push(m[3] ? +m[3] : null, MONTHS[m[1]], +m[2], m.index);

  // De-duplicate the same calendar day found by two patterns.
  const seen = new Set<string>();
  return found
    .sort((a, b) => a.index - b.index)
    .filter((f) => {
      const k = `${f.index}:${f.date.toISODate()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

// Airport codes in reading order, kept only when the code is a known airport.
export function findAirports(text: string): { code: string; index: number }[] {
  const out: { code: string; index: number }[] = [];
  const re = /\b([A-Z]{3})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (NOT_AIRPORTS.has(m[1])) continue;
    if (resolveAirportCity(m[1])) out.push({ code: m[1], index: m.index });
  }
  return out;
}

const HOTEL_LINE_RE = /^(?:hotel|property|accommodation|your stay at|stay at|staying at|hotel name)\s*[:\-–]?\s*(.+)$/im;
const HOTEL_NAME_RE = /\b((?:[Hh][oô]tel|[Hh]ostel|Inn|Suites?|Resort)\s+[A-Z][\w'&\- ]{2,40}|[A-Z][\w'&\- ]{2,40}\s+(?:[Hh]otel|[Hh]ostel|Inn|Suites|Resort))\b/;
const CHECK_IN_RE = /check[\s-]?in/i;
const CHECK_OUT_RE = /check[\s-]?out/i;

export function findHotel(text: string): string | null {
  const line = text.match(HOTEL_LINE_RE);
  if (line) return line[1].trim().replace(/[.,;]+$/, '').slice(0, 80);
  const name = text.match(HOTEL_NAME_RE);
  return name ? name[1].trim().slice(0, 80) : null;
}

export function parseConfirmation(text: string, now: Date = new Date()): ParsedConfirmation | null {
  const dates = findDates(text, now);
  const airports = findAirports(text);
  const hotel = findHotel(text);

  // Destination: the first known airport that isn't the first one mentioned (the origin).
  let destination = '';
  let destinationCoords: { lat: number; lng: number } | undefined;
  const origin = airports[0]?.code;
  const dest = airports.find((a) => a.code !== origin);
  const destInfo = dest ? resolveAirportCity(dest.code) : null;
  if (destInfo) {
    destination = destInfo.city;
    destinationCoords = { lat: destInfo.latitude, lng: destInfo.longitude };
  }

  // Dates: check-in/out lines win; otherwise the earliest and latest dates in the text.
  const lineDate = (re: RegExp) => {
    for (const line of text.split('\n')) {
      if (!re.test(line)) continue;
      const d = findDates(line, now)[0];
      if (d) return d.date;
    }
    return null;
  };
  const sorted = [...dates].sort((a, b) => a.date.toMillis() - b.date.toMillis());
  let start = lineDate(CHECK_IN_RE) ?? sorted[0]?.date ?? null;
  let end = lineDate(CHECK_OUT_RE) ?? (sorted.length > 1 ? sorted[sorted.length - 1].date : null);
  if (!start) return null;
  let endDateIsDefault = false;
  if (!end || end < start) {
    end = start.plus({ days: 3 });
    endDateIsDefault = true;
  }
  if (!destination && !hotel) return null;

  return {
    destination,
    ...(destinationCoords ? { destinationCoords } : {}),
    startDate: start.toJSDate(),
    endDate: end.toJSDate(),
    endDateIsDefault,
    ...(hotel ? { hotel: { label: hotel } } : {}),
  };
}

// Good enough to open the form without asking the server for help.
export function isCompleteParse(p: ParsedConfirmation | null): boolean {
  return !!p && p.destination.length > 0;
}
