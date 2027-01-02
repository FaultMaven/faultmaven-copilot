/**
 * A case whose older messages arrive after a question of the user's own was answered (faultmaven#3689). The whole
 * panel over the real store and case service; only the wire (`fetchWithTimeout`) and the host are stubs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { useAppStore, debouncedPersist } from '@faultmaven/copilot-ui/lib/state/store';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { queryClient } from '@faultmaven/copilot-ui/lib/api/query-client';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { pendingOpsManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { openCase, stateIn, storedState } from '../../support/stored-state';
import { createStubHost } from '../../support/host';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args) }));

const CASE = 'case-1';
const PATH = `/api/v1/cases/${CASE}`;
const ROW = {
  case_id: CASE, title: 'Disk pressure', state: 'investigating', created_at: '2026-08-31T09:00:00Z', updated_at: '2026-09-01T09:00:00Z',
  user_id: 'stub-user', driver_id: 'stub-user', enterprise_id: 'e1', archive: null, archives_at: null,
};
const wire = (status: number, body: unknown) => ({ ok: status < 300, status, statusText: '', headers: new Headers(), json: async () => body });
const settle = async () => { for (let i = 0; i < 2; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

interface Message { message_id: string; role: string; content: string; created_at: string; turn_number: number }
/** The server's conversation, and what its messages were asked from. */
let transcript: Message[];
let asked: number[];
/** While set, an answer with the messages waits for it; it holds what the server had when it was asked. */
let held: Promise<void> | null;
let host: ReturnType<typeof createStubHost>;

const say = (content: string) => transcript.push({
  message_id: `m${transcript.length + 1}`, role: transcript.length % 2 ? 'assistant' : 'user', content,
  created_at: '2026-09-01T08:00:00Z', turn_number: Math.floor(transcript.length / 2) + 1 });
const grow = (count: number) => { while (transcript.length < count) say(`line ${transcript.length + 1}.`); };
/** These of them, as the store keeps them. */
const stored = (rows: Message[]) => Object.assign(host.data, storedState('stub-user', {
  conversations: { [CASE]: rows.map((m) => ({ id: m.message_id, [m.role === 'user' ? 'question' : 'response']: m.content,
    timestamp: m.created_at, turn_number: m.turn_number, position: transcript.indexOf(m) })) },
}));
/** The numbers of the lines on the page, in order. */
const lines = () => [...(document.body.textContent ?? '').matchAll(/line (\d+)\./g)].map((m) => Number(m[1]));
const upTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

