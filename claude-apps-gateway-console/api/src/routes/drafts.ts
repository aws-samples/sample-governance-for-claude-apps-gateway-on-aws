// Drafts, review, rebase and publish for managed.policies, the model catalog and telemetry. Served only when an
// edit mode is on (the router refuses non-GET otherwise):
// - local: every write lands in local files (<localDir>/drafts, <localDir>/published, the gateway's
//   cdk/gateway.yaml and gateway.yaml.template). Nothing calls an AWS write API.
// - managed: drafts live in the config bucket (console/drafts/*, conditional writes) and publish saves a new
//   S3 version of gateway.yaml. Nothing else in AWS is written.
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { getCtx } from '../core/ctx.js';
import { normalize, sha256 } from '../core/config.js';
import { invalidate } from '../core/cache.js';
import { HttpError, bad, editMode, ok, route, type Req, type Route } from '../core/http.js';
import { consolePublishes, lineDiff, s3Loc, toS3Metadata, versionText, type PublishMeta } from '../core/history.js';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { desktopPreview, desktopSessions, claudeCodePreview } from '../core/derive.js';
import { readEditable, writePolicies, writeModels, writePricing, writeAutoInclude, writeTelemetry, carryBlocks, telemetryExtraKeys } from '../core/gatewayYaml.js';
import { fileStore, isHeld, newId, preconditionFailed, s3Store, withLock, HOLD_MS, type Draft, type DraftKind, type DraftOrigin, type DraftStore, type Holder } from '../core/drafts.js';
import { REDACTED, redactChanges, redactConflicts, redactPolicies, redactedCount, restoreRedacted, type Unresolved } from '../core/secrets.js';
import { diffPolicies, extrasOf, lintModels, lintPolicies, lintTelemetry, telemetryChanges, matchKey, policyLabel, priceKey, rebase, RATE_KEYS, type Lint, type LintContext, type RawModel, type RawPolicy, type RawPriceRow, type RawTelemetry } from '../shared/policyEdit.js';
import { applyInsights, DESKTOP_LEVELS, readInsights, type InsightValues } from '../shared/insights.js';
import { directory, groupMatchMode, resolvePolicy, tokenGroupsFor } from './users.js';
import { cachedCheck, gatewayVersions, runCheck } from '../core/gatewayCheck.js';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameOrigin = (a: string, b: string) => { try { return a === b || new URL(a).origin === new URL(b).origin; } catch { return a === b; } };

type Where =
  | { mode: 'local'; configFile: string; templateFile: string | null; root: string; store: DraftStore }
  | { mode: 'managed'; loc: { Bucket: string; Key: string }; store: DraftStore };
/** Where drafts live and where publish writes, for the current edit mode. One per request (the S3 store tracks ETags). */
function where(): Where {
  const { s, aws } = getCtx();
  const m = editMode();
  if (m === 'managed') {
    const loc = s3Loc(s);
    if (!loc) throw new HttpError(409, 'no_config_bucket', 'Managed editing needs CONFIG_S3_URI (s3://<config bucket>/gateway.yaml).');
    return { mode: 'managed', loc, store: s3Store(aws.s3, loc.Bucket) };
  }
  if (m !== 'local') throw new HttpError(405, 'read_only');
  if (!s.configFile) throw new HttpError(409, 'no_local_config', 'Set GATEWAY_CONFIG_FILE to the gateway\'s cdk/gateway.yaml to edit locally.');
  if (!s.localDir) throw new HttpError(409, 'no_local_dir');
  return { mode: 'local', configFile: s.configFile, templateFile: s.templateFile ?? null, root: s.localDir, store: fileStore(s.localDir) };
}
type Pub = Awaited<ReturnType<typeof published>>;
/**
 * Read what's published fresh (never from cache): drafts and publish must see exactly what's saved.
 * Local: the gateway.yaml file. Managed: the latest S3 version, with its VersionId and ETag for the conditional publish.
 */
async function published(w: Where = where()) {
  if (w.mode === 'local') {
    const text = await readFile(w.configFile, 'utf8');
    return { text, sha: sha256(text), versionId: null as string | null, etag: null as string | null, ...readEditable(text) };
  }
  let text = '', versionId: string | null = null, etag: string | null = null;
  try {
    const r = await getCtx().aws.s3.send(new GetObjectCommand(w.loc));
    text = (await r.Body?.transformToString('utf-8')) ?? ''; versionId = r.VersionId ?? null; etag = r.ETag ?? null;
  } catch (e) { if (!/NoSuchKey/.test((e as Error).name ?? '')) throw e; }
  return { text, sha: sha256(text), versionId, etag, ...readEditable(text) };
}
const MANAGED_TEMPLATE_REASON = 'Managed editing saves gateway.yaml in S3 only. Run pull-config to bring this change into gateway.yaml.template before a laptop deploy.';
const session = (req: Req) => req.headers['x-console-session'] ?? '';
const who = (req: Req) => String(req.claims.email ?? 'unknown');
const body = (req: Req): Dict => (isObj(req.body) ? req.body : {});

/** Drafts are linted against the version they'll ship on: the next build's (equal to the running one outside an upgrade). */
async function lintCtx(pub: Awaited<ReturnType<typeof published>>, models?: RawModel[]): Promise<LintContext> {
  const v = await gatewayVersions();
  return { modelIds: (models ?? pub.models).map((m) => m.id), gatewayVersion: v.build, runningVersion: v.running, tracesDestination: pub.tracesDestination, upstreamNames: pub.upstreamNames, bedrockUpstream: pub.bedrockUpstream, underCode: pub.underCode };
}
/** The telemetry a draft carries (older drafts predate the field: fall back to what's published). */
const telemetryOf = (d: Draft, pub: { telemetry: RawTelemetry }) => d.telemetry ?? pub.telemetry;
/**
 * An insights draft keeps only the switches asked for; the telemetry block and the policies
 * are always derived from them and the CURRENT published file, so a rebase is free and nothing else is carried over.
 */
