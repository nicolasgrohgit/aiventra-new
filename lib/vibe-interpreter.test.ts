import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_TAGS, interpretVibe, interpretWithKeywords, normalizeVibeText, sanitizeInterpretation, vibeDayKey, VIBE_MODEL,
} from './vibe-interpreter';

test('keywords: food requests', () => {
  const r = interpretWithKeywords('cheap sushi near the hotel');
  assert.deepEqual(r.tags, ['Japanese', 'Street Food', 'Fast Food']);
  assert.equal(r.category, 'Restaurant');
  assert.equal(r.maxDistanceKm, 1.5);
});

test('keywords: activities and exact tag names', () => {
  const r = interpretWithKeywords('a sunset walk then maybe a museum');
  assert.ok(r.tags.includes('Viewpoints') && r.tags.includes('Walking Tours') && r.tags.includes('Museums'));
  assert.equal(r.category, 'Activity');
  assert.equal(r.maxDistanceKm, null);
  assert.deepEqual(interpretWithKeywords('Galleries').tags, ['Galleries']);
});

test('keywords: an eating word wins the category even with activity tags', () => {
  assert.equal(interpretWithKeywords('dinner with a view').category, 'Restaurant');
  assert.deepEqual(interpretWithKeywords('something nice').tags, []);
  assert.equal(interpretWithKeywords('something nice').category, null);
});

test('input is trimmed, collapsed and capped at 200 characters', () => {
  assert.equal(normalizeVibeText('  ramen   tonight '), 'ramen tonight');
  assert.equal(normalizeVibeText(''), null);
  assert.equal(normalizeVibeText('x'.repeat(201)), null);
  assert.equal(normalizeVibeText({ $gt: '' }), null);
});

test('model output is filtered to the taxonomy', () => {
  assert.deepEqual(sanitizeInterpretation({ tags: ['Japanese', 'Sushi Bar Kanpai', 'Japanese', 3], category: 'Bar', maxDistanceKm: 999 }), {
    tags: ['Japanese'], category: null, maxDistanceKm: 25,
  });
  assert.equal(sanitizeInterpretation('nope'), null);
});

const fakeClient = (reply: { text?: string; stop_reason?: string; throws?: boolean }) => {
  const calls: any[] = [];
  return {
    calls,
    client: {
      messages: {
        create: async (params: any, options: any) => {
          calls.push({ params, options });
          if (reply.throws) throw new Error('network');
          return { stop_reason: reply.stop_reason ?? 'end_turn', content: reply.text === undefined ? [] : [{ type: 'text', text: reply.text }] };
        },
      },
    } as any,
  };
};

test('Claude is asked for schema-constrained tags from the taxonomy only', async () => {
  const { client, calls } = fakeClient({ text: JSON.stringify({ tags: ['Seafood'], category: 'Restaurant', maxDistanceKm: null }) });
  const r = await interpretVibe('somewhere for oysters and white wine', { client });
  assert.deepEqual(r, { tags: ['Seafood'], category: 'Restaurant', maxDistanceKm: null, source: 'claude' });
  const { params, options } = calls[0];
  assert.equal(params.model, VIBE_MODEL);
  assert.equal(params.output_config.format.type, 'json_schema');
  assert.deepEqual(params.output_config.format.schema.properties.tags.items.enum, ALL_TAGS);
  assert.equal(options.timeout, 8000);
});

test('falls back to keywords on refusal, bad JSON, empty tags or an error', async () => {
  for (const reply of [{ stop_reason: 'refusal', text: '{}' }, { text: 'not json' }, { text: '{"tags":[],"category":null,"maxDistanceKm":null}' }, { throws: true }]) {
    let reported = false;
    const r = await interpretVibe('cheap tacos', { client: fakeClient(reply).client, onClaudeError: () => { reported = true; } });
    assert.equal(r.source, 'keywords');
    assert.deepEqual(r.tags, ['Mexican', 'Street Food', 'Fast Food']);
    assert.equal(reported, !!(reply as any).throws);
  }
  assert.equal((await interpretVibe('tacos', { client: null })).source, 'keywords');
});

test('day key is the UTC date', () => {
  assert.equal(vibeDayKey(new Date('2026-12-01T23:30:00Z')), '2026-12-01');
});
