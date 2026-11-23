import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteRevenueCatCustomer, interpretRevenueCatDelete, revenueCatCustomerUrl } from './revenuecat-customer';

test('does nothing without both the secret key and the project id', async () => {
  let called = false;
  const fake = (async () => { called = true; return new Response(null, { status: 204 }); }) as typeof fetch;
  assert.equal(await deleteRevenueCatCustomer('u1', { apiKey: 'sk_x' }, fake), 'not_configured');
  assert.equal(await deleteRevenueCatCustomer('u1', { projectId: 'p1' }, fake), 'not_configured');
  assert.equal(called, false);
});

test('sends an authenticated DELETE for the Odys user id', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(null, { status: 204 }); }) as unknown as typeof fetch;
  assert.equal(await deleteRevenueCatCustomer('665f1c2e9b1d4a0012345678', { apiKey: 'sk_x', projectId: 'proj1' }, fake), 'deleted');
  assert.equal(seen!.url, 'https://api.revenuecat.com/v2/projects/proj1/customers/665f1c2e9b1d4a0012345678');
  assert.equal(seen!.init.method, 'DELETE');
  assert.equal((seen!.init.headers as any).Authorization, 'Bearer sk_x');
});

test('a customer RevenueCat never saw is not a failure', () => {
  assert.equal(interpretRevenueCatDelete(404), 'not_found');
  assert.equal(interpretRevenueCatDelete(401), 'failed');
  assert.equal(interpretRevenueCatDelete(500), 'failed');
  assert.equal(revenueCatCustomerUrl('p/1', 'a b'), 'https://api.revenuecat.com/v2/projects/p%2F1/customers/a%20b');
});
