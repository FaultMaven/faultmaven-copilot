/**
 * An archived case in the panel (contract 19.13.0, faultmaven#3576): read-only,
 * with a way to its record, however it is reached: opened from the list, by the
 * host or as the last case, or archived while it is open. The whole panel over
 * the real store and case service; only the wire (`fetchWithTimeout`) and the
 * host are stubs. Dates are built in local time, as the viewer reads them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import CopilotPanel, { type InitialCase } from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { useAppStore, debouncedPersist } from '@faultmaven/copilot-ui/lib/state/store';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { queryClient } from '@faultmaven/copilot-ui/lib/api/query-client';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { pendingOpsManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { memoryManager } from '@faultmaven/copilot-ui/lib/utils/memory-manager';
import { DRIVER_READ_ONLY_NOTICE } from '@faultmaven/copilot-ui/lib/cases/driver';
import { unsentOf } from '@faultmaven/copilot-ui/shared/ui/components/UnsentList';
import { openCase, storedState } from '../../support/stored-state';
import { createStubHost } from '../../support/host';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

const CASE = 'case-1';
const POINTER = 'faultmaven_current_case';
const AT_CASE = openCase('stub-user', CASE);
const NOTICE = 'This case was archived on December 20, 2026 and is read-only.';
const REFUSED = 'Not sent. This case was archived and is read-only.';
const BEING_ARCHIVED = 'This case is being archived. Your message was not sent. Try again in a minute.';
const ARCHIVE = { archived_at: new Date(2026, 11, 20, 23, 30).toISOString() };
const LIVE_ROW = {
  case_id: CASE, title: 'Disk pressure', state: 'closed', closure_reason: 'other', closed_at: '2026-09-01T09:00:00Z',
  created_at: '2026-08-31T09:00:00Z', updated_at: '2026-09-01T09:00:00Z',
  user_id: 'stub-user', driver_id: 'stub-user', enterprise_id: 'e1', archive: null, archives_at: null,
};
const MESSAGES = [
  { message_id: 'm1', role: 'user', content: 'why is the disk full?', created_at: '2026-09-01T08:00:00Z', turn_number: 1 },
  { message_id: 'm2', role: 'assistant', content: 'The log volume grew.', created_at: '2026-09-01T08:01:00Z', turn_number: 1 },
];

/** The server: the case row, and what a turn, a rename or a generated title meets while the case is live. */
let row: Record<string, unknown>;
let refusal: ReturnType<typeof wire> | null;
/** Holds the answer to the case row back until it resolves. */
let rowHeld: Promise<void> | null;
let caches: ReturnType<typeof createStubHost>;
/** What one request meets instead of the server's own answer, by `METHOD path`; `null` lets it through. */
let answers: Record<string, () => ReturnType<typeof wire> | null>;

const wire = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ ok: status < 300, status, statusText: '', headers: new Headers(headers), json: async () => body });
const archivedRefusal = () => wire(409, { detail: 'This case is archived and read-only.' }, { 'x-error-code': 'CASE_ARCHIVED' });
const inProgress = () => wire(503, { detail: 'Nothing was saved; try again shortly.' }, { 'x-error-code': 'CASE_ARCHIVE_IN_PROGRESS', 'retry-after': '60' });
const requests = (path: string, method = 'GET') =>
  (fetchWithTimeout.mock.calls as [string, RequestInit?][]).filter(([url, init]) =>
    new URL(url).pathname === path && (init?.method ?? 'GET') === method);
const CASE_PATH = `/api/v1/cases/${CASE}`;
const contentReads = () => requests(`${CASE_PATH}/messages`).length + requests(`${CASE_PATH}/ui`).length;
/** Archived on the server from now on: every write and every read of the content is refused. */
const archiveIt = () => { row = { ...LIVE_ROW, archive: ARCHIVE }; };

function serve(path: string, method: string, from = 0) {
  const instead = answers[`${method} ${path}`]?.();
  if (instead) return instead;
  if (path === '/api/v1/cases' && method === 'GET') return wire(200, { cases: row.archive ? [] : [row] });
  if (path === CASE_PATH && method === 'GET') return wire(200, row);
  if (row.archive) return archivedRefusal();
  if (path === `${CASE_PATH}/messages`) return wire(200, { messages: MESSAGES.slice(from), total_count: 2 });
  if (path === `${CASE_PATH}/ui`) return wire(200, { case_id: CASE, state: row.state, title: 'Disk pressure', current_turn: 1 });
  if (refusal) return refusal;
  if (path === `${CASE_PATH}/turns`) {
    row = { ...row, archives_at: new Date(2027, 2, 30, 12).toISOString() };
    return wire(200, { agent_response: 'It is the audit log.', turn_number: 2, case_state: 'closed',
      suggested_actions: [{ type: 'DECIDE', label: 'Make it a runbook', payload: 'Make it a runbook.' }] });
  }
  if (method === 'PUT') return wire(200, row);
  throw new Error(`unrouted ${method} ${path}`);
}

beforeEach(async () => {
  vi.clearAllMocks();
  bumpEpoch(); // A page just loaded, which has read nothing yet.
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  Element.prototype.scrollIntoView = vi.fn(); // the renamed row; jsdom has none
  row = { ...LIVE_ROW };
  refusal = null;
  rowHeld = null;
  answers = {};
  caches = createStubHost({ faultmaven_data_owner_id: 'stub-user' });
  setHostStore(caches.store);
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 'test-token', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/sessions') return wire(200, { session_id: 's1', user_id: 'stub-user', client_id: 'k1', status: 'active' });
    if (path === CASE_PATH) await rowHeld;
    if (path.startsWith('/api/v1/cases')) return serve(path, init.method ?? 'GET', Number(new URL(url).searchParams.get('offset') ?? 0));
    throw new Error(`unrouted ${url}`);
  });
  queryClient.clear();
  pendingOpsManager.clear();
  await caseCacheManager.invalidateCache();
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, sessionId: 's1',
    activeCaseId: null, activeCase: null, hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {},
    pendingOperations: {}, deletingCaseIds: {}, archivedCaseIds: {}, writeDeniedCaseIds: {}, goneCaseNotice: null,
  } as never);
});
afterEach(() => vi.unstubAllGlobals());

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const composer = () => screen.queryByRole('form', { name: 'Message Input' });
const onCaseChanged = vi.fn();

