import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { ListTasksCommand, DescribeServicesCommand, DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { getCtx } from '../core/ctx.js';
import { loadConfig } from '../core/config.js';
import { ok, notFound, route, q1, editMode, type Route } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { recentEvents } from '../core/logs.js';
import { history, versionText, lineDiff } from '../core/history.js';
import { redactYaml } from '../core/config.js';
import { desktopPreview, claudeCodePreview, accessLists, desktopSessions, modelRulesExact } from '../core/derive.js';
import { gatewayVersions } from '../core/gatewayCheck.js';
import { PROPAGATION } from '../core/propagation.js';
import type { ConfigIntegrity, Meta, SavedState } from '../shared/types.js';
import { readFile } from 'node:fs/promises';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { invalidate } from '../core/cache.js';
import { sha256 } from '../core/config.js';
import { s3Loc, toS3Metadata } from '../core/history.js';
import { preconditionFailed } from '../core/drafts.js';
import { groupMatchMode } from './users.js';

export async function stackOutputs(): Promise<Record<string, string>> {
  const { aws, s } = getCtx();
  return cached('cfn:outputs', TTL.long, async () => {
    const r = await aws.cfn.send(new DescribeStacksCommand({ StackName: s.gatewayStackName }));
    return Object.fromEntries((r.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
  });
}

export async function accountId(): Promise<string> {
  const { aws, s } = getCtx();
  return cached('account', TTL.day, async () => {
    const r = await aws.cfn.send(new DescribeStacksCommand({ StackName: s.gatewayStackName }));
    return r.Stacks?.[0]?.StackId?.split(':')[4] ?? 'unknown';
  });
}

/**
 * Is the running gateway built from the saved gateway.yaml?
 * The gateway's own `config.load` sha256 is taken AFTER ${VAR} secret expansion, so it cannot be
 * reproduced from the saved file. The repo's build convention tags the image
 * `<claudeVersion>-<first 12 hex of sha256(gateway.yaml)>`, so the image tag of the running task
 * definition is the verifiable link. We also surface the config.load SHAs for operators.
 */
export async function integrity(): Promise<ConfigIntegrity> {
  const { aws, s } = getCtx();
  const [cfg, events, running, svc] = await Promise.all([
    loadConfig(aws, s),
    recentEvents(aws, s.logGroup, 24 * 60, 500),
    cached('ecs:running-tasks', TTL.short, async () => {
      const r = await aws.ecs.send(new ListTasksCommand({ cluster: s.gatewayName, serviceName: s.gatewayName, desiredStatus: 'RUNNING' }));
      return (r.taskArns ?? []).map((a) => a.split('/').pop()!);
    }),
    cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] }))),
  ]);
  const tdArn = svc.services?.[0]?.taskDefinition;
  const td = tdArn ? await cached('ecs:td:' + tdArn, TTL.long, () => aws.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: tdArn }))) : null;
  const image = td?.taskDefinition?.containerDefinitions?.find((c) => c.name === 'web')?.image ?? null;
  const tag = image?.split(':').pop() ?? null;
  const tagHash = tag ? /-([0-9a-f]{12})$/.exec(tag)?.[1] ?? null : null;
  const loads = events.filter((e) => e.evt === 'config.load' && e.sha256).slice(0, Math.max(running.length, 1));
  const tasks = loads.map((e, i) => ({ taskId: running[i] ?? 'recent', sha256: String(e.sha256), loadedAt: e.ts }));
  let status: ConfigIntegrity['status'] = 'unknown';
  if (cfg.sha256 && tagHash) status = cfg.sha256.startsWith(tagHash) ? 'match' : 'drift';
  return {
    savedSha256: cfg.sha256, tasks, status,
    runningImage: image, runningTagHash: tagHash,
    method: tagHash ? 'image-tag' : 'none',
    note: 'config.load sha256 is computed after secret expansion and cannot be reproduced from the saved file; verification uses the config hash embedded in the image tag.',
  } as ConfigIntegrity;
}

