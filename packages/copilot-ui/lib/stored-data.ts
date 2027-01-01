/**
 * Whose the stored data is: the removal of one account's, and the claim that
 * makes the store another's. Both hosts need it, so it lives with the code that
 * writes the data (`owned-storage.ts` holds the owner's key and the lock).
 */
import type { HostStore } from '../shared/host';
import { clearPersistedSession } from './api/session-core';
import { getHostStore } from './host-store';
import {
  DATA_OWNER_KEY,
  NO_OWNER,
  UNLOAD_RECORD_KEY,
  exclusively,
  purgeOwnedStorage,
  registerIn,
  type UnloadRecord,
} from './owned-storage';
import { clientSessionManager } from './session/client-session-manager';
import { createLogger } from './utils/logger';
import { PersistenceManager } from './utils/persistence-manager';

const log = createLogger('StoredData');

type Removing = Pick<HostStore, 'get' | 'remove'>;

/**
 * Remove everything the package stored, and read back that it is gone. The one
 * removal: a sign-out's and a claim's. Runs under `exclusively`, against `store`:
 * a host may uninstall its own while this runs (the Dashboard's shell does).
 *
 * The index takes every key ever written. The named steps stay because they also
 * reset what the page holds in memory, and because an index can be short of a key.
 * A step that fails does not keep the next from running; the whole then rejects.
 *
 * It reaches only what the PACKAGE wrote: the extension's credentials, endpoints
 * and first-run flag are the host's, and the record of the owner stays.
 */
export async function removeStoredData(
  store: HostStore,
  endSession?: (store: Removing) => Promise<void>,
): Promise<void> {
  const asked = new Set<string>();
  const removing: Removing = {
    get: (keys) => store.get(keys),
    remove: (keys) => {
      for (const key of keys) asked.add(key);
      return store.remove(keys);
    },
  };
  let failed = false;
  for (const step of [
    async () => endSession?.(removing),
    // Pins too: they are case ids of the user who is gone.
    () => PersistenceManager.clearAllPersistenceData({}, removing),
    () => clearPersistedSession({ includeClientId: true, store: removing }),
    // Not the `clientId` above: the one ClientSessionManager PRESENTS to resume a session.
    () => clientSessionManager.clearClientId(removing),
    () => removing.remove([UNLOAD_RECORD_KEY]),
    () => purgeOwnedStorage(removing),
  ]) {
    try {
      await step();
    } catch (error) {
      failed = true;
      log.warn('A step of the removal of stored data failed; going on', error);
    }
  }
  const stored = await store.get([...asked]);
  const left = [...asked].filter((key) => key in stored);
  if (failed || left.length > 0) {
    throw new Error(`Stored data was not removed (${left.length} keys left)`);
  }
}

let claiming: { userId: string; done: Promise<boolean> } | null = null;

/**
 * Make the stored data `userId`'s, before anything of it is read. True if what
 * another account left, or nobody that is recorded, was removed. The server
 * has all of it but the pins and the sidebar's state, which only the browser keeps.
 *
 * The owner becomes nobody first, which stops the other account's open pages from
 * writing, and `userId` last. So a claim that fails anywhere rejects and leaves a
 * store the next claim removes again. One claim in flight for a page: whoever asks
 * for the same account meanwhile gets that one.
 */
export function claimOwnedStorage(userId: string): Promise<boolean> {
  if (claiming?.userId === userId) return claiming.done;
  const done = claim(userId).finally(() => {
    if (claiming?.done === done) claiming = null;
  });
  claiming = { userId, done };
  return done;
}

async function claim(userId: string): Promise<boolean> {
  if (!userId) throw new Error('Stored data cannot be claimed for no account');
  const store = getHostStore();
  return exclusively(async () => {
    const held = await store.get([DATA_OWNER_KEY, UNLOAD_RECORD_KEY]);
    const another = held[DATA_OWNER_KEY] !== userId;
    if (another) {
      log.info('Removing what another account, or nobody recorded, left stored');
      await store.set({ [DATA_OWNER_KEY]: NO_OWNER });
      await removeStoredData(store);
    }
    await settleUnloadRecord(store, held[UNLOAD_RECORD_KEY] as UnloadRecord | undefined, userId);
    // Here, because the page that closes cannot wait to register it.
    await registerIn(store, [UNLOAD_RECORD_KEY]);
    if (another) await store.set({ [DATA_OWNER_KEY]: userId });
    return another;
  });
}

/** What a page that closed had not stored: applied if it was `userId`'s, and removed either way. */
async function settleUnloadRecord(
  store: HostStore,
  record: UnloadRecord | undefined,
  userId: string,
): Promise<void> {
  if (record === undefined) return;
  if (record?.owner === userId && record.set && Array.isArray(record.remove)) {
    await registerIn(store, Object.keys(record.set));
    await store.set(record.set);
    await store.remove(record.remove);
  }
  await store.remove([UNLOAD_RECORD_KEY]);
  if (UNLOAD_RECORD_KEY in (await store.get([UNLOAD_RECORD_KEY]))) {
    throw new Error('The record of unsaved changes was not removed');
  }
}
