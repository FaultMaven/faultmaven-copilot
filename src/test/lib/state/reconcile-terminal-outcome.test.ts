/**
 * A case closed in-session shows its outcome once the reconcile has run (#2615).
 *
 * A turn that closes the case sets only `state` on the open row
 * (`applyTurnCaseState`). The transition effect then runs
 * `reconcileActiveCaseState`, whose terminal branch reads the case back through
 * `readCaseBack` (`GET /cases/{id}`, under the real id of an optimistic one):
 * the list row it used to merge has no `outcome`, so the CLOSED surfaces would
 * show no label at the moment of closing. A gone case takes `readCaseBack`'s
 * gone path. A read that read nothing falls back to the list row, which leaves
 * the held outcome as it was, unless the session ended meanwhile.
 *
 * Driven down to `fetchWithTimeout`, with the real case service and store.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { applyTurnCaseState } from '@faultmaven/copilot-ui/lib/state/turn-case-state';
import { bumpEpoch, getEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { idMappingManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { createStubHost } from '../../support/host';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

const ROW = {
  case_id: 'case-1',
  title: 'OOM kills on checkout',
  state: 'closed',
  closure_reason: 'solution_deferred',
  closed_at: '2026-12-01T10:00:00Z',
  created_at: '2026-12-01T09:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
  user_id: 'u1',
  driver_id: 'u1',
  enterprise_id: 'e1',
};
const OUTCOME = {
  closure: {
    reason: 'solution_deferred',
    label: 'Closed — fix deferred',
    title: 'Fix deferred',
    short_label: 'Fix Deferred',
    statement: 'The case closed with the fix deferred.',
  },
  solution_label: 'Not verified',
};

const wire = (body: unknown, status = 200) => ({
  ok: status < 400, status, headers: new Headers(), json: async () => body,
});

/** `GET /cases/case-1` answers `read`; `GET /cases` lists the row with no outcome. */
function serve(read: () => unknown) {
  fetchWithTimeout.mockImplementation(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/cases/case-1') return read();
    if (path === '/api/v1/cases') return wire({ cases: [ROW] });
    throw new Error(`unrouted ${url}`);
  });
}
const paths = () => (fetchWithTimeout.mock.calls as [string][]).map(([u]) => new URL(u).pathname);

/** The open case before the closing turn, and the turn that closes it. */
function closeInSession(held: Record<string, unknown> = {}, openId = 'case-1') {
  useAppStore.setState({
    activeCaseId: openId,
    activeCase: {
      case_id: openId, title: ROW.title, state: 'investigating', owner_id: 'u1', driver_id: 'u1',
      enterprise_id: 'e1', closure_reason: null, closed_at: null, ...held,
    },
  } as never);
  applyTurnCaseState('case-1', 'closed', getEpoch());
  expect(useAppStore.getState().activeCase?.state).toBe('closed');
}

beforeEach(async () => {
  vi.clearAllMocks();
  setHostStore(createStubHost().store);
  setApiTransport({
    baseUrl: async () => 'http://localhost:8090',
    accessToken: async () => 'test-token',
    sessionId: async () => null,
    clearSession: async () => undefined,
    onUnauthorized: async () => 'ended' as const,
  });
  await caseCacheManager.invalidateCache();
  useAppStore.setState({ currentUser: { id: 'u1', username: 'me', roles: [] }, goneCaseNotice: null } as never);
});
afterEach(() => idMappingManager.clear());

describe('the terminal reconcile reads the case', () => {
  it('a turn that closes the case leaves the outcome from the case read', async () => {
    serve(() => wire({ ...ROW, outcome: OUTCOME }));
    closeInSession();
    const refreshes = useAppStore.getState().refreshSessions;

    await useAppStore.getState().reconcileActiveCaseState();

    const open = useAppStore.getState().activeCase;
    expect(open?.outcome).toEqual(OUTCOME);
    expect(open?.closed_at).toBe(ROW.closed_at);
    expect(paths()).toEqual(['/api/v1/cases/case-1']);
    expect(useAppStore.getState().refreshSessions).toBe(refreshes + 1);
  });

  it('discards the read when the session changed while it was in flight', async () => {
    serve(() => {
      bumpEpoch();
      return wire({ ...ROW, outcome: OUTCOME });
    });
    closeInSession();

    await useAppStore.getState().reconcileActiveCaseState();

    expect(useAppStore.getState().activeCase?.outcome).toBeUndefined();
    expect(useAppStore.getState().activeCase?.closed_at).toBeNull();
    expect(paths()).toEqual(['/api/v1/cases/case-1']);
  });

  it('issues no list read when a logout failed the case read', async () => {
    serve(() => {
      bumpEpoch();
      return wire({ detail: 'unauthorized' }, 500);
    });
    closeInSession();

    await useAppStore.getState().reconcileActiveCaseState();

    expect(paths()).toEqual(['/api/v1/cases/case-1']);
    expect(useAppStore.getState().activeCase?.closed_at).toBeNull();
  });

  it('a case closing on its first turn, under an optimistic id, gets its outcome', async () => {
    serve(() => wire({ ...ROW, outcome: OUTCOME }));
    idMappingManager.addMapping('opt_case_1', 'case-1');
    closeInSession({}, 'opt_case_1');

    await useAppStore.getState().reconcileActiveCaseState();

    const open = useAppStore.getState().activeCase;
    expect(paths()).toEqual(['/api/v1/cases/case-1']);
    expect(open?.case_id).toBe('opt_case_1');
    expect(open?.outcome).toEqual(OUTCOME);
  });

  it('the list fallback matches the real id of an optimistic one', async () => {
    serve(() => wire({ detail: 'boom' }, 500));
    idMappingManager.addMapping('opt_case_1', 'case-1');
    closeInSession({}, 'opt_case_1');

    await useAppStore.getState().reconcileActiveCaseState();

    const open = useAppStore.getState().activeCase;
    expect(open?.case_id).toBe('opt_case_1');
    expect(open?.closed_at).toBe(ROW.closed_at);
  });

  it('a case gone during the reconcile takes the gone path', async () => {
    serve(() => wire({ detail: 'Case not found' }, 404));
    closeInSession();

    await useAppStore.getState().reconcileActiveCaseState();

    expect(useAppStore.getState().activeCase).toBeNull();
    expect(useAppStore.getState().goneCaseNotice).toEqual({ caseId: 'case-1' });
  });

  it('falls back to the list row on a failed case read, keeping the held outcome', async () => {
    serve(() => wire({ detail: 'boom' }, 500));
    closeInSession({ outcome: OUTCOME });

    await useAppStore.getState().reconcileActiveCaseState();

    const open = useAppStore.getState().activeCase;
    expect(paths()).toEqual(['/api/v1/cases/case-1', '/api/v1/cases']);
    expect(open?.closed_at).toBe(ROW.closed_at);
    expect(open?.outcome).toEqual(OUTCOME);
  });
});
