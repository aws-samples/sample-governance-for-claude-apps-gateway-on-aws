// The Claude Code preview's modelPricing: what the gateway (claude 2.1.274) pushes from the pricing: block. Rules read
// from the gateway binary; the first case is the payload the live gateway served on 2026-10-07 for this config.
import { describe, expect, it } from 'vitest';
import { normalize } from '../../src/core/config.js';
import { claudeCodePreview, pushedModelPricing } from '../../src/core/derive.js';

const BASE = `listen: { public_url: https://gw.test }
upstreams:
  - { name: bedrock, provider: bedrock, region: us-east-1 }
`;
const cfgOf = (rest: string) => normalize(BASE + rest, 'file');
const LIVE = `auto_include_builtin_models: false
pricing:
  overrides:
    - { upstream: bedrock, model: claude-opus-5-5,  input: 4.40,  output: 22.00, cache_read: 0.22, cache_write: 8.80 }
    - { upstream: bedrock, model: claude-opus-5,    input: 5.50,  output: 27.50, cache_read: 0.55, cache_write: 11.00 }
    - { upstream: bedrock, model: claude-fable-5,   input: 11.00, output: 55.00, cache_read: 1.10, cache_write: 22.00 }
    - { upstream: bedrock, model: claude-haiku-4-5, input: 1.10,  output: 5.50,  cache_read: 0.11, cache_write: 2.20 }
models:
  - { id: claude-opus-5-5, upstream_model: { bedrock: us.anthropic.claude-opus-5-5 } }
  - { id: claude-opus-5, upstream_model: { bedrock: us.anthropic.claude-opus-5 } }
  - { id: claude-fable-5, upstream_model: { bedrock: us.anthropic.claude-fable-5 } }
  - { id: claude-haiku-4-5, upstream_model: { bedrock: us.anthropic.claude-haiku-4-5-20251001-v1:0 } }
`;
const policies = (p: string) => `managed:\n  policies:\n${p}`;

describe('modelPricing pushed to Claude Code', () => {
  it('matches what the live gateway served: built-in models keyed by their first-party id', () => {
    expect(pushedModelPricing(cfgOf(LIVE))).toEqual({
      overrides: {
        'claude-opus-5-5': { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 8.8 },
        'claude-opus-5': { input: 5.5, output: 27.5, cacheRead: 0.55, cacheWrite: 11 },
        'claude-fable-5': { input: 11, output: 55, cacheRead: 1.1, cacheWrite: 22 },
        'claude-haiku-4-5-20251001': { input: 1.1, output: 5.5, cacheRead: 0.11, cacheWrite: 2.2 },
      },
    });
  });

  it('is absent without a pricing block, and with an empty one at multiplier 1', () => {
    expect(pushedModelPricing(cfgOf('models: []\n'))).toBeNull();
    expect(pushedModelPricing(cfgOf('pricing: { overrides: [] }\nmodels: []\n'))).toBeNull();
  });

  it('sends multiplier when it is not 1, even with no rows', () => {
    expect(pushedModelPricing(cfgOf('pricing: { multiplier: 0.8 }\nmodels: []\n'))).toEqual({ multiplier: 0.8 });
  });

  it('only prices a model with a row for the upstream that serves it', () => {
    const c = cfgOf(`pricing:\n  overrides:\n    - { upstream: vertex, model: claude-opus-5, input: 1, output: 2, cache_read: 0.1, cache_write: 1 }\nmodels:\n  - { id: claude-opus-5, upstream_model: { bedrock: us.anthropic.claude-opus-5 } }\n`);
    expect(pushedModelPricing(c)).toBeNull();
  });

  it('matches a row naming the same built-in model another way (provider id, @date)', () => {
    const c = cfgOf(`pricing:\n  overrides:\n    - { upstream: bedrock, model: "claude-haiku-4-5@20251001", input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 }\nmodels:\n  - { id: claude-haiku-4-5, upstream_model: { bedrock: us.anthropic.claude-haiku-4-5-20251001-v1:0 } }\n`);
    expect(pushedModelPricing(c)).toEqual({ overrides: { 'claude-haiku-4-5-20251001': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } });
  });

  it('prices a built-in model outside the catalog only when built-ins are included', () => {
    const rows = `pricing:\n  overrides:\n    - { upstream: bedrock, model: claude-sonnet-4-5, input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }\nmodels: []\n`;
    expect(pushedModelPricing(cfgOf(rows))).toEqual({ overrides: { 'claude-sonnet-4-5-20250929': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } });
    expect(pushedModelPricing(cfgOf(`auto_include_builtin_models: false\n${rows}`))).toBeNull();
  });

  it('a policy that sets its own multiplier or overrides keeps them; {} opts out; other keys merge', () => {
    const c = cfgOf(LIVE + policies(`    - match: { groups: [own] }
      cli: { modelPricing: { multiplier: 0.5 } }
    - match: { groups: [none] }
      cli: { modelPricing: {} }
    - match: { groups: [extra] }
      cli: { modelPricing: { note: x } }
    - match: {}
      cli: {}
`));
    const mp = (i: number) => claudeCodePreview(c, c.policies[i]).modelPricing as Record<string, unknown> | undefined;
    expect(mp(0)).toEqual({ multiplier: 0.5 });
    expect(mp(1)).toEqual({});
    expect(mp(2)).toMatchObject({ note: 'x', overrides: { 'claude-opus-5': { input: 5.5 } } });
    expect(Object.keys((mp(3)!.overrides as object))).toHaveLength(4);
  });
});
