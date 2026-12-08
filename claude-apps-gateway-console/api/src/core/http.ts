// Framework-neutral request/response so the same route handlers serve Lambda and the dev server.
import { randomUUID } from 'node:crypto';
export interface Req {
  method: string;
  path: string;            // without /api prefix, e.g. /users/abc
  query: Record<string, string | string[] | undefined>;
  headers: Record<string, string | undefined>;
  viewerIp: string | null;
  /** Verified claims from the Cognito JWT (Lambda authorizer) or dev stub. */
  claims: Record<string, unknown>;
  /** Parsed JSON body. Only the local dev server in edit mode passes one. */
  body?: unknown;
  /** Who is calling and what they may do. The Lambda resolves it live; dispatch fills it from the claims otherwise. */
  access?: import('./access.js').Access;
}
export interface Res { status: number; body: unknown; headers?: Record<string, string> }

export class HttpError extends Error {
  constructor(public status: number, message: string, public detail?: unknown) { super(message); }
}

export const ok = (body: unknown, headers?: Record<string, string>): Res => ({ status: 200, body, headers });
export const notFound = (what: string): Res => ({ status: 404, body: { error: 'not_found', message: what } });
/**
 * A failure the caller can't fix: a database error, AWS refusing a call, the gateway not
 * answering. The log gets its first line under a short reference (never the rest: a PostgreSQL error goes on with
 * the failing row, which holds the person's email and text). Admins and viewers get the message as before, plus the
 * reference. A member gets the reference only: they can't read the logs or act on the message, and it would show
 * them table names, SQL or internal addresses. Our own snake_case codes stay; exception names become internal_error.
 */
export function failure(req: Req, status: number, error: string, message: string, extra: Record<string, unknown> = {}): Res {
  const ref = randomUUID().slice(0, 8);
  const role = req.access?.role ?? null;
  console.error(JSON.stringify({ evt: 'console.failure', ref, method: req.method, path: req.path, role, status, error, message: message.split('\n')[0].slice(0, 300) }));
  if (role === 'admin' || role === 'viewer') return { status, body: { error, message, ref, ...extra } };
  return { status, body: { error: /^[a-z][a-z_]*$/.test(error) ? error : 'internal_error', message: `Something went wrong on our side. Try again in a few minutes. If it keeps happening, tell your admin, with reference ${ref}.`, ref } };
}

export type Handler = (req: Req, params: Record<string, string>) => Promise<Res>;

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
export interface Route { method: Method; pattern: RegExp; keys: string[]; handler: Handler }

export function route(method: Method, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const re = path.replace(/:([A-Za-z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
  return { method, pattern: new RegExp(`^${re}/?$`), keys, handler };
}

export const bad = (message: string, detail?: unknown): Res => ({ status: 400, body: { error: 'bad_request', message, detail } });

/**
 * Edit modes. The dev server turns one on with CONSOLE_EDIT_MODE=local|managed; the Lambda turns on managed only
 * when the stack deployed with managed editing (CONSOLE_EDIT_MODE=managed and CONSOLE_BUILD_PROJECT set, handler.ts).
 * Otherwise the deployed console is GET-only for config.
 * - local: drafts and publish write files on this machine (gateway.yaml + template). Nothing touches AWS.
 * - managed: drafts live in the config bucket (console/drafts/*) and publish writes a new S3 version of
 *   gateway.yaml. The template is brought up to date by `pull-config`.
 */
let mode: 'local' | 'managed' | 'off' = 'off';
export function enableLocalEdits(): void { mode = 'local'; }
export function enableManagedEdits(): void { mode = 'managed'; }
export function disableLocalEditsForTests(): void { mode = 'off'; }
export const editMode = (): 'local' | 'managed' | 'off' => mode;
/**
 * People writes (invite, resend, console access, caps, groups, offboarding): on in either edit mode, or in the
 * deployed Lambda when the stack sets CONSOLE_ONBOARDING=on. Config (policy) writes follow editMode() instead.
 */
export const onboardingWrites = (): boolean => mode !== 'off' || process.env.CONSOLE_ONBOARDING === 'on';

/**
 * Query values as the browser sent them: a repeated key (?evt=a&evt=b) becomes a list, and a comma inside one value
 * (?users=a,b) stays in that value. API Gateway's queryStringParameters joins repeated keys with commas, so the two
 * can't be told apart there; rawQueryString keeps them apart. Used by the Lambda handler and the dev server alike.
 */
export function parseQuery(raw: string | undefined | null, fallback?: Record<string, string | undefined> | null): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (raw) {
    for (const [k, v] of new URLSearchParams(raw)) { const cur = out[k]; out[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v]; }
    return out;
  }
  for (const [k, v] of Object.entries(fallback ?? {})) if (v !== undefined) out[k] = v;
  return out;
}
export function q1(q: Req['query'], k: string): string | undefined {
  const v = q[k];
  return Array.isArray(v) ? v[0] : v;
}

/** Parse a range like 1h/24h/7d/30d (default 24h) into [from, to] Date. */
export function parseRange(q: Req['query']): { from: Date; to: Date; label: string } {
  const label = q1(q, 'range') ?? '24h';
  const to = q1(q, 'to') ? new Date(q1(q, 'to')!) : new Date();
  const m = /^(\d+)([hd])$/.exec(label);
  const ms = m ? Number(m[1]) * (m[2] === 'h' ? 3600e3 : 86400e3) : 86400e3;
  const from = q1(q, 'from') ? new Date(q1(q, 'from')!) : new Date(to.getTime() - ms);
  return { from, to, label };
}

/**
 * One person's activity (their requests, events, tokens, platforms, sessions) is for the admin
 * only. Viewers still see totals (People, Usage's top people, Spend limits) and a person's status and policy.
 */
export const isAdmin = (req: Req): boolean => req.access?.role === 'admin';
export const adminOnly = (): Res => ({ status: 403, body: { error: 'admin_only', message: "A person's activity is for the admin only." } });
/** Gateway events as a viewer may see them: what happened, without who (email and sub removed). */
export function withoutPerson<T extends { email?: string | null; sub?: string | null }>(req: Req, events: T[]): T[] {
  return isAdmin(req) ? events : events.map((e) => ({ ...e, email: undefined, sub: undefined }));
}
