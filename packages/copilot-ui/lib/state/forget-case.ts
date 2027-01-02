/** Forget one case of an account: it was deleted, or is found gone. */
import { caseCacheManager } from '../cache/case-cache';
import { idMappingManager, pendingOpsManager } from '../optimistic';
import { ownedStorage, writingFor } from '../owned-storage';
import { createLogger } from '../utils/logger';
import { isCommittedMessage } from '../utils/memory-manager';
import { changeUnsaved } from './store';
import { changeStoredState, CURRENT_CASE_KEY, deletedCases, FORMER_STATE_KEYS, leaveOut, NOTHING_STORED, withoutCases, type PanelState } from './stored-state';

const log = createLogger('ForgetCase');

/** `conversations` without those of `ids`, but for the rows the server never took: they are here only, and in no save. */
export function withoutServed(conversations: PanelState['conversations'], ids: ReadonlySet<string>): PanelState['conversations'] {
  const left = leaveOut(conversations, ids);
  if (left === conversations) return left;
  const unsent = [...ids].map((id) => [id, (conversations[id] ?? []).filter((row) => !isCommittedMessage(row))] as const);
  return { ...left, ...Object.fromEntries(unsent.filter(([, rows]) => rows.length > 0)) };
}

/** This case out of this page's memory, if it is `userId`'s, and out of what is stored for them: nothing else is written. Only one `deleted` is left out of later saves. */
async function forget(userId: string, caseId: string, deleted: boolean): Promise<void> {
  const ids = new Set([caseId, ...[...idMappingManager.getState().optimisticToReal].flatMap(([id, real]) => (real === caseId ? [id] : []))]);
  if (deleted) ids.forEach((id) => deletedCases.add(id));
  if (writingFor() === userId) {
    ids.forEach((id) => idMappingManager.removeMapping(id));
    pendingOpsManager.setCaseArchived(caseId, false);
    changeUnsaved((held) => ({
      conversations: withoutServed(held.conversations, ids),
      conversationTitles: leaveOut(held.conversationTitles, ids),
      titleSources: leaveOut(held.titleSources, ids),
      pinnedCases: new Set([...held.pinnedCases].filter((id) => !ids.has(id))),
      // The open case is closed, as one found gone is.
      ...([held.activeCaseId, held.activeCase?.case_id].some((id) => id && ids.has(id)) && { activeCaseId: null, activeCase: null }),
    }));
  }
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

/**
 * For a host, after it deleted `caseId` (the server's id): remove that case, and no other, from
 * what the package stores for `userId`, and from this page's memory and later saves. It needs
 * `setHostStore`, and neither a panel nor a claim. Where the stored data is another account's
 * it removes nothing. Rejects when something could not be removed. Another open page that still
 * holds the case can save it again, until it finds the case gone itself.
 */
export const forgetStoredCase = (userId: string, caseId: string): Promise<void> => forget(userId, caseId, true);

/** The package's own: a case the user deleted here, or one found gone, which can come back and is then stored like any other. */
export function forgetCaseHere(caseId: string, how: 'deleted' | 'gone'): void {
  const userId = writingFor();
  if (userId) forget(userId, caseId, how === 'deleted').catch((error) => log.warn('Could not remove a case from what is stored', { caseId, how, error }));
}
