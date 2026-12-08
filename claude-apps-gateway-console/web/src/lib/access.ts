// Console roles on the client. The API is the source of truth (GET /me, checked against live Cognito membership);
// this only decides what to show. Viewers see every page with the write controls hidden; the API refuses their
// writes anyway.
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from './auth-context';
import { apiSend } from './drafts';

// member: anyone in the pool, with spend cap requests on; they get My spend only.
export type Role = 'admin' | 'viewer' | 'member';
export interface Me {
  email: string | null;
  role: Role | null;
  /** In the admin group but not the admin set at deploy: treated as a viewer. */
  strayAdmin: boolean;
  adminEmail: string | null;
  adminGroup: string;
  viewerGroup: string;
  /** Spend cap requests are on (My spend, Spend › Requests, notifications). */
  quotaRequests?: boolean;
}
/** Local dev without a dev server answering /me: assume the admin. */
export const LOCAL_ME: Me = { email: null, role: 'admin', strayAdmin: false, adminEmail: null, adminGroup: 'console-admins', viewerGroup: 'console-viewers' };

export async function fetchMe(): Promise<{ me: Me } | { status: number }> {
  try {
    // Plain fetch (not authedFetch): this runs at startup, where main.tsx decides what a 401/403 shows.
    const headers: Record<string, string> = {};
    const tok = sessionStorage.getItem('console.idToken');
    if (tok) headers.authorization = `Bearer ${tok}`;
    const r = await fetch('/api/me', { headers });
    if (!r.ok) return { status: r.status };
    return { me: (await r.json()) as Me };
  } catch { return { status: 0 }; }
}

export function useMe(): Me {
  const a = useAuth();
  return (a.mode === 'signed-in' || a.mode === 'local') && a.me ? a.me : LOCAL_ME;
}
export const useIsAdmin = () => useMe().role === 'admin';

export const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', viewer: 'View only', member: 'Member' };

export interface BulkAccessResult { done: number; failed: Array<{ username: string; message: string }> }
/** One request per person, in order (Cognito admin calls are rate-limited), then one refresh of the People data. */
export function useSetConsoleAccessMany() {
  const qc = useQueryClient();
  return async (usernames: string[], access: 'none' | 'viewer'): Promise<BulkAccessResult> => {
    const out: BulkAccessResult = { done: 0, failed: [] };
    for (const u of usernames) {
      try { await apiSend('PUT', `/people/${encodeURIComponent(u)}/console-access`, { access }); out.done++; }
      catch (e) { const b = (e as { body?: { message?: string; error?: string } }).body; out.failed.push({ username: u, message: b?.message ?? b?.error ?? (e as Error).message }); }
    }
    await qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('/users') });
    return out;
  };
}

export function useSetConsoleAccess() {
  const qc = useQueryClient();
  return async (username: string, access: 'none' | 'viewer') => {
    const r = await apiSend<{ username: string; access: Role | null }>('PUT', `/people/${encodeURIComponent(username)}/console-access`, { access });
    await qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('/users') });
    return r;
  };
}