/**
 * The saved config (latest S3 version of gateway.yaml) against what runs.
 * - ahead: saved versions newer than the running one (published, not built/deployed yet)
 * - match: the latest saved version is what runs
 * - outside: the running image's config hash isn't any saved version (deployed outside the console)
 */
export async function savedState(): Promise<SavedState> {
  const { aws, s } = getCtx();
  const [h, integ] = await Promise.all([history(aws, s), integrity()]);
  const latest = h.entries.find((e) => e.isLatest) ?? null;
  const tagHash = integ.runningTagHash;
  // The most recent upload whose content built the running image (the same content can be uploaded twice).
  const run = tagHash ? h.entries.filter((e) => e.hash12 === tagHash).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0] ?? null : null;
  let status: SavedState['status'] = 'unknown', ahead = 0;
  if (latest && tagHash) {
    if (!run) status = 'outside';
    else if (latest.hash12 === tagHash) status = 'match';
    else { status = 'ahead'; ahead = h.entries.filter((e) => e.uploadedAt > run.uploadedAt && e.hash12 !== tagHash).length; }
  }
  const tag = integ.runningImage?.split(':').pop() ?? null;
  let imp: SavedState['import'] = { available: false };
  if (status === 'outside') {
    if (editMode() !== 'managed') imp = { available: false, reason: 'Import runs from the Admin Center on the laptop that built the running image, in managed editing (CONSOLE_EDIT_MODE=managed).' };
    else if (!s.configFile) imp = { available: false, reason: 'Set GATEWAY_CONFIG_FILE to the gateway.yaml the running image was built from.' };
    else {
      const local = await readFile(s.configFile, 'utf8').then(sha256).catch(() => null);
      imp = !local ? { available: false, reason: `Couldn't read ${s.configFile}.` }
        : local.slice(0, 12) !== tagHash ? { available: false, reason: `The local gateway.yaml (${local.slice(0, 12)}) isn't the file the running image was built from (${tagHash}).` }
        : { available: true, file: s.configFile };
    }
  }
  return {
    status, ahead,
    latest: latest ? { versionId: latest.versionId, hash12: latest.hash12, uploadedAt: latest.uploadedAt, saved: latest.saved } : null,
    running: { tag, hash12: tagHash, versionId: run?.versionId ?? null },
    import: imp,
  };
}

/** Managed editing only: save the running image's config (the local file it was built from) as a new S3 version. */
export const configWriteRoutes: Route[] = [
  route('POST', '/config/import', async (req) => {
    const { aws, s } = getCtx();
    invalidate('cfg:'); invalidate('config:raw');
    const st = await savedState();
    if (!st.import.available) return { status: 409, body: { error: 'import_unavailable', message: st.status === 'outside' ? st.import.reason : 'The running config is already a saved version.' } };
    const loc = s3Loc(s)!;
    const text = await readFile(s.configFile!, 'utf8');
    const latest = st.latest!;
    const at = new Date().toISOString(), by = String(req.claims.email ?? 'unknown');
    const head = await aws.s3.send(new HeadObjectCommand(loc));
    try {
      const r = await aws.s3.send(new PutObjectCommand({
        ...loc, Body: text, ContentType: 'text/yaml; charset=utf-8', IfMatch: head.ETag,
        Metadata: { ...toS3Metadata({ via: 'import', publishedBy: by, author: by, title: `Imported running config ${st.running.tag ?? ''}`.trim(), draftId: '', kind: 'import', changes: 0, baseSha: '', baseVersionId: latest.versionId, at }), ...(st.running.tag ? { 'image-tag': st.running.tag } : {}) },
      }));
      invalidate('cfg:'); invalidate('config:raw');
      console.log(JSON.stringify({ evt: 'console.import', actor: by, at, versionId: r.VersionId ?? null, sha: sha256(text), imageTag: st.running.tag }));
      return ok({ imported: true, versionId: r.VersionId ?? null, hash12: sha256(text).slice(0, 12) });
    } catch (e) {
      if (preconditionFailed(e)) return { status: 409, body: { error: 'stale', message: 'A new version was saved meanwhile. Reload Deployment and try again.' } };
      return { status: 502, body: { error: 'import_failed', message: `Couldn't save the version (S3: ${(e as Error).name || 'error'}). Nothing changed.` } };
    }
  }),
];

