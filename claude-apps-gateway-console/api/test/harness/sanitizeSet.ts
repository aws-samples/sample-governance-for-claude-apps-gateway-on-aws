// Sanitize a whole fixture set at once (see sanitize.ts), keeping what the tests derive from it in step:
//  - values with no shape of their own (app client ids, email domains) are collected over every file first;
//  - recorded AWS answers keep only the gateway's own resources (prune.ts);
//  - the saved gateway.yaml's sha256 changes with its text, so the old hash (and its 12-hex image-tag prefix) is
//    replaced by the new one everywhere (config integrity, history, image tags);
//  - _meta.json sha256 per route is recomputed from the sanitized responses, and shapes.json is re-sorted.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { collect, emptyFound, pairsFromSettings, sanitize } from './sanitize.js';
import { ownFrom, pruneClient } from './prune.js';
import { stripVolatile } from './shape.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Bodies of every recorded S3 GetObject, in file order. */
function s3Bodies(s3Json: string | undefined): string[] {
  if (!s3Json) return [];
  return Object.values(JSON.parse(s3Json) as Record<string, { body?: unknown }>).map((o) => (typeof o?.body === 'string' ? o.body : '')).filter((b) => b);
}

/**
 * `files`: absolute path → text. Fixture files are those under `fixturesDir`; anything else (test sources) is
 * sanitized with the same mapping so tests that name a recorded value still match it. Returns the changed files only.
 */
export function sanitizeFixtureSet(files: Map<string, string>, fixturesDir: string): Map<string, string> {
  const rel = (p: string) => path.relative(fixturesDir, p);
  const at = (r: string) => [...files.keys()].find((p) => rel(p) === r);
  const metaPath = at('_meta.json');
  const settings = metaPath ? (JSON.parse(files.get(metaPath)!) as { settingsUsed?: Record<string, string> }).settingsUsed ?? {} : {};
  const pairs = pairsFromSettings(settings);

  const isFixture = (p: string) => !rel(p).startsWith('..');
  const found = emptyFound();
  for (const [p, text] of files) collect(pairs.reduce((t, [a, b]) => t.split(a).join(b), text), found, isFixture(p));

  const out = new Map<string, string>();
  for (const [p, text] of files) out.set(p, sanitize(text, { pairs, found, ips: isFixture(p) ? 'all' : 'found' }));
  // Other projects' resources in the recording account (prune.ts). The responses were built from the answers the
  // recorder had already pruned; this keeps the recorded answers to the same.
  const answers = (r: string) => { const p = at(path.join('aws', r)); return p ? (JSON.parse(out.get(p)!) as Record<string, unknown>) : undefined; };
  const stack = Object.values(answers('cfn.json') ?? {}).map((v) => (v as { Stacks?: Array<Record<string, unknown>> }).Stacks?.[0]).find((s) => s?.StackName === settings.gatewayStackName);
  const lbs = (answers('elb.json')?.['DescribeLoadBalancersCommand:{}'] as { LoadBalancers?: Array<Record<string, unknown>> } | undefined)?.LoadBalancers;
  const yamlPath = at('gateway.yaml');
  const own = ownFrom({ stack, loadBalancers: lbs, gatewayName: settings.gatewayName, gatewayYaml: yamlPath ? out.get(yamlPath) : '' });
  for (const [p, text] of out) {
    const r = rel(p);
    if (path.dirname(r) !== 'aws' || !r.endsWith('.json') || r === path.join('aws', 'insights.json')) continue;
    const pruned = JSON.stringify(pruneClient(path.basename(r, '.json'), JSON.parse(text) as Record<string, unknown>, own), null, 2) + '\n';
    if (pruned !== JSON.stringify(JSON.parse(text), null, 2) + '\n') out.set(p, pruned);
  }

  // Saved-config hashes follow the saved config's text.
  const s3Path = at(path.join('aws', 's3.json'));
  const before = s3Bodies(s3Path ? files.get(s3Path) : undefined);
  const after = s3Bodies(s3Path ? out.get(s3Path) : undefined);
  const remap: Array<[string, string]> = [];
  before.forEach((b, i) => { const x = sha(b), y = after[i] !== undefined ? sha(after[i]) : x; if (x !== y && !remap.some(([o]) => o === x)) remap.push([x, y]); });
  if (remap.length) {
    for (const [p, text] of out) {
      let t = text;
      for (const [x, y] of remap) t = t.split(x).join(y);
      for (const [x, y] of remap) t = t.split(x.slice(0, 12)).join(y.slice(0, 12));
      out.set(p, t);
    }
  }

  // Per-route hashes and key paths, from the sanitized responses.
  if (metaPath) {
    const meta = JSON.parse(out.get(metaPath)!) as { sha256?: Record<string, string> };
    for (const slug of Object.keys(meta.sha256 ?? {})) {
      const r = at(path.join('responses', `${slug}.json`));
      if (r) meta.sha256![slug] = 'sha256:' + sha(JSON.stringify(stripVolatile(JSON.parse(out.get(r)!)))); // as record-fixtures writes it
    }
    out.set(metaPath, JSON.stringify(meta, null, 2) + '\n');
  }
  const shapesPath = at('shapes.json');
  if (shapesPath) {
    const shapes = JSON.parse(out.get(shapesPath)!) as Record<string, string[]>;
    for (const k of Object.keys(shapes)) shapes[k] = [...new Set(shapes[k])].sort();
    out.set(shapesPath, JSON.stringify(shapes, null, 2) + '\n');
  }

  for (const [p, t] of [...out]) if (t === files.get(p)) out.delete(p);
  return out;
}
