// src/shared/ui/layouts/ContentArea.tsx
/**
 * Content Area Component
 *
 * Manages the main content area for chat-only UI:
 * - Copilot Chat (active case or new chat)
 *
 * Knowledge Base management now handled via dashboard (see CollapsibleNavigation.tsx)
 *
 * Phase 1, Week 1 implementation (updated for Universal Split Architecture)
 */

import React from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { ChatInterface } from '../components/ChatInterface';
import { createLogger } from '../../../lib/utils/logger';

const log = createLogger('ContentArea');
import type { UserCase, TurnIntent, QuerySource } from '../../../lib/api';
import type { OptimisticConversationItem } from '../../../lib/optimistic';
import type { TurnPayload, TurnSubmitResult, QuerySubmitResult } from '../components/UnifiedInputBar';

export interface ContentAreaProps {
  // Active view (chat-only, no KB tabs)
  activeTab: 'copilot';

  // Chat state
  activeCaseId?: string;
  activeCase: UserCase | null;
  conversations: Record<string, OptimisticConversationItem[]>;
  loading: boolean;
  submitting: boolean;
  sessionId: string | null;
  hasUnsavedNewChat: boolean;

  // Failed operations for error display
  failedOperations: any[];

  // Chat callbacks
  /** Render the transcript without a way to add to it. */
  readOnly?: boolean;
  /** Why it is read-only, shown where the composer would be. */
  readOnlyNotice?: string;
  /** `source` is required: the transcript sends `chosen`, the composer `typed` (faultmaven#2717). */
  onQuerySubmit: (query: string, intent: TurnIntent | undefined, source: QuerySource) => Promise<QuerySubmitResult>;
  onTurnSubmit: (payload: TurnPayload) => Promise<TurnSubmitResult>;
  onDocumentView?: (documentId: string) => void;
  onNewChat: () => void;
  onRetryFailedOperation: (operationId: string) => void;
  onDismissFailedOperation: (operationId: string) => void;
  getErrorMessageForOperation: (operation: any) => { title: string; message: string; recoveryHint: string };
  setActiveCase?: (updater: (prev: UserCase | null) => UserCase | null) => void;  // Status sync with backend
}

/**
 * ContentArea Component (Memoized)
 *
 * Performance optimization: Only re-render when props actually change.
 * Custom comparison prevents re-renders from function reference changes.
 */
const ContentAreaComponent = ({
  activeCaseId,
  activeCase,
  conversations,
  loading,
  submitting,
  sessionId,
  hasUnsavedNewChat,
  failedOperations,
  readOnly,
  readOnlyNotice,
  onQuerySubmit,
  onTurnSubmit,
  onDocumentView,
  onNewChat,
  onRetryFailedOperation,
  onDismissFailedOperation,
  getErrorMessageForOperation,
  setActiveCase,
}: ContentAreaProps) => {
  // Render chat content (copilot tab)
  const renderChatContent = () => {
    log.debug('Rendering chat content', {
      activeCaseId,
      hasUnsavedNewChat,
      shouldShowEmptyState: !activeCaseId && !hasUnsavedNewChat,
      shouldShowChat: activeCaseId || hasUnsavedNewChat
    });

    // Show empty state if no active case and no new chat
    if (!activeCaseId && !hasUnsavedNewChat) {
      log.debug('Showing empty state');
      return (
        <div className="flex items-center justify-center h-full bg-fm-canvas">
          <div className="text-center max-w-md p-6">
            <h2 className="text-base font-semibold text-fm-text-primary mb-2">Start a new case</h2>
            <p className="text-sm text-fm-text-tertiary mb-4">Select a case from the sidebar or create a new one.</p>
            <button
              onClick={onNewChat}
              className="inline-flex items-center gap-2 py-2 px-4 bg-fm-accent text-white rounded hover:opacity-90 text-sm"
            >
              + New Case
            </button>
          </div>
        </div>
      );
    }

    return (
      <ErrorBoundary
        fallback={
          <div className="p-4 bg-fm-critical-bg border border-fm-critical-border rounded-lg m-4">
            <p className="text-sm text-fm-critical mb-2">Error loading chat</p>
            <div className="flex gap-2">
              <button
                onClick={onNewChat}
                className="px-3 py-1 text-xs bg-fm-accent text-white rounded hover:opacity-90"
              >
                Return to Dashboard
              </button>
              <button
                onClick={() => window.location.reload()}
                className="px-3 py-1 text-xs bg-fm-surface text-fm-critical rounded hover:bg-fm-elevated"
              >
                Reload
              </button>
            </div>
          </div>
        }
      >
        <div className="flex-1 flex flex-col min-h-0">
          <ChatInterface
            activeCaseId={activeCaseId}
            activeCase={activeCase}
            conversations={conversations}
            loading={loading}
            submitting={submitting}
            sessionId={sessionId}
            readOnly={readOnly}
            readOnlyNotice={readOnlyNotice}
            onQuerySubmit={onQuerySubmit}
            onTurnSubmit={onTurnSubmit}
            failedOperations={failedOperations}
            onRetryFailedOperation={onRetryFailedOperation}
            onDismissFailedOperation={onDismissFailedOperation}
            getErrorMessageForOperation={getErrorMessageForOperation}
            onDocumentView={onDocumentView}
            onNewChat={onNewChat}
            hasUnsavedNewChat={hasUnsavedNewChat}
            setActiveCase={setActiveCase}
          />
        </div>
      </ErrorBoundary>
    );
  };

  // Main content area - chat-only (no tabs)
  // KB management now handled via external dashboard
  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0">
      {renderChatContent()}
    </div>
  );
};

