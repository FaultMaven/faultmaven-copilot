/**
 * The package's own door to the host store, and the record of what it owns.
 *
 * Sign-out has to remove everything the package persisted for the user who is
 * leaving. That was a hand-written list of keys, and a list is wrong the moment
 * someone adds a key without remembering it — which is exactly what happened:
 * `faultmaven_case_cache` holds case ids and titles, was never on the list, and
 * survived a sign-out with the previous user's titles in it.
 *
 * So the package records what it writes. Every package write goes through
 * `ownedStorage`, which adds the key to an index kept in the host store beside
 * the data; the purge reads the index and removes all of it. A key added by a
 * future writer is registered by the act of being written, so it cannot escape
 * the purge the way a list lets it.
 *
 * WRITES ONLY. Ownership is "the package put this here", not "the package read
 * it": `hasCompletedFirstRun` is the EXTENSION's onboarding flag and the
 * extension's endpoint configuration (`apiBaseUrl`, `dashboardUrl`) is the
 * extension's too — all of them written by the host through `getHostStore()`
 * directly. Purging those on sign-out would send a self-hosted deployment back
 * to the Cloud default and re-run onboarding, so reading a key must not claim
 * it.
 *
 * The index is written BEFORE the data it describes. Over-approximating is
 * harmless — removing a key that was never written is a no-op — while the
 * other order leaves a written key unregistered if the index write fails.
 *
 * WHOSE it is stands beside it, under `DATA_OWNER_KEY`. A panel's page claims the
 * store for its account before it reads anything (`lib/stored-data.ts`), and from
 * then on writes only while that account is the recorded owner.
 */
import type { HostStore, StoredValue } from '../shared/host';
import { getHostStore } from './host-store';
import { createLogger } from './utils/logger';

const log = createLogger('OwnedStorage');

/** Where the package records the keys it has written. Owned, and purged too. */
export const OWNED_KEYS_INDEX_KEY = 'faultmaven_owned_keys';

/**
 * Which account the stored data belongs to. Written past the index: a sign-out
 * leaves it, so that it still says whose anything left behind would be.
 */
export const DATA_OWNER_KEY = 'faultmaven_data_owner_id';
/** The owner while a claim removes another account's data: no account's id, and falsy. */
export const NO_OWNER = '';

/** What a closing page had not stored yet: an `UnloadRecord`. Read by a claim alone. */
export const UNLOAD_RECORD_KEY = 'faultmaven_unload_record';

/** One save of the store: the keys it writes, and those it removes because they are empty. */
export interface StoredChange {
  set: Record<string, StoredValue>;
  remove: string[];
}
export interface UnloadRecord extends StoredChange {
  owner: string;
}

let index: Promise<Set<string>> | null = null;

/** The account this page writes for, once it has claimed; `null` in a context that never does. */
let account: string | null = null;

export function writeOnlyFor(userId: string): void {
  account = userId;
}

export function writingFor(): string | null {
  return account;
}

const STORAGE_LOCK = 'faultmaven-owned-storage';
let tail: Promise<unknown> = Promise.resolve();

/**
 * Run `work` alone among the claims, removals and fenced writes of every context
 * of this origin; of this page only, where there are no Web Locks.
 *
 * The INNERMOST lock: it is taken under the session lock (`session-core.ts`) and
 * may be taken under the extension's, and nothing inside it takes any lock. So
 * `work` uses the store it was given and never `ownedStorage`, which would wait
 * for the lock `work` holds.
 */
export function exclusively<T>(work: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(STORAGE_LOCK, { mode: 'exclusive' }, work) as Promise<T>;
  }
  const run = tail.then(work);
  tail = run.catch(() => undefined);
  return run;
}

/**
 * The installed store, or `null` if there is none.
 *
 * The seam THROWS on a missing store, which is right for a read that has
 * nowhere to go — it is a wiring bug and should be loud. A teardown asking
 * "is there anything to purge THROUGH?" is a different question, and the answer
 * to it is not an exception.
 */
export function captureStore(): HostStore | null {
  try {
    return getHostStore();
  } catch {
    // Not installed. The caller decides what that means; from here it is not an
    // error, because the only caller is a teardown that has other work to do.
    return null;
  }
}

/**
 * The keys this package has written, from the store rather than from memory:
 * a page that reloads and then signs out without writing anything must still
 * purge what the page before it wrote.
 */
