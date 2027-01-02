/**
 * What a new chat was given stays in its message box when the case cannot be
 * made, and the page says so only while it is there (faultmaven#3717). The real
 * panel and API client, down to `fetchWithTimeout`: the box alone cannot show
 * that the panel takes it down.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { CONVERSATION_CACHE_VERSION, debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { createStubHost } from '../support/host';
import { installWebLocks, sharedStore } from '../support/shared-store';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const row = (id: string, title: string) => ({ case_id: id, title, state: 'inquiry', user_id: 'alice', driver_id: 'alice',
  enterprise_id: 'e1', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
const TURN = { agent_response: 'What changed?', turn_number: 1, milestones_completed: [], case_state: 'inquiry',
  progress_made: true, attachments_processed: [], suggested_actions: [] };
const wire = (status: number, body: unknown) => ({ ok: status < 300, status, statusText: '', headers: new Headers(), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });

/** What `METHOD path` answers from now on; 0 is no answer at all. */
let answers: Record<string, [number, unknown]>;
/** The request held back until `release`. */
let held: string;
let release: () => Promise<void>;
/** Waits of a second and more, run by `patiently`. */
let waiting: Array<() => void>;
let removeWebLocks: () => void;

const sent = (path: string) => fetchWithTimeout.mock.calls
  .filter(([url, init]) => init?.method === 'POST' && new URL(url as string).pathname === path).map(([, init]) => init);
const box = () => screen.getByLabelText<HTMLTextAreaElement>('Type your message');
const send = async () => { fireEvent.click(screen.getByLabelText('Send message')); await settle(); };
const patiently = async () => { while (waiting.length) { await act(async () => { waiting.splice(0).forEach((run) => run()); }); await settle(); } };

/** Opens the panel on a new chat. */
const newChat = async () => {
  const stub = createStubHost();
  const { store } = sharedStore('chrome.storage', { hasCompletedFirstRun: true, faultmaven_data_owner_id: 'alice',
    conversationCacheVersion: CONVERSATION_CACHE_VERSION, faultmaven_owned_keys: ['conversationCacheVersion'] });
  setHostStore(store);
  render(<CopilotPanel host={{ ...stub.host, store, session: { ...stub.host.session, user: { id: 'alice', username: 'alice', roles: ['user'] } } }} />);
  await settle();
  act(() => useAppStore.getState().startNewChat());
};

beforeEach(async () => {
  vi.clearAllMocks();
  forgetClaim();
  clearSessionEnding();
  bumpEpoch();
  Element.prototype.scrollIntoView = vi.fn();
  removeWebLocks = installWebLocks();
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  waiting = [];
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
    if (ms < 900 || ms > 2500) return real(run, ms);
    waiting.push(run);
    return 0;
  }) as never);
  held = '';
  answers = {
    'POST /api/v1/sessions': [200, { session_id: 's1', user_id: 'alice', client_id: 'c', status: 'active' }],
    'GET /api/v1/cases': [200, { cases: [row('case-a', 'Another case')] }],
    'GET /api/v1/cases/case-a': [200, row('case-a', 'Another case')],
    'GET /api/v1/cases/case-a/messages': [200, { messages: [], total_count: 0 }],
    'GET /api/v1/cases/case-new': [200, row('case-new', 'Case-261201-1')],
    'POST /api/v1/cases/case-new/turns': [200, TURN],
  };
  fetchWithTimeout.mockImplementation(async (url: string, init: { method?: string } = {}) => {
    const request = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
    if (request === held) {
      held = '';
      await new Promise<void>((resolve) => { release = async () => { await act(async () => resolve()); await settle(); }; });
    }
    const [status, body] = answers[request] ?? [404, { detail: 'not here' }];
    if (!status) throw new TypeError('Failed to fetch');
    return wire(status, body);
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
  vi.mocked(globalThis.setTimeout).mockRestore();
  vi.unstubAllGlobals();
});

