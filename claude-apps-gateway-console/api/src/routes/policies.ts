// Read-only per-policy routes for the redesigned Policies area:
//   /policies/:i/status        who resolves to the policy, delivery per client, client versions, denials
//   /policies/:i/history       this policy's block in each saved config version, diffed against the previous
//   /policies/:i/preview-diff  derived client payload of this policy vs the base (Desktop or Claude Code)
import yaml from 'js-yaml';
import { getCtx } from '../core/ctx.js';
import { loadConfig, normalize } from '../core/config.js';
import { ok, notFound, parseRange, q1, route, type Route } from '../core/http.js';
import { insights, AUDIT_FIELDS } from '../core/logs.js';
import { history, versionText, lineDiff } from '../core/history.js';
import { desktopPreview, claudeCodePreview } from '../core/derive.js';
import { gatewayVersions } from '../core/gatewayCheck.js';
import { directory, groupMatchMode, resolvePolicy, tokenGroupsFor } from './users.js';
import { clientsByUser, cmpVersion } from './usage.js';
import { accessIndex } from './quotas.js';
import { policyBlock } from '../shared/policyEdit.js';
import type { Policy } from '../shared/types.js';

const iso = (v?: string) => (v ? (v.includes('T') ? v : v.replace(' ', 'T') + 'Z') : null);
/** Audit events that mean "the gateway refused this person something". */
const DENIED = ['desktop_bootstrap.denied', 'access.denied', 'auth.denied', 'spend.blocked'];

/** Stable identity of a policy across config versions: its match rule (indexes shift when policies are added). */
const matchKey = (p: Pick<Policy, 'match'>) => JSON.stringify({ groups: p.match.groups ?? null, email_domain: p.match.email_domain ?? null });
/** A policy's own block as YAML, in the shape it has in gateway.yaml (serve_to_desktop and the code: spelling included). */
const blockYaml = (p: Policy) => yaml.dump(policyBlock(p), { lineWidth: 120, noRefs: true });

