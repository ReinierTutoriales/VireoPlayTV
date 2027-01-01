import { isRecord } from '../validation/media-input.js';
import type { StorageAdapter } from './configuration-store.js';

/** Whoever uses the TV without an account, or with one the client does not name. */
export const GUEST = 'guest';
/** No persistent records are read or written when the identity is private or uncertain. */
export const INCOGNITO = 'incognito';
export const UNKNOWN_VIEWER = 'unknown';
const isTransient = (viewer: string): boolean => viewer === INCOGNITO || viewer === UNKNOWN_VIEWER;
/** Accounts kept on one TV; the one used longest ago gives way. */
const MAX_VIEWERS = 8;

/**
 * One list per viewer under a single key, so that an account never reads what another one or a guest
 * played on the same TV. The list of a version that had only one goes to the first viewer who reads.
 */
export class ViewerRecords {
  private lists: Map<string, readonly unknown[]> | undefined;
  private loading: Promise<Map<string, readonly unknown[]>> | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly storage: StorageAdapter,
    private readonly key: string,
    private readonly sharedKey: string,
    /** Longest text of one list. */
    private readonly maxLength: number,
  ) {}

  /** The viewer's list; empty when there is none or it cannot be read. */
  public async read(viewer: string): Promise<readonly unknown[]> {
    if (isTransient(viewer)) return [];
    return (await this.all(viewer)).get(viewer) ?? [];
  }

  /** Rejects when the storage refuses it. */
  public async write(viewer: string, list: readonly unknown[]): Promise<void> {
    if (isTransient(viewer)) return;
    const lists = await this.all(viewer);
    lists.delete(viewer);
    if (list.length > 0) lists.set(viewer, list);
    for (const oldest of lists.keys()) {
      if (lists.size <= MAX_VIEWERS) break;
      lists.delete(oldest);
    }
    await this.save(lists);
  }

  /** Forgets every viewer. */
  public async clear(): Promise<void> {
    this.lists = new Map();
    this.loading = undefined;
    await this.enqueueWrite(async () => {
      await this.storage.writeAtomic(this.key, '{}');
      await this.storage.writeAtomic(this.sharedKey, '');
    });
  }

  private all(viewer: string): Promise<Map<string, readonly unknown[]>> {
    if (this.lists) return Promise.resolve(this.lists);
    return this.loading ??= this.load(viewer).then((lists) => {
      this.loading = undefined;
      return this.lists ??= lists;
    });
  }

  private async load(viewer: string): Promise<Map<string, readonly unknown[]>> {
    const lists = new Map<string, readonly unknown[]>();
    try {
      const raw = await this.storage.read(this.key);
      if (this.lists) return this.lists;
      if (raw) {
        const stored: unknown = raw.length <= this.maxLength * MAX_VIEWERS ? JSON.parse(raw) : null;
        for (const [name, list] of isRecord(stored) ? Object.entries(stored).slice(-MAX_VIEWERS) : []) {
          if (Array.isArray(list)) lists.set(name, list);
        }
        return lists;
      }
      const shared = await this.storage.read(this.sharedKey);
      if (this.lists) return this.lists;
      const list: unknown = shared && shared.length <= this.maxLength ? JSON.parse(shared) : null;
      if (Array.isArray(list) && list.length > 0) {
        lists.set(viewer, list);
        const migrated = JSON.stringify(Object.fromEntries(lists));
        await this.enqueueWrite(async () => {
          if (this.lists && this.lists !== lists) return;
          await this.storage.writeAtomic(this.key, migrated);
          await this.storage.writeAtomic(this.sharedKey, '');
        });
      }
    } catch {
      // Unreadable records never stop playback.
    }
    return lists;
  }

  private save(lists: ReadonlyMap<string, readonly unknown[]>): Promise<void> {
    const value = JSON.stringify(Object.fromEntries(lists));
    return this.enqueueWrite(() => this.storage.writeAtomic(this.key, value));
  }

  private enqueueWrite(work: () => Promise<void> | void): Promise<void> {
    const written = this.writes.then(() => work());
    this.writes = written.catch(() => undefined);
    return written;
  }
}
