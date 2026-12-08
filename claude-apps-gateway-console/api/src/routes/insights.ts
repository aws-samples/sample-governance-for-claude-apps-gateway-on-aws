// Platform › Insights: which native gateway and client settings are on (saved and running),
// whether their data is arriving, and what everyone's client events add up to. Settings change through an
// `insights` draft (routes/drafts.ts), the same check → save → build → deploy flow as any config change.
import { getCtx } from '../core/ctx.js';
import { editMode, isAdmin, ok, parseRange, route, type Route } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { loadRawConfig } from '../core/config.js';
import { readEditable } from '../core/gatewayYaml.js';
import { history, versionText } from '../core/history.js';
import { activitySummary, arriving, isMissingGroup, type Arriving } from '../core/clientEvents.js';
import { INSIGHT_SETTINGS, NEEDS, readInsights, type InsightId, type InsightReading, type InsightSettingId, type InsightStatus, type SettingState } from '../shared/insights.js';

/** The config the gateway runs: the saved version an image of which is deployed (managed editing keeps versions). */
async function runningReading(): Promise<{ reading: InsightReading | null; version: InsightStatus['runningVersion'] }> {
  const { aws, s } = getCtx();
  if (!s.configS3Uri) return { reading: null, version: null };
  return cached('insights:running', TTL.medium, async () => {
    const h = await history(aws, s);
    const run = h.entries.find((e) => e.running);
    if (!run) return { reading: null, version: null };
    const ed = readEditable(await versionText(aws, s, run.versionId));
    return { reading: readInsights(ed.telemetry, ed.policies), version: { versionId: run.versionId, deployedAt: run.deployedAt, latest: run.isLatest } };
  });
}
/** Is a setting on in a reading (Desktop events: anything but "off", with events on). */
const onIn = (r: InsightReading, id: InsightSettingId): boolean => {
  const v = r.values;
  if (id === 'content') return v.contentLocked;
  if (id === 'desktopEvents') return v.events && v.desktopEvents !== 'off';
  return v[id];
};
/** Has this setting's data arrived in the last 24 hours? */
const seen = (id: InsightSettingId, a: Arriving | null): boolean => {
  if (!a) return false;
  if (id === 'events') return a.total > 0;
  if (id === 'clientNames') return a.withClient > 0;
  if (id === 'repositories') return a.withRepo > 0;
  if (id === 'desktopEvents') return a.desktop > 0;
  return true;
};
export function settingState(id: InsightSettingId, saved: InsightReading, running: InsightReading | null, a: Arriving | null): SettingState {
  const sOn = onIn(saved, id), rOn = running ? onIn(running, id) : sOn;
  const sameLevel = id !== 'desktopEvents' || !running || saved.values.desktopEvents === running.values.desktopEvents;
  if (sOn && (!rOn || !sameLevel)) return 'saved';
  if (!sOn && rOn) return 'turningOff';
  if (!sOn) return 'off';
  return seen(id, a) || id === 'content' ? 'on' : 'waiting';
}

export const insightRoutes: Route[] = [
  route('GET', '/insights/status', async (req) => {
    const { aws, s } = getCtx();
    const mode = editMode();
    const [raw, run] = await Promise.all([loadRawConfig(aws, s), runningReading().catch(() => ({ reading: null, version: null }))]);
    const ed = readEditable(raw.text);
    const saved = readInsights(ed.telemetry, ed.policies);
    let a: Arriving | null = null;
    let storage: InsightStatus['storage'] = { ready: true, logGroup: s.clientEventsLogGroup };
    try { a = await arriving(aws, s.clientEventsLogGroup); }
    catch (e) {
      storage = isMissingGroup(e)
        ? { ready: false, logGroup: s.clientEventsLogGroup, reason: `The log group ${s.clientEventsLogGroup} doesn't exist yet: deploy the gateway stack once with the client-events pipeline (cdk/README.md, "Client events").` }
        : { ready: true, logGroup: s.clientEventsLogGroup, reason: `Couldn't read it: ${(e as Error).message}` };
    }
    const running = run.reading;
    const settings = Object.fromEntries(INSIGHT_SETTINGS.map((x) => {
      const state = settingState(x.id, saved, running, a);
      return [x.id, { state, since: state === 'on' || state === 'waiting' ? run.version?.deployedAt ?? null : null }];
    })) as InsightStatus['settings'];
    const live = running ?? saved;
    const insights = Object.fromEntries((Object.keys(NEEDS) as InsightId[]).map((id) => {
      const missing = NEEDS[id].filter((k) => !onIn(live, k));
      return [id, { ready: storage.ready && missing.length === 0, missing }];
    })) as InsightStatus['insights'];
    const admin = isAdmin(req);
    const body: InsightStatus = {
      editable: admin && mode !== 'off' && storage.ready,
      ...(!admin ? { editableReason: 'Only the admin changes these.' } : mode === 'off' ? { editableReason: 'Configuration editing is off (CONSOLE_MANAGED_EDITING=false). Set these in gateway.yaml and redeploy the gateway.' } : !storage.ready ? { editableReason: storage.reason } : {}),
      storage, saved, running, runningVersion: run.version, settings, arriving: a, insights,
    };
    return ok(body);
  }),
  // Everyone's client events in the range, aggregated: by client and version, tools, errors. Totals only, no person.
  route('GET', '/insights/summary', async (req) => {
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    try { return ok({ available: true, ...(await activitySummary(aws, s.clientEventsLogGroup, from, to)) }); }
    catch (e) { if (isMissingGroup(e)) return ok({ available: false, reason: 'not_ready' }); throw e; }
  }),
];