/**
 * Custom comparison function for React.memo()
 *
 * Prevents re-renders when:
 * - Function references change but content is same (callbacks)
 * - Non-visual state changes that don't affect this component
 */
const arePropsEqual = (prevProps: ContentAreaProps, nextProps: ContentAreaProps): boolean => {
  // Always re-render on tab change
  if (prevProps.activeTab !== nextProps.activeTab) return false;

  // Always re-render on case change
  if (prevProps.activeCaseId !== nextProps.activeCaseId) return false;

  // Re-render when the viewer's right to write changes (a case hydrated as
  // someone else's, a 403): the composer appears or goes with it.
  if (prevProps.readOnly !== nextProps.readOnly) return false;
  if (prevProps.readOnlyNotice !== nextProps.readOnlyNotice) return false;

  // Re-render on loading state changes
  if (prevProps.loading !== nextProps.loading) return false;
  if (prevProps.submitting !== nextProps.submitting) return false;
  if (prevProps.hasUnsavedNewChat !== nextProps.hasUnsavedNewChat) return false;

  // A session minted after mount: the case header's query keys on it.
  if (prevProps.sessionId !== nextProps.sessionId) return false;

  // Re-render on conversation content changes
  const prevConv = prevProps.conversations[prevProps.activeCaseId || ''] || [];
  const nextConv = nextProps.conversations[nextProps.activeCaseId || ''] || [];
  if (prevConv.length !== nextConv.length) return false;

  // Re-render on failed operations changes
  if (prevProps.failedOperations.length !== nextProps.failedOperations.length) return false;

  // Re-render on active case object changes (case_id, status, or the outcome
  // record, which can land after the status change and holds the closure labels)
  if (prevProps.activeCase?.case_id !== nextProps.activeCase?.case_id) return false;
  if (prevProps.activeCase?.state !== nextProps.activeCase?.state) return false;
  if (prevProps.activeCase?.outcome !== nextProps.activeCase?.outcome) return false;
  // The closure fields can merge without the outcome (the reconcile's list
  // fallback); the resolution card's duration reads the two times.
  if (prevProps.activeCase?.closure_reason !== nextProps.activeCase?.closure_reason) return false;
  if (prevProps.activeCase?.closed_at !== nextProps.activeCase?.closed_at) return false;
  if (prevProps.activeCase?.resolved_at !== nextProps.activeCase?.resolved_at) return false;

  // Ignore function reference changes (callbacks are stable from parent)
  return true;
};

export const ContentArea = React.memo(ContentAreaComponent, arePropsEqual);
