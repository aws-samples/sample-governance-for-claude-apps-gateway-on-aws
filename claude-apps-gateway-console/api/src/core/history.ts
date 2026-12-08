// Config history: S3 object versions of gateway.yaml (content), ECR image tags (built-at, via the
// config hash embedded in the tag) and ECS task-definition revisions (deployed-at).
// Every S3 version and every ECR image is read (both APIs page: 1000 versions, 1000 images per call).
import { ListObjectVersionsCommand, GetObjectCommand, HeadObjectCommand, type ObjectVersion } from '@aws-sdk/client-s3';
import { DescribeImagesCommand, type ImageDetail } from '@aws-sdk/client-ecr';
import { ListTaskDefinitionsCommand, DescribeTaskDefinitionCommand, DescribeServicesCommand } from '@aws-sdk/client-ecs';
import type { Aws } from './aws.js';
import type { Settings } from './env.js';
import { cached, TTL } from './cache.js';
import { sha256, redactYaml, normalize } from './config.js';
import { HttpError } from './http.js';
import { gatewayVersions, versionOf } from './gatewayCheck.js';
import type { PublishMeta } from '../shared/types.js';

/** One image built from a saved version. A config can have several: rebuilds (-r<N>-) and builds on other gateway versions. */
export interface VersionImage {
  tag: string; pushedAt: string | null;
  /** The gateway version in the tag (<version>-<sha12> or <version>-r<N>-<sha12>). */
  gatewayVersion: string | null;
  /** Built on the gateway version the Admin Center is pinned to (what a build makes now). */
  pinned: boolean;
  running: boolean;
}

export interface HistoryEntry {
  versionId: string; uploadedAt: string; size: number; isLatest: boolean; sha256: string; hash12: string;
  /** What Deploy rolls onto by default: the newest image of this version built on the pinned gateway version
   *  (<gateway version>-<sha12>, or <gateway version>-r<N>-<sha12> for a rebuild). Null: not built on the pinned
   *  version, even if `images` has builds on another one. builtAt is when it was pushed. */
  imageTag: string | null; builtAt: string | null; taskDefRevisions: Array<{ revision: number; registeredAt: string }>;
  /** Every image of this version, newest first; any of them can be deployed. */
  images: VersionImage[];
  /** running: an image of this version runs. runningTag: which one (an older build when a rebuild isn't deployed yet). */
  deployedAt: string | null; running: boolean; runningTag: string | null;
  /** Who saved this version from the console, and why (null: uploaded outside the console). */
  saved: PublishMeta | null;
  summary: { models: string[]; availableModels: string[]; allowCidrs: string[]; policies: number; admin: boolean; upstreams: string[] };
}

export function s3Loc(s: Settings) { const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(s.configS3Uri ?? ''); return m ? { Bucket: m[1], Key: m[2] } : null; }

export async function versionText(aws: Aws, s: Settings, versionId: string): Promise<string> {
  const loc = s3Loc(s); if (!loc) throw new Error('CONFIG_S3_URI not set');
  return cached(`cfgver:${versionId}`, TTL.day, async () => {
    try {
      const r = await aws.s3.send(new GetObjectCommand({ ...loc, VersionId: versionId }));
      return (await r.Body?.transformToString('utf-8')) ?? '';
    } catch (e) {
      // A version id that isn't one of gateway.yaml's (malformed, or another object's) is the caller's mistake, not S3's.
      if (/^(NoSuchVersion|InvalidArgument|NoSuchKey)$/.test((e as Error).name ?? '')) throw new HttpError(404, 'version_not_found', 'That isn\'t a saved version of gateway.yaml.');
      throw e;
    }
  });
}

