/**
 * Every closure label the copilot shows is the server's (#2615).
 *
 * Pin 2: for every published `ClosureReason`, each CLOSED surface renders the
 * server's `outcome.closure` fields verbatim: the card its `short_label`, the
 * pill "Closed - {title}", the Closure row its `title`, then `statement`, then
 * the reason's published meaning. The fixtures' strings are not the reason's
 * real copy, so only a surface reading the fields can pass.
 * Pin 3: with no `outcome.closure` (a list row, an older core, no record), the
 * pill is a bare "Closed" and the card and the row show no label.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('wxt/browser', () => ({
  browser: { tabs: { query: vi.fn(), sendMessage: vi.fn() } }
}));

vi.mock('@faultmaven/copilot-ui/lib/api/files-service', () => ({
  filesApi: { getUploadedFiles: vi.fn().mockResolvedValue([]), getUploadedFileDetails: vi.fn() }
}));

import vocabularies from '@faultmaven/copilot-ui/types/contract-vocabularies.json';
import { CaseDetails } from '@faultmaven/copilot-ui/shared/ui/components/case-header/CaseDetails';
import { HeaderSummary } from '@faultmaven/copilot-ui/shared/ui/components/case-header/HeaderSummary';
import { ResolutionActionsCard } from '@faultmaven/copilot-ui/shared/ui/components/ResolutionActionsCard';
import { createStubHost, hostWrapper } from '../support/host';
import type { UserCase } from '@faultmaven/copilot-ui/types/case';
import type { components } from '@faultmaven/copilot-ui/types/api.generated';

type Closure = components['schemas']['CaseClosureView'];

/** The server's closure fields for `reason`, as `GET /cases/{id}` publishes them. */
const serverClosure = (reason: string, statement: string | null = `The case closed as ${reason}.`): Closure => ({
  reason: reason as Closure['reason'],
  label: `Closed — label of ${reason}`,
  title: `Title of ${reason}`,
  short_label: `Short of ${reason}`,
  statement,
});

const closedCase = (closure: Closure | null, extra: Partial<UserCase> = {}) =>
  ({
    case_id: 'case-1',
    title: 'OOM kills on checkout',
    state: 'closed',
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T01:00:00Z',
    closed_at: '2026-09-01T01:00:00Z',
    owner_id: 'u1',
    enterprise_id: 'e1',
    closure_reason: closure?.reason ?? 'inquiry_only',
    outcome: { closure, solution_label: 'Not verified' },
    ...extra,
  }) as UserCase;

// The Closure row shows only when the closure summary was SKIPPED.
const closedData = {
  case_id: 'case-1',
  state: 'closed',
  title: 'OOM kills on checkout',
  current_turn: 5,
  investigation_turn: 5,
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-09-01T01:00:00Z',
  uploaded_files_count: 0,
  reports_available: [{ report_type: 'closure_summary', status: 'skipped' }],
} as any;

/** What each CLOSED surface renders for `activeCase`. */
function surfaces(activeCase: UserCase) {
  const details = render(
    <QueryClientProvider client={new QueryClient()}>
      <CaseDetails caseData={closedData} activeCase={activeCase} expandedSection={null} onToggleSection={vi.fn()} />
    </QueryClientProvider>,
    { wrapper: hostWrapper(createStubHost().host) },
  ).container;
  const closureLabel = [...details.querySelectorAll('span')].find((s) => s.textContent === 'Closure');
  return {
    row: closureLabel ? closureLabel.nextElementSibling?.textContent ?? '' : null,
    pill: render(
      <HeaderSummary caseData={closedData} activeCase={activeCase} expanded={false} severity={null} onToggle={vi.fn()} />,
    ).container.textContent ?? '',
    card: render(<ResolutionActionsCard activeCase={activeCase} caseData={closedData} />).container.textContent ?? '',
  };
}

describe.each(vocabularies.ClosureReason)('a case closed as $value', ({ value, meaning }) => {
  it('renders the server fields verbatim on every surface', () => {
    const closure = serverClosure(value);
    const { row, pill, card } = surfaces(closedCase(closure));

    expect(row).toBe(`${closure.title} — ${closure.statement} ${meaning}`);
    expect(pill).toContain(`Closed - ${closure.title}`);
    expect(card).toContain(`Case Closed · ${closure.short_label}`);
    expect(pill).not.toContain(meaning);
    expect(card).not.toContain(meaning);
  });

  it('renders the title alone before the meaning when the statement is null', () => {
    const closure = serverClosure(value, null);
    expect(surfaces(closedCase(closure)).row).toBe(`${closure.title} — ${meaning}`);
  });
});

describe('a reason outside the vendored vocabulary', () => {
  it('still renders the server title, with no meaning of ours', () => {
    const closure = serverClosure('a_reason_newer_than_the_pin');
    const { row, pill, card } = surfaces(closedCase(closure));

    expect(row).toBe(`${closure.title} — ${closure.statement}`);
    expect(pill).toContain(`Closed - ${closure.title}`);
    expect(card).toContain(`Case Closed · ${closure.short_label}`);
  });

  it('renders the title alone when it has no statement either', () => {
    expect(surfaces(closedCase(serverClosure('a_reason_newer_than_the_pin', null))).row).toBe(
      'Title of a_reason_newer_than_the_pin',
    );
  });
});

/** A `CaseSummary` row: the `outcome` key absent, not set to undefined. */
function listRow(): UserCase {
  const { outcome, ...row } = closedCase(serverClosure('inquiry_only'));
  void outcome;
  return row;
}

/** A closure from a core at 16.8.0–16.11.x: no `title` or `short_label` yet. */
function beforeTitles(): UserCase {
  const { title, short_label, ...closure } = serverClosure('inquiry_only');
  void [title, short_label];
  return closedCase(closure as Closure);
}

describe('a closed case without the server labels (pin 3)', () => {
  const cases: Array<[string, UserCase]> = [
    ['a list row: no outcome key', listRow()],
    ['a case with no record: outcome null', closedCase(null, { outcome: null })],
    ['a record with no closure', closedCase(null)],
    ['a closure from a core before 16.12.0: no title', beforeTitles()],
  ];

  it('the list-row fixture has no outcome key', () => {
    expect('outcome' in listRow()).toBe(false);
  });

  it.each(cases)('%s shows a bare "Closed" and no label', (_name, activeCase) => {
    const { row, pill, card } = surfaces(activeCase);

    expect(`${pill}${card}`).not.toContain('undefined');

    expect(pill).toContain('Closed');
    expect(pill).not.toContain('Closed -');
    expect(card).toContain('Case Closed');
    expect(card).not.toContain('Case Closed ·');
    expect(row).toBeNull();
  });
});
