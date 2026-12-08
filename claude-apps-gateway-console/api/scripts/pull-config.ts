// pull-config: bring console-published config (the latest S3 version of gateway.yaml) into the gateway's
// gateway.yaml.template and stamped gateway.yaml, so laptop deploys build what the console saved.
//
//   npm --prefix api run pull-config               # dry run: show what would change, per block
//   npm --prefix api run pull-config -- --apply    # write the files and record the version in cdk/.console-pull.json
//
// Reads CONFIG_S3_URI and GATEWAY_CONFIG_FILE (and GATEWAY_TEMPLATE_FILE) from the environment or ../.env.
// AWS credentials come from the usual chain (AWS_PROFILE). Only reads S3; writes local files only.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { runPull } from '../src/core/pullConfig.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const consoleRoot = path.resolve(here, '../..');
const envFile = path.join(consoleRoot, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (m && !(m[1] in process.env) && m[2] !== '') process.env[m[1]] = m[2];
  }
}
const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (args.includes('--help') || args.includes('-h')) { console.log('usage: pull-config [--apply] [--template <gateway.yaml.template>] [--config <gateway.yaml>]'); process.exit(0); }
const abs = (p: string | undefined) => (p ? (path.isAbsolute(p) ? p : path.resolve(consoleRoot, p)) : undefined);
const configFile = abs(flag('--config') ?? process.env.GATEWAY_CONFIG_FILE);
const templateFile = abs(flag('--template') ?? process.env.GATEWAY_TEMPLATE_FILE) ?? (configFile ? path.join(path.dirname(configFile), 'gateway.yaml.template') : undefined);
const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(process.env.CONFIG_S3_URI ?? '');
if (!m) { console.error('pull-config: set CONFIG_S3_URI=s3://<config bucket>/gateway.yaml'); process.exit(1); }
if (!templateFile || !existsSync(templateFile)) { console.error(`pull-config: template not found (${templateFile ?? 'set GATEWAY_CONFIG_FILE or --template'})`); process.exit(1); }

try {
  const out = await runPull({
    s3: new S3Client({ region: process.env.AWS_REGION ?? 'us-east-1' }), loc: { Bucket: m[1], Key: m[2] },
    templateFile, configFile: configFile && existsSync(configFile) ? configFile : null, apply: args.includes('--apply'), log: (l) => console.log(l),
  });
  process.exit(out.status === 'conflicts' ? 2 : 0);
} catch (e) {
  // Nothing has been written when S3 can't be read (writes come after both versions are fetched).
  console.error(`pull-config: couldn't read ${process.env.CONFIG_S3_URI}: ${(e as Error).name}: ${(e as Error).message.split('\n')[0]}`);
  process.exit(1);
}
