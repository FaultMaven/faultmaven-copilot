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
 * WHOSE it is stands beside it, under `DATA_OWNER_KEY`: a panel's page claims the store for
 * its account before it reads anything (`lib/stored-data.ts`), and writes only as its owner.
 * That decides who may write and when to remove, no more: another process's write can land
 * late, past the check. So a value that holds an account's content names the account inside
 * itself, and a reader takes only its own (`lib/state/stored-state.ts`). The limit: a late
 * save of one account can still replace another's value. It is never shown to them, but
 * the pins they had then are lost.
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
 * The INNERMOST lock, under the session lock (`session-core.ts`) and the extension's:
 * nothing inside it takes any lock. So `work` uses the store it was given and never
 * `ownedStorage`, which would wait for the lock `work` holds.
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
 * Record `keys` as the package's, under the lock and from the index as it is stored: a
 * key that another page registered and a stale copy dropped is one no removal reaches.
 */
async function registerIn(store: HostStore, keys: string[]): Promise<void> {
  const known = await storedIndex(store);
  const all = new Set([...known, ...keys]);
  if (all.size > known.length) await store.set({ [OWNED_KEYS_INDEX_KEY]: [...all] });
}

async function storedIndex(store: Pick<HostStore, 'get'>): Promise<string[]> {
  const recorded = (await store.get([OWNED_KEYS_INDEX_KEY]))[OWNED_KEYS_INDEX_KEY];
  return Array.isArray(recorded) ? recorded.filter((key) => typeof key === 'string') : [];
}

/**
 * A change of the store, under the lock. Dropped where `writer` is an account and not
 * the stored owner: the data is another's by now.
 */
async function changeStore(writer: string | null, keys: string[], change: (store: HostStore) => Promise<void>): Promise<void> {
  const store = getHostStore();
  await exclusively(async () => {
    const owner = writer === null ? null : (await store.get([DATA_OWNER_KEY]))[DATA_OWNER_KEY];
    if (owner === writer) return change(store);
    log.warn('Dropped a change: the stored data is no longer this account\'s', { keys });
  });
}

/**
 * The store, for package code. Same interface as `HostStore`, minus the
 * subscription (a subscriber is not a writer): `set` records what it writes.
 * `writer`: the account the change is for, as it stands when ASKED. Before this page has
 * claimed that is nobody, and unchecked; code that runs then can name it.
 */
export const ownedStorage = {
  async get(keys: string[]): Promise<Record<string, StoredValue>> {
    return getHostStore().get(keys);
  },

  async set(items: Record<string, StoredValue>, writer = account): Promise<void> {
    const keys = Object.keys(items);
    await changeStore(writer, keys, async (store) => {
      await registerIn(store, keys);
      await store.set(items);
    });
  },

  async remove(keys: string[], writer = account): Promise<void> {
    await changeStore(writer, keys, (store) => store.remove(keys));
  },

  /** Read `key`, change what it holds and write it, in one turn of the lock. Given back as it was, it is not written; `undefined` removes it. */
  async change(key: string, change: (held: StoredValue) => StoredValue, writer = account): Promise<void> {
    await changeStore(writer, [key], async (store) => {
      const held = (await store.get([key]))[key];
      const next = change(held);
      if (next === held) return;
      if (next === undefined) return store.remove([key]);
      await registerIn(store, [key]);
      await store.set({ [key]: next });
    });
  },
} satisfies Omit<HostStore, 'subscribe'> & Record<string, unknown>;

/**
 * Remove every key the package has written, and the index with them: the index as
 * it is stored. Rejects when it cannot be read.
 *
 * Returns what it removed, so a caller can log it and a test can assert on it
 * rather than on a list written twice.
 */
export async function purgeOwnedStorage(store: Pick<HostStore, 'get' | 'remove'> = getHostStore()): Promise<string[]> {
  const keys = await storedIndex(store);
  if (keys.length > 0) await store.remove(keys);
  await store.remove([OWNED_KEYS_INDEX_KEY]);
  return keys;
}

/** Test seam: a page that has just loaded, with no account claimed for. */
export function forgetClaim(): void {
  account = null;
}
