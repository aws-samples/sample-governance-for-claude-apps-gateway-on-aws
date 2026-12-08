// Reads gateway.yaml files (paths as arguments) and prints the Bedrock targets of their models: catalogs for
// scripts/deploy.sh, which scopes the guardrail to the models the gateway serves. Tab-separated lines:
//   target  <region> <foundation|profile|other> <foundation-model id | upstream_model value> <gateway model id>
//   unmapped <gateway model id>        no upstream_model: the gateway picks the Bedrock model itself
//   not-bedrock <gateway model id>     served by an upstream that isn't Bedrock
//   auto_include <true|false>          true when any file lets the gateway add its built-in models
//   npx ts-node bin/gateway-models.ts <gateway.yaml> [<gateway.yaml> ...]
import { readFileSync } from 'fs';
import { gatewayCatalog, targetKind } from '../lib/gateway-catalog';

const lines = new Set<string>();
let autoInclude = false;
for (const file of process.argv.slice(2)) {
  let c;
  try { c = gatewayCatalog(readFileSync(file, 'utf8')); } catch (e) { console.error(`gateway-models: ${file}: ${(e as Error).message}`); process.exit(1); }
  autoInclude ||= c.autoIncludeBuiltins;
  for (const t of c.bedrock) {
    const k = targetKind(t.target);
    lines.add(['target', t.region, k.kind, k.kind === 'foundation' ? k.model : t.target, t.model].join('\t'));
  }
  for (const m of c.unmapped) lines.add(['unmapped', m].join('\t'));
  for (const m of c.notBedrock) lines.add(['not-bedrock', m].join('\t'));
}
for (const l of [...lines].sort()) console.log(l);
console.log(`auto_include\t${autoInclude}`);
