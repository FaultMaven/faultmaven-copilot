/**
 * The key a lazy case-create is sent under (faultmaven#3227). It belongs to the
 * new chat the create started in, one per path: every resend in that chat
 * carries it, or the server makes a second case, and no later chat is given it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useMessageSubmission } from '@faultmaven/copilot-ui/shared/ui/hooks/useMessageSubmission';
import { useDataRecovery } from '@faultmaven/copilot-ui/shared/ui/hooks/useDataRecovery';
import { useDataUpload } from '@faultmaven/copilot-ui/shared/ui/hooks/useDataUpload';
import * as api from '@faultmaven/copilot-ui/lib/api';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { idMappingManager, pendingOpsManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { createStubHost, hostWrapper } from '../support/host';
import { claimed, openCase } from '../support/stored-state';

vi.mock('@faultmaven/copilot-ui/lib/api', () => ({
  submitTurn: vi.fn(), createCase: vi.fn(), getCase: vi.fn(), getCaseConversation: vi.fn(),
}));
const showError = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/errors', () => ({
  useError: () => ({ showError, dismissError: vi.fn() }),
}));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const createCase = vi.mocked(api.createCase);
const refusal = (status: number, code?: string) =>
  Object.assign(new Error('refused'), { status, ...(code ? { headers: { 'x-error-code': code } } : {}) });
const inProgress = () => refusal(409, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');
const gateway = () => refusal(504);
const offline = () => new TypeError('Failed to fetch');
const created = (id = 'case-new') => ({ case_id: id, title: 'Case-261227-1', state: 'inquiry' }) as never;
const keys = () => createCase.mock.calls.map(([, options]) => options?.idempotencyKey);
const newChat = () => act(() => useAppStore.getState().startNewChat());
const open = (caseId: string) => act(() => useAppStore.getState().handleCaseSelect(caseId));
/** What a sign-out writes: it starts no new chat of its own. */
const otherSession = () => {
  bumpEpoch();
  act(() => useAppStore.setState({ activeCaseId: null, activeCase: null, hasUnsavedNewChat: true } as never));
};

let stub: ReturnType<typeof createStubHost>;
const mounts = {
  message: (query = 'the API is returning 502s') => {
    const { result } = renderHook(() => useMessageSubmission(), { wrapper: hostWrapper(stub.host) });
    return () => result.current.handleQuerySubmit(query, undefined, 'typed', () => true) as Promise<unknown>;
  },
  upload: (query = 'read this log') => {
    const { result } = renderHook(() => useDataUpload(), { wrapper: hostWrapper(stub.host) });
    const files = [new File(['ERROR x'], 'app.log', { type: 'text/plain' })];
    return () => result.current.handleTurnSubmit({ query, files, inputType: 'file', inputKept: () => true }) as Promise<unknown>;
  },
};
/** Sends, and runs out every automatic retry. */
async function run(send: () => Promise<unknown>) {
  let outcome: unknown;
  await act(async () => {
    const sending = send().then((o) => { outcome = o; });
    await vi.advanceTimersByTimeAsync(10_000);
    await sending;
  });
  return outcome;
}
/** Sends a create the server has not answered yet; `settle` answers it. */
async function hang(send: () => Promise<unknown>) {
  let land!: (row: never) => void;
  let fail!: (e: unknown) => void;
  createCase.mockImplementationOnce(() => new Promise((resolve, reject) => { land = resolve; fail = reject; }));
  let sending!: Promise<unknown>;
  await act(async () => { sending = send(); await vi.advanceTimersByTimeAsync(0); });
  const settle = (answer: () => void) => act(async () => { answer(); await sending; });
  return { land: (id?: string) => settle(() => land(created(id))), fail: (e: unknown) => settle(() => fail(e)) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  createCase.mockReset();
  bumpEpoch(); // no key held by an earlier test
  stub = createStubHost();
  setHostStore(stub.store);
  claimed(stub.data);
  pendingOpsManager.clear();
  idMappingManager.clear();
  useAppStore.setState({ sessionId: 's1', activeCaseId: null, activeCase: null, hasUnsavedNewChat: true,
    conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set() } as never);
  vi.mocked(api.submitTurn).mockResolvedValue({ agent_response: 'ok', turn_number: 1, milestones_completed: [],
    case_state: 'inquiry', progress_made: true, attachments_processed: [] } as never);
  vi.mocked(api.getCase).mockRejectedValue(new Error('not read'));
  vi.mocked(api.getCaseConversation).mockRejectedValue(new Error('not read'));
});
afterEach(() => vi.useRealTimers());

