import React, { useCallback, useRef, useState } from 'react';
import { ChatWindow } from './ChatWindow';
import {
  UnifiedInputBar,
  InputKept,
  TurnPayload,
  TurnSubmitResult,
  QuerySubmitResult,
  type ComposerHandle,
} from './UnifiedInputBar';
import { OptimisticConversationItem, PendingOperation } from '../../../lib/optimistic';
import { UserCase, TurnIntent, QuerySource } from '../../../lib/api';
import { createLogger } from '../../../lib/utils/logger';
import { DRIVER_READ_ONLY_NOTICE } from '../../../lib/cases/driver';
import { OPEN_RECORD_LABEL } from '../../../lib/cases/archive';
import { useOpenCaseArchived } from '../hooks/useOpenCaseArchived';
import { unsentOf } from './UnsentList';

const log = createLogger('ChatInterface');

interface ChatInterfaceProps {
  activeCaseId?: string;
  activeCase: UserCase | null;
  conversations: Record<string, OptimisticConversationItem[]>;
  loading: boolean;
  submitting: boolean;
  sessionId: string | null;
  /** `source` is required: the transcript sends `chosen`, the composer `typed` (faultmaven#2717). */
  onQuerySubmit: (query: string, intent: TurnIntent | undefined, source: QuerySource, inputKept?: InputKept) => Promise<QuerySubmitResult>;
  onTurnSubmit: (payload: TurnPayload) => Promise<TurnSubmitResult>;
  failedOperations: PendingOperation[];
  onRetryFailedOperation: (opId: string) => void;
  onDismissFailedOperation: (opId: string) => void;
  getErrorMessageForOperation: (op: PendingOperation) => { title: string; message: string; recoveryHint: string };
  onDocumentView?: (docId: string) => void;
  onNewChat?: () => void;
  hasUnsavedNewChat?: boolean;
  /**
   * Render the transcript and NOTHING to add to it.
   *
   * Not a disabled composer: a disabled field says "you may write here, later",
   * which is not what a case someone else drives means, and the upload affordance beside it
   * would still be there to press.
   */
  readOnly?: boolean;
  /** What stands where the composer would be when `readOnly`: why it is read-only. */
  readOnlyNotice?: string;
  /** Opens the record of an archived case; absent when the notice is another. */
  onOpenRecord?: () => void;
  setActiveCase?: (updater: (prev: UserCase | null) => UserCase | null) => void;
}

/**
 * Where the composer stands, or a notice in its place. When what had focus in it goes as one gives way
 * to the other, or to another notice, for the same case, what stands there now takes focus, not <body>.
 */
class InputArea extends React.Component<React.PropsWithChildren<{ caseId?: string; readOnly: boolean }>> {
  private area = React.createRef<HTMLDivElement>();
  getSnapshotBeforeUpdate(before: InputArea['props']) {
    const { caseId, readOnly } = this.props;
    return before.caseId === caseId && (before.readOnly || readOnly) && this.area.current!.contains(document.activeElement);
  }
  componentDidUpdate(_props: InputArea['props'], _state: unknown, hadFocus: boolean) {
    const area = this.area.current!;
    if (!hadFocus || area.contains(document.activeElement)) return;
    const now = area.querySelector<HTMLElement>(this.props.readOnly ? '[role="note"]' : '[aria-label="Type your message"]');
    now?.focus({ preventScroll: true });
    if (now instanceof HTMLTextAreaElement) now.setSelectionRange(now.value.length, now.value.length); // Else it types before what is there.
  }
  render() {
    return <div ref={this.area} className="flex-shrink-0">{this.props.children}</div>;
  }
}