const insightsOf = (d: Draft, pub: { telemetry: RawTelemetry; policies: RawPolicy[] }) => applyInsights(pub.telemetry, pub.policies, d.insights ?? {});
const asInsights = (v: unknown): Partial<InsightValues> => {
  if (!isObj(v)) throw new HttpError(400, 'bad_insights', 'insights must be { events?, clientNames?, repositories?, desktopEvents?, contentLocked? }.');
  const out: Partial<InsightValues> = {};
  for (const k of ['events', 'clientNames', 'repositories', 'contentLocked'] as const) if (v[k] !== undefined) { if (typeof v[k] !== 'boolean') throw new HttpError(400, 'bad_insights', `${k} must be true or false.`); out[k] = v[k] as boolean; }
  if (v.desktopEvents !== undefined) { if (!(DESKTOP_LEVELS as unknown[]).includes(v.desktopEvents)) throw new HttpError(400, 'bad_insights', `desktopEvents must be one of ${DESKTOP_LEVELS.join(', ')}.`); out.desktopEvents = v.desktopEvents as InsightValues['desktopEvents']; }
  return out;
};
/** The pricing rows and built-ins switch a catalog draft carries (older drafts: what's published). */
const pricingOf = (d: Draft, pub: { pricing: RawPriceRow[] }) => d.pricing ?? pub.pricing;
const autoIncludeOf = (d: Draft, pub: { autoInclude: boolean }) => d.autoInclude ?? pub.autoInclude;
async function lintsFor(d: Draft, pub: Awaited<ReturnType<typeof published>>): Promise<Lint[]> {
  if (d.kind === 'insights') {
    const r = readInsights(pub.telemetry, pub.policies);
    const asked = d.insights ?? {};
    const out: Lint[] = (Object.keys(asked) as Array<keyof InsightValues>).flatMap((k) => {
      const id = k === 'contentLocked' ? 'content' : k;
      const why = r.blocked[id as keyof typeof r.blocked];
      return why ? [{ severity: 'error' as const, policy: null, key: `insights.${k}`, message: why }] : [];
    });
    const x = insightsOf(d, pub);
    return [...out, ...lintTelemetry(x.telemetry), ...lintPolicies(x.policies, await lintCtx(pub)).filter((l) => l.policy === r.baseIndex)];
  }
  if (d.kind === 'telemetry') {
    // Policies that turn traces on need a destination that accepts them.
    const t = telemetryOf(d, pub);
    // Keys the console doesn't edit (headers, …) stay with their destination; say so when this draft drops them.
    const after = telemetryExtraKeys(writeTelemetry(pub.text, t));
    const dropped: Lint[] = telemetryExtraKeys(pub.text).filter((b) => !after.some((a) => a.keys.join() === b.keys.join() && sameOrigin(a.url, b.url))).map((b) => ({
      severity: 'warning', policy: null, key: 'telemetry.forward_to',
      message: `${b.url} has settings the Admin Center doesn't edit (${b.keys.join(', ')}). This draft removes that destination or moves it to another host, so they're dropped. Add them to gateway.yaml if the new destination needs them.`,
    }));
    return [...lintTelemetry(t), ...dropped, ...lintPolicies(pub.policies, { ...(await lintCtx(pub)), tracesDestination: t.forward_to.some((x) => x.traces === true) }).filter((l) => l.key === 'cli.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA')];
  }
  if (d.kind === 'catalog') return [...lintModels(d.models, { upstreamNames: pub.upstreamNames, policies: pub.policies, pricing: pricingOf(d, pub), autoInclude: autoIncludeOf(d, pub) }), ...lintPolicies(pub.policies, await lintCtx(pub, d.models)).filter((l) => l.key === 'cli.availableModels')];
  return lintPolicies(d.policies, await lintCtx(pub));
}

/** What the browser gets: secrets redacted (in the policies and in the changes), plus derived state. */
async function view(d: Draft, req: Req, pub?: Awaited<ReturnType<typeof published>>) {
  const p = pub ?? await published();
  const lints = await lintsFor(d, p);
  const changes = redactChanges(changesOf(d, p));
  return {
    draft: { ...d, policies: redactPolicies(d.policies), basePolicies: redactPolicies(d.basePolicies) },
    stale: d.baseSha !== p.sha,
    held: isHeld(d.holder) && d.holder!.session !== session(req) ? d.holder : null,
    mine: !!d.holder && d.holder.session === session(req) && isHeld(d.holder),
    lints, errors: lints.filter((l) => l.severity === 'error').length, warnings: lints.filter((l) => l.severity === 'warning').length,
    changes,
  };
}