async function mount(options: { initialCase?: InitialCase; readOnly?: boolean; stored?: boolean } = {}) {
  if (options.stored) {
    Object.assign(caches.data, {
      ...AT_CASE,
      ...storedState('stub-user', { conversations: { [CASE]: [{ id: 'm1', question: 'why is the disk full?', timestamp: '2026-09-01T08:00:00Z', turn_number: 1, position: 0 }] } }),
    });
  }
  const view = render(<CopilotPanel host={caches.host} initialCase={options.initialCase} readOnly={options.readOnly} onCaseChanged={onCaseChanged} />);
  await settle();
  await settle();
  return view;
}
/** The text of every node put on the page from here on, one gone again in the next commit included. */
function watchShown(): () => string {
  const shown: string[] = [];
  const seen = new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => shown.push(n.textContent ?? ''))));
  seen.observe(document.body, { childList: true, subtree: true });
  return () => {
    seen.disconnect();
    expect(shown.length).toBeGreaterThan(0);
    return shown.join();
  };
}
/** Holds a request back until `until`; what it meets is decided then. */
function hold(method: string, path: string, until: Promise<void>) {
  const wired = fetchWithTimeout.getMockImplementation()!;
  fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
    if ((init.method ?? 'GET') === method && new URL(url).pathname === CASE_PATH + path) await until;
    return wired(url, init);
  });
}
const openIt = () => mount({ initialCase: { kind: 'existing', caseId: CASE } });
async function ask(text: string) {
  fireEvent.change(screen.getByLabelText('Type your message'), { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send message' })); });
  await settle();
}

describe('a case opened and read as archived', () => {
  const WAYS = {
    'by the host': () => openIt(),
    'as the last case, with its messages stored': () => mount({ stored: true }),
    'from a list that still has it': async () => {
      row = { ...LIVE_ROW };
      await mount();
      archiveIt();
      fireEvent.click(await screen.findByText('Disk pressure'));
      await settle();
    },
  };

  it.each(Object.entries(WAYS))('%s: the notice, the way to the record, and nothing of the case', async (_way, open) => {
    archiveIt();
    await open();

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open the record' })).toBeInTheDocument();
    expect(composer()).toBeNull();
    // No error of the refused first reads, no card, no welcome, no kept message.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/error loading case|no case data|welcome to faultmaven|case closed/i)).toBeNull();
    await waitFor(() => expect(screen.queryByText('why is the disk full?')).toBeNull());
    // Forgotten in storage and on the list, and the content asked for once at most.
    expect(caches.data[POINTER]).toBeUndefined();
    expect(useAppStore.getState().conversations).toEqual({});
    await waitFor(() => expect(within(screen.getByRole('main')).getByText('Disk pressure')).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText('Disk pressure')).toHaveLength(1));
    expect(requests(`${CASE_PATH}/ui`).length).toBeLessThanOrEqual(1);
    expect(requests(`${CASE_PATH}/messages`).length).toBeLessThanOrEqual(1);
    expect(onCaseChanged).not.toHaveBeenCalled();

    // Known to be archived, opening it again asks for the row alone.
    const before = contentReads();
    act(() => useAppStore.getState().handleCaseSelect(CASE));
    await settle();
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['caseUI', CASE] }); });
    expect(contentReads()).toBe(before);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('its first reads refused before the row says why: no error in between', async () => {
    let answer = () => {};
    rowHeld = new Promise((resolve) => { answer = resolve; });
    row = { ...LIVE_ROW, state: 'investigating', archive: ARCHIVE };
    const shown = watchShown();
    await openIt();
    expect(shown()).not.toMatch(/error loading case|no case data/i);
    expect(contentReads()).toBe(2);
    expect(screen.queryByText(/error loading case|no case data|welcome to faultmaven/i)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    // The opening's own read is the row read the refusals ask for.
    expect(requests(CASE_PATH)).toHaveLength(1);
    await act(async () => { answer(); });
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    await settle();
    expect(requests(CASE_PATH)).toHaveLength(1);
  });

  it('its first row read fails, and the one after the refusal says archived: forgotten all the same', async () => {
    archiveIt();
    let asked = 0;
    answers[`GET ${CASE_PATH}`] = () => (asked++ === 0 ? serverDown() : null);
    await mount({ stored: true });
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('why is the disk full?')).toBeNull());
    expect(caches.data[POINTER]).toBeUndefined();
    expect(useAppStore.getState().conversations).toEqual({});
  });

  it('messages that land after the row said archived do not come back', async () => {
    archiveIt();
    let answer = () => {};
    hold('GET', '/messages', new Promise((resolve) => { answer = resolve; }));
    answers[`GET ${CASE_PATH}/messages`] = () => wire(200, { messages: MESSAGES, total_count: 2 });
    await openIt();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    await act(async () => { answer(); });
    await settle();
    expect(screen.queryByText('The log volume grew.')).toBeNull();
    expect(useAppStore.getState().conversations).toEqual({});
  });

  it('found archived by its header, and opened again before its row and its messages arrive: they do not show under the notice', async () => {
    archiveIt();
    const [first, read] = [gate(), gate()];
    rowHeld = read.held;
    hold('GET', '/messages', first.held);
    answers[`GET ${CASE_PATH}/messages`] = () => wire(200, { messages: MESSAGES, total_count: 2 });
    await openIt();
    await reopen();
    await read.open();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    await first.open();
    expect(screen.queryByText('The log volume grew.')).toBeNull();
    expect(useAppStore.getState().conversations).toEqual({});
    expect(requests(`${CASE_PATH}/messages`)).toHaveLength(1);
  });

  it('after an undo the next open is a live case, messages and all', async () => {
    archiveIt();
    await openIt();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(JSON.stringify(caches.data)).not.toContain('archive');

    row = { ...LIVE_ROW };
    act(() => useAppStore.getState().handleCaseSelect(CASE));
    expect(await screen.findByText('The log volume grew.')).toBeInTheDocument();
    expect(composer()).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(caches.data).toMatchObject(AT_CASE);
  });

  it('"Open the record" goes to the case\'s page, then tells the host to read the case again', async () => {
    archiveIt();
    await openIt();
    fireEvent.click(screen.getByRole('button', { name: 'Open the record' }));

    expect(caches.dashboard).toHaveBeenCalledWith(`/cases/${CASE}`);
    expect(onCaseChanged.mock.calls).toEqual([[CASE]]);
    expect(caches.dashboard.mock.invocationCallOrder[0]).toBeLessThan(onCaseChanged.mock.invocationCallOrder[0]);
  });

  it('says archived over who drives it, and being deleted over both', async () => {
    row = { ...LIVE_ROW, archive: ARCHIVE, driver_id: 'someone-else' };
    await mount({ initialCase: { kind: 'existing', caseId: CASE, readOnly: true }, readOnly: true });
    expect(screen.getByRole('note')).toHaveTextContent(NOTICE);

    row = { ...row, deleting: true };
    await act(async () => { await useAppStore.getState().readCaseBack(CASE); });
    expect(screen.getByRole('note')).toHaveTextContent('This case is being deleted, so nothing more can be added to it.');
    expect(screen.queryByRole('button', { name: 'Open the record' })).toBeNull();
  });
});

describe('a case archived while it is open', () => {
  it('by a question: it stays, with the reason under it, and the composer gives way', async () => {
    await openIt();
    await ask('what grew?');
    expect(await screen.findByText('Make it a runbook')).toBeInTheDocument();
    onCaseChanged.mockClear();
    fetchWithTimeout.mockClear();
    archiveIt();
    await ask('is it the audit log?');

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(composer()).toBeNull();
    expect(screen.getByText('is it the audit log?')).toBeInTheDocument();
    expect(screen.getByText(REFUSED)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText('Make it a runbook')).toBeNull();
    expect(requests(`${CASE_PATH}/turns`, 'POST')).toHaveLength(1);
    // The page around the panel would replace it, and the question with it.
    expect(onCaseChanged).not.toHaveBeenCalled();

    // Its row read as archived, what the server had goes; the question it never took stays.
    await waitFor(() => expect(screen.queryByText('The log volume grew.')).toBeNull());
    expect(caches.data[POINTER]).toBeUndefined();
    await reopen();
    expect(screen.getByText('is it the audit log?')).toBeInTheDocument();
    expect(screen.getByText(REFUSED)).toBeInTheDocument();
    expect(caches.data[POINTER]).toBeUndefined();
  });

  it('by an upload: names what was not added, and keeps the pasted text to be copied', async () => {
    row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
    await openIt();
    fireEvent.click(screen.getByRole('button', { name: 'Paste data' }));
    fireEvent.change(screen.getByRole('textbox', { name: /paste/i }), { target: { value: 'ERROR disk full' } });
    archiveIt();
    await ask('read this');

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByText(/Your message and the pasted text were not added to the case\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/still in the message box/)).toBeNull();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
    expect(screen.getAllByText('read this')).toHaveLength(1); // under it, the reason
    // Found closed as well as archived: still not told.
    expect(onCaseChanged).not.toHaveBeenCalled();
  });

  it('by a rename: the old title, the reason, and text typed meanwhile can be copied', async () => {
    await openIt();
    fireEvent.change(screen.getByLabelText('Type your message'), { target: { value: 'half a question' } });
    archiveIt();
    await rename('Audit log');

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByText('This case was archived and is read-only.')).toBeInTheDocument();
    expect(screen.queryByText('Audit log')).toBeNull();
    expect(notSent().getByLabelText('Message')).toHaveValue('half a question');
  });

  it('by a generated title: the reason, and the case leaves the list', async () => {
    await openIt();
    archiveIt();
    await menu('Generate title');
    expect(await screen.findByText('This case was archived and is read-only.')).toBeInTheDocument();
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Menu for/ })).toBeNull());
  });

  it('by a read of its content: the refusal has the case read again, and is no error', async () => {
    await openIt();
    archiveIt();
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['caseUI', CASE] }); });
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(requests(`${CASE_PATH}/ui`)).toHaveLength(2);
    expect(screen.queryByText(/error loading case/i)).toBeNull();
  });
});

