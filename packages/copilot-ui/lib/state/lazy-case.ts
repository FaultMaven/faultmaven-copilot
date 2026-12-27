/**
 * A case created lazily, by the first message or upload on a new chat (#334).
 *
 * The create takes a round-trip, and the user can go elsewhere meanwhile: open
 * another case from the sidebar, or start another new chat. So the create is
 * given an identity of its own when it starts: a fresh optimistic case id, set
 * as the active case (`claimLazyCase`). The panel is still where the create
 * left it exactly when the active case is still that id. A comparison with the
 * active id the create started from cannot tell: that is usually `null`, and a
 * user who opened case B and then a new chat is back on `null` without being on
 * this create's chat.
 *
 * When the create lands (`landLazyCase`), the optimistic id is reconciled to
 * the real one everywhere it lives, whichever case is open; the panel moves to
 * the new case only while it still shows the optimistic one. The new case
 * reaches the sidebar either way, through `reloadDrivenCaseList` (drop the
 * slot, then reload): it is on no cached page, and if its turn fails no
 * post-turn read will list it. A failed create (`abandonLazyCase`) rolls back
 * only its own pointer.
 *
 * Shared by the two turn-sending paths (message and upload), which each send
 * their own create request through `createLazyCase`.
 */
import { createCase, type CreateCaseRequest } from '../api';
import { IdempotencyKeyReuseError, RequestInProgressError } from '../errors/types';
import type { UserCase } from '../../types/case';
import { idMappingManager, OptimisticIdGenerator } from '../optimistic';
import { createLogger } from '../utils/logger';
import { resilientOperation } from '../utils/resilient-operation';
import { reloadDrivenCaseList } from './case-list-reload';
import { getEpoch } from './session-epoch';
import { useAppStore } from './store';
import { isAmbiguousFailure } from './unsent-attachments';

const log = createLogger('lazy-case');

type ClaimListener = (optimisticId: string) => void;
const claimListeners = new Set<ClaimListener>();

/**
 * Hear each lazy case as it is claimed; returns the unsubscribe. The composer
 * listens while its own send is in flight, so it can tell the case that send
 * created from one the user opened meanwhile (#339).
 */
export function onLazyCaseClaimed(listener: ClaimListener): () => void {
  claimListeners.add(listener);
  return () => {
    claimListeners.delete(listener);
  };
}

/** Point the panel at a case about to be created; returns its optimistic id. */
export function claimLazyCase(): string {
  const optimisticId = OptimisticIdGenerator.generateCaseId();
  // Before the pointer moves, so a listener knows the id when the panel shows it.
  claimListeners.forEach((listener) => listener(optimisticId));
  const store = useAppStore.getState();
  void store.setActiveCaseId(optimisticId);
  store.setHasUnsavedNewChat(false);
  return optimisticId;
}

/** One slot each: the bodies differ and the server fingerprints them, so a shared key would be refused. */
type LazyCreatePath = 'message' | 'upload';

/**
 * The `Idempotency-Key` of a path's create, held from the start of its send
 * (faultmaven#3227). A create that may have committed keeps it, so the resend
 * replays that case instead of making a second one. A key serves one new chat:
 * a success on either path, a session change or opening a case drops it, and a
 * create still in flight (a panel mounted again) does not share it.
 */
const heldKeys = new Map<LazyCreatePath, { key: string; epoch: number; sending: boolean; ambiguous: boolean }>();

/** Forget both keys: the new chat they were made for is over. */
export function dropHeldCreateKeys(): void {
  heldKeys.clear();
}

