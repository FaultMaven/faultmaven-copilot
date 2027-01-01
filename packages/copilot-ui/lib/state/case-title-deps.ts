/**
 * The panel's wiring for `applyCaseTitleChange`: the store, the `PUT`, and
 * what a failed write shows. Out of the JSX prop so it is testable; inside it,
 * reverting either failure arm left every test passing.
 */
import { updateCaseTitle } from '../api/services/case-service';
import { ErrorClassifier } from '../errors/classifier';
import {
  CaseArchivedError, CaseNotFoundError, CaseTerminalError, TitleNotChangedError, UserFacingError,
} from '../errors/types';
import type { CaseTitleChangeDeps } from './case-title-change';
import { getEpoch } from './session-epoch';
import { saveNow, useAppStore } from './store';
import { readBackRefusedWrite } from './write-refused';

/**
 * A failed rename: the server's reason, or the class's own words where it gave none and for a closed or
 * archived case. Shown whole: a notice, and a case gone, which the panel says too (one toast).
 */
function titleNotChanged(error: unknown): UserFacingError {
  const own = ErrorClassifier.classify(error);
  if (own.category === 'notice' || own instanceof CaseNotFoundError) return own;
  const { serverText } = (own.originalError ?? {}) as { serverText?: string };
  const ownWords = own instanceof CaseTerminalError || own instanceof CaseArchivedError;
  return new TitleNotChangedError((!ownWords && serverText) || own.userMessage, own);
}

export function titleChangeDeps(
  showError: (error: unknown) => void,
  log?: CaseTitleChangeDeps['log'],
): CaseTitleChangeDeps {
  // Built per change, as the write starts: a read-back after a sign-out
  // during the write acts on nothing.
  const epoch = getEpoch();
  return {
    readStore: () => useAppStore.getState(),
    // Nothing is put back into the next account's page. The second write, of a change and of its
    // rollback, saves both at once: a stored title outranks the server's, so an older one would stay.
    setConversationTitles: (updater) => { if (epoch === getEpoch()) useAppStore.getState().setConversationTitles(updater); },
    setTitleSources: (updater) => { if (epoch === getEpoch()) { useAppStore.getState().setTitleSources(updater); saveNow(); } },
    persistTitle: updateCaseTitle,
    onPersistError: (error) => showError(titleNotChanged(error)),
    // The active case's row is read back; the list is refetched too, so a
    // renamed case that is not the active one moves to its closed group.
    refreshCase: (caseId, archived) => {
      if (epoch !== getEpoch()) return;
      const state = useAppStore.getState();
      void (archived ? state.caseRefusedAsArchived(caseId) : state.refreshActiveCase(caseId));
      state.triggerRefreshSessions();
    },
    readBackRefusal: (caseId) => readBackRefusedWrite(caseId, epoch),
    log,
  };
}