export const configRoutes: Route[] = [
  route('GET', '/config/state', async () => ok(await savedState())),
  route('GET', '/meta', async (req) => {
    const { s, aws } = getCtx();
    const [acct, cfg, versions] = await Promise.all([accountId(), loadConfig(aws, s), gatewayVersions()]);
    const svc = await cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] })));
    const image = svc.services?.[0]?.taskDefinition;
    const meta: Meta = {
      account: acct, region: s.region, gatewayName: s.gatewayName, gatewayPublicUrl: s.gatewayPublicUrl,
      gatewayVersion: versions.running, buildVersion: versions.build, stackName: s.gatewayStackName, readOnly: editMode() === 'off', editMode: editMode(),
      viewerIp: req.viewerIp, configSource: cfg.source, generatedAt: new Date().toISOString(),
      consoleSession: s.consoleSession ?? null,
      groupMatch: groupMatchMode(cfg),
    };
    return ok({ ...meta, taskDefinition: image });
  }),
  route('GET', '/meta/stack-outputs', async () => ok(await stackOutputs())),
  route('GET', '/config', async () => { const { aws, s } = getCtx(); return ok({ ...(await loadConfig(aws, s)), propagation: PROPAGATION }); }),
  route('GET', '/config/integrity', async () => ok(await integrity())),
  route('GET', '/config/history', async () => { const { aws, s } = getCtx(); return ok(await history(aws, s)); }),
  route('GET', '/config/history/:versionId', async (_r, p) => {
    const { aws, s } = getCtx();
    const text = await versionText(aws, s, p.versionId);
    return ok({ versionId: p.versionId, redacted: true, yaml: redactYaml(text) });
  }),
  route('GET', '/config/diff', async (req) => {
    const { aws, s } = getCtx();
    const a = q1(req.query, 'a'), b = q1(req.query, 'b');
    if (!a || !b) return { status: 400, body: { error: 'bad_request', message: 'a and b version ids are required' } };
    const [ta, tb] = await Promise.all([versionText(aws, s, a), versionText(aws, s, b)]);
    const lines = lineDiff(ta, tb);
    return ok({ a, b, added: lines.filter((l) => l.t === '+').length, removed: lines.filter((l) => l.t === '-').length, lines });
  }),
  route('GET', '/policies', async () => { const { aws, s } = getCtx(); return ok((await loadConfig(aws, s)).policies); }),
  // Previews describe what the RUNNING gateway serves (its version decides 1M marks, denied models, Desktop sessions).
  route('GET', '/policies/:i/desktop-preview', async (_r, p) => {
    const { aws, s } = getCtx(); const [cfg, v] = await Promise.all([loadConfig(aws, s), gatewayVersions()]); const pol = cfg.policies[Number(p.i)];
    if (!pol) return notFound('policy');
    const body = desktopPreview(cfg, pol, v.running);
    return ok({ policyIndex: pol.index, optedIn: body !== null, derived: true, approximate: !modelRulesExact(cfg, pol.effective.cli), gatewayVersion: v.running, body });
  }),
  route('GET', '/policies/:i/claude-code-preview', async (_r, p) => {
    const { aws, s } = getCtx(); const [cfg, v] = await Promise.all([loadConfig(aws, s), gatewayVersions()]); const pol = cfg.policies[Number(p.i)];
    if (!pol) return notFound('policy');
    return ok({ policyIndex: pol.index, derived: true, gatewayVersion: v.running, desktopSessions: desktopSessions(pol, v.running), ...(v.build && v.build !== v.running ? { nextBuild: { gatewayVersion: v.build, desktopSessions: desktopSessions(pol, v.build) } } : {}), body: claudeCodePreview(cfg, pol) });
  }),
  route('GET', '/policies/:i/access-lists', async (_r, p) => {
    const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s); const pol = cfg.policies[Number(p.i)];
    if (!pol) return notFound('policy');
    return ok(accessLists(cfg, pol));
  }),
];
