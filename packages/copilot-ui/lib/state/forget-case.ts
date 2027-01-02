/**
 * Forget one case of an account: it was deleted, or cannot be read any more.
 */
import { caseCacheManager } from '../cache/case-cache';
import { idMappingManager, pendingOpsManager } from '../optimistic';
import { ownedStorage, writingFor } from '../owned-storage';
import { createLogger } from '../utils/logger';
import { isCommittedMessage } from '../utils/memory-manager';
import { useAppStore } from './store';
import { changeStoredState, CURRENT_CASE_KEY, FORMER_STATE_KEYS, forgottenCases, leaveOut, NOTHING_STORED, withoutCases, type PanelState } from './stored-state';

const log = createLogger('ForgetCase');

/** `conversations` without those of `ids`, but for the rows the server never took: they are here only, and in no save. */
export function withoutServed(conversations: PanelState['conversations'], ids: ReadonlySet<string>): PanelState['conversations'] {
  const left = leaveOut(conversations, ids);
  if (left === conversations) return left;
  const unsent = [...ids].map((id) => [id, (conversations[id] ?? []).filter((row) => !isCommittedMessage(row))] as const);
  return { ...left, ...Object.fromEntries(unsent.filter(([, rows]) => rows.length > 0)) };
}

/** Out of what this page holds and would save. The open case is closed, as one found gone is. */
function forgetInMemory(caseId: string, ids: Set<string>): void {
  for (const [optimistic, real] of idMappingManager.getState().optimisticToReal) if (real === caseId) ids.add(optimistic);
  for (const id of ids) {
    forgottenCases.add(id);
    idMappingManager.removeMapping(id);
  }
  pendingOpsManager.setCaseArchived(caseId, false);
  // What does not hold the case stays the same object: a page that has not read what is stored must save nothing.
  useAppStore.setState((held) => ({
    conversations: withoutServed(held.conversations, ids),
    conversationTitles: leaveOut(held.conversationTitles, ids),
    titleSources: leaveOut(held.titleSources, ids),
    ...([...held.pinnedCases].some((id) => ids.has(id)) && { pinnedCases: new Set([...held.pinnedCases].filter((id) => !ids.has(id))) }),
    ...([held.activeCaseId, held.activeCase?.case_id].some((id) => id && ids.has(id)) && { activeCaseId: null, activeCase: null }),
  }));
}

/**
 * For a host, after it deleted `caseId` (the server's id): remove that case, and no other,
 * from what the package stores for `userId`, and from this page's memory if it is theirs.
 * It needs `setHostStore`, and neither a panel nor a claim. Where the stored data is another
 * account's it does nothing. Rejects when something could not be removed. Another open page
 * that still holds the case can save it again, until it finds the case gone itself.
 */
export async function forgetStoredCase(userId: string, caseId: string): Promise<void> {
  const ids = new Set([caseId]);
  if (writingFor() === userId) forgetInMemory(caseId, ids);
  // Each takes its turn of the lock, in this order: behind a save that waits for it already.
  await Promise.all([
    changeStoredState(userId, (held) => (held === NOTHING_STORED ? held : withoutCases(held, ids))),
    ownedStorage.change(CURRENT_CASE_KEY, (held) => {
      const open = held as { owner?: string; caseId?: string } | undefined;
      return open?.owner === userId && ids.has(open.caseId ?? '') ? undefined : held;
    }, userId),
    caseCacheManager.forgetCase(caseId, userId),
    ownedStorage.remove(FORMER_STATE_KEYS, userId), // An older build's, which nothing reads.
  ]);
}

/** The package's own: a case the user deleted here, or that a read found gone. */
export function forgetGoneCase(caseId: string): void {
  const userId = writingFor();
  if (userId) forgetStoredCase(userId, caseId).catch((error) => log.warn('Could not remove a case that is gone from what is stored', { caseId, error }));
}
