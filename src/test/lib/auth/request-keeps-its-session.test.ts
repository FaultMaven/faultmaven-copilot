/**
 * A request takes its session before its first await and is never sent under
 * another (faultmaven#3681).
 *
 * The client's epoch was a default argument, so it was taken after whatever the
 * caller awaited in its own argument list: the API address, for the case list the
 * cache read before it, and for a conversation every page before this one. A
 * request begun for one account then went out with the next one's bearer.
 *
 * Every exported request function, through the real client, transport seam and
 * mint; only `fetch` is stubbed. `switchAccount` is what a sign-out and a sign-in
 * amount to here: the epoch moves and the transport is the next account's.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    runtime: { sendMessage: vi.fn(async () => {}), onMessage: { addListener: vi.fn() } },
  },
}));

import * as cases from '@faultmaven/copilot-ui/lib/api/services/case-service';
import { caseApi } from '@faultmaven/copilot-ui/lib/api/case-service';
import { filesApi } from '@faultmaven/copilot-ui/lib/api/files-service';
import { getKnowledgeDocument } from '@faultmaven/copilot-ui/lib/api/services/knowledge-service';
import { getCurrentUser } from '@faultmaven/copilot-ui/lib/api/services/user-service';
import { createSession, heartbeatSession } from '@faultmaven/copilot-ui/lib/api/services/session-service';
import { authenticatedFetch, authenticatedFetchWithRetry } from '@faultmaven/copilot-ui/lib/api/client';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostEndpoints } from '@faultmaven/copilot-ui/lib/host-endpoints';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { bumpEpoch, getEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { SessionSwitchedError } from '@faultmaven/copilot-ui/lib/errors/types';
import { getCurrentUser as extensionGetCurrentUser } from '../../../extension/auth/auth-service';
import { createStubHost } from '../../support/host';

const API = 'https://api.example.test';

/** One body every one of these functions accepts. */
const BODY = {
  case_id: 'c1', title: 'T', state: 'inquiry', enterprise_id: 'e1', user_id: 'user-a',
  created_at: 'now', updated_at: 'now', cases: [], messages: [], files: [],
  agent_response: 'an answer', turn_number: 1, session_id: 's1', status: 'active',
};
const answer = (status = 200, body: unknown = BODY, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
/** What went out with a credential: the address and whose. */
const sent = () =>
  fetchMock.mock.calls
    .map(([url, init]) => [String(url), new Headers(init?.headers).get('Authorization')] as const)
    .filter(([, bearer]) => bearer !== null);

let base: string;
/** Runs as the API address is read, before it is answered. */
let onAddressRead: () => void;
const apiAddress = async () => { onAddressRead(); return base; };
const installTransport = (user: 'a' | 'b') =>
  setApiTransport({
    baseUrl: apiAddress,
    accessToken: async () => `token-${user}`,
    sessionId: async () => null,
    clearSession: async () => {},
    onUnauthorized: () => 'ended' as const,
  });
const switchAccount = () => { bumpEpoch(); installTransport('b'); };
/** `switchAccount`, once. */
const once = () => { let done = false; return () => { if (!done) { done = true; switchAccount(); } }; };

let stub: ReturnType<typeof createStubHost>;

beforeEach(() => {
  base = API;
  onAddressRead = () => {};
  stub = createStubHost({ faultmaven_client_id: 'client-1' });
  setHostStore(stub.store);
  setHostEndpoints({ apiUrl: apiAddress, dashboardUrl: async () => 'https://app.example.test', subscribe: () => () => {} });
  installTransport('a');
  fetchMock.mockReset().mockImplementation(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
});

const REQUESTS: Array<[name: string, send: () => Promise<unknown>, path: string]> = [
  ['getCase', () => cases.getCase('c1'), '/api/v1/cases/c1'],
  ['getUserCases', () => cases.getUserCases(), '/api/v1/cases'],
  ['getUserCases, the sidebar\'s', () => cases.getUserCases(cases.SIDEBAR_CASE_LIST_QUERY), '/api/v1/cases?access=write&limit=100&offset=0'],
  ['createCase', () => cases.createCase({ title: 'T' } as never), '/api/v1/cases'],
  ['deleteCase', () => cases.deleteCase('c1'), '/api/v1/cases/c1'],
  ['updateCaseTitle', () => cases.updateCaseTitle('c1', 'T'), '/api/v1/cases/c1'],
  ['generateCaseTitle', () => cases.generateCaseTitle('c1'), '/api/v1/cases/c1/title'],
  ['getCaseConversation', () => cases.getCaseConversation('c1', { offset: 5 }), '/api/v1/cases/c1/messages?limit=100&offset=5'],
  ['submitTurn', () => cases.submitTurn('c1', { query: 'why?' }), '/api/v1/cases/c1/turns'],
  ['getCaseUI', () => caseApi.getCaseUI('c1'), '/api/v1/cases/c1/ui'],
  ['getUploadedFiles', () => filesApi.getUploadedFiles('c1'), '/api/v1/cases/c1/uploaded-files'],
  ['getUploadedFileDetails', () => filesApi.getUploadedFileDetails('c1', 'f1'), '/api/v1/cases/c1/uploaded-files/f1'],
  ['getKnowledgeDocument', () => getKnowledgeDocument('d1'), '/api/v1/knowledge/documents/d1'],
  ['getCurrentUser', () => getCurrentUser(), '/api/v1/auth/me'],
  ["the extension's getCurrentUser", () => extensionGetCurrentUser(), '/api/v1/auth/me'],
  ['heartbeatSession', () => heartbeatSession('s1'), '/api/v1/sessions/s1/heartbeat'],
  ['createSession', () => createSession('user-a'), '/api/v1/sessions'],
];

describe.each(REQUESTS)('%s', (_name, send, path) => {
  it('goes out as the account it was begun for, also under an address with a path prefix', async () => {
    await send();
    expect(sent()).toEqual([[`${API}${path}`, 'Bearer token-a']]);

    fetchMock.mockClear();
    delete stub.data.faultmaven_case_cache;
    base = `${API}/fm`;
    await send();
    expect(sent()).toEqual([[`${API}/fm${path}`, 'Bearer token-a']]);
  });

  it('is not sent when the account changes while the API address is read', async () => {
    onAddressRead = once();

    await expect(send()).rejects.toBeInstanceOf(SessionSwitchedError);
    expect(getEpoch()).toBeGreaterThan(0);
    expect(sent()).toEqual([]);
  });
});

it('the case list is not sent when the account changes while the cache is read', async () => {
  const change = once();
  setHostStore({
    ...stub.store,
    get: async (keys) => {
      const held = await stub.store.get(keys);
      if (keys.includes('faultmaven_case_cache')) change();
      return held;
    },
  });

  await expect(cases.getUserCases(cases.SIDEBAR_CASE_LIST_QUERY)).rejects.toBeInstanceOf(SessionSwitchedError);
  expect(sent()).toEqual([]);
});

it('a conversation reads no further page when the account changes between two', async () => {
  fetchMock.mockImplementationOnce(async () => {
    switchAccount();
    return answer(200, { messages: [{ message_id: 'm1' }], has_more: true });
  });

  await expect(cases.getCaseConversation('c1')).rejects.toBeInstanceOf(SessionSwitchedError);
  expect(sent()).toEqual([[`${API}/api/v1/cases/c1/messages?limit=100`, 'Bearer token-a']]);
});

describe("a turn's poll", () => {
  const TURN = '/api/v1/cases/c1/turns';
  const accepted = (location: string) => answer(202, {}, { Location: location });

  // Resolved against the address as a URL is: a path replaces the prefix.
  it.each([
    ['a path', API, '/api/v1/jobs/j1', `${API}/api/v1/jobs/j1`],
    ['a path, the address having a prefix', `${API}/fm`, '/api/v1/jobs/j1', `${API}/api/v1/jobs/j1`],
    ['an absolute address', `${API}/fm`, `${API}/fm/api/v1/jobs/j1`, `${API}/fm/api/v1/jobs/j1`],
  ])('goes where the Location says: %s', async (_label, address, location, job) => {
    base = address;
    fetchMock.mockImplementation(async (url) => (url.endsWith('/turns') ? accepted(location) : answer()));

    await expect(cases.submitTurn('c1', { query: 'why?' })).resolves.toMatchObject({ agent_response: 'an answer' });
    expect(sent()).toEqual([[`${address}${TURN}`, 'Bearer token-a'], [job, 'Bearer token-a']]);
  });

  it('is not sent when the account changes once the turn was accepted', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (!url.endsWith('/turns')) return answer();
      onAddressRead = once();
      return accepted('/api/v1/jobs/j1');
    });

    await expect(cases.submitTurn('c1', { query: 'why?' })).rejects.toBeInstanceOf(SessionSwitchedError);
    expect(sent()).toEqual([[`${API}${TURN}`, 'Bearer token-a']]);
  });
});

it('the types take an absolute address only with the epoch it was read under', () => {
  const calls = () => [
    // @ts-expect-error - no epoch
    authenticatedFetch(`${API}/api/v1/cases`),
    // @ts-expect-error - no epoch
    authenticatedFetchWithRetry(`${API}/api/v1/cases`, { method: 'GET' }),
    authenticatedFetchWithRetry(`${API}/api/v1/cases`, undefined, undefined, getEpoch()),
    authenticatedFetchWithRetry('/api/v1/cases'),
  ];
  expect(calls).toBeTypeOf('function'); // `pnpm compile` is the check.
});
