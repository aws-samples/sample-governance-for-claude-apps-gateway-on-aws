// L1: time-independent routes replayed through the fake backends produce the exact bytes the live recording
// produced (sha256 of the body minus queries/generatedAt/range). This proves the additive testability exports in
// core/ctx.ts, core/cache.ts and routes/usage.ts did not alter route output.
import { describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { installHarness } from '../harness/setup.js';
import { get, slugToRequest } from '../harness/call.js';
import { stripVolatile } from '../harness/shape.js';
import { loadMeta, loadResponse } from '../harness/fixtures.js';

const PURE = ['config', 'policies', 'policies_i_desktop-preview', 'policies_i_claude-code-preview', 'policies_i_access-lists', 'models_routing', 'logs_events', 'meta_stack-outputs', 'config_history_versionId', 'config_diff'];

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(stripVolatile(v))).digest('hex');
const meta = loadMeta();

describe('byte identity of time-independent routes', () => {
  beforeEach(() => { installHarness(); });

  it.each(PURE)('%s replays to the recorded sha256', async (slug) => {
    const { path, query } = slugToRequest(slug, meta);
    const res = await get(path, query);
    expect(res.status).toBe(200);
    expect('sha256:' + sha(res.body)).toBe(meta.sha256[slug]);
    // and the stripped body equals the stored response byte for byte
    expect(stripVolatile(res.body)).toEqual(stripVolatile(loadResponse(slug)));
  });
});
