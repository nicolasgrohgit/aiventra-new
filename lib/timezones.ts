// Known destination cities → IANA timezone, so trip-planning math runs on the
// destination's clock instead of the traveler's device clock. Extend this map as
// lib/recommendations.ts grows to cover more cities.
const CITY_TIMEZONES: Record<string, string> = {
  'paris': 'Europe/Paris',
  'rome': 'Europe/Rome',
  'new york': 'America/New_York',
  'modena': 'Europe/Rome',
  'denver': 'America/Denver',
};

export const DEVICE_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Best-effort city -> IANA timezone lookup, falling back to the device's own
 * timezone when the city isn't recognized (matches today's behavior for unknown cities).
 */
export function guessTimezoneForCity(city: string): string {
  if (!city) return DEVICE_TIMEZONE;
  const normalized = city.toLowerCase().trim();
  const match = Object.keys(CITY_TIMEZONES).find(
    key => normalized.includes(key) || key.includes(normalized)
  );
  return match ? CITY_TIMEZONES[match] : DEVICE_TIMEZONE;
}

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface TimezoneCandidate {
  name: string;
  country: string;
  latitude: number;
  longitude: number;
  timezone?: string;
}

// Squared-degree distance is enough to rank a handful of same-name places by closeness.
const roughDistance = (a: { lat: number; lng: number }, c: TimezoneCandidate) =>
  (a.lat - c.latitude) ** 2 + (a.lng - c.longitude) ** 2;

/**
 * Picks the timezone for a trip destination out of the city geocoder's results (Open-Meteo,
 * lib/geocoding.ts), which carry each place's IANA zone. Several places can share a name
 * ("San Francisco" is in California, Colorado, Texas, Mexico, the Philippines…), so:
 * nearest to the trip's own city coordinates when we have them, else the first result
 * matching both the name and country of a "Name, Country" destination, else the first result
 * with that name, else the first result at all. Null when nothing has a usable zone.
 */
export function pickCityTimezone(
  candidates: TimezoneCandidate[],
  destination: string,
  coords?: { lat: number; lng: number } | null
): string | null {
  const usable = candidates.filter(c => isValidTimeZone(c.timezone));
  if (usable.length === 0) return null;
  if (coords) {
    return [...usable].sort((a, b) => roughDistance(coords, a) - roughDistance(coords, b))[0].timezone!;
  }
  const [rawName, ...rest] = destination.split(',');
  const name = rawName.trim().toLowerCase();
  const country = rest.join(',').trim().toLowerCase();
  const sameName = usable.filter(c => c.name.toLowerCase() === name);
  const sameCountry = country ? sameName.find(c => c.country?.toLowerCase() === country) : undefined;
  return (sameCountry ?? sameName[0] ?? usable[0]).timezone!;
}