/** The list of what no turn carried. */
const notSent = () => within(screen.getByRole('region', { name: 'Not sent' }));
/** Nothing on the screen says to try again. */
const noRetry = () => expect(document.body.textContent).not.toMatch(/again|retry/i);
const noJson = (status: number) => () => ({ ...wire(status, null), json: async () => { throw new SyntaxError('Unexpected token <'); } });
const serverDown = () => wire(500, { detail: 'The title service is down.' });
async function upload(paste: string, question: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Paste data' }));
  fireEvent.change(screen.getByRole('textbox', { name: /paste/i }), { target: { value: paste } });
  await ask(question);
}
const reopen = async () => {
  act(() => useAppStore.getState().handleCaseSelect(CASE));
  await settle();
};
const refuseContent = async () => {
  await act(async () => { await queryClient.invalidateQueries({ queryKey: ['caseUI', CASE] }); });
  await settle();
};

describe('what no turn carried, once the case is archived', () => {
  beforeEach(() => { row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null }; });

  it('an upload refused with 503 whose Retry finds the case archived: its paste is there', async () => {
    await openIt();
    refusal = inProgress();
    await upload('ERROR disk full', 'read this');
    archiveIt();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await settle();

    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
    expect(screen.getAllByText('read this')).toHaveLength(1);
    noRetry();
  });

  it.each([
    ['a rename', () => rename('Audit log')],
    ['a read of its content', refuseContent],
    ['opening it again', reopen],
  ])('a failed upload, then %s finds the case archived: its paste is there, and stays', async (_way, find) => {
    await openIt();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await upload('ERROR disk full', 'read this');
    expect(screen.getAllByText(/again/).length).toBeGreaterThan(0);
    archiveIt();
    await find();

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
    expect(screen.getByText('Not answered. This case was archived and is read-only.')).toBeInTheDocument();
    noRetry();

    // Old failed turns are dropped after ten minutes; not what is only here.
    pendingOpsManager.cleanup(-1);
    await reopen();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
  });

  it('a file still in the message box: its name', async () => {
    await openIt();
    const file = new File(['x'], 'disk.log', { type: 'text/plain' });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
    archiveIt();
    await refuseContent();
    expect(notSent().getByText('File disk.log')).toBeInTheDocument();
    expect(notSent().queryByRole('textbox')).toBeNull();
  });

  it('pasted text still in the message box: the text', async () => {
    await openIt();
    fireEvent.click(screen.getByRole('button', { name: 'Paste data' }));
    fireEvent.change(screen.getByRole('textbox', { name: /paste/i }), { target: { value: 'ERROR disk full' } });
    archiveIt();
    await refuseContent();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
  });

  it('a captured page still in the message box: its address, and its text', async () => {
    await openIt();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyze current page' })); });
    archiveIt();
    await refuseContent();
    expect(notSent().getByLabelText('Page https://grafana.example/d/1')).toHaveValue('captured page text');
  });

  it('an upload on its way is not said to be unsent before its answer', async () => {
    await openIt();
    let answer = () => {};
    hold('POST', '/turns', new Promise((resolve) => { answer = resolve; }));
    await upload('ERROR disk full', 'read this');
    archiveIt();
    await refuseContent();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Not sent' })).toBeNull();

    await act(async () => { answer(); });
    await settle();
    expect(notSent().getAllByRole('textbox')).toHaveLength(1);
  });

  it('an upload that fails after the case was found archived: its paste stays, however old', async () => {
    await openIt();
    let answer = () => {};
    hold('POST', '/turns', new Promise((resolve) => { answer = resolve; }));
    await upload('ERROR disk full', 'read this');
    archiveIt();
    await refuseContent();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await act(async () => { answer(); });
    await settle();
    pendingOpsManager.cleanup(-1);
    await reopen();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
  });

  it('a failed upload of a case whose row cannot be read: its paste stays, however old', async () => {
    await openIt();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await upload('ERROR disk full', 'read this');
    archiveIt();
    answers[`GET ${CASE_PATH}`] = serverDown;
    await refuseContent();
    pendingOpsManager.cleanup(-1);
    await reopen();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
  });

  it('after an undo: a failed turn is dropped by age again, and one sent since is', async () => {
    await openIt();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await upload('ERROR disk full', 'read this');
    await upload('ERROR inode', 'and this');
    archiveIt();
    await refuseContent();
    pendingOpsManager.cleanup(-1);
    expect(pendingOpsManager.getByStatus('failed')).toHaveLength(2);

    // Sent since, and archived again: only the one that was not is kept.
    row = { ...LIVE_ROW, state: 'investigating' };
    answers = {};
    await reopen();
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]); });
    await settle();
    archiveIt();
    await refuseContent();
    pendingOpsManager.cleanup(-1);
    expect(Object.values(pendingOpsManager.getAll()).map((op) => op.status)).toEqual(['failed']);

    row = { ...LIVE_ROW, state: 'investigating' };
    await reopen();
    pendingOpsManager.cleanup(-1);
    expect(pendingOpsManager.getAll()).toEqual({});
  });

  it('an archived case that is then gone: its failed turn is dropped by age', async () => {
    await openIt();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await upload('ERROR disk full', 'read this');
    archiveIt();
    await refuseContent();
    answers[`GET ${CASE_PATH}`] = () => wire(404, { detail: 'Case not found' }, { 'x-error-code': 'CASE_NOT_FOUND' });
    await reopen();
    pendingOpsManager.cleanup(-1);
    expect(pendingOpsManager.getAll()).toEqual({});
  });

  it('an upload that may have been taken, then refused for good: not sent, with no doubt left', async () => {
    await openIt();
    answers[`POST ${CASE_PATH}/turns`] = () => wire(502, {});
    await upload('ERROR disk full', 'read this');
    expect(screen.getAllByText(/may not have been added/).length).toBeGreaterThan(0);
    archiveIt();
    delete answers[`POST ${CASE_PATH}/turns`];
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await settle();
    expect(screen.getByText(/Your message and the pasted text were not added to the case\.$/)).toBeInTheDocument();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
  });

  it('a refused question is listed though an older answered one has the same words', async () => {
    const { unmount } = await openIt();
    archiveIt();
    answers[`GET ${CASE_PATH}`] = serverDown; // so the kept messages stay
    await ask('why is the disk full?');
    expect(screen.getAllByText('why is the disk full?')).toHaveLength(2);
    expect(screen.queryByRole('region', { name: 'Not sent' })).toBeNull();
    // The panel mounted again, with what was stored: the answered one alone.
    debouncedPersist.flush();
    await settle();
    unmount();
    await openIt();
    expect(screen.getByText('The log volume grew.')).toBeInTheDocument();
    expect(notSent().getByLabelText('Message')).toHaveValue('why is the disk full?');
  });

  it('a refused question is listed once its bubble is gone (the panel mounted again)', async () => {
    const { unmount } = await openIt();
    archiveIt();
    await ask('is it the audit log?');
    expect(screen.getAllByText('is it the audit log?')).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Not sent' })).toBeNull();

    unmount();
    await openIt();
    expect(notSent().getByLabelText('Message')).toHaveValue('is it the audit log?');
  });

  it('a turn that may have been taken is not said to be unsent', () => {
    const op = { id: 'a1', optimisticData: { query: 'q', unsent: { attachments: [], hasQuery: true, ambiguous: true }, request: { files: [new File([], 'a.log')] } } };
    expect(unsentOf([op as never], [{ id: 'a1' } as never])).toEqual([{ what: 'File a.log (it may have been sent)' }]);
  });
});

