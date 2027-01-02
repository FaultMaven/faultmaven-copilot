/**
 * The panel records its host's user in the store, in every host: what asks who
 * is looking (a refused write read back, a row that hands the case back, the
 * date a case is archived) reads it there. Only the extension's entry did, so
 * the Dashboard's dock had nobody. Recording must reload nothing, and must
 * leave nothing of one user to another.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import React from 'react';
import CopilotPanel, { type InitialCase } from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { useAppStore, debouncedPersist } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding, getEpoch, isSessionEnding, markSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { readBackRefusedWrite } from '@faultmaven/copilot-ui/lib/state/write-refused';
import { forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import type { HostUser, WiredHost } from '@faultmaven/copilot-ui/shared/host';
import { openCase, stateIn, storedState } from '../../support/stored-state';
import { createStubHost } from '../../support/host';

vi.mock('@faultmaven/copilot-ui/shared/ui/components/ConversationsList', () => ({
  default: ({ conversationTitles }: { conversationTitles: Record<string, string> }) => <div>{Object.values(conversationTitles).join()}</div>,
}));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

const wire = (status: number, body: unknown) => ({ ok: status < 300, status, statusText: '', headers: new Headers(), json: async () => body });
const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const ALICES = 'Disk pressure, of the first user';
const ROW = { case_id: 'case-1', title: 'T', state: 'investigating', created_at: '2026-09-01T09:00:00Z', updated_at: '2026-09-01T09:00:00Z',
  user_id: 'stub-user', driver_id: 'someone-else', enterprise_id: 'e1' };
const realLocation = window.location;

let stub: ReturnType<typeof createStubHost>;
let reload: ReturnType<typeof vi.fn>;
let row: Record<string, unknown>;
/** The same page and storage with a session of its own, as a host makes one at each mount. */
const hostOf = (user: HostUser): WiredHost => ({ ...stub.host, session: { ...stub.host.session, user } });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const mount = async (host: WiredHost, initialCase?: InitialCase) => {
  const view = render(<CopilotPanel host={host} initialCase={initialCase} />);
  await settle();
  return view;
};
const viewer = () => useAppStore.getState().currentUser?.id;

beforeEach(() => {
  vi.clearAllMocks();
  forgetClaim();
  clearSessionEnding();
  bumpEpoch(); // A page just loaded, which has read nothing yet.
  row = { ...ROW };
  reload = vi.fn();
  Object.defineProperty(window, 'location', { configurable: true, value: { href: realLocation.href, origin: realLocation.origin, reload } });
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  stub = createStubHost({ faultmaven_data_owner_id: 'stub-user' });
  setHostStore(stub.store);
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  fetchWithTimeout.mockImplementation(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/cases/case-1') return wire(200, row);
    if (path.endsWith('/messages')) return wire(200, { messages: [], total_count: 0 });
    return wire(404, { detail: 'not here' });
  });
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, currentUser: null, activeCaseId: null, activeCase: null,
    hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {}, writeDeniedCaseIds: {}, pinnedCases: new Set(),
  } as never);
});
afterEach(() => {
  debouncedPersist.cancel();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  vi.unstubAllGlobals();
});