function loadIndex(): Promise<Set<string>> {
  if (!index) {
    index = (async () => {
      const known = new Set<string>();
      try {
        const stored = await getHostStore().get([OWNED_KEYS_INDEX_KEY]);
        const recorded = stored[OWNED_KEYS_INDEX_KEY];
        if (Array.isArray(recorded)) {
          for (const key of recorded) if (typeof key === 'string') known.add(key);
        }
      } catch (error) {
        // A store that cannot be read cannot tell us what it holds. The keys
        // this page writes are still registered below.
        log.warn('Could not read the owned-key index; starting from this page', error);
      }
      return known;
    })();
  }
  return index;
}

async function register(keys: string[]): Promise<void> {
  const known = await loadIndex();
  const fresh = keys.filter((key) => key !== OWNED_KEYS_INDEX_KEY && !known.has(key));
  if (fresh.length === 0) return;
  for (const key of fresh) known.add(key);
  await getHostStore().set({ [OWNED_KEYS_INDEX_KEY]: [...known] });
}

/** `register`, for a caller that holds the lock: from the index as it is stored now. */
export async function registerIn(store: HostStore, keys: string[]): Promise<void> {
  const known = await storedIndex(store);
  const all = new Set([...known, ...keys]);
  if (all.size > known.length) await store.set({ [OWNED_KEYS_INDEX_KEY]: [...all] });
}

async function storedIndex(store: Pick<HostStore, 'get'>): Promise<string[]> {
  const recorded = (await store.get([OWNED_KEYS_INDEX_KEY]))[OWNED_KEYS_INDEX_KEY];
  return Array.isArray(recorded) ? recorded.filter((key) => typeof key === 'string') : [];
}

/**
 * A claimed page's change of the store: made under the lock, and only while the
 * stored owner is the account the page had claimed for when it ASKED. Dropped
 * otherwise: another account's data is there by now.
 */
async function fenced(keys: string[], change: (store: HostStore) => Promise<void>): Promise<void> {
  const store = getHostStore();
  const writer = account;
  await exclusively(async () => {
    const owner = (await store.get([DATA_OWNER_KEY]))[DATA_OWNER_KEY];
    if (owner === writer) return change(store);
    log.warn('Dropped a change: the stored data is no longer this account\'s', { keys });
  });
}

/**
 * The store, for package code. Same interface as `HostStore`, minus the
 * subscription (a subscriber is not a writer): `set` records what it writes.
 */
export const ownedStorage = {
  async get(keys: string[]): Promise<Record<string, StoredValue>> {
    return getHostStore().get(keys);
  },

  async set(items: Record<string, StoredValue>): Promise<void> {
    const keys = Object.keys(items);
    if (account !== null) {
      return fenced(keys, async (store) => {
        await registerIn(store, keys);
        await store.set(items);
      });
    }
    await register(keys);
    await getHostStore().set(items);
  },

  async remove(keys: string[]): Promise<void> {
    if (account !== null) return fenced(keys, (store) => store.remove(keys));
    return getHostStore().remove(keys);
  },
} satisfies Omit<HostStore, 'subscribe'>;

/**
 * Leave what this closing page has not stored, for its account's next claim.
 *
 * A write that waits for anything, the lock or the owner, is lost when the tab
 * closes. So this is ONE store call with nothing awaited before it, and it names
 * its owner instead of asking for it: whoever claims next applies it if it is
 * theirs and removes it if not (`lib/stored-data.ts`).
 *
 * False, and nothing written, in a context that never claimed.
 */
export function leaveUnloadRecord(change: StoredChange): boolean {
  if (account === null) return false;
  const record: UnloadRecord = { owner: account, ...change };
  void (async () => captureStore()?.set({ [UNLOAD_RECORD_KEY]: record }))().catch((error) =>
    log.warn('Could not leave the unsaved changes', error),
  );
  return true;
}

/**
 * Remove every key the package has written, and the index with them: the index as
 * it is stored now, not this page's copy. Rejects when it cannot be read.
 *
 * Returns what it removed, so a caller can log it and a test can assert on it
 * rather than on a list written twice.
 */
export async function purgeOwnedStorage(
  store: Pick<HostStore, 'get' | 'remove'> = getHostStore(),
): Promise<string[]> {
  // Whatever the store does with this, the next write reads the index again.
  index = null;
  const keys = await storedIndex(store);
  if (keys.length > 0) await store.remove(keys);
  await store.remove([OWNED_KEYS_INDEX_KEY]);
  return keys;
}

/** Test seam: a page that has just loaded, with no index read and no account claimed for. */
export function resetOwnedStorageIndex(): void {
  index = null;
  account = null;
}
