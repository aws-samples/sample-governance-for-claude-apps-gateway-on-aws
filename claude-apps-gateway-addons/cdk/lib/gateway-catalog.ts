// The Bedrock models a Claude apps gateway serves, read from its gateway.yaml. The guardrail add-on enforces on exactly
// these (GUARDRAIL_SCOPE=gateway), so other Claude callers in the account are left alone.
import { parse } from 'yaml';

/** What the gateway sends to Bedrock for one catalog model on one Bedrock upstream. */
export interface BedrockTarget {
  /** Gateway model id (models[].id). */
  model: string;
  /** Upstream name (its `name`, or its provider when unnamed). */
  upstream: string;
  /** Region of that Bedrock upstream. */
  region: string;
  /** upstream_model value: an inference profile ID or ARN, or a foundation-model ID or ARN. */
  target: string;
}

export interface GatewayCatalog {
  /** Every (model, Bedrock upstream) pair the models: catalog names. */
  bedrock: BedrockTarget[];
  /**
   * The gateway adds its built-in models unless `auto_include_builtin_models: false`. They aren't in the config, so
   * the models the gateway serves can't be read from it.
   */
  autoIncludeBuiltins: boolean;
  /** Catalog models with no upstream_model entry at all: the gateway maps them itself, so the Bedrock model isn't known. */
  unmapped: string[];
  /** Catalog models mapped only to upstreams that aren't Bedrock: nothing for a Bedrock guardrail to check. */
  notBedrock: string[];
}

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);

/** The Bedrock model targets of a gateway.yaml. Throws on text that isn't a gateway config. */
export function gatewayCatalog(text: string): GatewayCatalog {
  const doc = parse(text) as unknown;
  if (!isObj(doc)) throw new Error('not a gateway.yaml: no top-level mapping');
  if (!Array.isArray(doc.models)) throw new Error('not a gateway.yaml: no models: list');
  const upstreams = (Array.isArray(doc.upstreams) ? doc.upstreams : []).filter(isObj);
  const bedrockRegion = new Map(upstreams.filter((u) => u.provider === 'bedrock').map((u) => [String(u.name ?? u.provider), String(u.region ?? '')] as const));
  const out: GatewayCatalog = { bedrock: [], autoIncludeBuiltins: doc.auto_include_builtin_models !== false, unmapped: [], notBedrock: [] };
  for (const m of doc.models.filter(isObj)) {
    const id = String(m.id ?? '');
    const targets = isObj(m.upstream_model) ? Object.entries(m.upstream_model).filter(([, t]) => typeof t === 'string' && t.trim()) : [];
    if (!targets.length) { out.unmapped.push(id); continue; }
    const onBedrock = targets.filter(([u]) => bedrockRegion.has(u));
    if (!onBedrock.length) { out.notBedrock.push(id); continue; }
    for (const [u, t] of onBedrock) out.bedrock.push({ model: id, upstream: u, region: bedrockRegion.get(u)!, target: String(t).trim() });
  }
  return out;
}

/**
 * What an upstream_model value names. A foundation model (anthropic.…, or its ARN) is the model itself; an inference
 * profile (us./eu./global.anthropic.…, or an inference-profile / application-inference-profile ARN) is resolved
 * through Bedrock to the foundation models it routes to. Anything else isn't Claude.
 */
export type TargetKind = { kind: 'foundation'; model: string } | { kind: 'profile' } | { kind: 'other' };
export function targetKind(target: string): TargetKind {
  const fm = /^arn:aws[a-z-]*:bedrock:[a-z0-9-]*::foundation-model\/(.+)$/.exec(target);
  if (fm) return /^anthropic\./.test(fm[1]) ? { kind: 'foundation', model: fm[1] } : { kind: 'other' };
  if (/^arn:aws[a-z-]*:bedrock:[a-z0-9-]+:\d{12}:(application-)?inference-profile\/.+/.test(target)) return { kind: 'profile' };
  if (/^anthropic\./.test(target)) return { kind: 'foundation', model: target };
  if (/^[a-z0-9-]+\.anthropic\./.test(target)) return { kind: 'profile' };
  return { kind: 'other' };
}
