/**
 * On both surfaces that show a finished case's root cause, only a `confirmed`
 * cause goes without an assurance label (#449). A grade the case's record does
 * not hold (`unrecorded`, contract 18.1.0) and one this version does not know
 * are labelled, and a case that concluded no cause has nothing to grade.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('wxt/browser', () => ({
  browser: { tabs: { query: vi.fn(), sendMessage: vi.fn() } }
}));

vi.mock('@faultmaven/copilot-ui/lib/api/files-service', () => ({
  filesApi: { getUploadedFiles: vi.fn().mockResolvedValue([]), getUploadedFileDetails: vi.fn() }
}));

import { CaseDetails } from '@faultmaven/copilot-ui/shared/ui/components/case-header/CaseDetails';
import { ResolutionActionsCard } from '@faultmaven/copilot-ui/shared/ui/components/ResolutionActionsCard';
import { createStubHost, hostWrapper } from '../support/host';
import type { CaseUIResponse, UserCase } from '@faultmaven/copilot-ui/types/case';

const CAUSE = 'The connection pool was exhausted by a leaked client';
const LABELS = ['Mechanistic', 'Unvalidated', 'Not graded', 'Unknown grade'];

const activeCase = {
  case_id: 'case-1',
  title: 'Checkout errors',
  state: 'resolved',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T01:00:00Z',
} as UserCase;

const resolved = (cause_assurance: string, description: string) =>
  ({
    case_id: 'case-1',
    state: 'resolved',
    title: 'Checkout errors',
    current_turn: 5,
    investigation_turn: 5,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T01:00:00Z',
    uploaded_files_count: 0,
    reports_available: [],
    root_cause: { description, root_cause_id: 'unknown', category: 'other', cause_assurance, cause_overclaim: false },
  }) as unknown as CaseUIResponse;

const surfaces = {
  CaseDetails: (caseData: CaseUIResponse) => (
    <QueryClientProvider client={new QueryClient()}>
      <CaseDetails caseData={caseData} activeCase={activeCase} expandedSection={null} onToggleSection={vi.fn()} />
    </QueryClientProvider>
  ),
  ResolutionActionsCard: (caseData: CaseUIResponse) => (
    <ResolutionActionsCard activeCase={activeCase} caseData={caseData} />
  ),
};

describe.each(Object.entries(surfaces))('the cause grade in %s', (_name, surface) => {
  const labels = (grade: string, description = CAUSE) => {
    const { container } = render(surface(resolved(grade, description)), {
      wrapper: hostWrapper(createStubHost().host),
    });
    // The cause itself is shown, so an absent label is not an absent row.
    expect(container.textContent).toContain(description);
    return LABELS.filter((label) => container.textContent?.includes(label));
  };

  it.each([
    ['confirmed', []],
    ['mechanistic', ['Mechanistic']],
    ['no_root', ['Unvalidated']],
    ['unrecorded', ['Not graded']],
    ['a_later_grade', ['Unknown grade']],
  ])('%s shows %j', (grade, expected) => {
    expect(labels(grade)).toEqual(expected);
  });

  it.each(['unrecorded', 'no_root'])('no recorded cause has nothing to grade (%s)', (grade) => {
    expect(labels(grade, 'No root cause was recorded.')).toEqual([]);
  });
});
