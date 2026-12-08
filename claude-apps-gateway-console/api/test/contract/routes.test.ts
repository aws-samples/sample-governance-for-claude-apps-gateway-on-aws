// L1: every recorded route answers 200 through the fake backends with exactly the recorded key-set.
import { describe, it, expect, beforeEach } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get, slugToRequest } from '../harness/call.js';
import { keyPaths } from '../harness/shape.js';
import { loadMeta, loadShapes } from '../harness/fixtures.js';

const shapes = loadShapes();
const meta = loadMeta();
const slugs = Object.keys(shapes);

describe('route contracts (recorded fixtures)', () => {
  beforeEach(() => { installHarness(); });

  it('fixture set is complete', () => {
    expect(slugs.length).toBeGreaterThanOrEqual(52);
    expect(Object.keys(meta.statuses).sort()).toEqual([...slugs].sort());
    for (const s of slugs) expect(meta.statuses[s], s).toBe(200);
  });

  it.each(slugs)('GET %s → 200 with the recorded key-set', async (slug) => {
    const { path, query } = slugToRequest(slug, meta);
    const res = await get(path, query);
    expect(res.status, JSON.stringify(res.body).slice(0, 400)).toBe(200);
    expect(keyPaths(res.body)).toEqual(shapes[slug]);
  });
});
