// deriveAccess: the one rule behind every Suspended label and count (shared/access.ts).
import { describe, expect, it } from 'vitest';
import { deriveAccess, type PersonRecord } from '../../src/core/people-records.js';
import { cantSignIn, capMeasurable } from '../../src/shared/access.js';

const rec = (state: PersonRecord['state'], capStepOk = true): PersonRecord => ({
  sub: 'sub-0001', username: 'u', email: 'a@x-com.example', state, groups: [], consoleRole: null, priorMonthlyCapCents: null, invitedAt: null, spendAtOffboard: null, updatedAt: '',
  history: [{ action: 'suspended', at: '', by: 'admin', reason: null, note: null, steps: [{ step: 'sign_in', ok: true, message: '' }, { step: 'cap', ok: capStepOk, message: '' }] }],
});
const on = { enabled: true, status: 'CONFIRMED' }, off = { enabled: false, status: 'CONFIRMED' };

describe('deriveAccess', () => {
  it('directory + record + own cap', () => {
    expect(deriveAccess({ user: on, record: null, capsEnforced: true, ownMonthlyCents: '2000' })).toBe('active');
    expect(deriveAccess({ user: { enabled: true, status: 'FORCE_CHANGE_PASSWORD' }, record: null, capsEnforced: true, ownMonthlyCents: null })).toBe('invited');
    expect(deriveAccess({ user: off, record: rec('suspended'), capsEnforced: true, ownMonthlyCents: '0' })).toBe('suspended');
    expect(deriveAccess({ user: off, record: rec('suspended'), capsEnforced: true, ownMonthlyCents: '2000' })).toBe('suspend_incomplete');
    expect(deriveAccess({ user: off, record: rec('suspended'), capsEnforced: true, ownMonthlyCents: null })).toBe('suspend_incomplete');
    expect(deriveAccess({ user: off, record: null, capsEnforced: true, ownMonthlyCents: '2000' })).toBe('signin_off');
    expect(deriveAccess({ user: off, record: rec('active'), capsEnforced: true, ownMonthlyCents: null })).toBe('signin_off');
    // sign-in off outside the console but their cap is already $0: requests are blocked, so it's a suspension
    expect(deriveAccess({ user: off, record: null, capsEnforced: true, ownMonthlyCents: '0' })).toBe('suspended');
    expect(deriveAccess({ user: on, record: rec('suspended'), capsEnforced: true, ownMonthlyCents: '0' })).toBe('drift');
  });
  it('caps off: sign-in is the whole suspension', () => {
    expect(deriveAccess({ user: off, record: rec('suspended'), capsEnforced: false, ownMonthlyCents: undefined })).toBe('suspended');
    expect(deriveAccess({ user: off, record: null, capsEnforced: false, ownMonthlyCents: undefined })).toBe('signin_off');
  });
  it('caps unreadable: trusts the record\'s cap step', () => {
    expect(deriveAccess({ user: off, record: rec('suspended', true), capsEnforced: true, ownMonthlyCents: undefined })).toBe('suspended');
    expect(deriveAccess({ user: off, record: rec('suspended', false), capsEnforced: true, ownMonthlyCents: undefined })).toBe('suspend_incomplete');
  });
  it('not in the directory', () => {
    expect(deriveAccess({ user: null, record: rec('removed'), capsEnforced: true, ownMonthlyCents: '0' })).toBe('removed');
    expect(deriveAccess({ user: null, record: rec('invite_revoked'), capsEnforced: true, ownMonthlyCents: null })).toBe('removed');
    expect(deriveAccess({ user: null, record: null, capsEnforced: true, ownMonthlyCents: null })).toBe('unknown');
  });
  it('Suspended = can\'t sign in; only people who can sign in count toward caps', () => {
    expect(['suspended', 'suspend_incomplete', 'signin_off'].every((a) => cantSignIn(a as never))).toBe(true);
    expect(['active', 'invited', 'drift', 'removed', 'unknown'].some((a) => cantSignIn(a as never))).toBe(false);
    expect(capMeasurable('signin_off')).toBe(false);
    expect(capMeasurable('active')).toBe(true);
  });
});
