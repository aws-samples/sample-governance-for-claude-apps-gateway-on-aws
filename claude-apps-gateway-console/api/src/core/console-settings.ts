// Console-owned settings the admin changes in the console (not gateway config): today, the monthly spend cap
// new people get when they're invited. Stored next to gateway.yaml in the versioned config bucket
// (console/settings.json), so every change keeps history; on the local dev server, in <console>/.local.
// The starting value comes from the deploy (CONSOLE_DEFAULT_MONTHLY_CAP_USD) until someone saves one.
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getCtx } from './ctx.js';
import { cached, invalidate, TTL } from './cache.js';

export interface ConsoleSettings {
  /** Monthly cap (USD) applied to each person the console invites. null = invite without a cap. */
  defaultMonthlyCapUsd: number | null;
  updatedAt: string | null;
  updatedBy: string | null;
}
const KEY = 'console/settings.json';

function fromEnv(): ConsoleSettings {
  const raw = process.env.CONSOLE_DEFAULT_MONTHLY_CAP_USD;
  const n = raw === undefined || raw === '' || raw === 'none' ? null : Number(raw);
  return { defaultMonthlyCapUsd: n !== null && Number.isFinite(n) && n >= 0 ? n : null, updatedAt: null, updatedBy: null };
}
function where(): { bucket: string } | { file: string } | null {
  const { s } = getCtx();
  const m = s.configS3Uri ? /^s3:\/\/([^/]+)\//.exec(s.configS3Uri) : null;
  if (m) return { bucket: m[1] };
  if (s.localDir) return { file: path.join(s.localDir, 'console-settings.json') };
  return null;
}

export async function getConsoleSettings(): Promise<ConsoleSettings> {
  return cached('console:settings', TTL.short, async () => {
    const { aws } = getCtx();
    const w = where();
    try {
      if (w && 'bucket' in w) {
        const r = await aws.s3.send(new GetObjectCommand({ Bucket: w.bucket, Key: KEY }));
        return { ...fromEnv(), ...(JSON.parse(await r.Body!.transformToString()) as Partial<ConsoleSettings>) };
      }
      if (w && 'file' in w) return { ...fromEnv(), ...(JSON.parse(await readFile(w.file, 'utf8')) as Partial<ConsoleSettings>) };
    } catch { /* not saved yet: the deploy's value */ }
    return fromEnv();
  });
}

export async function saveConsoleSettings(patch: Partial<Pick<ConsoleSettings, 'defaultMonthlyCapUsd'>>, actor: string): Promise<ConsoleSettings> {
  const { aws } = getCtx();
  const next: ConsoleSettings = { ...(await getConsoleSettings()), ...patch, updatedAt: new Date().toISOString(), updatedBy: actor };
  const body = JSON.stringify(next, null, 2);
  const w = where();
  if (!w) throw new Error('No place to save Admin Center settings (set CONFIG_S3_URI, or run the dev server in edit mode).');
  if ('bucket' in w) await aws.s3.send(new PutObjectCommand({ Bucket: w.bucket, Key: KEY, Body: body, ContentType: 'application/json' }));
  else { await mkdir(path.dirname(w.file), { recursive: true }); await writeFile(w.file, body); }
  invalidate('console:settings');
  return next;
}
