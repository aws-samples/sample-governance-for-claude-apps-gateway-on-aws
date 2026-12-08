// Call routes in-process through the router (same entry the Lambda handler and dev server use).
import { dispatch } from '../../src/router.js';
import type { Req, Res } from '../../src/core/http.js';
import type { FixtureMeta } from './fixtures.js';

export const TEST_CLAIMS = { email: 'test@localhost', 'cognito:groups': ['console-admins'] };

export function get(path: string, query: Record<string, string | string[]> = {}, extra: Partial<Req> = {}): Promise<Res> {
  return dispatch({ method: 'GET', path, query, headers: {}, viewerIp: null, claims: TEST_CLAIMS, ...extra });
}

/** The exact request the recorder issued for a fixture slug (inverse of the recorder's slug mapping). */
export function slugToRequest(slug: string, meta: FixtureMeta): { path: string; query: Record<string, string> } {
  const r = meta.requests[slug];
  if (!r) throw new Error(`No recorded request for slug ${slug}`);
  return r;
}
