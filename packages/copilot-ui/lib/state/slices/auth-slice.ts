import { StateCreator } from 'zustand';
import { createLogger } from '../../../lib/utils/logger';
import { bumpEpoch, clearSessionEnding, markSessionEnding } from '../session-epoch';
import { PersistenceManager } from '../../utils/persistence-manager';
import { clearPersistedSession } from '../../api/session-core';
import { captureStore, purgeOwnedStorage, withStore } from '../../owned-storage';
import { caseCacheManager } from '../../cache/case-cache';
import { clientSessionManager } from '../../session/client-session-manager';
import { idMappingManager, pendingOpsManager } from '../../optimistic';
import type { StoreState } from '../store';
import type { HostUser } from '../../../shared/host';

const log = createLogger('AuthSlice');

/**
 * Decide whether an incoming authenticated auth-state change requires the panel
 * to reload so it re-hydrates from freshly identity-scoped storage.
 *
 * A login or identity switch performed in ANOTHER context reaches an open panel
 * only as this notification. We reload when it:
 *
 * - ESTABLISHES an identity where there was none, which is the pre-panel window
 *   the extension's own sign-in screen cannot cover, because it is not mounted
 *   during startup;
 * - SWITCHES identity under an already-signed-in panel (a shared-profile A→B
 *   switch), where nothing else resets the in-memory case-state slices.
 *
 * In both cases, without a reload the prior user's conversations / titles /
 * active case would be shown to the new user AND re-persisted on the next store
 * write, reversing the identity purge that ran before the notification (#164).
 * Same-user notifications (e.g. a token refresh) never reload.
 *
 * `markSessionEnding()` runs before the reload so the store's `beforeunload`
 * handler CANCELS (rather than flushes) the pending debounced persist —
 * otherwise that flush would write the prior user's snapshotted residue back
 * over the purge.
 */
export function shouldReloadOnAuthChange(
  priorUser: HostUser | null,
  nextUser: HostUser | null,
): boolean {
  if (!nextUser) return false;
  return !priorUser || priorUser.id !== nextUser.id;
}

export interface AuthSlice {
  /** Who the host says is signed in. `null` means nobody. */
  currentUser: HostUser | null;

  /**
   * The identity as the host established it, without reacting to a change.
   * Used at startup, where there is no prior identity to have changed from.
   */
  setSignedInUser: (user: HostUser | null) => void;
  /**
   * The user whose panel is being mounted. Never reloads, and the same user changes
   * nothing. While another's data is being removed, returns that: ask again after it.
   */
  recordSignedInUser: (user: HostUser) => Promise<void> | null;
  /**
   * The identity CHANGED somewhere else. Fences the session on a sign-out and
   * reloads on an identity switch; see `shouldReloadOnAuthChange`.
   *
   * The panel wires this to `HostSession.subscribeAuthState`. WHICH mechanisms
   * carry that fact — a runtime broadcast, a storage key being cleared, another
   * tab's auth layer — is the host's business; this slice names none of them,
   * and so names no credential key either.
   */
  applyHostAuthState: (user: HostUser | null) => void;
}

