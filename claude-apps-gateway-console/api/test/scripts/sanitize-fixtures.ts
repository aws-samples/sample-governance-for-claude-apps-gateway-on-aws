// Rerun the fixture sanitizer (harness/sanitize.ts) in place over the recorded fixtures and the test sources that
// name recorded values. record-fixtures.ts already sanitizes what it writes; this is for fixtures recorded before it
// did, and after changing a rule. `npm run fixtures:sanitize` (add --check to only report, exit 1 if anything changes).
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeFixtureSet } from '../harness/sanitizeSet.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const api = path.resolve(here, '../..');
const web = path.resolve(api, '../web');
const fixturesDir = path.join(api, 'test', 'fixtures');
const check = process.argv.includes('--check');

/** The sanitizer's own sources describe the rules; everything else is data. */
const SKIP = new Set([path.join(api, 'test/harness/sanitize.ts'), path.join(api, 'test/harness/sanitizeSet.ts')]);
function walk(dir: string, keep: (p: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out; // web/scripts holds maintainer-only checks that a published copy can leave out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, keep, out);
    else if (keep(p) && !SKIP.has(p)) out.push(p);
  }
  return out;
}
const paths = [
  ...walk(fixturesDir, () => true),
  ...walk(path.join(api, 'test'), (p) => !p.startsWith(fixturesDir + path.sep) && /\.(ts|mts)$/.test(p)),
  ...walk(path.join(web, 'test'), (p) => /\.(ts|tsx)$/.test(p)),
  ...walk(path.join(web, 'scripts'), (p) => /\.(mjs|ts)$/.test(p)),
];
const files = new Map(paths.map((p) => [p, readFileSync(p, 'utf8')]));
const changed = sanitizeFixtureSet(files, fixturesDir);
for (const [p, t] of changed) {
  console.log(`${check ? 'would change' : 'sanitized'}  ${path.relative(path.dirname(api), p)}`);
  if (!check) writeFileSync(p, t);
}
console.log(`[sanitize] ${changed.size} of ${files.size} files ${check ? 'need changes' : 'changed'}`);
if (check && changed.size) process.exitCode = 1;
