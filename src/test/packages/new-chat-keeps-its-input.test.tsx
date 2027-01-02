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
import { debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { createStubHost } from '../support/host';
import { installWebLocks, sharedStore } from '../support/shared-store';
import { openCase } from '../support/stored-state';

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
/** The same, outside `act`. */
let lets: () => void;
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
  const tab = sharedStore('chrome.storage', { hasCompletedFirstRun: true, faultmaven_data_owner_id: 'alice' });
  const { store } = tab;
  setHostStore(store);
  render(<CopilotPanel host={{ ...stub.host, store, session: { ...stub.host.session, user: { id: 'alice', username: 'alice', roles: ['user'] } } }} />);
  await settle();
  act(() => useAppStore.getState().startNewChat());
  return tab;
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
      await new Promise<void>((resolve) => { lets = resolve; release = async () => { await act(async () => resolve()); await settle(); }; });
    }
    const [status, body] = answers[request] ?? [404, { detail: 'not here' }];
    if (!status) throw new TypeError('Failed to fetch');
    return wire(status, body);
  });
  await caseCacheManager.invalidateCache();
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, currentUser: null, activeCaseId: null, activeCase: null,
    hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set(), sessionId: null, writeDeniedCaseIds: {},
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

  const press = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
  const opensAnotherCase = async () => { fireEvent.click(screen.getByText('Another case')); await settle(); };
  /** Sends, does `meanwhile` while `request` is out, and lets it fail. */
  const sendsAnd = async (kind: keyof typeof inputs, meanwhile: () => Promise<unknown>, request = 'POST /api/v1/cases') => {
    inputs[kind].put();
    answers[request] = [400, { detail: 'No' }];
    held = request;
    await send();
    await meanwhile();
    await release();
    expect(screen.getByRole('alert')).toHaveTextContent(/not sent\./);
  };
  const saysItIsThere = (kind: keyof typeof inputs) => {
    expect(inputs[kind].there()).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent(KEPT);
  };
  const saysNothingOfIt = (kind: keyof typeof inputs) => {
    expect(inputs[kind].there()).toBe(false);
    expect(screen.getByRole('alert')).not.toHaveTextContent(KEPT);
  };

  it.each(kinds)('does not say that its %s is in the message box of a case opened meanwhile', async (kind) => {
    await newChat();
    await sendsAnd(kind, opensAnotherCase);
    expect(useAppStore.getState().activeCaseId).toBe('case-a');
    saysNothingOfIt(kind);
  });

  // A click outside `act`, as in a browser: the box is emptied by a render of its own, one task after the reset.
  it.each(kinds.flatMap((kind) => [[kind, 'the same tick'], [kind, 'the next task']] as const))(
    'does not say so of its %s when the create fails in %s as another case is opened', async (kind, when) => {
      const tab = await newChat();
      inputs[kind].put();
      answers['POST /api/v1/cases'] = [400, { detail: 'No' }];
      held = 'POST /api/v1/cases';
      await send();
      // As in a browser, neither the storage nor the server answers in the task that asks: here, after the notice.
      let free = () => {};
      const later = new Promise<void>((resolve) => { free = resolve; });
      tab.browser.at = () => later;
      const answered = fetchWithTimeout.getMockImplementation()!;
      fetchWithTimeout.mockImplementation(async (...request) => { await later; return answered(...request); });
      const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        if (when === 'the next task') setImmediate(lets);
        screen.getByText('Another case').click();
        if (when === 'the same tick') lets();
        await vi.waitFor(() => screen.getByRole('alert'));
      } finally {
        actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
        free();
      }
      await settle();
      expect(useAppStore.getState().activeCaseId).toBe('case-a');
      saysNothingOfIt(kind);
    });

  it.each(kinds)('does not say so of its %s when that case has no message box', async (kind) => {
    await newChat();
    answers['GET /api/v1/cases/case-a'] = [200, { ...row('case-a', 'Another case'), driver_id: 'bob' }];
    useAppStore.setState({ writeDeniedCaseIds: { 'case-a': true } });
    await sendsAnd(kind, opensAnotherCase);
    expect(screen.queryByLabelText('Type your message')).toBeNull();
    expect(screen.getByRole('alert')).not.toHaveTextContent(KEPT);
  });

  it.each(kinds)('says that its %s is there when New Case was pressed meanwhile, which keeps it', async (kind) => {
    await newChat();
    await sendsAnd(kind, () => press('New Case'));
    saysItIsThere(kind);
  });

  it.each([['the case', 'POST /api/v1/cases'], ['the session', 'POST /api/v1/sessions']])(
    'does not say so in another new chat, reached through another case, when %s could not be made', async (_what, request) => {
      if (request.endsWith('sessions')) answers[request] = [400, { detail: 'No' }];
      await newChat();
      await sendsAnd('file', async () => { await opensAnotherCase(); await press('New Case'); }, request);
      expect(useAppStore.getState()).toMatchObject({ activeCaseId: null, hasUnsavedNewChat: true });
      saysNothingOfIt('file');
    });

  it('says so when the session could not be made and nothing else was opened', async () => {
    answers['POST /api/v1/sessions'] = [400, { detail: 'No' }];
    await newChat();
    await sendsAnd('file', settle, 'POST /api/v1/sessions');
    saysItIsThere('file');
    expect(sent('/api/v1/cases')).toEqual([]);
  });

  it.each([['file', 'Remove file'], ['paste', 'Remove pasted data']] as const)('does not say so of a %s removed meanwhile', async (kind, remove) => {
    await newChat();
    await sendsAnd(kind, () => press(remove));
    saysNothingOfIt(kind);
  });

  it.each(kinds)('sends its %s when the case was made but could not be stored as the open one', async (kind) => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const tab = await newChat();
      const refused: unknown[] = [];
      tab.browser.at = (op) => { if (op.kind === 'set' && op.keys.includes('faultmaven_current_case')) { refused.push(op.items); throw new Error('QuotaExceededError'); } };
      inputs[kind].put();
      answers['POST /api/v1/cases'] = [201, row('case-new', 'Case-261201-1')];
      await send();
      await patiently();
      expect(refused).toContainEqual(openCase('alice', 'case-new'));
      const turns = sent('/api/v1/cases/case-new/turns');
      expect(turns).toHaveLength(1);
      expect(inputs[kind].carried(turns[0].body)).toBe(true);
      expect(useAppStore.getState().activeCaseId).toBe('case-new');
      expect(inputs[kind].there()).toBe(false);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  // No path of the panel leads here now: a case id that was never made real is rolled back.
  it('does not say so of a suggestion that was pressed: it was in no message box', async () => {
    await newChat();
    act(() => useAppStore.setState({ activeCaseId: 'opt_case_old', activeCase: row('opt_case_old', 'Old'), hasUnsavedNewChat: false,
      conversations: { opt_case_old: [{ id: 'm1', question: '', response: 'Which?', timestamp: '2026-12-01T00:00:00Z', optimistic: false,
        suggestedActions: [{ label: 'The disk', type: 'DECIDE', payload: 'It is the disk' }] }] } } as never));
    answers['POST /api/v1/cases'] = [400, { detail: 'No' }];
    fireEvent.click(screen.getByText('The disk'));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(/Your message was not sent\./);
    expect(box().value).toBe('');
    expect(screen.getByRole('alert')).not.toHaveTextContent(KEPT);
  });
});