const QUESTION = 'Why is the disk full?';
const LOG = 'ENOSPC: no space left on device';
const file = new File([LOG], 'disk.log', { type: 'text/plain' });
/** Each: put it in the box, see it there, and the turn's field that carries it. */
const inputs = {
  text: {
    put: () => fireEvent.change(box(), { target: { value: QUESTION } }),
    there: () => box().value === QUESTION,
    carried: (form: FormData) => form.get('query') === QUESTION,
  },
  file: {
    put: () => fireEvent.change(screen.getByLabelText('File input'), { target: { files: [file] } }),
    there: () => screen.queryByLabelText('Remove file') !== null && screen.queryByText('disk.log') !== null,
    carried: (form: FormData) => (form.get('files') as File | null)?.name === 'disk.log',
  },
  paste: {
    put: () => {
      fireEvent.click(screen.getByLabelText('Paste data'));
      fireEvent.change(screen.getByLabelText('Paste data content'), { target: { value: LOG } });
    },
    there: () => screen.queryByLabelText('Remove pasted data') !== null && screen.queryByText(LOG) !== null,
    carried: (form: FormData) => form.get('pasted_content') === LOG,
  },
};
const kinds = Object.keys(inputs) as Array<keyof typeof inputs>;
const KEPT = /still in the message box/;

describe('a new chat whose case cannot be made', () => {
  it.each(kinds.flatMap((kind) => [[kind, 'a refusal', 400, 1], [kind, 'no answer, three times', 0, 3]] as const))(
    'keeps its %s after %s, and sends it once when asked again', async (kind, _what, status, tries) => {
      const { put, there, carried } = inputs[kind];
      await newChat();
      const before = box();
      put();
      const shown: string[] = [];
      const watch = new MutationObserver((changes) => changes.forEach((c) => c.addedNodes.forEach((n) => shown.push(n.textContent ?? ''))));
      watch.observe(document.body, { childList: true, subtree: true });
      answers['POST /api/v1/cases'] = [status, { detail: 'No' }];
      await send();
      await patiently();

      expect(sent('/api/v1/cases')).toHaveLength(tries);
      expect(screen.getByRole('alert')).toHaveTextContent(KEPT);
      expect(there()).toBe(true);
      expect(box()).toBe(before);
      watch.disconnect();
      expect(shown.join()).toMatch(KEPT); // The watch sees what is shown.
      expect(shown.join()).not.toContain('Start a new case');

      answers['POST /api/v1/cases'] = [201, row('case-new', 'Case-261201-1')];
      await send();
      await patiently();
      expect(sent('/api/v1/cases')).toHaveLength(tries + 1);
      const turns = sent('/api/v1/cases/case-new/turns');
      expect(turns).toHaveLength(1);
      expect(carried(turns[0].body)).toBe(true);
      expect(useAppStore.getState().activeCaseId).toBe('case-new');
      expect(there()).toBe(false);
    });

  /** Sends, opens another case while `request` is out, and lets it fail. */
  const leaves = async (kind: keyof typeof inputs, request: string) => {
    inputs[kind].put();
    answers[request] = [400, { detail: 'No' }];
    held = request;
    await send();
    fireEvent.click(screen.getByText('Another case'));
    await settle();
    await release();
    expect(useAppStore.getState().activeCaseId).toBe('case-a');
    expect(screen.getByRole('alert')).toHaveTextContent(/not sent\./);
    expect(inputs[kind].there()).toBe(false);
    expect(screen.getByRole('alert')).not.toHaveTextContent(KEPT);
  };

  it.each(kinds)('does not say that its %s is in the message box of a case opened meanwhile', async (kind) => {
    await newChat();
    await leaves(kind, 'POST /api/v1/cases');
  });

  it('nor when it was the session that could not be made', async () => {
    answers['POST /api/v1/sessions'] = [400, { detail: 'No' }];
    await newChat();
    await leaves('file', 'POST /api/v1/sessions');
    expect(sent('/api/v1/cases')).toEqual([]);
  });
});
