import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIRMATION_MODEL, interpretConfirmationWithClaude, sanitizeClaudeConfirmation } from './confirmation-interpreter';

const NOW = new Date('2026-11-23T10:00:00Z');
const iso = (d: Date) => d.toISOString().slice(0, 10);

test('a clean reply becomes a prefill', () => {
  const p = sanitizeClaudeConfirmation({ destinationCity: 'Porto, Portugal', startDate: '2026-12-03', endDate: '2026-12-06', hotelName: 'Torel Avantgarde' }, NOW)!;
  assert.equal(p.destination, 'Porto, Portugal');
  assert.equal(iso(p.startDate), '2026-12-03');
  assert.equal(iso(p.endDate), '2026-12-06');
  assert.deepEqual(p.hotel, { label: 'Torel Avantgarde' });
});

test('bad or implausible dates are rejected or defaulted', () => {
  assert.equal(sanitizeClaudeConfirmation({ destinationCity: 'Porto', startDate: '03/12/2026', endDate: null, hotelName: null }, NOW), null);
  assert.equal(sanitizeClaudeConfirmation({ destinationCity: 'Porto', startDate: '2019-01-01', endDate: null, hotelName: null }, NOW), null, 'in the past');
  const p = sanitizeClaudeConfirmation({ destinationCity: 'Porto', startDate: '2026-12-03', endDate: '2026-11-01', hotelName: null }, NOW)!;
  assert.equal(iso(p.endDate), '2026-12-06');
  assert.equal(p.endDateIsDefault, true);
  assert.equal(sanitizeClaudeConfirmation({ destinationCity: null, startDate: '2026-12-03', endDate: null, hotelName: null }, NOW), null);
  assert.equal(sanitizeClaudeConfirmation('x', NOW), null);
});

test('the request is schema-constrained and a refusal yields nothing', async () => {
  const calls: any[] = [];
  const client = (reply: any) => ({
    messages: { create: async (params: any) => { calls.push(params); return reply; } },
  }) as any;
  const ok = await interpretConfirmationWithClaude('Booking: Porto 3-6 Dec', client({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify({ destinationCity: 'Porto, Portugal', startDate: '2026-12-03', endDate: '2026-12-06', hotelName: null }) }],
  }), NOW);
  assert.equal(ok?.destination, 'Porto, Portugal');
  assert.equal(calls[0].model, CONFIRMATION_MODEL);
  assert.equal(calls[0].output_config.format.type, 'json_schema');
  assert.match(calls[0].system, /Today is 2026-11-23/);
  assert.equal(await interpretConfirmationWithClaude('x', client({ stop_reason: 'refusal', content: [] }), NOW), null);
  assert.equal(await interpretConfirmationWithClaude('x', client({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'nope' }] }), NOW), null);
});