describe('the toasts that say to try again', () => {
  const OTHER = 'case-2';
  const live = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
  beforeEach(() => { row = { ...live }; });

  it('stay on a live case', async () => {
    await openIt();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await ask('what grew?');
    expect(screen.getByRole('alert')).toHaveTextContent(/try again/i);
  });

  it('go once the case is archived, one that names no case too', async () => {
    await openIt();
    // Its toast is a plain sentence: nothing in it says which case it is of.
    answers[`POST ${CASE_PATH}/turns`] = () => wire(400, { detail: 'Too long.' });
    await ask('what grew?');
    expect(screen.getByRole('alert')).toHaveTextContent(/try again/i);
    archiveIt();
    await refuseContent();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stay beside an archived case when they are of another one', async () => {
    const other = { ...live, case_id: OTHER, title: 'Other', archive: ARCHIVE };
    answers[`GET /api/v1/cases/${OTHER}`] = () => wire(200, other);
    answers[`GET /api/v1/cases/${OTHER}/ui`] = answers[`GET /api/v1/cases/${OTHER}/messages`] = archivedRefusal;
    await openIt();
    let answer = () => {};
    hold('POST', '/turns', new Promise((resolve) => { answer = resolve; }));
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await ask('what grew?');
    act(() => useAppStore.getState().handleCaseSelect(OTHER));
    await settle();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    await act(async () => { answer(); });
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(/try again/i);
  });
});

describe('a refusal that lands after a sign-out', () => {
  it('of the messages: marks nothing', async () => {
    await openIt();
    let answer = () => {};
    hold('GET', '/messages', new Promise((resolve) => { answer = resolve; }));
    await reopen();
    archiveIt();
    await act(async () => { caches.authStateChanged(null); });
    await act(async () => { answer(); });
    await settle();
    expect(useAppStore.getState().archivedCaseIds).toEqual({});
  });

  it('while the row it would ask for again is being read: asks for nothing', async () => {
    let answer = () => {};
    rowHeld = new Promise((resolve) => { answer = resolve; });
    archiveIt();
    await openIt();
    expect(Object.keys(useAppStore.getState().archivedCaseIds)).toEqual([CASE]);
    await act(async () => { caches.authStateChanged(null); });
    await act(async () => { answer(); });
    await settle();
    expect(requests(CASE_PATH)).toHaveLength(1);
  });
});

describe('a refusal is the word that the case is archived', () => {
  const header = () => screen.queryByRole('button', { name: 'Expand details' });
  const DATELESS = 'This case was archived and is read-only.';

  it('its row cannot be read: the notice without a date, the way to the record, and two reads in all', async () => {
    archiveIt();
    answers[`GET ${CASE_PATH}`] = () => wire(404, { detail: 'no such route' }, { 'x-error-code': 'OTHER' });
    await openIt();
    await settle();

    expect(screen.getByText(DATELESS)).toBeInTheDocument();
    expect(composer()).toBeNull();
    expect(header()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/loading|welcome|error/i)).toBeNull();
    expect(requests(CASE_PATH)).toHaveLength(2);
    expect(contentReads()).toBe(2);
    expect(JSON.stringify(caches.data)).not.toContain('rchived');
    fireEvent.click(screen.getByRole('button', { name: 'Open the record' }));
    expect(caches.dashboard).toHaveBeenCalledWith(`/cases/${CASE}`);

    // Opened again: the row alone is asked. It reads live, and all comes back.
    row = { ...LIVE_ROW };
    answers = {};
    await reopen();
    expect(await screen.findByText('The log volume grew.')).toBeInTheDocument();
    expect(composer()).toBeInTheDocument();
    expect(header()).toBeInTheDocument();
    expect(requests(`${CASE_PATH}/ui`)).toHaveLength(2);
    expect(screen.queryByText(DATELESS)).toBeNull();
  });

  it('its row reads live: the header, the composer and the messages come back', async () => {
    const once = () => { let asked = 0; return () => (asked++ === 0 ? archivedRefusal() : null); };
    answers = { [`GET ${CASE_PATH}/ui`]: once(), [`GET ${CASE_PATH}/messages`]: once() };
    await openIt();
    await settle();

    expect(await screen.findByText('The log volume grew.')).toBeInTheDocument();
    expect(composer()).toBeInTheDocument();
    expect(screen.queryByText(DATELESS)).toBeNull();
    expect(header()).toBeInTheDocument();
    expect(requests(`${CASE_PATH}/ui`)).toHaveLength(2);
  });

  it('a row that reads live and content that is refused: asked twice, then the refusal stands', async () => {
    // Not a finished case: opening one of those reads its row twice of itself.
    row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
    answers = { [`GET ${CASE_PATH}/ui`]: archivedRefusal };
    const shown = watchShown();
    await openIt();
    for (let i = 0; i < 5; i++) await settle();
    expect(shown()).not.toMatch(/error loading case/i);
    expect(screen.getByText(DATELESS)).toBeInTheDocument();
    expect(composer()).toBeNull();
    expect(requests(`${CASE_PATH}/ui`)).toHaveLength(2);
    expect(requests(CASE_PATH)).toHaveLength(2);
  });

  it('only its messages say so, and its row cannot be read: read-only all the same', async () => {
    archiveIt();
    answers = { [`GET ${CASE_PATH}`]: serverDown, [`GET ${CASE_PATH}/ui`]: serverDown };
    await openIt();
    expect(await screen.findByText(DATELESS)).toBeInTheDocument();
    expect(composer()).toBeNull();
  });

  it('a refused question whose read-back fails: read-only all the same', async () => {
    await openIt();
    archiveIt();
    answers[`GET ${CASE_PATH}`] = () => wire(404, { detail: 'no such route' }, { 'x-error-code': 'OTHER' });
    await ask('is it the audit log?');
    expect(screen.getAllByText(DATELESS).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Open the record' })).toBeInTheDocument();
    expect(composer()).toBeNull();
  });

  it('after an undo, a question it refused stands after the messages, and can be sent again', async () => {
    await openIt();
    archiveIt();
    await ask('is it the audit log?');
    await reopen();
    row = { ...LIVE_ROW };
    await reopen();

    const reply = await screen.findByText('The log volume grew.');
    const refused = screen.getByText('is it the audit log?');
    expect(reply.compareDocumentPosition(refused) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByText(/It is the audit log/)).toBeInTheDocument();
  });
});

describe('a rename that fails', () => {
  it.each([
    ['the server\'s own text', () => wire(400, { detail: 'A title needs a letter.' }), 'A title needs a letter.'],
    ['that no permission was the reason', () => wire(403, { detail: 'Titles are locked.' }), 'Titles are locked.'],
    ['a server error\'s text', serverDown, 'The title service is down.'],
    ['a gateway\'s page, no text of the server: our own words', noJson(502), 'FaultMaven server encountered an error.'],
    ['the same for a 400', noJson(400), 'Please check your input.'],
    ['an empty body', () => wire(500, {}), 'FaultMaven server encountered an error.'],
    ['the fields a 422 names', () => wire(422, { detail: [{ loc: ['body', 'title'], msg: 'String too long' }] }), 'String too long'],
  ])('says why: %s', async (_what, answer, said) => {
    await openIt();
    answers[`PUT ${CASE_PATH}`] = answer;
    await rename('Audit log');
    const toast = await screen.findByRole('alert');
    expect(toast).toHaveTextContent('Failed to update title');
    expect(toast).toHaveTextContent(said);
    expect(toast).not.toHaveTextContent(/unknown error|HTTP \d/i);
    expect(screen.queryByText('Audit log')).toBeNull();
  });

  it('of a case another account drives now: the driver notice', async () => {
    await openIt();
    row = { ...LIVE_ROW, driver_id: 'someone-else' };
    answers[`PUT ${CASE_PATH}`] = () => wire(403, { detail: 'Only the driver may rename this case.' }, { 'x-error-code': 'CASE_NOT_DRIVER' });
    await rename('Audit log');
    const toast = await screen.findByRole('alert');
    expect(toast).toHaveTextContent('Failed to update title');
    expect(toast).toHaveTextContent("Only the case's driver can add to it.");
  });
});