function changesOf(d: Draft, pub: { telemetry: RawTelemetry; pricing: RawPriceRow[]; autoInclude: boolean; policies: RawPolicy[] }) {
  if (d.kind === 'insights') {
    const x = insightsOf(d, pub);
    return [...telemetryChanges(pub.telemetry, x.telemetry), ...diffPolicies(pub.policies, x.policies, { before: pub.policies.map(matchKey), after: x.policies.map(matchKey) })];
  }
  if (d.kind === 'telemetry') return telemetryChanges(d.baseTelemetry ?? pub.telemetry, telemetryOf(d, pub));
  if (d.kind === 'policies') return diffPolicies(d.basePolicies, d.policies, { before: d.basePolicies.map(matchKey), after: d.ids });
  return [...modelChanges(d.baseModels, d.models), ...pricingChanges(d.basePricing ?? pub.pricing, pricingOf(d, pub)),
    ...((d.baseAutoInclude ?? pub.autoInclude) !== autoIncludeOf(d, pub) ? [{ policy: 'Built-in models', kind: 'changed', key: 'auto_include_builtin_models', before: d.baseAutoInclude ?? pub.autoInclude, after: autoIncludeOf(d, pub) }] : [])];
}
/** Price rows added, changed or removed, keyed by (upstream, model). */
function pricingChanges(before: RawPriceRow[], after: RawPriceRow[]) {
  const out: Array<{ policy: string; kind: string; key: string | null; before?: unknown; after?: unknown }> = [];
  const label = (r: RawPriceRow) => `Price · ${r.model} on ${r.upstream}`;
  for (const r of after) { const b = before.find((x) => priceKey(x) === priceKey(r)); if (!b) out.push({ policy: label(r), kind: 'added', key: 'pricing', after: r }); else if (!same(b, r)) out.push({ policy: label(r), kind: 'changed', key: 'pricing', before: b, after: r }); }
  for (const b of before) if (!after.some((x) => priceKey(x) === priceKey(b))) out.push({ policy: label(b), kind: 'removed', key: 'pricing', before: b });
  return out;
}
const asTelemetry = (v: unknown): RawTelemetry => {
  if (!isObj(v) || !Array.isArray(v.forward_to) || !v.forward_to.every((d) => isObj(d) && typeof (d as Dict).url === 'string')) throw new HttpError(400, 'bad_telemetry', 'telemetry must be { forward_to: [{ url, metrics?, logs?, traces? }], resource_attributes? }.');
  const forward_to = (v.forward_to as Dict[]).map((d) => { const out: RawTelemetry['forward_to'][number] = { url: String(d.url).trim() }; for (const k of ['metrics', 'logs', 'traces'] as const) if (typeof d[k] === 'boolean') out[k] = d[k] as boolean; return out; });
  const ra = isObj(v.resource_attributes) ? Object.fromEntries(Object.entries(v.resource_attributes).filter(([k]) => k.trim()).map(([k, x]) => [k.trim(), String(x ?? '')])) : undefined;
  return { forward_to, ...(ra && Object.keys(ra).length ? { resource_attributes: ra } : {}) };
};
function modelChanges(before: RawModel[], after: RawModel[]) {
  const out: Array<{ policy: string; kind: string; key: string | null; before?: unknown; after?: unknown }> = [];
  for (const m of after) { const b = before.find((x) => x.id === m.id); if (!b) out.push({ policy: m.id, kind: 'added', key: null, after: m }); else if (!same(b, m)) out.push({ policy: m.id, kind: 'changed', key: null, before: b, after: m }); }
  for (const b of before) if (!after.some((x) => x.id === b.id)) out.push({ policy: b.id, kind: 'removed', key: null, before: b });
  const ob = before.map((m) => m.id).filter((id) => after.some((x) => x.id === id)), oa = after.map((m) => m.id).filter((id) => before.some((x) => x.id === id));
  if (!same(ob, oa)) out.push({ policy: '(order)', kind: 'moved', key: 'order', before: ob, after: oa });
  return out;
}

/** Three-way merge for the catalog, by model id. */
function rebaseModels(base: RawModel[], mine: RawModel[], theirs: RawModel[], res: Record<string, 'mine' | 'theirs'>) {
  const conflicts: Array<{ policy: string; key: string; base: unknown; mine: unknown; theirs: unknown; union: false }> = [];
  const byId = (l: RawModel[], id: string) => l.find((m) => m.id === id);
  const result: RawModel[] = [];
  const ids = [...new Set([...theirs.map((m) => m.id), ...mine.map((m) => m.id)])];
  for (const id of ids) {
    const b = byId(base, id), m = byId(mine, id), t = byId(theirs, id);
    let pick: RawModel | undefined;
    if (same(b, m)) pick = t;
    else if (same(b, t) || same(m, t)) pick = m;
    else if (res[id] === 'mine') pick = m;
    else if (res[id] === 'theirs') pick = t;
    else { conflicts.push({ policy: id, key: id, base: b ?? null, mine: m ?? null, theirs: t ?? null, union: false }); pick = t; }
    if (pick) result.push(pick);
  }
  return { result, conflicts };
}

