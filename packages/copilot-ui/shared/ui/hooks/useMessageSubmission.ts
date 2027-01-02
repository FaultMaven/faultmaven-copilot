/**
 * Message Submission Hook
 *
 * Handles query submission with session-based lazy case creation.
 * Integrated with the centralized Zustand store.
 */

import { useState, useRef, useEffect } from 'react';
import {
  submitTurn,
  TurnRequest,
  TurnIntent,
  QuerySource,
  CreateCaseRequest
} from '../../../lib/api';
import {
  CaseDeleteInProgressError,
  CaseArchivedError,
  CaseNotFoundError,
  CaseTerminalError,
  CaseVersionConflictError,
  IdempotencyKeyReuseError,
  PermissionError,
  isUnlabelledNotFound,
  SessionSwitchedError,
  TurnInProgressError,
  TurnReplayUnavailableError
} from '../../../lib/errors/types';
import { ErrorClassifier } from '../../../lib/errors/classifier';
import {
  OptimisticIdGenerator,
  idMappingManager,
  pendingOpsManager,
  OptimisticConversationItem,
  PendingOperation
} from '../../../lib/optimistic';
import { isOptimisticId } from '../../../lib/utils/data-integrity';
import { queryClient } from '../../../lib/api/query-client';
import { resilientOperation } from '../../../lib/utils/resilient-operation';
import {
  idempotencyKeyFor,
  keyedTurnRetryPolicy,
  turnTimingFor,
  rotateIdempotencyKey
} from '../../../lib/utils/keyed-turn-retry';
import { getRecoveryPlan } from '../../../lib/errors/recovery-strategies';
import { createLogger } from '../../../lib/utils/logger';
import { formatErrorForChat } from '../../../lib/utils/api-error-handler';
import { useAppStore } from '../../../lib/state/store';
import { getEpoch } from '../../../lib/state/session-epoch';
import { predictedInvestigationTurn } from '../../../lib/state/turn-label';
import { applyTurnResponse } from '../../../lib/state/turn-items';
import { useError } from '../../../lib/errors';
import { applyWriteRefused, refusalText } from '../../../lib/state/write-refused';
import { applyTurnCaseState, applyUnrepliedTurn } from '../../../lib/state/turn-case-state';
import { reloadDrivenCaseList } from '../../../lib/state/case-list-reload';
import { abandonLazyCase, claimLazyCase, createLazyCase, landLazyCase } from '../../../lib/state/lazy-case';
import { notSentError } from '../../../lib/state/unsent-attachments';
import type { InputKept, QuerySubmitResult } from '../components/UnifiedInputBar';
import { notifyCaseChanged } from './case-changed';

const log = createLogger('useMessageSubmission');

// There is deliberately no TITLE_GENERATION_THRESHOLD here any more.
//
// Auto-titling is the server's job: POST /cases/{id}/turns names a case still
// carrying its `Case-YYMMDD-N` placeholder once it has enough substance to name,
// before it answers the turn (`_auto_title_case_if_default`). This hook used to do it too, gated on `turn_number >= 5` —
// a copy of a backend policy, written in TypeScript, that drifted from it and
// blocked exactly the upload-driven cases the backend gate was relaxed to allow
// (fm#1069). Two triggers for one job is how they disagree; the client keeps the
// user-initiated "Generate title" action in ConversationsList and nothing else.

