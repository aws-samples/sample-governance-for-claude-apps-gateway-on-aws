// L2 accuracy for the console's mirror of the gateway's policy selection (config reference, managed → matchers):
// first match wins; groups (any of, case-sensitive) AND email_domain (exact, case-insensitive) when both are set;
// match: {} matches everyone; and group membership is only knowable when Cognito emits the configured claim.
import { describe, it, expect } from 'vitest';
import { groupMatchMode, resolvePolicy } from '../../src/routes/users.js';

type P = Parameters<typeof resolvePolicy>[0][number];
const pol = (index: number, match: P['match']): P => ({ index, match, isCatchAll: !match.groups?.length && !match.email_domain, cli: {}, desktop: null, effective: { cli: {}, desktop: null } } as P);

describe('resolvePolicy', () => {
  const policies = [pol(0, { groups: ['eng'], email_domain: 'example.com' }), pol(1, { groups: ['ops'] }), pol(2, { email_domain: '@Example.org' }), pol(3, {})];

  it('groups AND email_domain must both hold', () => {
    expect(resolvePolicy(policies, ['eng'], 'a@example.com')).toBe(0);
    expect(resolvePolicy(policies, ['eng'], 'a@other-com.example')).toBe(3); // the old resolver returned 0 here
  });
  it('groups are case-sensitive; first match wins', () => {
    expect(resolvePolicy(policies, ['Ops'], 'a@x-io.example')).toBe(3);
    expect(resolvePolicy(policies, ['ops', 'eng'], 'a@example.com')).toBe(0);
  });
  it('email_domain is exact and case-insensitive (no subdomains), leading @ tolerated', () => {
    expect(resolvePolicy(policies, [], 'a@EXAMPLE.ORG')).toBe(2);
    expect(resolvePolicy(policies, [], 'a@sub.example.org')).toBe(3);
  });
  it('no base and no match → null (gateway defaults, Desktop 404)', () => {
    expect(resolvePolicy(policies.slice(0, 3), [], 'a@x-io.example')).toBeNull();
  });
});

describe('groupMatchMode', () => {
  const cfg = (issuer: string, groups_claim?: string) => ({ oidc: { issuer, groups_claim } }) as unknown as Parameters<typeof groupMatchMode>[0];
  const cognito = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x';
  it('Cognito + default claim → none; + cognito:groups → directory; other IdP → unknown', () => {
    expect(groupMatchMode(cfg(cognito))).toBe('none');
    expect(groupMatchMode(cfg(cognito, 'cognito:groups'))).toBe('directory');
    expect(groupMatchMode(cfg('https://login.microsoftonline.com/t/v2.0', 'groups'))).toBe('unknown');
  });
});