async function load(_req: Req, id: string) { const w = where(); return { w, d: await w.store.get(id) }; }
function requireHold(req: Req, d: Draft) {
  if (!session(req)) throw new HttpError(400, 'missing_session');
  if (isHeld(d.holder) && d.holder!.session !== session(req)) throw new HttpError(423, 'held', { holder: d.holder });
}
function requireVersion(req: Req, d: Draft) {
  const v = Number(req.headers['if-match'] ?? body(req).version);
  if (!Number.isFinite(v)) throw new HttpError(428, 'version_required', 'Send If-Match: <draft version>.');
  if (v !== d.version) throw new HttpError(409, 'version_conflict', { current: d.version, updatedAt: d.updatedAt, author: d.author });
}
const asPolicies = (v: unknown): RawPolicy[] => {
  if (!Array.isArray(v) || !v.every((p) => isObj(p) && isObj((p as Dict).match))) throw new HttpError(400, 'bad_policies', 'policies must be a list of { match, cli?, desktop? }.');
  return (v as Dict[]).map((p) => {
    const out: RawPolicy = { match: p.match as RawPolicy['match'] };
    if (typeof p.name === 'string' && p.name.trim()) out.name = p.name;
    if (isObj(p.cli)) out.cli = p.cli;
    if (isObj(p.desktop)) out.desktop = p.desktop;
    // Only the allowlisted policy-level keys, with the gateway's types; anything else in `extra` is dropped.
    if (isObj(p.extra)) {
      const extra = extrasOf(p.extra as Dict);
      if (extra && extra.serve_to_desktop !== undefined && typeof extra.serve_to_desktop !== 'boolean') throw new HttpError(400, 'bad_policies', 'serve_to_desktop must be true or false.');
      if (extra) out.extra = extra;
    }
    return out;
  });
};
const asIds = (v: unknown, n: number): string[] => {
  if (!Array.isArray(v) || v.length !== n || !v.every((x) => typeof x === 'string')) throw new HttpError(400, 'bad_ids', 'ids must list one identity per policy.');
  return v as string[];
};
/** Duplicates: { <new policy id>: <the id it was copied from> }, so the copy gets the source's secrets back. */
const asCopyOf = (v: unknown): Record<string, string> => (isObj(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {});
/** A slot key from core/secrets.ts in words: env MY_TOKEN, MCP server docs header X-Api-Key. */
const slotLabel = (slot: string) => {
  const m = /^(?:code-)?mcp\.(.+)\.(headers|env)\.([^.]+)$/.exec(slot);
  if (m) return `MCP server ${m[1].startsWith('#') ? `#${Number(m[1].slice(1)) + 1}` : m[1]} ${m[2] === 'headers' ? 'header' : 'env'} ${m[3]}`;
  return slot.replace(/^env\./, 'env ');
};
/** The redaction placeholder is never a real value: a file that gains one would ship it as the secret. */
const addsPlaceholder = (next: string, before: string) => (redactedCount(next) > redactedCount(before)
  ? { status: 422, body: { error: 'redacted_value', message: `This draft would save ${REDACTED} as a value in gateway.yaml. Open the policy, type the secret again (or use a \${VAR} reference), and save.` } }
  : null);
/** Saving a <redacted> the server can't put back would write the placeholder into gateway.yaml: refuse it. */
function refuseUnresolved(u: Unresolved[]) {
  if (!u.length) return;
  const where = u.map((x) => `${policyLabel(x.policy)} · ${slotLabel(x.slot)}`);
  throw new HttpError(422, 'redacted_value', {
    message: `${where.join('; ')}: the value shows as ${REDACTED} and there's no saved value to put back (it was renamed, moved to another policy, or imported from an export). Type the value again, or use a \${VAR} reference.`,
    slots: u.map((x) => ({ policy: policyLabel(x.policy), slot: x.slot })),
  });
}
const asPricing = (v: unknown): RawPriceRow[] => {
  if (!Array.isArray(v) || !v.every((r) => isObj(r) && typeof (r as Dict).upstream === 'string' && typeof (r as Dict).model === 'string')) throw new HttpError(400, 'bad_pricing', 'pricing must be a list of { upstream, model, input, output, cache_read, cache_write }.');
  return (v as Dict[]).map((r) => { const o: RawPriceRow = { upstream: String(r.upstream).trim(), model: String(r.model).trim() }; for (const k of RATE_KEYS) if (r[k] !== undefined && r[k] !== null && r[k] !== '') o[k] = Number(r[k]); return o; });
};
const asModels = (v: unknown): RawModel[] => {
  if (!Array.isArray(v) || !v.every((m) => isObj(m) && typeof (m as Dict).id === 'string')) throw new HttpError(400, 'bad_models', 'models must be a list of { id, label?, upstream_model }.');
  return v as RawModel[];
};

async function preview(text: string) { return normalize(text, 'file'); }

export const draftRoutes: Route[] = [
  route('GET', '/drafts', async (req) => {
    const w = where();
    const pub = await published(w);
    const all = await w.store.list();
    const kind = req.query.kind;
    return ok({
      editMode: w.mode, publishedSha: pub.sha,
      drafts: await Promise.all(all.filter((d) => !kind || d.kind === kind).map(async (d) => {
        const v = await view(d, req, pub);
        return { id: d.id, kind: d.kind, title: d.title, origin: d.origin, focus: d.focus, author: d.author, createdAt: d.createdAt, updatedAt: d.updatedAt, version: d.version, stale: v.stale, held: v.held, errors: v.errors, warnings: v.warnings, changes: v.changes.length };
      })),
    });
  }),

  route('POST', '/drafts', async (req) => {
    const w = where();
    const b = body(req);
    const kind: DraftKind = b.kind === 'catalog' ? 'catalog' : b.kind === 'telemetry' ? 'telemetry' : b.kind === 'insights' ? 'insights' : 'policies';
    const origin = (typeof b.origin === 'string' ? b.origin : kind === 'policies' ? 'edit' : kind) as DraftOrigin;
    const pub = await published(w);
    if (kind === 'insights') {
      // One insights draft at a time, like the catalog: a second admin tab gets the open one back.
      const open = (await w.store.list()).filter((d) => d.kind === 'insights').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (open) {
        if (b.insights !== undefined) { open.insights = { ...open.insights, ...asInsights(b.insights) }; open.version += 1; open.updatedAt = new Date().toISOString(); await w.store.save(open); }
        return ok(await view(open, req, pub));
      }
    }
    if (kind === 'catalog') {
      // One catalog draft at a time: a plain "Edit catalog" gets the open one back (200, same body as a create), so two
      // clicks or two admins never fork the catalog. A create that carries content can't be merged into it silently.
      const open = (await w.store.list()).filter((d) => d.kind === 'catalog').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (open) {
        const carries = b.fromVersion !== undefined || b.models !== undefined || b.pricing !== undefined || b.autoInclude !== undefined;
        if (carries) throw new HttpError(409, 'catalog_draft_open', { id: open.id, title: open.title, author: open.author });
        return ok(await view(open, req, pub));
      }
    }
    let policies = pub.policies, ids = pub.policies.map(matchKey), models = pub.models, telemetry = pub.telemetry;
    let focus = typeof b.focus === 'string' ? b.focus : null;
    let pricing = pub.pricing, autoInclude = pub.autoInclude;
    let title = typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 120) : '';
    if (typeof b.fromVersion === 'string') {
      // Restore as draft: a whole saved version, or one policy from it (by identity).
      const old = readEditable(await versionText(getCtx().aws, getCtx().s, b.fromVersion));
      if (kind === 'catalog') { models = old.models; pricing = old.pricing; autoInclude = old.autoInclude; }
      else if (kind === 'telemetry') telemetry = old.telemetry;
      else if (typeof b.policyId === 'string') {
        const src = old.policies.find((p) => matchKey(p) === b.policyId);
        if (!src) throw new HttpError(404, 'policy_not_in_version');
        const at = ids.indexOf(b.policyId);
        policies = [...policies]; ids = [...ids];
        if (at >= 0) policies[at] = src; else { const bi = policies.findIndex((p) => !p.match.groups && !p.match.email_domain); const pos = bi >= 0 ? bi : policies.length; policies.splice(pos, 0, src); ids.splice(pos, 0, b.policyId); }
        focus = b.policyId;
        title ||= `Restore ${policyLabel(src)} from ${b.fromVersion.slice(0, 8)}`;
      } else { policies = old.policies; ids = old.policies.map(matchKey); title ||= `Restore version ${b.fromVersion.slice(0, 8)}`; }
    } else if (kind === 'policies' && b.policies !== undefined) {
      policies = asPolicies(b.policies);
      ids = asIds(b.ids, policies.length).map((x) => (x.startsWith('new:') || pub.policies.some((p) => matchKey(p) === x) ? x : `new:${newId()}`));
      const r = restoreRedacted(policies, ids, pub.policies, pub.policies.map(matchKey), asCopyOf(b.copyOf));
      refuseUnresolved(r.unresolved);
      policies = r.policies;
    } else if (kind === 'catalog' && b.models !== undefined) models = asModels(b.models);
    if (kind === 'catalog' && b.pricing !== undefined) pricing = asPricing(b.pricing);
    if (kind === 'catalog' && typeof b.autoInclude === 'boolean') autoInclude = b.autoInclude;
    else if (kind === 'telemetry' && b.telemetry !== undefined) telemetry = asTelemetry(b.telemetry);
    const insights = kind === 'insights' ? asInsights(b.insights ?? {}) : undefined;
    const now = new Date().toISOString();
    const d: Draft = {
      id: newId(), kind, origin, focus, title: title || (kind === 'catalog' ? 'Model catalog changes' : kind === 'telemetry' ? 'Telemetry changes' : kind === 'insights' ? 'Insights settings' : 'Policy changes'),
      author: who(req), createdAt: now, updatedAt: now, version: 1, baseSha: pub.sha,
      basePolicies: pub.policies, baseModels: pub.models, policies, ids, models, baseTelemetry: pub.telemetry, telemetry,
      ...(kind === 'catalog' ? { basePricing: pub.pricing, pricing, baseAutoInclude: pub.autoInclude, autoInclude } : {}),
      ...(insights ? { insights } : {}),
      holder: session(req) ? { session: session(req), email: who(req), at: now } : null,
    };
    await w.store.save(d);
    await w.store.hold(d, d.holder);
    return { status: 201, body: await view(d, req, pub) };
  }),

  route('GET', '/drafts/:id', async (req, p) => { const { d } = await load(req, p.id); return ok(await view(d, req)); }),

  route('PUT', '/drafts/:id', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    requireHold(req, d); requireVersion(req, d);
    const b = body(req);
    if (typeof b.title === 'string' && b.title.trim()) d.title = b.title.trim().slice(0, 120);
    if (d.kind === 'policies' && b.policies !== undefined) {
      const ps = asPolicies(b.policies), ids = asIds(b.ids, ps.length);
      const r = restoreRedacted(ps, ids, d.policies, d.ids, asCopyOf(b.copyOf));
      refuseUnresolved(r.unresolved);
      d.policies = r.policies;
      d.ids = ids;
    }
    if (d.kind === 'catalog' && b.models !== undefined) d.models = asModels(b.models);
    if (d.kind === 'catalog' && b.pricing !== undefined) d.pricing = asPricing(b.pricing);
    if (d.kind === 'catalog' && typeof b.autoInclude === 'boolean') d.autoInclude = b.autoInclude;
    if (d.kind === 'telemetry' && b.telemetry !== undefined) d.telemetry = asTelemetry(b.telemetry);
    // Insights: the whole set of switches asked for (an empty object asks for nothing).
    if (d.kind === 'insights' && b.insights !== undefined) d.insights = asInsights(b.insights);
    if (b.focus === null || typeof b.focus === 'string') d.focus = b.focus as string | null;
    d.version += 1; d.updatedAt = new Date().toISOString();
    const h: Holder = { session: session(req), email: who(req), at: d.updatedAt };
    await w.store.save(d);
    await w.store.hold(d, h);
    return ok(await view(d, req));
  })),

  route('DELETE', '/drafts/:id', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    requireHold(req, d);
    await w.store.remove(d);
    return ok({ deleted: d.id });
  })),

  // Presence. Claims the draft when it's free or the holder went quiet; otherwise reports who has it.
  route('POST', '/drafts/:id/heartbeat', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    if (!session(req)) return bad('missing_session');
    const free = !isHeld(d.holder) || d.holder!.session === session(req);
    if (free) await w.store.hold(d, { session: session(req), email: who(req), at: new Date().toISOString() });
    return ok({ mine: free, holder: d.holder, version: d.version, holdMs: HOLD_MS });
  })),
  route('POST', '/drafts/:id/takeover', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    if (!session(req)) return bad('missing_session');
    const previous = d.holder;
    await w.store.hold(d, { session: session(req), email: who(req), at: new Date().toISOString() });
    return ok({ ...(await view(d, req)), previousHolder: previous });
  })),
  route('POST', '/drafts/:id/release', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    if (d.holder?.session === session(req)) await w.store.hold(d, null);
    return ok({ released: true });
  })),

  // Bring a stale draft up to date with what's published now. Conflicts come back unapplied until resolved.
  route('POST', '/drafts/:id/rebase', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    requireHold(req, d);
    const pub = await published(w);
    if (d.baseSha === pub.sha) return ok({ rebased: false, upToDate: true, ...(await view(d, req, pub)) });
    const res = (isObj(body(req).resolutions) ? body(req).resolutions : {}) as Record<string, 'mine' | 'theirs' | 'union'>;
    if (d.kind === 'insights') {
      // Nothing to merge: the switches apply to whatever is published now.
    } else if (d.kind === 'telemetry') {
      // Whole-block merge: keep mine unless someone else changed the block too and I did as well.
      const base = d.baseTelemetry ?? pub.telemetry, mine = telemetryOf(d, pub), theirs = pub.telemetry;
      if (!same(base, theirs) && !same(base, mine) && !same(mine, theirs) && res.telemetry !== 'mine' && res.telemetry !== 'theirs') return ok({ rebased: false, conflicts: [{ policy: 'telemetry', key: 'telemetry', base, mine, theirs, union: false }], orderConflict: false });
      d.telemetry = same(base, mine) || res.telemetry === 'theirs' ? theirs : mine;
    } else if (d.kind === 'catalog') {
      const r = rebaseModels(d.baseModels, d.models, pub.models, res as Record<string, 'mine' | 'theirs'>);
      const rp = rebaseKeyed(d.basePricing ?? pub.pricing, pricingOf(d, pub), pub.pricing, priceKey, 'price:', res as Record<string, 'mine' | 'theirs'>);
      const ab = d.baseAutoInclude ?? pub.autoInclude, am = autoIncludeOf(d, pub), at = pub.autoInclude;
      const aConflict = ab !== at && ab !== am && am !== at && res.auto_include !== 'mine' && res.auto_include !== 'theirs';
      const conflicts = [...r.conflicts, ...rp.conflicts, ...(aConflict ? [{ policy: 'Built-in models', key: 'auto_include', base: ab, mine: am, theirs: at, union: false as const }] : [])];
      if (conflicts.length) return ok({ rebased: false, conflicts, orderConflict: false });
      d.models = r.result; d.pricing = rp.result; d.autoInclude = ab === am || res.auto_include === 'theirs' ? at : am;
    } else {
      const r = rebase(d.basePolicies, d.policies, pub.policies, d.ids, res);
      if (r.conflicts.length || r.orderConflict) return ok({ rebased: false, conflicts: redactConflicts(r.conflicts), orderConflict: r.orderConflict });
      d.policies = r.result; d.ids = r.ids;
    }
    d.basePolicies = pub.policies; d.baseModels = pub.models; d.baseTelemetry = pub.telemetry; d.baseSha = pub.sha;
    if (d.kind === 'catalog') { d.basePricing = pub.pricing; d.baseAutoInclude = pub.autoInclude; }
    d.version += 1; d.updatedAt = new Date().toISOString();
    await w.store.save(d);
    return ok({ rebased: true, ...(await view(d, req, pub)) });
  })),

  // Everything review needs: the gateway.yaml diff, what each client would receive, and who moves policy.
  route('GET', '/drafts/:id/diff', async (req, p) => {
    const { w, d } = await load(req, p.id);
    const pub = await published(w);
    const next = render(d, pub.text);
    const yaml = lineDiff(pub.text, next);
    const [before, after] = await Promise.all([preview(pub.text), preview(next)]);
    const templateFile = w.mode === 'local' ? w.templateFile : null;
    let template: { file: string | null; ok: boolean; reason?: string } = { file: templateFile, ok: false, reason: w.mode === 'managed' ? MANAGED_TEMPLATE_REASON : 'No gateway.yaml.template found next to gateway.yaml.' };
    if (templateFile) {
      try {
        const t = await readFile(templateFile, 'utf8');
        const c = carryBlocks(t, pub.text, next, blocksOf(d));
        template = c.ok ? { file: templateFile, ok: true } : { file: templateFile, ok: false, reason: c.reason };
      } catch (e) { template = { file: templateFile, ok: false, reason: (e as Error).message }; }
    }
    // Client payloads, per policy whose derived payload changes. Both sides on the gateway the draft ships on (the
    // next build's version), so the diff shows what the draft changes rather than what an upgrade changes.
    const gw = (await gatewayVersions()).build;
    type Part = { added: number; removed: number; lines: ReturnType<typeof lineDiff> };
    /** Whether Claude Desktop sessions (Cowork) get the policy's Claude Code settings, when the draft changes it. */
    type Sessions = { gatewayVersion: string | null; before: boolean; after: boolean };
    const clients: Array<{ policy: string; status: 'added' | 'removed' | 'changed'; desktop: Part; code: Part; desktopSessions?: Sessions }> = [];
    const idsAfter = d.kind === 'policies' ? d.ids : after.policies.map((x) => matchKey(x));
    const idsBefore = before.policies.map((x) => matchKey(x));
    const j = (v: unknown) => JSON.stringify(v, null, 2) ?? 'null';
    const pair = (a: string, b: string) => { const lines = lineDiff(a, b); return { added: lines.filter((l) => l.t === '+').length, removed: lines.filter((l) => l.t === '-').length, lines }; };
    after.policies.forEach((pa, i) => {
      const bi = idsBefore.indexOf(idsAfter[i]);
      const pb = bi >= 0 ? before.policies[bi] : null;
      const dA = j(desktopPreview(after, pa, gw)), cA = j(claudeCodePreview(after, pa));
      const dB = pb ? j(desktopPreview(before, pb, gw)) : '', cB = pb ? j(claudeCodePreview(before, pb)) : '';
      // serve_to_desktop changes who gets the Claude Code settings, not what they say, so it never shows in the payloads.
      const sA = desktopSessions(pa, gw).served, sB = pb ? desktopSessions(pb, gw).served : sA;
      const sessions = sA !== sB ? { desktopSessions: { gatewayVersion: gw, before: sB, after: sA } } : {};
      if (pb && dA === dB && cA === cB && sA === sB) return;
      clients.push({ policy: policyLabel(d.kind === 'policies' ? d.policies[i] : { ...pa, match: pa.match }), status: pb ? 'changed' : 'added', desktop: pair(dB, dA), code: pair(cB, cA), ...sessions });
    });
    before.policies.forEach((pb, bi) => {
      if (idsAfter.includes(idsBefore[bi])) return;
      clients.push({ policy: policyLabel(d.basePolicies[bi] ?? pb), status: 'removed', desktop: pair(j(desktopPreview(before, pb, gw)), ''), code: pair(j(claudeCodePreview(before, pb)), '') });
    });
    // Who resolves to a different policy afterwards.
    let impact: { available: boolean; reason?: string; people: number; moves: Array<{ email: string | null; from: string; to: string }> } = { available: false, people: 0, moves: [] };
    try {
      const users = await directory();
      const mode = groupMatchMode(after);
      const label = (ps: RawPolicy[], i: number | null) => (i === null ? 'No policy (gateway defaults)' : policyLabel(ps[i]));
      const afterRaw = d.kind === 'policies' ? d.policies : pub.policies;
      const moves = users.flatMap((u) => {
        const a = resolvePolicy(before.policies, tokenGroupsFor(groupMatchMode(before), u.groups), u.email);
        const b = resolvePolicy(after.policies, tokenGroupsFor(mode, u.groups), u.email);
        const ka = a === null ? null : idsBefore[a], kb = b === null ? null : idsAfter[b];
        return ka === kb ? [] : [{ email: u.email, from: label(pub.policies, a), to: label(afterRaw, b) }];
      });
      impact = { available: true, people: users.length, moves, ...(mode === 'unknown' ? { reason: 'Group membership comes from an IdP claim the Admin Center can\'t see, so group-based moves may be missing.' } : mode === 'none' ? { reason: 'oidc.groups_claim isn\'t cognito:groups, so tokens carry no groups and group policies match nobody.' } : {}) };
    } catch (e) { impact = { available: false, reason: (e as Error).message, people: 0, moves: [] }; }
    return ok({
      draftId: d.id, version: d.version, stale: d.baseSha !== pub.sha,
      mode: w.mode, files: { config: w.mode === 'local' ? w.configFile : `s3://${w.loc.Bucket}/${w.loc.Key}`, template },
      yaml: { added: yaml.filter((l) => l.t === '+').length, removed: yaml.filter((l) => l.t === '-').length, lines: yaml },
      clients, impact,
      note: 'Client payloads are derived from the config the way the gateway documents them. Secrets are redacted.',
    });
  }),

  route('POST', '/drafts/:id/validate', async (req, p) => {
    const { w, d } = await load(req, p.id);
    const pub = await published(w);
    const lints = await lintsFor(d, pub);
    const check = await cachedCheck(render(d, pub.text));
    return ok({ lints, errors: lints.filter((l) => l.severity === 'error').length, warnings: lints.filter((l) => l.severity === 'warning').length, check });
  }),

  // Gateway check: the exact file this draft would publish, booted on the running image's gateway binary.
  // GET returns the result for the draft as it is now (null if it changed since the last run).
  route('GET', '/drafts/:id/check', async (req, p) => {
    const { w, d } = await load(req, p.id);
    const pub = await published(w);
    const text = render(d, pub.text);
    return ok({ sha: sha256(text), result: await cachedCheck(text) });
  }),
  route('POST', '/drafts/:id/check', async (req, p) => {
    const { w, d } = await load(req, p.id);
    const pub = await published(w);
    const text = render(d, pub.text);
    if (text === pub.text) return { status: 409, body: { error: 'no_changes', message: 'This draft matches what\'s published.' } };
    const placeholder = addsPlaceholder(text, pub.text); if (placeholder) return placeholder;
    const result = await runCheck(text);
    console.log(JSON.stringify({ evt: 'console.check', actor: who(req), at: new Date().toISOString(), draftId: d.id, sha: result.sha, status: result.status, image: result.image }));
    return ok({ sha: result.sha, result });
  }),

  // Write the draft into gateway.yaml (and the template, when it's safe), keep backups, then drop the draft.
  route('POST', '/drafts/:id/publish', async (req, p) => withLock(p.id, async () => {
    const { w, d } = await load(req, p.id);
    requireHold(req, d); requireVersion(req, d);
    const pub = await published(w);
    if (d.baseSha !== pub.sha) throw new HttpError(409, 'stale', 'Someone published since this draft started. Rebase it first.');
    const lints = await lintsFor(d, pub);
    if (lints.some((l) => l.severity === 'error')) return { status: 422, body: { error: 'lint_errors', lints } };
    const next = render(d, pub.text);
    if (next === pub.text) return { status: 409, body: { error: 'no_changes', message: 'This draft matches what\'s published.' } };
    const placeholder = addsPlaceholder(next, pub.text); if (placeholder) return placeholder;
    // Only a file the real gateway has loaded may be published.
    const check = await cachedCheck(next);
    if (check?.status !== 'passed') return { status: 422, body: { error: 'check_required', message: check ? 'The gateway rejected this config. Fix it and run the check again.' : 'Run the gateway check on this version of the draft first.', check } };
    if (w.mode === 'managed') return publishManaged(req, w, d, pub, next);
    const { root, configFile, templateFile } = w;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(root, 'published', `${stamp}-${d.id.slice(0, 8)}`);
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(backup, 'gateway.yaml.before'), pub.text);
    await writeFile(path.join(backup, 'gateway.yaml.after'), next);
    let template: { file: string | null; written: boolean; reason?: string } = { file: templateFile, written: false, reason: templateFile ? undefined : 'No gateway.yaml.template found next to gateway.yaml.' };
    let templateText: string | null = null;
    if (templateFile) {
      const t = await readFile(templateFile, 'utf8');
      const c = carryBlocks(t, pub.text, next, blocksOf(d));
      if (c.ok) { await writeFile(path.join(backup, 'gateway.yaml.template.before'), t); templateText = c.text; }
      else template = { file: templateFile, written: false, reason: c.reason };
    }
    // Re-check the file didn't move while we worked, then write.
    if (sha256(await readFile(configFile, 'utf8')) !== pub.sha) throw new HttpError(409, 'stale', 'gateway.yaml changed during publish.');
    await writeFile(configFile, next);
    if (templateText !== null && templateFile) { await writeFile(templateFile, templateText); template = { file: templateFile, written: true }; }
    invalidate('config:raw');
    const changes = changesOf(d, pub);
    const entry = { at: new Date().toISOString(), draftId: d.id, title: d.title, kind: d.kind, author: d.author, publishedBy: who(req), beforeSha: pub.sha, afterSha: sha256(next), changes: changes.length, backup, template };
    await appendFile(path.join(root, 'published', 'log.jsonl'), JSON.stringify(entry) + '\n');
    await w.store.remove(d);
    const cdkDir = path.dirname(templateFile ?? configFile);
    return ok({
      published: true, mode: 'local', ...entry, files: { config: configFile, template },
      deploy: {
        note: 'Published locally only. The running gateway still has the old config: it reads gateway.yaml once at boot from its image. Deploying stamps gateway.yaml from gateway.yaml.template and rolls a new image.',
        commands: [`cd ${cdkDir}`, './scripts/deploy.sh    # CDK track', '# or: ./scripts/setup.sh    # AWS CLI track'],
        undo: `cp "${path.join(backup, 'gateway.yaml.before')}" "${configFile}"${templateText !== null ? ` && cp "${path.join(backup, 'gateway.yaml.template.before')}" "${templateFile}"` : ''}`,
      },
    });
  })),

  route('GET', '/publishes', async () => {
    const w = where();
    if (w.mode === 'managed') { const { aws, s } = getCtx(); return ok({ entries: await consolePublishes(aws, s) }); }
    const { root } = w;
    let lines: string[] = [];
    try { lines = (await readFile(path.join(root, 'published', 'log.jsonl'), 'utf8')).split('\n').filter(Boolean); } catch { /* none yet */ }
    return ok({ entries: lines.map((l) => JSON.parse(l)).reverse() });
  }),
];

