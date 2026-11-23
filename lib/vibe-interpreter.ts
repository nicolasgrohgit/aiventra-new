// "Say it" box (docs/differentiation-plan.md, D4): free text like "cheap sushi near the hotel"
// → the tags/category/radius POST /api/recommendations already understands. Server-only.
//
// Two interpreters behind interpretVibe():
// - a keyword matcher over the app's own taxonomy (constants/preferences.ts) — always available,
//   no network, unit-tested (lib/vibe-interpreter.test.ts);
// - Claude, when ANTHROPIC_API_KEY is set, constrained by a JSON schema whose tag list is that
//   same taxonomy, so it can only ever return tags the scoring engine knows. It never names a
//   venue: places always come from the Place collection.
// Any Claude failure (no key, timeout, refusal, bad output) falls back to the keyword result.
// The text itself is never stored or logged.
import Anthropic from '@anthropic-ai/sdk';
import { ACTIVITY_GENRES_CATEGORIZED, EVENT_GENRES_CATEGORIZED, FOOD_GENRES_CATEGORIZED } from '../constants/preferences';

export const VIBE_MAX_CHARS = 200;
export const VIBE_FREE_DAILY_LIMIT = 10;
export const VIBE_MODEL = 'claude-haiku-5-5';

export type VibeCategory = 'Restaurant' | 'Activity';

export interface VibeInterpretation {
  tags: string[];
  category: VibeCategory | null;
  maxDistanceKm: number | null;
  source: 'keywords' | 'claude';
}

const flat = (groups: { activities: string[] }[]) => groups.flatMap((g) => g.activities);
export const FOOD_TAGS = flat(FOOD_GENRES_CATEGORIZED);
export const ACTIVITY_TAGS = flat(ACTIVITY_GENRES_CATEGORIZED);
export const EVENT_TAGS = flat(EVENT_GENRES_CATEGORIZED);
export const ALL_TAGS = Array.from(new Set([...FOOD_TAGS, ...ACTIVITY_TAGS, ...EVENT_TAGS]));

// Words people actually type → taxonomy tags. Exact tag names ("Museums") match on their own.
const SYNONYMS: [RegExp, string[]][] = [
  [/\b(sushi|ramen|izakaya|japanese)\b/, ['Japanese']],
  [/\b(pizza|pasta|trattoria|italian)\b/, ['Italian']],
  [/\b(french|bistro|brasserie)\b/, ['French']],
  [/\b(tapas|greek|mezze|mediterranean)\b/, ['Mediterranean']],
  [/\b(dim sum|dumplings?|chinese)\b/, ['Chinese']],
  [/\b(thai|pad thai)\b/, ['Thai']],
  [/\b(tacos?|burritos?|mexican)\b/, ['Mexican']],
  [/\b(burgers?|bbq|barbecue|diner)\b/, ['American']],
  [/\b(brazilian|churrasco)\b/, ['Brazilian']],
  [/\b(fancy|fine dining|tasting menu|michelin|romantic|special occasion)\b/, ['Fine Dining']],
  [/\b(cheap|quick|grab|on the go|budget)\b/, ['Street Food', 'Fast Food']],
  [/\b(street food|food trucks?|stalls?)\b/, ['Street Food']],
  [/\b(fish|oysters?|seafood|shellfish)\b/, ['Seafood']],
  [/\b(steak|steakhouse|grill)\b/, ['Steakhouses']],
  [/\b(coffee|caf[eé]s?|brunch|breakfast|pastry|bakery)\b/, ['Cafes']],
  [/\b(museums?|history)\b/, ['Museums']],
  [/\b(monuments?|landmarks?|cathedral|castle|sights?)\b/, ['Monuments']],
  [/\b(views?|sunset|rooftop|skyline|lookout)\b/, ['Viewpoints']],
  [/\b(walk|walking|stroll|wander)\b/, ['Walking Tours', 'Parks']],
  [/\b(boat|cruise|river|harbou?r)\b/, ['Boat Cruises']],
  [/\b(hike|hiking|trail)\b/, ['Hiking']],
  [/\b(bike|cycling|cycle)\b/, ['Cycling']],
  [/\b(swim|surf|kayak|paddle|beach)\b/, ['Water Sports']],
  [/\b(art|gallery|galleries|exhibition)\b/, ['Galleries']],
  [/\b(workshop|class|cooking class)\b/, ['Workshops']],
  [/\b(markets?|flea|bazaar)\b/, ['Local Markets']],
  [/\b(spa|massage|sauna|relax|unwind|chill)\b/, ['Spas']],
  [/\b(parks?|garden|green|outdoors?|fresh air)\b/, ['Parks']],
  [/\b(theat(?:er|re)|play|musical)\b/, ['Theater']],
  [/\bballet\b/, ['Ballet']],
  [/\bopera\b/, ['Opera']],
  [/\b(concerts?|gig|live music|jazz|band)\b/, ['Concerts']],
  [/\b(festival)\b/, ['Festivals']],
  [/\b(dj|club|clubbing|dance|dancing|techno)\b/, ['DJ Sets']],
  [/\b(comedy|stand-?up|laugh)\b/, ['Comedy Shows']],
  [/\b(movie|film|cinema)\b/, ['Cinema']],
  [/\b(football|soccer|match)\b/, ['Football']],
  [/\bbasketball\b/, ['Basketball']],
  [/\btennis\b/, ['Tennis']],
];

