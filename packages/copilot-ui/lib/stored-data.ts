/**
 * Whose the stored data is: the removal of one account's, and the claim that makes the
 * store another's. `owned-storage.ts` holds the owner's key and the lock.
 */
import type { HostStore, HostUser } from '../shared/host';
import { clearPersistedSession } from './api/session-core';
import { getHostStore } from './host-store';
import {
  DATA_OWNER_KEY,
  LAST_SAVE_KEY,
  NO_OWNER,
  UNLOAD_RECORD_KEY,
  exclusively,
  isLater,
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
 * Remove everything the PACKAGE stored but the record of the owner, and read back that
 * it is gone. Runs under `exclusively`, against `store`: a host may uninstall its own
 * meanwhile (the Dashboard's does). The named steps stay beside the index because an
 * older build's can be short of a key. One that fails does not keep the next from
 * running; the whole then rejects.
 */
export async function removeStoredData(store: HostStore): Promise<void> {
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
    () => PersistenceManager.clearAllPersistenceData({}, removing),
    () => clearPersistedSession({ includeClientId: true, store: removing }),
    () => clientSessionManager.clearClientId(removing),
    () => removing.remove([UNLOAD_RECORD_KEY, LAST_SAVE_KEY]),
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

/** The host has somebody else signed in, or nobody: `user`. Nothing was claimed. */
export class SignedInElsewhereError extends Error {
  constructor(readonly user: HostUser | null) {
    super('The account is not the one signed in any more');
  }
}

let claiming: { userId: string; done: Promise<boolean> } | null = null;

/**
 * Make the stored data `userId`'s, before anything of it is read. True if what
 * another account left, or nobody that is recorded, was removed. The server
 * has all of it but the pins and the sidebar's state, which only the browser keeps.
 *
 * The owner becomes nobody first, which stops the other account's open pages from
 * writing, and `userId` last. So a claim that fails on the way rejects and leaves a
 * store the next claim removes again. Where `userId` is the owner already, no write
 * that is refused keeps it out. One claim in flight for a page: whoever asks for the
 * same account meanwhile gets that one.
 *
 * `signedIn` asks the host who is signed in: for anybody else this rejects with
 * `SignedInElsewhereError`. Under the lock, so a sign-in that lands after the answer
 * claims after this, and the store ends as the signed-in account's.
 */
export function claimOwnedStorage(userId: string, signedIn?: () => Promise<HostUser | null>): Promise<boolean> {
  if (claiming?.userId === userId) return claiming.done;
  const done = claim(userId, signedIn).finally(() => {
    if (claiming?.done === done) claiming = null;
  });
  claiming = { userId, done };
  return done;
}

async function claim(userId: string, signedIn?: () => Promise<HostUser | null>): Promise<boolean> {
  if (!userId) throw new Error('Stored data cannot be claimed for no account');
  const store = getHostStore();
  return exclusively(async () => {
    const user = signedIn ? await signedIn() : null;
    if (signedIn && user?.id !== userId) throw new SignedInElsewhereError(user);
    if ((await store.get([DATA_OWNER_KEY]))[DATA_OWNER_KEY] === userId) {
      await settleUnloadRecord(store, userId).catch((error) =>
        log.warn('Could not store the unsaved changes of a closed page', error));
      return false;
    }
    log.info('Removing what another account, or nobody recorded, left stored');
    await store.set({ [DATA_OWNER_KEY]: NO_OWNER });
    await removeStoredData(store);
    await store.set({ [DATA_OWNER_KEY]: userId });
    return true;
  });
}

/** What a closed page had not stored: applied if it is `userId`'s and nothing was saved since, then removed. */
async function settleUnloadRecord(store: HostStore, userId: string): Promise<void> {
  const held = await store.get([UNLOAD_RECORD_KEY, LAST_SAVE_KEY]);
  const record = held[UNLOAD_RECORD_KEY] as UnloadRecord | undefined;
  if (!record) return;
  if (record.owner === userId && isLater(record.mark, held[LAST_SAVE_KEY])) {
    await registerIn(store, Object.keys(record.set));
    await store.remove(record.remove);
    // The mark last: with it stored, this is not applied again.
    const apply = () => store.set({ ...record.set, [LAST_SAVE_KEY]: { ...record.mark, at: Date.now() } });
    await apply().catch(async (error) => {
      if (!/quota/i.test(`${error}`)) throw error;
      await store.remove([UNLOAD_RECORD_KEY]); // What it holds fits in its place.
      await apply();
    });
  }
  await store.remove([UNLOAD_RECORD_KEY]);
}
