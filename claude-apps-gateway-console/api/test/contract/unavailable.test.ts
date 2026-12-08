// A read that fails is "unavailable", never an empty answer: the WAF hop on Network and Overview's Recent activity.
import { beforeEach, describe, expect, it } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { ACTIVITY_EVENTS } from '../../src/shared/activity.js';
import { __clearCacheForTests } from '../../src/core/cache.js';

type B = Record<string, any>;
beforeEach(() => { __clearCacheForTests(); });

describe('Network: the web ACL', () => {
  it('a failed read is wafError, not "no WAF"', async () => {
    installHarness({ awsOverrides: { 'waf.ListWebACLsCommand': () => { throw Object.assign(new Error('Rate exceeded'), { name: 'WAFLimitsExceededException' }); } } });
    const r = await get('/network/overview') as { status: number; body: B };
    expect(r.status).toBe(200);
    expect(r.body.waf).toBeNull();
    expect(r.body.wafError).toBe('Rate exceeded');
  });
  it('no web ACL with that name is waf null without an error', async () => {
    installHarness({ awsOverrides: { 'waf.ListWebACLsCommand': () => ({ WebACLs: [{ Name: 'someone-elses-waf', Id: 'x' }] }) } });
    const r = await get('/network/overview') as { status: number; body: B };
    expect(r.body.waf).toBeNull();
    expect(r.body.wafError).toBeNull();
  });
  it('finds the web ACL past the first page of ListWebACLs', async () => {
    const seen: Array<string | undefined> = [];
    installHarness({ awsOverrides: {
      'waf.ListWebACLsCommand': (i: unknown) => {
        const m = (i as B).NextMarker as string | undefined; seen.push(m);
        return m ? { WebACLs: [{ Name: 'claude-gateway-waf', Id: 'w1' }] } : { WebACLs: [{ Name: 'other-waf', Id: 'o' }], NextMarker: 'page2' };
      },
      'waf.GetWebACLCommand': (i: unknown) => ({ WebACL: { Name: (i as B).Name, Id: (i as B).Id, DefaultAction: { Allow: {} }, Rules: [] } }),
    } });
    const r = await get('/network/overview') as { status: number; body: B };
    expect(seen).toEqual([undefined, 'page2']);
    expect(r.body.waf).not.toBeNull();
  });
});

describe('Overview: Recent activity', () => {
  it('is filtered on the server to denials, blocks and sign-ins', async () => {
    installHarness();
    const r = await get('/overview') as { status: number; body: B };
    expect(r.body.activity.length).toBeGreaterThan(0);
    expect(r.body.activity.every((e: B) => (ACTIVITY_EVENTS as readonly string[]).includes(e.evt))).toBe(true);
    // the unfiltered list still carries other event types (it feeds the people-in-the-last-hour figure)
    expect(r.body.recent.some((e: B) => !(ACTIVITY_EVENTS as readonly string[]).includes(e.evt))).toBe(true);
  });
  it('is null, not empty, when its query fails', async () => {
    installHarness({ insights: (q: string) => { if (q.includes('filter evt in ["session.mint"')) throw new Error('timed out'); return []; } });
    const r = await get('/overview') as { status: number; body: B };
    expect(r.status).toBe(200);
    expect(r.body.activity).toBeNull();
  });
});
