/**
 * The panel's wiring for `applyCaseTitleChange`: the store, the `PUT`, and
 * what a failed write shows. Out of the JSX prop so it is testable; inside it,
 * reverting either failure arm left every test passing.
 */
import { updateCaseTitle } from '../api/services/case-service';
import { ErrorClassifier } from '../errors/classifier';
import {
  CaseNotFoundError, CaseVersionConflictError, PermissionError, ServerError, TitleNotChangedError, UnknownError,
  UserFacingError, ValidationError,
} from '../errors/types';
import type { CaseTitleChangeDeps } from './case-title-change';
import { getEpoch } from './session-epoch';
import { useAppStore } from './store';
import { readBackRefusedWrite } from './write-refused';

/** Their own copy names no cause, or speaks of a message: what the server said does. */
const SERVER_SAYS_WHY = [ServerError, ValidationError, PermissionError, CaseVersionConflictError, UnknownError];

/** A failed rename: why, under one title. Whole: a notice, and a case gone, which the panel says too (one toast). */
function titleNotChanged(error: unknown): UserFacingError {
  const own = ErrorClassifier.classify(error);
  if (own.category === 'notice' || own instanceof CaseNotFoundError) return own;
  const answer = own.originalError?.message || own.message;
  return new TitleNotChangedError(SERVER_SAYS_WHY.some((cls) => own instanceof cls) ? answer : own.userMessage, own);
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
    setConversationTitles: (updater) => useAppStore.getState().setConversationTitles(updater),
    setTitleSources: (updater) => useAppStore.getState().setTitleSources(updater),
    persistTitle: updateCaseTitle,
    onPersistError: (error) => showError(titleNotChanged(error)),
    // The active case's row is read back; the list is refetched too, so a
    // renamed case that is not the active one moves to its closed group.
    refreshCase: (caseId, archived) => {
      const state = useAppStore.getState();
      void (archived ? state.caseRefusedAsArchived(caseId) : state.refreshActiveCase(caseId));
      state.triggerRefreshSessions();
    },
    readBackRefusal: (caseId) => readBackRefusedWrite(caseId, epoch),
    log,
  };
}
