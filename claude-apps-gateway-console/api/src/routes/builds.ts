// Builds: build the image for a saved version of gateway.yaml and follow it. Reads are always served (the
// state lives in the build runner, so leaving the page loses nothing); starting a build is a write (managed editing).
import { getCtx } from '../core/ctx.js';
import { HttpError, ok, route, type Req, type Route } from '../core/http.js';
import { history } from '../core/history.js';
import { manualDeploy } from '../core/deploys.js';
import { invalidate } from '../core/cache.js';
import { buildRunner, buildsUnavailableReason, describeJob, runningJob, startBuild, type BuildJob } from '../core/builds.js';

type Summary = Pick<BuildJob, 'id' | 'runner' | 'status' | 'versionId' | 'startedBy' | 'startedAt' | 'endedAt' | 'logUrl'>;
const summary = (j: { id: string; status: BuildJob['status']; env: Record<string, string>; startedAt: string; endedAt: string | null; logUrl: string | null }, runner: BuildJob['runner']): Summary =>
  ({ id: j.id, runner, status: j.status, versionId: j.env.CONFIG_VERSION_ID || null, startedBy: j.env.STARTED_BY || null, startedAt: j.startedAt, endedAt: j.endedAt, logUrl: j.logUrl });

/** The same roll the console's Deploy does, as aws CLI commands (no CDK, no .env), for a laptop or CI. */
export function deployCommand(tag: string): string[] { return manualDeploy(tag); }
const withDeploy = (j: BuildJob) => ({ ...j, deploy: j.tag && (j.outcome === 'built' || j.outcome === 'exists') ? { tag: j.tag, commands: deployCommand(j.tag) } : null });

export const buildReadRoutes: Route[] = [
  route('GET', '/builds', async () => {
    const r = buildRunner();
    if (!r) return ok({ available: false, reason: buildsUnavailableReason(), runner: null, current: null, recent: [] });
    const recent = (await r.recent(20)).filter((j) => j.env.MODE !== 'check');
    const busy = await runningJob(r);
    return ok({ available: true, runner: r.kind, current: busy ? withDeploy(await describeJob(r, busy)) : null, recent: recent.map((j) => summary(j, r.kind)) });
  }),
  // The latest build of one saved version, with its steps and log (null: never built from the console).
  // `deploy` is there for any version whose image exists (built here or elsewhere), so Deploy works without a console build.
  route('GET', '/builds/version/:versionId', async (_req, p) => {
    const { aws, s } = getCtx();
    const entry = (await history(aws, s)).entries.find((e) => e.versionId === p.versionId);
    const builtDeploy = entry?.imageTag ? { tag: entry.imageTag, commands: deployCommand(entry.imageTag) } : null;
    const r = buildRunner();
    if (!r) return ok({ available: false, reason: buildsUnavailableReason(), job: null, deploy: builtDeploy });
    const j = (await r.recent(20)).find((x) => x.env.MODE !== 'check' && x.env.CONFIG_VERSION_ID === p.versionId);
    const job = j ? withDeploy(await describeJob(r, j)) : null;
    // A build just finished but History (cached) doesn't know the image yet: drop the cache so the next read links it.
    const fresh = !!job?.tag && (job.outcome === 'built' || job.outcome === 'exists') && entry?.imageTag !== job.tag;
    if (fresh) invalidate('cfg:');
    return ok({ available: true, job, deploy: job?.deploy ?? builtDeploy, historyStale: fresh });
  }),
  route('GET', '/builds/:id', async (_req, p) => {
    const r = buildRunner();
    if (!r) throw new HttpError(404, 'build_not_found');
    const j = await r.get(p.id);
    if (!j) throw new HttpError(404, 'build_not_found');
    return ok(withDeploy(await describeJob(r, j)));
  }),
];

export const buildWriteRoutes: Route[] = [
  route('POST', '/builds', async (req: Req) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const versionId = typeof b.versionId === 'string' ? b.versionId : '';
    if (!versionId) throw new HttpError(400, 'bad_request', 'versionId is required.');
    const { aws, s } = getCtx();
    const h = await history(aws, s);
    const entry = h.entries.find((e) => e.versionId === versionId);
    if (!entry) throw new HttpError(404, 'version_not_found', 'That isn\'t a saved version of gateway.yaml.');
    const rebuild = b.rebuild === true;
    if (rebuild && !entry.imageTag) throw new HttpError(409, 'not_built', 'This version has no image yet: build it first.');
    const job = await startBuild(versionId, String(req.claims.email ?? 'unknown'), { rebuild });
    return { status: 202, body: withDeploy(job) };
  }),
];
