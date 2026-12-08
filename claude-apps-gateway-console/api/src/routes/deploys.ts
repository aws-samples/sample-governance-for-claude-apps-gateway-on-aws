// Deploy routes (core/deploys.ts):
//   GET  /deploys            whether the console can deploy, the gateway stack's latest update (steps, tasks,
//                            outcome) and recent console deploys. Everyone with console access.
//   POST /deploys            { versionId, imageTag? } roll the gateway onto that saved version's image (imageTag: one
//                            of its images; default: its newest on the pinned gateway version). Admin, managed editing.
//                            202 with the status; 409 deploy_in_progress / already_running / not_built; 404 image_not_found.
import { HttpError, ok, route, type Route } from '../core/http.js';
import { deployStatus, startDeploy } from '../core/deploys.js';

export const deployReadRoutes: Route[] = [
  route('GET', '/deploys', async () => ok(await deployStatus())),
];
export const deployWriteRoutes: Route[] = [
  route('POST', '/deploys', async (req) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const versionId = typeof b.versionId === 'string' ? b.versionId : '';
    if (!versionId) throw new HttpError(400, 'bad_request', 'versionId is required.');
    if (b.imageTag !== undefined && typeof b.imageTag !== 'string') throw new HttpError(400, 'bad_request', 'imageTag must be a string.');
    const r = await startDeploy(versionId, req.access?.email ?? String(req.claims.email ?? 'unknown'), b.imageTag as string | undefined);
    return { status: 202, body: r };
  }),
];