export const policyRoutes: Route[] = [
  route('GET', '/policies/:i/status', async (req, p) => {
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const [cfg, users, accessOf] = await Promise.all([loadConfig(aws, s), directory(), accessIndex()]);
    const pol = cfg.policies[Number(p.i)];
    if (!pol) return notFound('policy');
    const mode = groupMatchMode(cfg);
    // Members by the same rule as /users. With an unknowable claim, group policies have unknown membership.
    const unknown = mode === 'unknown' && !!pol.match.groups?.length;
    const members = unknown ? [] : users.filter((u) => resolvePolicy(cfg.policies, tokenGroupsFor(mode, u.groups), u.email) === pol.index);
    const [deliv, clients] = await Promise.all([
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ispresent(sub) and evt in ["desktop_bootstrap.serve","managed.serve","${DENIED.join('","')}"] | stats sum(evt="desktop_bootstrap.serve") as bootstraps, max(if(evt="desktop_bootstrap.serve", @timestamp, 0)) as lastBootstrap, sum(evt="managed.serve") as managed, max(if(evt="managed.serve", @timestamp, 0)) as lastManaged, sum(evt in ["${DENIED.join('","')}"]) as denied by sub`, from, to).catch(() => null),
      clientsByUser(from, to),
    ]);
    const bySub = new Map((deliv ?? []).map((r) => [r.sub, r]));
    const clientsBy = new Map(clients.users.map((c) => [c.sub ?? c.email ?? '', c]));
    const people = members.map((u) => {
      const d = bySub.get(u.sub);
      const c = clientsBy.get(u.sub) ?? (u.email ? clientsBy.get(u.email) : undefined);
      const versions = c ? Object.entries(c.newestVersions).map(([service, version]) => ({ service, version, behindNewestSeen: !!clients.newestVersions[service] && cmpVersion(version, clients.newestVersions[service]) < 0 })) : [];
      // max(if(…, @timestamp, 0)) comes back as epoch milliseconds; 0 means never.
      const ts = (v?: string) => (!v || v === '0' ? null : /^\d+(\.\d+)?$/.test(v) ? new Date(Number(v)).toISOString() : iso(v));
      return {
        sub: u.sub, email: u.email, enabled: u.enabled, status: u.status, access: accessOf(u.sub),
        desktop: d ? { fetches: +d.bootstraps || 0, lastFetch: ts(d.lastBootstrap) } : { fetches: 0, lastFetch: null },
        code: d ? { fetches: +d.managed || 0, lastFetch: ts(d.lastManaged) } : { fetches: 0, lastFetch: null },
        denied: d ? +d.denied || 0 : 0,
        versions,
      };
    });
    return ok({
      policyIndex: pol.index, groupMatch: mode, membershipKnown: !unknown, people,
      totals: {
        people: people.length,
        desktopFetched: people.filter((x) => x.desktop.fetches > 0).length, desktopFetches: people.reduce((a, x) => a + x.desktop.fetches, 0),
        codeFetched: people.filter((x) => x.code.fetches > 0).length, codeFetches: people.reduce((a, x) => a + x.code.fetches, 0),
        behind: people.filter((x) => x.versions.some((v) => v.behindNewestSeen)).length,
        denied: people.reduce((a, x) => a + x.denied, 0),
      },
      deliveryAvailable: deliv !== null, versionsAvailable: !clients.error,
      newestVersions: clients.newestVersions,
      note: 'A fetch means the client downloaded this policy; it does not confirm the client applied every setting. Versions come from client telemetry, so only clients that export telemetry appear; "behind" compares with the newest version seen, not the latest release.',
    });
  }),

  route('GET', '/policies/:i/history', async (_r, p) => {
    const { aws, s } = getCtx();
    const cfg = await loadConfig(aws, s);
    const pol = cfg.policies[Number(p.i)];
    if (!pol) return notFound('policy');
    const key = matchKey(pol);
    const h = await history(aws, s);
    // Oldest first, so each version diffs against the one before it.
    const entries = [...h.entries].reverse();
    let prev = '';
    const out = [];
    for (const e of entries) {
      let block: string | null = null;
      try {
        const n = normalize(await versionText(aws, s, e.versionId), 's3');
        const match = n.policies.find((x) => matchKey(x) === key);
        block = match ? blockYaml(match) : null;
      } catch { block = null; }
      const text = block ?? '';
      const lines = lineDiff(prev, text);
      out.push({
        versionId: e.versionId, uploadedAt: e.uploadedAt, hash12: e.hash12, imageTag: e.imageTag, running: e.running, deployedAt: e.deployedAt,
        present: block !== null, changed: prev !== text, added: lines.filter((l) => l.t === '+').length, removed: lines.filter((l) => l.t === '-').length,
        lines, yaml: block,
      });
      prev = text;
    }
    return ok({ policyIndex: pol.index, source: h.source, entries: out.reverse(), note: 'Matched across versions by match rule. Secrets are redacted.' });
  }),

  route('GET', '/policies/:i/preview-diff', async (req, p) => {
    const { aws, s } = getCtx();
    const [cfg, v] = await Promise.all([loadConfig(aws, s), gatewayVersions()]);
    const pol = cfg.policies[Number(p.i)];
    if (!pol) return notFound('policy');
    const base = cfg.policies.find((x) => x.isCatchAll) ?? null;
    if (!base || base.index === pol.index) return ok({ available: false, reason: base ? 'is_base' : 'no_base', lines: [] });
    const kind = q1(req.query, 'kind') === 'code' ? 'code' : 'desktop';
    // Same version as the full preview beside it (the running gateway's), so the diff shows the lines it shows.
    const body = (x: Policy) => (kind === 'desktop' ? desktopPreview(cfg, x, v.running) : claudeCodePreview(cfg, x));
    const a = JSON.stringify(body(base), null, 2) ?? 'null', b = JSON.stringify(body(pol), null, 2) ?? 'null';
    const lines = lineDiff(a, b);
    return ok({ available: true, kind, baseIndex: base.index, added: lines.filter((l) => l.t === '+').length, removed: lines.filter((l) => l.t === '-').length, lines });
  }),
];