describe('the host says that the case is archived', () => {
  const WORD = 'This case was archived and is read-only.';
  const OTHER = { ...LIVE_ROW, case_id: 'case-2', title: 'Slow API', state: 'investigating' };
  const say = vi.fn();
  /** The panel in a host that can change its word: `initialCase` stays, as the Dashboard's does. */
  async function inHost(first: { archived?: boolean; initialCase?: InitialCase; wrapper?: typeof React.StrictMode } = {}) {
    const initialCase = 'initialCase' in first ? first.initialCase : { kind: 'existing' as const, caseId: CASE };
    const panel = (archived: boolean | undefined, onOpenRecord = say, readOnly?: boolean) =>
      <CopilotPanel host={caches.host} initialCase={initialCase} archived={archived} readOnly={readOnly} onOpenRecord={onOpenRecord} onCaseChanged={onCaseChanged} />;
    const view = render(panel(first.archived), { wrapper: first.wrapper });
    await settle();
    await settle();
    return async (archived: boolean | undefined, onOpenRecord?: typeof say, readOnly?: boolean) => {
      view.rerender(panel(archived, onOpenRecord, readOnly));
      await settle();
      await settle();
    };
  }
  const type = (text: string) => fireEvent.change(screen.getByLabelText('Type your message'), { target: { value: text } });
  const shownArchived = () => {
    expect(composer()).toBeNull();
    expect(screen.queryByRole('button', { name: /send|retry|paste/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open the record' })).toBeInTheDocument();
  };
  beforeEach(() => {
    say.mockReset();
    answers['GET /api/v1/cases/case-2'] = () => wire(200, OTHER);
    answers['GET /api/v1/cases/case-2/messages'] = () => wire(200, { messages: [], total_count: 0 });
    answers['GET /api/v1/cases/case-2/ui'] = () => wire(200, { case_id: 'case-2', state: 'investigating', title: 'Slow API', current_turn: 0 });
  });

  it.each([
    ['says live', null],
    ['fails', serverDown],
  ])('the panel\'s own read %s: read-only all the same, until the host says otherwise; what was typed is there all along', async (_read, answer) => {
    const tell = await inHost();
    type('half a question');
    if (answer) answers[`GET ${CASE_PATH}`] = answer;
    const before = requests(CASE_PATH).length;
    await tell(true);
    shownArchived();
    expect(screen.getByRole('note')).toHaveTextContent(WORD);
    expect(notSent().getByLabelText('Message')).toHaveValue('half a question');
    expect(screen.getByText('The log volume grew.')).toBeInTheDocument();
    expect(requests(CASE_PATH)).toHaveLength(before + 1);
    await tell(true);
    expect(requests(CASE_PATH)).toHaveLength(before + 1);

    await refuseContent(); // Read live once more, or not at all.
    await act(async () => { await useAppStore.getState().readCaseBack(CASE); });
    shownArchived();

    const told = requests(CASE_PATH).length;
    await tell(false);
    expect(requests(CASE_PATH)).toHaveLength(told + 1);
    expect(screen.getByLabelText('Type your message')).toHaveValue('half a question');
    expect(screen.queryByText(WORD)).toBeNull();
  });

  it('the panel\'s own read says so too: its date, its kept messages go, a refused question stays', async () => {
    const tell = await inHost();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await ask('is it the audit log?');
    archiveIt();
    await tell(true);
    shownArchived();
    expect(screen.getByRole('note')).toHaveTextContent(NOTICE);
    await waitFor(() => expect(screen.queryByText('The log volume grew.')).toBeNull());
    expect(screen.getByText('is it the audit log?')).toBeInTheDocument();
    expect(caches.data[POINTER]).toBeUndefined();
  });

  it('from the start: one read of the row, and no composer on the way', async () => {
    row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
    const composers = vi.fn();
    const seen = new MutationObserver(() => { if (composer()) composers(); });
    seen.observe(document.body, { childList: true, subtree: true });
    await inHost({ archived: true });
    shownArchived();
    seen.disconnect();
    expect(composers).not.toHaveBeenCalled();
    expect(requests(CASE_PATH)).toHaveLength(1);
  });

  it('an undo: read-only until the panel has read the row itself, then whole', async () => {
    const tell = await inHost();
    archiveIt();
    await tell(true);
    const read = gate();
    rowHeld = read.held;
    row = { ...LIVE_ROW };
    await tell(false);
    shownArchived();
    await read.open();
    await settle();
    expect(composer()).toBeInTheDocument();
    expect(screen.getByText('The log volume grew.')).toBeInTheDocument();
  });

  it('a failed upload, and a row that reads live: its paste is listed, however old', async () => {
    row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
    const tell = await inHost();
    answers[`POST ${CASE_PATH}/turns`] = serverDown;
    await upload('ERROR disk full', 'read this');
    await tell(true);
    await act(async () => { await useAppStore.getState().readCaseBack(CASE); });
    pendingOpsManager.cleanup(-1);
    await reopen();
    expect(notSent().getByLabelText('Pasted text')).toHaveValue('ERROR disk full');
    shownArchived();
  });

  it('another case open in the panel is live, and coming back is not', async () => {
    const tell = await inHost();
    await tell(true);
    act(() => useAppStore.getState().handleCaseSelect('case-2'));
    await settle();
    expect(composer()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open the record' })).toBeNull();
    await reopen();
    shownArchived();
  });

  it.each([['a new chat', { kind: 'new' } as const], ['nothing', undefined]])('of a panel opened on %s: it names no case, and nothing changes', async (_what, initialCase) => {
    const tell = await inHost({ initialCase });
    await reopen();
    const before = requests(CASE_PATH).length;
    await tell(true);
    expect(composer()).toBeInTheDocument();
    expect(requests(CASE_PATH)).toHaveLength(before);
  });

  describe('focus', () => {
    const box = () => screen.getByLabelText('Type your message');
    const record = () => screen.getByRole('button', { name: 'Open the record' });
    const undo = (tell: Awaited<ReturnType<typeof inHost>>) => { row = { ...LIVE_ROW }; return tell(false); };
    /** A control of the page around the panel. */
    const outside = () => document.body.appendChild(document.createElement('button'));
    afterEach(() => document.querySelectorAll('body > button').forEach((button) => button.remove()));

    it.each([['', undefined], [' in StrictMode', React.StrictMode]])('in the message box as the host says it: on the notice; on "Open the record" as it is undone: in the message box%s', async (_how, wrapper) => {
      const tell = await inHost({ wrapper });
      box().focus();
      await tell(true);
      expect(screen.getByRole('note')).toHaveFocus();
      expect(screen.getByRole('note')).toHaveAttribute('tabindex', '-1');
      record().focus();
      await undo(tell);
      expect(box()).toHaveFocus();
    });

    it('on another control of the composer as the server refuses: on the notice', async () => {
      row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null }; // A closed case takes no file.
      await inHost();
      const attach = screen.getByRole('button', { name: 'Upload file' });
      attach.focus();
      act(() => useAppStore.getState().setConversations({}));
      expect(screen.queryByText('The log volume grew.')).toBeNull();
      expect(attach).toHaveFocus(); // Drawn again, and nothing gave way.
      archiveIt();
      await refuseContent();
      expect(screen.getByRole('note')).toHaveFocus();
    });

    /** What the panel finds as it reads the case again. */
    const found = async (now: Record<string, unknown>) => {
      row = { ...row, ...now };
      await act(async () => { await useAppStore.getState().readCaseBack(CASE); });
      await settle();
    };
    const note = () => screen.getByRole('note');

    it('in the message box as a delete of the case starts: on the notice, and back as it ends', async () => {
      await inHost();
      box().focus();
      await found({ deleting: true });
      expect(note()).toHaveTextContent('This case is being deleted');
      expect(note()).toHaveFocus();
      await found({ deleting: false });
      expect(box()).toHaveFocus();
    });

    it('in the message box as somebody else gets to drive the case: on the notice, and back with the case', async () => {
      const tell = await inHost();
      box().focus();
      await tell(false, say, true); // Each host passes what it reads of the driver so.
      expect(note()).toHaveTextContent(DRIVER_READ_ONLY_NOTICE);
      expect(note()).toHaveFocus();
      await tell(false, say, false);
      expect(box()).toHaveFocus();
    });

    it.each([
      ['"Open the record"', () => record()],
      ['the "Not sent" list', () => notSent().getByLabelText('Message')],
    ])('on %s, and the archive is undone for a reader who does not drive the case: on the notice that follows', async (_where, from) => {
      const tell = await inHost();
      type('half a thought');
      await tell(true);
      from().focus();
      row = { ...LIVE_ROW };
      await tell(false, say, true);
      expect(note()).toHaveTextContent(DRIVER_READ_ONLY_NOTICE);
      expect(note()).toHaveFocus();
    });

    it('on "Open the record" as a delete starts: on the notice that follows; what has focus and stays keeps it, untouched', async () => {
      const tell = await inHost();
      type('half a thought');
      await tell(true);
      record().focus();
      await found({ deleting: true });
      expect(note()).toHaveTextContent('This case is being deleted');
      expect(note()).toHaveFocus();

      const given = vi.spyOn(HTMLElement.prototype, 'focus');
      await found({ deleting: false });
      expect(record()).toBeInTheDocument();
      expect(note()).toHaveFocus();
      const listed = notSent().getByLabelText('Message');
      listed.focus();
      given.mockClear();
      await found({ deleting: true });
      expect(listed).toHaveFocus();
      expect(given).not.toHaveBeenCalled();
      given.mockRestore();
    });

    it.each([
      ['the notice itself', () => note()],
      ['the "Not sent" list', () => notSent().getByLabelText('Message')],
    ])('on %s as it is undone: in the message box, after what it holds; the page is not scrolled', async (_where, from) => {
      const given = vi.spyOn(HTMLElement.prototype, 'focus');
      const tell = await inHost();
      type('half a thought');
      box().focus();
      given.mockClear();
      await tell(true);
      expect(given.mock.calls).toEqual([[{ preventScroll: true }]]);
      from().focus();
      given.mockClear();
      await undo(tell);
      expect(box()).toHaveFocus();
      expect(box()).toMatchObject({ value: 'half a thought', selectionStart: 14, selectionEnd: 14 });
      expect(given.mock.calls).toEqual([[{ preventScroll: true }]]);
      given.mockRestore();
    });

    it.each([
      ['in the page around the panel: it stays', () => outside(), (at: HTMLElement) => at],
      ['on "Open the record": in the message box', () => record(), () => box()],
    ])('"Paste data" is open across the archive and its undo, focus %s', async (_what, from, to) => {
      row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null }; // A closed case takes no data.
      const tell = await inHost();
      fireEvent.click(screen.getByRole('button', { name: 'Paste data' }));
      const paste = () => screen.getByLabelText('Paste data content');
      expect(paste()).toHaveFocus();
      fireEvent.change(paste(), { target: { value: 'ERROR disk full' } });
      await tell(true);
      const at = from();
      at.focus();
      await tell(false);
      expect(paste()).toHaveValue('ERROR disk full');
      expect(to(at)).toHaveFocus();
    });

    it('on what is staged for a live case, as its turn lands and takes it away: not moved', async () => {
      row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
      await inHost();
      fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'disk.log', { type: 'text/plain' })] } });
      screen.getByRole('button', { name: 'Remove file' }).focus();
      await ask('read this');
      expect(screen.queryByRole('button', { name: 'Remove file' })).toBeNull();
      expect(document.body).toHaveFocus();
    });

    it('in the page around the panel, or nowhere: it stays, both ways', async () => {
      const tell = await inHost();
      for (const at of [outside(), document.body]) {
        (document.activeElement as HTMLElement).blur();
        at.focus();
        await tell(true);
        shownArchived();
        expect(at).toHaveFocus();
        await undo(tell);
        expect(composer()).toBeInTheDocument();
        expect(at).toHaveFocus();
      }
    });

    it('in the message box, and another case, known to be archived, is opened: not on its notice', async () => {
      await inHost({ initialCase: { kind: 'existing', caseId: 'case-2' } });
      box().focus();
      act(() => useAppStore.setState({ archivedCaseIds: { [CASE]: true } }));
      act(() => useAppStore.getState().handleCaseSelect(CASE));
      shownArchived();
      expect(screen.getByRole('note')).not.toHaveFocus();
    });

    it('in the sidebar, on the row of another case that turns out archived: it stays', async () => {
      await inHost({ initialCase: { kind: 'existing', caseId: 'case-2' } });
      const listed = screen.getByRole('button', { name: 'Menu for Disk pressure' });
      listed.focus();
      archiveIt();
      fireEvent.click(screen.getByText('Disk pressure'));
      expect(listed).toHaveFocus();
      await waitFor(shownArchived);
      expect(screen.getByRole('note')).not.toHaveFocus();
    });
  });

  it('"Open the record" calls the host\'s own way, the one it has now, and nothing else', async () => {
    const tell = await inHost({ archived: true });
    const later = vi.fn();
    await tell(true, later);
    fireEvent.click(screen.getByRole('button', { name: 'Open the record' }));
    expect(later.mock.calls).toEqual([[CASE]]);
    expect(say).not.toHaveBeenCalled();
    expect(caches.dashboard).not.toHaveBeenCalled();
    expect(onCaseChanged).not.toHaveBeenCalled();
  });
});

