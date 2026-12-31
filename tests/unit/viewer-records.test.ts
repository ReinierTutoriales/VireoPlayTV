import { describe, expect, it, vi } from 'vitest';
import { InMemoryStorageAdapter } from '../../core/configuration/configuration-store.js';
import { ViewerRecords } from '../../core/configuration/viewer-records.js';

const setup = (stored: Record<string, string> = {}) => {
  const storage = new InMemoryStorageAdapter();
  for (const [key, value] of Object.entries(stored)) storage.writeAtomic(key, value);
  return { storage, open: () => new ViewerRecords(storage, 'v2', 'v1', 100) };
};

describe('ViewerRecords', () => {
  it('keeps one list per viewer across starts of the app', async () => {
    const { open } = setup();
    const records = open();
    await Promise.all([records.write('a', [1]), records.write('b', [2]), records.write('a', [1, 3])]);
    for (const each of [records, open()]) {
      expect([await each.read('a'), await each.read('b'), await each.read('guest')]).toEqual([[1, 3], [2], []]);
    }
  });

  it('gives the list of the whole TV to the first viewer, once', async () => {
    const { storage, open } = setup({ v1: '[1,2]' });
    expect(await open().read('a')).toEqual([1, 2]);
    // Nothing was played before the app closed.
    expect(await open().read('b')).toEqual([]);
    expect(await open().read('a')).toEqual([1, 2]);
    expect(storage.read('v1')).toBe('');
  });

  it('forgets every viewer, also the list of the whole TV', async () => {
    const { storage, open } = setup({ v2: '{"a":[1],"b":[2]}', v1: '[3]' });
    await open().clear();
    expect([storage.read('v2'), storage.read('v1')]).toEqual(['{}', '']);
    expect(await open().read('a')).toEqual([]);
  });

  it('keeps the eight viewers used last', async () => {
    const { storage, open } = setup();
    const records = open();
    for (const name of 'abcdefgh') await records.write(name, [name]);
    await records.write('a', ['a']);
    await records.write('i', ['i']);
    expect(Object.keys(JSON.parse(storage.read('v2') ?? '') as object)).toEqual([...'cdefghai']);
  });

  it('starts empty with damaged or oversized records and storage that fails', async () => {
    for (const raw of ['{', '7', '[1]', '{"a":1}', `{"a":["${'x'.repeat(900)}"]}`]) expect(await setup({ v2: raw }).open().read('a')).toEqual([]);
    for (const raw of ['{', '7', '{}', `["${'x'.repeat(200)}"]`]) expect(await setup({ v1: raw }).open().read('a')).toEqual([]);
    const failing = new ViewerRecords({ read: () => { throw new Error('denied'); }, writeAtomic: vi.fn(() => Promise.reject(new Error('full'))) }, 'v2', 'v1', 100);
    expect(await failing.read('a')).toEqual([]);
    await expect(failing.write('a', [1])).rejects.toThrow('full');
    await expect(failing.clear()).rejects.toThrow('full');
  });
});