/**
 * Managed publish: a new S3 version of gateway.yaml, written only if the latest version is still the one this
 * publish was checked against (If-Match on its ETag). Metadata says who, what and from which version, so
 * History, pull-config and the laptop deploy guard can tell console versions apart.
 */
async function publishManaged(req: Req, w: Extract<Where, { mode: 'managed' }>, d: Draft, pub: Pub, next: string) {
  const { aws } = getCtx();
  const changes = changesOf(d, pub).length;
  const at = new Date().toISOString();
  const meta: PublishMeta = { publishedBy: who(req), author: d.author, title: d.title, draftId: d.id, kind: d.kind, changes, baseSha: pub.sha, baseVersionId: pub.versionId, at };
  let versionId: string | null = null;
  try {
    const r = await aws.s3.send(new PutObjectCommand({
      ...w.loc, Body: next, ContentType: 'text/yaml; charset=utf-8', Metadata: toS3Metadata(meta),
      ...(pub.etag ? { IfMatch: pub.etag } : { IfNoneMatch: '*' }),
    }));
    versionId = r.VersionId ?? null;
  } catch (e) {
    if (preconditionFailed(e)) throw new HttpError(409, 'stale', 'Someone saved a new version while this one was publishing. Update the draft first.');
    const name = (e as Error).name || 'error';
    return { status: 502, body: { error: 'publish_failed', message: `Couldn't save the new version (S3: ${name}). Nothing changed; your draft is kept.`, detail: (e as Error).message } };
  }
  invalidate('config:raw'); invalidate('cfg:');
  console.log(JSON.stringify({ evt: 'console.publish', actor: meta.publishedBy, at, draftId: d.id, title: d.title, kind: d.kind, beforeSha: pub.sha, afterSha: sha256(next), versionId, baseVersionId: pub.versionId }));
  // The new version is saved; a draft left behind by a failed delete shows as stale and can be discarded.
  await w.store.remove(d).catch((e) => { console.warn(JSON.stringify({ evt: 'console.publish.draft_left', draftId: d.id, error: (e as Error).message })); });
  return ok({
    published: true, mode: 'managed', at, draftId: d.id, title: d.title, kind: d.kind, author: d.author, publishedBy: meta.publishedBy,
    beforeSha: pub.sha, afterSha: sha256(next), changes, versionId, location: `s3://${w.loc.Bucket}/${w.loc.Key}`,
    deploy: {
      note: 'Saved as a new config version. Not running yet: the gateway reads gateway.yaml once at boot from its image, so build it, then deploy it, both from this version on Deployment.',
      commands: ['# keep the laptop copy in step (gateway.yaml.template), from the Admin Center folder:', 'npm --prefix api run pull-config -- --apply'],
    },
  });
}

