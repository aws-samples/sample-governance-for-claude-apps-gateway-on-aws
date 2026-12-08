// pull-config: bring the config blocks the console manages from the latest saved S3 version of gateway.yaml
// into the gateway's gateway.yaml.template (deploys stamp from it) and the stamped cdk/gateway.yaml.
//
// "Base" is the saved version the local files last matched: the version recorded in .console-pull.json, or else
// the first version before the run of console publishes. A block is carried only when the console changed it
// (base ≠ latest) and the local block still equals base; a block edited by hand since is refused, per block.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { topBlock } from './gatewayYaml.js';
import { lineDiff } from './history.js';
import type { S3Like } from './drafts.js';

export const PULL_BLOCKS = ['managed', 'models', 'pricing', 'telemetry', 'auto_include_builtin_models'] as const;
export const GROUPS_CLAIM = 'oidc.groups_claim';
export const MARKER = '.console-pull.json';
export interface BlockResult { block: string; status: 'unchanged' | 'current' | 'updated' | 'conflict'; reason?: string }

const TOKEN = /@@[A-Z_]+@@/;
/** Line range [start, end) of a top-level block (same rule as gatewayYaml's blockRange). */
function range(lines: string[], key: string): [number, number] | null {
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (start < 0) return null;
  let next = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^[A-Za-z_][\w-]*\s*:/.test(lines[i])) { next = i; break; }
  let end = next;
  while (end > start + 1 && (/^\s*$/.test(lines[end - 1]) || /^#/.test(lines[end - 1]))) end--;
  return [start, end];
}
function replaceBlock(text: string, key: string, block: string | null): string {
  const lines = text.split('\n'); const r = range(lines, key);
  if (!r) {
    if (block === null) return text;
    // Added by the console: append, keeping one blank line before it and the file's final newline.
    const body = text.replace(/\n*$/, '');
    return `${body}\n\n${block}\n`;
  }
  return [...lines.slice(0, r[0]), ...(block === null ? [] : block.split('\n')), ...lines.slice(r[1])].join('\n');
}
/** The `groups_claim:` line inside the top-level oidc block (the block has @@TOKEN@@s, so only this line moves). */
function claimLine(text: string): { line: string | null; at: number; oidcAt: number } {
  const lines = text.split('\n'); const r = range(lines, 'oidc');
  if (!r) return { line: null, at: -1, oidcAt: -1 };
  for (let i = r[0] + 1; i < r[1]; i++) if (/^\s+groups_claim\s*:/.test(lines[i])) return { line: lines[i], at: i, oidcAt: r[0] };
  return { line: null, at: -1, oidcAt: r[0] };
}
function setClaim(text: string, line: string | null): string {
  const lines = text.split('\n'); const c = claimLine(text);
  if (c.at >= 0) { if (line === null) lines.splice(c.at, 1); else lines[c.at] = line; }
  else if (line !== null && c.oidcAt >= 0) lines.splice(c.oidcAt + 1, 0, line);
  return lines.join('\n');
}

/** Carry each managed block from `latest` into `local`, given the `base` version `local` last matched. */
export function pullBlocks(local: string, base: string, latest: string): { text: string; results: BlockResult[] } {
  let text = local; const results: BlockResult[] = [];
  for (const k of PULL_BLOCKS) {
    const l = topBlock(text, k), b = topBlock(base, k), n = topBlock(latest, k);
    if (b === n) { results.push({ block: k, status: 'unchanged' }); continue; }
    if (l === n) { results.push({ block: k, status: 'current' }); continue; }
    if (l !== b) { results.push({ block: k, status: 'conflict', reason: `The local ${k}: block was edited since the saved version it matched, so it isn't overwritten. Copy the block from the saved version by hand, then run pull-config again.` }); continue; }
    if (l !== null && TOKEN.test(l)) { results.push({ block: k, status: 'conflict', reason: `The local ${k}: block has @@TOKEN@@ placeholders; copy the change by hand.` }); continue; }
    text = replaceBlock(text, k, n); results.push({ block: k, status: 'updated' });
  }
  const lc = claimLine(text), bc = claimLine(base), nc = claimLine(latest);
  if (bc.line === nc.line) results.push({ block: GROUPS_CLAIM, status: 'unchanged' });
  else if (lc.line === nc.line) results.push({ block: GROUPS_CLAIM, status: 'current' });
  else if (lc.line !== bc.line || lc.oidcAt < 0) results.push({ block: GROUPS_CLAIM, status: 'conflict', reason: lc.oidcAt < 0 ? 'The local file has no oidc: block.' : 'The local oidc.groups_claim line was edited since the saved version it matched; change it by hand.' });
  else { text = setClaim(text, nc.line); results.push({ block: GROUPS_CLAIM, status: 'updated' }); }
  return { text, results };
}

interface Head { versionId: string; meta: Record<string, string> }
async function head(s3: S3Like, loc: { Bucket: string; Key: string }, versionId?: string): Promise<Head> {
  const r = await s3.send(new HeadObjectCommand({ ...loc, ...(versionId ? { VersionId: versionId } : {}) })) as { VersionId?: string; Metadata?: Record<string, string> };
  return { versionId: r.VersionId ?? '', meta: r.Metadata ?? {} };
}
async function body(s3: S3Like, loc: { Bucket: string; Key: string }, versionId: string): Promise<string> {
  const r = await s3.send(new GetObjectCommand({ ...loc, VersionId: versionId })) as { Body?: { transformToString(e?: string): Promise<string> } };
  return (await r.Body?.transformToString('utf-8')) ?? '';
}
const dec = (v: string | undefined) => { try { return decodeURIComponent(v ?? ''); } catch { return v ?? ''; } };

export interface PullOptions { s3: S3Like; loc: { Bucket: string; Key: string }; templateFile: string; configFile?: string | null; apply: boolean; log?: (line: string) => void }
export interface PullOutcome { status: 'nothing' | 'already' | 'planned' | 'applied' | 'conflicts'; latest: string | null; base: string | null; files: Array<{ file: string; results: BlockResult[]; changed: boolean }> }

/** Plan (and with apply, write) the pull. Exit codes for the CLI: 0 nothing/already/planned/applied, 2 conflicts. */
export async function runPull(o: PullOptions): Promise<PullOutcome> {
  const log = o.log ?? (() => undefined);
  const markerFile = path.join(path.dirname(o.templateFile), MARKER);
  const marker = await readFile(markerFile, 'utf8').then((t) => JSON.parse(t) as { versionId?: string }).catch(() => null);
  const latest = await head(o.s3, o.loc);
  if (marker?.versionId === latest.versionId) { log(`Already pulled: ${latest.versionId} is the latest saved version.`); return { status: 'already', latest: latest.versionId, base: marker.versionId ?? null, files: [] }; }
  if (latest.meta['console-publish'] !== '1') { log(`Nothing to pull: the latest saved version (${latest.versionId}) wasn't published from the Admin Center.`); return { status: 'nothing', latest: latest.versionId, base: null, files: [] }; }
  // Base: what the local files last matched. Walk back through console publishes when there's no marker.
  let base = marker?.versionId ?? null;
  if (!base) {
    let v = latest;
    for (let i = 0; i < 100 && v.meta['console-publish'] === '1' && v.meta['console-base-version']; i++) v = await head(o.s3, o.loc, v.meta['console-base-version']);
    base = v.versionId;
  }
  const [baseText, latestText] = await Promise.all([body(o.s3, o.loc, base), body(o.s3, o.loc, latest.versionId)]);
  log(`Latest saved version ${latest.versionId}: "${dec(latest.meta['console-title'])}" by ${dec(latest.meta['console-published-by'])}${latest.meta['console-at'] ? ` at ${latest.meta['console-at']}` : ''}`);
  log(`Local files last matched ${base}${marker?.versionId ? ` (${MARKER})` : ''}.`);
  const files: PullOutcome['files'] = [];
  for (const f of [o.templateFile, ...(o.configFile ? [o.configFile] : [])]) {
    const before = await readFile(f, 'utf8');
    const { text, results } = pullBlocks(before, baseText, latestText);
    files.push({ file: f, results, changed: text !== before });
    log(`\n${f}`);
    for (const r of results) if (r.status !== 'unchanged') log(`  ${r.status.padEnd(8)} ${r.block}${r.reason ? `: ${r.reason}` : ''}`);
    if (text !== before) for (const l of lineDiff(before, text)) if (l.t !== ' ') log(`  ${l.t} ${l.l}`);
    if (o.apply && text !== before) await writeFile(f, text);
  }
  const conflicts = files.some((f) => f.results.some((r) => r.status === 'conflict'));
  if (conflicts) { log('\nSome blocks were refused (above). Nothing is marked as pulled, so laptop deploys still refuse.'); return { status: 'conflicts', latest: latest.versionId, base, files }; }
  if (!o.apply) { log('\nDry run. Re-run with --apply to write these changes.'); return { status: 'planned', latest: latest.versionId, base, files }; }
  await writeFile(markerFile, JSON.stringify({ versionId: latest.versionId, sha256: createHashHex(latestText), pulledAt: new Date().toISOString(), source: `s3://${o.loc.Bucket}/${o.loc.Key}` }, null, 2) + '\n');
  log(`\nPulled ${latest.versionId}. Recorded in ${markerFile}. Deploy from the gateway's cdk folder as usual.`);
  return { status: 'applied', latest: latest.versionId, base, files };
}
const createHashHex = (t: string) => createHash('sha256').update(t).digest('hex');