const EAT_WORDS = /\b(eat|eating|food|dinner|lunch|breakfast|brunch|restaurant|hungry|bite|meal|drinks?|wine|cocktails?)\b/;
const NEAR_WORDS = /\b(near|nearby|close|around (?:here|the hotel)|walking distance|short walk|next to|by the hotel)\b/;

export function normalizeVibeText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text.length === 0 || text.length > VIBE_MAX_CHARS) return null;
  return text;
}

export function categoryFor(tags: string[], text: string): VibeCategory | null {
  const food = tags.some((t) => FOOD_TAGS.includes(t));
  const other = tags.some((t) => !FOOD_TAGS.includes(t));
  if (EAT_WORDS.test(text) || (food && !other)) return 'Restaurant';
  if (other) return 'Activity';
  return null;
}

export function interpretWithKeywords(text: string): VibeInterpretation {
  const lower = text.toLowerCase();
  const tags: string[] = [];
  const add = (t: string) => { if (!tags.includes(t)) tags.push(t); };
  for (const tag of ALL_TAGS) {
    if (lower.includes(tag.toLowerCase())) add(tag);
  }
  for (const [re, mapped] of SYNONYMS) {
    if (re.test(lower)) mapped.forEach(add);
  }
  return {
    tags,
    category: categoryFor(tags, lower),
    maxDistanceKm: NEAR_WORDS.test(lower) ? 1.5 : null,
    source: 'keywords',
  };
}

// Keeps only what the scoring engine understands, whatever the model sent.
export function sanitizeInterpretation(raw: unknown): Omit<VibeInterpretation, 'source'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const tags = Array.isArray(r.tags) ? Array.from(new Set(r.tags.filter((t): t is string => typeof t === 'string' && ALL_TAGS.includes(t)))).slice(0, 6) : [];
  const category = r.category === 'Restaurant' || r.category === 'Activity' ? r.category : null;
  const km = typeof r.maxDistanceKm === 'number' && Number.isFinite(r.maxDistanceKm) ? Math.min(Math.max(r.maxDistanceKm, 0.3), 25) : null;
  return { tags, category, maxDistanceKm: km };
}

export const VIBE_SCHEMA = {
  type: 'object',
  properties: {
    tags: { type: 'array', items: { type: 'string', enum: ALL_TAGS } },
    category: { anyOf: [{ type: 'string', enum: ['Restaurant', 'Activity'] }, { type: 'null' }] },
    maxDistanceKm: { anyOf: [{ type: 'number' }, { type: 'null' }] },
  },
  required: ['tags', 'category', 'maxDistanceKm'],
  additionalProperties: false,
} as const;

const SYSTEM_PROMPT = `You turn a traveler's short request into search filters for a city-recommendation app.
Pick the tags from the allowed list that best match what they asked for (usually 1-3; none if nothing fits).
category is "Restaurant" when they want to eat or drink, "Activity" for anything else, null if unclear.
maxDistanceKm is only set when they ask for something close ("near the hotel", "walking distance" ≈ 1.5); otherwise null.
Return only the filters. Never suggest or name a specific venue.`;

type MessagesClient = Pick<Anthropic, 'messages'>;

export async function interpretWithClaude(text: string, client: MessagesClient): Promise<VibeInterpretation | null> {
  const response = await client.messages.create(
    {
      model: VIBE_MODEL,
      max_tokens: 2048,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: VIBE_SCHEMA as any } },
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: text }],
    },
    { timeout: 8_000, maxRetries: 1 },
  );
  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') return null;
  const block = response.content.find((b) => b.type === 'text');
  if (!block || block.type !== 'text') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.text);
  } catch {
    return null;
  }
  const clean = sanitizeInterpretation(parsed);
  return clean ? { ...clean, source: 'claude' } : null;
}

let sharedClient: Anthropic | null = null;
function defaultClient(): Anthropic | null {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!sharedClient) sharedClient = new Anthropic();
  return sharedClient;
}

export async function interpretVibe(
  text: string,
  opts: { client?: MessagesClient | null; onClaudeError?: (err: unknown) => void } = {},
): Promise<VibeInterpretation> {
  const keywords = interpretWithKeywords(text);
  const client = opts.client === undefined ? defaultClient() : opts.client;
  if (!client) return keywords;
  try {
    const claude = await interpretWithClaude(text, client);
    if (claude && claude.tags.length > 0) {
      return { ...claude, category: claude.category ?? keywords.category, maxDistanceKm: claude.maxDistanceKm ?? keywords.maxDistanceKm };
    }
  } catch (err) {
    opts.onClaudeError?.(err);
  }
  return keywords;
}

// "YYYY-MM-DD" in UTC — the bucket the free plan's daily limit counts against.
export function vibeDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}