export type { PublishMeta };
// S3 metadata values must be ASCII, so free text is URI-encoded. `console-publish: 1` marks a draft publish,
// which is what pull-config and the laptop deploy guard look for.
export function toS3Metadata(m: PublishMeta): Record<string, string> {
  return {
    ...(m.via === 'import' ? { 'console-import': '1' } : { 'console-publish': '1' }),
    'console-published-by': encodeURIComponent(m.publishedBy), 'console-author': encodeURIComponent(m.author), 'console-title': encodeURIComponent(m.title),
    'console-draft-id': m.draftId, 'console-kind': m.kind, 'console-changes': String(m.changes), 'console-base-sha': m.baseSha,
    'console-base-version': m.baseVersionId ?? '', 'console-at': m.at,
  };
}
export function fromS3Metadata(md: Record<string, string> | undefined): PublishMeta | null {
  if (!md || (md['console-publish'] !== '1' && md['console-import'] !== '1')) return null;
  const dec = (v: string | undefined) => { try { return decodeURIComponent(v ?? ''); } catch { return v ?? ''; } };
  return {
    publishedBy: dec(md['console-published-by']), author: dec(md['console-author']), title: dec(md['console-title']), draftId: md['console-draft-id'] ?? '',
    kind: md['console-kind'] ?? '', changes: Number(md['console-changes'] ?? 0), baseSha: md['console-base-sha'] ?? '',
    baseVersionId: md['console-base-version'] || null, at: md['console-at'] ?? '', ...(md['console-import'] === '1' ? { via: 'import' as const } : {}),
  };
}
/** The console metadata on one version (null: not saved by the console). Versions are immutable, so cache long. */
export async function versionMeta(aws: Aws, s: Settings, versionId: string): Promise<PublishMeta | null> {
  const loc = s3Loc(s); if (!loc) return null;
  return cached(`cfgmeta:${versionId}`, TTL.day, async () => {
    const r = await aws.s3.send(new HeadObjectCommand({ ...loc, VersionId: versionId }));
    return fromS3Metadata(r.Metadata);
  });
}
/** Console publishes, newest first, from the S3 versions of gateway.yaml (managed edit mode's publish log). */
export async function consolePublishes(aws: Aws, s: Settings) {
  const { entries } = await history(aws, s);
  return entries.filter((e) => e.saved && !e.saved.via).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)).map((e) => ({
    at: e.saved!.at || e.uploadedAt, draftId: e.saved!.draftId, title: e.saved!.title, kind: e.saved!.kind, author: e.saved!.author, publishedBy: e.saved!.publishedBy,
    beforeSha: e.saved!.baseSha, afterSha: e.sha256, changes: e.saved!.changes, versionId: e.versionId,
  }));
}

/** Every ECR image of the repository. A repository that doesn't exist yet has none; any other error is an error. */
async function allImages(aws: Aws, repositoryName: string): Promise<ImageDetail[]> {
  const out: ImageDetail[] = [];
  let nextToken: string | undefined;
  try {
    do {
      const r = await aws.ecr.send(new DescribeImagesCommand({ repositoryName, maxResults: 1000, nextToken }));
      out.push(...(r.imageDetails ?? []));
      nextToken = r.nextToken;
    } while (nextToken);
  } catch (e) {
    if ((e as Error).name === 'RepositoryNotFoundException') return [];
    throw e;
  }
  return out;
}
/** Every version of the config object. */
async function allVersions(aws: Aws, loc: { Bucket: string; Key: string }): Promise<ObjectVersion[]> {
  const out: ObjectVersion[] = [];
  let KeyMarker: string | undefined, VersionIdMarker: string | undefined;
  for (;;) {
    const r = await aws.s3.send(new ListObjectVersionsCommand({ Bucket: loc.Bucket, Prefix: loc.Key, KeyMarker, VersionIdMarker }));
    out.push(...(r.Versions ?? []).filter((x) => x.Key === loc.Key));
    if (!r.IsTruncated || (!r.NextKeyMarker && !r.NextVersionIdMarker)) return out;
    KeyMarker = r.NextKeyMarker; VersionIdMarker = r.NextVersionIdMarker;
  }
}
/** `f` over `xs`, at most `n` at a time, results in order. */
async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (next < xs.length) { const i = next++; out[i] = await f(xs[i]); } }));
  return out;
}

