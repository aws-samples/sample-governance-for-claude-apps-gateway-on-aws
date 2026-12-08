// L1: the Lambda entry resolves the caller's console role from LIVE Cognito group membership (not the token's
// groups claim), refuses anyone without a role, refuses viewer writes, and fails closed when Cognito can't answer.
import { afterEach, describe, it, expect } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { gunzipSync } from 'node:zlib';
import { encode, GZIP_MIN_BYTES, handler, MAX_RESPONSE_BYTES } from '../../src/handler.js';
import { installHarness } from '../harness/setup.js';
import { parseQuery } from '../../src/core/http.js';
import { loadResponse } from '../harness/fixtures.js';

const ADMIN = 'admin@example.com';
function event(opts: { tokenGroups?: unknown; rawPath?: string; method?: string; email?: string; username?: string; body?: unknown } = {}): APIGatewayProxyEventV2WithJWTAuthorizer {
  const { tokenGroups = [], rawPath = '/api/logs/events', method = 'GET', email = ADMIN, username = 'u-1', body } = opts;
  return {
    version: '2.0', routeKey: `${method} /api/{proxy+}`, rawPath, rawQueryString: '', headers: {}, isBase64Encoded: false,
    body: body === undefined ? undefined : JSON.stringify(body),
    requestContext: {
      accountId: '123456789012', apiId: 'api', domainName: 'x', domainPrefix: 'x', requestId: 'r', routeKey: `${method} /api/{proxy+}`, stage: '$default', time: '', timeEpoch: 0,
      http: { method, path: rawPath, protocol: 'HTTP/1.1', sourceIp: '192.0.2.4', userAgent: 'vitest' },
      authorizer: { principalId: 'p', integrationLatency: 0, jwt: { claims: { 'cognito:groups': tokenGroups as string, email, 'cognito:username': username }, scopes: [] } },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}
const asResult = (r: unknown) => r as APIGatewayProxyStructuredResultV2;
const body = (r: APIGatewayProxyStructuredResultV2) => JSON.parse(r.body!) as Record<string, unknown>;
/** Live membership by Cognito username. */
const live = (groups: Record<string, string[]>) => installHarness({
  settings: { consoleAdminEmail: ADMIN },
  awsOverrides: { 'cognito.AdminListGroupsForUserCommand': (input) => ({ Groups: (groups[(input as { Username: string }).Username] ?? []).map((GroupName) => ({ GroupName })) }) },
});

afterEach(() => { delete process.env.CONSOLE_ONBOARDING; });

describe('handler', () => {
  it('serves the configured admin, read from live Cognito membership', async () => {
    live({ 'u-1': ['console-admins'] });
    const r = asResult(await handler(event()));
    expect(r.statusCode).toBe(200);
    expect(r.headers).toMatchObject({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    expect(JSON.parse(r.body!)).toEqual(loadResponse('logs_events'));
  });
  it('ignores the groups in the token: a stale "[console-admins]" claim with no live membership is refused', async () => {
    live({});
    const r = asResult(await handler(event({ tokenGroups: '[console-admins]' })));
    expect(r.statusCode).toBe(403);
    expect(body(r)).toMatchObject({ error: 'forbidden' });
  });
  it('lets a viewer read but not write', async () => {
    process.env.CONSOLE_ONBOARDING = 'on';
    live({ 'u-2': ['console-viewers'] });
    expect(asResult(await handler(event({ username: 'u-2', email: 'v@example.com' }))).statusCode).toBe(200);
    const w = asResult(await handler(event({ username: 'u-2', email: 'v@example.com', method: 'POST', rawPath: '/api/people/invite', body: { emails: ['x@example.com'] } })));
    expect(w.statusCode).toBe(403);
    expect(body(w)).toMatchObject({ error: 'view_only' });
  });
  it('treats an admin-group member who is not the configured admin as a viewer', async () => {
    live({ 'u-3': ['console-admins'] });
    const me = asResult(await handler(event({ username: 'u-3', email: 'someone@example.com', rawPath: '/api/me' })));
    expect(body(me)).toMatchObject({ role: 'viewer', strayAdmin: true, adminEmail: ADMIN });
  });
  it('refuses app-only users (no console group)', async () => {
    live({ 'u-4': ['eng'] });
    expect(asResult(await handler(event({ username: 'u-4', email: 'app@example.com' }))).statusCode).toBe(403);
  });
  it('fails closed with 503 when Cognito cannot be asked', async () => {
    installHarness({ awsOverrides: { 'cognito.AdminListGroupsForUserCommand': () => { const e = new Error('throttled'); e.name = 'TooManyRequestsException'; throw e; } } });
    const r = asResult(await handler(event()));
    expect(r.statusCode).toBe(503);
    expect(body(r)).toMatchObject({ error: 'access_check_failed' });
  });
  it('strips the /api prefix', async () => {
    live({ 'u-1': ['console-admins'] });
    const r = asResult(await handler(event({ rawPath: '/api/nope' })));
    expect(r.statusCode).toBe(404);
    expect(body(r)).toEqual({ error: 'not_found', path: '/nope' });
  });
});

// At 5,000 people People's list was 3.6 MB of JSON; Lambda returns at most 6 MB (~8,700 people uncompressed).
describe('large responses', () => {
  const people = (n: number) => JSON.stringify({ users: Array.from({ length: n }, (_, i) => ({ sub: `0000${i}-70e3-3308-f02565d811e3`, email: `person.${i}@example.com`, status: 'CONFIRMED', enabled: true, groups: ['engineering', `team-${i % 60}`], access: 'active', neverSignedIn: false, spend: { monthToDate: i % 97, cap: 500 } })) });
  const h = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  it('are gzip-compressed for a caller that accepts gzip, and decode to the same JSON', () => {
    const text = people(5000);
    const r = asResult(encode(200, h, text, 'gzip, deflate, br'));
    expect(r.isBase64Encoded).toBe(true);
    expect(r.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-type': 'application/json' });
    expect(gunzipSync(Buffer.from(r.body!, 'base64')).toString('utf8')).toBe(text);
    expect(r.body!.length).toBeLessThan(text.length / 3);
  });
  it('small ones, or a caller that doesn\'t accept gzip (Lambda invoke, scripts), get plain JSON', () => {
    expect(asResult(encode(200, h, '{"ok":true}', 'gzip')).isBase64Encoded).toBeUndefined();
    const text = people(2000);
    const r = asResult(encode(200, h, text, undefined));
    expect(r.body).toBe(text);
    expect(r.headers).not.toHaveProperty('content-encoding');
  });
  it('more than Lambda can return: a clear error, not Lambda\'s bare 502', () => {
    const r = asResult(encode(200, h, 'x'.repeat(MAX_RESPONSE_BYTES + 1), undefined));
    expect(r.statusCode).toBe(502);
    expect(body(r)).toMatchObject({ error: 'response_too_large' });
    expect(String(body(r).message)).toMatch(/^This answer is 5\.9 MB, too large/);
  });
  it('the Lambda compresses when the browser says it accepts gzip', async () => {
    live({ 'u-1': ['console-admins'] });
    const e = event({ rawPath: '/api/logs/events' }); e.headers = { 'accept-encoding': 'gzip' };
    const plain = asResult(await handler(event({ rawPath: '/api/logs/events' })));
    const r = asResult(await handler(e));
    if (plain.body!.length >= GZIP_MIN_BYTES) expect(JSON.parse(gunzipSync(Buffer.from(r.body!, 'base64')).toString('utf8'))).toEqual(JSON.parse(plain.body!));
    else expect(r.body).toBe(plain.body);
  });
});
describe('query string', () => {
  it('keeps a comma inside one value, turns repeated keys into a list, and decodes like the browser encoded', () => {
    expect(parseQuery('users=a%2Cb&evt=x&evt=y&q=a+b%2C+c', { users: 'a,b', evt: 'x,y', q: 'a b, c' })).toEqual({ users: 'a,b', evt: ['x', 'y'], q: 'a b, c' });
  });
  it('without rawQueryString, takes queryStringParameters as they are (no splitting)', () => {
    expect(parseQuery('', { users: 'a,b', none: undefined })).toEqual({ users: 'a,b' });
    expect(parseQuery(undefined, null)).toEqual({});
  });
});