function render(d: Draft, text: string): string {
  if (d.kind === 'insights') {
    const pub = readEditable(text);
    const x = insightsOf(d, pub);
    return writePolicies(writeTelemetry(text, x.telemetry), x.policies, pub.policies.map(matchKey));
  }
  if (d.kind === 'telemetry') return writeTelemetry(text, telemetryOf(d, readEditable(text)));
  if (d.kind === 'policies') return writePolicies(text, d.policies, d.ids);
  const pub = readEditable(text);
  return writeAutoInclude(writePricing(writeModels(text, d.models), pricingOf(d, pub)), autoIncludeOf(d, pub));
}
/** Top-level blocks a draft can change, for carrying them into the template. */
const blocksOf = (d: Draft): string[] => (d.kind === 'catalog' ? ['models', 'pricing', 'auto_include_builtin_models'] : d.kind === 'telemetry' ? ['telemetry'] : d.kind === 'insights' ? ['telemetry', 'managed'] : ['managed']);
/** Three-way merge of a keyed list (price rows): untouched rows follow theirs, conflicts need a resolution. */
function rebaseKeyed<T>(base: T[], mine: T[], theirs: T[], key: (x: T) => string, prefix: string, res: Record<string, 'mine' | 'theirs'>) {
  const conflicts: Array<{ policy: string; key: string; base: unknown; mine: unknown; theirs: unknown; union: false }> = [];
  const find = (l: T[], k: string) => l.find((x) => key(x) === k);
  const result: T[] = [];
  for (const k of [...new Set([...theirs.map(key), ...mine.map(key)])]) {
    const b = find(base, k), m = find(mine, k), t = find(theirs, k);
    let pick: T | undefined;
    if (same(b, m)) pick = t;
    else if (same(b, t) || same(m, t)) pick = m;
    else if (res[prefix + k] === 'mine') pick = m;
    else if (res[prefix + k] === 'theirs') pick = t;
    else { conflicts.push({ policy: prefix + k, key: prefix + k, base: b ?? null, mine: m ?? null, theirs: t ?? null, union: false }); pick = t; }
    if (pick) result.push(pick);
  }
  return { result, conflicts };
}
