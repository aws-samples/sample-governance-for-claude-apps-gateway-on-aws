import { compareVersions, type UsageClient, type UsageClientsUser } from './api';

/** Tooltip shared by every "outdated" badge. */
export const OUTDATED_TIP = 'Older than the newest version seen for this client across your users (heuristic; not an official latest-version check)';

/** Is this client older than the newest version seen for its service across all users? */
export const isOutdated = (c: UsageClient, newest: Record<string, string>): boolean =>
  !!(c.service && c.version && newest[c.service] && compareVersions(c.version, newest[c.service]) < 0);

/** Does this user run at least one outdated client? */
export function hasOutdatedClient(u: UsageClientsUser | undefined, newest: Record<string, string>): boolean {
  if (!u) return false;
  return u.clients.some((c) => isOutdated(c, newest));
}

/** Pick the service in `newest` whose name matches `re` (e.g. /desktop|cowork/i); null when none. */
export function serviceMatching(newest: Record<string, string>, re: RegExp): { service: string; version: string } | null {
  for (const [service, version] of Object.entries(newest)) if (re.test(service)) return { service, version };
  return null;
}

/** Highest version among the given strings (numeric per-segment compare); null when empty. */
export function maxVersion(versions: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const v of versions) if (v && (best == null || compareVersions(v, best) > 0)) best = v;
  return best;
}
