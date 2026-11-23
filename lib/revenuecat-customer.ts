// Server-side RevenueCat REST calls (API v2). Today only one: deleting a customer when their Odys
// account is deleted, so the purchase history RevenueCat holds under the Odys user id goes too.
// Inert until both REVENUECAT_API_KEY (a v2 *secret* key, sk_…, with Customer information
// read & write) and REVENUECAT_PROJECT_ID are set on the server — returns 'not_configured'.
//
// This does not cancel a Google Play subscription: Google bills until the user cancels in Play.
// The app says so before deleting (app/(tabs)/profile.tsx).

const RC_API = 'https://api.revenuecat.com/v2';

export type RevenueCatDeleteResult = 'deleted' | 'not_found' | 'not_configured' | 'failed';

export function revenueCatCustomerUrl(projectId: string, appUserId: string): string {
  return `${RC_API}/projects/${encodeURIComponent(projectId)}/customers/${encodeURIComponent(appUserId)}`;
}

export function interpretRevenueCatDelete(status: number): RevenueCatDeleteResult {
  if (status >= 200 && status < 300) return 'deleted';
  // Never bought anything / never opened the Subscription screen: RevenueCat has no record.
  if (status === 404) return 'not_found';
  return 'failed';
}

export async function deleteRevenueCatCustomer(
  appUserId: string,
  env: { apiKey?: string; projectId?: string } = {
    apiKey: process.env.REVENUECAT_API_KEY,
    projectId: process.env.REVENUECAT_PROJECT_ID,
  },
  fetchImpl: typeof fetch = fetch,
): Promise<RevenueCatDeleteResult> {
  if (!env.apiKey || !env.projectId) return 'not_configured';
  const res = await fetchImpl(revenueCatCustomerUrl(env.projectId, appUserId), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${env.apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  return interpretRevenueCatDelete(res.status);
}
