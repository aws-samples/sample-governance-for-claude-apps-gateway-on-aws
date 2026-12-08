// Lambda entry (API Gateway HTTP API v2 payload). The Cognito JWT authorizer checks the token upstream; here we
// work out the caller's console role from live Cognito group membership (see core/access.ts), and the router
// refuses anyone without a role and any write from a viewer.
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { gzipSync } from 'node:zlib';
import { dispatch } from './router.js';
import { resolveAccess, type Access } from './core/access.js';
import { enableManagedEdits, parseQuery } from './core/http.js';
import { refreshDirectory } from './core/directory.js';
// Managed editing (drafts in the config bucket, publish as a new S3 version) only together with the console's build
// project, so the deployed console never saves a config nothing can check and build.
if (process.env.CONSOLE_EDIT_MODE === 'managed' && process.env.CONSOLE_BUILD_PROJECT) enableManagedEdits();
const json = (statusCode: number, body: unknown): APIGatewayProxyResultV2 => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });
/** The stack's EventBridge schedule (not an HTTP request: those come through API Gateway with a requestContext). */
const isSchedule = (e: unknown): boolean => { const x = e as { source?: string; 'detail-type'?: string; requestContext?: unknown }; return !x.requestContext && x.source === 'aws.events' && x['detail-type'] === 'Scheduled Event'; };
export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  // Every few minutes: rebuild the shared directory copy when it's getting old, so pages never wait for it.
  if (isSchedule(event)) {
    const t0 = Date.now();
    try { const r = await refreshDirectory(); console.log(JSON.stringify({ evt: 'console.directory.refresh', ...r, ms: Date.now() - t0 })); return { statusCode: 200, body: JSON.stringify(r) }; }
    catch (e) { console.error(JSON.stringify({ evt: 'console.directory.refresh_failed', error: (e as Error).name, message: (e as Error).message })); return { statusCode: 500, body: '{}' }; }
  }
  const claims = (event.requestContext.authorizer?.jwt?.claims ?? {}) as Record<string, unknown>;
  let access: Access;
  try { access = await resolveAccess(claims, { live: true }); }
  catch (e) {
    console.error(JSON.stringify({ evt: 'console.access.lookup_failed', error: (e as Error).name, message: (e as Error).message }));
    return json(503, { error: 'access_check_failed', message: "Couldn't check your Admin Center access. Try again in a moment." });
  }
  const path = event.rawPath.replace(/^\/api/, '');
  const query = parseQuery(event.rawQueryString, event.queryStringParameters);
  // Only the writes the stack routes reach the Lambda with a body (people, groups, caps, and with managed editing:
  // drafts, publish, import, builds). Drafts carry whole policy lists, so allow up to 1 MB like the dev server.
  let body: unknown;
  if (event.requestContext.http.method !== 'GET' && event.body) {
    const text = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    if (text.length > 1_000_000) return json(413, { error: 'body_too_large' });
    try { body = JSON.parse(text); } catch { return json(400, { error: 'bad_request', message: 'Send JSON.' }); }
  }
  const out = await dispatch({
    method: event.requestContext.http.method, path, query, body,
    headers: event.headers as Record<string, string | undefined>,
    viewerIp: event.requestContext.http.sourceIp ?? null, claims, access,
  });
  return encode(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(out.headers ?? {}) }, JSON.stringify(out.body), event.headers?.['accept-encoding']);
}

/** Responses this size or more go gzip-compressed when the caller accepts it (browsers always do). */
export const GZIP_MIN_BYTES = 32 * 1024;
/** What Lambda can return from a synchronous invoke is 6 MB including the envelope; stop a little short. */
export const MAX_RESPONSE_BYTES = 6 * 1024 * 1024 - 64 * 1024;
/**
 * The response, gzip-compressed (base64, as API Gateway expects binary) when it's large and the caller accepts gzip.
 * At 5,000 people People's list is 3.6 MB of JSON and 0.83 MB compressed: the 6 MB Lambda limit moves from ~8,700
 * people to ~38,000 (scale test 2026-11-05). CloudFront forwards Accept-Encoding to the API (CachingDisabled + all
 * viewer headers) and passes Content-Encoding back. Still too large: a clear error instead of Lambda's bare 502.
 */
export function encode(statusCode: number, headers: Record<string, string>, text: string, acceptEncoding?: string): APIGatewayProxyResultV2 {
  const bytes = Buffer.byteLength(text);
  if (bytes >= GZIP_MIN_BYTES && /\bgzip\b/i.test(acceptEncoding ?? '')) {
    const body = gzipSync(text, { level: 6 }).toString('base64');
    if (body.length <= MAX_RESPONSE_BYTES) return { statusCode, headers: { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' }, body, isBase64Encoded: true };
  } else if (bytes <= MAX_RESPONSE_BYTES) return { statusCode, headers, body: text };
  const mb = (bytes / 1048576).toFixed(1);
  console.error(JSON.stringify({ evt: 'console.response_too_large', bytes }));
  return json(502, { error: 'response_too_large', message: `This answer is ${mb} MB, too large for the Admin Center's API to send in one response. Narrow it with a filter or a shorter range.` });
}