/** Create the case claimed as `optimisticId`, under the path's held key or, with none, that id. */
export async function createLazyCase(
  path: LazyCreatePath,
  optimisticId: string,
  request: CreateCaseRequest,
): Promise<UserCase> {
  const epoch = getEpoch();
  const prior = heldKeys.get(path);
  const held = prior && prior.epoch === epoch && !prior.sending
    ? prior
    : { key: optimisticId, epoch, sending: false, ambiguous: false };
  held.sending = true;
  heldKeys.set(path, held);
  try {
    const newCase = await resilientOperation({
      operation: async () => {
        try {
          return await createCase(request, { idempotencyKey: held.key });
        } catch (error) {
          // Every attempt counts, not only the last: the first may have committed.
          held.ambiguous ||= isAmbiguousFailure(error);
          throw error;
        }
      },
      context: { operation: 'case_create', metadata: { optimisticId } },
      // Safe to retry a network failure: every attempt carries the one key.
      idempotent: true,
    });
    dropHeldCreateKeys();
    return newCase;
  } catch (error) {
    const spent = !held.ambiguous || error instanceof IdempotencyKeyReuseError;
    if (spent && heldKeys.get(path) === held) heldKeys.delete(path);
    throw error;
  } finally {
    held.sending = false;
  }
}

/**
 * The create for `optimisticId` returned `newCase`. Called after the caller's
 * session-epoch check, with that same `epoch`.
 */
export async function landLazyCase(optimisticId: string, newCase: UserCase, epoch: number): Promise<void> {
  const realCaseId = newCase.case_id;
  const store = useAppStore.getState();
  idMappingManager.addMapping(optimisticId, realCaseId);

  // Every write from here to the pointer's storage write is synchronous, so a
  // logout cannot land between them.
  store.setConversations(prev => {
    const optimisticConversation = prev[optimisticId];
    if (!optimisticConversation) return prev;

    const updated = { ...prev };
    delete updated[optimisticId];
    updated[realCaseId] = optimisticConversation;
    return updated;
  });

  store.setConversationTitles(prev => {
    const optimisticTitle = prev[optimisticId];
    if (optimisticId === realCaseId || !optimisticTitle) return prev;

    // Carry a title the user set on the optimistic case over to the real id —
    // and nothing else. This used to write `newCase.title`, which for a
    // just-created case is the backend placeholder `Case-YYMMDD-N`. Because
    // the store wins over the backend title in `selectCaseTitle`, that pinned
    // the placeholder ahead of the real title the server writes moments later,
    // and the sidebar kept showing `Case-YYMMDD-N` for a case that had been
    // named (fm#1069). With no entry, the backend title renders.
    const updated = { ...prev };
    updated[realCaseId] = optimisticTitle;
    delete updated[optimisticId];
    return updated;
  });

  store.setTitleSources(prev => {
    const optimisticSource = prev[optimisticId];
    if (!optimisticSource) return prev;

    const updated = { ...prev };
    delete updated[optimisticId];
    if (optimisticSource === 'user') {
      updated[realCaseId] = optimisticSource;
    }
    return updated;
  });

  // The row and pointer switch together, so neither is ever another case's.
  if (useAppStore.getState().activeCaseId === optimisticId) {
    store.setActiveCase(newCase);
    await store.setActiveCaseId(realCaseId);
  } else {
    log.info('Case created after the user left it; leaving the open case alone', {
      optimisticId,
      realCaseId,
    });
  }

  log.info('Case ID reconciliation completed', { optimisticId, realCaseId });
  void reloadDrivenCaseList(epoch);
}

/**
 * The create for `optimisticId` failed with `error`: no mapping exists, and an
 * active id left on it would make the next submit POST a turn against an
 * optimistic id. Clear it (which also removes `faultmaven_current_case`) and
 * reopen the new chat composer, but only while the panel still shows it. An
 * earlier try that may still be running may make the case: the list is reloaded.
 */
export async function abandonLazyCase(optimisticId: string, error: unknown, epoch: number): Promise<void> {
  const store = useAppStore.getState();
  if (store.activeCaseId === optimisticId) {
    await store.setActiveCaseId(null);
    store.setHasUnsavedNewChat(true);
  }
  if (error instanceof RequestInProgressError) void reloadDrivenCaseList(epoch);
}