async function menu(item: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Menu for Disk pressure' }));
  await act(async () => { fireEvent.click(screen.getByText(item)); });
  await settle();
}
async function rename(title: string) {
  await menu('Rename');
  const box = screen.getByDisplayValue('Disk pressure');
  fireEvent.change(box, { target: { value: title } });
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
  await settle();
}

/** A promise and what resolves it. */
function gate() {
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open: async () => { await act(async () => { open(); }); await settle(); } };
}

describe('the answers of one opening that disagree', () => {
  const PATHS = { row: CASE_PATH, ui: `${CASE_PATH}/ui`, messages: `${CASE_PATH}/messages` };
  type Part = keyof typeof PATHS;
  const ORDERS: Part[][] = [
    ['row', 'ui', 'messages'], ['row', 'messages', 'ui'], ['ui', 'row', 'messages'],
    ['ui', 'messages', 'row'], ['messages', 'row', 'ui'], ['messages', 'ui', 'row'],
  ];
  const DATELESS = 'This case was archived and is read-only.';

  /** Opens the last case; its first three answers are `first`, and land in `order`. All later ones are the server's. */
  async function openInOrder(order: Part[], first: Record<Part, ReturnType<typeof wire>>) {
    const gates = { row: gate(), ui: gate(), messages: gate() };
    const wired = fetchWithTimeout.getMockImplementation()!;
    const asked = new Set<Part>();
    fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const part = (Object.keys(PATHS) as Part[]).find((key) => PATHS[key] === new URL(url).pathname);
      if (!part || asked.has(part) || (init.method ?? 'GET') !== 'GET') return wired(url, init);
      asked.add(part);
      await gates[part].held;
      return first[part];
    });
    await mount({ stored: true });
    expect([...asked].sort()).toEqual(['messages', 'row', 'ui']);
    for (const part of order) await gates[part].open();
    for (let i = 0; i < 3; i++) await settle();
  }
  const uiRead = () => wire(200, { case_id: CASE, state: row.state, title: 'Disk pressure', current_turn: 1 });
  const CASES = ORDERS.flatMap((order) => (['refused', 'read'] as const).flatMap((ui) =>
    (['closed', 'investigating'] as const).map((state) => [order.join(', '), ui, state, order] as const)));

  it.each(CASES)('an undo: %s (/ui %s, %s): the case is live, and whole', async (_order, ui, state, order) => {
    row = { ...LIVE_ROW, state };
    await openInOrder(order, { row: wire(200, row), ui: ui === 'read' ? uiRead() : archivedRefusal(), messages: archivedRefusal() });

    expect(screen.getByText('The log volume grew.')).toBeInTheDocument();
    expect(composer()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand details' })).toBeInTheDocument();
    expect(screen.queryByText(DATELESS)).toBeNull();
    expect(caches.data).toMatchObject(AT_CASE);
    expect(useAppStore.getState().archivedCaseIds).toEqual({});
  });

  it.each(CASES)('an archiving: %s (/ui %s, %s): its date, and the case is forgotten', async (_order, ui, state, order) => {
    row = { ...LIVE_ROW, state };
    const live = wire(200, row);
    const first = { row: live, ui: ui === 'read' ? uiRead() : archivedRefusal(), messages: archivedRefusal() };
    row = { ...row, archive: ARCHIVE };
    await openInOrder(order, first);

    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(composer()).toBeNull();
    expect(screen.queryByText('why is the disk full?')).toBeNull();
    expect(useAppStore.getState().conversations).toEqual({});
    expect(caches.data[POINTER]).toBeUndefined();
  });

  it.each([
    ['its messages', [PATHS.messages], 2],
    ['its messages and its header', [PATHS.messages, PATHS.ui], 3],
  ])('a row that always reads live, and %s always refused: the row is read a set number of times, then the refusal stands', async (_what, refused, rowReads) => {
    row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
    for (const path of refused) answers[`GET ${path}`] = archivedRefusal;
    let reads = 0; // without an end, the test would have none either
    answers[`GET ${CASE_PATH}`] = () => (++reads > 9 ? serverDown() : null);
    await mount({ stored: true });
    for (let i = 0; i < 8; i++) await settle();
    expect(screen.getByText(DATELESS)).toBeInTheDocument();
    expect(composer()).toBeNull();
    expect(requests(CASE_PATH)).toHaveLength(rowReads);
  });

  it.each([
    ['archived, then its messages refused', ['row', 'messages', 'ui'], { archive: ARCHIVE }, NOTICE],
    ['live, after its messages were refused', ['messages', 'row', 'ui'], {}, 'The log volume grew.'],
  ] as const)('a row that read %s: not read again for it', async (_what, order, said, shown) => {
    row = { ...LIVE_ROW, state: 'investigating', ...said };
    await openInOrder([...order], { row: wire(200, row), ui: uiRead(), messages: archivedRefusal() });
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(requests(CASE_PATH)).toHaveLength(1);
  });
});

