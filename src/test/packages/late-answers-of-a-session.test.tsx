/**
 * An answer that lands after its session is over writes nothing into the next
 * account's page or store (faultmaven#3681). The real case list, panel and API
 * client, down to `fetchWithTimeout`.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { useDataUpload } from '@faultmaven/copilot-ui/shared/ui/hooks/useDataUpload';
import { useMessageSubmission } from '@faultmaven/copilot-ui/shared/ui/hooks/useMessageSubmission';
import { ErrorHandlerProvider } from '@faultmaven/copilot-ui/lib/errors';
import { CONVERSATION_CACHE_VERSION, debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import type { HostUser, WiredHost } from '@faultmaven/copilot-ui/shared/host';
import { createStubHost, hostWrapper } from '../support/host';
import { installWebLocks, sharedStore, type Op } from '../support/shared-store';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const ALICE: HostUser = { id: 'alice', username: 'alice', roles: ['user'] };
const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const ALICES = 'Disk pressure, of Alice';
const row = (user: string, id: string, title: string) => ({ case_id: id, title, state: 'investigating', user_id: user, driver_id: user,
  enterprise_id: 'e1', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
let ROWS: Record<string, Array<ReturnType<typeof row>>>;
const wire = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ ok: status < 300, status, statusText: '', headers: new Headers(headers), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const signedIn = () => useAppStore.getState().currentUser?.id ?? '';

let tabs: ReturnType<typeof sharedStore>;
let stub: ReturnType<typeof createStubHost>;
let removeWebLocks: () => void;
/** The request a test holds back, and its answer; status 0 is no answer. */
let held: string;
let answer: (status: number, body: unknown, headers?: Record<string, string>) => Promise<void>;

