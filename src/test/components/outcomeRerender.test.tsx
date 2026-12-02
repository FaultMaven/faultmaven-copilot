/**
 * An outcome that lands after the state change still reaches the CLOSED
 * surfaces (#2615). The terminal reconcile merges the case read's `outcome`
 * after the turn already set `state: 'closed'`, so `case_id`, `state` and
 * often `closure_reason` are unchanged: a memo comparing only those would keep
 * the surfaces on a bare "Closed". Both memos on the path are checked:
 * `ContentArea` and `ChatWindow`.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('wxt/browser', () => ({
  browser: { tabs: { query: vi.fn(), sendMessage: vi.fn() } },
}));
vi.mock('@faultmaven/copilot-ui/lib/api/case-service', () => ({
  caseApi: { getCaseUI: vi.fn().mockResolvedValue({ state: 'closed' }) },
}));

const seen = vi.hoisted(() => ({ header: [] as unknown[], chat: [] as unknown[] }));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/case-header/EnhancedCaseHeader', () => ({
  EnhancedCaseHeader: (props: { activeCase?: { outcome?: unknown } }) => {
    seen.header.push(props.activeCase?.outcome);
    return null;
  },
}));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/ChatInterface', () => ({
  ChatInterface: (props: { activeCase: { outcome?: unknown } | null }) => {
    seen.chat.push(props.activeCase?.outcome);
    return null;
  },
}));

import { ChatWindow } from '@faultmaven/copilot-ui/shared/ui/components/ChatWindow';
import { ContentArea, type ContentAreaProps } from '@faultmaven/copilot-ui/shared/ui/layouts/ContentArea';
import { HostAdapterProvider } from '@faultmaven/copilot-ui/shared/host';
import type { UserCase } from '@faultmaven/copilot-ui/types/case';
import { createStubHost } from '../support/host';

const closed = {
  case_id: 'case-1', title: 'Pool exhaustion', state: 'closed', created_at: '2026-12-01T00:00:00Z',
  owner_id: 'u1', driver_id: 'u1', enterprise_id: 'e1',
  closure_reason: 'solution_deferred', closed_at: '2026-12-01T01:00:00Z',
} as UserCase;
const withOutcome = {
  ...closed,
  outcome: {
    closure: {
      reason: 'solution_deferred', label: 'Closed — fix deferred', title: 'Fix deferred',
      short_label: 'Fix Deferred', statement: null,
    },
    solution_label: 'Not verified',
  },
} as UserCase;

// One array for both renders: a new one would re-render ChatWindow by itself.
const NO_CONVERSATION: never[] = [];

describe('an outcome-only change re-renders the closed surfaces', () => {
  it('ChatWindow re-renders the card and the header', () => {
    const wrap = (activeCase: UserCase) => (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HostAdapterProvider value={createStubHost().host}>
          <ChatWindow conversation={NO_CONVERSATION} activeCase={activeCase} loading={false} sessionId="sid" onQuerySubmit={vi.fn()} />
        </HostAdapterProvider>
      </QueryClientProvider>
    );
    const { container, rerender } = render(wrap(closed));
    expect(container.textContent).not.toContain('Fix Deferred');

    rerender(wrap(withOutcome));

    expect(container.textContent).toContain('Case Closed · Fix Deferred');
    expect(seen.header.at(-1)).toBe(withOutcome.outcome);
  });

  it('ContentArea passes the new outcome down to the chat', () => {
    const noop = () => {};
    const props: ContentAreaProps = {
      activeTab: 'copilot', activeCaseId: 'case-1', activeCase: closed, conversations: {},
      loading: false, submitting: false, sessionId: 'sid', hasUnsavedNewChat: false,
      failedOperations: [], onQuerySubmit: vi.fn(), onTurnSubmit: vi.fn(), onNewChat: noop,
      onRetryFailedOperation: noop, onDismissFailedOperation: noop,
      getErrorMessageForOperation: () => ({ title: '', message: '', recoveryHint: '' }),
    };
    const { rerender } = render(<ContentArea {...props} />);
    rerender(<ContentArea {...props} activeCase={withOutcome} />);

    expect(seen.chat.at(-1)).toBe(withOutcome.outcome);
  });
});