describe('an undo while the first opening\'s messages are on their way', () => {
  const ALL = Array.from({ length: 8 }, (_, i) => ({
    message_id: `m${i + 1}`, role: i % 2 ? 'assistant' : 'user', content: `line ${i + 1}`,
    created_at: '2026-09-01T08:00:00Z', turn_number: Math.floor(i / 2) + 1,
  }));
  const lines = () => (document.body.textContent ?? '').match(/line \d/g);

  it.each([['lands', null], ['is refused', archivedRefusal]])('the old request %s: nothing of the case is lost, then or when it is opened again', async (_end, old) => {
    archiveIt();
    const first = gate();
    const wired = fetchWithTimeout.getMockImplementation()!;
    let asked = 0;
    fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname !== `${CASE_PATH}/messages`) return wired(url, init);
      if (asked++ === 0) {
        await first.held;
        if (old) return old();
      }
      return wire(200, { messages: ALL.slice(Number(searchParams.get('offset') ?? 0)), total_count: 8 });
    });
    Object.assign(caches.data, {
      ...AT_CASE,
      ...storedState('stub-user', { conversations: { [CASE]: ALL.slice(0, 6).map((m, position) => ({
        id: m.message_id, [m.role === 'user' ? 'question' : 'response']: m.content, timestamp: m.created_at, turn_number: m.turn_number, position })) } }),
    });
    await mount();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(asked).toBe(1);

    row = { ...LIVE_ROW };
    await reopen();
    expect(composer()).toBeInTheDocument();
    await first.open();
    await settle();
    for (let openings = 0; openings < 3; openings++) {
      expect(lines()).toEqual(ALL.map((m) => m.content));
      expect(composer()).toBeInTheDocument();
      expect(screen.queryByText(/This case was archived/)).toBeNull();
      expect(caches.data).toMatchObject(AT_CASE);
      await reopen();
    }
  });
});

it('the last-open pointer, written after the row said archived: removed all the same', async () => {
  archiveIt();
  const write = gate();
  const stored = caches.set.getMockImplementation() as (items: Record<string, unknown>) => Promise<void>;
  caches.set.mockImplementation(async (items: Record<string, unknown>) => {
    if (items[POINTER]) await write.held;
    return stored(items);
  });
  await openIt();
  expect(screen.getByText(NOTICE)).toBeInTheDocument();
  expect(caches.data[POINTER]).toBeUndefined();
  await write.open();
  expect(caches.set.mock.calls.some(([items]) => items[POINTER]?.caseId === CASE)).toBe(true);
  expect(caches.data[POINTER]).toBeUndefined();
});

describe('a rename refused after a sign-out', () => {
  it.each([
    ['archived', archivedRefusal],
    ['closed', () => wire(409, { detail: 'Case is closed' }, { 'x-error-code': 'CASE_TERMINAL' })],
  ])('because the case is %s: marks nothing and reads nothing', async (_why, refused) => {
    await openIt();
    answers[`PUT ${CASE_PATH}`] = refused;
    const answer = gate();
    hold('PUT', '', answer.held);
    await rename('Audit log');
    expect(requests(CASE_PATH, 'PUT')).toHaveLength(1);
    await act(async () => { caches.authStateChanged(null); });
    await settle();
    const before = requests(CASE_PATH).length;
    const list = useAppStore.getState().refreshSessions;

    await answer.open();
    expect(await screen.findByText('Failed to update title')).toBeInTheDocument();
    expect(requests(CASE_PATH)).toHaveLength(before);
    expect(useAppStore.getState().archivedCaseIds).toEqual({});
    expect(useAppStore.getState().refreshSessions).toBe(list);
  });
});

