/**
 * Old console URLs → new IA routes (plan §1). Pure: no React, no path aliases, so the Node test
 * runner can import it directly. Consumed params (sub, policy, tab, payload, model) are dropped;
 * every other param keeps its original encoding.
 */
export const LEGACY_PATHS = ['/monitoring', '/logs', '/users', '/policies', '/signin', '/desktop', '/security', '/models', '/usage', '/quotas', '/cost', '/deployment', '/telemetry', '/admin-api', '/client-rollout', '/settings', '/client', '/client-experience'];

const SIMPLE: Record<string, string> = {
  '/monitoring': '/activity/health', '/logs': '/activity/logs', '/security': '/platform/security', '/usage': '/spend/usage',
  '/quotas': '/spend/limits', '/cost': '/spend/cost', '/deployment': '/platform/deployment', '/telemetry': '/clients/telemetry',
  '/admin-api': '/platform/admin-api', '/client-rollout': '/clients/apps',
};

/** Old Policies `?tab=` (plus `payload=`) → Policy detail anchor. */
function policiesHash(tab: string | null, payload: string | null): string {
  switch (tab) {
    case 'access': return 'summary';
    case 'surfaces': return 'desktop';
    case 'tools': return 'tools';
    case 'payloads': return payload === 'mcp' ? 'mcp' : 'clients';
    case 'desktop': case 'code': return 'clients';
    case 'mcp': return 'mcp';
    default: return '';
  }
}

/** Old /client and /client-experience `?tab=` → Policy detail anchor (default: what clients receive). */
function clientHash(tab: string | null, payload: string | null): string {
  switch (tab) {
    case 'access': return 'summary';
    case 'tools': return 'tools';
    case 'surfaces': return 'desktop';
    case 'mcp': return 'mcp';
    case 'payloads': return payload === 'mcp' ? 'mcp' : 'clients';
    default: return 'clients';
  }
}

const policyIndex = (v: string | null) => (v != null && /^\d+$/.test(v) ? v : '0');

export function legacyTarget(pathname: string, search: string): string {
  const path = pathname.replace(/\/+$/, '') || '/';
  const sp = new URLSearchParams(search);
  // Raw segments, so kept params are re-emitted byte for byte (e.g. `evt=a,b` stays unencoded).
  const segs = search.replace(/^\?/, '').split('&').filter(Boolean);
  const keyOf = (seg: string) => { try { return decodeURIComponent(seg.split('=')[0].replace(/\+/g, ' ')); } catch { return seg.split('=')[0]; } };
  const build = (to: string, drop: string[] = [], hash = '') => {
    const kept = segs.filter((s) => !drop.includes(keyOf(s)));
    return to + (kept.length ? '?' + kept.join('&') : '') + (hash ? '#' + hash : '');
  };
  const get = (k: string) => sp.get(k);

  if (SIMPLE[path]) return build(SIMPLE[path]);
  switch (path) {
    case '/users': {
      const sub = get('sub');
      return sub ? build(`/access/people/${encodeURIComponent(sub)}`, ['sub']) : build('/access/people');
    }
    case '/policies': {
      const consumed = ['policy', 'tab', 'payload'];
      if (get('policy') == null && get('tab') == null) return build('/access/policies', consumed);
      return build(`/access/policies/${policyIndex(get('policy'))}`, consumed, policiesHash(get('tab'), get('payload')));
    }
    case '/signin':
      return build(get('tab') === 'network' ? '/access/network' : '/access/sign-in', ['tab']);
    case '/desktop': {
      const policy = get('policy');
      return policy != null ? build(`/access/policies/${policyIndex(policy)}`, ['policy'], 'desktop') : build('/clients/apps');
    }
    case '/models': {
      const model = get('model');
      return model ? build(`/spend/models/${encodeURIComponent(model)}`, ['model']) : build('/spend/models');
    }
    case '/settings': {
      const tab = get('tab');
      if (tab === 'history') return build('/platform/deployment', ['tab']);
      const hash = tab === 'yaml' ? 'yaml' : tab === 'console' ? 'console' : tab === 'gateway' ? 'sections' : '';
      return build('/platform/config', ['tab'], hash);
    }
    case '/client':
    case '/client-experience':
      return build(`/access/policies/${policyIndex(get('policy'))}`, ['policy', 'tab', 'payload'], clientHash(get('tab'), get('payload')));
    default:
      return '/';
  }
}