describe('a panel in a host that records nobody (the Dashboard\'s dock)', () => {
  it('knows who is looking: a refused write is explained, and a case handed back is writable again', async () => {
    await mount(stub.host, { kind: 'existing', caseId: 'case-1' });
    expect(viewer()).toBe('stub-user');

    await act(async () => { expect(await readBackRefusedWrite('case-1', getEpoch())).toBe('driven_by_other'); });
    expect(screen.getByRole('note')).toHaveTextContent("Only the case's driver can add to it.");
    row = { ...ROW, driver_id: 'stub-user' };
    await act(async () => { await useAppStore.getState().readCaseBack('case-1'); });
    expect(screen.queryByRole('note')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('a sign-out still purges and fences, and the ended session writes nothing when mounted again', async () => {
    Object.assign(stub.data, storedState('stub-user', { conversationTitles: { 'case-1': ALICES } }));
    const { unmount } = await mount(stub.host);
    expect(screen.getByText(ALICES)).toBeInTheDocument();
    act(() => useAppStore.setState({ archivedCaseIds: { 'case-1': true } }));
    const epoch = getEpoch();
    await act(async () => { stub.authStateChanged(null); });
    await settle();
    expect(getEpoch()).not.toBe(epoch);
    expect(useAppStore.getState().archivedCaseIds).toEqual({});
    expect(stub.data).toEqual({ faultmaven_data_owner_id: 'stub-user' });
    expect(viewer()).toBeUndefined();

    unmount();
    const again = await mount(stub.host, { kind: 'existing', caseId: 'case-1' });
    useAppStore.setState({ conversationTitles: { 'case-1': ALICES } });
    debouncedPersist.flush();
    await settle();
    again.unmount();
    await settle();
    expect(viewer()).toBeUndefined();
    expect(isSessionEnding()).toBe(true);
    expect(stub.data).toEqual({ faultmaven_data_owner_id: 'stub-user' });
  });

  it('signed in again, on the same page: what is written is kept', async () => {
    const { unmount } = await mount(stub.host);
    await act(async () => { stub.authStateChanged(null); });
    unmount();
    await mount(hostOf(stub.host.session.user));
    expect(viewer()).toBe('stub-user');
    useAppStore.setState({ conversationTitles: { 'case-2': 'Mine' } });
    debouncedPersist.flush();
    await settle();
    expect(stateIn(stub.data).conversationTitles).toEqual({ 'case-2': 'Mine' });
  });
});

describe('a panel mounted for another person on the same page', () => {
  const firstUserLeft = async () => {
    Object.assign(stub.data, {
      ...openCase('stub-user', 'case-1'),
      ...storedState('stub-user', { conversationTitles: { 'case-1': ALICES },
        conversations: { 'case-1': [{ id: 'm1', question: ALICES, timestamp: '2026-09-01T08:00:00Z', turn_number: 1 }] } }),
    });
    const { unmount } = await mount(stub.host);
    expect(screen.getAllByText(ALICES).length).toBeGreaterThan(0);
    unmount();
  };
  const nothingOfTheFirst = () => {
    expect(document.body.textContent).not.toContain(ALICES);
    expect(JSON.stringify(stub.data)).not.toContain(ALICES);
    expect(JSON.stringify(useAppStore.getState().conversations)).not.toContain(ALICES);
  };

  it('who left without a word: nothing of theirs is shown or written, and nothing reloads', async () => {
    await firstUserLeft();
    const shown: string[] = [];
    const seen = new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => shown.push(n.textContent ?? ''))));
    seen.observe(document.body, { childList: true, subtree: true, characterData: true });
    await mount(hostOf(BOB));
    await settle();
    seen.disconnect();

    expect(viewer()).toBe('bob');
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.join()).not.toContain(ALICES);
    nothingOfTheFirst();
    useAppStore.setState({ conversationTitles: { 'case-b': 'Of Bob' } });
    debouncedPersist.flush();
    await settle();
    expect(stateIn(stub.data).conversationTitles).toEqual({ 'case-b': 'Of Bob' });
    nothingOfTheFirst();
    expect(reload).not.toHaveBeenCalled();
  });

  it('while what they left is still being removed: the panel waits for that', async () => {
    let removed = () => {};
    const held = new Promise<void>((resolve) => { removed = resolve; });
    await firstUserLeft();
    const { unmount } = await mount(stub.host);
    const wired = stub.remove.getMockImplementation() as (keys: string[]) => Promise<void>;
    stub.remove.mockImplementation(async (keys: string[]) => { await held; return wired(keys); });
    await act(async () => { stub.authStateChanged(null); });
    unmount();

    const { container } = await mount(hostOf(BOB));
    expect(container).toBeEmptyDOMElement();
    await act(async () => { removed(); });
    await settle();
    expect(viewer()).toBe('bob');
    expect(container).not.toBeEmptyDOMElement();
    nothingOfTheFirst();
  });
});

it('in a host that has said who it is already, mounting changes nothing: a reload begun stays begun', async () => {
  // The extension after an identity switch: the store holds the new user, and
  // the page is about to reload without writing the old one's data (#164).
  useAppStore.setState({ currentUser: stub.host.session.user });
  markSessionEnding();
  const epoch = getEpoch();
  await mount(stub.host);
  expect(isSessionEnding()).toBe(true);
  expect(getEpoch()).toBe(epoch);
  expect(reload).not.toHaveBeenCalled();
});
