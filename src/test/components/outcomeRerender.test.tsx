/**
 * An outcome that lands after the state change still reaches the CLOSED
 * surfaces (#2615). The terminal reconcile merges the case read's `outcome`
 * after the turn already set `state: 'closed'`, so `case_id`, `state` and
 * often `closure_reason` are unchanged: a memo comparing only those would keep
 * the surfaces on a bare "Closed". Both memos on the path are checked:
 * `ContentArea` and `ChatWindow`.
 *
 * The same holds for every other field those surfaces render (the reconcile's
 * list fallback merges them with the `outcome` reference unchanged), and in
 * `ContentArea` for a conversation row replaced in place. A changed callback
 * alone does not re-render.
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

const seen = vi.hoisted(() => ({
  header: [] as unknown[], headerCases: [] as unknown[], chat: [] as unknown[], chatProps: [] as Array<Record<string, unknown>>,
}));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/case-header/EnhancedCaseHeader', () => ({
  EnhancedCaseHeader: (props: { activeCase?: { outcome?: unknown } }) => {
    seen.header.push(props.activeCase?.outcome);
    seen.headerCases.push(props.activeCase);
    return null;
  },
}));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/ChatInterface', () => ({
  ChatInterface: (props: { activeCase: { outcome?: unknown } | null }) => {
    seen.chat.push(props.activeCase?.outcome);
    seen.chatProps.push(props);
    return null;
  },
}));

import { ChatWindow } from '@faultmaven/copilot-ui/shared/ui/components/ChatWindow';
import { ContentArea, type ContentAreaProps } from '@faultmaven/copilot-ui/shared/ui/layouts/ContentArea';
import { HostAdapterProvider } from '@faultmaven/copilot-ui/shared/host';
import type { UserCase } from '@faultmaven/copilot-ui/types/case';
import type { OptimisticConversationItem, PendingOperation } from '@faultmaven/copilot-ui/lib/optimistic';
import { RENDERED_CASE_FIELDS } from '@faultmaven/copilot-ui/lib/cases/rendered-fields';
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
const contentProps = (activeCase: UserCase, over: Partial<ContentAreaProps> = {}): ContentAreaProps => ({
  activeTab: 'copilot', activeCaseId: 'case-1', activeCase, conversations: {},
  loading: false, submitting: false, sessionId: 'sid', hasUnsavedNewChat: false,
  failedOperations: [], onQuerySubmit: vi.fn(), onTurnSubmit: vi.fn(), onNewChat: noop,
  onRetryFailedOperation: noop, onDismissFailedOperation: noop,
  getErrorMessageForOperation: () => ({ title: '', message: '', recoveryHint: '' }),
  ...over,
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

// Each field a surface under the memos renders, and a different value for it.
const base = {
  ...withOutcome, resolved_at: '2026-12-01T00:30:00Z', priority: 'low', description: 'Pool exhausted',
} as UserCase;
const FIELD_CHANGES: Record<string, unknown> = {
  case_id: 'case-2',
  state: 'resolved',
  outcome: { ...withOutcome.outcome },
  closure_reason: 'abandoned',
  closed_at: '2026-12-01T03:00:00Z',
  resolved_at: '2026-12-01T02:00:00Z',
  created_at: '2026-11-30T00:00:00Z',
  priority: 'high',
  description: 'Pool exhausted again',
  title: 'Another title',
  driver_id: 'someone-else',
  archive: { archived_at: '2026-12-20T00:00:00Z' },
  archives_at: '2027-01-09T00:00:00Z',
};

describe('each rendered case field changed alone re-renders', () => {
  it('the table covers every field the memos compare', () => {
    expect(Object.keys(FIELD_CHANGES).sort()).toEqual([...RENDERED_CASE_FIELDS].sort());
  });

  it.each(Object.entries(FIELD_CHANGES))('%s, through ContentArea and ChatWindow', (field, value) => {
    const next = { ...base, [field]: value } as UserCase;

    const area = render(<ContentArea {...contentProps(base)} />);
    area.rerender(<ContentArea {...contentProps(next)} />);
    expect(seen.chatProps.at(-1)?.activeCase).toBe(next);

    const win = render(wrap(base));
    win.rerender(wrap(next));
    // An archived case has its title in place of the header.
    if (field === 'archive') expect(win.container.querySelector('h2')).toHaveTextContent(next.title);
    else expect(seen.headerCases.at(-1)).toBe(next);
  });

  it('a new resolved_at updates the card duration', () => {
    const resolved = { ...base, state: 'resolved' } as UserCase;
    const { container, rerender } = render(wrap(resolved));
    expect(container.textContent).toContain('30m');

    rerender(wrap({ ...resolved, resolved_at: '2026-12-01T02:00:00Z' } as UserCase));

    expect(container.textContent).toContain('2h 0m');
  });
});

describe('ContentArea compares the conversation and failed operations by content', () => {
  const row = (response: string) => ({ id: 'm1', question: 'q', response }) as unknown as OptimisticConversationItem;
  const op = (id: string) => ({ id, status: 'failed' }) as unknown as PendingOperation;

  it('a row replaced in place reaches the chat', () => {
    const before = { 'case-1': [row('working')] };
    const after = { 'case-1': [row('done')] };
    const { rerender } = render(<ContentArea {...contentProps(base, { conversations: before })} />);
    rerender(<ContentArea {...contentProps(base, { conversations: after })} />);

    expect(seen.chatProps.at(-1)?.conversations).toBe(after);
  });

  it('a failed operation swapped for another reaches the chat', () => {
    const swapped = [op('op-2')];
    const { rerender } = render(<ContentArea {...contentProps(base, { failedOperations: [op('op-1')] })} />);
    rerender(<ContentArea {...contentProps(base, { failedOperations: swapped })} />);

    expect(seen.chatProps.at(-1)?.failedOperations).toBe(swapped);
  });

  it('a new callback, with the same conversation and failed operations, does not re-render', () => {
    const conversations = { 'case-1': [row('done')] };
    const failed = op('op-1');
    const { rerender } = render(<ContentArea {...contentProps(base, { conversations, failedOperations: [failed] })} />);
    const renders = seen.chatProps.length;

    // The panel filters a new failed-operations array on every render.
    rerender(<ContentArea {...contentProps(base, { conversations, failedOperations: [failed], onNewChat: () => {} })} />);

    expect(seen.chatProps.length).toBe(renders);
  });
});