describe('a page that no longer continues what is held', () => {
  const OTHER = 'case-2';
  let transcripts: Record<string, typeof MESSAGES>;
  /** What the messages requests were asked from, and, while set, what their answers wait for. */
  let asked: string[];
  let pause: Promise<void> | null;
  /** The case `id` has `count` messages on the server, two to a turn. */
  const grow = (id: string, count: number) => {
    transcripts[id] = Array.from({ length: count }, (_, i) => ({
      message_id: `${id}-m${i + 1}`, role: i % 2 ? 'assistant' : 'user', content: `line ${i + 1} of ${id}.`,
      created_at: `2026-09-01T08:0${id.at(-1)}:00Z`, turn_number: Math.floor(i / 2) + 1,
    }));
  };
  const kept = (id: string) => transcripts[id].map((m, position) => ({
    id: m.message_id, [m.role === 'user' ? 'question' : 'response']: m.content, timestamp: m.created_at, turn_number: m.turn_number, position }));
  const store = (ids: string[]) => Object.assign(caches.data,
    storedState('stub-user', { conversations: Object.fromEntries(ids.map((id) => [id, kept(id)])) }));
  /** The numbers of the case's lines on the page, in order. */
  const shown = (id: string) => [...(document.body.textContent ?? '').matchAll(new RegExp(`line (\\d+) of ${id}\\.`, 'g'))].map((m) => Number(m[1]));
  const upTo = (last: number, first = 1) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const open = async (id: string) => {
    act(() => useAppStore.getState().handleCaseSelect(id));
    await settle();
  };
  const staysWhole = async () => {
    for (let openings = 0; openings < 3; openings++) {
      expect(shown(CASE)).toEqual(upTo(8));
      expect(composer()).toBeInTheDocument();
      await open(CASE);
    }
  };

  beforeEach(() => {
    transcripts = {};
    asked = [];
    pause = null;
    const wired = fetchWithTimeout.getMockImplementation()!;
    fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const { pathname, searchParams } = new URL(url);
      const [, id, part] = pathname.match(/^\/api\/v1\/cases\/([^/]+)(\/\w+)?$/) ?? [];
      if (!id || (init.method ?? 'GET') !== 'GET') return wired(url, init);
      if (part === '/messages') {
        const offset = Number(searchParams.get('offset') ?? 0);
        asked.push(`${id} from ${offset}`);
        await pause;
        if (id === CASE && row.archive) return archivedRefusal();
        const instead = answers[`GET ${pathname}`]?.();
        return instead ?? wire(200, { messages: transcripts[id].slice(offset), total_count: transcripts[id].length });
      }
      if (id === CASE) return wired(url, init);
      return part ? wire(200, { case_id: id, state: 'investigating', title: id, current_turn: 1 }) : wire(200, { ...LIVE_ROW, case_id: id, title: id });
    });
  });

  describe('because the case was archived, and the archiving undone', () => {
    let first: ReturnType<typeof gate>;
    const once = (answer: () => ReturnType<typeof wire>) => { let left = 1; return () => (left-- > 0 ? answer() : null); };
    /** The last case restored with six of its eight messages; the request for the others waits for `first`. */
    async function restored() {
      grow(CASE, 6);
      store([CASE]);
      Object.assign(caches.data, AT_CASE);
      grow(CASE, 8);
      grow(OTHER, 2);
      first = gate();
      pause = first.held;
      await mount();
    }
    const land = async () => { pause = null; await first.open(); };
    afterEach(() => first.open()); // a request left pending would be the next test's too

    it('opened while it showed as archived, and again once it was live', async () => {
      archiveIt();
      await restored();
      await open(CASE);
      row = { ...LIVE_ROW };
      await open(CASE);
      await land();
      expect(asked.slice(0, 2)).toEqual([`${CASE} from 5`, `${CASE} from 0`]);
      await staysWhole();
    });

    it('its header was refused, and a row that read archived lands after a newer one', async () => {
      const late = gate();
      rowHeld = late.held;
      answers[`GET ${CASE_PATH}/ui`] = once(archivedRefusal);
      await restored();
      rowHeld = null;
      await open(CASE);
      expect(composer()).toBeInTheDocument();
      answers[`GET ${CASE_PATH}`] = once(() => wire(200, { ...LIVE_ROW, archive: ARCHIVE }));
      await late.open();
      expect(useAppStore.getState().conversations[CASE]).toBeUndefined();
      await land();
      expect(useAppStore.getState().conversations[CASE]).toBeUndefined(); // not written under the notice
      await open(CASE); // the late row's notice goes with the next opening
      await staysWhole();
    });

    it('another case opened before the old request is refused', async () => {
      archiveIt();
      await restored();
      row = { ...LIVE_ROW };
      await open(CASE);
      await open(OTHER);
      answers[`GET ${CASE_PATH}/messages`] = once(archivedRefusal);
      await land();
      await open(CASE);
      await staysWhole();
    });

    it('archived, and left before its messages are refused: forgotten all the same', async () => {
      archiveIt();
      await restored();
      await open(OTHER);
      await land();
      expect(shown(OTHER)).toEqual([1, 2]);
      expect(useAppStore.getState().conversations[CASE]).toBeUndefined();
    });
  });

  describe('because its page is opened again while the stored copy is behind (the Dashboard mounts a panel for each page)', () => {
    /** The page of a case: its panel mounted, its messages landing after what is stored is read. */
    async function page(id: string) {
      const answer = gate();
      pause = answer.held;
      const view = await mount({ initialCase: { kind: 'existing', caseId: id } });
      await answer.open();
      return view;
    }
    const caps = (memoryManager as unknown as { config: { maxOldConversations: number; maxMessagesPerConversation: number } }).config;
    const usual = { ...caps };
    afterEach(() => { Object.assign(caps, usual); });
    beforeEach(() => { row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null }; });

    const more = () => { caps.maxOldConversations = 1; }; // and the open one
    it.each([
      ['more cases than are stored', more, 6, 1, [5, 0]],
      ['the same, and two messages have come in', more, 8, 1, [5, 0]],
      ['left before its first read was stored, which waits a second', () => debouncedPersist.cancel(), 8, 1, [5, 0]],
      ['longer than what is stored of one', () => { caps.maxMessagesPerConversation = 4; }, 8, 3, [5]],
      ['a stored copy that is not behind: one request, as ever', () => {}, 8, 1, [5]],
    ])('%s: all there at once, and at every later opening', async (_how, behind, now, from, offsets) => {
      for (const id of [CASE, OTHER, 'case-3']) grow(id, 6);
      if (behind === more) store([CASE, OTHER]);
      const view = await page(behind === more ? 'case-3' : CASE);
      behind();
      await act(async () => { await debouncedPersist.flush(); });
      view.unmount();
      grow(CASE, now);
      await page(CASE);
      expect(shown(CASE)).toEqual(upTo(now, from));
      expect(asked.slice(1)).toEqual(offsets.map((offset) => `${CASE} from ${offset}`));
      for (let openings = 0; openings < 2; openings++) {
        await open(CASE);
        expect(shown(CASE)).toEqual(upTo(now, from));
      }
    });
  });
});

describe('a case being archived (503)', () => {
  it('a question: not sent again by itself; Retry sends the same key', async () => {
    await openIt();
    refusal = inProgress();
    await ask('is it the audit log?');

    expect(screen.getAllByText(BEING_ARCHIVED).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Nothing was saved; try again shortly/)).toBeNull();
    expect(composer()).toBeInTheDocument();
    expect(requests(`${CASE_PATH}/turns`, 'POST')).toHaveLength(1);

    refusal = null;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByText('It is the audit log.')).toBeInTheDocument();
    const keys = requests(`${CASE_PATH}/turns`, 'POST').map(([, init]) => new Headers(init?.headers).get('Idempotency-Key'));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('an upload: says so, names the paste, and Retry sends it again', async () => {
    row = { ...LIVE_ROW, state: 'investigating', closure_reason: null, closed_at: null };
    await openIt();
    refusal = inProgress();
    fireEvent.click(screen.getByRole('button', { name: 'Paste data' }));
    fireEvent.change(screen.getByRole('textbox', { name: /paste/i }), { target: { value: 'ERROR disk full' } });
    await ask('read this');
    const said = screen.getAllByText(/Your message and the pasted text were not added to the case\. Retry sends them again\./);
    expect(said).toHaveLength(2); // under the message, and in the banner with the Retry
    expect(screen.getAllByText(BEING_ARCHIVED).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(requests(`${CASE_PATH}/turns`, 'POST')).toHaveLength(1);
  });

  it.each([
    ['a rename', () => rename('Audit log')],
    ['a generated title', () => menu('Generate title')],
  ])('%s: says so without a word of a message, and keeps the title', async (_write, write) => {
    await openIt();
    refusal = inProgress();
    await write();
    expect(await screen.findByText('This case is being archived. Try again in a minute.')).toBeInTheDocument();
    expect(screen.queryByText('Audit log')).toBeNull();
    expect(composer()).toBeInTheDocument();
  });
});

describe('a finished case that will be archived', () => {
  const AFTER = 'After that you can read it, but you cannot ask more questions about it.';
  const AHEAD = `This case will be archived on January 9, 2099. ${AFTER}`;
  const ahead = new Date(2099, 0, 9, 1).toISOString();

  it('says when, and tells its driver alone what a question does; a turn moves the date', async () => {
    row = { ...LIVE_ROW, archives_at: ahead };
    await openIt();
    expect(screen.getByText(`${AHEAD} A question asked before then keeps it open for another 90 days.`)).toBeInTheDocument();

    fetchWithTimeout.mockClear();
    await ask('is it the audit log?');
    expect(await screen.findByText(/It is the audit log/)).toBeInTheDocument();
    expect(requests(CASE_PATH)).toHaveLength(1);
    expect(screen.queryByText(/January 9, 2099/)).toBeNull();
    expect(screen.getByText(/archived on March 30, 2027|will be archived soon/)).toBeInTheDocument();
  });

  it('for another reader: when, and nothing of asking', async () => {
    row = { ...LIVE_ROW, state: 'resolved', archives_at: ahead, driver_id: 'someone-else' };
    await mount({ initialCase: { kind: 'existing', caseId: CASE }, readOnly: true });
    expect(screen.getByText(AHEAD)).toBeInTheDocument();
  });

  it('past its date: soon', async () => {
    row = { ...LIVE_ROW, archives_at: '2020-01-01T00:00:00Z' };
    await openIt();
    expect(screen.getByText(`This case will be archived soon. ${AFTER}`)).toBeInTheDocument();
  });

  it('a server that sends neither field: a closed case as before, read once', async () => {
    const { archive: _a, archives_at: _b, ...older } = LIVE_ROW;
    row = older;
    await openIt();
    expect(composer()).toBeInTheDocument();
    expect(screen.getByText(/Ask questions about this case/)).toBeInTheDocument();
    expect(screen.queryByText(/archived/)).toBeNull();
    fetchWithTimeout.mockClear();
    await ask('is it the audit log?');
    expect(requests(CASE_PATH)).toHaveLength(0);
  });
});