export async function history(aws: Aws, s: Settings): Promise<{ entries: HistoryEntry[]; source: string | null; pinnedVersion: string | null }> {
  const loc = s3Loc(s);
  if (!loc) return { entries: [], source: null, pinnedVersion: null };
  return cached('cfg:history', TTL.medium, async () => {
    const svc = await aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] })).catch(() => null);
    const runningTd = svc?.services?.[0]?.taskDefinition ?? '';
    // ECS matches familyPrefix against the whole family name in practice, so take the family from the
    // service's task definition ARN. CloudFormation deregisters superseded revisions, so list INACTIVE too.
    const family = /task-definition\/([^:]+):\d+$/.exec(runningTd)?.[1] ?? null;
    const [vers, images, tds, versions] = await Promise.all([
      allVersions(aws, loc),
      allImages(aws, s.gatewayName),
      (async () => {
        if (!family) return [];
        const [act, inact] = await Promise.all((['ACTIVE', 'INACTIVE'] as const).map((status) => aws.ecs.send(new ListTaskDefinitionsCommand({ familyPrefix: family, status, sort: 'DESC' }))));
        const arns = [...(act.taskDefinitionArns ?? []), ...(inact.taskDefinitionArns ?? [])].slice(0, 25);
        return Promise.all(arns.map(async (a) => { const d = await aws.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: a })); const td = d.taskDefinition!; return { revision: td.revision!, registeredAt: td.registeredAt?.toISOString() ?? '', image: td.containerDefinitions?.find((c) => c.name === 'web')?.image ?? '' }; }));
      })().catch(() => [] as Array<{ revision: number; registeredAt: string; image: string }>),
      gatewayVersions().catch(() => ({ running: null, build: s.gatewayVersion ?? null })),
    ]);
    const pinned = versions.build;
    const runningImage = tds.find((t) => runningTd.endsWith(`:${t.revision}`))?.image ?? '';
    const texts = await mapLimit(vers, 8, (v) => Promise.all([versionText(aws, s, v.VersionId!), versionMeta(aws, s, v.VersionId!).catch(() => null)]));
    const entries: HistoryEntry[] = [];
    for (const [k, v] of vers.entries()) {
      const [text, saved] = texts[k];
      const sha = sha256(text), hash12 = sha.slice(0, 12);
      // Every image of this config (a rebuild or a build on another gateway version adds one), newest first.
      const tagsOf = (i: { imageTags?: string[] }) => (i.imageTags ?? []).filter((t) => t.endsWith(`-${hash12}`));
      const mine = images.filter((i) => tagsOf(i).length > 0)
        .sort((a, b) => (b.imagePushedAt?.getTime() ?? 0) - (a.imagePushedAt?.getTime() ?? 0));
      const imgs: VersionImage[] = mine.flatMap((i) => tagsOf(i).map((tag) => {
        const gv = versionOf(`:${tag}`);
        return { tag, pushedAt: i.imagePushedAt?.toISOString() ?? null, gatewayVersion: gv, pinned: !pinned || gv === pinned, running: runningImage.endsWith(`:${tag}`) };
      }));
      // The default image is one the pinned version built: a config built only on an older gateway counts as not built.
      const def = imgs.find((x) => x.pinned) ?? null;
      const imageTag = def?.tag ?? null;
      const allTags = imgs.map((x) => x.tag);
      const runningTag = imgs.find((x) => x.running)?.tag ?? null;
      const revs = tds.filter((t) => allTags.some((tag) => t.image.endsWith(`:${tag}`))).map((t) => ({ revision: t.revision, registeredAt: t.registeredAt })).sort((a, b) => a.revision - b.revision);
      let summary: HistoryEntry['summary'] = { models: [], availableModels: [], allowCidrs: [], policies: 0, admin: false, upstreams: [] };
      try { const n = normalize(text, 's3'); const base = n.policies.find((p) => p.isCatchAll); summary = { models: n.models.map((m) => `${m.id}→${Object.values(m.upstreamModel)[0]}`), availableModels: (base?.effective.cli.availableModels as string[]) ?? [], allowCidrs: n.accessControl.allow_cidrs, policies: n.policies.length, admin: n.admin.enabled, upstreams: n.upstreams.map((u) => `${u.provider}:${u.region}`) }; } catch { /* unparsable version */ }
      entries.push({ versionId: v.VersionId!, uploadedAt: v.LastModified?.toISOString() ?? '', size: v.Size ?? 0, isLatest: !!v.IsLatest, sha256: sha, hash12, imageTag, builtAt: def?.pushedAt ?? null, taskDefRevisions: revs, deployedAt: revs[0]?.registeredAt ?? null, running: !!runningTag, runningTag, images: imgs, saved, summary });
    }
    // Order by when the config was deployed/built, falling back to upload time.
    entries.sort((a, b) => (b.deployedAt ?? b.builtAt ?? b.images[0]?.pushedAt ?? b.uploadedAt).localeCompare(a.deployedAt ?? a.builtAt ?? a.images[0]?.pushedAt ?? a.uploadedAt));
    return { entries, source: `s3://${loc.Bucket}/${loc.Key}`, pinnedVersion: pinned };
  });
}

/** Minimal line diff (LCS). Fine for configs of a few hundred lines. */
export function lineDiff(a: string, b: string): Array<{ t: ' ' | '+' | '-'; l: string; an?: number; bn?: number }> {
  const A = redactYaml(a).split('\n'), B = redactYaml(b).split('\n');
  const n = A.length, m = B.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: Array<{ t: ' ' | '+' | '-'; l: string; an?: number; bn?: number }> = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: ' ', l: A[i], an: i + 1, bn: j + 1 }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: '-', l: A[i], an: i + 1 }); i++; }
    else { out.push({ t: '+', l: B[j], bn: j + 1 }); j++; }
  }
  while (i < n) { out.push({ t: '-', l: A[i], an: i + 1 }); i++; }
  while (j < m) { out.push({ t: '+', l: B[j], bn: j + 1 }); j++; }
  return out;
}