export const ChatInterface: React.FC<ChatInterfaceProps> = ({
  activeCaseId,
  activeCase,
  conversations,
  loading,
  submitting,
  sessionId,
  onQuerySubmit,
  onTurnSubmit,
  failedOperations,
  onRetryFailedOperation,
  onDismissFailedOperation,
  getErrorMessageForOperation,
  onDocumentView,
  onNewChat,
  hasUnsavedNewChat,
  readOnly,
  readOnlyNotice = DRIVER_READ_ONLY_NOTICE,
  onOpenRecord,
  setActiveCase
}) => {
  const currentMessages = activeCaseId ? conversations[activeCaseId] || [] : [];
  const archived = useOpenCaseArchived();

  // Check if interaction is allowed — terminal cases allow text Q&A but not evidence
  const isTerminal = !!activeCase && (activeCase.state === 'resolved' || activeCase.state === 'closed');
  const canInteract = (!!activeCase || hasUnsavedNewChat);

  // A data-box action in the transcript opens the composer's data box (#328).
  // Read through the ref at click time: ChatWindow's memo ignores callbacks.
  const composerRef = useRef<ComposerHandle>(null);
  const openDataBox = useCallback((prefill: string, hint: string | undefined) => {
    composerRef.current?.openDataBox(prefill, hint);
  }, []);
  // Where the composer takes no data, the action is not offered at all; while
  // it is busy (a turn or a capture in flight), it is offered disabled.
  const composerTakesData = !readOnly && !isTerminal;
  const [composerBusy, setComposerBusy] = useState(false);

  // Empty state — dark themed
  if (!activeCaseId && !hasUnsavedNewChat) {
    log.debug('Showing empty state', { reason: 'no active case, no new chat' });
    return (
      <div className="flex items-center justify-center h-full bg-fm-surface">
        <div className="text-center max-w-md p-6">
          <div className="mb-4">
            <img src="/icon/square-transparent.svg" alt="FaultMaven" className="w-12 h-12 mx-auto rounded-lg opacity-60" />
          </div>
          <h2 className="text-base font-semibold text-fm-text-primary mb-2">Start a new case</h2>
          <p className="text-sm text-fm-text-tertiary mb-4">Select a case from the list or create a new one.</p>
          {onNewChat && (
            <button
              onClick={onNewChat}
              className="inline-flex items-center gap-2 py-2 px-4 bg-fm-accent text-fm-bg rounded-md hover:opacity-90 text-sm font-medium"
            >
              + New Case
            </button>
          )}
        </div>
      </div>
    );
  }

  log.debug('Rendering chat interface', { activeCaseId, hasUnsavedNewChat, canInteract });

  return (
    <div className="flex flex-col h-full min-h-0 relative">
      {/* Failed Operations Alert. Every line speaks of trying again: not of an archived case. */}
      {failedOperations.length > 0 && !archived && (
        <div className="flex-shrink-0 p-4 space-y-2 bg-fm-surface border-b border-fm-border">
          {failedOperations.map((operation) => {
            const errorInfo = getErrorMessageForOperation(operation);
            return (
              <div key={operation.id} className="bg-fm-warning-bg border border-fm-warning-border rounded-md p-3">
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <h4 className="text-sm font-medium text-fm-warning">{errorInfo.title}</h4>
                    <p className="text-xs text-fm-text-tertiary mt-1">{errorInfo.message}</p>
                    <p className="text-xs text-fm-text-secondary mt-1 italic">{errorInfo.recoveryHint}</p>
                  </div>
                  <div className="flex items-center gap-2 ml-3">
                    {/* A retry is a write; a read-only viewer has none to resend. */}
                    {!readOnly && (
                    <button
                      onClick={() => onRetryFailedOperation(operation.id)}
                      className="px-3 py-1 text-xs bg-fm-elevated text-fm-warning rounded hover:bg-fm-surface transition-colors font-medium"
                    >
                      Retry
                    </button>
                    )}
                    <button
                      onClick={() => onDismissFailedOperation(operation.id)}
                      className="text-fm-text-tertiary hover:text-fm-text-primary transition-colors"
                      title="Dismiss"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Chat History Area */}
      <div className="flex-1 overflow-hidden relative bg-fm-canvas min-h-0">
        <ChatWindow
          conversation={currentMessages}
          activeCase={activeCase}
          loading={loading}
          sessionId={sessionId}
          onQuerySubmit={onQuerySubmit}
          onOpenDataBox={composerTakesData ? openDataBox : undefined}
          dataBoxBusy={composerBusy}
          onDocumentView={onDocumentView}
          setActiveCase={setActiveCase}
          readOnly={readOnly}
        />
      </div>

      {/* Input Area — absent entirely when the host says this viewer may not
          write. A disabled composer says "you may write here, later", which is
          not what a case someone else drives means, and the upload affordance beside
          it would still be there to press. */}
      <InputArea caseId={activeCaseId} readOnly={readOnly === true}>
      {readOnly && (
        <div
          role="note"
          tabIndex={-1} // Takes focus from `InputArea`.
          className="flex-shrink-0 px-4 py-3 border-t border-fm-border bg-fm-surface text-xs text-fm-text-tertiary"
        >
          {readOnlyNotice}
          {onOpenRecord && (
            <button type="button" onClick={onOpenRecord} className="ml-1 text-fm-accent hover:underline">{OPEN_RECORD_LABEL}</button>
          )}
        </div>
      )}
      {/* Archived: the composer only lists what was not sent. */}
      {(!readOnly || archived) && (
      <UnifiedInputBar
        ref={composerRef}
        unsent={archived ? unsentOf(failedOperations, currentMessages) : undefined}
        onBusyChange={setComposerBusy}
        // What is typed or staged belongs to this case (#339).
        caseId={activeCaseId ?? null}
        onQuerySubmit={onQuerySubmit}
        onTurnSubmit={onTurnSubmit}
        loading={loading}
        submitting={submitting}
        disabled={!canInteract}
        disableAttachments={isTerminal}
        placeholder={
          // A DRAFT case — the composer is open, nothing is saved yet, and the
          // user's first message is what creates the case. This arm used to
          // fall through to "Select a case to start chatting…", which is the
          // one instruction that cannot help here: there is nothing to select,
          // the field is enabled, and typing is exactly what is wanted. It is
          // also the state a host lands on with `initialCase: { kind: 'new' }`,
          // so it is now the first thing that host's users read.
          !activeCase && hasUnsavedNewChat
            ? "Describe what's wrong, or paste data to start..."
            : !activeCase
              ? "Select a case to start chatting..."
              : isTerminal
                ? "Ask about this case, or request a report..."
                // Says where data goes (#327): a multi-line paste lands in
                // Paste data, which also takes logs typed or pasted there.
                : "Ask FaultMaven. Logs, command output and config go in Paste data."
        }
      />
      )}
      </InputArea>
    </div>
  );
};
