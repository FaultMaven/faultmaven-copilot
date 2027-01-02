import { StateCreator } from 'zustand';
import {
  canStoreSession,
  clearPersistedSession,
  clearPersistedSessionIf,
  refreshSession as coreRefreshSession,
} from '../../api/session-core';
import { heartbeatSession } from '../../api/services/session-service';
import { getEpoch } from '../session-epoch';
import { createLogger } from '../../../lib/utils/logger';
import type { StoreState } from '../store';
import type { HostStore } from '../../../shared/host';
import { DATA_OWNER_KEY, ownedStorage } from '../../owned-storage';
import { ErrorClassifier } from '../../errors/classifier';
import { hasServerDirectedWait, MAX_AUTO_RETRY_WAIT_MS } from '../../errors/types';

const log = createLogger('SessionSlice');

// Keep-alive ping interval. The server reaps an investigation session after N
// min of inactivity (redis_session_store default_ttl, 30 min by default). Real
// requests already refresh that TTL; this ping only covers long panel-open-but-
// idle stretches (e.g. reading a report) so the session isn't reaped mid-read.
// The 10-min default is the largest interval that still tolerates one missed
// beat within the default 30-min TTL (2 × 10 < 30) — MV3 timers can be throttled,
// so leave that margin. Overridable via VITE_HEARTBEAT_INTERVAL_MS for operators
// who tune the server TTL (mirrors the VITE_POLL_* knobs).
const HEARTBEAT_INTERVAL_MS = Number(
  import.meta.env.VITE_HEARTBEAT_INTERVAL_MS ?? 10 * 60 * 1000
);

// After an ensure (init, tick or retry) that failed or got no session the next
// waits 15 s, doubling each time up to 60 s and reset on success, each wait
// jittered by ±20% so panels that failed together do not retry together
// (faultmaven#1460). 60 s, not the heartbeat interval: a credential back after a
// long outage, or stored data that is the account's again, is used within a minute.
const ENSURE_RETRY_MS = 15_000;
const ENSURE_RETRY_MAX_MS = 60_000;
const ENSURE_RETRY_JITTER = 0.2;

export interface SessionSlice {
  sessionId: string | null;
  isSessionInitialized: boolean;
  sessionError: string | null;

  // Actions
  initializeSession: (shouldInitialize: boolean, ownerId: string) => Promise<void>;
  /**
   * The owner's session id, or `null` when there is none to be had: the session
   * ended or the panel moved to another user meanwhile, or the stored data is not this
   * account's (another page may be claiming it). No failure; while the panel's session
   * goes on, `initializeSession`'s scheduler asks again as after one.
   */
  refreshSession: () => Promise<string | null>;
  /** Stop the heartbeat and the ensure retries (the panel unmounted). */
  stopSessionTimers: () => void;
  /** `store`: where the session's keys are removed from, when not the package's own. */
  clearSession: (store?: Pick<HostStore, 'remove'>) => Promise<void>;
}

/** What the store holds of a session when there is none. */
export const NO_SESSION = { sessionId: null, isSessionInitialized: false, sessionError: null };