function hold() {
  let open = () => {};
  held = new Promise((resolve) => { open = resolve; });
  return async () => { held = null; await act(async () => { open(); }); await settle(); };
}
async function mount(lastCase = false) {
  if (lastCase) Object.assign(host.data, openCase('stub-user', CASE));
  const view = render(<CopilotPanel host={host.host} initialCase={lastCase ? undefined : { kind: 'existing', caseId: CASE }} />);
  await settle();
  return view;
}
const reopen = async () => { act(() => useAppStore.getState().handleCaseSelect(CASE)); await settle(); };
async function ask(text: string) {
  fireEvent.change(screen.getByLabelText('Type your message'), { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send message' })); });
  await settle();
}
/** All `count` lines are there, once and in order, now and at each of the next openings. */
async function whole(count: number) {
  for (let openings = 0; openings < 3; openings++) {
    expect(lines()).toEqual(upTo(count));
    await reopen();
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  bumpEpoch(); // A page just loaded, which has read nothing yet.
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  Element.prototype.scrollIntoView = vi.fn();
  transcript = [];
  asked = [];
  held = null;
  host = createStubHost({ faultmaven_data_owner_id: 'stub-user' });
  setHostStore(host.store);
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 'test-token', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/v1/sessions') return wire(200, { session_id: 's1', user_id: 'stub-user', client_id: 'k1', status: 'active' });
    if (pathname === '/api/v1/cases') return wire(200, { cases: [ROW] });
    if (pathname === PATH) return wire(200, ROW);
    if (pathname === `${PATH}/ui`) return wire(200, { case_id: CASE, state: 'investigating', title: 'Disk pressure', current_turn: 1 });
    if (pathname === `${PATH}/messages`) {
      const offset = Number(searchParams.get('offset') ?? 0);
      asked.push(offset);
      const answer = wire(200, { messages: transcript.slice(offset), total_count: transcript.length });
      await held;
      return answer;
    }
    if (pathname === `${PATH}/turns` && init.method === 'POST') {
      say(`line ${transcript.length + 1}.`);
      say(`line ${transcript.length + 1}.`);
      return wire(200, { agent_response: transcript.at(-1)!.content, turn_number: transcript.length / 2, case_state: 'investigating',
        suggested_actions: [{ type: 'DECIDE', label: 'Grow the volume', payload: 'Grow it.' }] });
    }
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
afterEach(() => { debouncedPersist.cancel(); vi.unstubAllGlobals(); });

describe('a question answered before the case\'s messages have arrived', () => {
  it.each([['', async () => {}], [', the case opened a second time meanwhile', reopen]])('nothing stored%s: every message is there', async (_when, meanwhile) => {
    grow(8);
    const land = hold();
    await mount();
    await ask('line 9.');
    expect(lines()).toEqual([9, 10]);
    await meanwhile();
    await land();
    await whole(10);
    expect(asked).toEqual([0, 7, 9, 9]); // the own turn is read back once
    expect(screen.getByText('Grow the volume')).toBeInTheDocument(); // and keeps its suggestion
  });

  it.each([6, 2])('the first %i of eight stored, and a request that was asked from the eighth: none is missing', async (kept) => {
    grow(kept);
    const first = await mount();
    await act(async () => { await debouncedPersist.flush(); });
    grow(8);
    await reopen();
    expect(lines()).toEqual(upTo(8));
    debouncedPersist.cancel(); // left before the last two were stored
    first.unmount();

    const land = hold();
    await mount();
    await ask('line 9.');
    await land();
    await whole(10);
  });

  it('the first six stored: one request at each opening, from the last message held', async () => {
    grow(6);
    stored(transcript);
    useAppStore.setState({ conversations: stateIn(host.data).conversations as never });
    grow(8);
    await mount();
    await whole(8);
    expect(asked).toEqual([5, 7, 7, 7]);
  });
});

it('a conversation cut for length, and opened by the host before its stored copy is read: its start does not come back', async () => {
  grow(10);
  stored(transcript.slice(4));
  grow(12);
  const land = hold();
  await mount();
  expect(lines()).toEqual([5, 6, 7, 8, 9, 10]);
  await land();
  for (let openings = 0; openings < 3; openings++) {
    expect(lines()).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    await reopen();
  }
  expect(asked).toEqual([0, 11, 11, 11]);
});

describe('a conversation that the version before this stored without its start', () => {
  /** As that version stored lines 9 and 10 of its own turn. */
  const own = { timestamp: '2026-09-01T08:01:00Z', turn_number: 5, investigation_turn: null, error: false, optimistic: false, loading: false, failed: false };
  const question = { ...own, id: 'm9', originalId: 'm9', question: 'line 9.', response: '', attachments: [{ filename: 'disk.log' }] };
  const answer = { ...own, id: 'm10', originalId: 'm10', question: '', response: 'line 10.', suggestedActions: [{ type: 'DECIDE', label: 'Grow the volume', payload: 'Grow it.' }] };
  const keep = (...rows: object[]) => Object.assign(host.data, storedState('stub-user', { conversationCacheVersion: 5, conversations: { [CASE]: rows } }));

  it.each([
    ['opened as the last case', true, [question, answer]],
    ['opened by the host', false, [question, answer]],
    ['its turn not read back yet', true, [{ ...question, id: 'opt_msg_1' }, { ...answer, id: 'opt_msg_2' }]],
  ])('%s: it has every message again, and keeps its suggestion and its file', async (_how, last, rows) => {
    grow(10);
    keep(...rows);
    const land = hold();
    await mount(last);
    expect(lines()).toEqual([9, 10]);
    await land();
    await whole(10);
    expect(screen.getByText('Grow the volume')).toBeInTheDocument();
    expect(screen.getByText(/disk\.log/)).toBeInTheDocument();
    expect(asked).toEqual([0, 9, 9, 9]);
  });
});
