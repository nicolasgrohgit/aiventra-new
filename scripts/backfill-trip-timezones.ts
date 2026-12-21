/**
 * One-time backfill: sets every trip's `timezone` to its destination's real IANA zone.
 *
 * Until 0.0.46 the app only knew 5 cities (lib/timezones.ts's CITY_TIMEZONES) and saved the
 * phone's own zone for every other destination, so e.g. a San Francisco trip created in Paris
 * planned its free slots and meal windows on Paris time. New trips now take the zone from the
 * city geocoder; this fixes the ones saved before.
 *
 * Looks each destination up with lib/geocoding.ts's lookupCityTimezone (Open-Meteo, free, no
 * key), using the trip's own 'city' base location to pick between same-name places. Leaves a
 * trip alone when the lookup finds nothing.
 *
 * Dry run by default (prints what would change). With --apply it first writes a full EJSON
 * backup of the trips collection to ~/odysai-backups/, then updates only `timezone`.
 *   npx tsx scripts/backfill-trip-timezones.ts           # dry run
 *   npx tsx scripts/backfill-trip-timezones.ts --apply   # backup, then write
 * Restore: mongoimport --uri "$MONGODB_URI" --collection trips --mode upsert --jsonArray <file>
 */
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { EJSON } from 'bson';
import { lookupCityTimezone } from '../lib/geocoding';

dotenv.config({ quiet: true });

const APPLY = process.argv.includes('--apply');

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!);
  const trips = mongoose.connection.db!.collection('trips');
  const all = await trips.find({}).toArray();

  if (APPLY) {
    const dir = path.join(os.homedir(), 'odysai-backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `trips-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, EJSON.stringify(all, { relaxed: false }), { mode: 0o600 });
    const reread = EJSON.parse(fs.readFileSync(file, 'utf8')) as unknown[];
    if (reread.length !== all.length) throw new Error(`Backup check failed: ${reread.length} != ${all.length}`);
    console.log(`Backup: ${all.length} trips -> ${file}`);
  }

  const cache = new Map<string, string | null>();
  let changed = 0, unchanged = 0, notFound = 0;
  for (const trip of all) {
    const destination = String(trip.destination || '').trim();
    if (!destination) { notFound++; continue; }
    const city = (trip.baseLocations || []).find((b: { source?: string; lat?: number; lng?: number }) => b.source === 'city');
    const coords = city && typeof city.lat === 'number' ? { lat: city.lat, lng: city.lng } : null;
    const key = `${destination}|${coords ? `${coords.lat.toFixed(2)},${coords.lng.toFixed(2)}` : ''}`;
    if (!cache.has(key)) {
      cache.set(key, await lookupCityTimezone(destination, coords, 8000));
      await new Promise(r => setTimeout(r, 300)); // be gentle with the free API
    }
    const zone = cache.get(key);
    if (!zone) { notFound++; console.log(`  ?  ${destination}: no match, left as ${trip.timezone ?? '(none)'}`); continue; }
    if (zone === trip.timezone) { unchanged++; continue; }
    changed++;
    console.log(`  ${APPLY ? '✓' : '→'}  ${destination}: ${trip.timezone ?? '(none)'} -> ${zone}`);
    if (APPLY) await trips.updateOne({ _id: trip._id }, { $set: { timezone: zone } });
  }
  console.log(`${APPLY ? 'Updated' : 'Would update'} ${changed}, already right ${unchanged}, not found ${notFound} (of ${all.length}).`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
