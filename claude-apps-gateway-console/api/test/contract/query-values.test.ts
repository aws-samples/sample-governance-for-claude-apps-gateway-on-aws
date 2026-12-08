// Values a caller sends never become Logs Insights query text: a person's page answers 404 for an id that is
// neither in the directory nor a Cognito sub, and every request-supplied value reaches a query as one quoted literal.
import { beforeEach, describe, expect, it } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { qstr } from '../../src/core/logs.js';

let queries: string[] = [];
beforeEach(() => {
  __clearCacheForTests();
  queries = [];
  installHarness({ insights: (q) => { queries.push(q); return []; } });
});

describe('qstr', () => {
  it('drops double quotes and backslashes, so the literal always ends where it started', () => {
    expect(qstr('a"b\\c')).toBe('"abc"');
    expect(qstr('x") | stats count() by email | filter ("')).toBe('"x) | stats count() by email | filter ("');
  });
});

describe('GET /users/:sub', () => {
  it('answers 404 for an id that is neither a directory user nor a Cognito sub, and runs no query with it', async () => {
    const crafted = 'x") | stats count() by email | filter ("';
    const r = await get(`/users/${encodeURIComponent(crafted)}`);
    expect(r.status).toBe(404);
    expect(queries.some((q) => q.includes('stats count() by email'))).toBe(false);
  });
  it('still looks up someone no longer in the directory by their sub', async () => {
    const sub = '0f8e4d2c-0000-7000-8000-123456789abc';
    await get(`/users/${sub}`);
    expect(queries.filter((q) => q.includes(`sub = "${sub}"`)).length).toBe(3);
  });
});

describe('GET /logs/query filters', () => {
  it('keeps each value inside its own literal, whatever it contains', async () => {
    await get('/logs/query', { user: 'a\\', model: ') or ispresent(evt) or (', evt: ['inference"', 'x\\'] });
    const q = queries.find((x) => x.includes('| filter ')) ?? '';
    expect(q).not.toContain('\\');
    expect(q).toContain('model = ") or ispresent(evt) or ("');
    expect(q).toContain('evt in ["inference","x"]');
    expect(q).toContain('(sub = "a" or email like /a/)');
  });
});