const hostOf = (user: HostUser): WiredHost => ({ ...stub.host, store: tabs.store, session: { ...stub.host.session, user } });
const mount = async (user: HostUser) => {
  const view = render(<CopilotPanel host={hostOf(user)} />);
  await settle();
  return view;
};
/** Alice signs out, and `user` opens a panel on the page. */
const signsInNext = async (user: HostUser, hers?: { unmount: () => void }) => {
  await act(async () => { stub.authStateChanged(null); useAppStore.getState().applyHostAuthState(null); });
  hers?.unmount();
  await settle();
  await mount(user);
};
const bobTakesOver = (hers?: { unmount: () => void }) => signsInNext(BOB, hers);
const menu = (title: string, item: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Menu for ${title}` }));
  fireEvent.click(screen.getByText(item));
};
const sent = (method: string, path: string) => fetchWithTimeout.mock.calls
  .filter(([url, init]) => (init?.method ?? 'GET') === method && new URL(url as string).pathname === path);

beforeEach(async () => {
  vi.clearAllMocks();
  ROWS = { alice: [row('alice', 'case-a', 'First'), row('alice', 'case-a2', ALICES)], bob: [row('bob', 'case-b', 'Of Bob')] };
  forgetClaim();
  clearSessionEnding();
  bumpEpoch();
  Element.prototype.scrollIntoView = vi.fn();
  removeWebLocks = installWebLocks();
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  stub = createStubHost();
  tabs = sharedStore('chrome.storage', { hasCompletedFirstRun: true, faultmaven_data_owner_id: 'alice', faultmaven_current_case: 'case-a',
    conversationCacheVersion: CONVERSATION_CACHE_VERSION, faultmaven_owned_keys: ['conversationCacheVersion', 'faultmaven_current_case'] });
  setHostStore(tabs.store);
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  held = '';
  answer = async () => { throw new Error('nothing was held'); };
  fetchWithTimeout.mockImplementation((url: string, init: { method?: string; body?: string } = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    if (`${method} ${path}` === held) {
      held = '';
      return new Promise((resolve, reject) => { answer = async (...args) => { await act(async () => { if (args[0]) resolve(wire(...args)); else reject(new TypeError('Failed to fetch')); }); await settle(); }; });
    }
    if (path === '/api/v1/sessions') return Promise.resolve(wire(200, { session_id: `s-${signedIn()}`, user_id: signedIn(), client_id: 'c', status: 'active' }));
    if (path === '/api/v1/cases' && method === 'GET') return Promise.resolve(wire(200, { cases: ROWS[signedIn()] ?? [] }));
    if (path.startsWith('/api/v1/jobs/')) return Promise.resolve(wire(200, { status: 'running' }));
    if (path.endsWith('/messages')) return Promise.resolve(wire(200, { messages: [], total_count: 0 }));
    const found = (ROWS[signedIn()] ?? []).find((r) => path === `/api/v1/cases/${r.case_id}`);
    return Promise.resolve(found ? wire(200, found) : wire(404, { detail: 'not here' }));
  });
  await caseCacheManager.invalidateCache();
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, currentUser: null, activeCaseId: null, activeCase: null,
    hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set(), sessionId: null,
  } as never);
  debouncedPersist.cancel();
});
afterEach(async () => {
  await clientSessionManager.clearClientId({ remove: async () => {} });
  useAppStore.getState().stopSessionTimers();
  debouncedPersist.cancel();
  removeWebLocks();
  vi.unstubAllGlobals();
});

describe('an answer to the former account, after the next one opened its panel', () => {
  const everywhere = () => JSON.stringify([tabs.data(), useAppStore.getState().conversationTitles]) + document.body.textContent;

  it('a generated title is not written into the page or the store', async () => {
    const hers = await mount(ALICE);
    held = 'POST /api/v1/cases/case-a/title';
    menu('First', 'Generate title');
    await settle();
    await bobTakesOver(hers);
    await answer(200, { title: `${ALICES}, generated`, source: 'generated' });
    debouncedPersist.flush();
    await settle();
    expect(everywhere()).not.toContain(ALICES);
    expect(tabs.data()).toMatchObject({ faultmaven_data_owner_id: 'bob' });
  });

  it('a delete of the open case opens none of the former account\'s in the page', async () => {
    const hers = await mount(ALICE);
    expect(useAppStore.getState().activeCaseId).toBe('case-a');
    held = 'DELETE /api/v1/cases/case-a';
    menu('First', 'Delete');
    await settle();
    await bobTakesOver(hers);
    fireEvent.click(screen.getByText('Of Bob'));
    await settle();
    await answer(204, null);
    expect(useAppStore.getState().activeCaseId).toBe('case-b');
    expect(tabs.data().faultmaven_current_case).toBe('case-b');
  });
});

describe('an answer to an account that has signed in again since', () => {
  it('a deleted case leaves the list', async () => {
    const before = await mount(ALICE);
    held = 'DELETE /api/v1/cases/case-a2';
    menu(ALICES, 'Delete');
    await settle();
    await signsInNext(ALICE, before);
    expect(screen.getByText(ALICES)).toBeInTheDocument();
    ROWS.alice = ROWS.alice.slice(0, 1);
    await answer(204, null);
    expect(screen.queryByText(ALICES)).toBeNull();
    expect(screen.getByText('First')).toBeInTheDocument();
  });

  it('a generated title is shown', async () => {
    const before = await mount(ALICE);
    held = 'POST /api/v1/cases/case-a2/title';
    menu(ALICES, 'Generate title');
    await settle();
    await signsInNext(ALICE, before);
    ROWS.alice[1].title = 'Generated';
    await answer(200, { title: 'Generated', source: 'generated' });
    expect(screen.getByText('Generated')).toBeInTheDocument();
  });
});

describe('a request of a session that is over', () => {
  /** Waits of a second and more run when the test says so. */
  let waiting: Array<() => void>;
  beforeEach(() => {
    waiting = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
      if (ms < 900 || ms > 10_000) return real(run, ms);
      waiting.push(run);
      return 0;
    }) as never);
  });
  afterEach(() => { vi.mocked(globalThis.setTimeout).mockRestore(); });
  const theWaitIsOver = async () => { await act(async () => { waiting.splice(0).forEach((run) => run()); }); await settle(); };

  const QUESTION = 'Why is the disk full?';
  /** Alice asks in a new chat. Her panel closes at once, so that nothing aborts the turn. */
  const ask = async () => {
    useAppStore.setState({ currentUser: ALICE, sessionId: 's-alice' } as never);
    const wrap = hostWrapper(stub.host);
    const { result, unmount } = renderHook(() => useMessageSubmission(), {
      wrapper: ({ children }) => wrap({ children: <ErrorHandlerProvider>{children}</ErrorHandlerProvider> }) as React.ReactElement,
    });
    held = 'POST /api/v1/cases';
    await act(async () => { void result.current.handleQuerySubmit(QUESTION); });
    await settle();
    unmount();
  };
  const nothingOfItInThePage = () => {
    expect(document.body).not.toHaveTextContent(QUESTION);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(useAppStore.getState().getFailedOperationsForUser()).toEqual([]);
    expect(useAppStore.getState().activeCaseId).toBeNull();
  };

  it.each([['the next account', BOB], ['the same one, signed in again', ALICE]])('a create that failed is not tried again for %s', async (_who, next) => {
    await ask();
    await answer(0, null);
    expect(waiting.length).toBeGreaterThan(0);
    await signsInNext(next);
    await theWaitIsOver();
    expect(sent('POST', '/api/v1/cases')).toHaveLength(1);
    nothingOfItInThePage();
  });

  it('a create whose session id had expired is not either', async () => {
    await ask();
    let free = () => {};
    void navigator.locks.request('faultmaven-session-refresh', {}, () => new Promise<void>((resolve) => { free = resolve; }));
    await answer(401, { code: 'SESSION_EXPIRED' });
    await bobTakesOver();
    await act(async () => { free(); });
    await settle();
    expect(sent('POST', '/api/v1/cases')).toHaveLength(1);
    nothingOfItInThePage();
  });

  it.each([['a turn that timed out is not sent again', 504, 'POST', '/api/v1/cases/case-new/turns', BOB],
    ['nor for the same account, signed in again', 504, 'POST', '/api/v1/cases/case-new/turns', ALICE],
    ['a turn still running is not asked for again', 202, 'GET', '/api/v1/jobs/1', BOB]] as const)(
    '%s', async (_what, status, method, path, next) => {
      await ask();
      const create = answer;
      held = 'POST /api/v1/cases/case-new/turns';
      await create(201, row('alice', 'case-new', 'Case-261201-1'));
      await answer(status, {}, { Location: '/api/v1/jobs/1' });
      expect(waiting.length).toBeGreaterThan(0);
      await signsInNext(next);
      await theWaitIsOver();
      expect(sent(method, path)).toHaveLength(1);
      nothingOfItInThePage();
    });

  it('a title refused to the former account is not read back for the next one', async () => {
    const hers = await mount(ALICE);
    held = 'POST /api/v1/cases/case-a2/title';
    menu(ALICES, 'Generate title');
    await settle();
    await bobTakesOver(hers);
    const reads = () => [sent('GET', '/api/v1/cases/case-a2').length, sent('GET', '/api/v1/cases').length];
    const before = reads();
    await answer(403, { detail: 'Not the driver' }, { 'x-error-code': 'CASE_NOT_DRIVER' });
    expect(reads()).toEqual(before);
  });
});

describe('a session that ends while the storage is slow', () => {
  /** Holds the operations `which` names until the returned function is called. */
  const hold = (which: (op: Op) => boolean) => {
    let free = () => {};
    const freed = new Promise<void>((resolve) => { free = resolve; });
    tabs.browser.at = (op) => (which(op) ? freed : undefined);
    return async () => { await act(async () => { free(); }); await settle(); };
  };
  const signOut = () => act(() => useAppStore.getState().applyHostAuthState(null));

  it('as an upload\'s new case is stored: its turn is not sent, and no row of it is shown', async () => {
    useAppStore.setState({ currentUser: ALICE, sessionId: 's-alice' } as never);
    const wrap = hostWrapper(stub.host);
    const { result, unmount } = renderHook(() => useDataUpload(), {
      wrapper: ({ children }) => wrap({ children: <ErrorHandlerProvider>{children}</ErrorHandlerProvider> }) as React.ReactElement,
    });
    held = 'POST /api/v1/cases';
    let turn!: ReturnType<typeof result.current.handleTurnSubmit>;
    await act(async () => { turn = result.current.handleTurnSubmit({ query: ALICES } as never); });
    await settle();
    const release = hold((op) => op.items?.faultmaven_current_case === 'case-new');
    await answer(201, row('alice', 'case-new', 'Case-261201-1'));
    expect(useAppStore.getState().activeCaseId).toBe('case-new');
    signOut();
    unmount();
    await release();
    expect(await turn).toMatchObject({ success: false, sent: false });
    expect(useAppStore.getState().conversations).toEqual({});
    expect(sent('POST', '/api/v1/cases/case-new/turns')).toEqual([]);
  });

  it('as a closed case\'s list is dropped: the case is not asked for again', async () => {
    useAppStore.setState({ currentUser: ALICE, activeCaseId: 'case-a', activeCase: { ...row('alice', 'case-a', 'First'), state: 'resolved' } } as never);
    const release = hold((op) => op.kind === 'remove' && op.keys.includes('faultmaven_case_cache'));
    const done = useAppStore.getState().reconcileActiveCaseState();
    await settle();
    signOut();
    const reloads = useAppStore.getState().refreshSessions;
    await release();
    await done;
    expect(sent('GET', '/api/v1/cases/case-a')).toEqual([]);
    expect(useAppStore.getState().refreshSessions).toBe(reloads);
  });
});
