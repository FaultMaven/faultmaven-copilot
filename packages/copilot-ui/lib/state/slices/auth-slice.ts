import { StateCreator } from 'zustand';
import { createLogger } from '../../../lib/utils/logger';
import { bumpEpoch, clearSessionEnding, isSessionEnding, markSessionEnding } from '../session-epoch';
import { captureStore, DATA_OWNER_KEY, exclusively, writeOnlyFor, writingFor } from '../../owned-storage';
import { claimOwnedStorage, removeStoredData } from '../../stored-data';
import { caseCacheManager } from '../../cache/case-cache';
import { queryClient } from '../../api/query-client';
import { clientSessionManager } from '../../session/client-session-manager';
import { idMappingManager, pendingOpsManager } from '../../optimistic';
import { NO_SESSION } from './session-slice';
import type { StoreState } from '../store';
import type { HostSession, HostUser } from '../../../shared/host';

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
   * The session whose panel is being mounted. Never reloads. A session new to the page
   * first claims the stored data for its user, also for the user the store holds
   * already: another tab may have changed whose it is. Returns that claim: ask again
   * after it. It rejects when what another account left could not be removed, and with
   * `SignedInElsewhereError` when the host has somebody else signed in, or nobody.
   */
  recordSignedInUser: (session: Pick<HostSession, 'user' | 'signedInUser'>) => Promise<void> | null;
  /**
   * The identity CHANGED somewhere else. Fences the session on a sign-out and on an
   * identity switch, which also reloads; see `shouldReloadOnAuthChange`.
   *
   * The panel wires this to `HostSession.subscribeAuthState`. WHICH mechanisms
   * carry that fact — a runtime broadcast, a storage key being cleared, another
   * tab's auth layer — is the host's business; this slice names none of them,
   * and so names no credential key either.
   */
  applyHostAuthState: (user: HostUser | null) => void;
}

export const createAuthSlice: StateCreator<StoreState, [], [], AuthSlice> = (set, get) => {
  /** The sessions whose user the stored data was claimed for, since somebody last left. */
  let claimed = new WeakSet<object>();
  /** The claim the epoch last moved for: two panels can share one. */
  let fencedFor: Promise<boolean> | null = null;

  /** The page is `user`'s from here on. What another account on it had in flight is over first, and its session goes. */
  const establish = (user: HostUser) => {
    const prior = get().currentUser;
    const changed = !!prior && prior.id !== user.id;
    if (changed) bumpEpoch();
    set({ currentUser: user, ...(changed && NO_SESSION) });
  };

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
    // Who is leaving, before the state forgets it. A host can say it twice.
    const leaving = get().currentUser?.id ?? writingFor();
    claimed = new WeakSet();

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
    queryClient.clear();
    // Whoever owns the store by now: what these remove from it is step 4's.
    const memoryOnly = { remove: async () => {} };
    void get().clearSession(memoryOnly);
    void clientSessionManager.clearClientId(memoryOnly);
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
      goneCaseNotice: null,
      hasUnsavedNewChat: true,
      viewingDocument: null,
      isDocumentModalOpen: false,
      sidebarCollapsed: false,
    });

    // 4. Persisted.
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

    void exclusively(async () => {
      // Another tab may have signed somebody in since: what is stored is theirs then.
      // An owner that cannot be read is taken for the one who leaves.
      const owner = await store.get([DATA_OWNER_KEY]).then((held) => held[DATA_OWNER_KEY], () => undefined);
      if (owner && leaving && owner !== leaving) {
        log.info('Signed out: the stored data is another account\'s by now, and stays');
        return;
      }
      await removeStoredData(store);
      log.info('Signed out: persisted state and in-memory state cleared');
    }).catch((error) => log.warn('Could not remove everything stored at the sign-out', error));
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
      establish(user);
    },

    recordSignedInUser: (session) => {
      const { user } = session;
      const prior = get().currentUser;
      if (prior && prior.id !== user.id) signOutLocally();
      if (!claimed.has(session)) {
        // From here on, not from the claim's end: what this page asks to write
        // meanwhile waits for the claim, and is dropped if it fails. Not on a page
        // that is about to reload for this user: its memory is still the former one's.
        if (prior?.id !== user.id || !isSessionEnding()) writeOnlyFor(user.id);
        const claim = claimOwnedStorage(user.id, () => session.signedInUser());
        const round = claimed; // Another once somebody left: then this is claimed again.
        return claim.then((removed) => {
          round.add(session);
          // What the session before left in flight is not this one's.
          if (removed && fencedFor !== claim) bumpEpoch();
          fencedFor = claim;
        });
      }
      if (prior?.id !== user.id) get().setSignedInUser(user);
      return null;
    },

    applyHostAuthState: (user) => {
      if (!user) {
        log.warn('Auth state cleared by the host - signing out');
        signOutLocally();
        return;
      }

      // Said twice, the second changes nothing: a reload the first began stays begun.
      const priorUser = get().currentUser;
      establish(user);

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
