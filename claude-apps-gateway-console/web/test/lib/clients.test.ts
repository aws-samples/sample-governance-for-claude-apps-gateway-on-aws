import { describe, expect, test } from 'vitest';
import { compareVersions, type UsageClient, type UsageClientsUser } from '@/lib/api';
import { hasOutdatedClient, isOutdated, maxVersion, serviceMatching } from '@/lib/clients';

const client = (service: string, version: string): UsageClient => ({ service, version, claudeCodeVersion: null, os: 'darwin', osVersion: null, arch: null, sessions: 1, lastSeen: null, terminalTypes: [] });

describe('compareVersions', () => {
  test('numeric per segment: 2.9939.4 < 2.10000.0', () => expect(compareVersions('2.9939.4', '2.10000.0')).toBeLessThan(0));
  test('numeric per segment: 2.1.284 > 2.1.9', () => expect(compareVersions('2.1.284', '2.1.9')).toBeGreaterThan(0));
  test('equal', () => expect(compareVersions('1.2.3', '1.2.3')).toBe(0));
});

describe('isOutdated', () => {
  test('older than newest → true', () => expect(isOutdated(client('cowork', '2.9939.4'), { cowork: '2.10000.0' })).toBe(true));
  test('same version → false', () => expect(isOutdated(client('cowork', '2.10000.0'), { cowork: '2.10000.0' })).toBe(false));
  test('service missing in newest → false', () => expect(isOutdated(client('cowork', '1.0.0'), {})).toBe(false));
});

describe('hasOutdatedClient', () => {
  const user = (clients: UsageClient[]): UsageClientsUser => ({ sub: 'u', email: 'a@x', clients, newestVersions: {} });
  test('undefined user → false', () => expect(hasOutdatedClient(undefined, {})).toBe(false));
  test('one outdated client → true', () => expect(hasOutdatedClient(user([client('cowork', '2.10000.0'), client('cowork', '2.9939.4')]), { cowork: '2.10000.0' })).toBe(true));
  test('all current → false', () => expect(hasOutdatedClient(user([client('cowork', '2.10000.0')]), { cowork: '2.10000.0' })).toBe(false));
});

describe('maxVersion / serviceMatching', () => {
  test('picks the numerically highest, skipping null', () => expect(maxVersion(['2.1.9', '2.1.284', null])).toBe('2.1.284'));
  test('empty → null', () => expect(maxVersion([])).toBeNull());
  test('serviceMatching finds by regex', () => expect(serviceMatching({ cowork: '1' }, /desktop|cowork/i)).toEqual({ service: 'cowork', version: '1' }));
  test('serviceMatching → null when nothing matches', () => expect(serviceMatching({ code: '1' }, /desktop|cowork/i)).toBeNull());
});
