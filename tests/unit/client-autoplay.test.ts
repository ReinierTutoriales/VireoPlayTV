import { describe, expect, it } from 'vitest';
import { clientAutoplays } from '../../core/runtime/client-autoplay.js';

const KEY = 'yt.leanback.default::';
const area = (values: Record<string, unknown>) => ({
  getItem: (key: string): string | null => {
    const value = values[key.slice(KEY.length)];
    return value === undefined || !key.startsWith(KEY) ? null : typeof value === 'string' ? value : JSON.stringify(value);
  },
});
const account = (id: string) => ({ data: { effectiveObfuscatedGaiaId: id } });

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
