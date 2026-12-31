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
import { sameRenderedCase } from '../../../lib/cases/rendered-fields';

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
  /** Opens the record of an archived case; absent when the notice is another. */
  onOpenRecord?: () => void;
  /** Who is looking: the date a case will be archived tells its driver more. */
  viewerId?: string;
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
  onOpenRecord,
  viewerId,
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
            onOpenRecord={onOpenRecord}
            viewerId={viewerId}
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

  // The store replaces a case's conversation array only when it writes that
  // case's conversation, so a row replaced in place still reaches the chat.
  const caseKey = nextProps.activeCaseId || '';
  if (prevProps.conversations[caseKey] !== nextProps.conversations[caseKey]) return false;

  // The panel filters a new failed-operations array on every render, so its
  // elements are compared, not the array.
  const prevOps = prevProps.failedOperations;
  const nextOps = nextProps.failedOperations;
  if (prevOps.length !== nextOps.length || prevOps.some((op, i) => op !== nextOps[i])) return false;

  // Every active-case field a surface below renders.
  if (!sameRenderedCase(prevProps.activeCase, nextProps.activeCase)) return false;

  // Ignore function reference changes (callbacks are stable from parent)
  return true;
};

export const ContentArea = React.memo(ContentAreaComponent, arePropsEqual);