describe.each([
  { path: 'message' as const, other: 'upload' as const, lead: 'Your message was not sent.' },
  { path: 'upload' as const, other: 'message' as const, lead: 'Your message and 1 file (app.log) were not sent.' },
])('the key of a create on the $path path', ({ path, other, lead }) => {
  it('refused as in progress: told once, the list reloaded once, and the resend carries the key', async () => {
    createCase.mockRejectedValueOnce(inProgress()).mockResolvedValueOnce(created());
    const send = mounts[path]();
    const reloads = useAppStore.getState().refreshSessions;

    expect(await run(send)).toMatchObject({ sent: false });
    expect(createCase).toHaveBeenCalledTimes(1);
    expect(showError).toHaveBeenCalledTimes(1);
    expect(showError.mock.calls[0][0].userMessage).toBe(
      `${lead} An earlier try may still be running on the server. Your input is still in the message box.`);
    expect(useAppStore.getState()).toMatchObject({ activeCaseId: null, hasUnsavedNewChat: true, refreshSessions: reloads + 1 });

    await run(send);
    expect(keys()[1]).toBe(keys()[0]);
    expect(api.submitTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { on: 'a network failure', fail: offline, tries: 3 },
    { on: 'a gateway timeout', fail: gateway, tries: 1 },
    { on: 'a server error', fail: () => refusal(500), tries: 1 },
    { on: 'a refusal', fail: () => refusal(422), tries: 1 },
  ])('kept after $on, for every resend', async ({ fail, tries }) => {
    for (let i = 0; i < 2 * tries; i++) createCase.mockRejectedValueOnce(fail());
    createCase.mockResolvedValueOnce(created());
    const send = mounts[path]();
    const reloads = useAppStore.getState().refreshSessions;
    await run(send);
    await run(send);
    expect(useAppStore.getState().refreshSessions).toBe(reloads);
    await run(send);
    expect(keys()).toHaveLength(2 * tries + 1);
    expect(new Set(keys()).size).toBe(1);
  });

  it('is sent with the same body whatever the message says', async () => {
    createCase.mockRejectedValueOnce(gateway()).mockResolvedValueOnce(created());
    await run(mounts[path]('first wording'));
    await run(mounts[path]('second wording'));
    expect(keys()[1]).toBe(keys()[0]);
    expect(createCase.mock.calls[1][0]).toEqual(createCase.mock.calls[0][0]);
  });

  it.each([
    { on: 'a new chat', then: newChat },
    { on: 'opening a case', then: () => { open('case-b'); newChat(); } },
    { on: 'a session change', then: otherSession },
  ])('ends with $on, whether the create failed before it or after', async ({ then }) => {
    createCase.mockRejectedValueOnce(gateway());
    const send = mounts[path]();
    await run(send);
    then();
    const second = await hang(send);
    then();
    await second.fail(gateway());
    createCase.mockResolvedValueOnce(created());
    await run(send);
    expect(new Set(keys()).size).toBe(3);
  });

  it('dropped when the server says it was reused, and only on that path', async () => {
    createCase.mockRejectedValueOnce(gateway()).mockRejectedValueOnce(refusal(409, 'IDEMPOTENCY_KEY_REUSE'))
      .mockRejectedValueOnce(gateway()).mockResolvedValueOnce(created());
    const send = mounts[path]();
    const sendOther = mounts[other]();
    await run(sendOther);
    await run(send);
    await run(send);
    await run(sendOther);
    expect(new Set(keys().slice(0, 3)).size).toBe(3);
    expect(keys()[3]).toBe(keys()[0]);
  });

  it('a late refusal of a reused key does not drop the one that replaced it', async () => {
    const reused = () => refusal(409, 'IDEMPOTENCY_KEY_REUSE');
    const first = await hang(mounts[path]());
    const second = await hang(mounts[path]());
    await first.fail(reused());
    createCase.mockRejectedValueOnce(gateway()).mockResolvedValueOnce(created());
    const send = mounts[path]();
    await run(send);
    await second.fail(reused());
    await run(send);
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).not.toBe(keys()[0]);
    expect(keys()[3]).toBe(keys()[2]);
  });

  it('never shared with the other path, and ends when the other path creates the case', async () => {
    createCase.mockRejectedValueOnce(gateway()).mockResolvedValueOnce(created()).mockResolvedValueOnce(created('case-2'));
    const send = mounts[path]();
    await run(send);
    await run(mounts[other]());
    // Not a new chat: the success alone ended it.
    act(() => useAppStore.setState({ activeCaseId: null, activeCase: null } as never));
    await run(send);
    expect(new Set(keys()).size).toBe(3);
  });

  it('shared by a second send of the same chat while the first is in flight', async () => {
    const first = await hang(mounts[path]());
    createCase.mockRejectedValueOnce(inProgress());
    const send = mounts[path]();
    await run(send);
    await first.fail(gateway());
    createCase.mockResolvedValueOnce(created());
    await run(send);
    expect(keys()).toHaveLength(3);
    expect(new Set(keys()).size).toBe(1);
  });

  it.each([
    { by: 'recovery, on a panel mounted again', reopen: async (pending: string) => {
      act(() => useAppStore.setState({ activeCaseId: null, activeCase: null } as never));
      expect(stub.data).toMatchObject(openCase('stub-user', pending));
      renderHook(() => useDataRecovery(), { wrapper: hostWrapper(stub.host) });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    } },
    { by: 'a click', reopen: async (pending: string) => open(pending) },
  ])('kept when its own pending case is opened by $by', async ({ reopen }) => {
    const send = mounts[path]();
    const first = await hang(send);
    const pending = useAppStore.getState().activeCaseId!;
    await reopen(pending);
    expect(useAppStore.getState().activeCase?.case_id).toBe(pending);
    await first.fail(gateway());
    createCase.mockResolvedValueOnce(created());
    await run(send);
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("not kept when an earlier chat's pending case is opened", async () => {
    const first = await hang(mounts[path]());
    const pending = useAppStore.getState().activeCaseId!;
    newChat();
    createCase.mockRejectedValueOnce(gateway()).mockResolvedValueOnce(created());
    const send = mounts[path]();
    await run(send);
    open(pending);
    await first.fail(gateway());
    await run(send);
    expect(new Set(keys()).size).toBe(3);
  });

  describe.each(['message', 'upload'] as const)('after an earlier chat whose %s create is still in flight', (earlier) => {
    it.each([
      { how: 'lands', next: newChat, answer: 'land' as const },
      { how: 'lands after a session change', next: otherSession, answer: 'land' as const },
      { how: 'is refused as a reused key', next: newChat, answer: 'fail' as const },
    ])('kept when that one $how, before or during a send of this one', async ({ next, answer }) => {
      for (const during of [false, true]) {
        createCase.mockClear();
        const late = await hang(mounts[earlier]());
        const settleLate = () => (answer === 'land' ? late.land() : late.fail(refusal(409, 'IDEMPOTENCY_KEY_REUSE')));
        next();
        const send = mounts[path]();
        const failing = await hang(send);
        if (during) await settleLate();
        await failing.fail(gateway());
        if (!during) await settleLate();
        createCase.mockResolvedValueOnce(created('case-2'));
        await run(send);
        expect(keys()).toHaveLength(3);
        expect(keys()[1]).not.toBe(keys()[0]);
        expect(keys()[2]).toBe(keys()[1]);
        newChat();
      }
    });
  });
});