export const createSessionSlice: StateCreator<StoreState, [], [], SessionSlice> = (set, get) => {
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  // The one pending ensure retry, when it is due, and the wait the next one gets.
  let ensureRetry: ReturnType<typeof setTimeout> | null = null;
  let ensureRetryAt = 0;
  let ensureRetryMs = ENSURE_RETRY_MS;
  // The panel's signed-in user: the only user this slice mints for, and the
  // owner a stored session must have to be reused (faultmaven#1460).
  let owner: string | null = null;

  const stopRetry = () => {
    if (ensureRetry) clearTimeout(ensureRetry);
    ensureRetry = null;
    ensureRetryMs = ENSURE_RETRY_MS;
  };

  const stopHeartbeat = () => {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    stopRetry();
  };

  return {
    ...NO_SESSION,

    initializeSession: async (shouldInitialize: boolean, ownerId: string) => {
      if (!shouldInitialize) {
        log.debug('Session initialization skipped - waiting for first-run completion');
        return;
      }

      // Synchronously, before any await: an overlapping init then replaces
      // this timer instead of adding a second, and a sign-out during the
      // ensure below finds a timer to stop.
      stopHeartbeat();
      owner = ownerId;

      // Keep-alive heartbeat, started whatever the ensure below concludes: a
      // mint refused at mount is retried by the scheduler below, and each tick
      // ensures before it beats. Pings the server so an
      // open-but-idle panel keeps its investigation session warm. Fully
      // non-fatal: heartbeatSession does not route through the auto-logout
      // fetch wrapper, and any error is swallowed.
      //
      // The epoch this started under is what STOPS it. It used to ask
      // TokenManager whether anyone was still signed in, which is a question
      // about a credential this slice does not own — and it only skipped a
      // beat, so a sign-out in another context left the timer running
      // forever. A sign-out anywhere bumps the epoch, so comparing it both
      // answers the question the shared UI is allowed to ask and lets the
      // interval clear itself.
      const startedEpoch = getEpoch();
      // Whether this init's timers still run: not stopped (clearSession, a
      // re-init) and not outlived by the session they started under.
      const live = () => heartbeatInterval === interval && getEpoch() === startedEpoch;

      // `serverWait`: what the server directed, 0 when it said nothing.
      const scheduleRetry = (serverWait: number) => {
        if (!live()) return;
        const jitter = 1 + ENSURE_RETRY_JITTER * (2 * Math.random() - 1);
        // A floor, not a replacement: never sooner than the backoff or the server's wait.
        let wait = Math.max(ensureRetryMs * jitter, serverWait);
        if (ensureRetry) {
          // One that waits already is put off by a later time the server directed, and by nothing else.
          if (!serverWait || Date.now() + serverWait <= ensureRetryAt) return;
          clearTimeout(ensureRetry);
          wait = serverWait;
        } else ensureRetryMs = Math.min(ensureRetryMs * 2, ENSURE_RETRY_MAX_MS);
        ensureRetryAt = Date.now() + wait;
        ensureRetry = setTimeout(() => {
          ensureRetry = null;
          ensure().catch(() => {});
        }, wait);
      };

      // The one ensure scheduler (faultmaven#1460): a failed ensure is retried
      // on the backoff above, never sooner than a wait the server directed (a
      // rate-limited mint's Retry-After). Before it, a mint refused at init got
      // one retry and then waited for the next tick, 10 minutes by default. A
      // retry with no usable token can still cost one renewal call in a host
      // that renews near expiry (the Dashboard); the mint itself is not sent
      // without a bearer. An ensure that answers `null` under a session that goes on
      // found the stored data not this account's: it is asked again alike, a read of the
      // store and no mint, so that the page has its session soon after the data is its own.
      const ensure = async (): Promise<string | null> => {
        if (!live()) return null;
        try {
          const sessionId = await get().refreshSession();
          if (sessionId === null) scheduleRetry(0);
          else if (live()) stopRetry();
          return sessionId;
        } catch (error) {
          const classified = ErrorClassifier.classify(error);
          // Capped at the longest wait this client sits through on its own
          // (`MAX_AUTO_RETRY_WAIT_MS`): an hourly bucket's longer wait is
          // retried into every 2 minutes, and a wait past 2^31-1 ms would
          // overflow the timer, which then fires at once.
          scheduleRetry(hasServerDirectedWait(classified)
            ? Math.min(classified.retryAfterMs, MAX_AUTO_RETRY_WAIT_MS)
            : 0);
          throw error;
        }
      };

      const interval = setInterval(async () => {
        try {
          if (getEpoch() !== startedEpoch) {
            stopHeartbeat();
            log.debug('Session ended; heartbeat stopped');
            return;
          }
          // A no-op when the stored session is this user's; mints when not, so
          // a beat is only ever sent for a session the user owns.
          const sessionId = await ensure();
          if (sessionId) {
            try {
              await heartbeatSession(sessionId);
            } catch (error) {
              // Gone (404), or not ours (403: defensive, the server's heartbeat
              // answers none today). Drop it and re-ensure at once rather than
              // at the next tick; a failure there goes to the scheduler.
              const status = (error as { status?: number }).status;
              if (status === 404 || status === 403) {
                await clearPersistedSessionIf(sessionId);
                if (get().sessionId === sessionId) set({ sessionId: null });
                await ensure().catch(() => {});
              }
              throw error;
            }
            log.debug('Session heartbeat sent', { sessionId });
          }
        } catch (error) {
          log.warn('Session heartbeat failed (non-fatal)', error);
        }
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatInterval = interval;

      try {
        // Through refreshSession, which routes through session-core.refreshSession
        // (cross-context Web-Locks single-flight + owner re-check + persist) and
        // updates the store. Calling createSession() directly here let two
        // contexts — e.g. a sidepanel in each of several browser windows — herd
        // parallel /sessions POSTs. A thrown "no session_id persisted" propagates
        // to the catch below and becomes sessionError (init never rejects).
        await ensure();
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        log.error('Session initialization failed', error);
        // Not of a session that is over: the store is the next one's by now.
        if (live()) set({ ...NO_SESSION, sessionError: errorMessage });
      }
    },

    refreshSession: async (): Promise<string | null> => {
      // Fence the store repopulation below: a logout racing a 401-retry refresh
      // must not re-seed the store's sessionId for the session that just ended.
      // (The storage-layer persist happens inside coreRefreshSession and is
      // fenced there; this guard covers the store, which is what the UI reads.)
      const epoch = getEpoch();
      try {
        log.info('Refreshing session');

        // Never read back a session for nobody: a stored one may be another
        // user's (faultmaven#1460).
        if (!owner) throw new Error('No signed-in user to ensure a session for');
        const ownerId = owner;
        // Whether what this call reads back may still be stored: the session
        // has not ended (the epoch) and the panel has not moved to another
        // user (a re-init, which moves no epoch).
        const superseded = (): boolean => {
          if (epoch === getEpoch() && owner === ownerId) return false;
          log.info('Session ended or changed hands during refresh — not repopulating store sessionId');
          return true;
        };

        // Route through session-core's refresh, which is single-flighted across
        // contexts via the Web Locks API and persists the new session_id.
        // Calling createSession() directly here bypassed that mutex, so
        // concurrent callers (this slice's refresh + the 401-retry path in
        // client.ts, or two panels) herded parallel /sessions POSTs; it also
        // duplicated the persistence logic that could drift from session-core.
        await coreRefreshSession(ownerId);

        // Before requiring a stored id: a mint the session outlived persisted
        // nothing, and that is not a failure.
        if (superseded()) return null;

        const stored = (await ownedStorage.get(['sessionId', 'sessionUserId', DATA_OWNER_KEY])) as
          { sessionId?: string; sessionUserId?: string };
        const sessionId = stored.sessionId;
        // The owner's only: without Web Locks, another account's ensure can
        // have stored its session since ours (faultmaven#1460).
        if (!sessionId || stored.sessionUserId !== ownerId) {
          if (!canStoreSession(stored)) return null;
          throw new Error("Session refresh did not persist a session_id for the panel's user");
        }
        if (superseded()) return null;

        set({
          sessionId,
          isSessionInitialized: true,
          sessionError: null
        });

        return sessionId;
      } catch (error) {
        log.error('Session refresh failed', error);
        throw error;
      }
    },

    stopSessionTimers: stopHeartbeat,

    clearSession: async (store) => {
      stopHeartbeat();
      owner = null;

      try {
        // The single clear. A local key list here is how three call sites came
        // to disagree about which keys a cleared session leaves behind.
        await clearPersistedSession({ includeClientId: true, store });
        set(NO_SESSION);
        log.info('Session cleared');
      } catch (error) {
        log.error('Failed to clear session', error);
      }
    }
  };
};