export const createAuthSlice: StateCreator<StoreState, [], [], AuthSlice> = (set, get) => {
  /** The removal of a signed-out user's stored data, while it runs. */
  let purging: Promise<void> | null = null;

  /**
   * The session is over. Leave nothing of it behind.
   *
   * This used to bump the epoch and null the identity, and that was enough only
   * because the extension reaches sign-out through a screen that ALSO purges. A
   * host whose sign-out arrives as a notification — the web host's account
   * menu, another tab, a hard 401 — left the previous user's conversations,
   * titles, pins, active case and session id in storage and in memory. The next
   * user hydrated them and sent the previous user's `X-Session-Id`.
   *
   * So the reaction to "nobody is signed in" is now the same teardown the
   * extension's identity-change purge performs, wherever it arrives from.
   */
  const signOutLocally = () => {
    // 0. Capture the store SYNCHRONOUSLY, before anything awaits.
    //
    //    A host may unmount the panel and clear its store on the same event
    //    that delivers the null auth state — the Dashboard's shell does — and
    //    the awaits between the steps below are exactly where that cleanup
    //    runs. Re-resolving the store per call then threw `No HostStore
    //    installed` four times and left eight keys behind: a purge that only
    //    works when the host tears down in the right order is not a purge.
    //
    //    The host is fixing its ordering. This does not depend on it.
    const store = captureStore();

    // 1. Fence FIRST, synchronously, before anything awaits: an in-flight writer
    //    whose continuation is already queued sees the moved epoch and skips its
    //    post-await writes rather than repopulating what we are clearing.
    bumpEpoch();
    //    The case-list slot has its own fence, the cache generation. The purge
    //    below removes the key but cannot stop a sidebar fetch already in flight
    //    for the departing user: it would land after the purge, pass its
    //    generation check and rewrite their driven cases, fresh, for whoever
    //    signs in next. Synchronous, and it never waits on the slot's queue.
    caseCacheManager.fence();

    // 2. A queued debounced persist holds a SNAPSHOT of the pre-purge state and
    //    would write it back AFTER the clear below. The store's own guard skips
    //    it while a session is ending, which is exactly what this is.
    markSessionEnding();

    // 3. In-memory. These are module singletons that outlive a session, so the
    //    previous user's id-mappings and pending operations would otherwise leak
    //    into the next one.
    idMappingManager.clear();
    pendingOpsManager.clear();
    set({
      currentUser: null,
      conversations: {},
      conversationTitles: {},
      titleSources: {},
      pendingOperations: {},
      pinnedCases: new Set<string>(),
      writeDeniedCaseIds: {},
      deletingCaseIds: {},
      archivedCaseIds: {},
      activeCaseId: null,
      activeCase: null,
      hasUnsavedNewChat: true,
    });

    // 4. Persisted, and the heartbeat with it. Each step in its own catch: a
    //    throw in one must not skip the others, which is how a failed backend
    //    call used to leave a full set of local residue behind.
    if (!store) {
      // Nothing to purge THROUGH. Said once, at error level, rather than four
      // times from four failing steps: the in-memory teardown above has
      // happened, and the persisted half cannot.
      log.error(
        'Signed out with no host store installed: the in-memory state is cleared, ' +
          'but persisted state could not be purged. The host must install its ' +
          'store before mounting the panel and tear it down after unmounting.',
      );
      return;
    }

    const purge = withStore(store, async () => {
      try {
        // Stops the keep-alive interval as well as clearing the session keys.
        await get().clearSession();
      } catch (error) {
        log.warn('Session teardown failed during sign-out; continuing the purge', error);
      }
      try {
        // No `preservePinnedCases`: pins are case ids belonging to the user who
        // just left, so they go with the rest. This is what the extension's
        // identity-change purge does.
        await PersistenceManager.clearAllPersistenceData();
      } catch (error) {
        log.warn('Persistence purge failed during sign-out', error);
      }
      try {
        // Belt and braces on the session keys: `clearSession` above clears them
        // too, and a throw before it got there is the case this covers.
        await clearPersistedSession({ includeClientId: true });
      } catch (error) {
        log.warn('Session-key clear failed during sign-out', error);
      }
      try {
        // A DIFFERENT key from the `clientId` above: this is the one
        // ClientSessionManager owns and PRESENTS to resume a session. Left
        // behind, the next user's first `/sessions` POST offers the previous
        // user's client id and resumes their session.
        await clientSessionManager.clearClientId();
      } catch (error) {
        log.warn('Client-id clear failed during sign-out', error);
      }
      try {
        // The sweep, and the only step that cannot go stale: everything the
        // package has ever written to the host store, whether or not anyone
        // remembered to name it above. The named steps stay because they do
        // more than delete keys — stop the heartbeat, reset the in-memory
        // singletons — but the STORAGE half of the purge is this one.
        //
        // It reaches only what the PACKAGE wrote. The extension's own keys —
        // its endpoint configuration, its onboarding flag — are written by the
        // host through `getHostStore()` and are not the package's to remove.
        const removed = await purgeOwnedStorage();
        log.debug('Purged the keys the package owns', { count: removed.length });
      } catch (error) {
        log.warn('Owned-storage purge failed during sign-out', error);
      }
      log.info('Signed out: persisted state and in-memory state cleared');
    }).finally(() => { if (purging === purge) purging = null; });
    purging = purge;
  };

  return {
    currentUser: null,

    setSignedInUser: (user) => {
      if (!user) {
        signOutLocally();
        return;
      }
      // A session exists again, so persistence is live again. Without this the
      // flag set by the previous sign-out would latch for the life of a page
      // that never reloads, and nothing would be written for the new user.
      clearSessionEnding();
      set({ currentUser: user });
    },

    recordSignedInUser: (user) => {
      const prior = get().currentUser;
      if (prior?.id === user.id) return null;
      if (prior) signOutLocally();
      if (purging) return purging;
      get().setSignedInUser(user);
      return null;
    },

    applyHostAuthState: (user) => {
      if (!user) {
        log.warn('Auth state cleared by the host - signing out');
        signOutLocally();
        return;
      }

      const priorUser = get().currentUser;
      clearSessionEnding();
      set({ currentUser: user });

      if (shouldReloadOnAuthChange(priorUser, user) && typeof window !== 'undefined') {
        log.warn('Identity established or switched elsewhere — reloading to re-scope in-memory state', {
          priorUserId: priorUser?.id,
          nextUserId: user.id,
        });
        markSessionEnding();
        window.location.reload();
      }
    },

  };
};
