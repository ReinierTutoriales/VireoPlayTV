import { describe, expect, it } from 'vitest';
import { clientAutoplays, clientViewer } from '../../core/runtime/client-autoplay.js';

const KEY = 'yt.leanback.default::';
const area = (values: Record<string, unknown>) => ({
  getItem: (key: string): string | null => {
    const value = values[key.slice(KEY.length)];
    return value === undefined || !key.startsWith(KEY) ? null : typeof value === 'string' ? value : JSON.stringify(value);
  },
});
const account = (id: string) => ({ data: { effectiveObfuscatedGaiaId: id } });

describe('who uses the client', () => {
  const viewer = (identity: unknown) => clientViewer(area({ 'last-identity-used': identity }));

  it('has a short name of its own that does not show the account', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => String(100000000000000000000n + BigInt(i)));
    const names = ids.map((id) => viewer(account(id)));
    expect(new Set(names).size).toBe(ids.length);
    expect(viewer(account(ids[0] ?? ''))).toBe(names[0]);
    for (const name of names) expect(name).toMatch(/^[0-9a-z]{1,7}-[0-9a-z]{1,7}$/);
  });

  it('separates incognito and unknown identities from an explicit guest', () => {
    for (const identity of [undefined, '{', '7', { data: [] }, { data: {} }, account(''), { data: { effectiveObfuscatedGaiaId: 7 } }]) {
      expect(viewer(identity)).toBe('unknown');
    }
    for (const type of ['GUEST', 'SIGNED_OUT']) expect(viewer({ data: { identityType: type } })).toBe('guest');
    expect(viewer({ data: { identityType: 'INCOGNITO', effectiveObfuscatedGaiaId: '111' } })).toBe('incognito');
  });

});

describe("the client's autoplay setting", () => {
  it('is read for the account in use', () => {
    const AUTONAV_FOR_LIVING_ROOM = { data: { 111: false, 222: true, guest: false } };
    const read = (id: string) => clientAutoplays(area({ AUTONAV_FOR_LIVING_ROOM, 'last-identity-used': account(id) }));
    expect(read('111')).toBe(false);
    expect(read('222')).toBe(true);
    expect(read('333')).toBe(true);
  });

  it('is read for a guest from either record', () => {
    expect(clientAutoplays(area({ AUTONAV_FOR_LIVING_ROOM: { data: { guest: false, 111: true } } }))).toBe(false);
    expect(clientAutoplays(area({ AUTONAV_FOR_SIGN_OUT: { data: { guest: false } } }))).toBe(false);
    expect(clientAutoplays(area({ AUTONAV_FOR_SIGN_OUT: { data: false } }))).toBe(false);
    expect(clientAutoplays(area({ AUTONAV_FOR_LIVING_ROOM: { data: { guest: true, 111: false } } }))).toBe(true);
  });

  it('counts as on when it is missing or unknown', () => {
    for (const value of [undefined, '{', '7', { data: [] }, { data: 'off' }, { data: { guest: 'no' } }]) {
      expect(clientAutoplays(area({ AUTONAV_FOR_LIVING_ROOM: value }))).toBe(true);
      expect(clientAutoplays(area({ AUTONAV_FOR_LIVING_ROOM: value, 'last-identity-used': account('111') }))).toBe(true);
    }
  });
});