export function useMessageSubmission(onCaseChanged?: (caseId: string) => void) {
  const [submitting, setSubmitting] = useState(false);
  const { showError } = useError();

  // Controllers for in-flight turn submissions. A submitted turn can poll the
  // backend for up to POLL_MAX_TOTAL_MS; if this hook unmounts (side panel
  // closed) we abort so the detached poll loop stops instead of hammering the
  // job endpoint. Aborts are treated as silent cancellations, not failures.
  const inFlightControllers = useRef<Set<AbortController>>(new Set());
  useEffect(() => {
    const controllers = inFlightControllers.current;
    return () => {
      controllers.forEach(c => c.abort());
      controllers.clear();
    };
  }, []);

  // Abort every in-flight turn immediately. Called from handleLogout so a turn's
  // detached poll loop stops hitting the backend post-logout (a budget concern;
  // the session-epoch fence is what guarantees stale writes never land).
  const abortInFlight = () => {
    inFlightControllers.current.forEach(c => c.abort());
    inFlightControllers.current.clear();
  };

  // Selected store state
  const activeCaseId = useAppStore((state) => state.activeCaseId);
  const conversations = useAppStore((state) => state.conversations);

  // Selected store actions
  const setActiveCaseId = useAppStore((state) => state.setActiveCaseId);
  const setConversations = useAppStore((state) => state.setConversations);

  // Reconcile optimistic case ID with backend ID
  const createOptimisticCaseInBackground = async (optimisticId: string, title: string | null) => {
    // Capture the session epoch before the network round-trip. If the user logs
    // out (or a hard 401 fires) while createCase is in flight, the continuation
    // below must NOT re-write faultmaven_current_case, id-mappings, or
    // conversations back into the just-purged store/storage (issue #132).
    const epoch = getEpoch();
    try {
      log.info('Creating case on backend', { optimisticId, title });

      const caseRequest: CreateCaseRequest = {
        title: title || null,
        priority: 'low'
      };

      const newCase = await createLazyCase('message', optimisticId, caseRequest);
      const realCaseId = newCase.case_id;

      if (epoch !== getEpoch()) {
        log.info('Session changed during case creation — discarding stale reconciliation', {
          optimisticId,
          realCaseId
        });
        return realCaseId;
      }

      log.info('Case created on backend', { optimisticId, realCaseId });
      // Reconciled everywhere; the panel follows only if it is still on the
      // optimistic id (#334). See `lazy-case.ts`.
      await landLazyCase(optimisticId, newCase, epoch);

      return realCaseId;
    } catch (error) {
      log.error('Failed to create case on backend', error);
      throw error;
    }
  };

  // Background query submission function
  const submitOptimisticQueryInBackground = async (
    query: string,
    caseId: string,
    userMessageId: string,
    aiMessageId: string,
    presentAtSend: ReadonlySet<string>,
    intent: TurnIntent | undefined,
    source: QuerySource
  ) => {
    const controller = new AbortController();
    inFlightControllers.current.add(controller);
    // Capture the session epoch before the turn round-trip. A logout while the
    // turn is in flight (or its poll loop is running) must not let the success
    // handler write the response / complete the pending op / set a title back
    // into a purged store (issue #132).
    const epoch = getEpoch();
    try {
      const turnRequest: TurnRequest = {
        query: query.trim(),
        // Kept on every retry: the server fingerprints it with the key, so a
        // resend that changed it would be refused as a different request.
        querySource: source,
        intentType: intent?.type,
        intentData: intent ? { ...intent } : undefined,
      };
      const timing = await turnTimingFor(turnRequest);
      if (epoch !== getEpoch()) return;
      const startedAt = Date.now();
      const { onAccepted, ...policy } = keyedTurnRetryPolicy(timing);
      const response = await resilientOperation({
        operation: async () => {
          log.info('Starting background query submission', { query: query.substring(0, 50), caseId });

          const response = await submitTurn(caseId, turnRequest, {
            signal: controller.signal,
            // aiMessageId is stable across every retry of this turn (the auto-retry
            // closure captures it; the manual-retry onRetry re-passes it), so it is
            // the natural per-turn Idempotency-Key — the backend dedupes a resend.
            // ...unless an IDEMPOTENCY_KEY_REUSE refusal rotated it: the retry of a
            // changed request is a new logical turn (`idempotencyKeyFor`).
            idempotencyKey: idempotencyKeyFor(aiMessageId),
            // A 202 is polled no longer than the keyed deadline has left.
            deadlineLeftMs: timing.deadlineMs - (Date.now() - startedAt),
            onAccepted,
          });
          log.info('Turn submitted successfully', { turnNumber: response.turn_number });

          queryClient.invalidateQueries({ queryKey: ['caseUI', caseId] });

          return response;
        },
        context: {
          operation: 'message_submission',
          caseId,
          metadata: { query: query.substring(0, 50) }
        },
        // Safe to auto-retry an ambiguous network failure: the request carries a
        // stable Idempotency-Key (aiMessageId), so the backend replays the cached
        // response for a resend instead of committing a second turn.
        idempotent: true,
        // A keyed turn also recovers a lost response (client timeout, gateway
        // 504) and waits out TURN_IN_PROGRESS, under one wall-clock deadline.
        ...policy,
        onError: (error, attempt) => {
          log.warn(`Submission attempt ${attempt} failed`, error);
        },
        onFailure: (error) => {
          // Caller-initiated cancellation (hook unmounted): silently stop, don't
          // mark the message failed or surface an error the user can't act on.
          if (controller.signal.aborted) {
            log.debug('Turn submission aborted (unmount) — skipping failure UI');
            return;
          }
          log.error('All submission attempts failed', error);

          const classified = ErrorClassifier.classify(error);
          if (classified instanceof TurnReplayUnavailableError) {
            // The turn committed; only its reply cannot be served. Nothing to
            // retry and nothing failed: read the turn back from the case. The
            // bubble says so until the read lands, and keeps saying so if the
            // read fails (the pair is dropped only when the merge lands).
            log.warn('Committed turn could not be replayed; reloading the case', { caseId });
            pendingOpsManager.complete(aiMessageId);
            setConversations(prev => ({
              ...prev,
              [caseId]: (prev[caseId] || []).map(item =>
                item.id === aiMessageId
                  ? { ...item, response: classified.bubbleText, optimistic: false, loading: false, error: true, failed: false }
                  : item
              )
            }));
            // The case row is read back for its state, and the list re-read once,
            // as for any committed turn (#333).
            if (epoch === getEpoch()) {
              void applyUnrepliedTurn(caseId, [userMessageId, aiMessageId], epoch);
              // Committed all the same: the case moved even though its reply did not arrive.
              notifyCaseChanged(onCaseChanged, caseId);
            }
            showError(classified);
            return;
          }
          if (
            classified instanceof CaseTerminalError ||
            classified instanceof CaseDeleteInProgressError ||
            classified instanceof CaseArchivedError ||
            classified instanceof CaseNotFoundError
          ) {
            // The case is resolved or closed (a status change or a file
            // reclassification), a delete of it is running, it is archived (the
            // host is not told: its page would replace the panel), or it is gone (a
            // 404: deleted elsewhere, #384): resending can only meet the same
            // answer. No failed op (so no Retry in the banner; an archived
            // case's op stays, listed as not sent with no Retry); the bubble says
            // why, and the case row is read back (a closed case then shows
            // closed; a gone one closes and leaves the list). A refusal that
            // lands after a session change writes nothing, as the success path
            // (#132).
            if (epoch !== getEpoch()) {
              log.info('Session changed during turn submission — discarding the refusal', { caseId });
              return;
            }
            const archived = classified instanceof CaseArchivedError;
            const why = classified instanceof CaseTerminalError
              ? 'the case is terminal'
              : classified instanceof CaseDeleteInProgressError ? 'the case is being deleted'
                : archived ? 'the case is archived' : 'the case no longer exists';
            log.warn(`Turn refused: ${why}`, { caseId });
            if (archived) pendingOpsManager.fail(aiMessageId, 'Not sent.', false);
            else pendingOpsManager.remove(aiMessageId);
            setConversations(prev => ({
              ...prev,
              [caseId]: (prev[caseId] || []).map(item =>
                item.id === aiMessageId
                  ? { ...item, response: classified.bubbleText, optimistic: false, loading: false, error: true, failed: false }
                  : item
              )
            }));
            const store = useAppStore.getState();
            void (archived ? store.caseRefusedAsArchived(caseId) : store.refreshActiveCase(caseId));
            if (classified instanceof CaseDeleteInProgressError) {
              // The sidebar re-reads past its cache, and the host re-reads the
              // case. Either read can land before the delete commits; a read
              // after it finds the case gone and closes it, and so does the
              // next turn's 404 (#384).
              void reloadDrivenCaseList(epoch);
              notifyCaseChanged(onCaseChanged, caseId);
            }
            showError(classified);
            return;
          }
          if (classified instanceof PermissionError || isUnlabelledNotFound(error)) {
            // The server refused this viewer's write (403), or answered a 404
            // that does not say what was missing: an older core's case 404, or
            // evidence or a file inside the case (a reclassification of a file
            // since removed). The case row decides which (#384). Resending can
            // only meet the same answer: no failed op, no Retry.
            log.warn('Turn refused; reading the case back', { caseId, status: classified instanceof PermissionError ? 403 : 404 });
            pendingOpsManager.remove(aiMessageId);
            applyWriteRefused({
              caseId,
              aiMessageId,
              fallbackText: refusalText(error, classified),
              epoch,
              setConversations,
            });
            return;
          }
          if (classified instanceof IdempotencyKeyReuseError) {
            // The same key can only meet the same 409: the Retry below is a new
            // logical turn and goes out under a fresh one.
            rotateIdempotencyKey(aiMessageId);
          }
          if (classified instanceof CaseVersionConflictError) {
            log.warn('Case version conflict on turn submission', {
              caseId,
              expectedVersion: classified.expectedVersion,
              actualVersion: classified.actualVersion,
            });
            // The conflict means our copy of the case is stale — refresh it
            // from the backend case row.
            if (epoch === getEpoch()) void useAppStore.getState().refreshActiveCase(caseId);
          }

          // Mark the op failed WITHOUT rolling back: the default rollback would
          // delete the user + AI messages, so the mark-failed below would find
          // nothing and the whole turn would silently vanish. Keep both messages
          // and render the AI item as failed (red) so the user can retry.
          pendingOpsManager.fail(aiMessageId, error.message, false);

          if (epoch === getEpoch()) setConversations(prev => {
            const currentConversation = prev[caseId] || [];
            const userMessage = formatErrorForChat(error);

            return {
              ...prev,
              [caseId]: currentConversation.map(item => {
                if (item.id === aiMessageId) {
                  return {
                    ...item,
                    response: userMessage,
                    error: true,
                    optimistic: false,
                    loading: false,
                    failed: true
                  };
                }
                return item;
              })
            };
          });

          const plan = getRecoveryPlan(error, {
            onRetry: async () => {
              await submitOptimisticQueryInBackground(query, caseId, userMessageId, aiMessageId, presentAtSend, intent, source);
            },
            onLogout: () => {}
          });

          if (error instanceof SessionSwitchedError && epoch !== getEpoch()) return; // Its words may not be so: a sign-out moves it too.
          // A TurnInProgressError that outlasted the deadline still says what to
          // do next ("Retry in a moment to get its reply"): show it whole.
          // A NOTICE goes to the toast whole, so it is shown as one (info, not
          // "Something went wrong"): a bare string is classified as an unknown
          // failure. `SessionSwitchedError` is the case (#350): the host refused
          // to send because another account signed in.
          if (
            plan.strategy === 'manual_retry' ||
            plan.strategy === 'retry_with_backoff' ||
            classified instanceof TurnInProgressError ||
            classified.category === 'notice'
          ) {
             showError(classified.category === 'notice' ? classified : error);
          } else {
             showError(error.userMessage);
          }
        }
      });

      // SUCCESS HANDLER
      // The session may have ended while the turn was in flight. Skip all
      // store/singleton writes below so a resolved turn can't repopulate a
      // conversation the logout purge just cleared.
      if (epoch !== getEpoch()) {
        log.info('Session changed during turn submission — discarding success writes', { caseId });
        return;
      }

      // The state goes to the case the turn was sent for, never to whichever
      // case is open now (#321), and the sidebar is re-read past its cache so a
      // title the server gave this case while answering reaches it (#333).
      // Not gated on the store's titles: it holds an entry only for cases the
      // user renamed or generated a title for, so "no store entry" does not
      // mean "no server title".
      applyTurnCaseState(caseId, response.case_state, epoch);

      // The turn committed and the session is the one that sent it: tell the host.
      notifyCaseChanged(onCaseChanged, caseId);

      setConversations(prev => ({
        ...prev,
        [caseId]: applyTurnResponse(
          prev[caseId] || [],
          { user: userMessageId, assistant: aiMessageId, presentAtSend },
          response
        ),
      }));

      pendingOpsManager.complete(aiMessageId);
      log.info('Message submission completed and UI updated');

    } catch (error) {
      log.debug('Caught error from resilientOperation (handled in onFailure)', error);
    } finally {
      inFlightControllers.current.delete(controller);
      setSubmitting(false);
      log.debug('Input unlocked - submission completed');
    }
  };

  /**
   * `source` says who wrote `query` (`QuerySource`): the composer passes
   * `typed`, a suggestion or status change `chosen`. Every panel caller names
   * it; the default serves direct callers of the hook. Only the composer passes
   * `inputKept`: what anything else sends is in no message box.
   */
  const handleQuerySubmit = async (
    query: string,
    intent?: TurnIntent,
    source: QuerySource = 'typed',
    inputKept?: InputKept
  ): Promise<QuerySubmitResult> => {
    if (!query.trim()) return { sent: true };

    if (submitting) {
      log.warn('Query submission blocked - already submitting');
      return { sent: false };
    }

    // Capture the epoch up front: if the user logs out during case creation
    // below, we must stop before adding optimistic messages to a purged store.
    const epoch = getEpoch();

    log.debug('OPTIMISTIC MESSAGE SUBMISSION START');

    setSubmitting(true);

    const userMessageId = OptimisticIdGenerator.generateMessageId();
    const aiMessageId = OptimisticIdGenerator.generateMessageId();
    const messageTimestamp = new Date().toISOString();

    let targetCaseId = activeCaseId;

    // Never carry a stale optimistic case id into a turn submit. A prior failed
    // case-create can leave activeCaseId (and faultmaven_current_case) as an
    // unreconciled opt_case_*; POSTing a turn against it 404s. Resolve it via the
    // id-mapping if it was reconciled, otherwise treat as no active case so a
    // fresh real case is created below.
    if (targetCaseId && isOptimisticId(targetCaseId)) {
      targetCaseId = idMappingManager.getRealId(targetCaseId) ?? null;
    }

    // Set when this submit created its case lazily: the create's completion
    // has then already decided whether the panel follows it (#334).
    let createdCase = false;

    if (!targetCaseId) {
      log.debug('No active case, creating case via createOptimisticCaseInBackground');
      createdCase = true;

      const optimisticCaseId = claimLazyCase();
      try {
        const realCaseId = await createOptimisticCaseInBackground(optimisticCaseId, null);

        targetCaseId = realCaseId;

        log.info('Case created and ID reconciled', { optimisticId: optimisticCaseId, realId: targetCaseId });
      } catch (error) {
        log.error('Failed to create case', error);
        // Roll back the optimistic active-case state set above, while the
        // panel still shows it (`abandonLazyCase`).
        await abandonLazyCase(optimisticCaseId, error, epoch);
        if (!(error instanceof SessionSwitchedError && epoch !== getEpoch())) showError(notSentError(
          { attachments: [], hasQuery: true },
          'The case could not be created.',
          error,
          { inputKept: inputKept?.() },
        ));
        setSubmitting(false);
        return { sent: false };
      }
    }

    if (!targetCaseId) {
      log.error('CRITICAL: No case ID available');
      showError(notSentError({ attachments: [], hasQuery: true }, 'There is no active case.'));
      setSubmitting(false);
      return { sent: false };
    }

    // A logout during case creation ends this submission: don't add optimistic
    // messages or fire a turn against a case that belongs to the ended session.
    if (epoch !== getEpoch()) {
      log.info('Session changed during submission setup — aborting query submit');
      setSubmitting(false);
      return { sent: false };
    }

    log.debug('Creating optimistic messages', { userMessageId, aiMessageId, targetCaseId });

    const existingMessages = conversations[targetCaseId] || [];
    const highestTurn = existingMessages.reduce((max, msg) =>
      Math.max(max, msg.turn_number || 0), 0
    );
    const nextTurnNumber = highestTurn + 1;
    // The label to show while the turn is in flight. Predicted for the same
    // reason `nextTurnNumber` is, and replaced by the backend's value above
    // when the response lands; see `predictedInvestigationTurn`.
    const nextInvestigationTurn = predictedInvestigationTurn(existingMessages);

    const userMessage: OptimisticConversationItem = {
      id: userMessageId,
      question: query,
      response: '',
      error: false,
      timestamp: messageTimestamp,
      turn_number: nextTurnNumber,
      investigation_turn: nextInvestigationTurn ?? null,
      optimistic: true,
      loading: false,
      failed: false,
      pendingOperationId: userMessageId,
      originalId: userMessageId
    };

    const aiWorkingMessage: OptimisticConversationItem = {
      id: aiMessageId,
      question: '',
      response: '',
      error: false,
      timestamp: messageTimestamp,
      turn_number: nextTurnNumber,
      investigation_turn: nextInvestigationTurn ?? null,
      optimistic: true,
      loading: true,
      failed: false,
      pendingOperationId: aiMessageId,
      originalId: aiMessageId
    };

    // The rows already there when the turn is sent: none of them can be the
    // server's copy of it (`TurnRowIds.presentAtSend`). Taken once, at the
    // first send, so a manual retry still recognises a copy merged since.
    const presentAtSend: ReadonlySet<string> = new Set(
      (useAppStore.getState().conversations[targetCaseId] || []).map(item => item.id)
    );

    setConversations(prev => ({
      ...prev,
      [targetCaseId!]: [...(prev[targetCaseId!] || []), userMessage, aiWorkingMessage]
    }));

    // Point the panel at the case the turn is for. No await separates this
    // from the click on an existing case, so the user is still there; after a
    // lazy create the create's completion already moved the panel, or left the
    // user where they went meanwhile (#334).
    if (!createdCase) {
      setActiveCaseId(targetCaseId);
    }

    log.info('Messages added to UI immediately - 0ms response time');

    const pendingOperation: PendingOperation = {
      id: aiMessageId,
      type: 'submit_query',
      status: 'pending',
      optimisticData: { userMessage, aiWorkingMessage, query, caseId: targetCaseId },
      rollbackFn: () => {
        log.debug('Rolling back failed message submission');
        setConversations(prev => ({
          ...prev,
          [targetCaseId!]: (prev[targetCaseId!] || []).filter(
            item => item.id !== userMessageId && item.id !== aiMessageId
          )
        }));
      },
      retryFn: async () => {
        log.debug('Retrying message submission');
        await submitOptimisticQueryInBackground(query, targetCaseId!, userMessageId, aiMessageId, presentAtSend, intent, source);
      },
      createdAt: Date.now()
    };

    pendingOpsManager.add(pendingOperation);

    submitOptimisticQueryInBackground(query, targetCaseId!, userMessageId, aiMessageId, presentAtSend, intent, source);
    return { sent: true };
  };

  return {
    submitting,
    handleQuerySubmit,
    abortInFlight
  };
}
