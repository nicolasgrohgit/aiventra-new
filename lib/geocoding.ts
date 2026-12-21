// City search/validation via Open-Meteo's geocoding API (free, no API key — same provider
// already used in lib/weather.ts). Used to catch typos in destination/homebase fields
// instead of silently falling through to lib/recommendations.ts's fake "Local {typo}" content.
import { pickCityTimezone } from './timezones';

export interface CityResult {
  name: string;
  country: string;
  admin1?: string; // region/state, when available
  latitude: number;
  longitude: number;
  // Open-Meteo returns this on most real cities/towns for free, already fetched by every
  // caller of this function — previously discarded. Used by lib/place-matching.ts's
  // resolveSearchRadiusKm to size the "near me" search radius by how dense the destination
  // actually is (a fixed radius makes no sense across a 10k-person town and a 10M-person
  // metro). Absent for the rare geocoding result with no population data.
  population?: number;
  // IANA zone, e.g. "America/Los_Angeles". Used as the trip's timezone (lib/timezones.ts's
  // pickCityTimezone), so trip planning runs on the destination's clock for any city.
  timezone?: string;
}

// One entry of Open-Meteo's geocoding `results` — only the fields read below.
interface OpenMeteoCity {
  name: string;
  country: string;
  admin1?: string;
  latitude: number;
  longitude: number;
  population?: unknown;
  timezone?: unknown;
}

export async function searchCities(query: string): Promise<CityResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const url =
    `https://geocoding-api.open-meteo.com/v1/search` +
    `?name=${encodeURIComponent(trimmed)}&count=5&language=en&format=json`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Geocoding API error: ${res.status}`);
  const data = await res.json();

  return ((data.results || []) as OpenMeteoCity[]).map((r) => ({
    name: r.name,
    country: r.country,
    admin1: r.admin1,
    latitude: r.latitude,
    longitude: r.longitude,
    population: typeof r.population === 'number' ? r.population : undefined,
    timezone: typeof r.timezone === 'string' ? r.timezone : undefined,
  }));
}

/**
 * The destination's IANA timezone, looked up from its name (a "Name, Country" string as the
 * trip form stores it). Null if the lookup fails or finds nothing; callers fall back to
 * guessTimezoneForCity.
 */
export async function lookupCityTimezone(
  destination: string,
  coords?: { lat: number; lng: number } | null,
  timeoutMs = 4000
): Promise<string | null> {
  const lookup = async () => {
    let results = await searchCities(destination);
    if (results.length === 0 && destination.includes(',')) {
      results = await searchCities(destination.split(',')[0]);
    }
    return pickCityTimezone(results, destination, coords);
  };
  // Saving a trip waits on this; a slow network must not hold the form up.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([lookup(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
