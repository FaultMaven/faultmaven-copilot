import { create } from 'zustand';
import { createAppSlice, AppSlice } from './slices/app-slice';
import { createAuthSlice, AuthSlice } from './slices/auth-slice';
import { createSessionSlice, SessionSlice } from './slices/session-slice';
import { createCasesSlice, CasesSlice } from './slices/cases-slice';
import { createPendingOpsSlice, PendingOpsSlice } from './slices/pending-ops-slice';
import { debounce } from '../utils/debounce';
import { createLogger } from '../utils/logger';
import { idMappingManager, OptimisticConversationItem } from '../optimistic';
import { memoryManager } from '../utils/memory-manager';
import { getEpoch, isSessionEnding } from './session-epoch';
import { writeOnlyFor, writingFor } from '../owned-storage';
import { saveStoredState } from './stored-state';

const log = createLogger('Store');

export type StoreState = AppSlice & AuthSlice & SessionSlice & CasesSlice & PendingOpsSlice;

// The store-state fields whose change is saved, and which the hydrate sets. They are
// stored in one value with the id mappings, which come from idMappingManager: a field
// added here is added to `PanelState` (`stored-state.ts`) and to the save below too.
export const PERSISTED_STATE_KEYS = [
  'conversationTitles',
  'titleSources',
  'conversations',
  'pinnedCases'
] as const;

export const useAppStore = create<StoreState>()((set, get, store) => ({
  ...createAppSlice(set, get, store),
  ...createAuthSlice(set, get, store),
  ...createSessionSlice(set, get, store),
  ...createCasesSlice(set, get, store),
  ...createPendingOpsSlice(set, get, store)
}));

// Debounced persistence helper
export const debouncedPersist = debounce(
  async (stateToSave: {
    conversationTitles: Record<string, string>;
    titleSources: Record<string, 'user' | 'backend' | 'system'>;
    conversations: Record<string, OptimisticConversationItem[]>;
    pinnedCases: string[];
  }) => {
    // Never persist during a teardown/hand-off reload: the pending call snapshots the
    // ending session's state, which can be a prior user's just-purged residue. The
    // beforeunload handler already cancels the pending call; this guard also covers the
    // millisecond window where the debounce timer could expire naturally between
    // reload() and beforeunload, making the teardown invariant independent of event
    // ordering (#164).
    if (isSessionEnding()) return;

    try {
      // Persist committed conversation data only: drop transient (optimistic /
      // loading / failed) messages and cap growth, so a reload never rehydrates
      // a stuck "thinking" spinner or a soon-to-be-duplicated optimistic turn,
      // and storage cannot grow without bound across a long-lived side panel.
      const safeConversations = memoryManager.sanitizeAndCapForPersistence(
        stateToSave.conversations,
        useAppStore.getState().activeCaseId ?? undefined
      );

      // NOTE: pendingOperations is deliberately NOT persisted. Its retry/rollback
      // functions are closures that cannot survive JSON serialization, so a
      // "restored" pending operation could never actually retry or roll back.
      // pendingOpsManager is the single in-session source of truth; after a
      // reload, in-flight/failed turns are reconciled from the backend instead.

      const mappings = idMappingManager.getState();
      // With no account claimed there is nobody to store it for.
      const userId = writingFor();
      if (!userId) return;
      await saveStoredState(userId, {
        conversations: safeConversations,
        conversationTitles: stateToSave.conversationTitles,
        titleSources: stateToSave.titleSources,
        pinnedCases: stateToSave.pinnedCases,
        idMappings: {
          optimisticToReal: Object.fromEntries(mappings.optimisticToReal),
          realToOptimistic: Object.fromEntries(mappings.realToOptimistic),
        },
      });
      log.debug('Store batched save completed');
    } catch (error) {
      log.error('Store batched save failed', error);
    }
  },
  { wait: 1000 }
);

// Subscribe to store updates
let previousState = useAppStore.getState();

useAppStore.subscribe((state) => {
  if (PERSISTED_STATE_KEYS.some((key) => state[key] !== previousState[key])) {
    previousState = state;
    // A sign-out's reset, whose session's change goes too: neither is the next account's to save.
    if (isSessionEnding()) return debouncedPersist.cancel();
    debouncedPersist({
      conversationTitles: state.conversationTitles,
      titleSources: state.titleSources,
      conversations: state.conversations,
      pinnedCases: Array.from(state.pinnedCases)
    });
  }
});

/** The session (its epoch) whose stored state this page has read: before that, a save puts less over it. */
let readFor = -1;
/** Put what is stored into the store. That is no change to save. */
export function hydrateStore(stored: Pick<StoreState, (typeof PERSISTED_STATE_KEYS)[number]>): void {
  useAppStore.setState(stored);
  debouncedPersist.cancel();
  readFor = getEpoch();
}
/** Change the store where what is stored is changed apart from it: no change to save. A save that waits its second already still comes, with this in it. */
export function changeUnsaved(change: (held: StoreState) => Partial<StoreState>): void {
  const waiting = debouncedPersist.pending();
  useAppStore.setState(change);
  if (!waiting) debouncedPersist.cancel();
}

/** Save at once what would wait its second. Returns the last save: another one once something changed. */
export const saveNow = () => (readFor === getEpoch() ? debouncedPersist.flush() : undefined);

/**
 * For a host to say that `userId` has signed out, for the page's life: with no panel mounted
 * nobody hears `subscribeAuthState`, whose `null` does the same. Said twice, it does no
 * harm; said late, it leaves another account's panel and stored data alone. Before
 * `setHostStore` it throws nothing, and what is stored waits for the next claim.
 * Said late for `userId` signed in again it empties their panel: an id cannot tell them apart.
 */
export function accountSignedOut(userId: string): void {
  // Not `writingFor()`: that can be who signed out here last. A panel that waits claims again.
  const here = useAppStore.getState().currentUser?.id;
  if (here && here !== userId) return;
  writeOnlyFor(userId);
  useAppStore.getState().applyHostAuthState(null);
}

// Flush any pending persist on a normal unload and wait for nothing: a page that
// dies first loses its last second. But on a teardown/hand-off reload (logout / identity switch), CANCEL
// instead: the pending persist snapshots the ending session's in-memory state,
// which can be a prior user's just-purged residue — flushing it would write that
// residue back to storage after the purge and re-home it under the new owner
// (#164). The reload paths call `markSessionEnding()` before reloading.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (isSessionEnding()) {
      debouncedPersist.cancel();
    } else {
      debouncedPersist.flush();
    }
  });
}
