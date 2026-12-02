/**
 * An outcome that lands after the state change still reaches the CLOSED
 * surfaces (#2615). The terminal reconcile merges the case read's `outcome`
 * after the turn already set `state: 'closed'`, so `case_id`, `state` and
 * often `closure_reason` are unchanged: a memo comparing only those would keep
 * the surfaces on a bare "Closed". Both memos on the path are checked:
 * `ContentArea` and `ChatWindow`.
 *
 * The same holds for the closure fields the reconcile's list fallback merges
 * with the `outcome` reference unchanged: `closure_reason`, `closed_at` and
 * `resolved_at`, which end `ResolutionActionsCard`'s fallback duration.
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

const seen = vi.hoisted(() => ({ header: [] as unknown[], chat: [] as unknown[], chatCases: [] as unknown[] }));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/case-header/EnhancedCaseHeader', () => ({
  EnhancedCaseHeader: (props: { activeCase?: { outcome?: unknown } }) => {
    seen.header.push(props.activeCase?.outcome);
    return null;
  },
}));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/ChatInterface', () => ({
  ChatInterface: (props: { activeCase: { outcome?: unknown } | null }) => {
    seen.chat.push(props.activeCase?.outcome);
    seen.chatCases.push(props.activeCase);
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

const wrap = (activeCase: UserCase) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <HostAdapterProvider value={createStubHost().host}>
      <ChatWindow conversation={NO_CONVERSATION} activeCase={activeCase} loading={false} sessionId="sid" onQuerySubmit={vi.fn()} />
    </HostAdapterProvider>
  </QueryClientProvider>
);

const noop = () => {};
const contentProps = (activeCase: UserCase): ContentAreaProps => ({
  activeTab: 'copilot', activeCaseId: 'case-1', activeCase, conversations: {},
  loading: false, submitting: false, sessionId: 'sid', hasUnsavedNewChat: false,
  failedOperations: [], onQuerySubmit: vi.fn(), onTurnSubmit: vi.fn(), onNewChat: noop,
  onRetryFailedOperation: noop, onDismissFailedOperation: noop,
  getErrorMessageForOperation: () => ({ title: '', message: '', recoveryHint: '' }),
});

describe('an outcome-only change re-renders the closed surfaces', () => {
  it('ChatWindow re-renders the card and the header', () => {
    const { container, rerender } = render(wrap(closed));
    expect(container.textContent).not.toContain('Fix Deferred');

    rerender(wrap(withOutcome));

    expect(container.textContent).toContain('Case Closed · Fix Deferred');
    expect(seen.header.at(-1)).toBe(withOutcome.outcome);
  });

  it('ContentArea passes the new outcome down to the chat', () => {
    const { rerender } = render(<ContentArea {...contentProps(closed)} />);
    rerender(<ContentArea {...contentProps(withOutcome)} />);

    expect(seen.chat.at(-1)).toBe(withOutcome.outcome);
  });
});

describe('a closure-field-only change re-renders the terminal surfaces', () => {
  it('ContentArea passes a new closed_at and closure_reason down to the chat', () => {
    // The list fallback's merge: the closure fields move, the outcome reference does not.
    const merged = { ...withOutcome, closure_reason: 'abandoned', closed_at: '2026-12-01T03:00:00Z' } as UserCase;
    const { rerender } = render(<ContentArea {...contentProps(withOutcome)} />);
    rerender(<ContentArea {...contentProps(merged)} />);

    expect(seen.chatCases.at(-1)).toMatchObject({ closure_reason: 'abandoned', closed_at: '2026-12-01T03:00:00Z' });
  });

  it('a new resolved_at alone reaches the chat and updates the card duration', () => {
    const resolved = {
      ...closed, state: 'resolved', closure_reason: 'resolved', resolved_at: '2026-12-01T00:30:00Z',
    } as UserCase;
    const later = { ...resolved, resolved_at: '2026-12-01T02:00:00Z' } as UserCase;

    const area = render(<ContentArea {...contentProps(resolved)} />);
    area.rerender(<ContentArea {...contentProps(later)} />);
    expect(seen.chatCases.at(-1)).toMatchObject({ resolved_at: '2026-12-01T02:00:00Z' });

    const { container, rerender } = render(wrap(resolved));
    expect(container.textContent).toContain('30m');

    rerender(wrap(later));

    expect(container.textContent).toContain('2h 0m');
    expect(container.textContent).not.toContain('30m');
  });
});
